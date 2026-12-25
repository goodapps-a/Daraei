// Public read-only API routes: CORS preflight, health, auth config, prices, sparks, icons, history, broadcast
import { ALL_DOMESTIC_IDS } from '../../shared/market/index.js';
import { SEC_HEADERS, getAdminSecret } from '../../shared/security/index.js';
import { emptySparksSnapshot } from '../../shared/sparks/index.js';
import { nowS, json, clientIp } from '../http.js';
import { rateLimit } from '../db/rate-limit.js';
import { getResolvedPrimaryAdminEmail } from '../auth/session.js';
import {
  EDGE_BROADCAST_URL,
  hasPricesKv,
  getCachedBroadcast,
  setCachedBroadcast,
  recordKvPut
} from '../services/settings.js';
import { getDynamicCryptoIcons } from '../services/icons.js';
import {
  PRICES_EDGE_CACHE_KEY,
  SPARKS_EDGE_CACHE_KEY,
  PRICE_EDGE_CACHE_MAX_TTL_S,
  SPARKS_EDGE_CACHE_MAX_TTL_S,
  getSnapshotStaleS,
  readCacheVersion,
  emptyCanonicalSnapshot,
  getIsolatePricesSnapshot,
  getIsolateSparksSnapshot,
  getPrices,
  buildPublicPricesResponse,
  getSparks,
  buildPublicSparksResponse
} from '../market/snapshots.js';
import { history, resolveSingleChartPayload } from '../market/history.js';
import { resolveAssetDayAverage } from '../../shared/history/index.js';
import { resolveHistoryAndOpsDbs } from '../db/market-history-store.js';

export async function handlePublicRoute(req, env, url, ctx, { corsOrig, corsHeaders }) {
  const p = url.pathname;
  const m = req.method;

  if (m === 'OPTIONS') {
    if (!corsOrig) return new Response(null, { status: 403, headers: SEC_HEADERS });
    return new Response(null, {
      status: 204,
      headers: {
        ...SEC_HEADERS,
        'access-control-allow-origin': corsOrig,
        'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'access-control-allow-headers': 'Content-Type, X-Requested-With, Authorization',
        'access-control-max-age': '86400',
        vary: 'Origin'
      }
    });
  }

  if (p === '/api/health' && m === 'GET') {
    return json({ ok: true, time: nowS() }, 200, corsHeaders);
  }

  if (p === '/api/auth/config' && m === 'GET') {
    const primaryAdm = await getResolvedPrimaryAdminEmail(env);
    const turnstileSiteKey = typeof env.TURNSTILE_SITE_KEY === 'string' && env.TURNSTILE_SITE_KEY.trim()
      ? env.TURNSTILE_SITE_KEY.trim()
      : null;
    return json(
      {
        ok: true,
        google: !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
        canClaimPrimaryAdmin: Boolean(!primaryAdm && getAdminSecret(env)),
        turnstileSiteKey
      },
      200,
      corsHeaders
    );
  }

  // تحویل کاملاً فقط‌خواندنی آخرین Snapshot مرکزی سرور: هیچ درخواست کاربری (حتی با ?refresh=1 یا داده قدیمی/خالی) هرگز باعث فراخوانی API صرافی‌ها نمی‌شود
  if (p === '/api/prices' && m === 'GET') {
    await rateLimit(env, 'prices_get:' + clientIp(req), 120, 60);
    const bypassLocalCache = url.searchParams.get('refresh') === '1';
    const now = nowS();
    const staleLimit = getSnapshotStaleS(env);
    const hasCrossOriginHeader = Boolean(corsOrig && corsOrig !== url.origin);
    let edgeCache = null;
    try {
      if (typeof caches !== 'undefined' && caches.default) {
        edgeCache = caches.default;
      }
    } catch {}

    const curCacheVer = await readCacheVersion(env);
    if (!bypassLocalCache && edgeCache) {
      try {
        const cachedRes = await edgeCache.match(PRICES_EDGE_CACHE_KEY);
        if (cachedRes) {
          const cachedAt = Number(cachedRes.headers.get('x-darayi-cached-at') || 0);
          const cachedVer = Math.floor(Number(cachedRes.headers.get('x-darayi-cache-ver') || 0));
          const snapTs = Number(cachedRes.headers.get('x-darayi-snapshot-at') || 0);
          const snapStatus = cachedRes.headers.get('x-darayi-snapshot-status') || '';
          const cacheAge = cachedAt > 0 ? Math.max(0, now - cachedAt) : PRICE_EDGE_CACHE_MAX_TTL_S;
          const snapAge = snapTs > 0 ? Math.max(0, now - snapTs) : staleLimit + 1;
          if (cachedVer === curCacheVer && snapStatus === 'fresh' && cacheAge < PRICE_EDGE_CACHE_MAX_TTL_S && snapAge <= staleLimit) {
            const remainingTtl = Math.max(
              1,
              Math.min(PRICE_EDGE_CACHE_MAX_TTL_S - cacheAge, Math.max(1, staleLimit - snapAge))
            );
            const h = new Headers(cachedRes.headers);
            h.set('cache-control', `public, max-age=${remainingTtl}, s-maxage=${remainingTtl}, stale-while-revalidate=5`);
            h.set('cdn-cache-control', `public, max-age=${remainingTtl}, stale-while-revalidate=5`);
            h.set('cloudflare-cdn-cache-control', `public, max-age=${remainingTtl}, stale-while-revalidate=5`);
            if (hasCrossOriginHeader) {
              h.set('access-control-allow-origin', corsOrig);
              h.set('vary', 'Origin, Accept-Encoding');
            }
            return new Response(cachedRes.body, { status: cachedRes.status, headers: h });
          }
        }
      } catch (e) {
        console.error('edge cache match error:', e?.message);
      }
    }

    let prices = emptyCanonicalSnapshot();
    try {
      prices = await getPrices(env, { force: bypassLocalCache });
    } catch (e) {
      console.error('getPrices error:', e?.message);
    }
    if (!getIsolateSparksSnapshot()?.snapshotId) {
      try {
        await getSparks(env);
      } catch {}
    }

    const responseNow = nowS();
    const canonicalBuilt = buildPublicPricesResponse(prices, env, responseNow, {}, { noStore: bypassLocalCache });
    if (canonicalBuilt.cacheable && edgeCache && Object.keys(canonicalBuilt.out.items || {}).length > 0) {
      // ذخیره کوتاه‌مدت همان نسخه مرکزی متعارف در کش محلی PoP (فقط برای اسنپ‌شات تازه و معتبر)
      const cacheSnapshot = bypassLocalCache
        ? buildPublicPricesResponse(prices, env, responseNow).response
        : canonicalBuilt.response.clone();
      if (ctx && typeof ctx.waitUntil === 'function') {
        try {
          ctx.waitUntil(edgeCache.put(PRICES_EDGE_CACHE_KEY, cacheSnapshot));
        } catch {}
      } else {
        try {
          await edgeCache.put(PRICES_EDGE_CACHE_KEY, cacheSnapshot);
        } catch {}
      }
    }
    if (hasCrossOriginHeader) {
      const h = new Headers(canonicalBuilt.response.headers);
      h.set('access-control-allow-origin', corsOrig);
      h.set('vary', 'Origin, Accept-Encoding');
      return new Response(canonicalBuilt.response.body, { status: canonicalBuilt.response.status, headers: h });
    }
    return canonicalBuilt.response;
  }

  // تحویل کاملاً فقط‌خواندنی و متعارف تمام نمودارهای کوچک از پیش آماده‌شده توسط سرور؛ صفر درخواست به صرافی‌ها
  if (p === '/api/sparks' && m === 'GET') {
    await rateLimit(env, 'sparks_get:' + clientIp(req), 120, 60);
    const bypassLocalCache = url.searchParams.get('refresh') === '1';
    const ifNoneMatch = String(req.headers.get('if-none-match') || '').replace(/^W\//i, '').trim();
    const now = nowS();
    const staleLimit = getSnapshotStaleS(env);
    const hasCrossOriginHeader = Boolean(corsOrig && corsOrig !== url.origin);
    let edgeCache = null;
    try {
      if (typeof caches !== 'undefined' && caches.default) {
        edgeCache = caches.default;
      }
    } catch {}

    const curCacheVer = await readCacheVersion(env);
    if (!bypassLocalCache && edgeCache) {
      try {
        const cachedRes = await edgeCache.match(SPARKS_EDGE_CACHE_KEY);
        if (cachedRes) {
          const cachedAt = Number(cachedRes.headers.get('x-darayi-cached-at') || 0);
          const cachedVer = Math.floor(Number(cachedRes.headers.get('x-darayi-cache-ver') || 0));
          const snapTs = Number(cachedRes.headers.get('x-darayi-sparks-at') || 0);
          const snapStatus = cachedRes.headers.get('x-darayi-sparks-status') || '';
          const cachedEtag = String(cachedRes.headers.get('etag') || '').replace(/^W\//i, '').trim();
          const cacheAge = cachedAt > 0 ? Math.max(0, now - cachedAt) : SPARKS_EDGE_CACHE_MAX_TTL_S;
          const snapAge = snapTs > 0 ? Math.max(0, now - snapTs) : staleLimit + 1;
          if (cachedVer === curCacheVer && snapStatus === 'fresh' && cacheAge < SPARKS_EDGE_CACHE_MAX_TTL_S && snapAge <= staleLimit) {
            const remainingTtl = Math.max(
              1,
              Math.min(SPARKS_EDGE_CACHE_MAX_TTL_S - cacheAge, Math.max(1, staleLimit - snapAge))
            );
            const h = new Headers(cachedRes.headers);
            h.set('cache-control', `public, max-age=${remainingTtl}, s-maxage=${remainingTtl}, stale-while-revalidate=30`);
            h.set('cdn-cache-control', `public, max-age=${remainingTtl}, stale-while-revalidate=30`);
            h.set('cloudflare-cdn-cache-control', `public, max-age=${remainingTtl}, stale-while-revalidate=30`);
            if (hasCrossOriginHeader) {
              h.set('access-control-allow-origin', corsOrig);
              h.set('vary', 'Origin, Accept-Encoding');
            }
            if (ifNoneMatch && cachedEtag && cachedEtag !== '"sparks-empty"' && ifNoneMatch === cachedEtag) {
              return new Response(null, { status: 304, headers: h });
            }
            return new Response(cachedRes.body, { status: cachedRes.status, headers: h });
          }
        }
      } catch (e) {
        console.error('sparks edge cache match error:', e?.message);
      }
    }

    let sparksSnap = emptySparksSnapshot();
    try {
      sparksSnap = await getSparks(env, { force: bypassLocalCache });
    } catch (e) {
      console.error('getSparks error:', e?.message);
    }

    const responseNow = nowS();
    const curPrices = getIsolatePricesSnapshot();
    const pricedItems = Object.entries(curPrices?.items || {}).filter(([, it]) => it && Number(it.price) > 0);
    const missingDomestic = ALL_DOMESTIC_IDS.some((did) => {
      const it = curPrices?.items?.[did];
      return it && Number(it.price) > 0 && !(sparksSnap?.sparks?.[did]?.p?.length >= 2);
    });
    const canonicalBuilt = buildPublicSparksResponse(sparksSnap, env, responseNow, {}, {
      noStore: bypassLocalCache,
      expectedCount: pricedItems.length,
      missingDomestic
    });
    if (canonicalBuilt.cacheable && edgeCache && Object.keys(canonicalBuilt.out.sparks || {}).length > 0) {
      const cacheSnapshot = bypassLocalCache
        ? buildPublicSparksResponse(sparksSnap, env, responseNow, {}, { expectedCount: pricedItems.length, missingDomestic }).response
        : canonicalBuilt.response.clone();
      if (ctx && typeof ctx.waitUntil === 'function') {
        try {
          ctx.waitUntil(edgeCache.put(SPARKS_EDGE_CACHE_KEY, cacheSnapshot));
        } catch {}
      } else {
        try {
          await edgeCache.put(SPARKS_EDGE_CACHE_KEY, cacheSnapshot);
        } catch {}
      }
    }
    if (ifNoneMatch && canonicalBuilt.out.snapshotId && ifNoneMatch === canonicalBuilt.etag) {
      const h = new Headers(canonicalBuilt.response.headers);
      if (hasCrossOriginHeader) {
        h.set('access-control-allow-origin', corsOrig);
        h.set('vary', 'Origin, Accept-Encoding');
      }
      return new Response(null, { status: 304, headers: h });
    }
    if (hasCrossOriginHeader) {
      const h = new Headers(canonicalBuilt.response.headers);
      h.set('access-control-allow-origin', corsOrig);
      h.set('vary', 'Origin, Accept-Encoding');
      return new Response(canonicalBuilt.response.body, { status: canonicalBuilt.response.status, headers: h });
    }
    return canonicalBuilt.response;
  }

  if (p === '/api/crypto-icons' && m === 'GET') {
    const icons = await getDynamicCryptoIcons(env);
    const maxAge = Object.keys(icons).length >= 300 ? 43200 : 60;
    return json({ ok: true, icons }, 200, {
      ...corsHeaders,
      'cache-control': `public, max-age=${maxAge}`
    });
  }

  if (p === '/api/history' && m === 'GET') {
    await rateLimit(env, 'hist:' + clientIp(req), 450, 60);
    return await history(env, url, ctx);
  }

  if (p === '/api/history/day-average' && m === 'GET') {
    await rateLimit(env, 'histday:' + clientIp(req), 240, 60);
    const id = String(url.searchParams.get('id') || '').trim();
    const date = String(url.searchParams.get('date') || '').trim();
    if (!/^[a-z0-9_]{1,64}$/.test(id) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return json({ ok: false, found: false, error: 'پارامتر نامعتبر است.' }, 400, corsHeaders);
    }
    const prices = await getPrices(env).catch(() => ({ items: {} }));
    const liveItem = prices?.items?.[id] || null;
    const isCrypto = Boolean(liveItem?.crypto) && id !== 'usdt';
    const defaultCurrency = isCrypto ? 'USDT' : (liveItem?.unit === 'USDT' ? 'USDT' : 'IRT');
    const historyDb = resolveHistoryAndOpsDbs(env).historyDb;
    const result = await resolveAssetDayAverage({
      db: historyDb || null,
      assetId: id,
      dateIso: date,
      nowSec: nowS(),
      defaultCurrency,
      archiveFetcher: async (aid, range) => {
        const resolved = await resolveSingleChartPayload(env, {
          id: aid,
          range,
          liveItem: prices?.items?.[aid] || null,
          pricesItems: prices?.items || {},
          nowSec: nowS()
        });
        return resolved?.ok ? resolved.payload : null;
      }
    });
    if (result.ok && result.found && result.currency === 'USDT' && id !== 'usd') {
      const usdAvg = await resolveAssetDayAverage({
        db: historyDb || null,
        assetId: 'usd',
        dateIso: date,
        nowSec: nowS(),
        defaultCurrency: 'IRT'
      }).catch(() => null);
      if (usdAvg?.ok && usdAvg.found && usdAvg.avgPrice > 0) {
        result.usdRateOnDate = usdAvg.avgPrice;
      }
    }
    const maxAge = result.found ? 3600 : 300;
    return json(result, result.ok ? 200 : 400, {
      ...corsHeaders,
      'cache-control': `public, max-age=${maxAge}`
    });
  }

  return null;
}

export async function handleBroadcastRoute(req, env, ctx) {
  const now = nowS();
  const cached = getCachedBroadcast(now);
  if (cached) {
    return json({ ok: true, message: cached.msg }, 200, { 'cache-control': 'public, max-age=300' });
  }
  let edgeCache = null;
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      edgeCache = caches.default;
      const cachedRes = await edgeCache.match(EDGE_BROADCAST_URL);
      if (cachedRes) return cachedRes;
    }
  } catch {}
  let msg = '';
  if (hasPricesKv(env)) {
    try {
      const kvVal = await env.PRICES_KV.get('broadcast:v1', { type: 'json', cacheTtl: 600 });
      if (kvVal && typeof kvVal.message === 'string') {
        msg = kvVal.message;
        setCachedBroadcast(msg, now);
        const res = json({ ok: true, message: msg }, 200, { 'cache-control': 'public, max-age=300' });
        if (edgeCache && ctx?.waitUntil) {
          try {
            ctx.waitUntil(edgeCache.put(EDGE_BROADCAST_URL, res.clone()));
          } catch {}
        }
        return res;
      }
    } catch {}
  }
  if (env.DB) {
    try {
      const row = await env.DB.prepare("SELECT v FROM kv WHERE k='broadcast'").first();
      if (row && row.v) msg = JSON.parse(row.v).message || '';
    } catch {}
  }
  setCachedBroadcast(msg, now);
  if (hasPricesKv(env) && ctx?.waitUntil) {
    try {
      ctx.waitUntil(
        env.PRICES_KV.put('broadcast:v1', JSON.stringify({ message: msg, t: now })).then(() => {
          recordKvPut('broadcast');
        })
      );
    } catch {}
  }
  const res = json({ ok: true, message: msg }, 200, { 'cache-control': 'public, max-age=300' });
  if (edgeCache && ctx?.waitUntil) {
    try {
      ctx.waitUntil(edgeCache.put(EDGE_BROADCAST_URL, res.clone()));
    } catch {}
  }
  return res;
}
