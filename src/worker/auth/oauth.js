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

export const APP_AUTH_ERROR_MESSAGES = {
  denied: 'ورود با حساب گوگل لغو شد یا دسترسی تأیید نشد.',
  google_not_configured: 'ورود با گوگل روی سرور پیکربندی نشده است.',
  state: 'نشست ورود منقضی شده است؛ لطفاً دوباره از داخل اپلیکیشن تلاش کنید.',
  token: 'تأیید ورود با گوگل ناموفق بود؛ لطفاً دوباره تلاش کنید.',
  claims: 'اطلاعات حساب گوگل معتبر نبود.',
  invalid: 'درخواست ورود نامعتبر است؛ لطفاً دوباره تلاش کنید.'
};

export function getAppCallbackBaseUrl(env, url) {
  const base =
    env && typeof env.APP_URL === 'string' && env.APP_URL.trim()
      ? env.APP_URL.trim().replace(/\/+$/, '')
      : url.origin;
  return `${base}/auth/app-callback`;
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
        location: '/?auth_error=invalid',
        'cache-control': 'no-store, no-cache, private, must-revalidate',
        'referrer-policy': 'no-referrer'
      }
    });
  }
  const flow = rawApp === 'android' ? 'android' : 'web';
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.DB) {
    const loc =
      flow === 'android'
        ? `${getAppCallbackBaseUrl(env, url)}?error=google_not_configured`
        : '/?auth_error=google_not_configured';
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
  const q = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: `${env.APP_URL || url.origin}/api/auth/google/callback`,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account'
  });
  return new Response(null, {
    status: 302,
    headers: {
      location: 'https://accounts.google.com/o/oauth2/v2/auth?' + q,
      'cache-control': 'no-store, no-cache, private, must-revalidate',
      'referrer-policy': 'no-referrer',
      'set-cookie': `oauth_state=${state}; ${cookieOpts(url, 600)}`
    }
  });
}

export async function googleCallback(env, url, req) {
  const secret = getAuthSecret(env);
  if (env && env.DB) {
    await rateLimit(env, `ip:google_cb:${clientIp(req)}`, 30, 900, true, { strict: true });
  }
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const now = nowS();
  const parsedState = state ? await verifySignedOAuthState(secret, state, now) : null;
  const isAndroid = parsedState?.flow === 'android';

  const fail = (errCode) => {
    const safeCode = Object.prototype.hasOwnProperty.call(APP_AUTH_ERROR_MESSAGES, errCode) ? errCode : 'invalid';
    const loc = isAndroid
      ? `${getAppCallbackBaseUrl(env, url)}?error=${encodeURIComponent(safeCode)}`
      : `/?auth_error=${encodeURIComponent(safeCode)}`;
    const res = new Response(null, {
      status: 302,
      headers: {
        location: loc,
        'cache-control': 'no-store, no-cache, private, must-revalidate',
        'referrer-policy': 'no-referrer'
      }
    });
    res.headers.append('set-cookie', `oauth_state=; ${cookieOpts(url, 0)}`);
    return res;
  };

  if (url.searchParams.get('error')) {
    if (env.DB && state && parsedState && teq(getCookie(req, 'oauth_state'), state)) {
      try {
        await env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=?').bind(await sha256(state)).run();
      } catch {}
    }
    return fail('denied');
  }
  if (!env.DB) return fail('invalid');
  if (!code || !state || !parsedState || !teq(getCookie(req, 'oauth_state'), state)) return fail('invalid');
  const st = await env.DB
    .prepare('DELETE FROM oauth_states WHERE state_hash=? AND expires_at>? RETURNING verifier')
    .bind(await sha256(state), now)
    .first();
  if (!st) return fail('state');
  const redirect = `${env.APP_URL || url.origin}/api/auth/google/callback`;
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
        code_verifier: st.verifier
      }),
      signal: AbortSignal.timeout(8000)
    });
  } catch {
    return fail('token');
  }
  if (!tr.ok) return fail('token');
  let claims;
  try {
    claims = decodeJwt((await tr.json()).id_token || '..');
  } catch {
    return fail('token');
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
    return fail('claims');
  }
  const uid = await upsertUser(env, { email: claims.email, name: claims.name, sub: claims.sub });
  let suspended = false;
  let admStatus = { isAdmin: false, isPrimaryAdmin: false, adminTier: null, role: 'user' };
  try {
    suspended = await isUserSuspended(env, uid, claims.email, true);
    if (!suspended) admStatus = await resolveAdminStatus(env, uid, claims.email, true);
  } catch {
    return fail('invalid');
  }
  if (suspended) return fail('denied');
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
        return fail('invalid');
      }
      try {
        await ensureAppAuthCodesTable(env);
        await insertCode();
      } catch {
        return fail('invalid');
      }
    }
    const response = new Response(null, {
      status: 302,
      headers: {
        location: `${getAppCallbackBaseUrl(env, url)}?code=${encodeURIComponent(rawExchangeCode)}`,
        'cache-control': 'no-store, no-cache, private, must-revalidate',
        'referrer-policy': 'no-referrer'
      }
    });
    response.headers.append('set-cookie', `oauth_state=; ${cookieOpts(url, 0)}`);
    return response;
  }

  const response = new Response(null, {
    status: 302,
    headers: {
      location: `/#login_token=${encodeURIComponent(sess.token)}`,
      'set-cookie': sess.cookie,
      'cache-control': 'no-store'
    }
  });
  response.headers.append('set-cookie', `oauth_state=; ${cookieOpts(url, 0)}`);
  return response;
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
        'UPDATE app_auth_codes SET consumed_at=? WHERE code_hash=? AND consumed_at IS NULL AND expires_at>? AND created_at<=? AND (expires_at - created_at)<=? RETURNING code_hash, user_id, session_id_hash, token_enc, created_at, expires_at'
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
  if (env && env.DB) {
    await rateLimit(env, `ip:app_callback:${clientIp(req)}`, 30, 300, true, { strict: true });
  }

  const rawCode = (url.searchParams.get('code') || '').trim();
  const rawError = (url.searchParams.get('error') || '').trim().toLowerCase();
  const hasCode = Boolean(rawCode);
  const validCode = hasCode && isValidAppExchangeCode(rawCode);
  const hasError = !hasCode && Boolean(rawError);

  let status = 200;
  let title = 'بازگشت به اپلیکیشن دارایی من';
  let message = 'ورود با موفقیت انجام شد. اگر اپلیکیشن به‌صورت خودکار باز نشد، روی دکمه زیر بزنید یا به برنامه بازگردید.';
  let actionHtml = '';

  if (validCode) {
    const pkg = isValidAndroidPackageName(env?.ANDROID_PACKAGE_NAME) ? env.ANDROID_PACKAGE_NAME.trim() : '';
    if (pkg) {
      let targetHost = url.host;
      if (env && typeof env.APP_URL === 'string' && env.APP_URL.trim()) {
        try {
          targetHost = new URL(env.APP_URL.trim()).host;
        } catch {}
      }
      const intentUri = `intent://${targetHost}/auth/app-callback?code=${encodeURIComponent(rawCode)}#Intent;scheme=https;package=${pkg};end`;
      actionHtml = `<a class="btn" href="${esc(intentUri)}" rel="noreferrer noopener">باز کردن اپلیکیشن دارایی من</a>`;
    }
  } else if (hasError) {
    title = 'ورود تکمیل نشد';
    message = APP_AUTH_ERROR_MESSAGES[rawError] || APP_AUTH_ERROR_MESSAGES.invalid;
  } else {
    status = 400;
    title = 'درخواست نامعتبر';
    message = APP_AUTH_ERROR_MESSAGES.invalid;
  }

  const html = `<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow"><title>${esc(title)}</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0e1412;color:#f3f5f4;font-family:Tahoma,Arial,sans-serif;padding:24px;box-sizing:border-box}.card{max-width:420px;width:100%;background:#17211d;border:1px solid #263630;border-radius:18px;padding:24px;text-align:center}h1{font-size:18px;margin:0 0 12px}p{font-size:14px;line-height:1.9;color:#b9c7c1;margin:0 0 18px}.btn{display:inline-block;background:#d7ff61;color:#101a16;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:12px;font-size:14px}</style></head><body><main class="card"><h1>${esc(title)}</h1><p>${esc(message)}</p>${actionHtml}</main></body></html>`;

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
