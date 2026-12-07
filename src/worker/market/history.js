// Historical chart resolution, domestic archive fetchers, USDT Wallex cache, and /api/history handler
import {
  DOMESTIC_META,
  IRAN_MARKET_MAP,
  NERKH,
  DOMESTIC_EXTRA,
  CHART_RANGES as RANGES,
  isPriceItemStale,
  setBoundedMapEntry
} from '../../shared/market/index.js';
import { fetchWallexHistory } from '../../shared/providers/index.js';
import {
  normalizeHistorySourceTag,
  buildHistoryMetadata,
  validateHistoryPoints,
  appendCompatibleUsdtLiveTail,
  resolveArchiveHistory,
  resolveExchangeCryptoHistory
} from '../../shared/history/index.js';
import { nowS, json, HttpError, IN_FLIGHT_WAIT_MS, isInFlightStateActive, waitForCoordinationState } from '../http.js';
import { kvGet, kvPut, hasPricesKv } from '../services/settings.js';
import { getDomesticIntradayTicks, queryD1DomesticHistoryRaw } from './d1-history.js';
import { ASSETS, getPrices } from './snapshots.js';
import { fetchJSON, SOURCES } from './refresh.js';

const dailyArchiveMemCache = new Map();
const historyMemCache = new Map();
const historyInFlight = new Map();
const histKvWriteAt = new Map();

export function clearHistoryCaches() {
  dailyArchiveMemCache.clear();
  historyMemCache.clear();
  histKvWriteAt.clear();
}

export function resetHistoryState() {
  dailyArchiveMemCache.clear();
  historyMemCache.clear();
  historyInFlight.clear();
  histKvWriteAt.clear();
}

export async function fetchIranMarketDailyRaw(sym) {
  const now = nowS();
  const hit = dailyArchiveMemCache.get('im:' + sym);
  if (hit && now - hit.at < 900) return hit.im;
  try {
    const r = await fetch(`https://iran-market.github.io/data/history/${encodeURIComponent(sym)}.json`, {
      headers: { accept: 'application/json', 'user-agent': 'Darayi/1.0' },
      signal: AbortSignal.timeout(4500),
      cf: { cacheTtl: 900, cacheEverything: true }
    });
    if (r.ok) {
      const j = await r.json();
      if (j) {
        setBoundedMapEntry(dailyArchiveMemCache, 'im:' + sym, { at: now, im: j }, 120);
        return j;
      }
    }
  } catch {}
  return hit?.im || null;
}

export async function fetchNerkharaDailyRaw(naId) {
  const now = nowS();
  const hit = dailyArchiveMemCache.get('na:' + naId);
  if (hit && now - hit.at < 900) return hit.na;
  try {
    const r = await fetch(`https://nerkhara.com/api/v1/history/${encodeURIComponent(naId)}.json`, {
      headers: { accept: 'application/json', 'user-agent': 'Darayi/1.0' },
      signal: AbortSignal.timeout(4500),
      cf: { cacheTtl: 900, cacheEverything: true }
    });
    if (r.ok) {
      const j = await r.json();
      if (j) {
        setBoundedMapEntry(dailyArchiveMemCache, 'na:' + naId, { at: now, na: j }, 120);
        return j;
      }
    }
  } catch {}
  return hit?.na || null;
}

export async function fetchNerkhsanjRatesTextWorker() {
  try {
    const r = await fetch('https://nerkh.jahankhahan.shop/data/rates.json', {
      headers: { accept: 'application/json', 'user-agent': 'Darayi/1.0 (personal portfolio app)' },
      signal: AbortSignal.timeout(10000),
      cf: { cacheTtl: 3600, cacheEverything: true }
    });
    return r.ok ? await r.text() : null;
  } catch {
    return null;
  }
}

// استخراج تاریخچه واقعی طلا، سکه و ارز از هسته مشترک با آداپتورهای D1 و کش کلادفلر
export async function archiveHistory(id, range, liveItem = null, env = null) {
  return resolveArchiveHistory({
    id,
    range,
    liveItem,
    nowSec: nowS(),
    adapters: {
      getIntradayPoints: async (assetId, windowStart, nowSec) => {
        const d1Pts = await queryD1DomesticHistoryRaw(env, assetId, windowStart);
        const memPts =
          assetId === 'usdt' && d1Pts.length >= 4
            ? []
            : getDomesticIntradayTicks(assetId).filter((p) => p[0] >= windowStart && p[0] <= nowSec + 60);
        return [...d1Pts, ...memPts];
      },
      getMultiDayFallbackPoints: (assetId, minTs) => queryD1DomesticHistoryRaw(env, assetId, minTs),
      fetchIranMarketDaily: fetchIranMarketDailyRaw,
      fetchNerkharaDaily: fetchNerkharaDailyRaw,
      fetchNerkhsanjRatesText: fetchNerkhsanjRatesTextWorker
    }
  });
}

export async function saveUsdtHistoryCache(env, cacheKey, payload, now) {
  if (hasPricesKv(env)) {
    await env.PRICES_KV.put(cacheKey, JSON.stringify(payload), { expirationTtl: 21600 });
    return;
  }
  if (env && env.DB) {
    await kvPut(env, cacheKey, payload, now);
  }
}

export async function loadUsdtHistoryCache(env, cacheKey) {
  if (hasPricesKv(env)) {
    try {
      const saved = await env.PRICES_KV.get(cacheKey, { type: 'json', cacheTtl: 300 });
      if (saved && Array.isArray(saved.points)) return saved;
    } catch {}
  }
  if (env && env.DB) {
    try {
      const row = await kvGet(env, cacheKey);
      if (row && row.v) {
        const parsed = typeof row.v === 'string' ? JSON.parse(row.v) : row.v;
        if (parsed && Array.isArray(parsed.points)) return parsed;
      }
    } catch {}
  }
  return null;
}

export async function wallexHistory(symbol, range, refPrice = 0) {
  return fetchWallexHistory({
    symbol,
    range,
    refPrice,
    nowSec: nowS(),
    fetchJson: fetchJSON,
    timeoutSec: 5
  });
}

export async function history(env, url, ctx = null) {
  const id = url.searchParams.get('id') || '';
  const range = url.searchParams.get('range') || '1D';
  if (!/^[a-z0-9]{1,20}$/.test(id) || !Object.hasOwn(RANGES, range)) {
    throw new HttpError(400, 'پارامتر نامعتبر است.');
  }

  const cacheKey = `${id}:${range}`;
  const t = nowS();
  const ttlSec = range === '1H' || range === '1D' ? 60 : 900;

  // ۱. بررسی کش حافظه Worker
  const mem = historyMemCache.get(cacheKey);
  if (mem && t - mem.at < ttlSec && mem.data?.points?.length >= 2) {
    return json(mem.data, 200, { 'cache-control': `public, max-age=${ttlSec}` });
  }

  // ۲. بررسی Cloudflare Cache API با کلید مجزا برای هر دارایی و بازه (بدون اطلاعات کاربر)
  let edgeCache = null;
  const edgeHistoryUrl = `https://edge.darayi.local/api/history?id=${encodeURIComponent(id)}&range=${encodeURIComponent(range)}`;
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      edgeCache = caches.default;
      const cachedRes = await edgeCache.match(edgeHistoryUrl);
      if (cachedRes) {
        const cachedAt = Number(cachedRes.headers.get('x-darayi-cached-at') || 0);
        if (cachedAt > 0 && t - cachedAt <= ttlSec) {
          return cachedRes;
        }
      }
    }
  } catch {}

  // ۳. ادغام درخواست‌های هم‌زمان (In-Flight Request Coalescing) بدون اشتراک‌گذاری Promise بین درخواست‌ها
  const existingHistState = historyInFlight.get(cacheKey);
  if (isInFlightStateActive(existingHistState)) {
    const settled = await waitForCoordinationState(() => existingHistState, IN_FLIGHT_WAIT_MS);
    if (settled?.done && settled.result) {
      return json(settled.result.body, 200, settled.result.headers);
    }
    const memAfterWait = historyMemCache.get(cacheKey);
    if (memAfterWait && memAfterWait.data?.points?.length >= 2) {
      return json(memAfterWait.data, 200, { 'cache-control': `public, max-age=${ttlSec}` });
    }
  } else if (existingHistState && !isInFlightStateActive(existingHistState)) {
    historyInFlight.delete(cacheKey);
  }

  const histState = { startedAt: Date.now(), done: false, result: null };
  historyInFlight.set(cacheKey, histState);
  let resPayload = null;
  try {
    // مسیر نمودارها هرگز نباید به‌صورت غیرمستقیم فرایند دریافت قیمت لحظه‌ای از صرافی‌ها را آغاز کند
    const prices = await getPrices(env);
    const it = prices.items?.[id];
    const isDomesticAsset =
      id !== 'usdt' &&
      (Boolean(NERKH[id]) ||
        Boolean(DOMESTIC_EXTRA[id]) ||
        Boolean(IRAN_MARKET_MAP[id]) ||
        Boolean(DOMESTIC_META[id]) ||
        it?.kind === 'domestic');
    if (Object.keys(prices.items || {}).length > 0 && !it && id !== 'usdt' && !isDomesticAsset && !ASSETS[id]) {
      resPayload = {
        body: { id, range, currency: 'USDT', points: [], unavailable: true, reason: 'unknown_asset' },
        headers: { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=60' }
      };
      return json(resPayload.body, 200, resPayload.headers);
    }

    const buildCachedResult = (payload) => {
      setBoundedMapEntry(historyMemCache, cacheKey, { at: t, data: payload }, 400);
      const headers = {
        'access-control-allow-origin': '*',
        'cache-control': `public, max-age=${ttlSec}`,
        'x-darayi-cached-at': String(t)
      };
      if (edgeCache && ctx && ctx.waitUntil && payload.points?.length >= 2) {
        try {
          ctx.waitUntil(edgeCache.put(edgeHistoryUrl, json(payload, 200, headers)));
        } catch {}
      }
      return { body: payload, headers };
    };

    const liveRefTs = it
      ? Number(it.sourceTimestamp) > 1500000000
        ? Math.floor(Number(it.sourceTimestamp))
        : Number(it.t) > 1500000000
          ? Math.floor(Number(it.t))
          : 0
      : 0;

    // ۱. تاریخچه رمزارزها و تتر (مستقیم از کندل‌های واقعی صرافی)
    if (it?.crypto || !isDomesticAsset) {
      if (id === 'usdt') {
        const refP = it && !isPriceItemStale(it, 'usdt', t) ? it.price || 0 : 0;
        const usdtCacheKey = `hist_cache:usdt:${range}`;
        let pts = await wallexHistory('USDTTMN', range, refP);
        let srcUsed = 'wallex';
        if (pts.length >= 2) {
          const lastW = histKvWriteAt.get(usdtCacheKey) || 0;
          if (t - lastW >= 180) {
            histKvWriteAt.set(usdtCacheKey, t);
            const saveJob = saveUsdtHistoryCache(env, usdtCacheKey, { t, points: pts }, t).catch(() => {});
            if (ctx?.waitUntil) ctx.waitUntil(saveJob);
          }
        } else {
          try {
            const saved = await loadUsdtHistoryCache(env, usdtCacheKey);
            const maxAge = 21600;
            if (saved && Array.isArray(saved.points) && saved.points.length >= 2 && t - (saved.t || 0) <= maxAge) {
              pts = validateHistoryPoints(saved.points, range, t, true, refP, false, liveRefTs);
              srcUsed = 'wallex_cache';
            }
          } catch {}
        }
        let archChartSource = null;
        if (pts.length < 2) {
          const archRes = await archiveHistory('usdt', range, it, env);
          pts = validateHistoryPoints(archRes.points, range, t, true, refP, false, liveRefTs);
          srcUsed = archRes.source || (range === '1H' || range === '1D' ? 'd1_intraday' : 'archive');
          archChartSource = archRes.chartSource || null;
        }
        if (pts.length >= 2) {
          const usdtChartSource =
            srcUsed === 'wallex' || srcUsed === 'wallex_cache'
              ? 'wallex'
              : normalizeHistorySourceTag(archChartSource || srcUsed) || null;
          pts = appendCompatibleUsdtLiveTail(pts, {
            chartSource: usdtChartSource,
            liveItem: it,
            nowSec: t,
            refPrice: refP,
            liveRefTs
          });
          const meta = buildHistoryMetadata({
            id,
            range,
            source: srcUsed,
            chartSource: usdtChartSource,
            points: pts,
            liveItem: it,
            nowSec: t,
            isDomestic: true
          });
          resPayload = buildCachedResult({ id, range, currency: 'IRT', ...meta, points: pts });
          return json(resPayload.body, 200, resPayload.headers);
        }
        resPayload = {
          body: { id, range, currency: 'IRT', points: [], unavailable: true, reason: 'insufficient_real_points' },
          headers: {}
        };
        return json(resPayload.body, 200, resPayload.headers);
      }

      const exchangeHit = await resolveExchangeCryptoHistory({
        id,
        range,
        liveItem: it,
        nowSec: t,
        sources: SOURCES,
        liveRefTs
      });
      if (exchangeHit) {
        const meta = buildHistoryMetadata({
          id,
          range,
          source: exchangeHit.name,
          chartSource: exchangeHit.name,
          points: exchangeHit.points,
          liveItem: it,
          nowSec: t,
          isDomestic: false
        });
        resPayload = buildCachedResult({ id, range, currency: 'USDT', ...meta, points: exchangeHit.points });
        return json(resPayload.body, 200, resPayload.headers);
      }
      resPayload = {
        body: { id, range, currency: 'USDT', points: [], unavailable: true, reason: 'exchange_klines_unavailable' },
        headers: {}
      };
      return json(resPayload.body, 200, resPayload.headers);
    }

    // ۲. تاریخچه واقعی طلا، سکه و ارزهای داخلی (بدون هیچ نقطه مصنوعی و با فیلتر سخت‌گیرانه بازه)
    let archRes = { points: [], source: 'archive', chartSource: null };
    try {
      archRes = await archiveHistory(id, range, it, env);
    } catch {}

    const curPrice = it && !isPriceItemStale(it, id, t) ? it.price || 0 : 0;
    const isIntraday = range === '1H' || range === '1D';
    // appendCompatibleMultiLiveTail و selectConsistentIntradaySeries کنترل هم‌منبعی را انجام داده‌اند؛ از الحاق بدون بررسی منبع در validateHistoryPoints جلوگیری می‌شود
    const points = validateHistoryPoints(archRes.points, range, t, true, curPrice, false, liveRefTs);
    if (points.length < 2) {
      resPayload = {
        body: {
          id,
          range,
          currency: it?.unit || 'IRT',
          points: [],
          unavailable: true,
          reason: isIntraday ? 'insufficient_intraday_history' : 'archive_unavailable'
        },
        headers: {}
      };
      return json(resPayload.body, 200, resPayload.headers);
    }

    const srcUsed = archRes.source || (isIntraday ? 'd1_intraday' : 'archive');
    const meta = buildHistoryMetadata({
      id,
      range,
      source: srcUsed,
      chartSource: archRes.chartSource || null,
      points,
      liveItem: it,
      nowSec: t,
      isDomestic: true
    });
    resPayload = buildCachedResult({
      id,
      range,
      currency: it?.unit || 'IRT',
      ...meta,
      points
    });
    return json(resPayload.body, 200, resPayload.headers);
  } finally {
    if (!resPayload) {
      const memFallback = historyMemCache.get(cacheKey);
      if (memFallback?.data) {
        resPayload = { body: memFallback.data, headers: { 'cache-control': `public, max-age=${ttlSec}` } };
      }
    }
    histState.result = resPayload;
    histState.done = true;
    if (historyInFlight.get(cacheKey) === histState) {
      historyInFlight.delete(cacheKey);
    }
  }
}
