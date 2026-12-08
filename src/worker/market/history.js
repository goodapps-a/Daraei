// Historical chart resolution, precomputed USD/USDT bundle builder, shared cross-Isolate caching, and /api/history handler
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
  HISTORY_BUNDLE_KEY,
  PRECOMPUTED_HISTORY_ASSET_IDS,
  PRECOMPUTED_HISTORY_RANGES,
  emptyHistoryBundle,
  normalizeHistoryBundleMeta,
  computeHistoryBundleSignature,
  computeSingleChartSignature,
  normalizeHistorySourceTag,
  buildHistoryMetadata,
  validateHistoryPoints,
  appendCompatibleUsdtLiveTail,
  resolveArchiveHistory,
  resolveExchangeCryptoHistory
} from '../../shared/history/index.js';
import { nowS, json, HttpError, IN_FLIGHT_WAIT_MS, isInFlightStateActive, waitForCoordinationState } from '../http.js';
import { kvGet, kvPut, hasPricesKv } from '../services/settings.js';
import {
  getDomesticIntradayTicks,
  getDirtySparksSinceMap,
  queryD1DomesticHistoryRaw,
  queryD1HourlyHistoryRaw,
  queryD1DailyHistoryRaw
} from './d1-history.js';
import {
  ASSETS,
  getPrices,
  getSnapshotStaleS,
  hasPriceCoordinator,
  getPriceCoordinatorStub
} from './snapshots.js';
import { fetchJSON, SOURCES } from './refresh.js';

export { HISTORY_BUNDLE_KEY, computeSingleChartSignature };

const dailyArchiveMemCache = new Map();
const historyMemCache = new Map();
const historyInFlight = new Map();
const histKvWriteAt = new Map();
const sharedKvWriteMeta = new Map();
const wallexMemoCache = new Map();

let inMemoryHistoryBundle = null;
let inMemoryBundleLoadedAt = 0;
let lastBundleKvWriteTime = 0;
let lastBundleKvSig = '';

const WALLEX_MEMO_TTL_S = 30;
const BUNDLE_INTRADAY_TTL_MIN_S = 360;
const BUNDLE_MULTIDAY_TTL_S = 1800;
const BUNDLE_MULTIDAY_BUILD_INTERVAL_S = 900;

export function clearHistoryCaches() {
  dailyArchiveMemCache.clear();
  historyMemCache.clear();
  histKvWriteAt.clear();
  sharedKvWriteMeta.clear();
  wallexMemoCache.clear();
  inMemoryHistoryBundle = null;
  inMemoryBundleLoadedAt = 0;
  lastBundleKvWriteTime = 0;
  lastBundleKvSig = '';
}

export function resetHistoryState() {
  clearHistoryCaches();
  historyInFlight.clear();
}

export function getSharedHistoryCacheKey(id, range) {
  return `hist_cache:v1:${id}:${range}`;
}

export async function readHistoryBundleKv(env) {
  if (hasPricesKv(env)) {
    try {
      const saved = await env.PRICES_KV.get(HISTORY_BUNDLE_KEY, { type: 'json', cacheTtl: 60 });
      if (saved && typeof saved === 'object' && saved.assets && Object.keys(saved.assets).length > 0) {
        const normalized = normalizeHistoryBundleMeta(saved);
        if (normalized.bundleId) return normalized;
      }
    } catch {}
  }
  if (!hasPricesKv(env) && env && env.DB) {
    try {
      const row = await kvGet(env, HISTORY_BUNDLE_KEY);
      if (row && row.v) {
        const parsed = typeof row.v === 'string' ? JSON.parse(row.v) : row.v;
        if (parsed && typeof parsed === 'object' && parsed.assets && Object.keys(parsed.assets).length > 0) {
          const normalized = normalizeHistoryBundleMeta(parsed);
          if (normalized.bundleId) return normalized;
        }
      }
    } catch {}
  }
  return null;
}

async function writeHistoryBundleKv(env, bundle, forceWrite = false, allowDbFallback = false) {
  const normalized = normalizeHistoryBundleMeta(bundle);
  if (!normalized.bundleId) return false;
  const now = nowS();
  if (
    lastBundleKvWriteTime > 0 &&
    normalized.sig &&
    normalized.sig === lastBundleKvSig &&
    now - lastBundleKvWriteTime < 1500
  ) {
    return false;
  }
  if (!forceWrite && lastBundleKvWriteTime > 0 && now - lastBundleKvWriteTime < 240 && normalized.sig === lastBundleKvSig) {
    return false;
  }
  if (hasPricesKv(env)) {
    try {
      await env.PRICES_KV.put(HISTORY_BUNDLE_KEY, JSON.stringify(normalized), { expirationTtl: 21600 });
      lastBundleKvWriteTime = now;
      lastBundleKvSig = normalized.sig;
      return true;
    } catch {
      return false;
    }
  }
  if (allowDbFallback && env && env.DB) {
    try {
      await kvPut(env, HISTORY_BUNDLE_KEY, normalized, now);
      lastBundleKvWriteTime = now;
      lastBundleKvSig = normalized.sig;
      return true;
    } catch {}
  }
  return false;
}

export async function getSharedHistoryCacheKv(env, id, range) {
  const key = getSharedHistoryCacheKey(id, range);
  if (hasPricesKv(env)) {
    try {
      const saved = await env.PRICES_KV.get(key, { type: 'json', cacheTtl: 60 });
      if (saved && saved.payload && Array.isArray(saved.payload.points) && saved.payload.points.length >= 2) {
        return {
          at: Number(saved.at) || 0,
          sig: typeof saved.sig === 'string' ? saved.sig : '',
          payload: saved.payload
        };
      }
    } catch {}
  }
  if (!hasPricesKv(env) && env && env.DB) {
    try {
      const row = await kvGet(env, key);
      if (row && row.v) {
        const parsed = typeof row.v === 'string' ? JSON.parse(row.v) : row.v;
        if (parsed && parsed.payload && Array.isArray(parsed.payload.points) && parsed.payload.points.length >= 2) {
          return {
            at: Number(parsed.at) || 0,
            sig: typeof parsed.sig === 'string' ? parsed.sig : '',
            payload: parsed.payload
          };
        }
      }
    } catch {}
  }
  return null;
}

export async function writeSharedHistoryCacheKv(env, id, range, payload, nowSec = nowS(), opts = {}) {
  if (!payload || !Array.isArray(payload.points) || payload.points.length < 2) return false;
  const key = getSharedHistoryCacheKey(id, range);
  const sig = computeSingleChartSignature(payload);
  const localMeta = sharedKvWriteMeta.get(key);
  const prevAt = Math.max(Number(opts.prevKvWrittenAt || 0), Number(localMeta?.at || 0));
  const prevSig = String(opts.prevKvSig || localMeta?.sig || '');
  const minInterval = range === '1H' || range === '1D' ? 240 : 900;

  if (prevAt > 0) {
    if (prevSig && prevSig === sig && nowSec - prevAt < 900) return false;
    if (nowSec - prevAt < minInterval) return false;
  }

  const record = { at: nowSec, sig, payload };
  if (hasPricesKv(env)) {
    try {
      await env.PRICES_KV.put(key, JSON.stringify(record), { expirationTtl: 21600 });
      setBoundedMapEntry(sharedKvWriteMeta, key, { at: nowSec, sig }, 400);
      return true;
    } catch {
      return false;
    }
  }
  if (opts.allowDbKv && env && env.DB) {
    try {
      await kvPut(env, key, record, nowSec);
      setBoundedMapEntry(sharedKvWriteMeta, key, { at: nowSec, sig }, 400);
      return true;
    } catch {}
  }
  return false;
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

function buildMultiTierD1ResultFromArrays({ daily = [], hourly = [], raw = [], minTs, nowSec, range }) {
  if (range === '1Y') {
    const filteredDaily = daily.filter((p) => p[0] >= Math.floor(minTs / 86400) * 86400 && p[0] <= nowSec + 3600);
    const lastDailyEnd = filteredDaily.length ? filteredDaily[filteredDaily.length - 1][0] + 86400 : minTs;
    const tailHourly = lastDailyEnd <= nowSec
      ? hourly.filter((p) => p[0] >= Math.max(minTs, lastDailyEnd) && p[0] <= nowSec + 3600)
      : [];
    if (filteredDaily.length >= 2) {
      return { points: [...filteredDaily, ...tailHourly], source: 'd1_daily' };
    }
    if (filteredDaily.length + tailHourly.length >= 2) {
      return { points: [...filteredDaily, ...tailHourly], source: filteredDaily.length ? 'd1_daily' : 'd1_hourly' };
    }
    const allHourly = hourly.filter((p) => p[0] >= minTs && p[0] <= nowSec + 3600);
    if (allHourly.length >= 2) {
      return { points: allHourly, source: 'd1_hourly' };
    }
    return { points: filteredDaily, source: 'd1_daily' };
  }

  if (range === '1M') {
    const minH = Math.floor(minTs / 3600) * 3600;
    const minD = Math.floor(minTs / 86400) * 86400;
    const filteredHourly = hourly.filter((p) => p[0] >= minH && p[0] <= nowSec + 3600);
    const filteredDaily = daily.filter((p) => p[0] >= minD && p[0] <= nowSec + 3600);
    if (filteredHourly.length >= 2) {
      const firstHourlyDay = Math.floor(filteredHourly[0][0] / 86400) * 86400;
      const earlierDaily = filteredDaily.filter((p) => p[0] < firstHourlyDay);
      return { points: [...earlierDaily, ...filteredHourly], source: 'd1_hourly' };
    }
    if (filteredDaily.length >= 2) {
      return { points: filteredDaily, source: 'd1_daily' };
    }
    return {
      points: [...filteredDaily, ...filteredHourly],
      source: filteredHourly.length ? 'd1_hourly' : 'd1_daily'
    };
  }

  const minH = Math.floor(minTs / 3600) * 3600;
  const filteredHourly = hourly.filter((p) => p[0] >= minH && p[0] <= nowSec + 3600);
  if (filteredHourly.length >= 2) {
    const lastHourEnd = filteredHourly[filteredHourly.length - 1][0] + 3600;
    const rawTail = lastHourEnd <= nowSec + 60
      ? raw.filter((p) => p[0] >= Math.max(minTs, lastHourEnd) && p[0] <= nowSec + 60)
      : [];
    return { points: [...filteredHourly, ...rawTail], source: 'd1_hourly' };
  }
  const filteredRaw = raw.filter((p) => p[0] >= minTs && p[0] <= nowSec + 60);
  return { points: filteredRaw.length >= 2 ? filteredRaw : [...filteredHourly, ...filteredRaw], source: 'd1_intraday' };
}

async function resolveMultiTierD1Fallback(env, assetId, minTs, nowSec, range) {
  if (!env || !env.DB || !assetId) return { points: [], source: 'd1_intraday' };

  if (range === '1Y') {
    const daily = await queryD1DailyHistoryRaw(env, assetId, Math.floor(minTs / 86400) * 86400, 600);
    const lastDailyEnd = daily.length ? daily[daily.length - 1][0] + 86400 : minTs;
    const tailHourly = lastDailyEnd <= nowSec
      ? await queryD1HourlyHistoryRaw(env, assetId, Math.max(minTs, lastDailyEnd), 1200)
      : [];
    if (daily.length >= 2) {
      return { points: [...daily, ...tailHourly], source: 'd1_daily' };
    }
    if (daily.length + tailHourly.length >= 2) {
      return { points: [...daily, ...tailHourly], source: daily.length ? 'd1_daily' : 'd1_hourly' };
    }
    const hourly = await queryD1HourlyHistoryRaw(env, assetId, minTs, 1500);
    if (hourly.length >= 2) {
      return { points: hourly, source: 'd1_hourly' };
    }
    return { points: daily, source: 'd1_daily' };
  }

  if (range === '1M') {
    const hourly = await queryD1HourlyHistoryRaw(env, assetId, Math.floor(minTs / 3600) * 3600, 1500);
    const daily = await queryD1DailyHistoryRaw(env, assetId, Math.floor(minTs / 86400) * 86400, 100);
    if (hourly.length >= 2) {
      const firstHourlyDay = Math.floor(hourly[0][0] / 86400) * 86400;
      const earlierDaily = daily.filter((p) => p[0] < firstHourlyDay);
      return { points: [...earlierDaily, ...hourly], source: 'd1_hourly' };
    }
    if (daily.length >= 2) {
      return { points: daily, source: 'd1_daily' };
    }
    return { points: [...daily, ...hourly], source: hourly.length ? 'd1_hourly' : 'd1_daily' };
  }

  // بازه‌های 3D و 1W: ترکیب هوشمند خلاصه ساعتی + دنباله خام روزهای اخیر بدون هم‌پوشانی
  const hourly = await queryD1HourlyHistoryRaw(env, assetId, Math.floor(minTs / 3600) * 3600, 500);
  if (hourly.length >= 2) {
    const lastHourEnd = hourly[hourly.length - 1][0] + 3600;
    const rawTail = lastHourEnd <= nowSec + 60
      ? await queryD1DomesticHistoryRaw(env, assetId, Math.max(minTs, lastHourEnd), 800)
      : [];
    return { points: [...hourly, ...rawTail], source: 'd1_hourly' };
  }
  const raw = await queryD1DomesticHistoryRaw(env, assetId, minTs, 1500);
  return { points: raw.length >= 2 ? raw : [...hourly, ...raw], source: 'd1_intraday' };
}

// استخراج تاریخچه واقعی طلا، سکه و ارز از هسته مشترک با آداپتورهای D1 و کش کلادفلر
export async function archiveHistory(id, range, liveItem = null, env = null, opts = {}) {
  const customNowSec = Number.isFinite(Number(opts?.nowSec)) ? Math.floor(Number(opts.nowSec)) : nowS();
  const extraAdapters = opts?.adapters && typeof opts.adapters === 'object' ? opts.adapters : {};
  return resolveArchiveHistory({
    id,
    range,
    liveItem,
    nowSec: customNowSec,
    adapters: {
      getIntradayPoints: async (assetId, windowStart, nowSec) => {
        const d1Pts = await queryD1DomesticHistoryRaw(env, assetId, windowStart);
        const memPts =
          assetId === 'usdt' && d1Pts.length >= 4
            ? []
            : getDomesticIntradayTicks(assetId).filter((p) => p[0] >= windowStart && p[0] <= nowSec + 60);
        return [...d1Pts, ...memPts];
      },
      getMultiDayFallbackPoints: (assetId, minTs, nowSec, r) =>
        resolveMultiTierD1Fallback(env, assetId, minTs, nowSec, r),
      fetchIranMarketDaily: fetchIranMarketDailyRaw,
      fetchNerkharaDaily: fetchNerkharaDailyRaw,
      fetchNerkhsanjRatesText: fetchNerkhsanjRatesTextWorker,
      ...extraAdapters
    }
  });
}

export async function saveUsdtHistoryCache(env, cacheKey, payload, now) {
  if (hasPricesKv(env)) {
    try {
      await env.PRICES_KV.put(cacheKey, JSON.stringify(payload), { expirationTtl: 21600 });
      return;
    } catch {}
  }
  if (!hasPricesKv(env) && env && env.DB) {
    try {
      await kvPut(env, cacheKey, payload, now);
    } catch {}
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

export async function wallexHistory(symbol, range, refPrice = 0, opts = {}) {
  const tNow = Number.isFinite(Number(opts?.nowSec)) ? Math.floor(Number(opts.nowSec)) : nowS();
  const memoKey = `${symbol}:${range}`;
  if (!opts?.force) {
    const memoHit = wallexMemoCache.get(memoKey);
    if (memoHit && Array.isArray(memoHit.points) && memoHit.points.length >= 2 && Math.abs(tNow - memoHit.at) < WALLEX_MEMO_TTL_S) {
      return memoHit.points;
    }
  }
  const pts = await fetchWallexHistory({
    symbol,
    range,
    refPrice,
    nowSec: tNow,
    fetchJson: fetchJSON,
    timeoutSec: 5
  });
  if (Array.isArray(pts) && pts.length >= 2) {
    setBoundedMapEntry(wallexMemoCache, memoKey, { at: tNow, points: pts }, 24);
  }
  return pts;
}

export async function resolveSingleChartPayload(env, opts = {}) {
  const id = String(opts.id || '');
  const range = String(opts.range || '1D');
  const t = Number.isFinite(Number(opts.nowSec)) ? Math.floor(Number(opts.nowSec)) : nowS();

  let pricesItems = opts.pricesItems && typeof opts.pricesItems === 'object' ? opts.pricesItems : null;
  let it = opts.liveItem !== undefined ? opts.liveItem : (pricesItems ? pricesItems[id] : undefined);
  if (!pricesItems && it === undefined) {
    const prices = await getPrices(env);
    pricesItems = prices?.items || {};
    it = pricesItems[id];
  } else if (!it && pricesItems && pricesItems[id]) {
    it = pricesItems[id];
  }

  const isDomesticAsset =
    id !== 'usdt' &&
    (Boolean(NERKH[id]) ||
      Boolean(DOMESTIC_EXTRA[id]) ||
      Boolean(IRAN_MARKET_MAP[id]) ||
      Boolean(DOMESTIC_META[id]) ||
      it?.kind === 'domestic');

  if (pricesItems && Object.keys(pricesItems).length > 0 && !it && id !== 'usdt' && !isDomesticAsset && !ASSETS[id]) {
    return {
      ok: false,
      reason: 'unknown_asset',
      payload: { id, range, currency: 'USDT', points: [], unavailable: true, reason: 'unknown_asset' }
    };
  }

  const liveRefTs = it
    ? Number(it.sourceTimestamp) > 1500000000
      ? Math.floor(Number(it.sourceTimestamp))
      : Number(it.t) > 1500000000
        ? Math.floor(Number(it.t))
        : 0
    : 0;

  // ۱. تاریخچه رمزارزها و تتر
  if (it?.crypto || !isDomesticAsset) {
    if (id === 'usdt') {
      const refP = it && !isPriceItemStale(it, 'usdt', t) ? it.price || 0 : 0;
      const usdtCacheKey = `hist_cache:usdt:${range}`;
      let pts = typeof opts.wallexFetcher === 'function'
        ? await opts.wallexFetcher('USDTTMN', range, refP)
        : await wallexHistory('USDTTMN', range, refP, { nowSec: t });
      let srcUsed = 'wallex';
      let wallexHealthy = Array.isArray(pts) && pts.length >= 2;
      if (wallexHealthy && opts.allowLegacyUsdtKvWrite) {
        const lastW = histKvWriteAt.get(usdtCacheKey) || 0;
        if (t - lastW >= 180) {
          histKvWriteAt.set(usdtCacheKey, t);
          await saveUsdtHistoryCache(env, usdtCacheKey, { t, points: pts }, t).catch(() => {});
        }
      }
      if (!wallexHealthy) {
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
      if (!Array.isArray(pts) || pts.length < 2) {
        const archRes = await archiveHistory('usdt', range, it, env, {
          nowSec: t,
          adapters: opts.preloadedArchiveAdapters || null
        });
        pts = validateHistoryPoints(archRes.points, range, t, true, refP, false, liveRefTs);
        srcUsed = archRes.source || (range === '1H' || range === '1D' ? 'd1_intraday' : 'archive');
        archChartSource = archRes.chartSource || null;
      }
      if (Array.isArray(pts) && pts.length >= 2) {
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
        return {
          ok: true,
          payload: { id, range, currency: 'IRT', ...meta, points: pts }
        };
      }
      return {
        ok: false,
        reason: 'insufficient_real_points',
        payload: { id, range, currency: 'IRT', points: [], unavailable: true, reason: 'insufficient_real_points' }
      };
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
      return {
        ok: true,
        payload: { id, range, currency: 'USDT', ...meta, points: exchangeHit.points }
      };
    }
    return {
      ok: false,
      reason: 'exchange_klines_unavailable',
      payload: { id, range, currency: 'USDT', points: [], unavailable: true, reason: 'exchange_klines_unavailable' }
    };
  }

  // ۲. تاریخچه واقعی طلا، سکه و ارزهای داخلی
  let archRes = { points: [], source: 'archive', chartSource: null };
  try {
    archRes = await archiveHistory(id, range, it, env, {
      nowSec: t,
      adapters: opts.preloadedArchiveAdapters || null
    });
  } catch {}

  const curPrice = it && !isPriceItemStale(it, id, t) ? it.price || 0 : 0;
  const isIntraday = range === '1H' || range === '1D';
  const points = validateHistoryPoints(archRes.points, range, t, true, curPrice, false, liveRefTs);
  if (points.length < 2) {
    const reason = isIntraday ? 'insufficient_intraday_history' : 'archive_unavailable';
    return {
      ok: false,
      reason,
      payload: {
        id,
        range,
        currency: it?.unit || 'IRT',
        points: [],
        unavailable: true,
        reason
      }
    };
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
  return {
    ok: true,
    payload: {
      id,
      range,
      currency: it?.unit || 'IRT',
      ...meta,
      points
    }
  };
}

async function loadExistingServerHistoryBundle(env) {
  if (inMemoryHistoryBundle && inMemoryHistoryBundle.bundleId) {
    return inMemoryHistoryBundle;
  }
  if (hasPriceCoordinator(env)) {
    try {
      const stub = getPriceCoordinatorStub(env);
      const res = await stub.fetch('https://price-coordinator.internal/history-bundle', { method: 'GET' });
      if (res && res.ok) {
        const body = await res.json();
        const normalized = normalizeHistoryBundleMeta(body?.bundle);
        if (normalized.bundleId) {
          inMemoryHistoryBundle = normalized;
          inMemoryBundleLoadedAt = nowS();
          return normalized;
        }
      }
    } catch {}
  }
  const kvBundle = await readHistoryBundleKv(env);
  if (kvBundle && kvBundle.bundleId) {
    inMemoryHistoryBundle = kvBundle;
    inMemoryBundleLoadedAt = nowS();
    return kvBundle;
  }
  return emptyHistoryBundle();
}

export async function buildAndPersistServerHistoryBundle(env, pricesSnap, nowSec = nowS(), opts = {}) {
  const t = Number.isFinite(Number(nowSec)) ? Math.floor(Number(nowSec)) : nowS();
  const prevBundle = await loadExistingServerHistoryBundle(env);
  const prevAssets = prevBundle.assets && typeof prevBundle.assets === 'object' ? prevBundle.assets : {};
  const items = pricesSnap && pricesSnap.items && typeof pricesSnap.items === 'object' ? pricesSnap.items : {};

  if (!Object.keys(items).length && !Object.keys(prevAssets).length) {
    return prevBundle;
  }

  const dirtyMap = getDirtySparksSinceMap();
  const forceAll = Boolean(opts.force || opts.source === 'admin');
  const updatedSet = new Set(Array.isArray(opts.updatedIds) ? opts.updatedIds : []);

  const shouldRebuildRange = (assetId, range) => {
    const prevEntry = prevAssets[assetId]?.[range];
    if (!prevEntry?.data?.points || prevEntry.data.points.length < 2) return true;
    if (prevEntry.data.stale) return true;
    if (forceAll) return true;
    const isIntraday = range === '1H' || range === '1D';
    const age = Math.max(0, t - Number(prevEntry.cachedAt || prevBundle.checkedAt || 0));
    if (isIntraday) {
      if (updatedSet.has(assetId)) return true;
      if (dirtyMap.has(assetId)) return true;
      return age >= 240;
    }
    if (dirtyMap.has(assetId)) return true;
    return age >= BUNDLE_MULTIDAY_BUILD_INTERVAL_S;
  };

  // ۱. پیش‌بارگذاری یک‌باره تاریخچه سه‌لایه D1 برای usd (جلوگیری از کوئری‌های تکراری در تمام بازه‌ها)
  const usdNeedIntraday = ['1H', '1D'].some((r) => shouldRebuildRange('usd', r));
  const usdNeedMulti = ['3D', '1W', '1M', '1Y'].some((r) => shouldRebuildRange('usd', r));
  let usdPreloadedAdapters = null;
  if (env && env.DB && (usdNeedIntraday || usdNeedMulti)) {
    try {
      const [rawPts, hourlyPts, dailyPts] = await Promise.all([
        queryD1DomesticHistoryRaw(env, 'usd', t - (usdNeedMulti ? RANGES['1W'] : RANGES['1D']), usdNeedMulti ? 2000 : 800),
        usdNeedMulti
          ? queryD1HourlyHistoryRaw(env, 'usd', Math.floor((t - RANGES['1M']) / 3600) * 3600, 1500)
          : Promise.resolve([]),
        usdNeedMulti
          ? queryD1DailyHistoryRaw(env, 'usd', Math.floor((t - RANGES['1Y']) / 86400) * 86400, 600)
          : Promise.resolve([])
      ]);
      usdPreloadedAdapters = {
        getIntradayPoints: async (assetId, windowStart, nSec) => {
          const d1Slice = rawPts.filter((p) => p[0] >= windowStart && p[0] <= nSec + 60);
          const memSlice =
            assetId === 'usdt' && d1Slice.length >= 4
              ? []
              : getDomesticIntradayTicks(assetId).filter((p) => p[0] >= windowStart && p[0] <= nSec + 60);
          return [...d1Slice, ...memSlice];
        },
        getMultiDayFallbackPoints: async (_assetId, minTs, nSec, r) =>
          buildMultiTierD1ResultFromArrays({
            daily: dailyPts,
            hourly: hourlyPts,
            raw: rawPts,
            minTs,
            nowSec: nSec,
            range: r
          })
      };
    } catch {}
  }

  // ۲. پیش‌بارگذاری اشتراکی کندل‌های Wallex برای تتر (اشتراک 1W->3D و 1Y->1M و اشتراک 1D با اسپارک‌ها)
  const usdtRefPrice = items.usdt && !isPriceItemStale(items.usdt, 'usdt', t) ? items.usdt.price || 0 : 0;
  let wallex1WCandles = null;
  let wallex1YCandles = null;
  let triedUsdt1W = false;
  let triedUsdt1Y = false;
  const needUsdt3D = shouldRebuildRange('usdt', '3D');
  const needUsdt1W = shouldRebuildRange('usdt', '1W');
  const needUsdt1M = shouldRebuildRange('usdt', '1M');
  const needUsdt1Y = shouldRebuildRange('usdt', '1Y');

  if (needUsdt3D || needUsdt1W || needUsdt1M || needUsdt1Y) {
    triedUsdt1W = Boolean(needUsdt3D || needUsdt1W);
    triedUsdt1Y = Boolean(needUsdt1M || needUsdt1Y);
    const [w1wSettled, w1ySettled] = await Promise.allSettled([
      triedUsdt1W
        ? wallexHistory('USDTTMN', '1W', usdtRefPrice, { nowSec: t })
        : Promise.resolve(null),
      triedUsdt1Y
        ? wallexHistory('USDTTMN', '1Y', usdtRefPrice, { nowSec: t })
        : Promise.resolve(null)
    ]);
    wallex1WCandles = w1wSettled.status === 'fulfilled' ? w1wSettled.value : null;
    wallex1YCandles = w1ySettled.status === 'fulfilled' ? w1ySettled.value : null;
  }

  const nextAssets = {};
  let anyUpdated = false;

  for (const assetId of PRECOMPUTED_HISTORY_ASSET_IDS) {
    const prevAssetRanges = prevAssets[assetId] && typeof prevAssets[assetId] === 'object' ? prevAssets[assetId] : {};
    const nextAssetRanges = {};

    for (const range of PRECOMPUTED_HISTORY_RANGES) {
      const prevEntry = prevAssetRanges[range];
      if (!shouldRebuildRange(assetId, range) && prevEntry?.data?.points?.length >= 2) {
        nextAssetRanges[range] = prevEntry;
        continue;
      }

      const wallexFetcherForRange = assetId === 'usdt'
        ? async (symbol, r, refP) => {
            if (r === '3D' || r === '1W') {
              if (Array.isArray(wallex1WCandles) && wallex1WCandles.length >= 2) {
                return r === '3D'
                  ? validateHistoryPoints(wallex1WCandles, '3D', t, true, refP, false)
                  : wallex1WCandles;
              }
              if (triedUsdt1W) return [];
            }
            if (r === '1M' || r === '1Y') {
              if (Array.isArray(wallex1YCandles) && wallex1YCandles.length >= 2) {
                return r === '1M'
                  ? validateHistoryPoints(wallex1YCandles, '1M', t, true, refP, false)
                  : wallex1YCandles;
              }
              if (triedUsdt1Y) return [];
            }
            return wallexHistory(symbol, r, refP, { nowSec: t });
          }
        : null;

      let resolved = { ok: false, reason: 'resolve_failed', payload: null };
      try {
        resolved = await resolveSingleChartPayload(env, {
          id: assetId,
          range,
          liveItem: items[assetId] || null,
          pricesItems: items,
          nowSec: t,
          allowLegacyUsdtKvWrite: false,
          preloadedArchiveAdapters: assetId === 'usd' ? usdPreloadedAdapters : null,
          wallexFetcher: wallexFetcherForRange
        });
      } catch (err) {
        resolved = { ok: false, reason: err?.message || 'resolve_error', payload: null };
      }

      if (resolved.ok && resolved.payload?.points?.length >= 2) {
        nextAssetRanges[range] = {
          cachedAt: t,
          data: resolved.payload
        };
        anyUpdated = true;
      } else if (prevEntry?.data?.points?.length >= 2) {
        // در صورت خطای موقت منبع، داده معتبر قبلی هرگز با داده ناقص یا خالی جایگزین نمی‌شود
        nextAssetRanges[range] = {
          cachedAt: Number(prevEntry.cachedAt) || Number(prevBundle.checkedAt) || t,
          data: {
            ...prevEntry.data,
            stale: true,
            cachedFallback: true,
            dataStatus: prevEntry.data.isDomestic ? 'archived' : 'published',
            sourceError: resolved.reason || 'upstream_unavailable'
          }
        };
      }
    }

    if (Object.keys(nextAssetRanges).length > 0) {
      nextAssets[assetId] = nextAssetRanges;
    }
  }

  if (!Object.keys(nextAssets).length) {
    return prevBundle;
  }

  const nextSig = computeHistoryBundleSignature(nextAssets);
  const sigChanged = !prevBundle.bundleId || nextSig !== prevBundle.sig;
  const ageSinceCheck = Math.max(0, t - Number(prevBundle.checkedAt || 0));

  if (!sigChanged && ageSinceCheck < 300 && !forceAll) {
    return prevBundle;
  }

  const prevSeq = Number(prevBundle.bundleSeq || 0);
  const nextSeq = sigChanged ? prevSeq + 1 : Math.max(1, prevSeq);
  const nextUpdatedAt = sigChanged ? t : (Number(prevBundle.updatedAt) || t);
  let nextBundle = normalizeHistoryBundleMeta({
    version: 1,
    bundleId: sigChanged ? `hbundle_${t}_${nextSeq}` : (prevBundle.bundleId || `hbundle_${t}_${nextSeq}`),
    bundleSeq: nextSeq,
    updatedAt: nextUpdatedAt,
    checkedAt: t,
    sig: nextSig,
    assets: nextAssets
  });

  const useCoordinator = hasPriceCoordinator(env);
  if (useCoordinator) {
    try {
      const stub = getPriceCoordinatorStub(env);
      const res = await stub.fetch(
        new Request('https://price-coordinator.internal/history-bundle', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            fromCron: true,
            source: opts?.source || 'cron',
            bundle: nextBundle
          })
        })
      );
      if (res) {
        const body = await res.json().catch(() => null);
        if ((res.status === 409 || body?.rejected) && body?.bundle?.bundleId) {
          const canonical = normalizeHistoryBundleMeta(body.bundle);
          inMemoryHistoryBundle = canonical;
          inMemoryBundleLoadedAt = nowS();
          return canonical;
        }
        if (res.ok && body?.bundle?.bundleId) {
          nextBundle = normalizeHistoryBundleMeta(body.bundle);
        }
      }
    } catch {}
  }

  await writeHistoryBundleKv(env, nextBundle, Boolean(forceAll || sigChanged), !useCoordinator);

  inMemoryHistoryBundle = nextBundle;
  inMemoryBundleLoadedAt = nowS();
  for (const aid of Object.keys(nextBundle.assets)) {
    for (const r of Object.keys(nextBundle.assets[aid])) {
      const entry = nextBundle.assets[aid][r];
      if (entry?.data?.points?.length >= 2) {
        setBoundedMapEntry(historyMemCache, `${aid}:${r}`, { at: Number(entry.cachedAt) || t, data: entry.data }, 400);
      }
    }
  }

  return nextBundle;
}

export async function history(env, url, ctx = null) {
  const id = url.searchParams.get('id') || '';
  const range = url.searchParams.get('range') || '1D';
  if (!/^[a-z0-9]{1,20}$/.test(id) || !Object.hasOwn(RANGES, range)) {
    throw new HttpError(400, 'پارامتر نامعتبر است.');
  }

  const cacheKey = `${id}:${range}`;
  const t = nowS();
  const isPrecomputed = PRECOMPUTED_HISTORY_ASSET_IDS.includes(id);
  const ttlSec = range === '1H' || range === '1D' ? 60 : 900;
  const bundleReadTtlSec = isPrecomputed
    ? (range === '1H' || range === '1D' ? Math.max(BUNDLE_INTRADAY_TTL_MIN_S, getSnapshotStaleS(env)) : BUNDLE_MULTIDAY_TTL_S)
    : ttlSec;
  const readFreshLimitSec = isPrecomputed ? bundleReadTtlSec : ttlSec;

  const makeCacheHeaders = (payload, ageBaseTs = t) => {
    const isStaleFallback = Boolean(payload?.stale);
    return {
      'access-control-allow-origin': '*',
      'cache-control': isStaleFallback ? 'public, max-age=15' : `public, max-age=${ttlSec}`,
      'x-darayi-cached-at': String(ageBaseTs)
    };
  };

  let staleFallbackCandidate = null;
  const recordStaleCandidate = (payload) => {
    if (payload && Array.isArray(payload.points) && payload.points.length >= 2) {
      staleFallbackCandidate = payload;
    }
  };

  // ۱. بررسی کش حافظه Isolate (شامل باندل آماده سرور و کش هر نمودار)
  const mem = historyMemCache.get(cacheKey);
  if (mem && mem.data?.points?.length >= 2) {
    recordStaleCandidate(mem.data);
    if (!mem.data.stale && t - mem.at < readFreshLimitSec) {
      return json(mem.data, 200, makeCacheHeaders(mem.data, mem.at));
    }
  }

  if (isPrecomputed && inMemoryHistoryBundle?.assets?.[id]?.[range]?.data?.points?.length >= 2) {
    const bundleEntry = inMemoryHistoryBundle.assets[id][range];
    const entryAt = Number(bundleEntry.cachedAt || inMemoryHistoryBundle.checkedAt || 0);
    recordStaleCandidate(bundleEntry.data);
    if (!bundleEntry.data.stale && entryAt > 0 && t - entryAt < bundleReadTtlSec) {
      setBoundedMapEntry(historyMemCache, cacheKey, { at: entryAt, data: bundleEntry.data }, 400);
      return json(bundleEntry.data, 200, makeCacheHeaders(bundleEntry.data, entryAt));
    }
  }

  // ۲. بررسی اختیاری Cloudflare Cache API (در دامنه‌های *.workers.dev ممکن است همیشه miss بدهد، پس متکی بر آن نیستیم)
  let edgeCache = null;
  const edgeHistoryUrl = `https://edge.darayi.local/api/history?id=${encodeURIComponent(id)}&range=${encodeURIComponent(range)}`;
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      edgeCache = caches.default;
      const cachedRes = await edgeCache.match(edgeHistoryUrl);
      if (cachedRes) {
        const cachedAt = Number(cachedRes.headers.get('x-darayi-cached-at') || 0);
        if (cachedAt > 0 && t - cachedAt <= readFreshLimitSec) {
          return cachedRes;
        }
      }
    }
  } catch {}

  const warmIsolateAndEdge = (payload, entryAt = t) => {
    if (!payload || !Array.isArray(payload.points) || payload.points.length < 2) return;
    if (!payload.stale) {
      setBoundedMapEntry(historyMemCache, cacheKey, { at: entryAt, data: payload }, 400);
      if (edgeCache && ctx && ctx.waitUntil) {
        try {
          ctx.waitUntil(edgeCache.put(edgeHistoryUrl, json(payload, 200, makeCacheHeaders(payload, entryAt))));
        } catch {}
      }
    }
  };

  // ۳. بررسی مخزن مشترک بین تمام Isolateها (KV و باندل در DO)
  if (isPrecomputed) {
    try {
      const kvBundle = await readHistoryBundleKv(env);
      const kvEntry = kvBundle?.assets?.[id]?.[range];
      if (kvEntry?.data?.points?.length >= 2) {
        inMemoryHistoryBundle = kvBundle;
        inMemoryBundleLoadedAt = t;
        recordStaleCandidate(kvEntry.data);
        const entryAt = Number(kvEntry.cachedAt || kvBundle.checkedAt || 0);
        if (!kvEntry.data.stale && entryAt > 0 && t - entryAt < bundleReadTtlSec) {
          warmIsolateAndEdge(kvEntry.data, entryAt);
          return json(kvEntry.data, 200, makeCacheHeaders(kvEntry.data, entryAt));
        }
      }
    } catch {}

    if (hasPriceCoordinator(env)) {
      try {
        const stub = getPriceCoordinatorStub(env);
        const doRes = await stub.fetch('https://price-coordinator.internal/history-bundle', { method: 'GET' });
        if (doRes && doRes.ok) {
          const doBody = await doRes.json();
          const doBundle = normalizeHistoryBundleMeta(doBody?.bundle);
          const doEntry = doBundle.assets?.[id]?.[range];
          if (doEntry?.data?.points?.length >= 2) {
            inMemoryHistoryBundle = doBundle;
            inMemoryBundleLoadedAt = t;
            recordStaleCandidate(doEntry.data);
            const entryAt = Number(doEntry.cachedAt || doBundle.checkedAt || 0);
            if (!doEntry.data.stale && entryAt > 0 && t - entryAt < bundleReadTtlSec) {
              warmIsolateAndEdge(doEntry.data, entryAt);
              return json(doEntry.data, 200, makeCacheHeaders(doEntry.data, entryAt));
            }
          }
        }
      } catch {}
    }
  }

  try {
    const sharedKvHit = await getSharedHistoryCacheKv(env, id, range);
    if (sharedKvHit?.payload?.points?.length >= 2) {
      recordStaleCandidate(sharedKvHit.payload);
      if (!sharedKvHit.payload.stale && sharedKvHit.at > 0 && t - sharedKvHit.at < ttlSec) {
        warmIsolateAndEdge(sharedKvHit.payload, sharedKvHit.at);
        return json(sharedKvHit.payload, 200, makeCacheHeaders(sharedKvHit.payload, sharedKvHit.at));
      }
    }
  } catch {}

  // ۴. ادغام درخواست‌های هم‌زمان داخل Isolate (In-Flight Coalescing)
  const existingHistState = historyInFlight.get(cacheKey);
  if (isInFlightStateActive(existingHistState)) {
    const settled = await waitForCoordinationState(() => existingHistState, IN_FLIGHT_WAIT_MS);
    if (settled?.done && settled.result) {
      return json(settled.result.body, 200, settled.result.headers);
    }
    const memAfterWait = historyMemCache.get(cacheKey);
    if (memAfterWait && memAfterWait.data?.points?.length >= 2) {
      return json(memAfterWait.data, 200, makeCacheHeaders(memAfterWait.data, memAfterWait.at));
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
    const items = prices?.items || {};
    const it = items[id];
    const isDomesticAsset =
      id !== 'usdt' &&
      (Boolean(NERKH[id]) ||
        Boolean(DOMESTIC_EXTRA[id]) ||
        Boolean(IRAN_MARKET_MAP[id]) ||
        Boolean(DOMESTIC_META[id]) ||
        it?.kind === 'domestic');
    if (Object.keys(items).length > 0 && !it && id !== 'usdt' && !isDomesticAsset && !ASSETS[id]) {
      resPayload = {
        body: { id, range, currency: 'USDT', points: [], unavailable: true, reason: 'unknown_asset' },
        headers: { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=60' }
      };
      return json(resPayload.body, 200, resPayload.headers);
    }

    // ۵. هماهنگی مرکزی بین Isolateها از طریق PriceCoordinator DO برای واکشی واحد در هر بازه انقضا
    if (hasPriceCoordinator(env)) {
      try {
        const stub = getPriceCoordinatorStub(env);
        const doResolveRes = await stub.fetch(
          new Request('https://price-coordinator.internal/history-resolve', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              id,
              range,
              liveItem: it || null,
              pricesItems: items,
              fallbackPayload: staleFallbackCandidate,
              nowSec: t
            })
          })
        );
        if (doResolveRes && doResolveRes.ok) {
          const doBody = await doResolveRes.json();
          if (doBody?.ok && doBody?.payload) {
            const p = doBody.payload;
            const headers = p.points?.length >= 2 ? makeCacheHeaders(p, t) : {};
            if (p.points?.length >= 2 && !p.stale) {
              warmIsolateAndEdge(p, t);
            }
            resPayload = { body: p, headers };
            return json(p, 200, headers);
          }
        }
      } catch {}
    }

    // ۶. Fallback محلی امن در صورت نبود یا خطای موقت PriceCoordinator DO
    const resolved = await resolveSingleChartPayload(env, {
      id,
      range,
      liveItem: it,
      pricesItems: items,
      nowSec: t,
      allowLegacyUsdtKvWrite: id === 'usdt'
    });

    if (resolved.ok && resolved.payload?.points?.length >= 2) {
      const writeJob = writeSharedHistoryCacheKv(env, id, range, resolved.payload, t, {
        allowDbKv: !hasPricesKv(env)
      }).catch(() => false);
      if (ctx?.waitUntil) ctx.waitUntil(writeJob);
      else await writeJob;
      const headers = makeCacheHeaders(resolved.payload, t);
      warmIsolateAndEdge(resolved.payload, t);
      resPayload = { body: resolved.payload, headers };
      return json(resPayload.body, 200, resPayload.headers);
    }

    if (staleFallbackCandidate?.points?.length >= 2) {
      const stalePayload = {
        ...staleFallbackCandidate,
        stale: true,
        cachedFallback: true,
        dataStatus: staleFallbackCandidate.isDomestic ? 'archived' : 'published',
        sourceError: resolved.reason || 'upstream_unavailable'
      };
      const headers = makeCacheHeaders(stalePayload, t);
      resPayload = { body: stalePayload, headers };
      return json(resPayload.body, 200, resPayload.headers);
    }

    resPayload = { body: resolved.payload, headers: {} };
    return json(resPayload.body, 200, resPayload.headers);
  } finally {
    if (!resPayload) {
      const memFallback = historyMemCache.get(cacheKey);
      if (memFallback?.data) {
        resPayload = { body: memFallback.data, headers: makeCacheHeaders(memFallback.data, memFallback.at || t) };
      } else if (staleFallbackCandidate) {
        const stalePayload = {
          ...staleFallbackCandidate,
          stale: true,
          cachedFallback: true,
          dataStatus: staleFallbackCandidate.isDomestic ? 'archived' : 'published',
          sourceError: 'resolve_exception'
        };
        resPayload = { body: stalePayload, headers: makeCacheHeaders(stalePayload, t) };
      }
    }
    histState.result = resPayload;
    histState.done = true;
    if (historyInFlight.get(cacheKey) === histState) {
      historyInFlight.delete(cacheKey);
    }
  }
}
