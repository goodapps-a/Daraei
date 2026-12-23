// Central Worker HTTP router and fetch entrypoint dispatcher
import {
  HttpError,
  json,
  getAllowedOrigin,
  verifyCsrf,
  SENSITIVE_PRIVATE_PREFIXES,
  withIsolatedPrivateHeaders
} from '../http.js';
import { currentUser } from '../auth/session.js';
import { appAuthCallbackPage, androidAssetLinksResponse } from '../auth/oauth.js';
import { staticResponse, htmlResponse } from './static.js';
import { buildSitemapXml } from '../../shared/seo.js';
import { KV_SNAPSHOT_KEY, isValidAssetId } from '../../shared/market/index.js';
import { handlePublicRoute, handleBroadcastRoute } from './public.js';
import { handleAuthRoute, handleUserRoute } from './auth.js';
import { handleAdminRoute } from './admin.js';

export async function route(req, env, url, ctx) {
  const p = url.pathname;
  const m = req.method;
  const corsOrig = getAllowedOrigin(req, env, url);
  const corsHeaders = corsOrig ? { 'access-control-allow-origin': corsOrig, vary: 'Origin' } : {};

  const publicRes = await handlePublicRoute(req, env, url, ctx, { corsOrig, corsHeaders });
  if (publicRes) return publicRes;

  // حفاظت سخت‌گیرانه در برابر CSRF برای تمام متدهای تغییر وضعیت
  if (m !== 'GET' && m !== 'HEAD') {
    verifyCsrf(req, env, url);
  }

  const authRes = await handleAuthRoute(req, env, url);
  if (authRes) return authRes;

  if (p === '/api/broadcast' && m === 'GET') {
    return handleBroadcastRoute(req, env, ctx);
  }

  const needsFreshAuth =
    p === '/api/me' ||
    p.startsWith('/api/admin/') ||
    (p === '/api/me/data' && m === 'PUT') ||
    (p.startsWith('/api/me/alerts/') && p.endsWith('/retry') && m === 'POST');
  const user = await currentUser(req, env, { fresh: needsFreshAuth });

  if (p === '/api/me' && m === 'GET') {
    return json({
      user: user
        ? {
            email: user.email,
            name: user.name,
            isAdmin: Boolean(user.isAdmin),
            isPrimaryAdmin: Boolean(user.isPrimaryAdmin),
            adminTier: user.adminTier || null,
            role: user.isAdmin ? 'admin' : 'user'
          }
        : null
    });
  }

  if (p.startsWith('/api/admin/')) {
    const adminRes = await handleAdminRoute(req, env, url, ctx, user);
    if (adminRes) return adminRes;
  }

  if (!user) throw new HttpError(401, 'برای ادامه وارد شو.');

  const userRes = await handleUserRoute(req, env, url, user);
  if (userRes) return userRes;

  throw new HttpError(404, 'Not found');
}

export async function handleFetch(req, env, ctx, bundleAssets = {}) {
  const url = new URL(req.url);

  // مسیر Verified App Links اندروید
  if (url.pathname === '/.well-known/assetlinks.json') {
    return androidAssetLinksResponse(req, env);
  }

  // مسیر بازگشت امن اپلیکیشن اندروید (با هدرهای no-store و بدون نشت اطلاعات حساس)
  if (url.pathname === '/auth/app-callback') {
    try {
      return withIsolatedPrivateHeaders(await appAuthCallbackPage(req, env, url));
    } catch (e) {
      const errRes =
        e instanceof HttpError
          ? json({ error: e.message }, e.status, { 'referrer-policy': 'no-referrer' })
          : (console.error('unhandled app-callback error:', e?.name || 'Error'),
            json({ error: 'خطای داخلی سرور رخ داده است.' }, 500, { 'referrer-policy': 'no-referrer' }));
      return withIsolatedPrivateHeaders(errRes);
    }
  }

  // پاسخ‌دهی به فایل‌های استاتیک PWA
  const st = staticResponse(url.pathname, bundleAssets);
  if (st) return st;

  // مسیرهای API
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/v1/')) {
    const isPrivateRoute = SENSITIVE_PRIVATE_PREFIXES.some(
      (prefix) => url.pathname === prefix || url.pathname.startsWith(prefix)
    );
    try {
      const res = await route(req, env, url, ctx);
      return isPrivateRoute ? withIsolatedPrivateHeaders(res) : res;
    } catch (e) {
      const errRes =
        e instanceof HttpError
          ? json({ error: e.message, ...(e.extra && typeof e.extra === 'object' ? e.extra : {}) }, e.status)
          : (console.error('unhandled route error:', isPrivateRoute ? e?.name || 'Error' : (e && e.stack) || e),
            json({ error: 'خطای داخلی سرور رخ داده است.' }, 500));
      return isPrivateRoute ? withIsolatedPrivateHeaders(errRes) : errRes;
    }
  }

  const isAssetPath = url.pathname.startsWith('/logos/') || url.pathname.startsWith('/icons/');

  // سرو فایل‌های استاتیک از بایندینگ ASSETS کلادفلر در صورت اتصال
  if (env.ASSETS) {
    try {
      const assetRes = await env.ASSETS.fetch(req);
      const ct = (assetRes?.headers?.get('content-type') || '').toLowerCase();
      if (assetRes && assetRes.status < 400 && (!isAssetPath || !ct.includes('text/html'))) {
        return assetRes;
      }
    } catch {}
  }

  if (isAssetPath) {
    return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }

  if (url.pathname === '/sitemap.xml') {
    let items = {};
    try {
      const snap = env?.PRICES_KV ? await env.PRICES_KV.get(KV_SNAPSHOT_KEY, 'json') : null;
      if (snap && snap.items && typeof snap.items === 'object') items = snap.items;
    } catch {}
    const xml = buildSitemapXml(url.origin, items);
    return new Response(xml, {
      headers: {
        'content-type': 'application/xml; charset=utf-8',
        'cache-control': 'public, max-age=3600'
      }
    });
  }

  const priceMatch = /^\/price\/([a-z0-9_]{1,64})\/?$/i.exec(url.pathname);
  if (priceMatch && isValidAssetId(priceMatch[1].toLowerCase())) {
    const assetId = priceMatch[1].toLowerCase();
    let item = null;
    try {
      const snap = env?.PRICES_KV ? await env.PRICES_KV.get(KV_SNAPSHOT_KEY, 'json') : null;
      if (snap && snap.items) {
        item = Array.isArray(snap.items)
          ? (snap.items.find((x) => x && String(x.id || '').toLowerCase() === assetId) || null)
          : (typeof snap.items === 'object' ? (snap.items[assetId] || null) : null);
      }
    } catch {}
    return htmlResponse(bundleAssets, { assetId, item, origin: url.origin });
  }

  if (/^\/(calculator|converter)\/?$/i.test(url.pathname)) {
    return htmlResponse(bundleAssets, { page: 'calculator', origin: url.origin });
  }

  // سرو صفحه اصلی PWA
  return htmlResponse(bundleAssets);
}
