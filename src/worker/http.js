// Worker HTTP helpers, CSRF/Origin validation, private header isolation, and in-flight coordination
import { SEC_HEADERS, b64u } from '../shared/security/index.js';

export const nowS = () => Math.floor(Date.now() / 1000);

export const rand = (n = 32) => b64u(crypto.getRandomValues(new Uint8Array(n)));

export const randInt = (n) => {
  const max = Math.floor(2 ** 32 / n) * n;
  let x;
  do {
    x = crypto.getRandomValues(new Uint32Array(1))[0];
  } while (x >= max);
  return x % n;
};

export const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[c]);

export const json = (o, status = 200, h = {}) =>
  new Response(JSON.stringify(o), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store, no-cache, private, must-revalidate',
      ...SEC_HEADERS,
      ...h
    }
  });

export class HttpError extends Error {
  constructor(status, msg, extra = null) {
    super(msg);
    this.status = status;
    this.extra = extra;
  }
}

export async function readJson(req) {
  const reader = req.body?.getReader();
  let text = '';
  let size = 0;
  const decoder = new TextDecoder();
  if (reader) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 262144) {
        await reader.cancel();
        throw new HttpError(413, 'حجم داده زیاد است.');
      }
      text += decoder.decode(value, { stream: true });
    }
  }
  text += decoder.decode();
  try {
    const o = JSON.parse(text || '{}');
    if (!o || typeof o !== 'object' || Array.isArray(o)) throw 0;
    return o;
  } catch {
    throw new HttpError(400, 'درخواست نامعتبر است.');
  }
}

export const cookieOpts = (url, maxAge) =>
  `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${url.protocol === 'https:' ? '; Secure' : ''}`;

export function getCookie(req, name) {
  const m = (req.headers.get('cookie') || '')
    .split(/;\s*/)
    .find((c) => c.startsWith(name + '='));
  try {
    return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
  } catch {
    return null;
  }
}

export const clientIp = (req) =>
  req.headers.get('cf-connecting-ip') ||
  (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
  'local';

export function getAllowedOrigin(req, env, url) {
  const reqOrigin = req.headers.get('origin');
  if (!reqOrigin) return null;
  if (reqOrigin === url.origin) return reqOrigin;
  if (env && env.WEB_APP_URL) {
    try {
      const webOrigin = new URL(env.WEB_APP_URL).origin;
      if (reqOrigin === webOrigin) return reqOrigin;
    } catch {}
  }
  if (env && env.APP_URL) {
    try {
      const appOrigin = new URL(env.APP_URL).origin;
      if (reqOrigin === appOrigin) return reqOrigin;
    } catch {}
  }
  return null;
}

export function verifyCsrf(req, env, url) {
  const secFetchSite = req.headers.get('sec-fetch-site');
  if (secFetchSite === 'cross-site') {
    throw new HttpError(403, 'درخواست از مبدا غیرمجاز مسدود شد (CSRF).');
  }
  const allowedOrigin = new Set([url.origin]);
  if (env && env.WEB_APP_URL) {
    try {
      allowedOrigin.add(new URL(env.WEB_APP_URL).origin);
    } catch {}
  }
  if (env && env.APP_URL) {
    try {
      allowedOrigin.add(new URL(env.APP_URL).origin);
    } catch {}
  }
  const origin = req.headers.get('origin');
  if (origin) {
    if (!allowedOrigin.has(origin)) {
      throw new HttpError(403, 'مبدا درخواست غیرمجاز است (Origin Mismatch).');
    }
  } else {
    const referer = req.headers.get('referer');
    if (referer) {
      try {
        if (!allowedOrigin.has(new URL(referer).origin)) {
          throw new HttpError(403, 'مبدا ارجاع غیرمجاز است (Referer Mismatch).');
        }
      } catch {
        throw new HttpError(403, 'هدر ارجاع نامعتبر است.');
      }
    }
  }
  const ct = (req.headers.get('content-type') || '').toLowerCase();
  const xrw = req.headers.get('x-requested-with') || '';
  if (!ct.includes('application/json') && xrw !== 'XMLHttpRequest') {
    throw new HttpError(403, 'فرمت درخواست نامعتبر است (CSRF Header Check).');
  }
}

export const SENSITIVE_PRIVATE_PREFIXES = ['/api/auth/', '/api/admin/', '/api/me', '/v1/', '/auth/'];

export function withIsolatedPrivateHeaders(res) {
  if (!res) return res;
  const h = new Headers(res.headers);
  h.set('cache-control', 'no-store, no-cache, private, must-revalidate');
  h.set('cdn-cache-control', 'no-store');
  h.set('cloudflare-cdn-cache-control', 'no-store');
  h.set('pragma', 'no-cache');
  h.set('expires', '0');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

export const IN_FLIGHT_STALE_MS = 12000;
export const IN_FLIGHT_WAIT_MS = 9000;

export const isInFlightStateActive = (st) =>
  Boolean(st && !st.done && Date.now() - (st.startedAt || 0) < IN_FLIGHT_STALE_MS);

export async function waitForCoordinationState(getStateFn, maxWaitMs = IN_FLIGHT_WAIT_MS) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const st = getStateFn();
    if (!st) return null;
    if (st.done) return st;
    if (Date.now() - (st.startedAt || 0) >= IN_FLIGHT_STALE_MS) return null;
    await new Promise((r) => setTimeout(r, 12));
  }
  return null;
}
