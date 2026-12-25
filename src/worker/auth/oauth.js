// Google OAuth (Web + Android App Links), one-time exchange codes, and assetlinks.json
import {
  enc,
  SEC_HEADERS,
  b64u,
  teq,
  sha256,
  sha256Hex,
  isValidAndroidPackageName,
  buildAndroidAssetLinks,
  isValidAppExchangeCode,
  createSignedOAuthState,
  verifySignedOAuthState,
  encryptAppExchangeToken,
  decryptAppExchangeToken,
  encryptOAuthCallbackPayload,
  decryptOAuthCallbackPayload,
  cleanEmail,
  isEmail
} from '../../shared/security/index.js';
import { nowS, rand, esc, json, readJson, HttpError, cookieOpts, getCookie, clientIp } from '../http.js';
import { ensureAppAuthCodesTable } from '../db/migrations.js';
import { rateLimit } from '../db/rate-limit.js';
import {
  getAuthSecret,
  isSessionRevoked,
  revokeSessionHash,
  isUserSuspended,
  resolveAdminStatus,
  verifySignedToken,
  sessionCookie,
  upsertUser
} from './session.js';

export const APP_AUTH_CODE_TTL_S = 60;
const OAUTH_WEB_BIND_COOKIE = 'oauth_web_bind';
const OAUTH_WEB_BIND_RE = /^[A-Za-z0-9_-]{32,128}$/;
const OAUTH_CALLBACK_INFLIGHT_STALE_MS = 15000;
const OAUTH_CALLBACK_LEASE_S = 15;
const OAUTH_ANDROID_DUPLICATE_WINDOW_S = 15;
const OAUTH_WEB_DUPLICATE_WINDOW_S = 15;
const OAUTH_CALLBACK_FOLLOWER_MAX_WAIT_MS = 8500;
const OAUTH_CALLBACK_CACHE_MAX = 200;

const inFlightOAuthCallbacks = new Map();

export function resetOAuthState() {
  inFlightOAuthCallbacks.clear();
}

export const APP_AUTH_ERROR_MESSAGES = {
  denied: 'ورود با حساب گوگل لغو شد یا دسترسی تأیید نشد.',
  google_not_configured: 'ورود با گوگل روی سرور پیکربندی نشده است.',
  state: 'نشست ورود منقضی شده است؛ لطفاً دوباره از داخل اپلیکیشن تلاش کنید.',
  token: 'تأیید ورود با گوگل ناموفق بود؛ لطفاً دوباره تلاش کنید.',
  claims: 'اطلاعات حساب گوگل معتبر نبود.',
  invalid: 'درخواست ورود نامعتبر است؛ لطفاً دوباره تلاش کنید.'
};

export function getAppOriginBaseUrl(env, url) {
  return env && typeof env.APP_URL === 'string' && env.APP_URL.trim()
    ? env.APP_URL.trim().replace(/\/+$/, '')
    : url.origin;
}

function parseHttpBaseUrl(rawValue, { originOnly = false } = {}) {
  if (typeof rawValue !== 'string' || !rawValue.trim()) return '';
  try {
    const parsed = new URL(rawValue.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    if (originOnly) return parsed.origin;
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return '';
  }
}

export function hasExplicitWebAppUrl(env) {
  return Boolean(parseHttpBaseUrl(env?.WEB_APP_URL, { originOnly: true }));
}

export function getWebOriginBaseUrl(env, url) {
  return parseHttpBaseUrl(env?.WEB_APP_URL, { originOnly: true }) || url.origin;
}

export function buildWebRedirectUrl(env, url, pathAndQuery) {
  const suffix = String(pathAndQuery || '/').startsWith('/') ? String(pathAndQuery || '/') : `/${String(pathAndQuery || '')}`;
  return hasExplicitWebAppUrl(env) ? `${getWebOriginBaseUrl(env, url)}${suffix}` : suffix;
}

export function getAppCallbackBaseUrl(env, url) {
  return `${getAppOriginBaseUrl(env, url)}/auth/app-callback`;
}

function isPrefetchRequest(req) {
  if (!req || !req.headers) return false;
  const secPurpose = (req.headers.get('sec-purpose') || '').toLowerCase();
  const purpose = (req.headers.get('purpose') || req.headers.get('x-purpose') || '').toLowerCase();
  return secPurpose.includes('prefetch') || secPurpose.includes('prerender') || purpose.includes('prefetch');
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseSharedOAuthCallbackState(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('cb:')) return null;
  const parts = raw.split(':');
  const kind = parts[1];
  if (kind === 'pending' && parts.length === 4) {
    const leaseUntil = Number(parts[3]);
    if (!parts[2] || !Number.isFinite(leaseUntil)) return null;
    return { kind: 'pending', codeHash: parts[2], leaseUntil };
  }
  if (kind === 'android' && parts.length === 5) {
    if (!parts[2] || !parts[3] || !parts[4]) return null;
    return { kind: 'android', codeHash: parts[2], appCodeHash: parts[3], encPayload: parts[4] };
  }
  if (kind === 'web' && parts.length === 6) {
    if (!parts[2] || !parts[3] || !parts[4] || !parts[5]) return null;
    return { kind: 'web', codeHash: parts[2], webCodeHash: parts[3], bindHash: parts[4], encPayload: parts[5] };
  }
  if (kind === 'err' && parts.length === 4) {
    if (!parts[2] || !parts[3]) return null;
    return { kind: 'err', codeHash: parts[2], errCode: parts[3] };
  }
  return null;
}

function resolveAndroidCallbackTarget(env, url) {
  const pkg = isValidAndroidPackageName(env?.ANDROID_PACKAGE_NAME) ? env.ANDROID_PACKAGE_NAME.trim() : '';
  let targetHost = url.host;
  if (env && typeof env.APP_URL === 'string' && env.APP_URL.trim()) {
    try {
      targetHost = new URL(env.APP_URL.trim()).host;
    } catch {}
  }
  return { pkg, targetHost };
}

function buildAndroidAppLinkIntentUri(targetHost, pkg, queryKey, queryVal) {
  if (!pkg || !targetHost) return '';
  return `intent://${targetHost}/auth/app-callback?${queryKey}=${encodeURIComponent(queryVal)}#Intent;scheme=https;package=${pkg};end`;
}

function buildAndroidAutoReturnIntentUri(env, url, queryKey, queryVal) {
  const { pkg, targetHost } = resolveAndroidCallbackTarget(env, url);
  const httpsCallbackUrl = `${getAppCallbackBaseUrl(env, url)}?${queryKey}=${encodeURIComponent(queryVal)}`;
  if (!pkg || !targetHost) return httpsCallbackUrl;
  return `intent://${targetHost}/auth/app-callback?${queryKey}=${encodeURIComponent(queryVal)}#Intent;scheme=https;package=${pkg};S.browser_fallback_url=${encodeURIComponent(httpsCallbackUrl)};end`;
}

function decodeJwt(t) {
  const p = t.split('.')[1];
  const bin = atob(p.replace(/-/g, '+').replace(/_/g, '/'));
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
}

export async function googleStart(env, url, req) {
  const secret = getAuthSecret(env);
  const rawApp = (url.searchParams.get('app') || '').trim().toLowerCase();
  if (rawApp && rawApp !== 'android') {
    return new Response(null, {
      status: 302,
      headers: {
        location: buildWebRedirectUrl(env, url, '/?auth_error=invalid'),
        'cache-control': 'no-store, no-cache, private, must-revalidate',
        'referrer-policy': 'no-referrer'
      }
    });
  }
  const flow = rawApp === 'android' ? 'android' : 'web';
  if (flow === 'web' && hasExplicitWebAppUrl(env)) {
    const webBase = getWebOriginBaseUrl(env, url);
    if (url.origin !== webBase) {
      return new Response(null, {
        status: 302,
        headers: {
          location: `${webBase}/api/auth/google/start`,
          'cache-control': 'no-store, no-cache, private, must-revalidate',
          'referrer-policy': 'no-referrer'
        }
      });
    }
  }
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.DB) {
    const loc =
      flow === 'android'
        ? `${getAppCallbackBaseUrl(env, url)}?error=google_not_configured`
        : buildWebRedirectUrl(env, url, '/?auth_error=google_not_configured');
    return new Response(null, {
      status: 302,
      headers: {
        location: loc,
        'cache-control': 'no-store, no-cache, private, must-revalidate',
        'referrer-policy': 'no-referrer'
      }
    });
  }
  if (req) {
    await rateLimit(env, `ip:google_start:${clientIp(req)}`, 25, 900, true, { strict: true });
  }
  const now = nowS();
  const state = await createSignedOAuthState(secret, flow, 600, now);
  const verifier = rand(48);
  await env.DB
    .prepare('INSERT INTO oauth_states(state_hash,verifier,expires_at) VALUES(?,?,?)')
    .bind(await sha256(state), verifier, now + 600)
    .run();
  const challenge = b64u(await crypto.subtle.digest('SHA-256', enc.encode(verifier)));
  const oauthOrigin = flow === 'android' ? getAppOriginBaseUrl(env, url) : getWebOriginBaseUrl(env, url);
  const q = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: `${oauthOrigin}/api/auth/google/callback`,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account'
  });
  const startHeaders = new Headers({
    location: 'https://accounts.google.com/o/oauth2/v2/auth?' + q,
    'cache-control': 'no-store, no-cache, private, must-revalidate',
    'referrer-policy': 'no-referrer'
  });
  startHeaders.append('set-cookie', `oauth_state=${state}; ${cookieOpts(url, 600)}`);
  if (flow === 'web') {
    const webBind = rand(32);
    startHeaders.append('set-cookie', `${OAUTH_WEB_BIND_COOKIE}=${webBind}; ${cookieOpts(url, 600)}`);
  }
  return new Response(null, {
    status: 302,
    headers: startHeaders
  });
}

export async function googleCallback(env, url, req) {
  if (isPrefetchRequest(req)) {
    return new Response(null, {
      status: 204,
      headers: {
        'cache-control': 'no-store, no-cache, private, must-revalidate',
        'referrer-policy': 'no-referrer'
      }
    });
  }

  const secret = getAuthSecret(env);
  if (env && env.DB) {
    await rateLimit(env, `ip:google_cb:${clientIp(req)}`, 30, 900, true, { strict: true });
  }
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const now = nowS();
  const parsedState = state ? await verifySignedOAuthState(secret, state, now, { allowExpired: true }) : null;
  const isAndroid = parsedState?.flow === 'android';

  const buildRedirectResponse = ({ location, sidCookie = null, clearStateCookie = true, clearWebBindCookie = false }) => {
    const headers = {
      location,
      'cache-control': 'no-store, no-cache, private, must-revalidate',
      'referrer-policy': 'no-referrer'
    };
    if (sidCookie) headers['set-cookie'] = sidCookie;
    const res = new Response(null, { status: 302, headers });
    if (clearStateCookie) {
      res.headers.append('set-cookie', `oauth_state=; ${cookieOpts(url, 0)}`);
    }
    if (clearWebBindCookie) {
      res.headers.append('set-cookie', `${OAUTH_WEB_BIND_COOKIE}=; ${cookieOpts(url, 0)}`);
    }
    return res;
  };

  const buildErrorOutcome = (errCode) => {
    const safeCode = Object.prototype.hasOwnProperty.call(APP_AUTH_ERROR_MESSAGES, errCode) ? errCode : 'invalid';
    const location = isAndroid
      ? `${getAppCallbackBaseUrl(env, url)}?error=${encodeURIComponent(safeCode)}`
      : buildWebRedirectUrl(env, url, `/?auth_error=${encodeURIComponent(safeCode)}`);
    return { ok: false, location, clearWebBindCookie: !isAndroid };
  };

  const fail = (errCode) => buildRedirectResponse(buildErrorOutcome(errCode));

  const cookieState = getCookie(req, 'oauth_state');
  const cookieMatchesState = Boolean(state && parsedState && teq(cookieState, state));
  const webBind = !isAndroid ? String(getCookie(req, OAUTH_WEB_BIND_COOKIE) || '').trim() : '';
  const hasValidWebBind = isAndroid || OAUTH_WEB_BIND_RE.test(webBind);

  if (url.searchParams.get('error')) {
    if (env.DB && cookieMatchesState) {
      try {
        await env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=?').bind(await sha256(state)).run();
      } catch {}
    }
    return fail('denied');
  }
  if (!env.DB) return fail('invalid');
  if (parsedState?.expired) {
    if (cookieMatchesState) {
      try {
        await env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=?').bind(await sha256(state)).run();
      } catch {}
    }
    return fail('state');
  }
  if (!code || !state || !parsedState || parsedState.expired || !cookieMatchesState || !hasValidWebBind) return fail('invalid');
  const webBindHash = isAndroid ? '' : await sha256Hex(webBind);

  const stateHash = await sha256(state);
  const codeHashForDedup = await sha256(code);

  // مسیر سریع درون همان isolate برای ادغام درخواست‌های هم‌زمان بدون polling اضافی روی D1
  const existingInFlight = inFlightOAuthCallbacks.get(stateHash);
  if (existingInFlight && Date.now() - existingInFlight.startedAt < OAUTH_CALLBACK_INFLIGHT_STALE_MS) {
    if (!teq(existingInFlight.codeHash, codeHashForDedup)) {
      return fail('invalid');
    }
    const outcome = await existingInFlight.promise;
    return buildRedirectResponse(outcome);
  }

  const resolveCompletedSharedRow = async (row) => {
    const curNow = nowS();
    if (!row || Number(row.expires_at) <= curNow) {
      if (row) {
        try {
          await env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=?').bind(stateHash).run();
        } catch {}
      }
      return buildErrorOutcome('state');
    }
    const parsed = parseSharedOAuthCallbackState(row.verifier);
    if (!parsed) return buildErrorOutcome('state');
    if (!teq(parsed.codeHash, codeHashForDedup)) return buildErrorOutcome('invalid');

    if (parsed.kind === 'err') {
      return buildErrorOutcome(parsed.errCode);
    }

    if (parsed.kind === 'android') {
      if (!isAndroid) return buildErrorOutcome('invalid');
      let stillValid = null;
      try {
        stillValid = await env.DB
          .prepare('SELECT 1 AS ok FROM app_auth_codes WHERE code_hash=? AND consumed_at IS NULL AND expires_at>? LIMIT 1')
          .bind(parsed.appCodeHash, curNow)
          .first();
      } catch {}
      if (!stillValid) {
        try {
          await env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=?').bind(stateHash).run();
        } catch {}
        return buildErrorOutcome('state');
      }
      const rawExchangeCode = await decryptOAuthCallbackPayload(secret, state, code, stateHash, parsed.encPayload);
      if (!rawExchangeCode || !isValidAppExchangeCode(rawExchangeCode)) {
        return buildErrorOutcome('state');
      }
      if (!teq(await sha256Hex(rawExchangeCode), parsed.appCodeHash)) {
        return buildErrorOutcome('state');
      }
      return {
        ok: true,
        location: buildAndroidAutoReturnIntentUri(env, url, 'code', rawExchangeCode)
      };
    }

    if (parsed.kind === 'web') {
      if (isAndroid || !webBindHash || !teq(parsed.bindHash, webBindHash)) return buildErrorOutcome('invalid');
      let webRow = null;
      try {
        webRow = await env.DB
          .prepare('SELECT session_id_hash FROM app_auth_codes WHERE code_hash=? AND consumed_at IS NULL AND expires_at>? LIMIT 1')
          .bind(parsed.webCodeHash, curNow)
          .first();
      } catch {}
      if (!webRow || !webRow.session_id_hash || isSessionRevoked(webRow.session_id_hash)) {
        try {
          await env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=?').bind(stateHash).run();
        } catch {}
        return buildErrorOutcome('state');
      }
      const rawExchangeCode = await decryptOAuthCallbackPayload(secret, state, code, stateHash, parsed.encPayload);
      if (!rawExchangeCode || !isValidAppExchangeCode(rawExchangeCode)) {
        return buildErrorOutcome('state');
      }
      if (!teq(await sha256Hex(rawExchangeCode), parsed.webCodeHash)) {
        return buildErrorOutcome('state');
      }
      return {
        ok: true,
        location: buildWebRedirectUrl(env, url, `/#login_code=${encodeURIComponent(rawExchangeCode)}`),
        clearWebBindCookie: false
      };
    }

    return buildErrorOutcome('state');
  };

  const waitForSharedOutcome = async (initialRow) => {
    const backoffMs = [60, 100, 140, 200, 250];
    const startedMs = Date.now();
    let attempt = 0;
    let row = initialRow;
    while (true) {
      if (!row) return buildErrorOutcome('state');
      const parsed = parseSharedOAuthCallbackState(row.verifier);
      if (!parsed) return buildErrorOutcome('state');
      if (!teq(parsed.codeHash, codeHashForDedup)) return buildErrorOutcome('invalid');
      if (parsed.kind !== 'pending') {
        return resolveCompletedSharedRow(row);
      }
      const curNow = nowS();
      if (curNow >= parsed.leaseUntil || curNow >= Number(row.expires_at) || Date.now() - startedMs >= OAUTH_CALLBACK_FOLLOWER_MAX_WAIT_MS) {
        return buildErrorOutcome('state');
      }
      const delay = backoffMs[Math.min(attempt, backoffMs.length - 1)];
      attempt++;
      await sleepMs(delay);
      row = await env.DB
        .prepare('SELECT verifier, expires_at FROM oauth_states WHERE state_hash=?')
        .bind(stateHash)
        .first();
    }
  };

  const persistErrorState = async (errCode) => {
    const safeCode = Object.prototype.hasOwnProperty.call(APP_AUTH_ERROR_MESSAGES, errCode) ? errCode : 'invalid';
    try {
      await env.DB
        .prepare('UPDATE oauth_states SET verifier=?, expires_at=? WHERE state_hash=?')
        .bind(`cb:err:${codeHashForDedup}:${safeCode}`, nowS() + OAUTH_ANDROID_DUPLICATE_WINDOW_S, stateHash)
        .run();
    } catch {}
    return buildErrorOutcome(safeCode);
  };

  const runCallback = async () => {
    const existingRow = await env.DB
      .prepare('SELECT verifier, expires_at FROM oauth_states WHERE state_hash=?')
      .bind(stateHash)
      .first();
    if (!existingRow) return buildErrorOutcome('state');

    if (typeof existingRow.verifier === 'string' && existingRow.verifier.startsWith('cb:')) {
      return waitForSharedOutcome(existingRow);
    }

    if (Number(existingRow.expires_at) <= now) {
      try {
        await env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=? AND expires_at<=?').bind(stateHash, now).run();
      } catch {}
      return buildErrorOutcome('state');
    }

    const rawVerifier = existingRow.verifier;
    const leaseUntil = now + OAUTH_CALLBACK_LEASE_S;
    // تصاحب اتمیک state در D1 میان تمام isolateها (Compare-And-Swap)؛ فقط یک isolate برنده می‌شود و PKCE verifier را مصرف می‌کند
    const claimed = await env.DB
      .prepare('UPDATE oauth_states SET verifier=?, expires_at=? WHERE state_hash=? AND verifier=? AND expires_at>? RETURNING state_hash')
      .bind(`cb:pending:${codeHashForDedup}:${leaseUntil}`, leaseUntil, stateHash, rawVerifier, now)
      .first();

    if (!claimed) {
      const updatedRow = await env.DB
        .prepare('SELECT verifier, expires_at FROM oauth_states WHERE state_hash=?')
        .bind(stateHash)
        .first();
      return waitForSharedOutcome(updatedRow);
    }

    try {
      const oauthOrigin = isAndroid ? getAppOriginBaseUrl(env, url) : getWebOriginBaseUrl(env, url);
      const redirect = `${oauthOrigin}/api/auth/google/callback`;
      let tr;
      try {
        tr = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            code,
            client_id: env.GOOGLE_CLIENT_ID,
            client_secret: env.GOOGLE_CLIENT_SECRET,
            redirect_uri: redirect,
            grant_type: 'authorization_code',
            code_verifier: rawVerifier
          }),
          signal: AbortSignal.timeout(8000)
        });
      } catch {
        return persistErrorState('token');
      }
      if (!tr.ok) return persistErrorState('token');
      let claims;
      try {
        claims = decodeJwt((await tr.json()).id_token || '..');
      } catch {
        return persistErrorState('token');
      }
      const okIss = ['https://accounts.google.com', 'accounts.google.com'].includes(claims.iss);
      if (
        !okIss ||
        claims.aud !== env.GOOGLE_CLIENT_ID ||
        !Number.isFinite(claims.exp) ||
        claims.exp < nowS() ||
        claims.email_verified !== true ||
        typeof claims.sub !== 'string' ||
        !isEmail(claims.email)
      ) {
        return persistErrorState('claims');
      }
      const uid = await upsertUser(env, { email: claims.email, name: claims.name, sub: claims.sub });
      let suspended = false;
      let admStatus = { isAdmin: false, isPrimaryAdmin: false, adminTier: null, role: 'user' };
      try {
        suspended = await isUserSuspended(env, uid, claims.email, true);
        if (!suspended) admStatus = await resolveAdminStatus(env, uid, claims.email, true);
      } catch {
        return persistErrorState('invalid');
      }
      if (suspended) return persistErrorState('denied');
      const sess = await sessionCookie(env, url, uid, {
        email: claims.email,
        name: claims.name,
        isAdmin: admStatus.isAdmin,
        isPrimaryAdmin: admStatus.isPrimaryAdmin,
        adminTier: admStatus.adminTier,
        role: admStatus.role
      });

      if (isAndroid) {
        const rawExchangeCode = rand(32); // 256-bit cryptographic one-time code
        const codeHash = await sha256Hex(rawExchangeCode);
        const tokenEnc = await encryptAppExchangeToken(secret, rawExchangeCode, codeHash, sess.token);
        const createdAt = nowS();
        const expiresAt = createdAt + APP_AUTH_CODE_TTL_S;
        const insertCode = () =>
          env.DB
            .prepare(
              'INSERT INTO app_auth_codes(code_hash,user_id,session_id_hash,token_enc,expires_at,created_at,consumed_at) VALUES(?,?,?,?,?,?,NULL)'
            )
            .bind(codeHash, uid, sess.sidHash, tokenEnc, expiresAt, createdAt)
            .run();
        try {
          await insertCode();
        } catch (err) {
          if (!/no such table:\s*app_auth_codes/i.test(String(err?.message || ''))) {
            return persistErrorState('invalid');
          }
          try {
            await ensureAppAuthCodesTable(env);
            await insertCode();
          } catch {
            return persistErrorState('invalid');
          }
        }
        const location = buildAndroidAutoReturnIntentUri(env, url, 'code', rawExchangeCode);
        try {
          const encCode = await encryptOAuthCallbackPayload(secret, state, code, stateHash, rawExchangeCode);
          const dupExpiresAt = Math.min(createdAt + OAUTH_ANDROID_DUPLICATE_WINDOW_S, expiresAt);
          await env.DB
            .prepare('UPDATE oauth_states SET verifier=?, expires_at=? WHERE state_hash=?')
            .bind(`cb:android:${codeHashForDedup}:${codeHash}:${encCode}`, dupExpiresAt, stateHash)
            .run();
        } catch {
          try {
            await env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=?').bind(stateHash).run();
          } catch {}
        }
        return { ok: true, location };
      }

      const rawWebCode = rand(32); // 256-bit browser-bound single-use code (never puts bearer token in URL)
      const webCodeHash = await sha256Hex(rawWebCode);
      const webTokenEnc = await encryptAppExchangeToken(secret, rawWebCode, `${webCodeHash}:web:${webBindHash}`, sess.token);
      const webCreatedAt = nowS();
      const webExpiresAt = webCreatedAt + APP_AUTH_CODE_TTL_S;
      const insertWebCode = () =>
        env.DB
          .prepare(
            'INSERT INTO app_auth_codes(code_hash,user_id,session_id_hash,token_enc,expires_at,created_at,consumed_at) VALUES(?,?,?,?,?,?,NULL)'
          )
          .bind(webCodeHash, uid, sess.sidHash, `web:${webBindHash}:${webTokenEnc}`, webExpiresAt, webCreatedAt)
          .run();
      try {
        await insertWebCode();
      } catch (err) {
        if (!/no such table:\s*app_auth_codes/i.test(String(err?.message || ''))) {
          return persistErrorState('invalid');
        }
        try {
          await ensureAppAuthCodesTable(env);
          await insertWebCode();
        } catch {
          return persistErrorState('invalid');
        }
      }

      try {
        const encWebCode = await encryptOAuthCallbackPayload(secret, state, code, stateHash, rawWebCode);
        const dupExpiresAt = Math.min(webCreatedAt + OAUTH_WEB_DUPLICATE_WINDOW_S, webExpiresAt);
        await env.DB
          .prepare('UPDATE oauth_states SET verifier=?, expires_at=? WHERE state_hash=?')
          .bind(`cb:web:${codeHashForDedup}:${webCodeHash}:${webBindHash}:${encWebCode}`, dupExpiresAt, stateHash)
          .run();
      } catch {
        try {
          await env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=?').bind(stateHash).run();
        } catch {}
      }

      return {
        ok: true,
        location: buildWebRedirectUrl(env, url, `/#login_code=${encodeURIComponent(rawWebCode)}`),
        sidCookie: sess.cookie,
        clearWebBindCookie: false
      };
    } catch {
      return persistErrorState('invalid');
    }
  };

  if (inFlightOAuthCallbacks.size >= OAUTH_CALLBACK_CACHE_MAX) {
    const nowMs = Date.now();
    for (const [k, v] of inFlightOAuthCallbacks) {
      if (!v || nowMs - v.startedAt >= OAUTH_CALLBACK_INFLIGHT_STALE_MS) {
        inFlightOAuthCallbacks.delete(k);
      }
    }
  }

  const job = {
    codeHash: codeHashForDedup,
    startedAt: Date.now(),
    promise: runCallback()
  };
  inFlightOAuthCallbacks.set(stateHash, job);
  try {
    const outcome = await job.promise;
    return buildRedirectResponse(outcome);
  } finally {
    if (inFlightOAuthCallbacks.get(stateHash) === job) {
      inFlightOAuthCallbacks.delete(stateHash);
    }
  }
}

export async function appAuthExchange(req, env) {
  const secret = getAuthSecret(env);
  if (!env || !env.DB) {
    throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  }
  await rateLimit(env, `ip:app_exchange:${clientIp(req)}`, 15, 300, true, { strict: true });

  const b = await readJson(req);
  const rawCode = typeof b.code === 'string' ? b.code.trim() : '';
  if (!isValidAppExchangeCode(rawCode)) {
    throw new HttpError(400, 'کد احراز هویت نامعتبر است.');
  }

  const codeHash = await sha256Hex(rawCode);
  const now = nowS();
  let consumed = null;
  try {
    consumed = await env.DB
      .prepare(
        "UPDATE app_auth_codes SET consumed_at=? WHERE code_hash=? AND consumed_at IS NULL AND expires_at>? AND created_at<=? AND (expires_at - created_at)<=? AND token_enc NOT LIKE 'web:%' RETURNING code_hash, user_id, session_id_hash, token_enc, created_at, expires_at"
      )
      .bind(now, codeHash, now, now + 5, APP_AUTH_CODE_TTL_S)
      .first();
  } catch (err) {
    if (/no such table:\s*app_auth_codes/i.test(String(err?.message || ''))) {
      throw new HttpError(401, 'کد احراز هویت نامعتبر، منقضی یا قبلاً استفاده شده است.');
    }
    throw new HttpError(503, 'خطا در بررسی کد احراز هویت.');
  }

  if (!consumed) {
    throw new HttpError(401, 'کد احراز هویت نامعتبر، منقضی یا قبلاً استفاده شده است.');
  }

  // پاک‌سازی فوری محتوای رمزنگاری‌شده پس از مصرف اتمیک کد
  try {
    await env.DB.prepare("UPDATE app_auth_codes SET token_enc='' WHERE code_hash=?").bind(codeHash).run();
  } catch {}

  const sessionIdHash = String(consumed.session_id_hash || '');
  if (!sessionIdHash || isSessionRevoked(sessionIdHash)) {
    throw new HttpError(401, 'نشست کاربری معتبر نیست یا باطل شده است.');
  }

  let sRow = null;
  try {
    sRow = await env.DB
      .prepare(
        'SELECT s.id_hash, s.user_id, s.expires_at, u.id, u.email, u.name FROM sessions s INNER JOIN users u ON u.id = s.user_id WHERE s.id_hash=? AND s.user_id=? AND s.expires_at>? LIMIT 1'
      )
      .bind(sessionIdHash, consumed.user_id, now)
      .first();
  } catch {
    throw new HttpError(503, 'خطا در بررسی اعتبار نشست.');
  }

  if (!sRow || !sRow.id || !sRow.email) {
    revokeSessionHash(sessionIdHash);
    throw new HttpError(401, 'نشست کاربری معتبر نیست یا باطل شده است.');
  }

  if (await isUserSuspended(env, sRow.id, sRow.email, true)) {
    revokeSessionHash(sessionIdHash);
    try {
      await env.DB.prepare('DELETE FROM sessions WHERE id_hash=?').bind(sessionIdHash).run();
    } catch {}
    throw new HttpError(403, 'حساب کاربری شما مسدود شده است.');
  }

  const token = await decryptAppExchangeToken(secret, rawCode, codeHash, consumed.token_enc);
  if (!token) {
    throw new HttpError(401, 'نشست کاربری معتبر نیست یا باطل شده است.');
  }

  const verified = await verifySignedToken(env, token);
  if (
    !verified ||
    !verified.sid ||
    !verified.user ||
    !teq(await sha256(verified.sid), sessionIdHash) ||
    String(verified.user.id) !== String(sRow.id) ||
    cleanEmail(verified.user.email) !== cleanEmail(sRow.email)
  ) {
    revokeSessionHash(sessionIdHash);
    throw new HttpError(401, 'نشست کاربری معتبر نیست یا باطل شده است.');
  }

  const admStatus = await resolveAdminStatus(env, sRow.id, sRow.email, true);
  return json(
    {
      ok: true,
      token,
      expiresAt: Number(sRow.expires_at),
      user: {
        id: sRow.id,
        email: sRow.email,
        name: sRow.name || sRow.email.split('@')[0],
        isAdmin: Boolean(admStatus.isAdmin),
        isPrimaryAdmin: Boolean(admStatus.isPrimaryAdmin),
        adminTier: admStatus.adminTier || null,
        role: admStatus.isAdmin ? 'admin' : 'user'
      }
    },
    200
  );
}

export async function webAuthExchange(req, env, url) {
  const secret = getAuthSecret(env);
  if (!env || !env.DB) {
    throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  }
  await rateLimit(env, `ip:web_exchange:${clientIp(req)}`, 15, 300, true, { strict: true });

  const b = await readJson(req);
  const rawCode = typeof b.code === 'string' ? b.code.trim() : '';
  const clearBindHeaders = { 'set-cookie': `${OAUTH_WEB_BIND_COOKIE}=; ${cookieOpts(url, 0)}` };
  const reject = (status, message) => json({ ok: false, error: message }, status, clearBindHeaders);

  if (!isValidAppExchangeCode(rawCode)) {
    return reject(400, 'کد احراز هویت نامعتبر است.');
  }
  const webBind = String(getCookie(req, OAUTH_WEB_BIND_COOKIE) || '').trim();
  if (!OAUTH_WEB_BIND_RE.test(webBind)) {
    return reject(401, 'لینک ورود به این مرورگر تعلق ندارد یا منقضی شده است.');
  }

  const codeHash = await sha256Hex(rawCode);
  const bindHash = await sha256Hex(webBind);
  const now = nowS();

  let row = null;
  try {
    row = await env.DB
      .prepare(
        'SELECT code_hash, user_id, session_id_hash, token_enc, expires_at, created_at, consumed_at FROM app_auth_codes WHERE code_hash=? LIMIT 1'
      )
      .bind(codeHash)
      .first();
  } catch (err) {
    if (/no such table:\s*app_auth_codes/i.test(String(err?.message || ''))) {
      return reject(401, 'کد احراز هویت نامعتبر، منقضی یا قبلاً استفاده شده است.');
    }
    throw new HttpError(503, 'خطا در بررسی کد احراز هویت.');
  }

  if (
    !row ||
    row.consumed_at !== null ||
    Number(row.expires_at) <= now ||
    Number(row.created_at) > now + 5 ||
    Number(row.expires_at) - Number(row.created_at) > APP_AUTH_CODE_TTL_S
  ) {
    return reject(401, 'کد احراز هویت نامعتبر، منقضی یا قبلاً استفاده شده است.');
  }

  const storedEnc = String(row.token_enc || '');
  if (!storedEnc.startsWith('web:')) {
    return reject(401, 'کد احراز هویت نامعتبر است.');
  }
  const parts = storedEnc.split(':');
  if (parts.length !== 3 || !parts[1] || !parts[2] || !teq(parts[1], bindHash)) {
    // Reject without consuming another user's code when opened in a different browser
    return reject(401, 'لینک ورود به این مرورگر تعلق ندارد یا منقضی شده است.');
  }

  const consumed = await env.DB
    .prepare(
      "UPDATE app_auth_codes SET consumed_at=?, token_enc='' WHERE code_hash=? AND consumed_at IS NULL AND expires_at>? AND created_at<=? AND (expires_at - created_at)<=? AND token_enc=? RETURNING code_hash, user_id, session_id_hash"
    )
    .bind(now, codeHash, now, now + 5, APP_AUTH_CODE_TTL_S, storedEnc)
    .first();
  if (!consumed) {
    return reject(401, 'کد احراز هویت نامعتبر، منقضی یا قبلاً استفاده شده است.');
  }

  const sessionIdHash = String(consumed.session_id_hash || '');
  if (!sessionIdHash || isSessionRevoked(sessionIdHash)) {
    return reject(401, 'نشست کاربری معتبر نیست یا باطل شده است.');
  }

  let sRow = null;
  try {
    sRow = await env.DB
      .prepare(
        'SELECT s.id_hash, s.user_id, s.expires_at, u.id, u.email, u.name FROM sessions s INNER JOIN users u ON u.id = s.user_id WHERE s.id_hash=? AND s.user_id=? AND s.expires_at>? LIMIT 1'
      )
      .bind(sessionIdHash, consumed.user_id, now)
      .first();
  } catch {
    throw new HttpError(503, 'خطا در بررسی اعتبار نشست.');
  }

  if (!sRow || !sRow.id || !sRow.email) {
    revokeSessionHash(sessionIdHash);
    return reject(401, 'نشست کاربری معتبر نیست یا باطل شده است.');
  }

  if (await isUserSuspended(env, sRow.id, sRow.email, true)) {
    revokeSessionHash(sessionIdHash);
    try {
      await env.DB.prepare('DELETE FROM sessions WHERE id_hash=?').bind(sessionIdHash).run();
    } catch {}
    return reject(403, 'حساب کاربری شما مسدود شده است.');
  }

  const token = await decryptAppExchangeToken(secret, rawCode, `${codeHash}:web:${bindHash}`, parts[2]);
  if (!token) {
    return reject(401, 'نشست کاربری معتبر نیست یا باطل شده است.');
  }

  const verified = await verifySignedToken(env, token);
  if (
    !verified ||
    !verified.sid ||
    !verified.user ||
    !teq(await sha256(verified.sid), sessionIdHash) ||
    String(verified.user.id) !== String(sRow.id) ||
    cleanEmail(verified.user.email) !== cleanEmail(sRow.email)
  ) {
    revokeSessionHash(sessionIdHash);
    return reject(401, 'نشست کاربری معتبر نیست یا باطل شده است.');
  }

  const admStatus = await resolveAdminStatus(env, sRow.id, sRow.email, true);
  const remainingTtl = Math.max(60, Number(sRow.expires_at) - now);
  const res = json(
    {
      ok: true,
      token,
      expiresAt: Number(sRow.expires_at),
      user: {
        id: sRow.id,
        email: sRow.email,
        name: sRow.name || sRow.email.split('@')[0],
        isAdmin: Boolean(admStatus.isAdmin),
        isPrimaryAdmin: Boolean(admStatus.isPrimaryAdmin),
        adminTier: admStatus.adminTier || null,
        role: admStatus.isAdmin ? 'admin' : 'user'
      }
    },
    200
  );
  res.headers.append('set-cookie', `sid=${token}; ${cookieOpts(url, remainingTtl)}`);
  res.headers.append('set-cookie', `${OAUTH_WEB_BIND_COOKIE}=; ${cookieOpts(url, 0)}`);
  return res;
}

export async function appAuthCallbackPage(req, env, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: {
        ...SEC_HEADERS,
        allow: 'GET, HEAD',
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store, no-cache, private, must-revalidate',
        'referrer-policy': 'no-referrer',
        'x-frame-options': 'DENY'
      }
    });
  }

  const { pkg, targetHost } = resolveAndroidCallbackTarget(env, url);
  const renderCallbackHtml = ({ status, title, message, actionHtml = '', hint = '' }) => {
    const hintHtml = hint ? `<p class="hint">${esc(hint)}</p>` : '';
    const html = `<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow"><title>${esc(title)}</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0e1412;color:#f3f5f4;font-family:Tahoma,Arial,sans-serif;padding:24px;box-sizing:border-box}.card{max-width:420px;width:100%;background:#17211d;border:1px solid #263630;border-radius:18px;padding:24px;text-align:center}h1{font-size:18px;margin:0 0 12px}p{font-size:14px;line-height:1.9;color:#b9c7c1;margin:0 0 18px}.hint{font-size:12px;color:#8fa39b;margin:14px 0 0}.btn{display:inline-block;background:#d7ff61;color:#101a16;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:12px;font-size:14px}</style></head><body><main class="card"><h1>${esc(title)}</h1><p>${esc(message)}</p>${actionHtml}${hintHtml}</main></body></html>`;
    return new Response(req.method === 'HEAD' ? null : html, {
      status,
      headers: {
        ...SEC_HEADERS,
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store, no-cache, private, must-revalidate',
        'cdn-cache-control': 'no-store',
        'cloudflare-cdn-cache-control': 'no-store',
        'pragma': 'no-cache',
        'expires': '0',
        'referrer-policy': 'no-referrer',
        'x-robots-tag': 'noindex, nofollow',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        'x-frame-options': 'DENY'
      }
    });
  };

  const buildErrorReturnAction = (safeErrCode) => {
    const intentUri = buildAndroidAppLinkIntentUri(targetHost, pkg, 'error', safeErrCode);
    return intentUri
      ? `<a class="btn" href="${esc(intentUri)}" rel="noreferrer noopener">بازگشت به اپلیکیشن مالت</a>`
      : '';
  };

  if (env && env.DB) {
    try {
      await rateLimit(env, `ip:app_callback:${clientIp(req)}`, 30, 300, true, { strict: true });
    } catch (e) {
      const rlStatus = e instanceof HttpError ? e.status : 503;
      const rlMsg = e instanceof HttpError && e.message ? e.message : APP_AUTH_ERROR_MESSAGES.invalid;
      return renderCallbackHtml({
        status: rlStatus,
        title: 'ورود تکمیل نشد',
        message: rlMsg,
        actionHtml: buildErrorReturnAction('invalid'),
        hint: 'اگر برنامه به‌صورت خودکار باز نشد، این صفحه را ببندید تا به اپلیکیشن بازگردید.'
      });
    }
  }

  const rawCode = (url.searchParams.get('code') || '').trim();
  const rawError = (url.searchParams.get('error') || '').trim().toLowerCase();
  const hasCode = Boolean(rawCode);
  const validCode = hasCode && isValidAppExchangeCode(rawCode);
  const hasError = !hasCode && Boolean(rawError);

  let status = 200;
  let title = 'بازگشت به اپلیکیشن مالت';
  let message = 'ورود با موفقیت انجام شد. اگر اپلیکیشن به‌صورت خودکار باز نشد، روی دکمه زیر بزنید یا به برنامه بازگردید.';
  let actionHtml = '';
  let hint = '';

  if (validCode) {
    const intentUri = buildAndroidAppLinkIntentUri(targetHost, pkg, 'code', rawCode);
    if (intentUri) {
      actionHtml = `<a class="btn" href="${esc(intentUri)}" rel="noreferrer noopener">باز کردن اپلیکیشن مالت</a>`;
    }
  } else if (hasError) {
    const safeErr = Object.prototype.hasOwnProperty.call(APP_AUTH_ERROR_MESSAGES, rawError) ? rawError : 'invalid';
    title = 'ورود تکمیل نشد';
    message = APP_AUTH_ERROR_MESSAGES[safeErr];
    actionHtml = buildErrorReturnAction(safeErr);
    hint = 'اگر برنامه به‌صورت خودکار باز نشد، این صفحه را ببندید تا به اپلیکیشن بازگردید.';
  } else {
    status = 400;
    title = 'درخواست نامعتبر';
    message = APP_AUTH_ERROR_MESSAGES.invalid;
    actionHtml = buildErrorReturnAction('invalid');
    hint = 'اگر برنامه به‌صورت خودکار باز نشد، این صفحه را ببندید تا به اپلیکیشن بازگردید.';
  }

  return renderCallbackHtml({ status, title, message, actionHtml, hint });
}

export function androidAssetLinksResponse(req, env) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: {
        allow: 'GET, HEAD',
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        ...SEC_HEADERS
      }
    });
  }
  const links = buildAndroidAssetLinks(env);
  if (!links.configured) {
    return json({ error: 'تنظیمات Android App Links روی سرور کامل نیست.' }, 503, {
      'cache-control': 'no-store, no-cache, private, must-revalidate'
    });
  }
  const body = req.method === 'HEAD' ? null : JSON.stringify(links.statements);
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=300',
      ...SEC_HEADERS
    }
  });
}
