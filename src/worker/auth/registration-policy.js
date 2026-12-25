// Centralized registration anti-abuse policy, trusted Cloudflare IP hashing,
// anonymous registration session tracking, and server-side Turnstile verification.
import { sha256Hex, teq } from '../../shared/security/index.js';
import { nowS, rand, HttpError, cookieOpts, getCookie } from '../http.js';
import { hmacSign } from './session.js';
import {
  peekRateLimit,
  consumeRateLimitBounded,
  consumeCooldownAtomic
} from '../db/rate-limit.js';

export const REG_SESSION_COOKIE = 'reg_sid';
const REG_SESSION_ID_RE = /^[A-Za-z0-9_-]{24,64}$/;
const TURNSTILE_TOKEN_RE = /^[A-Za-z0-9._-]{20,2048}$/;
const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

export const DEFAULT_REGISTRATION_POLICY = Object.freeze({
  ipSoftLimit: 3,
  ipHardLimit: 10,
  ipWindowSec: 3600,
  ipDistinctEmailSoftLimit: 3,
  sessionSoftLimit: 3,
  sessionHardLimit: 5,
  sessionWindowSec: 3600,
  sessionDistinctEmailSoftLimit: 2,
  sessionCookieMaxAgeSec: 86400,
  emailCooldownSec: 600,
  emailDailyLimit: 5,
  emailDailyWindowSec: 86400,
  turnstileAction: 'register',
  turnstileTokenTtlSec: 600,
  turnstileMaxAgeSec: 300
});

function parsePosInt(raw, fallback, min = 1, max = 1_000_000) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < min || n > max) return fallback;
  return n;
}

export function getRegistrationPolicy(env = {}) {
  const ipSoftLimit = parsePosInt(env?.REG_IP_SOFT_LIMIT, DEFAULT_REGISTRATION_POLICY.ipSoftLimit, 1, 1000);
  const ipHardLimit = Math.max(
    ipSoftLimit,
    parsePosInt(env?.REG_IP_HARD_LIMIT, DEFAULT_REGISTRATION_POLICY.ipHardLimit, 1, 5000)
  );
  const sessionSoftLimit = parsePosInt(
    env?.REG_SESSION_SOFT_LIMIT,
    DEFAULT_REGISTRATION_POLICY.sessionSoftLimit,
    1,
    1000
  );
  const sessionHardLimit = Math.max(
    sessionSoftLimit,
    parsePosInt(env?.REG_SESSION_HARD_LIMIT, DEFAULT_REGISTRATION_POLICY.sessionHardLimit, 1, 5000)
  );
  return {
    ipSoftLimit,
    ipHardLimit,
    ipWindowSec: parsePosInt(env?.REG_IP_WINDOW_SEC, DEFAULT_REGISTRATION_POLICY.ipWindowSec, 60, 86400),
    ipDistinctEmailSoftLimit: parsePosInt(
      env?.REG_IP_DISTINCT_EMAIL_SOFT_LIMIT,
      DEFAULT_REGISTRATION_POLICY.ipDistinctEmailSoftLimit,
      1,
      1000
    ),
    sessionSoftLimit,
    sessionHardLimit,
    sessionWindowSec: parsePosInt(env?.REG_SESSION_WINDOW_SEC, DEFAULT_REGISTRATION_POLICY.sessionWindowSec, 60, 86400),
    sessionDistinctEmailSoftLimit: parsePosInt(
      env?.REG_SESSION_DISTINCT_EMAIL_SOFT_LIMIT,
      DEFAULT_REGISTRATION_POLICY.sessionDistinctEmailSoftLimit,
      1,
      1000
    ),
    sessionCookieMaxAgeSec: parsePosInt(
      env?.REG_SESSION_COOKIE_MAX_AGE_SEC,
      DEFAULT_REGISTRATION_POLICY.sessionCookieMaxAgeSec,
      3600,
      60 * 86400
    ),
    emailCooldownSec: parsePosInt(
      env?.REG_EMAIL_COOLDOWN_SEC,
      DEFAULT_REGISTRATION_POLICY.emailCooldownSec,
      30,
      86400
    ),
    emailDailyLimit: parsePosInt(
      env?.REG_EMAIL_DAILY_LIMIT,
      DEFAULT_REGISTRATION_POLICY.emailDailyLimit,
      1,
      100
    ),
    emailDailyWindowSec: parsePosInt(
      env?.REG_EMAIL_DAILY_WINDOW_SEC,
      DEFAULT_REGISTRATION_POLICY.emailDailyWindowSec,
      60,
      7 * 86400
    ),
    turnstileAction: String(env?.REG_TURNSTILE_ACTION || DEFAULT_REGISTRATION_POLICY.turnstileAction).trim() || 'register',
    turnstileTokenTtlSec: DEFAULT_REGISTRATION_POLICY.turnstileTokenTtlSec,
    turnstileMaxAgeSec: DEFAULT_REGISTRATION_POLICY.turnstileMaxAgeSec
  };
}

function expandIpv6ToPrefix64(rawIp) {
  const ip = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!ip.includes(':') || !/^[0-9a-f:.]+$/.test(ip)) return '';
  let work = ip;
  if (work.includes('.')) {
    const lastColon = work.lastIndexOf(':');
    const v4Part = work.slice(lastColon + 1);
    if (!IPV4_RE.test(v4Part)) return '';
    const oct = v4Part.split('.').map(Number);
    const h1 = ((oct[0] << 8) | oct[1]).toString(16);
    const h2 = ((oct[2] << 8) | oct[3]).toString(16);
    work = `${work.slice(0, lastColon + 1)}${h1}:${h2}`;
  }
  const halves = work.split('::');
  if (halves.length > 2) return '';
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 0)) return '';
  const groups = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right].map((g) => g.padStart(4, '0'));
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{4}$/.test(g))) return '';
  return `${groups.slice(0, 4).join(':')}::/64`;
}

/**
 * Extract ONLY the Cloudflare-verified client IP (`CF-Connecting-IP`).
 * Never trusts spoofable headers such as `X-Forwarded-For`, `X-Real-IP`, or `True-Client-IP`.
 */
export function getTrustedCloudflareIp(req) {
  if (!req || !req.headers) return null;
  const raw = String(req.headers.get('cf-connecting-ip') || '').trim();
  if (!raw || raw.length > 64) return null;
  if (IPV4_RE.test(raw)) return raw;
  const v6Prefix = expandIpv6ToPrefix64(raw);
  if (v6Prefix) return raw.replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  return null;
}

export function normalizeIpForRateLimit(ip) {
  if (!ip) return 'missing';
  if (IPV4_RE.test(ip)) return ip;
  const v6 = expandIpv6ToPrefix64(ip);
  return v6 || 'missing';
}

export async function hashIdentifier(env, namespace, value) {
  const digest = await sha256Hex(`${namespace}:${String(value || '').toLowerCase()}`);
  try {
    const mac = await hmacSign(env, `reg_id:${namespace}:${digest}`);
    return mac.slice(0, 32);
  } catch {
    return digest.slice(0, 32);
  }
}

export async function resolveRegistrationSession(req, env, url, policy) {
  const rawCookie = String(getCookie(req, REG_SESSION_COOKIE) || '').trim();
  if (rawCookie) {
    const dot = rawCookie.indexOf('.');
    if (dot > 0) {
      const id = rawCookie.slice(0, dot);
      const sig = rawCookie.slice(dot + 1);
      if (REG_SESSION_ID_RE.test(id) && sig) {
        const expected = await hmacSign(env, `${REG_SESSION_COOKIE}:${id}`);
        if (teq(sig, expected)) {
          return { id, setCookieHeader: null, isNew: false };
        }
      }
    }
  }
  const id = rand(24);
  const sig = await hmacSign(env, `${REG_SESSION_COOKIE}:${id}`);
  const maxAge = policy?.sessionCookieMaxAgeSec || DEFAULT_REGISTRATION_POLICY.sessionCookieMaxAgeSec;
  return {
    id,
    setCookieHeader: `${REG_SESSION_COOKIE}=${id}.${sig}; ${cookieOpts(url, maxAge)}`,
    isNew: true
  };
}

export function getTurnstilePublicSiteKey(env) {
  const key = typeof env?.TURNSTILE_SITE_KEY === 'string' ? env.TURNSTILE_SITE_KEY.trim() : '';
  return key || null;
}

export function isTurnstileConfigured(env) {
  return Boolean(
    typeof env?.TURNSTILE_SECRET_KEY === 'string' &&
      env.TURNSTILE_SECRET_KEY.trim().length > 0 &&
      getTurnstilePublicSiteKey(env)
  );
}

function getAllowedTurnstileHostnames(env, url) {
  const allowed = new Set();
  if (url?.hostname) allowed.add(String(url.hostname).toLowerCase());
  const addFromUrl = (raw) => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    try {
      const h = new URL(raw.trim()).hostname.toLowerCase();
      if (h) allowed.add(h);
    } catch {}
  };
  addFromUrl(env?.WEB_APP_URL);
  addFromUrl(env?.APP_URL);
  if (typeof env?.TURNSTILE_HOSTNAMES === 'string' && env.TURNSTILE_HOSTNAMES.trim()) {
    for (const part of env.TURNSTILE_HOSTNAMES.split(',')) {
      const h = part.trim().toLowerCase();
      if (h) allowed.add(h);
    }
  }
  return allowed;
}

function makeTurnstileError(status, message, code, env) {
  return new HttpError(status, message, {
    code,
    turnstileRequired: code !== 'TURNSTILE_UNAVAILABLE',
    ...(getTurnstilePublicSiteKey(env) ? { siteKey: getTurnstilePublicSiteKey(env) } : {})
  });
}

export async function verifyTurnstileToken({ env, req, url, token, policy, now = nowS() }) {
  if (!isTurnstileConfigured(env)) {
    throw makeTurnstileError(
      503,
      'برای ادامه ثبت‌نام، تأیید امنیتی لازم است اما سرویس Turnstile روی سرور پیکربندی نشده است.',
      'TURNSTILE_UNAVAILABLE',
      env
    );
  }
  const rawToken = typeof token === 'string' ? token.trim() : '';
  if (!TURNSTILE_TOKEN_RE.test(rawToken)) {
    throw makeTurnstileError(
      403,
      'برای ادامه ثبت‌نام، لطفاً تأیید امنیتی را تکمیل کنید.',
      'TURNSTILE_REQUIRED',
      env
    );
  }

  const secret = env.TURNSTILE_SECRET_KEY.trim();
  const trustedIp = getTrustedCloudflareIp(req);
  const body = new URLSearchParams({
    secret,
    response: rawToken,
    ...(trustedIp ? { remoteip: trustedIp } : {})
  });

  let res;
  let data;
  try {
    res = await fetch(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) throw new Error(`turnstile_http_${res.status}`);
    data = await res.json();
  } catch {
    throw makeTurnstileError(
      503,
      'تأیید امنیتی موقتاً در دسترس نیست؛ لطفاً چند لحظه بعد دوباره تلاش کنید.',
      'TURNSTILE_UNAVAILABLE',
      env
    );
  }

  if (!data || data.success !== true) {
    throw makeTurnstileError(
      403,
      'تأیید امنیتی نامعتبر یا منقضی شده است؛ لطفاً دوباره تلاش کنید.',
      'TURNSTILE_FAILED',
      env
    );
  }

  const expectedAction = policy?.turnstileAction || DEFAULT_REGISTRATION_POLICY.turnstileAction;
  if (String(data.action || '') !== expectedAction) {
    throw makeTurnstileError(
      403,
      'تأیید امنیتی با این درخواست هم‌خوانی ندارد؛ لطفاً دوباره تلاش کنید.',
      'TURNSTILE_FAILED',
      env
    );
  }

  const allowedHosts = getAllowedTurnstileHostnames(env, url);
  const returnedHost = String(data.hostname || '').trim().toLowerCase();
  if (!returnedHost || !allowedHosts.has(returnedHost)) {
    throw makeTurnstileError(
      403,
      'دامنه تأیید امنیتی نامعتبر است؛ لطفاً دوباره تلاش کنید.',
      'TURNSTILE_FAILED',
      env
    );
  }

  if (data.challenge_ts) {
    const challengeSec = Math.floor(Date.parse(String(data.challenge_ts)) / 1000);
    const maxAge = policy?.turnstileMaxAgeSec || DEFAULT_REGISTRATION_POLICY.turnstileMaxAgeSec;
    if (!Number.isFinite(challengeSec) || now - challengeSec > maxAge || challengeSec - now > 60) {
      throw makeTurnstileError(
        403,
        'تأیید امنیتی منقضی شده است؛ لطفاً دوباره تلاش کنید.',
        'TURNSTILE_FAILED',
        env
      );
    }
  }

  // Atomic durable single-use replay protection in D1 (fail closed on DB errors)
  const tokenHash = await sha256Hex(rawToken);
  const replayRes = await consumeRateLimitBounded(
    env,
    `reg_ts_used:${tokenHash.slice(0, 48)}`,
    1,
    policy?.turnstileTokenTtlSec || DEFAULT_REGISTRATION_POLICY.turnstileTokenTtlSec,
    { now }
  );
  if (!replayRes.allowed) {
    throw makeTurnstileError(
      403,
      'این تأیید امنیتی قبلاً استفاده شده است؛ لطفاً دوباره تأیید کنید.',
      'TURNSTILE_FAILED',
      env
    );
  }

  return true;
}

/**
 * Enforce multi-layer registration anti-abuse controls:
 * 1. Trusted Cloudflare IP (HMAC-hashed, IPv6 /64 normalized)
 * 2. Signed HttpOnly anonymous registration session cookie (HMAC-hashed)
 * 3. Per-email 10-minute cooldown + 5/day verification email limit
 * 4. Behavioral distinct-email spray detection on IP & session
 * 5. Adaptive Turnstile challenge on soft threshold breach (fail-closed)
 * 6. Strict atomic D1 counters — never silently downgrades to isolate memory
 */
export async function enforceRegistrationGuard({ req, env, url, email, turnstileToken, session: providedSession = null, now = nowS() }) {
  if (!env || !env.DB) {
    throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  }
  const policy = getRegistrationPolicy(env);
  const session = providedSession || (await resolveRegistrationSession(req, env, url, policy));
  const trustedIp = getTrustedCloudflareIp(req);
  const ipKeyRaw = normalizeIpForRateLimit(trustedIp);

  const [ipHash, sessionHash, emailHash] = await Promise.all([
    hashIdentifier(env, 'ip', ipKeyRaw),
    hashIdentifier(env, 'sess', session.id),
    hashIdentifier(env, 'em', email)
  ]);

  const ipCountKey = `reg_ip_cnt:${ipHash}`;
  const ipDistinctKey = `reg_ip_dist:${ipHash}`;
  const ipEmailSeenKey = `reg_ip_em:${ipHash}:${emailHash}`;
  const sessCountKey = `reg_sess_cnt:${sessionHash}`;
  const sessDistinctKey = `reg_sess_dist:${sessionHash}`;
  const sessEmailSeenKey = `reg_sess_em:${sessionHash}:${emailHash}`;
  const emailCooldownKey = `reg_em_cd:${emailHash}`;
  const emailDailyKey = `reg_em_day:${emailHash}`;

  const [ipState, ipDistState, ipSeenState, sessState, sessDistState, sessSeenState] = await Promise.all([
    peekRateLimit(env, ipCountKey, now),
    peekRateLimit(env, ipDistinctKey, now),
    peekRateLimit(env, ipEmailSeenKey, now),
    peekRateLimit(env, sessCountKey, now),
    peekRateLimit(env, sessDistinctKey, now),
    peekRateLimit(env, sessEmailSeenKey, now)
  ]);

  // Hard cap fast-path before asking user to solve Turnstile unnecessarily
  if (ipState.count >= policy.ipHardLimit) {
    const retryAfter = Math.max(1, ipState.resetAt - now);
    throw new HttpError(429, 'تعداد تلاش‌های ثبت‌نام از این شبکه بیش از حد مجاز است؛ لطفاً بعداً تلاش کنید.', {
      code: 'RATE_LIMITED',
      scope: 'ip',
      retryAfter
    });
  }
  if (sessState.count >= policy.sessionHardLimit) {
    const retryAfter = Math.max(1, sessState.resetAt - now);
    throw new HttpError(429, 'تعداد تلاش‌های ثبت‌نام از این مرورگر بیش از حد مجاز است؛ لطفاً بعداً تلاش کنید.', {
      code: 'RATE_LIMITED',
      scope: 'session',
      retryAfter
    });
  }

  const ipSoftReached =
    ipState.count >= policy.ipSoftLimit ||
    (!ipSeenState.active && ipDistState.count >= policy.ipDistinctEmailSoftLimit);
  const sessSoftReached =
    sessState.count >= policy.sessionSoftLimit ||
    (!sessSeenState.active && sessDistState.count >= policy.sessionDistinctEmailSoftLimit);
  const missingTrustedIp = ipKeyRaw === 'missing';
  const requiresTurnstile = ipSoftReached || sessSoftReached || missingTrustedIp;

  let turnstileVerified = false;
  if (requiresTurnstile) {
    if (!turnstileToken) {
      throw makeTurnstileError(
        403,
        'برای ادامه ثبت‌نام، لطفاً تأیید امنیتی را تکمیل کنید.',
        'TURNSTILE_REQUIRED',
        env
      );
    }
    await verifyTurnstileToken({ env, req, url, token: turnstileToken, policy, now });
    turnstileVerified = true;
  }

  // Atomic bounded counters — strictly race-free under concurrent requests.
  // Before Turnstile is passed, only up to the soft threshold may win atomically!
  const effectiveIpCap = turnstileVerified ? policy.ipHardLimit : policy.ipSoftLimit;
  const effectiveSessCap = turnstileVerified ? policy.sessionHardLimit : policy.sessionSoftLimit;

  const ipConsume = await consumeRateLimitBounded(env, ipCountKey, effectiveIpCap, policy.ipWindowSec, { now });
  if (!ipConsume.allowed) {
    if (!turnstileVerified && ipConsume.count < policy.ipHardLimit) {
      throw makeTurnstileError(
        403,
        'برای ادامه ثبت‌نام، لطفاً تأیید امنیتی را تکمیل کنید.',
        'TURNSTILE_REQUIRED',
        env
      );
    }
    throw new HttpError(429, 'تعداد تلاش‌های ثبت‌نام از این شبکه بیش از حد مجاز است؛ لطفاً بعداً تلاش کنید.', {
      code: 'RATE_LIMITED',
      scope: 'ip',
      retryAfter: ipConsume.retryAfter
    });
  }

  const sessConsume = await consumeRateLimitBounded(env, sessCountKey, effectiveSessCap, policy.sessionWindowSec, { now });
  if (!sessConsume.allowed) {
    if (!turnstileVerified && sessConsume.count < policy.sessionHardLimit) {
      throw makeTurnstileError(
        403,
        'برای ادامه ثبت‌نام، لطفاً تأیید امنیتی را تکمیل کنید.',
        'TURNSTILE_REQUIRED',
        env
      );
    }
    throw new HttpError(429, 'تعداد تلاش‌های ثبت‌نام از این مرورگر بیش از حد مجاز است؛ لطفاً بعداً تلاش کنید.', {
      code: 'RATE_LIMITED',
      scope: 'session',
      retryAfter: sessConsume.retryAfter
    });
  }

  // Track distinct emails per IP & session (hashed pairs, never raw IP or raw email)
  const ipSeenMark = await consumeRateLimitBounded(env, ipEmailSeenKey, 1, policy.ipWindowSec, { now });
  if (ipSeenMark.allowed) {
    await consumeRateLimitBounded(env, ipDistinctKey, policy.ipHardLimit + 10, policy.ipWindowSec, { now });
  }
  const sessSeenMark = await consumeRateLimitBounded(env, sessEmailSeenKey, 1, policy.sessionWindowSec, { now });
  if (sessSeenMark.allowed) {
    await consumeRateLimitBounded(env, sessDistinctKey, policy.sessionHardLimit + 10, policy.sessionWindowSec, { now });
  }

  // Per-email 10-minute cooldown (atomic)
  const cdRes = await consumeCooldownAtomic(env, emailCooldownKey, policy.emailCooldownSec, { now });
  if (!cdRes.allowed) {
    const mins = Math.max(1, Math.ceil(cdRes.retryAfter / 60));
    throw new HttpError(429, `لطفاً ${mins} دقیقه دیگر برای درخواست مجدد کد ثبت‌نام صبر کنید.`, {
      code: 'EMAIL_COOLDOWN',
      scope: 'email_cooldown',
      retryAfter: cdRes.retryAfter
    });
  }

  // Per-email daily cap (5 verification emails / 24h, atomic)
  const dayRes = await consumeRateLimitBounded(env, emailDailyKey, policy.emailDailyLimit, policy.emailDailyWindowSec, { now });
  if (!dayRes.allowed) {
    throw new HttpError(429, 'سقف روزانه ارسال کد تأیید برای این ایمیل تکمیل شده است؛ لطفاً ۲۴ ساعت دیگر تلاش کنید.', {
      code: 'EMAIL_DAILY_LIMIT',
      scope: 'email_daily',
      retryAfter: dayRes.retryAfter
    });
  }

  return {
    policy,
    session,
    ipHash,
    sessionHash,
    emailHash,
    turnstileVerified,
    ipCount: ipConsume.count,
    sessionCount: sessConsume.count,
    emailDailyCount: dayRes.count
  };
}
