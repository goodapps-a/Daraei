import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_REGISTRATION_POLICY,
  getRegistrationPolicy,
  getTrustedCloudflareIp,
  normalizeIpForRateLimit,
  enforceRegistrationGuard,
  verifyTurnstileToken
} from '../src/worker/auth/registration-policy.js';
import { registerStart, resetStart } from '../src/worker/auth/password-otp.js';
import {
  consumeDailyEmailQuota,
  getMailQuotaPolicy,
  DAILY_ALERT_EMAIL_RESERVE,
  DAILY_RESET_EMAIL_RESERVE
} from '../src/worker/services/mail.js';
import { clientIp } from '../src/worker/http.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');

function createSqliteD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(schemaSql);
  const makeStmt = (sql, params = []) => ({
    bind: (...next) => makeStmt(sql, next),
    async first() {
      const stmt = db.prepare(sql);
      return stmt.get(...params) ?? null;
    },
    async all() {
      const stmt = db.prepare(sql);
      return { results: stmt.all(...params) };
    },
    async run() {
      const stmt = db.prepare(sql);
      const res = stmt.run(...params);
      return { meta: { changes: Number(res.changes || 0) } };
    }
  });
  return {
    raw: db,
    prepare: (sql) => makeStmt(sql),
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    }
  };
}

function makeEnv(extra = {}) {
  return {
    DB: createSqliteD1(),
    AUTH_SECRET: 'test-auth-secret-registration-anti-abuse-32chars-min',
    WEB_APP_URL: 'https://malet.ir',
    MAIL_WEBHOOK_URL: 'https://mail.example.test/webhook',
    MAIL_WEBHOOK_SECRET: 'mail-secret-test',
    TURNSTILE_SITE_KEY: '0x4AAAAAAATESTSITEKEY',
    TURNSTILE_SECRET_KEY: '0x4AAAAAAATESTSECRETKEY',
    ...extra
  };
}

function makeRegRequest({ ip = '198.51.100.10', cookie = '', body = {}, xff = '' }) {
  const headers = {
    'content-type': 'application/json',
    origin: 'https://malet.ir'
  };
  if (ip !== null) headers['cf-connecting-ip'] = ip;
  if (xff) headers['x-forwarded-for'] = xff;
  if (cookie) headers.cookie = cookie;
  return new Request('https://malet.ir/api/auth/register/start', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: 'کاربر آزمایشی',
      email: 'user@example.test',
      password: 'StrongPassword#2026',
      ...body
    })
  });
}

function readCookiePair(res, name) {
  const all = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie') || ''];
  for (const raw of all) {
    const m = new RegExp(`(?:^|;\\s*)(${name}=[^;]+)`).exec(raw);
    if (m) return m[1];
  }
  return '';
}

function mockFetchHandlers({ turnstileHandler, mailHandler }) {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input.url;
    if (urlStr.includes('challenges.cloudflare.com/turnstile/v0/siteverify')) {
      return turnstileHandler(input, init);
    }
    if (urlStr.includes('mail.example.test/webhook')) {
      return mailHandler
        ? mailHandler(input, init)
        : new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected fetch URL in test: ${urlStr}`);
  };
  return () => {
    globalThis.fetch = origFetch;
  };
}

function validTurnstileResponse(hostname = 'malet.ir', action = 'register', challengeTs = new Date().toISOString()) {
  return new Response(
    JSON.stringify({
      success: true,
      hostname,
      action,
      challenge_ts: challengeTs
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

test('registration anti-abuse 1: allows >50 registrations per day without old fixed 50/day cap (default 98/day & upgraded provider cap)', async () => {
  // Part A: default 98/day provider cap allows 60 registrations (>50) while protecting 15 resets + 23 alerts
  const envDefault = makeEnv();
  let mailsSentDefault = 0;
  const restore = mockFetchHandlers({
    turnstileHandler: () => validTurnstileResponse(),
    mailHandler: () => {
      mailsSentDefault++;
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });
  try {
    for (let i = 1; i <= 55; i++) {
      const req = makeRegRequest({
        ip: `203.0.113.${i}`,
        body: { email: `growth-default-${i}@example.test` }
      });
      const res = await registerStart(req, envDefault, new URL('https://malet.ir/api/auth/register/start'));
      assert.equal(res.status, 200, `User #${i} must succeed without hitting removed 50/day cap`);
    }
    assert.equal(mailsSentDefault, 55);

    // Part B: when provider cap is raised (e.g., Resend MAIL_DAILY_TOTAL_CAP=1000), 120 registrations succeed in one day
    const envScaled = makeEnv({ MAIL_DAILY_TOTAL_CAP: '1000' });
    let mailsSentScaled = 0;
    globalThis.fetch = async (url) => {
      if (String(url).includes('mail.example.test/webhook')) {
        mailsSentScaled++;
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return validTurnstileResponse();
    };
    for (let i = 1; i <= 120; i++) {
      const req = makeRegRequest({
        ip: `198.51.${Math.floor(i / 250)}.${(i % 250) + 1}`,
        body: { email: `growth-scaled-${i}@example.test` }
      });
      const res = await registerStart(req, envScaled, new URL('https://malet.ir/api/auth/register/start'));
      assert.equal(res.status, 200, `Scaled user #${i} must succeed`);
    }
    assert.equal(mailsSentScaled, 120);
  } finally {
    restore();
  }
});

test('registration anti-abuse 2 & 3: same IP triggers Turnstile after 3 attempts/hr (not 429) and blocks after 10 attempts/hr', async () => {
  const env = makeEnv();
  const restore = mockFetchHandlers({
    turnstileHandler: () => validTurnstileResponse()
  });
  try {
    const ip = '198.51.100.42';
    // Attempts 1..3: pass without Turnstile (different sessions simulating real users)
    for (let i = 1; i <= 3; i++) {
      const res = await registerStart(
        makeRegRequest({ ip, body: { email: `ip-u${i}@example.test` } }),
        env,
        new URL('https://malet.ir/api/auth/register/start')
      );
      assert.equal(res.status, 200, `Attempt ${i} should pass without Turnstile`);
    }

    // Attempt 4 without Turnstile -> 403 TURNSTILE_REQUIRED (NOT 429!)
    const challengeRes = await registerStart(
      makeRegRequest({ ip, body: { email: 'ip-u4@example.test' } }),
      env,
      new URL('https://malet.ir/api/auth/register/start')
    );
    assert.equal(challengeRes.status, 403);
    const challengeJson = await challengeRes.json();
    assert.equal(challengeJson.code, 'TURNSTILE_REQUIRED');
    assert.equal(challengeJson.turnstileRequired, true);
    assert.equal(challengeJson.siteKey, env.TURNSTILE_SITE_KEY);

    // Attempts 4..10 WITH unique valid Turnstile tokens -> succeed (new sessions)
    for (let i = 4; i <= 10; i++) {
      const res = await registerStart(
        makeRegRequest({
          ip,
          body: { email: `ip-u${i}@example.test`, turnstileToken: `valid-turnstile-token-${i}-0123456789abcdef` }
        }),
        env,
        new URL('https://malet.ir/api/auth/register/start')
      );
      assert.equal(res.status, 200, `Attempt ${i} with Turnstile must pass`);
    }

    // Attempt 11 -> hard IP limit 429 even with a valid Turnstile token
    const blockedRes = await registerStart(
      makeRegRequest({
        ip,
        body: { email: 'ip-u11@example.test', turnstileToken: 'valid-turnstile-token-11-0123456789abcdef' }
      }),
      env,
      new URL('https://malet.ir/api/auth/register/start')
    );
    assert.equal(blockedRes.status, 429);
    const blockedJson = await blockedRes.json();
    assert.equal(blockedJson.code, 'RATE_LIMITED');
    assert.equal(blockedJson.scope, 'ip');
  } finally {
    restore();
  }
});

test('registration anti-abuse 4: same email from different IPs enforces 10-minute cooldown and 5/day cap', async () => {
  const env = makeEnv();
  const baseNow = 1_800_000_000;
  const email = 'repeat@example.test';
  const url = new URL('https://malet.ir/api/auth/register/start');

  // Attempt 1 succeeds
  await enforceRegistrationGuard({
    req: makeRegRequest({ ip: '198.51.100.1', body: { email } }),
    env,
    url,
    email,
    now: baseNow
  });

  // Attempt 2 from a completely different IP 3 minutes later -> EMAIL_COOLDOWN (429)
  await assert.rejects(
    () =>
      enforceRegistrationGuard({
        req: makeRegRequest({ ip: '203.0.113.2', body: { email } }),
        env,
        url,
        email,
        now: baseNow + 180
      }),
    (err) => err.status === 429 && err.extra?.code === 'EMAIL_COOLDOWN'
  );

  // Attempts 2..5 spaced 11 minutes apart from distinct IPs succeed
  for (let i = 2; i <= 5; i++) {
    await enforceRegistrationGuard({
      req: makeRegRequest({ ip: `203.0.113.${i + 10}`, body: { email } }),
      env,
      url,
      email,
      now: baseNow + (i - 1) * 660
    });
  }

  // Attempt 6 same day after cooldown expired -> EMAIL_DAILY_LIMIT (429)
  await assert.rejects(
    () =>
      enforceRegistrationGuard({
        req: makeRegRequest({ ip: '203.0.113.99', body: { email } }),
        env,
        url,
        email,
        now: baseNow + 5 * 660
      }),
    (err) => err.status === 429 && err.extra?.code === 'EMAIL_DAILY_LIMIT'
  );

  // Verify raw IP and raw email are NEVER stored inside D1 rate_limits keys
  const keys = env.DB.raw.prepare('SELECT k FROM rate_limits').all().map((r) => r.k);
  assert.ok(keys.length > 0);
  for (const k of keys) {
    assert.equal(k.includes(email), false, 'Raw email must never be stored in rate_limits key');
    assert.equal(k.includes('198.51.100.1'), false, 'Raw IP must never be stored in rate_limits key');
    assert.equal(k.includes('203.0.113.'), false, 'Raw IP must never be stored in rate_limits key');
  }
});

test('registration anti-abuse 5: session limit holds independent of IP rotation and email changes', async () => {
  const env = makeEnv();
  const restore = mockFetchHandlers({
    turnstileHandler: () => validTurnstileResponse()
  });
  try {
    // Mint a signed session cookie from attempt 1
    const r1 = await registerStart(
      makeRegRequest({ ip: '198.51.100.1', body: { email: 'sess-1@example.test' } }),
      env,
      new URL('https://malet.ir/api/auth/register/start')
    );
    assert.equal(r1.status, 200);
    const cookie = readCookiePair(r1, 'reg_sid');
    assert.ok(cookie.startsWith('reg_sid='));

    // Rotate IPs and emails while keeping the same session cookie
    const r2 = await registerStart(
      makeRegRequest({ ip: '198.51.100.2', cookie, body: { email: 'sess-2@example.test' } }),
      env,
      new URL('https://malet.ir/api/auth/register/start')
    );
    assert.equal(r2.status, 200);

    // 3rd distinct email in same session triggers Turnstile (sessionDistinctEmailSoftLimit = 2)
    const r3Challenge = await registerStart(
      makeRegRequest({ ip: '198.51.100.3', cookie, body: { email: 'sess-3@example.test' } }),
      env,
      new URL('https://malet.ir/api/auth/register/start')
    );
    assert.equal(r3Challenge.status, 403);
    assert.equal((await r3Challenge.json()).code, 'TURNSTILE_REQUIRED');

    // Pass attempts 3, 4, 5 with valid Turnstile tokens from different IPs
    for (let i = 3; i <= 5; i++) {
      const okRes = await registerStart(
        makeRegRequest({
          ip: `198.51.100.${i + 20}`,
          cookie,
          body: { email: `sess-${i}@example.test`, turnstileToken: `sess-valid-token-${i}-0123456789abcdef` }
        }),
        env,
        new URL('https://malet.ir/api/auth/register/start')
      );
      assert.equal(okRes.status, 200);
    }

    // 6th attempt in same session hits hard session cap even from a fresh IP & email
    const r6 = await registerStart(
      makeRegRequest({
        ip: '203.0.113.200',
        cookie,
        body: { email: 'sess-6@example.test', turnstileToken: 'sess-valid-token-6-0123456789abcdef' }
      }),
      env,
      new URL('https://malet.ir/api/auth/register/start')
    );
    assert.equal(r6.status, 429);
    assert.equal((await r6.json()).scope, 'session');
  } finally {
    restore();
  }
});

test('registration anti-abuse 6: concurrent requests cannot exceed soft threshold or email cooldown atomically', async () => {
  const env = makeEnv();
  const restore = mockFetchHandlers({
    turnstileHandler: () => validTurnstileResponse()
  });
  try {
    // 12 concurrent requests from 1 IP with distinct emails (no Turnstile) -> at most 3 pass!
    const ipResults = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        registerStart(
          makeRegRequest({ ip: '198.51.100.77', body: { email: `race-ip-${idx}@example.test` } }),
          env,
          new URL('https://malet.ir/api/auth/register/start')
        )
      )
    );
    const okIp = ipResults.filter((r) => r.status === 200).length;
    const chalIp = ipResults.filter((r) => r.status === 403).length;
    assert.ok(okIp <= 3, `At most 3 concurrent unverified requests may pass soft limit (got ${okIp})`);
    assert.equal(okIp + chalIp, 12);

    // 10 concurrent requests with the same email from 10 different IPs -> exactly 1 passes!
    const emailResults = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        registerStart(
          makeRegRequest({ ip: `203.0.113.${idx + 50}`, body: { email: 'race-same@example.test' } }),
          env,
          new URL('https://malet.ir/api/auth/register/start')
        )
      )
    );
    assert.equal(emailResults.filter((r) => r.status === 200).length, 1);
    assert.equal(emailResults.filter((r) => r.status === 429).length, 9);
  } finally {
    restore();
  }
});

test('registration anti-abuse 7: multiple real users behind one shared NAT IP register smoothly with Turnstile', async () => {
  const env = makeEnv();
  const restore = mockFetchHandlers({
    turnstileHandler: () => validTurnstileResponse()
  });
  try {
    const natIp = '192.0.2.250'; // university / mobile NAT IP
    for (let i = 1; i <= 7; i++) {
      // Each real student gets their own browser session
      let res = await registerStart(
        makeRegRequest({ ip: natIp, body: { email: `student-${i}@example.test` } }),
        env,
        new URL('https://malet.ir/api/auth/register/start')
      );
      if (res.status === 403) {
        const cookie = readCookiePair(res, 'reg_sid');
        res = await registerStart(
          makeRegRequest({
            ip: natIp,
            cookie,
            body: {
              email: `student-${i}@example.test`,
              turnstileToken: `nat-student-token-${i}-0123456789abcdef`
            }
          }),
          env,
          new URL('https://malet.ir/api/auth/register/start')
        );
      }
      assert.equal(res.status, 200, `Real user #${i} behind shared NAT IP must register cleanly`);
    }
  } finally {
    restore();
  }
});

test('registration anti-abuse 8: D1 counter failure fails closed (503) and never falls back to local memory', async () => {
  const brokenDb = {
    prepare() {
      return {
        bind() {
          return this;
        },
        async first() {
          throw new Error('D1_OUTAGE_SIMULATED');
        },
        async run() {
          throw new Error('D1_OUTAGE_SIMULATED');
        }
      };
    }
  };
  const env = makeEnv({ DB: brokenDb });
  const res = await registerStart(
    makeRegRequest({ ip: '198.51.100.88', body: { email: 'd1fail@example.test' } }),
    env,
    new URL('https://malet.ir/api/auth/register/start')
  );
  assert.equal(res.status, 503, 'D1 failure must fail closed with 503 instead of using isolate-local memory');

  // Mail quota must also fail closed on D1 error
  await assert.rejects(
    () => consumeDailyEmailQuota(env, false, 'register'),
    (err) => err && err.status === 503
  );
});

test('registration anti-abuse 9: password reset and price alert quotas stay strictly independent from registration budget', async () => {
  const env = makeEnv();
  const policy = getMailQuotaPolicy(env);
  assert.equal(policy.maxRegisterBudget, 60);
  assert.equal(policy.resetReserve, DAILY_RESET_EMAIL_RESERVE);
  assert.equal(policy.alertReserve, DAILY_ALERT_EMAIL_RESERVE);

  const now = 1_800_000_000;
  // Consume the entire registration email budget (60)
  for (let i = 0; i < policy.maxRegisterBudget; i++) {
    await consumeDailyEmailQuota(env, false, 'register', { now });
  }
  // Registration #61 is rejected
  await assert.rejects(
    () => consumeDailyEmailQuota(env, false, 'register', { now }),
    (err) => err.status === 429 && err.code === 'MAIL_QUOTA_EXCEEDED'
  );

  // All 15 reserved password reset emails STILL pass
  for (let i = 0; i < policy.resetReserve; i++) {
    await consumeDailyEmailQuota(env, false, 'reset', { now });
  }
  await assert.rejects(
    () => consumeDailyEmailQuota(env, false, 'reset', { now }),
    (err) => err.status === 429 && err.code === 'MAIL_QUOTA_EXCEEDED'
  );

  // All 23 reserved price alert emails STILL pass
  for (let i = 0; i < policy.alertReserve; i++) {
    await consumeDailyEmailQuota(env, true, 'alert', { now });
  }
  await assert.rejects(
    () => consumeDailyEmailQuota(env, true, 'alert', { now }),
    (err) => err.status === 429 && err.code === 'MAIL_QUOTA_EXCEEDED'
  );

  // Also ensure resetStart works independently even after registerStart was triggered for the same email
  const envReset = makeEnv();
  const restore = mockFetchHandlers({ turnstileHandler: () => validTurnstileResponse() });
  try {
    const rReg = await registerStart(
      makeRegRequest({ ip: '198.51.100.5', body: { email: 'reset-indep@example.test' } }),
      envReset,
      new URL('https://malet.ir/api/auth/register/start')
    );
    assert.equal(rReg.status, 200);
    const rReset = await resetStart(
      new Request('https://malet.ir/api/auth/reset/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.5' },
        body: JSON.stringify({ email: 'reset-indep@example.test' })
      }),
      envReset
    );
    assert.equal(rReset.status, 200);
  } finally {
    restore();
  }
});

test('registration anti-abuse 10: counters expire properly and limits lift after time windows pass', async () => {
  const env = makeEnv();
  const url = new URL('https://malet.ir/api/auth/register/start');
  const t0 = 1_800_000_000;
  const email = 'expire@example.test';
  const ip = '198.51.100.60';

  await enforceRegistrationGuard({
    req: makeRegRequest({ ip, body: { email } }),
    env,
    url,
    email,
    now: t0
  });

  // Still inside 10-min cooldown
  await assert.rejects(
    () => enforceRegistrationGuard({ req: makeRegRequest({ ip, body: { email } }), env, url, email, now: t0 + 599 }),
    (err) => err.status === 429 && err.extra?.code === 'EMAIL_COOLDOWN'
  );

  // Immediately after 10-min cooldown expires -> allowed again
  await enforceRegistrationGuard({
    req: makeRegRequest({ ip, body: { email } }),
    env,
    url,
    email,
    now: t0 + 601
  });

  // Attempt #4 within the same IP hour (t0, t0+599 [cooldown], t0+601, t0+610) triggers Turnstile
  await assert.rejects(
    () =>
      enforceRegistrationGuard({
        req: makeRegRequest({ ip, body: { email: 'expire-b@example.test' } }),
        env,
        url,
        email: 'expire-b@example.test',
        now: t0 + 610
      }),
    (err) => err.status === 403 && err.extra?.code === 'TURNSTILE_REQUIRED'
  );
  // After 1 hour (3601s), IP window resets -> succeeds without Turnstile again
  await enforceRegistrationGuard({
    req: makeRegRequest({ ip, body: { email: 'expire-c@example.test' } }),
    env,
    url,
    email: 'expire-c@example.test',
    now: t0 + 3601
  });
  // Verify daily email cap (5/day) also expires cleanly after 24h
  const dailyEmail = 'expire-daily@example.test';
  const dailyBase = t0 + 10_000;
  for (let i = 0; i < 5; i++) {
    await enforceRegistrationGuard({
      req: makeRegRequest({ ip: `198.51.100.${70 + i}`, body: { email: dailyEmail } }),
      env,
      url,
      email: dailyEmail,
      now: dailyBase + i * 601
    });
  }
  await assert.rejects(
    () =>
      enforceRegistrationGuard({
        req: makeRegRequest({ ip: '198.51.100.80', body: { email: dailyEmail } }),
        env,
        url,
        email: dailyEmail,
        now: dailyBase + 5 * 601
      }),
    (err) => err.status === 429 && err.extra?.code === 'EMAIL_DAILY_LIMIT'
  );
  await enforceRegistrationGuard({
    req: makeRegRequest({ ip: '198.51.100.81', body: { email: dailyEmail } }),
    env,
    url,
    email: dailyEmail,
    now: dailyBase + 86401
  });
});

test('registration anti-abuse 11: Turnstile server verification rejects invalid, wrong host, wrong action, expired, and replayed tokens', async () => {
  const env = makeEnv();
  const url = new URL('https://malet.ir/api/auth/register/start');
  const req = makeRegRequest({ ip: '198.51.100.33' });
  const policy = getRegistrationPolicy(env);

  let mode = 'valid';
  const restore = mockFetchHandlers({
    turnstileHandler: () => {
      if (mode === 'fail') return new Response(JSON.stringify({ success: false }), { status: 200 });
      if (mode === 'bad_host') return validTurnstileResponse('evil.example.com', 'register');
      if (mode === 'bad_action') return validTurnstileResponse('malet.ir', 'login');
      if (mode === 'expired_ts') {
        const oldIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
        return validTurnstileResponse('malet.ir', 'register', oldIso);
      }
      return validTurnstileResponse('malet.ir', 'register');
    }
  });
  try {
    mode = 'fail';
    await assert.rejects(
      () => verifyTurnstileToken({ env, req, url, token: 'tok-invalid-0123456789abcdef', policy }),
      (e) => e.status === 403 && e.extra?.code === 'TURNSTILE_FAILED'
    );

    mode = 'bad_host';
    await assert.rejects(
      () => verifyTurnstileToken({ env, req, url, token: 'tok-badhost-0123456789abcdef', policy }),
      (e) => e.status === 403 && e.extra?.code === 'TURNSTILE_FAILED'
    );

    mode = 'bad_action';
    await assert.rejects(
      () => verifyTurnstileToken({ env, req, url, token: 'tok-badact-0123456789abcdef', policy }),
      (e) => e.status === 403 && e.extra?.code === 'TURNSTILE_FAILED'
    );

    mode = 'expired_ts';
    await assert.rejects(
      () => verifyTurnstileToken({ env, req, url, token: 'tok-expired-0123456789abcdef', policy }),
      (e) => e.status === 403 && e.extra?.code === 'TURNSTILE_FAILED'
    );

    // Valid token passes once, then replay is rejected atomically
    mode = 'valid';
    const goodTok = 'tok-good-once-0123456789abcdef';
    assert.equal(await verifyTurnstileToken({ env, req, url, token: goodTok, policy }), true);
    await assert.rejects(
      () => verifyTurnstileToken({ env, req, url, token: goodTok, policy }),
      (e) => e.status === 403 && e.extra?.code === 'TURNSTILE_FAILED'
    );
  } finally {
    restore();
  }
});

test('registration anti-abuse 12: ignores spoofable X-Forwarded-For, normalizes IPv6 /64, and policy is centrally configurable', () => {
  const spoofedReq = new Request('https://malet.ir/api/auth/register/start', {
    headers: { 'x-forwarded-for': '1.2.3.4' }
  });
  assert.equal(getTrustedCloudflareIp(spoofedReq), null);
  assert.equal(clientIp(spoofedReq), 'unknown');

  const cfReq = new Request('https://malet.ir/api/auth/register/start', {
    headers: { 'cf-connecting-ip': '198.51.100.7', 'x-forwarded-for': '1.2.3.4' }
  });
  assert.equal(getTrustedCloudflareIp(cfReq), '198.51.100.7');
  assert.equal(clientIp(cfReq), '198.51.100.7');

  assert.equal(
    normalizeIpForRateLimit('2001:db8:abcd:0012::1'),
    normalizeIpForRateLimit('2001:db8:abcd:12:ffff::99')
  );

  assert.equal(DEFAULT_REGISTRATION_POLICY.ipSoftLimit, 3);
  assert.equal(DEFAULT_REGISTRATION_POLICY.ipHardLimit, 10);
  const custom = getRegistrationPolicy({
    REG_IP_SOFT_LIMIT: '4',
    REG_IP_HARD_LIMIT: '25',
    REG_EMAIL_COOLDOWN_SEC: '900',
    REG_EMAIL_DAILY_LIMIT: '7'
  });
  assert.equal(custom.ipSoftLimit, 4);
  assert.equal(custom.ipHardLimit, 25);
  assert.equal(custom.emailCooldownSec, 900);
  assert.equal(custom.emailDailyLimit, 7);
});
