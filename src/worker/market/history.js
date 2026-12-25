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
  SHOWCASE_HISTORY_ASSET_IDS,
  PRECOMPUTED_HISTORY_RANGES,
  emptyHistoryBundle,
  normalizeHistoryBundleMeta,
  computeHistoryBundleSignature,
  computeSingleChartSignature,
  normalizeHistorySourceTag,
  buildHistoryMetadata,
  validateHistoryPoints,
  hasSufficientRangeCoverage,
  resampleHistoryPointsForRange,
  expandDailyArchiveToSubdailySlots,
  buildLeftBoundaryBridge,
  appendCompatibleUsdtLiveTail,
  resolveArchiveHistory,
  resolveExchangeCryptoHistory,
  getStorefrontHistoryTtlSec,
  isPayloadResolutionCurrent
} from '../../shared/history/index.js';
import { nowS, json, HttpError, IN_FLIGHT_WAIT_MS, isInFlightStateActive, waitForCoordinationState } from '../http.js';
import { kvGet, kvPut, hasPricesKv, recordKvPut, recordKvSkip } from '../services/settings.js';
import { resolveHistoryAndOpsDbs } from '../db/market-history-store.js';
import {
  getDomesticIntradayTicks,
  getDirtySparksSinceMap,
  queryD1DomesticHistoryRaw,
  queryD1HourlyHistoryRaw,
  queryD1_4hHistoryRaw,
  queryD1_8hHistoryRaw,
  queryD1DailyHistoryRaw,
  queryD1_3dHistoryRaw
} from './d1-history.js';
import {
  ASSETS,
  getPrices,
  getSparks,
  getIsolatePricesSnapshot,
  getIsolateSparksSnapshot,
  getSnapshotStaleS,
  getIsolateCacheVersion,
  syncIsolateCacheVersion,
  readCacheVersion,
  getIsolateSparksDirtySince,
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
const CORE_PRECOMPUTED_IDS = new Set(['usd', 'usdt']);
const DEFAULT_MAX_EXTRA_BUNDLE_EXTERNAL_FETCHES = 8;
export const BUNDLE_KV_MIN_INTERVAL_WITH_DO_S = 600;
export const BUNDLE_KV_MIN_INTERVAL_NO_DO_S = 240;
export const BUNDLE_KV_EXPIRATION_TTL_S = 86400;
export const BUNDLE_KV_UNCHANGED_TTL_S = 1800;
export const BUNDLE_KV_UNCHANGED_TTL_WITH_DO_S = 21600;
export const SHARED_HIST_KV_INTRADAY_INTERVAL_WITH_DO_S = 900;
export const SHARED_HIST_KV_MULTIDAY_INTERVAL_WITH_DO_S = 3600;
export const SHARED_HIST_KV_EXPIRATION_TTL_S = 86400;
export const SHARED_HIST_KV_UNCHANGED_TTL_S = 3600;
export const SHARED_HIST_KV_UNCHANGED_TTL_WITH_DO_S = 21600;

function isDomesticAssetId(id, liveItem = null) {
  return (
    id !== 'usdt' &&
    (Boolean(NERKH[id]) ||
      Boolean(DOMESTIC_EXTRA[id]) ||
      Boolean(IRAN_MARKET_MAP[id]) ||
      Boolean(DOMESTIC_META[id]) ||
      liveItem?.kind === 'domestic')
  );
}

export function buildHistoryPayloadFromSparkEntry({ id, range = '1D', sparkEntry, liveItem = null, nowSec = nowS() }) {
  if (!sparkEntry || !Array.isArray(sparkEntry.p) || sparkEntry.p.length < 2) return null;
  const entryRange = sparkEntry.r === '1W' ? '1W' : '1D';
  if (entryRange !== range) return null;
  const isDomestic = id === 'usdt' || isDomesticAssetId(id, liveItem);
  const currency = isDomestic ? (liveItem?.unit || 'IRT') : 'USDT';
  const source = sparkEntry.s || 'server-sparks-snapshot';
  const chartSource = sparkEntry.u || sparkEntry.s || null;
  const points = sparkEntry.p;
  const meta = buildHistoryMetadata({
    id,
    range,
    source,
    chartSource,
    points,
    liveItem,
    nowSec,
    isDomestic
  });
  return {
    id,
    range,
    currency,
    ...meta,
    points
  };
}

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

export function getEdgeHistoryCacheUrl(id, range, cacheVersion = 0) {
  const ver = Math.max(0, Math.floor(Number(cacheVersion) || 0));
  return `https://edge.darayi.local/api/history?id=${encodeURIComponent(id)}&range=${encodeURIComponent(range)}&v=${ver}`;
}

export async function readHistoryBundleKv(env, minCacheVersion = getIsolateCacheVersion()) {
  const minVer = Math.max(0, Math.floor(Number(minCacheVersion) || 0));
  if (hasPricesKv(env)) {
    try {
      const saved = await env.PRICES_KV.get(HISTORY_BUNDLE_KEY, { type: 'json', cacheTtl: 60 });
      if (saved && typeof saved === 'object' && saved.assets && Object.keys(saved.assets).length > 0) {
        const savedVer = Math.floor(Number(saved.cacheVersion || 0));
        if (minVer > 0 && savedVer < minVer) return null;
        const normalized = normalizeHistoryBundleMeta(saved);
        if (normalized.bundleId) {
          const persistedAt = Math.floor(Number(saved.kvWrittenAt || normalized.checkedAt || normalized.updatedAt || 0));
          if (persistedAt > lastBundleKvWriteTime) {
            lastBundleKvWriteTime = persistedAt;
            if (normalized.sig) lastBundleKvSig = normalized.sig;
          } else if (!lastBundleKvSig && normalized.sig) {
            lastBundleKvSig = normalized.sig;
          }
          return normalized;
        }
      }
    } catch {}
  }
  if (!hasPricesKv(env) && env && env.DB) {
    try {
      const row = await kvGet(env, HISTORY_BUNDLE_KEY);
      if (row && row.v) {
        const parsed = typeof row.v === 'string' ? JSON.parse(row.v) : row.v;
        if (parsed && typeof parsed === 'object' && parsed.assets && Object.keys(parsed.assets).length > 0) {
          const savedVer = Math.floor(Number(parsed.cacheVersion || 0));
          if (minVer > 0 && savedVer < minVer) return null;
          const normalized = normalizeHistoryBundleMeta(parsed);
          if (normalized.bundleId) return normalized;
        }
      }
    } catch {}
  }
  return null;
}

export async function writeHistoryBundleKv(env, bundle, forceWrite = false, allowDbFallback = false) {
  const normalized = normalizeHistoryBundleMeta(bundle);
  if (!normalized.bundleId) return { ok: false, written: false, reason: 'invalid_bundle' };
  const now = Math.max(nowS(), Math.floor(Number(normalized.checkedAt || normalized.updatedAt || 0)));
  if (hasPricesKv(env) && lastBundleKvWriteTime === 0) {
    await readHistoryBundleKv(env);
  }
  const useCoordinator = hasPriceCoordinator(env);
  const unchangedTtl = useCoordinator ? BUNDLE_KV_UNCHANGED_TTL_WITH_DO_S : BUNDLE_KV_UNCHANGED_TTL_S;
  if (
    lastBundleKvWriteTime > 0 &&
    normalized.sig &&
    normalized.sig === lastBundleKvSig &&
    now - lastBundleKvWriteTime < unchangedTtl
  ) {
    recordKvSkip('historyBundle', 'unchanged');
    return { ok: true, written: false, skipped: 'unchanged' };
  }
  const minInterval = useCoordinator ? BUNDLE_KV_MIN_INTERVAL_WITH_DO_S : BUNDLE_KV_MIN_INTERVAL_NO_DO_S;
  if (!forceWrite && lastBundleKvWriteTime > 0 && now - lastBundleKvWriteTime < minInterval) {
    recordKvSkip('historyBundle', 'throttled');
    return { ok: true, written: false, skipped: 'throttled' };
  }
  const cacheVersion = getIsolateCacheVersion();
  const payloadToStore = { ...normalized, cacheVersion, kvWrittenAt: now };
  if (hasPricesKv(env)) {
    try {
      await env.PRICES_KV.put(HISTORY_BUNDLE_KEY, JSON.stringify(payloadToStore), {
        expirationTtl: BUNDLE_KV_EXPIRATION_TTL_S
      });
      recordKvPut('historyBundle');
      lastBundleKvWriteTime = now;
      lastBundleKvSig = normalized.sig;
      return { ok: true, written: true };
    } catch (e) {
      return { ok: false, written: false, error: e?.message || 'kv_put_failed' };
    }
  }
  if (allowDbFallback && env && env.DB) {
    try {
      await kvPut(env, HISTORY_BUNDLE_KEY, payloadToStore, now);
      lastBundleKvWriteTime = now;
      lastBundleKvSig = normalized.sig;
      return { ok: true, written: true };
    } catch (e) {
      return { ok: false, written: false, error: e?.message || 'db_kv_put_failed' };
    }
  }
  return { ok: true, written: false, skipped: 'no_store' };
}

export async function getSharedHistoryCacheKv(env, id, range, expectedCacheVersion = getIsolateCacheVersion()) {
  const key = getSharedHistoryCacheKey(id, range);
  const expectedVer = Math.max(0, Math.floor(Number(expectedCacheVersion) || 0));
  if (hasPricesKv(env)) {
    try {
      const saved = await env.PRICES_KV.get(key, { type: 'json', cacheTtl: 60 });
      if (saved && saved.payload && Array.isArray(saved.payload.points) && saved.payload.points.length >= 2) {
        const savedVer = Math.floor(Number(saved.cacheVersion || 0));
        if (expectedVer > 0 && savedVer < expectedVer) return null;
        const savedAt = Number(saved.at) || 0;
        const savedSig = typeof saved.sig === 'string' ? saved.sig : '';
        if (savedAt > 0) {
          const prevLocal = sharedKvWriteMeta.get(key);
          if (!prevLocal || savedAt > Number(prevLocal.at || 0)) {
            setBoundedMapEntry(sharedKvWriteMeta, key, { at: savedAt, sig: savedSig }, 400);
          }
        }
        return {
          at: savedAt,
          sig: savedSig,
          cacheVersion: savedVer,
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
          const savedVer = Math.floor(Number(parsed.cacheVersion || 0));
          if (expectedVer > 0 && savedVer < expectedVer) return null;
          return {
            at: Number(parsed.at) || 0,
            sig: typeof parsed.sig === 'string' ? parsed.sig : '',
            cacheVersion: savedVer,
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
  let prevAt = Math.max(Number(opts.prevKvWrittenAt || 0), Number(localMeta?.at || 0));
  let prevSig = String(opts.prevKvSig || localMeta?.sig || '');

  // بازیابی متادیتای آخرین نوشتن KV پس از Cold Start برای جلوگیری از نوشتن تکراری
  if (prevAt === 0 && hasPricesKv(env)) {
    const existing = await getSharedHistoryCacheKv(env, id, range);
    if (existing && existing.at > 0) {
      prevAt = existing.at;
      prevSig = existing.sig || prevSig;
    }
  }

  const withDo = hasPriceCoordinator(env);
  const minInterval =
    range === '1H' || range === '1D'
      ? (withDo ? SHARED_HIST_KV_INTRADAY_INTERVAL_WITH_DO_S : 600)
      : (withDo ? SHARED_HIST_KV_MULTIDAY_INTERVAL_WITH_DO_S : 1800);

  const unchangedTtl = withDo ? SHARED_HIST_KV_UNCHANGED_TTL_WITH_DO_S : SHARED_HIST_KV_UNCHANGED_TTL_S;
  if (prevAt > 0) {
    if (prevSig && prevSig === sig && nowSec - prevAt < unchangedTtl) {
      recordKvSkip('historyItem', 'unchanged');
      return false;
    }
    if (nowSec - prevAt < minInterval) {
      recordKvSkip('historyItem', 'throttled');
      return false;
    }
  }

  const cacheVersion = Number.isFinite(Number(opts.cacheVersion))
    ? Math.max(0, Math.floor(Number(opts.cacheVersion)))
    : getIsolateCacheVersion();
  const record = { at: nowSec, sig, cacheVersion, payload };
  if (hasPricesKv(env)) {
    try {
      await env.PRICES_KV.put(key, JSON.stringify(record), { expirationTtl: SHARED_HIST_KV_EXPIRATION_TTL_S });
      recordKvPut('historyItem');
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

function mergeBucketsWithRawAuthority(bucketPts = [], rawPts = [], stepSec = 3600) {
  if (!Array.isArray(rawPts) || !rawPts.length) return Array.isArray(bucketPts) ? bucketPts : [];
  if (!Array.isArray(bucketPts) || !bucketPts.length) return rawPts;
  if (!(stepSec > 0)) return [...bucketPts, ...rawPts];

  const rawByBucketAndSrc = new Map();
  const rawBucketSet = new Set();
  for (const pt of rawPts) {
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const ts = Math.floor(Number(pt[0]));
    const price = Number(pt[1]);
    if (!Number.isFinite(ts) || ts <= 1500000000 || !(price > 0)) continue;
    const src = normalizeHistorySourceTag(pt[2]);
    const bTs = Math.floor(ts / stepSec) * stepSec;
    rawBucketSet.add(bTs);
    const k = `${bTs}\u0000${src}`;
    const prev = rawByBucketAndSrc.get(k);
    if (!prev || ts >= Number(prev[0])) {
      rawByBucketAndSrc.set(k, src ? [ts, price, src] : [ts, price]);
    }
  }

  const out = [];
  for (const pt of bucketPts) {
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const ts = Math.floor(Number(pt[0]));
    const price = Number(pt[1]);
    if (!Number.isFinite(ts) || ts <= 1500000000 || !(price > 0)) continue;
    const src = normalizeHistorySourceTag(pt[2]);
    const bTs = Math.floor(ts / stepSec) * stepSec;
    if (rawByBucketAndSrc.has(`${bTs}\u0000${src}`)) continue;
    if (!src && rawBucketSet.has(bTs)) continue;
    out.push(pt);
  }
  for (const rPt of rawByBucketAndSrc.values()) {
    out.push(rPt);
  }
  out.sort((a, b) => Number(a[0]) - Number(b[0]));
  return out;
}

function buildMultiTierD1ResultFromArrays({
  b4h = [],
  b8h = [],
  b3d = [],
  daily = [],
  hourly = [],
  raw = [],
  minTs,
  nowSec,
  range
}) {
  if (range === '3Y' || range === 'ALL') {
    const min3d = Math.floor(minTs / 259200) * 259200;
    const minD = Math.floor(minTs / 86400) * 86400;
    const filtered3d = b3d.filter((p) => p[0] >= min3d && p[0] <= nowSec + 3600);
    const filteredDaily = daily.filter((p) => p[0] >= minD && p[0] <= nowSec + 3600);
    if (filtered3d.length >= 2) {
      const earlierDaily = filteredDaily.filter((p) => Math.floor(p[0] / 259200) * 259200 < filtered3d[0][0]);
      const last3dEnd = filtered3d[filtered3d.length - 1][0] + 259200;
      const tailDaily = filteredDaily.filter((p) => p[0] >= Math.max(minTs, last3dEnd));
      const lastDailyOr3dEnd = tailDaily.length ? tailDaily[tailDaily.length - 1][0] + 86400 : last3dEnd;
      const tailHourly = lastDailyOr3dEnd <= nowSec
        ? hourly.filter((p) => p[0] >= Math.max(minTs, lastDailyOr3dEnd) && p[0] <= nowSec + 3600)
        : [];
      const lastCoveredEnd = tailHourly.length
        ? tailHourly[tailHourly.length - 1][0] + 3600
        : lastDailyOr3dEnd;
      const rawTail = lastCoveredEnd <= nowSec + 60
        ? raw.filter((p) => p[0] >= Math.max(minTs, lastCoveredEnd) && p[0] <= nowSec + 60)
        : [];
      return { points: [...earlierDaily, ...filtered3d, ...tailDaily, ...tailHourly, ...rawTail], source: 'd1_daily' };
    }
  }

  if (range === '1Y' || range === '3Y' || range === 'ALL') {
    const filteredDaily = daily.filter((p) => p[0] >= Math.floor(minTs / 86400) * 86400 && p[0] <= nowSec + 3600);
    const lastDailyEnd = filteredDaily.length ? filteredDaily[filteredDaily.length - 1][0] + 86400 : minTs;
    const tailHourly = lastDailyEnd <= nowSec
      ? hourly.filter((p) => p[0] >= Math.max(minTs, lastDailyEnd) && p[0] <= nowSec + 3600)
      : [];
    const lastCoveredEnd = tailHourly.length
      ? tailHourly[tailHourly.length - 1][0] + 3600
      : lastDailyEnd;
    const rawTail = lastCoveredEnd <= nowSec + 60
      ? raw.filter((p) => p[0] >= Math.max(minTs, lastCoveredEnd) && p[0] <= nowSec + 60)
      : [];
    if (filteredDaily.length >= 2) {
      return { points: [...filteredDaily, ...tailHourly, ...rawTail], source: 'd1_daily' };
    }
    if (filteredDaily.length + tailHourly.length + rawTail.length >= 2) {
      return {
        points: [...filteredDaily, ...tailHourly, ...rawTail],
        source: filteredDaily.length ? 'd1_daily' : (tailHourly.length ? 'd1_hourly' : 'd1_intraday')
      };
    }
    const allHourly = hourly.filter((p) => p[0] >= minTs && p[0] <= nowSec + 3600);
    if (allHourly.length >= 2) {
      return { points: allHourly, source: 'd1_hourly' };
    }
    return { points: filteredDaily, source: 'd1_daily' };
  }

  if (range === '1M') {
    const min8h = Math.floor(minTs / 28800) * 28800;
    const minH = Math.floor(minTs / 3600) * 3600;
    const minD = Math.floor(minTs / 86400) * 86400;
    const filtered8h = b8h.filter((p) => p[0] >= min8h && p[0] <= nowSec + 3600);
    const filteredHourly = hourly.filter((p) => p[0] >= minH && p[0] <= nowSec + 3600);
    const filteredDaily = daily.filter((p) => p[0] >= minD && p[0] <= nowSec + 3600);
    const filteredRaw = raw.filter((p) => p[0] >= minTs && p[0] <= nowSec + 60);

    let subdailyPts = [];
    if (filtered8h.length >= 2) {
      const first8hTs = filtered8h[0][0];
      const last8hEnd = filtered8h[filtered8h.length - 1][0] + 28800;
      const hourlyHead = filteredHourly.filter((p) => p[0] < first8hTs);
      const hourlyTail = filteredHourly.filter((p) => p[0] >= last8hEnd);
      subdailyPts = mergeBucketsWithRawAuthority([...hourlyHead, ...filtered8h, ...hourlyTail], filteredRaw, 28800);
    } else if (filteredHourly.length >= 2) {
      subdailyPts = mergeBucketsWithRawAuthority(filteredHourly, filteredRaw, 3600);
    } else if (filteredRaw.length >= 2) {
      subdailyPts = filteredRaw;
    }

    if (subdailyPts.length >= 2) {
      const coveredDays = new Set(subdailyPts.map((p) => Math.floor(Number(p[0]) / 86400) * 86400));
      const expandedEarlier = filteredDaily.length
        ? expandDailyArchiveToSubdailySlots(filteredDaily, subdailyPts[0][0], '1M', { minTs, nowSec, coveredDays })
        : [];
      const bridgeSlots = (filteredDaily.length && !expandedEarlier.length)
        ? buildLeftBoundaryBridge(filteredDaily, subdailyPts[0][0], '1M', { minTs })
        : (filteredDaily.length && subdailyPts[0][0] - expandedEarlier[expandedEarlier.length - 1][0] > 28800
          ? buildLeftBoundaryBridge(filteredDaily, subdailyPts[0][0], '1M', { minTs })
          : []);
      const merged = [...expandedEarlier, ...bridgeSlots, ...subdailyPts].sort((a, b) => Number(a[0]) - Number(b[0]));
      return { points: merged, source: 'd1_hourly' };
    }
    if (filteredDaily.length >= 2) {
      const expandedDaily = expandDailyArchiveToSubdailySlots(filteredDaily, 0, '1M', { minTs, nowSec });
      const lastDailyEnd = filteredDaily[filteredDaily.length - 1][0] + 86400;
      const rawTail = lastDailyEnd <= nowSec + 60
        ? filteredRaw.filter((p) => p[0] >= Math.max(minTs, lastDailyEnd))
        : [];
      return { points: [...expandedDaily, ...rawTail], source: 'd1_daily' };
    }
    return {
      points: [...filteredDaily, ...filtered8h, ...filteredHourly, ...filteredRaw],
      source: (filtered8h.length || filteredHourly.length) ? 'd1_hourly' : (filteredDaily.length ? 'd1_daily' : 'd1_intraday')
    };
  }

  if (range === '1W') {
    const min4h = Math.floor(minTs / 14400) * 14400;
    const minH = Math.floor(minTs / 3600) * 3600;
    const minD = Math.floor(minTs / 86400) * 86400 - 86400;
    const filtered4h = b4h.filter((p) => p[0] >= min4h && p[0] <= nowSec + 3600);
    const filteredHourly = hourly.filter((p) => p[0] >= minH && p[0] <= nowSec + 3600);
    const filteredDaily = daily.filter((p) => p[0] >= minD && p[0] <= nowSec + 3600);
    const filteredRaw = raw.filter((p) => p[0] >= minTs && p[0] <= nowSec + 60);

    let subdailyPts = [];
    if (filtered4h.length >= 2) {
      const first4hTs = filtered4h[0][0];
      const last4hEnd = filtered4h[filtered4h.length - 1][0] + 14400;
      const hourlyHead = filteredHourly.filter((p) => p[0] < first4hTs);
      const hourlyTail = filteredHourly.filter((p) => p[0] >= last4hEnd);
      subdailyPts = mergeBucketsWithRawAuthority([...hourlyHead, ...filtered4h, ...hourlyTail], filteredRaw, 14400);
    } else if (filteredHourly.length >= 2) {
      subdailyPts = mergeBucketsWithRawAuthority(filteredHourly, filteredRaw, 3600);
    } else if (filteredRaw.length >= 2) {
      subdailyPts = filteredRaw;
    }

    if (subdailyPts.length >= 2) {
      const coveredDays = new Set(subdailyPts.map((p) => Math.floor(Number(p[0]) / 86400) * 86400));
      const expandedEarlier = filteredDaily.length
        ? expandDailyArchiveToSubdailySlots(filteredDaily, subdailyPts[0][0], '1W', { minTs, nowSec, coveredDays })
        : [];
      const bridgeSlots = filteredDaily.length
        ? buildLeftBoundaryBridge(filteredDaily, subdailyPts[0][0], '1W', { minTs })
        : [];
      const src = filtered4h.length >= 2 || filteredHourly.length >= 2 ? 'd1_hourly' : 'd1_intraday';
      const merged = [...expandedEarlier, ...bridgeSlots, ...subdailyPts].sort((a, b) => Number(a[0]) - Number(b[0]));
      return { points: merged, source: src };
    }
    if (filteredDaily.length >= 2) {
      const expandedDaily = expandDailyArchiveToSubdailySlots(filteredDaily, 0, '1W', { minTs, nowSec });
      const lastDailyEnd = filteredDaily[filteredDaily.length - 1][0] + 86400;
      const rawTail = lastDailyEnd <= nowSec + 60
        ? filteredRaw.filter((p) => p[0] >= Math.max(minTs, lastDailyEnd))
        : [];
      return { points: [...expandedDaily, ...rawTail], source: 'd1_daily' };
    }
    return {
      points: [...filtered4h, ...filteredHourly, ...filteredRaw],
      source: (filtered4h.length || filteredHourly.length) ? 'd1_hourly' : 'd1_intraday'
    };
  }

  // 3D: ۱ ساعته
  const minH = Math.floor(minTs / 3600) * 3600;
  const minD = Math.floor(minTs / 86400) * 86400 - 86400;
  const filteredHourly = hourly.filter((p) => p[0] >= minH && p[0] <= nowSec + 3600);
  const filteredDaily = daily.filter((p) => p[0] >= minD && p[0] <= nowSec + 3600);
  const filteredRaw = raw.filter((p) => p[0] >= minTs && p[0] <= nowSec + 60);
  if (filteredHourly.length >= 2) {
    const subdailyPts = mergeBucketsWithRawAuthority(filteredHourly, filteredRaw, 3600);
    const coveredDays = new Set(subdailyPts.map((p) => Math.floor(Number(p[0]) / 86400) * 86400));
    const expandedEarlier = filteredDaily.length
      ? expandDailyArchiveToSubdailySlots(filteredDaily, subdailyPts[0][0], '3D', { minTs, nowSec, coveredDays })
      : [];
    const bridgeSlots = filteredDaily.length
      ? buildLeftBoundaryBridge(filteredDaily, subdailyPts[0][0], '3D', { minTs })
      : [];
    const merged = [...expandedEarlier, ...bridgeSlots, ...subdailyPts].sort((a, b) => Number(a[0]) - Number(b[0]));
    return { points: merged, source: 'd1_hourly' };
  }
  if (filteredDaily.length >= 2) {
    const expandedDaily = expandDailyArchiveToSubdailySlots(filteredDaily, 0, '3D', { minTs, nowSec });
    const lastDailyEnd = filteredDaily[filteredDaily.length - 1][0] + 86400;
    const rawTail = lastDailyEnd <= nowSec + 60
      ? filteredRaw.filter((p) => p[0] >= Math.max(minTs, lastDailyEnd))
      : [];
    return { points: [...expandedDaily, ...rawTail], source: 'd1_daily' };
  }
  return { points: filteredRaw.length >= 2 ? filteredRaw : [...filteredHourly, ...filteredRaw], source: 'd1_intraday' };
}

async function resolveMultiTierD1Fallback(env, assetId, minTs, nowSec, range) {
  if (!resolveHistoryAndOpsDbs(env).historyDb || !assetId) return { points: [], source: 'd1_intraday' };

  if (range === '3Y' || range === 'ALL') {
    const effectiveMinTs = range === 'ALL' ? 1262304000 : minTs;
    const min3d = Math.floor(effectiveMinTs / 259200) * 259200;
    const minD = Math.floor(effectiveMinTs / 86400) * 86400;
    const [b3d, daily] = await Promise.all([
      queryD1_3dHistoryRaw(env, assetId, min3d, range === 'ALL' ? 1500 : 450),
      queryD1DailyHistoryRaw(env, assetId, minD, range === 'ALL' ? 3650 : 1200)
    ]);
    const lastBucketEnd = b3d.length
      ? b3d[b3d.length - 1][0] + 259200
      : (daily.length ? daily[daily.length - 1][0] + 86400 : minTs);
    const tailHourly = lastBucketEnd <= nowSec
      ? await queryD1HourlyHistoryRaw(env, assetId, Math.max(minTs, lastBucketEnd), 1200)
      : [];
    const lastCoveredEnd = tailHourly.length ? tailHourly[tailHourly.length - 1][0] + 3600 : lastBucketEnd;
    const rawTail = lastCoveredEnd <= nowSec - 300
      ? await queryD1DomesticHistoryRaw(env, assetId, Math.max(minTs, lastCoveredEnd), 1200)
      : [];
    return buildMultiTierD1ResultFromArrays({ b3d, daily, hourly: tailHourly, raw: rawTail, minTs, nowSec, range });
  }

  if (range === '1Y') {
    const daily = await queryD1DailyHistoryRaw(env, assetId, Math.floor(minTs / 86400) * 86400, 600);
    const lastDailyEnd = daily.length ? daily[daily.length - 1][0] + 86400 : minTs;
    const tailHourly = lastDailyEnd <= nowSec
      ? await queryD1HourlyHistoryRaw(env, assetId, Math.max(minTs, lastDailyEnd), 1200)
      : [];
    const lastCoveredEnd = tailHourly.length ? tailHourly[tailHourly.length - 1][0] + 3600 : lastDailyEnd;
    const rawTail = lastCoveredEnd <= nowSec - 300
      ? await queryD1DomesticHistoryRaw(env, assetId, Math.max(minTs, lastCoveredEnd), 1200)
      : [];
    if (daily.length >= 2) {
      return { points: [...daily, ...tailHourly, ...rawTail], source: 'd1_daily' };
    }
    if (daily.length + tailHourly.length + rawTail.length >= 2) {
      return {
        points: [...daily, ...tailHourly, ...rawTail],
        source: daily.length ? 'd1_daily' : (tailHourly.length ? 'd1_hourly' : 'd1_intraday')
      };
    }
    const hourly = await queryD1HourlyHistoryRaw(env, assetId, minTs, 1500);
    if (hourly.length >= 2) return { points: hourly, source: 'd1_hourly' };
    return { points: daily, source: 'd1_daily' };
  }

  if (range === '1M') {
    const [b8h, hourly, daily, raw] = await Promise.all([
      queryD1_8hHistoryRaw(env, assetId, Math.floor(minTs / 28800) * 28800, 300),
      queryD1HourlyHistoryRaw(env, assetId, Math.floor(minTs / 3600) * 3600, 1500),
      queryD1DailyHistoryRaw(env, assetId, Math.floor(minTs / 86400) * 86400 - 86400, 120),
      queryD1DomesticHistoryRaw(env, assetId, Math.max(minTs, nowSec - RANGES['1W']), 2500)
    ]);
    return buildMultiTierD1ResultFromArrays({ b8h, daily, hourly, raw, minTs, nowSec, range });
  }

  if (range === '1W') {
    const [b4h, hourly, daily, raw] = await Promise.all([
      queryD1_4hHistoryRaw(env, assetId, Math.floor(minTs / 14400) * 14400, 180),
      queryD1HourlyHistoryRaw(env, assetId, Math.floor(minTs / 3600) * 3600, 500),
      queryD1DailyHistoryRaw(env, assetId, Math.floor(minTs / 86400) * 86400 - 86400, 30),
      queryD1DomesticHistoryRaw(env, assetId, minTs, 2500)
    ]);
    return buildMultiTierD1ResultFromArrays({ b4h, daily, hourly, raw, minTs, nowSec, range });
  }

  // 3D: ۱ ساعته
  const [hourly, daily, raw] = await Promise.all([
    queryD1HourlyHistoryRaw(env, assetId, Math.floor(minTs / 3600) * 3600, 500),
    queryD1DailyHistoryRaw(env, assetId, Math.floor(minTs / 86400) * 86400 - 86400, 20),
    queryD1DomesticHistoryRaw(env, assetId, minTs, 2500)
  ]);
  return buildMultiTierD1ResultFromArrays({ daily, hourly, raw, minTs, nowSec, range });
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
      getRecentIntradayForMultiTail: async (assetId, minTs, nowSec, r) => {
        const [stepPts, hourlyPts, rawPts] = await Promise.all([
          r === '1W'
            ? queryD1_4hHistoryRaw(env, assetId, Math.floor(minTs / 14400) * 14400, 180)
            : (r === '1M' ? queryD1_8hHistoryRaw(env, assetId, Math.floor(minTs / 28800) * 28800, 300) : Promise.resolve([])),
          queryD1HourlyHistoryRaw(env, assetId, Math.floor(minTs / 3600) * 3600, 2000),
          queryD1DomesticHistoryRaw(env, assetId, Math.max(minTs, nowSec - RANGES['1W']), 2500)
        ]);
        const memPts =
          assetId === 'usdt' && rawPts.length >= 4
            ? []
            : getDomesticIntradayTicks(assetId).filter((p) => p[0] >= minTs && p[0] <= nowSec + 60);
        const stepSec = r === '1W' ? 14400 : (r === '1M' ? 28800 : 3600);
        const combinedBuckets = stepPts.length
          ? [...hourlyPts.filter((p) => p[0] < stepPts[0][0]), ...stepPts, ...hourlyPts.filter((p) => p[0] >= stepPts[stepPts.length - 1][0] + stepSec)]
          : hourlyPts;
        return [...mergeBucketsWithRawAuthority(combinedBuckets, rawPts, stepSec), ...memPts];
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
      recordKvPut('legacyUsdtHistory');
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
  if (!hasPricesKv(env) && env && env.DB) {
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
  const skipResample = Boolean(opts?.skipResample);
  const memoKey = `${symbol}:${range}:${skipResample ? 'raw' : 'rs'}`;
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
    timeoutSec: 5,
    skipResample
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

  const isGlobalGoldFallbackId = id === 'paxg' || id === 'xaut';
  if (pricesItems && Object.keys(pricesItems).length > 0 && !it && id !== 'usdt' && !isDomesticAsset && !ASSETS[id] && !isGlobalGoldFallbackId) {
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
            pts = resampleHistoryPointsForRange(
              validateHistoryPoints(saved.points, range, t, true, refP, false, liveRefTs),
              range,
              { include1D: true }
            );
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
        if (!hasSufficientRangeCoverage(pts, range)) {
          return {
            ok: false,
            reason: 'insufficient_range_history',
            payload: { id, range, currency: 'IRT', points: [], unavailable: true, reason: 'insufficient_range_history' }
          };
        }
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

    let exchangeHit = await resolveExchangeCryptoHistory({
      id,
      range,
      liveItem: it,
      nowSec: t,
      sources: SOURCES,
      liveRefTs
    });
    if (!exchangeHit && (id === 'xau' || id === 'tb_xau_usd')) {
      for (const goldProxySym of ['PAXG', 'XAUT']) {
        exchangeHit = await resolveExchangeCryptoHistory({
          id: goldProxySym.toLowerCase(),
          range,
          liveItem: { sym: goldProxySym, src: 'binance', pair: `${goldProxySym}USDT` },
          nowSec: t,
          sources: SOURCES,
          liveRefTs: 0
        });
        if (exchangeHit) break;
      }
    }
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
  if (!hasSufficientRangeCoverage(points, range)) {
    return {
      ok: false,
      reason: 'insufficient_range_history',
      payload: {
        id,
        range,
        currency: it?.unit || 'IRT',
        points: [],
        unavailable: true,
        reason: 'insufficient_range_history'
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

  const reportPersistResult = (result) => {
    if (typeof opts.onPersistResult === 'function') {
      try {
        opts.onPersistResult(result);
      } catch {}
    }
  };

  if (!Object.keys(items).length && !Object.keys(prevAssets).length) {
    reportPersistResult({ ok: false, reason: 'empty_inputs' });
    return prevBundle;
  }

  const dirtyAssetSet = new Set();
  const dirtyMap = getDirtySparksSinceMap();
  if (dirtyMap instanceof Map) {
    for (const [id, ts] of dirtyMap.entries()) {
      if (id && Number(ts) > 1500000000) dirtyAssetSet.add(id);
    }
  }
  const doDirtyObj = getIsolateSparksDirtySince();
  if (doDirtyObj && typeof doDirtyObj === 'object') {
    for (const [id, ts] of Object.entries(doDirtyObj)) {
      if (id && Number(ts) > 1500000000) dirtyAssetSet.add(id);
    }
  }
  if (Array.isArray(opts.dirtyAssetIds)) {
    for (const id of opts.dirtyAssetIds) {
      if (id) dirtyAssetSet.add(id);
    }
  }
  const forceAll = Boolean(opts.force || opts.source === 'admin');
  const updatedSet = new Set(Array.isArray(opts.updatedIds) ? opts.updatedIds : []);

  const getExtraRebuildIntervalSec = (range) => {
    if (range === '1D') return 300;
    if (range === '1H') return 600;
    return getStorefrontHistoryTtlSec(range);
  };

  const shouldRebuildRange = (assetId, range) => {
    const prevEntry = prevAssets[assetId]?.[range];
    if (!prevEntry?.data?.points || prevEntry.data.points.length < 2) return true;
    if (!isPayloadResolutionCurrent(assetId, range, prevEntry.data)) return true;
    if (prevEntry.data.stale) return true;
    if (forceAll) return true;
    const isCore = CORE_PRECOMPUTED_IDS.has(assetId);
    const isIntraday = range === '1H' || range === '1D';
    const age = Math.max(0, t - Number(prevEntry.cachedAt || prevBundle.checkedAt || 0));
    if (isCore) {
      if (isIntraday) {
        if (updatedSet.has(assetId)) return true;
        if (dirtyAssetSet.has(assetId)) return true;
        return age >= 240;
      }
      if (dirtyAssetSet.has(assetId)) return true;
      return age >= BUNDLE_MULTIDAY_BUILD_INTERVAL_S;
    }
    if (dirtyAssetSet.has(assetId)) return true;
    if (range === '1D' && updatedSet.has(assetId)) return true;
    return age >= getExtraRebuildIntervalSec(range);
  };

  const sparksSnap = opts.sparksSnapshot && opts.sparksSnapshot.sparks ? opts.sparksSnapshot : null;
  const sparksCheckedAt = Number(sparksSnap?.checkedAt || sparksSnap?.updatedAt || 0);
  const canReuseSpark1D = (assetId) => {
    const entry = sparksSnap?.sparks?.[assetId];
    if (!entry || !Array.isArray(entry.p) || entry.p.length < 2) return false;
    if ((entry.r || '1D') !== '1D') return false;
    if (dirtyAssetSet.has(assetId) && sparksCheckedAt < t - 60) return false;
    return true;
  };

  const preloadDomesticD1Adapters = async (assetId, needMulti, budgetGuard = null) => {
    if (!resolveHistoryAndOpsDbs(env).historyDb) return null;
    try {
      const [rawPts, hourlyPts, b4hPts, b8hPts, dailyPts, b3dPts] = await Promise.all([
        queryD1DomesticHistoryRaw(env, assetId, t - (needMulti ? RANGES['1W'] : RANGES['1D']), needMulti ? 2500 : 1200),
        needMulti
          ? queryD1HourlyHistoryRaw(env, assetId, Math.floor((t - RANGES['1M']) / 3600) * 3600, 2000)
          : Promise.resolve([]),
        needMulti
          ? queryD1_4hHistoryRaw(env, assetId, Math.floor((t - RANGES['1W']) / 14400) * 14400, 180)
          : Promise.resolve([]),
        needMulti
          ? queryD1_8hHistoryRaw(env, assetId, Math.floor((t - RANGES['1M']) / 28800) * 28800, 300)
          : Promise.resolve([]),
        needMulti
          ? queryD1DailyHistoryRaw(env, assetId, Math.floor((t - RANGES['3Y']) / 86400) * 86400, 1500)
          : Promise.resolve([]),
        needMulti
          ? queryD1_3dHistoryRaw(env, assetId, Math.floor((t - RANGES['3Y']) / 259200) * 259200, 450)
          : Promise.resolve([])
      ]);
      const baseAdapters = {
        getIntradayPoints: async (aid, windowStart, nSec) => {
          const d1Slice = rawPts.filter((p) => p[0] >= windowStart && p[0] <= nSec + 60);
          const memSlice =
            aid === 'usdt' && d1Slice.length >= 4
              ? []
              : getDomesticIntradayTicks(aid).filter((p) => p[0] >= windowStart && p[0] <= nSec + 60);
          return [...d1Slice, ...memSlice];
        },
        getRecentIntradayForMultiTail: async (aid, minTs, nSec, r) => {
          const stepSec = r === '1W' ? 14400 : (r === '1M' ? 28800 : 3600);
          const hSlice = hourlyPts.filter((p) => p[0] >= Math.floor(minTs / 3600) * 3600 && p[0] <= nSec + 3600);
          const sSlice =
            r === '1W'
              ? b4hPts.filter((p) => p[0] >= Math.floor(minTs / 14400) * 14400 && p[0] <= nSec + 3600)
              : (r === '1M' ? b8hPts.filter((p) => p[0] >= Math.floor(minTs / 28800) * 28800 && p[0] <= nSec + 3600) : []);
          const d1Slice = rawPts.filter((p) => p[0] >= minTs && p[0] <= nSec + 60);
          const memSlice =
            aid === 'usdt' && d1Slice.length >= 4
              ? []
              : getDomesticIntradayTicks(aid).filter((p) => p[0] >= minTs && p[0] <= nSec + 60);
          const combinedBuckets = sSlice.length
            ? [...hSlice.filter((p) => p[0] < sSlice[0][0]), ...sSlice, ...hSlice.filter((p) => p[0] >= sSlice[sSlice.length - 1][0] + stepSec)]
            : hSlice;
          return [...mergeBucketsWithRawAuthority(combinedBuckets, d1Slice, stepSec), ...memSlice];
        },
        getMultiDayFallbackPoints: async (_aid, minTs, nSec, r) =>
          buildMultiTierD1ResultFromArrays({
            b4h: b4hPts,
            b8h: b8hPts,
            b3d: b3dPts,
            daily: dailyPts,
            hourly: hourlyPts,
            raw: rawPts,
            minTs,
            nowSec: nSec,
            range: r
          })
      };
      if (typeof budgetGuard === 'function') {
        baseAdapters.fetchIranMarketDaily = async (sym) => {
          if (!budgetGuard()) return null;
          return fetchIranMarketDailyRaw(sym);
        };
        baseAdapters.fetchNerkharaDaily = async (naId) => {
          if (!budgetGuard()) return null;
          return fetchNerkharaDailyRaw(naId);
        };
        baseAdapters.fetchNerkhsanjRatesText = async () => {
          if (!budgetGuard()) return null;
          return fetchNerkhsanjRatesTextWorker();
        };
      }
      return baseAdapters;
    } catch {
      return null;
    }
  };

  // ۱. پیش‌بارگذاری یک‌باره تاریخچه سه‌لایه D1 برای usd (جلوگیری از کوئری‌های تکراری در تمام بازه‌ها)
  const usdNeedIntraday = ['1H', '1D'].some((r) => shouldRebuildRange('usd', r));
  const usdNeedMulti = ['3D', '1W', '1M', '1Y', '3Y'].some((r) => shouldRebuildRange('usd', r));
  const usdPreloadedAdapters = usdNeedIntraday || usdNeedMulti
    ? await preloadDomesticD1Adapters('usd', usdNeedMulti, null)
    : null;

  // ۲. پیش‌بارگذاری اشتراکی کندل‌های Wallex برای تتر (اشتراک 1M[60]->3D/1W/1M در صورت پوشش ساعتی، یا 1W->3D/1W، و 3Y->1Y/3Y)
  const usdtRefPrice = items.usdt && !isPriceItemStale(items.usdt, 'usdt', t) ? items.usdt.price || 0 : 0;
  let wallex1WCandles = null;
  let wallex1MCandles = null;
  let wallex3YCandles = null;
  let triedUsdt1W = false;
  let triedUsdt1M = false;
  let triedUsdt3Y = false;
  const needUsdt3D = shouldRebuildRange('usdt', '3D');
  const needUsdt1W = shouldRebuildRange('usdt', '1W');
  const needUsdt1M = shouldRebuildRange('usdt', '1M');
  const needUsdt1Y = shouldRebuildRange('usdt', '1Y');
  const needUsdt3Y = shouldRebuildRange('usdt', '3Y');
  const hasSubdailyWallexCoverage = (pts) => {
    if (!Array.isArray(pts) || pts.length < 3) return false;
    const span = Number(pts[pts.length - 1][0]) - Number(pts[0][0]);
    if (span < 172800) return false;
    const diffs = [];
    for (let i = 1; i < pts.length; i++) {
      const d = Number(pts[i][0]) - Number(pts[i - 1][0]);
      if (d > 0) diffs.push(d);
    }
    if (!diffs.length) return false;
    diffs.sort((a, b) => a - b);
    return diffs[Math.floor(diffs.length / 2)] < 43200;
  };

  if (needUsdt3D || needUsdt1W || needUsdt1M || needUsdt1Y || needUsdt3Y) {
    triedUsdt1M = Boolean(needUsdt1M);
    triedUsdt3Y = Boolean(needUsdt1Y || needUsdt3Y);
    const need1WSeparateInitial = Boolean(!needUsdt1M && (needUsdt3D || needUsdt1W));
    if (need1WSeparateInitial) triedUsdt1W = true;
    const [w1wSettled, w1mSettled, w3ySettled] = await Promise.allSettled([
      need1WSeparateInitial
        ? wallexHistory('USDTTMN', '1W', usdtRefPrice, { nowSec: t, skipResample: true })
        : Promise.resolve(null),
      triedUsdt1M
        ? wallexHistory('USDTTMN', '1M', usdtRefPrice, { nowSec: t, skipResample: true })
        : Promise.resolve(null),
      triedUsdt3Y
        ? wallexHistory('USDTTMN', '3Y', usdtRefPrice, { nowSec: t, skipResample: true })
        : Promise.resolve(null)
    ]);
    wallex1WCandles = w1wSettled.status === 'fulfilled' ? w1wSettled.value : null;
    wallex1MCandles = w1mSettled.status === 'fulfilled' ? w1mSettled.value : null;
    wallex3YCandles = w3ySettled.status === 'fulfilled' ? w3ySettled.value : null;
    if ((needUsdt3D || needUsdt1W) && !triedUsdt1W) {
      triedUsdt1W = true;
      if (hasSubdailyWallexCoverage(wallex1MCandles)) {
        const sliced1W = validateHistoryPoints(wallex1MCandles, '1W', t, true, usdtRefPrice, false);
        wallex1WCandles = sliced1W.length >= 2 ? sliced1W : null;
      }
      if (!wallex1WCandles) {
        try {
          wallex1WCandles = await wallexHistory('USDTTMN', '1W', usdtRefPrice, { nowSec: t, skipResample: true });
        } catch {
          wallex1WCandles = null;
        }
      }
    }
  }

  // ۳. مرتب‌سازی دارایی‌های اولویت‌دار اضافه (فقط دارایی‌های فعال در اسنپ‌شات فعلی یا باندل قبلی) با اولویت کسری بازه و قدیمی‌ترین کش
  const priorityPrecomputedSet = new Set(PRECOMPUTED_HISTORY_ASSET_IDS);
  const activeCoreIds = SHOWCASE_HISTORY_ASSET_IDS.filter(
    (aid) => CORE_PRECOMPUTED_IDS.has(aid) && (Number(items[aid]?.price) > 0 || Boolean(prevAssets[aid]))
  );
  const activeExtraIds = SHOWCASE_HISTORY_ASSET_IDS.filter(
    (aid) => !CORE_PRECOMPUTED_IDS.has(aid) && (Number(items[aid]?.price) > 0 || Boolean(prevAssets[aid]))
  ).sort((a, b) => {
    const aMissing = PRECOMPUTED_HISTORY_RANGES.filter((r) => !(prevAssets[a]?.[r]?.data?.points?.length >= 2)).length;
    const bMissing = PRECOMPUTED_HISTORY_RANGES.filter((r) => !(prevAssets[b]?.[r]?.data?.points?.length >= 2)).length;
    const aPrio = priorityPrecomputedSet.has(a) ? 0 : 1;
    const bPrio = priorityPrecomputedSet.has(b) ? 0 : 1;
    if (aMissing > 0 && bMissing > 0 && aPrio !== bPrio) return aPrio - bPrio;
    if (aMissing !== bMissing) return bMissing - aMissing;
    if (aPrio !== bPrio) return aPrio - bPrio;
    const aOldest = Math.min(...PRECOMPUTED_HISTORY_RANGES.map((r) => Number(prevAssets[a]?.[r]?.cachedAt || 0)));
    const bOldest = Math.min(...PRECOMPUTED_HISTORY_RANGES.map((r) => Number(prevAssets[b]?.[r]?.cachedAt || 0)));
    return aOldest - bOldest;
  });

  const defaultExtraBudget = Math.max(
    0,
    DEFAULT_MAX_EXTRA_BUNDLE_EXTERNAL_FETCHES - Math.max(0, Number(opts.sparksBackfillAttempted || 0))
  );
  const maxExtraExternalFetches = Math.max(
    0,
    Math.min(20, Number(opts.maxExtraExternalFetches ?? defaultExtraBudget))
  );
  let extraExternalFetches = 0;
  const consumeExtraFetchBudget = () => {
    if (extraExternalFetches >= maxExtraExternalFetches) return false;
    extraExternalFetches++;
    return true;
  };

  const orderedAssetIds = [...activeCoreIds, ...activeExtraIds];
  const nextAssets = {};
  let anyUpdated = false;
  const dirtyFailedAssets = new Set();

  for (const assetId of orderedAssetIds) {
    const isCore = CORE_PRECOMPUTED_IDS.has(assetId);
    const liveItem = items[assetId] || null;
    const isDomAsset = isDomesticAssetId(assetId, liveItem);
    const isCryptoAsset = !isDomAsset && assetId !== 'usdt';
    const prevAssetRanges = prevAssets[assetId] && typeof prevAssets[assetId] === 'object' ? prevAssets[assetId] : {};
    const nextAssetRanges = {};

    let extraDomAdapters = null;
    if (!isCore && isDomAsset) {
      const needAnyDom = PRECOMPUTED_HISTORY_RANGES.some(
        (r) => !(r === '1D' && canReuseSpark1D(assetId)) && shouldRebuildRange(assetId, r)
      );
      if (needAnyDom) {
        const needMultiDom = ['3D', '1W', '1M', '1Y', '3Y'].some((r) => shouldRebuildRange(assetId, r));
        extraDomAdapters = await preloadDomesticD1Adapters(assetId, needMultiDom, consumeExtraFetchBudget);
      }
    }

    // اشتراک کندل‌های رمزارزهای اولویت‌دار (1h×168 -> 3D[1h] + 1W[4h]) با رعایت سقف بودجه ساب‌ریکوئست کلادفلر رایگان
    let crypto1WHit = null;
    let triedCrypto1W = false;
    const liveRefTs = liveItem
      ? Number(liveItem.sourceTimestamp) > 1500000000
        ? Math.floor(Number(liveItem.sourceTimestamp))
        : Number(liveItem.t) > 1500000000
          ? Math.floor(Number(liveItem.t))
          : 0
      : 0;
    const curCryptoPrice = liveItem && !isPriceItemStale(liveItem, assetId, t) ? liveItem.price || 0 : 0;

    if (!isCore && isCryptoAsset && liveItem && Number(liveItem.price) > 0) {
      const need1WOr3D = shouldRebuildRange(assetId, '1W') || shouldRebuildRange(assetId, '3D');
      if (need1WOr3D && consumeExtraFetchBudget()) {
        triedCrypto1W = true;
        try {
          crypto1WHit = await resolveExchangeCryptoHistory({
            id: assetId,
            range: '1W',
            liveItem,
            nowSec: t,
            sources: SOURCES,
            liveRefTs,
            overrideInterval: '1h',
            overrideLimit: 168,
            skipResample: true
          });
        } catch {}
      }
    }

    for (const range of PRECOMPUTED_HISTORY_RANGES) {
      const prevEntry = prevAssetRanges[range];
      if (!shouldRebuildRange(assetId, range) && prevEntry?.data?.points?.length >= 2) {
        nextAssetRanges[range] = prevEntry;
        continue;
      }

      // همگام‌سازی ۱۰۰٪ بازه 1D با اسپارک کانونیکال سرور (صفر درخواست خارجی اضافه!)
      if (range === '1D' && canReuseSpark1D(assetId)) {
        const sparkPayload = buildHistoryPayloadFromSparkEntry({
          id: assetId,
          range: '1D',
          sparkEntry: sparksSnap.sparks[assetId],
          liveItem,
          nowSec: t
        });
        if (sparkPayload && sparkPayload.points.length >= 2) {
          nextAssetRanges[range] = {
            cachedAt: t,
            data: sparkPayload
          };
          anyUpdated = true;
          continue;
        }
      }

      // اشتراک کندل‌های 1W->(3D[1h], 1W[4h]) برای رمزارزهای اولویت‌دار
      if (!isCore && isCryptoAsset) {
        if ((range === '3D' || range === '1W') && triedCrypto1W) {
          const basePts = crypto1WHit?.points
            ? (range === '3D'
              ? validateHistoryPoints(crypto1WHit.points, '3D', t, false, curCryptoPrice, false, liveRefTs)
              : crypto1WHit.points)
            : [];
          const pts = basePts.length >= 2 ? resampleHistoryPointsForRange(basePts, range) : [];
          if (pts.length >= 2 && hasSufficientRangeCoverage(pts, range)) {
            const meta = buildHistoryMetadata({
              id: assetId,
              range,
              source: crypto1WHit.name,
              chartSource: crypto1WHit.name,
              points: pts,
              liveItem,
              nowSec: t,
              isDomestic: false
            });
            nextAssetRanges[range] = {
              cachedAt: t,
              data: { id: assetId, range, currency: 'USDT', ...meta, points: pts }
            };
            anyUpdated = true;
            continue;
          }
          if (prevEntry?.data?.points?.length >= 2) {
            nextAssetRanges[range] = {
              cachedAt: Number(prevEntry.cachedAt) || Number(prevBundle.checkedAt) || t,
              data: {
                ...prevEntry.data,
                stale: true,
                cachedFallback: true,
                dataStatus: 'published',
                sourceError: 'exchange_klines_unavailable'
              }
            };
          }
          continue;
        }

        // اگر بودجه ساب‌ریکوئست این نوبت Cron پر شده، نسخه قبلی را دست‌نخورده نگه دار و نوبت بعد تازه کن
        if (!consumeExtraFetchBudget()) {
          if (prevEntry?.data?.points?.length >= 2) {
            nextAssetRanges[range] = prevEntry;
          }
          continue;
        }
      }

      const wallexFetcherForRange = assetId === 'usdt'
        ? async (symbol, r, refP) => {
            if (r === '3D' || r === '1W') {
              if (Array.isArray(wallex1WCandles) && wallex1WCandles.length >= 2) {
                const sliced = r === '3D'
                  ? validateHistoryPoints(wallex1WCandles, '3D', t, true, refP, false)
                  : wallex1WCandles;
                return resampleHistoryPointsForRange(sliced, r);
              }
              if (triedUsdt1W) return [];
            }
            if (r === '1M') {
              if (Array.isArray(wallex1MCandles) && wallex1MCandles.length >= 2) {
                return resampleHistoryPointsForRange(wallex1MCandles, '1M');
              }
              if (Array.isArray(wallex3YCandles) && wallex3YCandles.length >= 2) {
                const sliced = validateHistoryPoints(wallex3YCandles, '1M', t, true, refP, false);
                return resampleHistoryPointsForRange(sliced, '1M');
              }
              if (triedUsdt1M) return [];
            }
            if (r === '1Y' || r === '3Y') {
              if (Array.isArray(wallex3YCandles) && wallex3YCandles.length >= 2) {
                const sliced = r === '3Y'
                  ? wallex3YCandles
                  : validateHistoryPoints(wallex3YCandles, r, t, true, refP, false);
                return resampleHistoryPointsForRange(sliced, r);
              }
              if (triedUsdt3Y) return [];
            }
            return wallexHistory(symbol, r, refP, { nowSec: t });
          }
        : null;

      let resolved = { ok: false, reason: 'resolve_failed', payload: null };
      try {
        resolved = await resolveSingleChartPayload(env, {
          id: assetId,
          range,
          liveItem,
          pricesItems: items,
          nowSec: t,
          allowLegacyUsdtKvWrite: false,
          preloadedArchiveAdapters: assetId === 'usd' ? usdPreloadedAdapters : extraDomAdapters,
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
      } else {
        if (dirtyAssetSet.has(assetId) && prevEntry?.data?.points?.length >= 2) {
          dirtyFailedAssets.add(assetId);
        }
        if (prevEntry?.data?.points?.length >= 2) {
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
    }

    if (Object.keys(nextAssetRanges).length > 0) {
      nextAssets[assetId] = nextAssetRanges;
    }
  }

  if (!Object.keys(nextAssets).length) {
    reportPersistResult({ ok: false, reason: 'no_valid_assets' });
    return prevBundle;
  }

  const nextSig = computeHistoryBundleSignature(nextAssets);
  const sigChanged = !prevBundle.bundleId || nextSig !== prevBundle.sig;
  const ageSinceCheck = Math.max(0, t - Number(prevBundle.checkedAt || 0));
  const hasDirtyFailure = dirtyFailedAssets.size > 0;

  if (!sigChanged && ageSinceCheck < 300 && !forceAll) {
    reportPersistResult({
      ok: !hasDirtyFailure,
      unchanged: true,
      dirtyFailedAssets: Array.from(dirtyFailedAssets),
      reason: hasDirtyFailure ? 'dirty_resolve_failed' : 'unchanged'
    });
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
  let doSaved = false;
  let doRejected = false;
  let doError = null;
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
        if (res.status === 409 || body?.rejected) {
          doRejected = true;
          const canonical = body?.bundle?.bundleId ? normalizeHistoryBundleMeta(body.bundle) : prevBundle;
          if (canonical && canonical.bundleId) {
            inMemoryHistoryBundle = { ...canonical, cacheVersion: getIsolateCacheVersion() };
            inMemoryBundleLoadedAt = nowS();
          }
          reportPersistResult({ ok: false, persisted: false, rejected: true, reason: 'stale_history_bundle' });
          return canonical;
        }
        if (res.ok && body?.ok !== false && body?.stored !== false) {
          doSaved = true;
          if (body?.bundle?.bundleId) {
            nextBundle = normalizeHistoryBundleMeta(body.bundle);
          }
        } else {
          doError = body?.error || `do_http_${res.status}`;
        }
      } else {
        doError = 'do_no_response';
      }
    } catch (e) {
      doError = e?.message || 'do_persist_exception';
    }
    if (!doSaved && !doRejected) {
      // وقتی DO فعال است اما ذخیره شکست می‌خورد، هرگز بسته تأییدنشده را روی KV نمی‌نویسیم و به وضعیت معتبر قبلی برمی‌گردیم
      reportPersistResult({ ok: false, persisted: false, error: doError || 'do_persist_failed', reason: doError || 'do_persist_failed' });
      return prevBundle;
    }
  }

  const forceKvBundle = Boolean(!useCoordinator || forceAll || opts?.source === 'admin' || (dirtyAssetSet.size > 0 && sigChanged));
  const kvRes = await writeHistoryBundleKv(env, nextBundle, forceKvBundle, !useCoordinator);
  if (!useCoordinator && !kvRes.ok) {
    reportPersistResult({ ok: false, persisted: false, error: kvRes.error || 'kv_write_failed', reason: kvRes.error || 'kv_write_failed' });
    return prevBundle;
  }

  const bundleCacheVer = getIsolateCacheVersion();
  inMemoryHistoryBundle = { ...nextBundle, cacheVersion: bundleCacheVer };
  inMemoryBundleLoadedAt = nowS();
  for (const aid of Object.keys(nextBundle.assets)) {
    for (const r of Object.keys(nextBundle.assets[aid])) {
      const entry = nextBundle.assets[aid][r];
      if (entry?.data?.points?.length >= 2) {
        setBoundedMapEntry(
          historyMemCache,
          `${aid}:${r}`,
          { at: Number(entry.cachedAt) || t, cacheVersion: bundleCacheVer, data: entry.data },
          400
        );
      }
    }
  }

  reportPersistResult({
    ok: !hasDirtyFailure,
    persisted: true,
    dirtyFailedAssets: Array.from(dirtyFailedAssets),
    reason: hasDirtyFailure ? 'dirty_resolve_failed' : 'persisted'
  });
  return nextBundle;
}

export async function history(env, url, ctx = null) {
  const id = url.searchParams.get('id') || '';
  const range = url.searchParams.get('range') || '1D';
  if (!/^[a-z0-9_]{1,64}$/.test(id) || !Object.hasOwn(RANGES, range)) {
    throw new HttpError(400, 'پارامتر نامعتبر است.');
  }

  const cacheKey = `${id}:${range}`;
  const t = nowS();
  const isPrecomputed = SHOWCASE_HISTORY_ASSET_IDS.includes(id);
  const showcaseBundleMode = isPrecomputed && hasPricesKv(env);
  const ttlSec = getStorefrontHistoryTtlSec(range);
  const bundleReadTtlSec = isPrecomputed
    ? Math.max(
        ttlSec,
        range === '1H' || range === '1D'
          ? Math.max(BUNDLE_INTRADAY_TTL_MIN_S, getSnapshotStaleS(env))
          : BUNDLE_MULTIDAY_TTL_S
      )
    : ttlSec;
  const readFreshLimitSec = isPrecomputed ? bundleReadTtlSec : ttlSec;

  const cacheVer = await readCacheVersion(env);
  const makeCacheHeaders = (payload, ageBaseTs = t, swrOverrideSec = null) => {
    const isStaleFallback = Boolean(payload?.stale);
    const maxAgeSec = swrOverrideSec != null ? Math.max(15, Math.min(ttlSec, swrOverrideSec)) : ttlSec;
    const swrSec = Math.min(ttlSec, 600);
    return {
      'access-control-allow-origin': '*',
      'cache-control': isStaleFallback
        ? 'public, max-age=15'
        : `public, max-age=${maxAgeSec}, s-maxage=${maxAgeSec}, stale-while-revalidate=${swrSec}`,
      'x-darayi-cached-at': String(ageBaseTs),
      'x-darayi-cache-ver': String(cacheVer),
      ...(payload?.resolution ? { 'x-darayi-res': String(payload.resolution) } : {})
    };
  };

  let staleFallbackCandidate = null;
  let staleFallbackAt = 0;
  let bundleFallbackCandidate = null;
  let bundleFallbackAt = 0;
  const recordStaleCandidate = (payload, atTs = 0, fromBundle = false) => {
    if (payload && Array.isArray(payload.points) && payload.points.length >= 2 && isPayloadResolutionCurrent(id, range, payload)) {
      const ts = Number(atTs || 0);
      if (!staleFallbackCandidate || ts >= staleFallbackAt) {
        staleFallbackCandidate = payload;
        staleFallbackAt = ts;
      }
      if (fromBundle && (!bundleFallbackCandidate || ts >= bundleFallbackAt)) {
        bundleFallbackCandidate = payload;
        bundleFallbackAt = ts;
      }
    }
  };

  const tryServeCanonicalSpark1D = async (useCoordinator = false) => {
    if (range !== '1D') return null;
    try {
      const sparksSnap = getIsolateSparksSnapshot() || (await getSparks(env, { skipCoordinator: !useCoordinator }));
      const sparkEntry = sparksSnap?.sparks?.[id];
      const sparksAt = Number(sparksSnap?.checkedAt || sparksSnap?.updatedAt || 0);
      const sparkFreshLimit = Math.max(ttlSec, getSnapshotStaleS(env));
      const sparkFirstTs = Number(sparkEntry?.p?.[0]?.[0] || 0);
      const usdtSparkMissingLeft = id === 'usdt' && sparkFirstTs > t - 86400 + 10800;
      if (sparkEntry && (sparkEntry.r || '1D') === '1D' && Array.isArray(sparkEntry.p) && sparkEntry.p.length >= 2 && !usdtSparkMissingLeft) {
        const pricesSnap = getIsolatePricesSnapshot() || (await getPrices(env, { skipCoordinator: !useCoordinator }).catch(() => null));
        const liveItem = pricesSnap?.items?.[id] || null;
        const sparkPayload = buildHistoryPayloadFromSparkEntry({
          id,
          range: '1D',
          sparkEntry,
          liveItem,
          nowSec: t
        });
        if (sparkPayload && sparkPayload.points.length >= 2) {
          recordStaleCandidate(sparkPayload);
          if (sparksAt > 0 && t - sparksAt < sparkFreshLimit) {
            setBoundedMapEntry(historyMemCache, cacheKey, { at: sparksAt, cacheVersion: cacheVer, data: sparkPayload }, 400);
            return json(sparkPayload, 200, makeCacheHeaders(sparkPayload, sparksAt));
          }
        }
      }
    } catch {}
    return null;
  };

  // ۰. برای بازه 1D، اسنپ‌شات کانونیکال اسپارک سرور در Isolate/KV اولویت نخست است (بدون تماس با DO روی KV گرم)
  const kvSparkHit = await tryServeCanonicalSpark1D(false);
  if (kvSparkHit) return kvSparkHit;

  // ۱. بررسی کش حافظه Isolate (شامل باندل آماده سرور و کش هر نمودار)
  const mem = historyMemCache.get(cacheKey);
  if (mem && mem.data?.points?.length >= 2 && Number(mem.cacheVersion || 0) === cacheVer && isPayloadResolutionCurrent(id, range, mem.data)) {
    recordStaleCandidate(mem.data, mem.at);
    if (!mem.data.stale && t - mem.at < readFreshLimitSec) {
      return json(mem.data, 200, makeCacheHeaders(mem.data, mem.at));
    }
  }

  if (
    isPrecomputed &&
    inMemoryHistoryBundle?.assets?.[id]?.[range]?.data?.points?.length >= 2 &&
    Number(inMemoryHistoryBundle.cacheVersion || 0) >= cacheVer &&
    isPayloadResolutionCurrent(id, range, inMemoryHistoryBundle.assets[id][range].data)
  ) {
    const bundleEntry = inMemoryHistoryBundle.assets[id][range];
    const entryAt = Number(bundleEntry.cachedAt || inMemoryHistoryBundle.checkedAt || 0);
    recordStaleCandidate(bundleEntry.data, entryAt, true);
    if (!bundleEntry.data.stale && entryAt > 0 && t - entryAt < bundleReadTtlSec) {
      setBoundedMapEntry(historyMemCache, cacheKey, { at: entryAt, cacheVersion: cacheVer, data: bundleEntry.data }, 400);
      return json(bundleEntry.data, 200, makeCacheHeaders(bundleEntry.data, entryAt));
    }
  }

  // ۲. بررسی اختیاری Cloudflare Cache API با کلید نسخه‌دار (cacheVersion) تا ابطال کش در O(1) انجام شود
  let edgeCache = null;
  const edgeHistoryUrl = getEdgeHistoryCacheUrl(id, range, cacheVer);
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      edgeCache = caches.default;
      const cachedRes = await edgeCache.match(edgeHistoryUrl);
      if (cachedRes) {
        const cachedAt = Number(cachedRes.headers.get('x-darayi-cached-at') || 0);
        const cachedVer = Math.floor(Number(cachedRes.headers.get('x-darayi-cache-ver') || 0));
        const cachedResHeader = String(cachedRes.headers.get('x-darayi-res') || '').toLowerCase();
        const edgeResOk = cachedResHeader
          ? isPayloadResolutionCurrent(id, range, { id, resolution: cachedResHeader })
          : false;
        if (edgeResOk && cachedVer === cacheVer && cachedAt > 0 && t - cachedAt <= readFreshLimitSec) {
          return cachedRes;
        }
      }
    }
  } catch {}

  const warmIsolateAndEdge = (payload, entryAt = t) => {
    if (!payload || !Array.isArray(payload.points) || payload.points.length < 2) return;
    if (!payload.stale) {
      setBoundedMapEntry(historyMemCache, cacheKey, { at: entryAt, cacheVersion: cacheVer, data: payload }, 400);
      if (edgeCache && ctx && ctx.waitUntil) {
        try {
          ctx.waitUntil(edgeCache.put(edgeHistoryUrl, json(payload, 200, makeCacheHeaders(payload, entryAt))));
        } catch {}
      }
    }
  };

  // ۳. بررسی مخزن مشترک بین تمام Isolateها (ابتدا KV سراسری بدون تماس با DO، سپس باندل در DO)
  if (isPrecomputed) {
    try {
      const kvBundle = await readHistoryBundleKv(env, cacheVer);
      const kvEntry = kvBundle?.assets?.[id]?.[range];
      if (kvEntry?.data?.points?.length >= 2 && isPayloadResolutionCurrent(id, range, kvEntry.data)) {
        inMemoryHistoryBundle = { ...kvBundle, cacheVersion: cacheVer };
        inMemoryBundleLoadedAt = t;
        const entryAt = Number(kvEntry.cachedAt || kvBundle.checkedAt || 0);
        recordStaleCandidate(kvEntry.data, entryAt, true);
        if (!kvEntry.data.stale && entryAt > 0 && t - entryAt < bundleReadTtlSec) {
          warmIsolateAndEdge(kvEntry.data, entryAt);
          return json(kvEntry.data, 200, makeCacheHeaders(kvEntry.data, entryAt));
        }
      }
    } catch {}
  }

  try {
    const sharedKvHit = await getSharedHistoryCacheKv(env, id, range, cacheVer);
    if (sharedKvHit?.payload?.points?.length >= 2 && isPayloadResolutionCurrent(id, range, sharedKvHit.payload)) {
      recordStaleCandidate(sharedKvHit.payload, sharedKvHit.at);
      if (!sharedKvHit.payload.stale && sharedKvHit.at > 0 && t - sharedKvHit.at < ttlSec) {
        warmIsolateAndEdge(sharedKvHit.payload, sharedKvHit.at);
        return json(sharedKvHit.payload, 200, makeCacheHeaders(sharedKvHit.payload, sharedKvHit.at));
      }
    }
  } catch {}

  if (range === '1D' && hasPriceCoordinator(env)) {
    const doSparkHit = await tryServeCanonicalSpark1D(true);
    if (doSparkHit) return doSparkHit;
  }

  if (isPrecomputed && hasPriceCoordinator(env)) {
    try {
      const stub = getPriceCoordinatorStub(env);
      const doRes = await stub.fetch('https://price-coordinator.internal/history-bundle', { method: 'GET' });
      if (doRes && doRes.ok) {
        const doBody = await doRes.json();
        if (Number.isFinite(Number(doBody?.cacheVersion))) {
          syncIsolateCacheVersion(doBody.cacheVersion, t);
        }
        const doBundle = normalizeHistoryBundleMeta(doBody?.bundle);
        const doEntry = doBundle.assets?.[id]?.[range];
        if (doEntry?.data?.points?.length >= 2 && isPayloadResolutionCurrent(id, range, doEntry.data)) {
          inMemoryHistoryBundle = { ...doBundle, cacheVersion: getIsolateCacheVersion() };
          inMemoryBundleLoadedAt = t;
          const entryAt = Number(doEntry.cachedAt || doBundle.checkedAt || 0);
          recordStaleCandidate(doEntry.data, entryAt, true);
          if (!doEntry.data.stale && entryAt > 0 && t - entryAt < bundleReadTtlSec) {
            warmIsolateAndEdge(doEntry.data, entryAt);
            return json(doEntry.data, 200, makeCacheHeaders(doEntry.data, entryAt));
          }
        }
      }
    } catch {}
  }

  // حالت ویترینی واقعی: اگر نمودار آماده در باندل Cron سرور (charts:bundle:v1) موجود است ولی صرفاً منتظر به‌روزرسانی بعدی Cron است،
  // بدون ارسال هیچ کوئری دیتابیس D1 یا درخواست خارجی در مسیر کاربر، بلافاصله همان نسخه معتبر باندل را برمی‌گردانیم.
  if (
    showcaseBundleMode &&
    bundleFallbackCandidate?.points?.length >= 2 &&
    !bundleFallbackCandidate.stale &&
    hasSufficientRangeCoverage(bundleFallbackCandidate.points, range)
  ) {
    const serveAt = bundleFallbackAt > 0 ? bundleFallbackAt : t;
    return json(bundleFallbackCandidate, 200, makeCacheHeaders(bundleFallbackCandidate, serveAt, 60));
  }

  // ۴. ادغام درخواست‌های هم‌زمان داخل Isolate (In-Flight Coalescing)
  const existingHistState = historyInFlight.get(cacheKey);
  if (isInFlightStateActive(existingHistState)) {
    const settled = await waitForCoordinationState(() => existingHistState, IN_FLIGHT_WAIT_MS);
    if (settled?.done && settled.result) {
      return json(settled.result.body, 200, settled.result.headers);
    }
    const memAfterWait = historyMemCache.get(cacheKey);
    if (memAfterWait && memAfterWait.data?.points?.length >= 2 && isPayloadResolutionCurrent(id, range, memAfterWait.data)) {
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
          if (Number.isFinite(Number(doBody?.cacheVersion))) {
            syncIsolateCacheVersion(doBody.cacheVersion, t);
          }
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

    if (
      staleFallbackCandidate?.points?.length >= 2 &&
      hasSufficientRangeCoverage(staleFallbackCandidate.points, range)
    ) {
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
