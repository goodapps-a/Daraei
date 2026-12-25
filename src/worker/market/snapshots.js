// Canonical price & sparkline snapshot store (Isolate cache + Durable Object + KV + D1 + Edge Cache)
import {
  CORE_ASSETS,
  D1_HISTORY_ASSET_IDS,
  KV_SNAPSHOT_KEY,
  KV_SNAPSHOT_VERSION,
  isTehranMarketOpen,
  isPriceItemStale,
  preservePricePrecision
} from '../../shared/market/index.js';
import { normalizeHistorySourceTag } from '../../shared/history/index.js';
import {
  SPARKS_SNAPSHOT_KEY,
  SPARKS_SNAPSHOT_VERSION,
  emptySparksSnapshot,
  normalizeSparksSnapshotMeta
} from '../../shared/sparks/index.js';
import { nowS, json } from '../http.js';
import { hasPriceHistorySrcColumn } from '../db/migrations.js';
import { resolveHistoryAndOpsDbs } from '../db/market-history-store.js';
import { kvGet, hasPricesKv, recordKvPut, recordKvSkip } from '../services/settings.js';
import {
  serializeLastHistoryMap,
  hydrateLastHistoryFromSnapshot,
  getLastD1RecordedMap,
  getPrevRecordedD1TsMap,
  markSparksDirtySince,
  serializeDirtySparksSinceMap,
  syncDirtySparksToCoordinator,
  getLastD1HistoryWriteTime,
  setLastD1HistoryWriteTime
} from './d1-history.js';

export const ASSETS = { ...CORE_ASSETS };

export const DEFAULT_PRICE_FRESHNESS_S = 60;
export const DEFAULT_SNAPSHOT_STALE_S = 360;
export const PRICE_EDGE_CACHE_MAX_TTL_S = 15;
export const COORDINATOR_READ_TTL_S = 5;
export const PRICES_EDGE_CACHE_KEY = 'https://edge.darayi.local/api/prices';
export const SPARKS_EDGE_CACHE_KEY = 'https://edge.darayi.local/api/sparks';
export const SPARKS_EDGE_CACHE_MAX_TTL_S = 60;
export const CACHE_VERSION_KEY = 'cache:version:v1';
export const PRICES_KV_MIN_INTERVAL_WITH_DO_S = 900;
export const PRICES_KV_MIN_INTERVAL_NO_DO_S = 280;
export const SPARKS_KV_MIN_INTERVAL_WITH_DO_S = 280;
export const SPARKS_KV_MIN_INTERVAL_NO_DO_S = 280;
export const SNAPSHOT_KV_UNCHANGED_TTL_S = 1800;
// وقتی DO فعال است، نسخه ۵ دقیقه‌ای همیشه در DO به‌روز است و کلیدهای prices/sparks در KV منقضی نمی‌شوند؛
// بنابراین داده کاملاً بدون تغییر نیازی به بازنویسی هر ۳۰ دقیقه ندارد (حداکثر یک همگام‌سازی روزانه در سکون کامل).
export const SNAPSHOT_KV_UNCHANGED_TTL_WITH_DO_S = 86400;

let inMemoryPrices = null;
let inMemoryPricesTime = 0;
let inMemoryPricesLoadedAt = 0;
let inMemoryCoordinatorReadAt = 0;
let inMemoryPricesDoPromise = null;
let inMemoryPricesKvPromise = null;
let inMemorySparks = null;
let inMemorySparksLoadedAt = 0;
let inMemorySparksCoordReadAt = 0;
let inMemorySparksDoPromise = null;
let inMemorySparksKvPromise = null;
let inMemorySparksCooldowns = null;
let inMemorySparksDirtySince = null;
let inMemorySparksDirtyRev = null;
let lastSparksKvWriteTime = 0;
let lastSparksKvSig = '';
let inMemoryKvLoaded = false;
let inMemoryKvLoadedAt = 0;
let lastKvWriteTime = 0;
let lastKvSnapshotSig = '';
let isolateCacheVersion = 0;
let isolateCacheVersionCheckedAt = 0;

export function getIsolateCacheVersion() {
  return isolateCacheVersion;
}

export function syncIsolateCacheVersion(ver, checkedAt = nowS()) {
  const n = Math.floor(Number(ver) || 0);
  if (n > isolateCacheVersion) {
    isolateCacheVersion = n;
  }
  isolateCacheVersionCheckedAt = checkedAt;
  return isolateCacheVersion;
}

export async function readCacheVersion(env, { force = false } = {}) {
  const t = nowS();
  if (!force && isolateCacheVersionCheckedAt > 0 && t - isolateCacheVersionCheckedAt < 15) {
    return isolateCacheVersion;
  }
  let found = null;
  if (hasPricesKv(env)) {
    try {
      const raw = await env.PRICES_KV.get(CACHE_VERSION_KEY, { type: 'json', cacheTtl: 60 });
      const n = typeof raw === 'number' ? raw : Number(raw?.v ?? raw?.version ?? 0);
      if (Number.isFinite(n) && n >= 0) found = Math.floor(n);
    } catch {}
  } else if (env && env.DB) {
    try {
      const row = await kvGet(env, CACHE_VERSION_KEY);
      if (row && row.v) {
        const parsed = typeof row.v === 'string' ? JSON.parse(row.v) : row.v;
        const n = typeof parsed === 'number' ? parsed : Number(parsed?.v ?? parsed?.version ?? 0);
        if (Number.isFinite(n) && n >= 0) found = Math.floor(n);
      }
    } catch {}
  }
  if (found !== null) {
    syncIsolateCacheVersion(found, t);
  } else {
    isolateCacheVersionCheckedAt = t;
  }
  return isolateCacheVersion;
}

export function getIsolatePricesSnapshot() {
  return inMemoryPrices;
}

export function setIsolatePricesSnapshot(data, loadedAt = nowS()) {
  inMemoryPrices = data;
  inMemoryPricesTime = data?.checkedAt || 0;
  inMemoryPricesLoadedAt = loadedAt;
}

export function getIsolateSparksSnapshot() {
  return inMemorySparks;
}

export function getIsolateSparksCooldowns() {
  return inMemorySparksCooldowns;
}

export function getIsolateSparksDirtySince() {
  return inMemorySparksDirtySince;
}

export function getIsolateSparksDirtyRev() {
  return inMemorySparksDirtyRev;
}

export function syncIsolateSparksDirtyState(dirtySince = null, dirtyRev = null) {
  inMemorySparksDirtySince = dirtySince && typeof dirtySince === 'object' ? { ...dirtySince } : {};
  inMemorySparksDirtyRev = dirtyRev && typeof dirtyRev === 'object' ? { ...dirtyRev } : {};
}

export function clearSnapshotsState() {
  inMemoryPrices = null;
  inMemoryPricesTime = 0;
  inMemoryPricesLoadedAt = 0;
  inMemoryCoordinatorReadAt = 0;
  inMemoryPricesDoPromise = null;
  inMemoryPricesKvPromise = null;
  inMemorySparks = null;
  inMemorySparksLoadedAt = 0;
  inMemorySparksCoordReadAt = 0;
  inMemorySparksDoPromise = null;
  inMemorySparksKvPromise = null;
  inMemorySparksCooldowns = null;
  inMemorySparksDirtySince = null;
  inMemorySparksDirtyRev = null;
  lastSparksKvWriteTime = 0;
  lastSparksKvSig = '';
  inMemoryKvLoaded = false;
  inMemoryKvLoadedAt = 0;
  lastKvWriteTime = 0;
  lastKvSnapshotSig = '';
  isolateCacheVersion = 0;
  isolateCacheVersionCheckedAt = 0;
}

export function resetSnapshotsState() {
  clearSnapshotsState();
}

export async function invalidatePricesCacheForFeeds(env, ctx) {
  inMemoryPricesTime = 0;
  inMemoryPricesLoadedAt = 0;
  if (inMemoryPrices) {
    inMemoryPrices.checkedAt = 0;
  }
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const p = caches.default.delete(PRICES_EDGE_CACHE_KEY);
      if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(p);
      else await p;
    }
  } catch {}
}

export function getPriceFreshnessS(env) {
  return Math.min(90, Math.max(15, Number((env && env.INLINE_REFRESH_S) || DEFAULT_PRICE_FRESHNESS_S)));
}

export function getSnapshotStaleS(env) {
  const configured = Number(env && env.PRICE_STALE_S);
  if (Number.isFinite(configured) && configured >= 60) {
    return Math.min(86400, Math.floor(configured));
  }
  return DEFAULT_SNAPSHOT_STALE_S;
}

export function hasPriceCoordinator(env) {
  return Boolean(
    env &&
      env.PRICE_COORDINATOR &&
      typeof env.PRICE_COORDINATOR.idFromName === 'function' &&
      typeof env.PRICE_COORDINATOR.get === 'function'
  );
}

export function getPriceCoordinatorStub(env) {
  const id = env.PRICE_COORDINATOR.idFromName('global-price-coordinator-v1');
  return env.PRICE_COORDINATOR.get(id);
}

export function computeSnapshotSignature(items, lastHistory = {}) {
  if (!items || typeof items !== 'object') return '';
  const keys = Object.keys(items).sort();
  const parts = [];
  for (const k of keys) {
    const it = items[k];
    if (!it || !(Number(it.price) > 0)) continue;
    parts.push(`${k}:${it.price}:${it.change ?? ''}`);
  }
  const histKeys = Object.keys(lastHistory || {}).sort();
  for (const hk of histKeys) {
    const hv = lastHistory[hk];
    if (Array.isArray(hv)) parts.push(`h_${hk}:${hv[0]}:${hv[1]}:${hv[2] || ''}`);
  }
  return parts.join('|');
}

export function emptyCanonicalSnapshot() {
  return {
    version: KV_SNAPSHOT_VERSION,
    snapshotId: null,
    snapshotSeq: 0,
    updatedAt: 0,
    checkedAt: 0,
    items: {},
    feeds: {}
  };
}

export function normalizeSnapshotMeta(snap) {
  if (!snap || typeof snap !== 'object') return emptyCanonicalSnapshot();
  const items = snap.items && typeof snap.items === 'object' ? snap.items : {};
  const hasItems = Object.keys(items).length > 0;
  const updatedAt = hasItems ? Number(snap.updatedAt) || 0 : 0;
  const checkedAt = hasItems ? Number(snap.checkedAt || snap.updatedAt) || 0 : 0;
  const snapshotSeq = hasItems ? Math.max(1, Math.floor(Number(snap.snapshotSeq) || 1)) : 0;
  const snapshotId = hasItems
    ? typeof snap.snapshotId === 'string' && snap.snapshotId.trim()
      ? snap.snapshotId.trim()
      : `snap_${checkedAt || updatedAt || 0}_${snapshotSeq}`
    : null;
  return {
    version: snap.version || KV_SNAPSHOT_VERSION,
    snapshotId,
    snapshotSeq,
    updatedAt,
    checkedAt,
    items,
    feeds: snap.feeds || {},
    ...(snap.lastHistory ? { lastHistory: serializeLastHistoryMap(snap.lastHistory) } : {})
  };
}

export async function readPricesKvSnapshot(env) {
  if (!hasPricesKv(env)) return null;
  try {
    const snap = await env.PRICES_KV.get(KV_SNAPSHOT_KEY, { type: 'json', cacheTtl: 60 });
    if (snap && typeof snap === 'object' && snap.items && typeof snap.items === 'object' && Object.keys(snap.items).length > 0) {
      const snapVer = Math.floor(Number(snap.cacheVersion || 0));
      if (isolateCacheVersion > 0 && snapVer < isolateCacheVersion) {
        return null;
      }
      hydrateLastHistoryFromSnapshot(snap);
      const normalized = normalizeSnapshotMeta(snap);
      const persistedAt = Math.floor(Number(snap.kvWrittenAt || normalized.checkedAt || normalized.updatedAt || 0));
      const persistedSig = computeSnapshotSignature(normalized.items, normalized.lastHistory);
      if (persistedAt > lastKvWriteTime) {
        lastKvWriteTime = persistedAt;
        if (persistedSig) lastKvSnapshotSig = persistedSig;
      } else if (!lastKvSnapshotSig && persistedSig) {
        lastKvSnapshotSig = persistedSig;
      }
      return normalized;
    }
  } catch (e) {
    console.error('KV snapshot read error:', e?.message);
  }
  return null;
}

export async function writePricesKvSnapshot(env, data, forceWrite = false) {
  if (!hasPricesKv(env) || !data || !data.items || !Object.keys(data.items).length) return false;
  const now = nowS();
  const normalized = normalizeSnapshotMeta(data);
  const refNow = Number(normalized.checkedAt || 0) > 0 ? Math.max(now, Math.floor(Number(normalized.checkedAt))) : now;
  const lastHistory = serializeLastHistoryMap(data.lastHistory);
  data.lastHistory = lastHistory;
  const sig = computeSnapshotSignature(data.items, lastHistory);

  // بازیابی متادیتای آخرین نوشتن KV پس از Cold Start (همیشه در حالت DO و در اجراهای زمان‌بندی‌شده) تا داده بدون تغییر دوباره نوشته نشود
  if (lastKvWriteTime === 0 && (!forceWrite || hasPriceCoordinator(env))) {
    await readPricesKvSnapshot(env);
  }

  // جلوگیری از نوشتن تکراری Snapshot بدون تغییر در KV (حتی پس از راه‌اندازی مجدد Isolate)
  const useCoordinator = hasPriceCoordinator(env);
  const unchangedTtl = useCoordinator ? SNAPSHOT_KV_UNCHANGED_TTL_WITH_DO_S : SNAPSHOT_KV_UNCHANGED_TTL_S;
  if (lastKvWriteTime > 0 && sig && sig === lastKvSnapshotSig && refNow - lastKvWriteTime < unchangedTtl) {
    recordKvSkip('pricesSnapshot', 'unchanged');
    return false;
  }
  // کنترل دفعات نوشتن در KV: وقتی DO فعال است، DO نسخه ۵ دقیقه‌ای را نگه می‌دارد و KV در صورت تغییر هر ۱۵ دقیقه همگام می‌شود
  const minInterval = useCoordinator ? PRICES_KV_MIN_INTERVAL_WITH_DO_S : PRICES_KV_MIN_INTERVAL_NO_DO_S;
  if (!forceWrite && lastKvWriteTime > 0 && refNow - lastKvWriteTime < minInterval) {
    recordKvSkip('pricesSnapshot', 'throttled');
    return false;
  }
  try {
    const dirtySparksSince = serializeDirtySparksSinceMap();
    const payload = {
      version: KV_SNAPSHOT_VERSION,
      cacheVersion: isolateCacheVersion,
      kvWrittenAt: refNow,
      snapshotId: normalized.snapshotId,
      snapshotSeq: normalized.snapshotSeq,
      updatedAt: normalized.updatedAt || refNow,
      checkedAt: normalized.checkedAt || refNow,
      items: data.items,
      feeds: data.feeds || {},
      lastHistory,
      ...(Object.keys(dirtySparksSince).length > 0 ? { dirtySparksSince } : {})
    };
    await env.PRICES_KV.put(KV_SNAPSHOT_KEY, JSON.stringify(payload));
    recordKvPut('pricesSnapshot');
    lastKvWriteTime = refNow;
    lastKvSnapshotSig = sig;
    return true;
  } catch (e) {
    console.error('KV snapshot write error:', e?.message);
    return false;
  }
}

export function computeSparksSignature(sparks) {
  if (!sparks || typeof sparks !== 'object') return '';
  const keys = Object.keys(sparks).sort();
  const parts = [];
  for (const k of keys) {
    const pts = sparks[k]?.p;
    if (!Array.isArray(pts) || !pts.length) continue;
    let h = 2166136261;
    for (let i = 0; i < pts.length; i++) {
      const pt = pts[i];
      const ts = Number(pt?.[0]) || 0;
      const val = Number(pt?.[1]) || 0;
      h ^= ts & 0xffffffff;
      h = Math.imul(h, 16777619) >>> 0;
      h ^= Math.round(val * 100) & 0xffffffff;
      h = Math.imul(h, 16777619) >>> 0;
    }
    const last = pts[pts.length - 1];
    parts.push(`${k}:${sparks[k]?.r || '1D'}:${pts.length}:${last[0]}:${last[1]}:${h.toString(36)}`);
  }
  return parts.join('|');
}

export async function readSparksKvSnapshot(env) {
  if (!hasPricesKv(env)) return null;
  try {
    const snap = await env.PRICES_KV.get(SPARKS_SNAPSHOT_KEY, { type: 'json', cacheTtl: 60 });
    if (snap && typeof snap === 'object' && snap.sparks && typeof snap.sparks === 'object' && Object.keys(snap.sparks).length > 0) {
      const snapVer = Math.floor(Number(snap.cacheVersion || 0));
      if (isolateCacheVersion > 0 && snapVer < isolateCacheVersion) {
        return null;
      }
      const normalized = normalizeSparksSnapshotMeta(snap);
      const persistedAt = Math.floor(Number(snap.kvWrittenAt || normalized.checkedAt || normalized.updatedAt || 0));
      const persistedSig = computeSparksSignature(normalized.sparks);
      if (persistedAt > lastSparksKvWriteTime) {
        lastSparksKvWriteTime = persistedAt;
        if (persistedSig) lastSparksKvSig = persistedSig;
      } else if (!lastSparksKvSig && persistedSig) {
        lastSparksKvSig = persistedSig;
      }
      return normalized;
    }
  } catch (e) {
    console.error('KV sparks snapshot read error:', e?.message);
  }
  return null;
}

export async function writeSparksKvSnapshot(env, data, forceWrite = false) {
  if (!hasPricesKv(env) || !data || !data.sparks || !Object.keys(data.sparks).length) return false;
  const now = nowS();
  const normalized = normalizeSparksSnapshotMeta(data);
  const refNow = Number(normalized.checkedAt || 0) > 0 ? Math.max(now, Math.floor(Number(normalized.checkedAt))) : now;
  const sig = computeSparksSignature(normalized.sparks);

  // بازیابی متادیتای آخرین نوشتن KV پس از Cold Start
  if (lastSparksKvWriteTime === 0) {
    await readSparksKvSnapshot(env);
  }

  const useCoordinator = hasPriceCoordinator(env);
  const unchangedTtl = useCoordinator ? SNAPSHOT_KV_UNCHANGED_TTL_WITH_DO_S : SNAPSHOT_KV_UNCHANGED_TTL_S;
  if (lastSparksKvWriteTime > 0 && sig && sig === lastSparksKvSig && refNow - lastSparksKvWriteTime < unchangedTtl) {
    recordKvSkip('sparksSnapshot', 'unchanged');
    return false;
  }
  const minInterval = useCoordinator ? SPARKS_KV_MIN_INTERVAL_WITH_DO_S : SPARKS_KV_MIN_INTERVAL_NO_DO_S;
  if (!forceWrite && lastSparksKvWriteTime > 0 && refNow - lastSparksKvWriteTime < minInterval) {
    recordKvSkip('sparksSnapshot', 'throttled');
    return false;
  }
  try {
    const payload = { ...normalized, cacheVersion: isolateCacheVersion, kvWrittenAt: refNow };
    await env.PRICES_KV.put(SPARKS_SNAPSHOT_KEY, JSON.stringify(payload));
    recordKvPut('sparksSnapshot');
    lastSparksKvWriteTime = refNow;
    lastSparksKvSig = sig;
    return true;
  } catch (e) {
    console.error('KV sparks snapshot write error:', e?.message);
    return false;
  }
}

export function syncIsolateSparks(snap) {
  if (!snap || typeof snap !== 'object' || !snap.sparks || !Object.keys(snap.sparks).length) {
    return inMemorySparks;
  }
  const normalized = normalizeSparksSnapshotMeta(snap);
  const hasCur = Boolean(inMemorySparks && inMemorySparks.sparks && Object.keys(inMemorySparks.sparks).length > 0);
  const curChecked = Number(inMemorySparks?.checkedAt || inMemorySparks?.updatedAt || 0);
  const curSeq = Number(inMemorySparks?.snapshotSeq || 0);
  const nextChecked = Number(normalized.checkedAt || normalized.updatedAt || 0);
  const nextSeq = Number(normalized.snapshotSeq || 0);
  if (hasCur && (nextChecked < curChecked || (nextChecked === curChecked && nextSeq < curSeq))) {
    return inMemorySparks;
  }
  inMemorySparks = normalized;
  inMemorySparksLoadedAt = nowS();
  return inMemorySparks;
}

export const getSparks = async (env, opts = {}) => {
  const t = nowS();
  const freshnessS = getPriceFreshnessS(env);
  const force = Boolean(opts && opts.force);
  const hasCur = Boolean(inMemorySparks && inMemorySparks.sparks && Object.keys(inMemorySparks.sparks).length > 0);
  const hasCoordinator = !opts.skipCoordinator && hasPriceCoordinator(env);

  if (hasCoordinator) {
    if (!force && hasCur && inMemorySparksCoordReadAt > 0 && t - inMemorySparksCoordReadAt < COORDINATOR_READ_TTL_S) {
      return inMemorySparks;
    }
    if (!force && inMemorySparksDoPromise) {
      return inMemorySparksDoPromise;
    }
  } else {
    if (!force && hasCur && inMemorySparksLoadedAt > 0 && t - inMemorySparksLoadedAt < Math.min(freshnessS, 30)) {
      return inMemorySparks;
    }
    if (!force && !opts.skipKvRead && inMemorySparksKvPromise) {
      return inMemorySparksKvPromise;
    }
  }

  const runRead = async () => {
    if (hasCoordinator) {
      inMemorySparksCoordReadAt = nowS();
      try {
        const stub = getPriceCoordinatorStub(env);
        const coordRes = await stub.fetch(new Request('https://price-coordinator.internal/sparks', { method: 'GET' }));
        if (coordRes && coordRes.ok) {
          const body = await coordRes.json();
          if (Number.isFinite(Number(body?.cacheVersion))) {
            syncIsolateCacheVersion(body.cacheVersion, nowS());
          }
          if (body && body.cooldowns && typeof body.cooldowns === 'object') {
            inMemorySparksCooldowns = body.cooldowns;
          }
          if (body && body.dirtySince && typeof body.dirtySince === 'object') {
            inMemorySparksDirtySince = body.dirtySince;
          }
          if (body && body.dirtyRev && typeof body.dirtyRev === 'object') {
            inMemorySparksDirtyRev = body.dirtyRev;
          }
          if (body && body.snapshot && body.snapshot.sparks && Object.keys(body.snapshot.sparks).length > 0) {
            syncIsolateSparks(body.snapshot);
            return inMemorySparks;
          }
        }
      } catch {}
    }

    const curAfterDo = Boolean(inMemorySparks && inMemorySparks.sparks && Object.keys(inMemorySparks.sparks).length > 0);
    const curT = nowS();
    const kvRefreshNeeded = !inMemorySparksLoadedAt || force || !curAfterDo || curT - inMemorySparksLoadedAt >= Math.min(freshnessS, 30);
    if (!opts.skipKvRead && kvRefreshNeeded) {
      inMemorySparksLoadedAt = curT;
      if (hasPricesKv(env)) {
        const snap = await readSparksKvSnapshot(env);
        if (snap) {
          syncIsolateSparks(snap);
        }
      } else if (env && env.DB) {
        try {
          const row = await kvGet(env, SPARKS_SNAPSHOT_KEY);
          if (row && row.v) {
            const parsed = JSON.parse(row.v);
            if (parsed && parsed.sparks && Object.keys(parsed.sparks).length > 0) {
              if (!parsed.checkedAt) parsed.checkedAt = parsed.updatedAt || row.updated_at || 0;
              syncIsolateSparks(parsed);
            }
          }
        } catch {}
      }
    }

    return inMemorySparks || emptySparksSnapshot();
  };

  if (force) {
    return runRead();
  }
  if (hasCoordinator) {
    inMemorySparksDoPromise = runRead().finally(() => {
      inMemorySparksDoPromise = null;
    });
    return inMemorySparksDoPromise;
  }
  if (!opts.skipKvRead) {
    inMemorySparksKvPromise = runRead().finally(() => {
      inMemorySparksKvPromise = null;
    });
    return inMemorySparksKvPromise;
  }
  return runRead();
};

export function publicSparks(snap, env = null, nowOverride = null, opts = {}) {
  const t = Number.isFinite(nowOverride) ? Math.floor(nowOverride) : nowS();
  const normalized = normalizeSparksSnapshotMeta(snap);
  const count = Object.keys(normalized.sparks || {}).length;
  const checkedAt = count > 0 ? normalized.checkedAt : 0;
  const updatedAt = count > 0 ? normalized.updatedAt : 0;
  const staleAfterSec = getSnapshotStaleS(env);
  const ageSec = count > 0 && checkedAt > 0 ? Math.max(0, t - checkedAt) : null;
  const snapshotStatus = count === 0 ? 'empty' : ageSec === null || ageSec > staleAfterSec ? 'stale' : 'fresh';
  const stale = snapshotStatus !== 'fresh';
  const unavailable = count === 0;
  const expectedCount = Number(opts?.expectedCount) || 0;
  const missingDomestic = Boolean(opts?.missingDomestic);
  const incomplete =
    count > 0 &&
    (missingDomestic || (expectedCount > 0 && count < expectedCount - Math.max(5, Math.floor(expectedCount * 0.05))));
  return {
    ok: true,
    version: SPARKS_SNAPSHOT_VERSION,
    snapshotId: count > 0 ? normalized.snapshotId : null,
    snapshotSeq: count > 0 ? normalized.snapshotSeq : 0,
    updatedAt,
    checkedAt,
    ageSec,
    stale,
    staleAfterSec,
    snapshotStatus,
    unavailable,
    incomplete,
    ...(expectedCount > 0 ? { expectedCount } : {}),
    ...(unavailable ? { reason: 'no_sparks_snapshot_yet' } : {}),
    source: 'server-sparks-snapshot',
    count,
    sparks: normalized.sparks
  };
}

export function buildPublicSparksResponse(sparksObj, env, now = nowS(), extraHeaders = {}, options = {}) {
  const out = publicSparks(sparksObj || emptySparksSnapshot(), env, now, options);
  const count = Number(out.count) || 0;
  const staleLimit = getSnapshotStaleS(env);
  const snapCheckedAt = Number(out.checkedAt || out.updatedAt || 0);
  const snapAge = count > 0 && snapCheckedAt > 0 ? Math.max(0, now - snapCheckedAt) : staleLimit;
  const isFreshEnough = count > 0 && !out.stale && snapCheckedAt > 0 && snapAge <= staleLimit;
  const baseTtl = isFreshEnough
    ? Math.max(1, Math.min(SPARKS_EDGE_CACHE_MAX_TTL_S, Math.max(1, staleLimit - snapAge)))
    : 0;
  const remainingTtl = out.incomplete ? Math.min(5, baseTtl || 5) : baseTtl;
  const forceNoStore = Boolean(options && options.noStore);
  const etag = out.snapshotId ? `"${out.snapshotId}"` : '"sparks-empty"';
  const snapshotHeaders = {
    etag,
    'x-darayi-cached-at': String(now),
    'x-darayi-cache-ver': String(isolateCacheVersion),
    'x-darayi-sparks-at': String(snapCheckedAt),
    'x-darayi-sparks-id': String(out.snapshotId || 'none'),
    'x-darayi-sparks-seq': String(out.snapshotSeq || 0),
    'x-darayi-sparks-status': String(out.snapshotStatus || 'empty')
  };

  if (forceNoStore || !isFreshEnough || out.incomplete) {
    return {
      out,
      cacheable: false,
      etag,
      snapshotAt: snapCheckedAt,
      response: json(out, 200, {
        ...extraHeaders,
        'cache-control': 'no-store, no-cache, private, must-revalidate',
        'cdn-cache-control': 'no-store',
        'cloudflare-cdn-cache-control': 'no-store',
        pragma: 'no-cache',
        ...snapshotHeaders
      })
    };
  }

  const cacheControl = `public, max-age=${remainingTtl}, s-maxage=${remainingTtl}, stale-while-revalidate=30`;
  const cdnCacheControl = `public, max-age=${remainingTtl}, stale-while-revalidate=30`;
  return {
    out,
    cacheable: true,
    etag,
    snapshotAt: snapCheckedAt,
    response: json(out, 200, {
      ...extraHeaders,
      'cache-control': cacheControl,
      'cdn-cache-control': cdnCacheControl,
      'cloudflare-cdn-cache-control': cdnCacheControl,
      vary: extraHeaders.vary || 'Accept-Encoding',
      ...snapshotHeaders
    })
  };
}

export function syncIsolateSnapshot(snap) {
  if (!snap || typeof snap !== 'object' || !snap.items || !Object.keys(snap.items).length) {
    return inMemoryPrices;
  }
  const normalized = normalizeSnapshotMeta(snap);
  const hasCur = Boolean(inMemoryPrices && inMemoryPrices.items && Object.keys(inMemoryPrices.items).length > 0);
  const curChecked = Number(inMemoryPrices?.checkedAt || inMemoryPrices?.updatedAt || 0);
  const curSeq = Number(inMemoryPrices?.snapshotSeq || 0);
  const nextChecked = Number(normalized.checkedAt || normalized.updatedAt || 0);
  const nextSeq = Number(normalized.snapshotSeq || 0);
  if (hasCur && (nextChecked < curChecked || (nextChecked === curChecked && nextSeq < curSeq))) {
    return inMemoryPrices;
  }
  hydrateLastHistoryFromSnapshot(normalized);
  inMemoryPrices = {
    version: normalized.version,
    snapshotId: normalized.snapshotId,
    snapshotSeq: normalized.snapshotSeq,
    updatedAt: normalized.updatedAt,
    checkedAt: nextChecked,
    items: normalized.items,
    feeds: normalized.feeds,
    lastHistory: serializeLastHistoryMap(normalized.lastHistory)
  };
  inMemoryPricesTime = nextChecked;
  inMemoryPricesLoadedAt = nowS();
  return inMemoryPrices;
}

export function buildPublicPricesResponse(pricesObj, env, now = nowS(), extraHeaders = {}, options = {}) {
  const out = publicPrices(pricesObj || emptyCanonicalSnapshot(), env, now);
  const itemCount = Object.keys(out.items || {}).length;
  const staleLimit = getSnapshotStaleS(env);
  const snapCheckedAt = Number(out.checkedAt || out.updatedAt || 0);
  const snapAge = itemCount > 0 && snapCheckedAt > 0 ? Math.max(0, now - snapCheckedAt) : staleLimit;
  const isFreshEnough = itemCount > 0 && !out.stale && snapCheckedAt > 0 && snapAge <= staleLimit;
  const remainingTtl = isFreshEnough
    ? Math.max(1, Math.min(PRICE_EDGE_CACHE_MAX_TTL_S, Math.max(1, staleLimit - snapAge)))
    : 0;
  const forceNoStore = Boolean(options && options.noStore);
  const snapshotHeaders = {
    'x-darayi-cached-at': String(now),
    'x-darayi-cache-ver': String(isolateCacheVersion),
    'x-darayi-snapshot-at': String(snapCheckedAt),
    'x-darayi-snapshot-id': String(out.snapshotId || 'none'),
    'x-darayi-snapshot-seq': String(out.snapshotSeq || 0),
    'x-darayi-snapshot-status': String(out.snapshotStatus || 'empty')
  };

  // اسنپ‌شات خالی، قدیمی یا درخواست صریح no-store هرگز در کش PoP ذخیره نمی‌شود
  if (forceNoStore || !isFreshEnough) {
    return {
      out,
      cacheable: false,
      snapshotAt: snapCheckedAt,
      response: json(out, 200, {
        ...extraHeaders,
        'cache-control': 'no-store, no-cache, private, must-revalidate',
        'cdn-cache-control': 'no-store',
        'cloudflare-cdn-cache-control': 'no-store',
        pragma: 'no-cache',
        ...snapshotHeaders
      })
    };
  }

  const cacheControl = `public, max-age=${remainingTtl}, s-maxage=${remainingTtl}, stale-while-revalidate=5`;
  const cdnCacheControl = `public, max-age=${remainingTtl}, stale-while-revalidate=5`;
  return {
    out,
    cacheable: true,
    snapshotAt: snapCheckedAt,
    response: json(out, 200, {
      ...extraHeaders,
      'cache-control': cacheControl,
      'cdn-cache-control': cdnCacheControl,
      'cloudflare-cdn-cache-control': cdnCacheControl,
      vary: extraHeaders.vary || 'Accept-Encoding',
      ...snapshotHeaders
    })
  };
}

export const getPrices = async (env, opts = {}) => {
  const t = nowS();
  const freshnessS = getPriceFreshnessS(env);
  const force = Boolean(opts && opts.force);
  const hasCur = Boolean(inMemoryPrices && inMemoryPrices.items && Object.keys(inMemoryPrices.items).length > 0);
  const hasCoordinator = !opts.skipCoordinator && hasPriceCoordinator(env);

  // ۱. منبع حقیقت مرکزی با ثبات قوی: PriceCoordinator Durable Object
  if (hasCoordinator) {
    if (!force && hasCur && inMemoryCoordinatorReadAt > 0 && t - inMemoryCoordinatorReadAt < COORDINATOR_READ_TTL_S) {
      return inMemoryPrices;
    }
    if (!force && inMemoryPricesDoPromise) {
      return inMemoryPricesDoPromise;
    }
  } else {
    if (!force && hasCur && inMemoryPricesLoadedAt > 0 && t - inMemoryPricesLoadedAt < Math.min(freshnessS, 15)) {
      return inMemoryPrices;
    }
    if (!force && !opts.skipKvRead && inMemoryPricesKvPromise) {
      return inMemoryPricesKvPromise;
    }
  }

  const runRead = async () => {
    if (hasCoordinator) {
      inMemoryCoordinatorReadAt = nowS();
      try {
        const stub = getPriceCoordinatorStub(env);
        const coordRes = await stub.fetch('https://price-coordinator.internal/snapshot', { method: 'GET' });
        if (coordRes && coordRes.ok) {
          const body = await coordRes.json();
          if (Number.isFinite(Number(body?.cacheVersion))) {
            syncIsolateCacheVersion(body.cacheVersion, nowS());
          }
          if (body && body.snapshot && body.snapshot.items && Object.keys(body.snapshot.items).length > 0) {
            syncIsolateSnapshot(body.snapshot);
            return inMemoryPrices;
          }
        }
      } catch {}
    }

    // ۲. مخزن مشترک پشتیبان: Cloudflare KV یا جدول kv در D1 (بدون هیچ درخواست خارجی)
    const curAfterDo = Boolean(inMemoryPrices && inMemoryPrices.items && Object.keys(inMemoryPrices.items).length > 0);
    const curT = nowS();
    const kvRefreshNeeded = !inMemoryKvLoaded || force || !curAfterDo || curT - inMemoryKvLoadedAt >= Math.min(freshnessS, 30);
    if (!opts.skipKvRead && kvRefreshNeeded) {
      inMemoryKvLoaded = true;
      inMemoryKvLoadedAt = curT;
      if (hasPricesKv(env)) {
        const snap = await readPricesKvSnapshot(env);
        if (snap) {
          syncIsolateSnapshot(snap);
          lastKvSnapshotSig = computeSnapshotSignature(snap.items, snap.lastHistory);
        }
      } else if (env && env.DB) {
        try {
          const row = await kvGet(env, KV_SNAPSHOT_KEY);
          if (row && row.v) {
            const parsed = JSON.parse(row.v);
            if (parsed && parsed.items && Object.keys(parsed.items).length > 0) {
              if (!parsed.checkedAt) parsed.checkedAt = parsed.updatedAt || row.updated_at || 0;
              syncIsolateSnapshot(parsed);
            }
          }
        } catch {}
      }
    }

    return inMemoryPrices || emptyCanonicalSnapshot();
  };

  if (force) {
    return runRead();
  }
  if (hasCoordinator) {
    inMemoryPricesDoPromise = runRead().finally(() => {
      inMemoryPricesDoPromise = null;
    });
    return inMemoryPricesDoPromise;
  }
  if (!opts.skipKvRead) {
    inMemoryPricesKvPromise = runRead().finally(() => {
      inMemoryPricesKvPromise = null;
    });
    return inMemoryPricesKvPromise;
  }
  return runRead();
};

export function publicPrices(p, env = null, nowOverride = null) {
  const t = Number.isFinite(nowOverride) ? Math.floor(nowOverride) : nowS();
  const normalized = normalizeSnapshotMeta(p);
  const items = {};
  const checkedAt = normalized.checkedAt;
  const updatedAt = normalized.updatedAt;
  const marketOpen = isTehranMarketOpen(t);
  for (const [id, i] of Object.entries(normalized.items || {})) {
    if (!i || !(Number(i.price) > 0)) continue;
    if (i.crypto && id !== 'usdt' && i.unit !== 'USDT') continue;
    const sourceTimestamp = Number(i.sourceTimestamp) > 0 ? Number(i.sourceTimestamp) : null;
    const receivedAt = Number(i.receivedAt) > 0 ? Number(i.receivedAt) : Number(i.t) > 0 ? Number(i.t) : checkedAt;
    const effectiveUpdatedAt = sourceTimestamp || (Number(i.t) > 0 ? Number(i.t) : receivedAt);
    const itemStale = isPriceItemStale(i, id, t);
    items[id] = {
      price: i.price,
      change: i.change,
      updatedAt: effectiveUpdatedAt,
      sourceTimestamp,
      receivedAt,
      checkedAt: Number(i.checkedAt) > 0 ? Number(i.checkedAt) : checkedAt,
      stale: itemStale,
      estimated: false,
      currency: i.unit || 'UNKNOWN',
      ...(i.displayUnit ? { displayUnit: i.displayUnit } : {}),
      ...(i.specUnitFa ? { specUnitFa: i.specUnitFa } : {}),
      ...(Number.isFinite(i.unitSize) && i.unitSize !== 1 ? { unitSize: i.unitSize } : {}),
      ...(i.icon ? { icon: i.icon } : {}),
      source: i.src || i.source || null,
      priceType: i.priceType || 'last',
      ...(i.method ? { method: i.method } : {}),
      ...(i.fallbackReason ? { fallbackReason: i.fallbackReason } : {}),
      ...(Number.isFinite(i.lastValidTablooAt) && i.lastValidTablooAt > 0 ? { lastValidTablooAt: i.lastValidTablooAt } : {}),
      ...(Number.isFinite(i.lastSwitchAt) && i.lastSwitchAt > 0 ? { lastSwitchAt: i.lastSwitchAt } : {}),
      ...(i.switchReason ? { switchReason: i.switchReason } : {}),
      ...(Number.isFinite(i.spreadPct) ? { spreadPct: i.spreadPct } : {}),
      ...(Number.isFinite(i.sourcesCount) ? { sourcesCount: i.sourcesCount } : {}),
      ...(Number.isFinite(i.dayHigh) && i.dayHigh > 0 ? { dayHigh: i.dayHigh } : {}),
      ...(Number.isFinite(i.dayLow) && i.dayLow > 0 ? { dayLow: i.dayLow } : {}),
      ...(Number.isFinite(i.dayOpen) && i.dayOpen > 0 ? { dayOpen: i.dayOpen } : {}),
      ...(Number.isFinite(i.prevClose) && i.prevClose > 0 ? { prevClose: i.prevClose } : {}),
      ...(i.bubble && Number.isFinite(Number(i.bubble.value)) ? { bubble: i.bubble } : {}),
      ...(i.crypto
        ? { kind: 'crypto', name: i.name, symbol: i.sym, volume: i.vol || 0, pair: i.pair }
        : i.kind === 'domestic'
          ? { kind: 'domestic', name: i.name, symbol: i.sym, cat: i.cat, marketOpen }
          : {})
    };
  }
  const itemCount = Object.keys(items).length;
  const staleAfterSec = getSnapshotStaleS(env);
  const ageSec = itemCount > 0 && checkedAt > 0 ? Math.max(0, t - checkedAt) : null;
  const snapshotStatus = itemCount === 0 ? 'empty' : ageSec === null || ageSec > staleAfterSec ? 'stale' : 'fresh';
  const stale = snapshotStatus !== 'fresh';
  const unavailable = itemCount === 0;
  return {
    ok: true,
    version: KV_SNAPSHOT_VERSION,
    snapshotId: itemCount > 0 ? normalized.snapshotId : null,
    snapshotSeq: itemCount > 0 ? normalized.snapshotSeq : 0,
    updatedAt: itemCount > 0 ? updatedAt : 0,
    checkedAt: itemCount > 0 ? checkedAt : 0,
    ageSec,
    stale,
    staleAfterSec,
    snapshotStatus,
    unavailable,
    ...(unavailable ? { reason: 'no_snapshot_yet' } : {}),
    source: 'server-snapshot',
    marketOpen,
    sparksSnapshotId: inMemorySparks?.snapshotId || null,
    sparksUpdatedAt: Number(inMemorySparks?.updatedAt || inMemorySparks?.checkedAt || 0),
    items,
    feeds: normalized.feeds || {}
  };
}

// ذخیره کنترل‌شده تاریخچه کوتاه‌مدت (۱ ساعت و ۲۴ ساعت) دارایی‌های داخلی و تتر در جدول price_history_v2 دیتابیس D1
export async function recordD1DomesticHistory(env, items, now = nowS(), forceCron = false) {
  const histDb = resolveHistoryAndOpsDbs(env).historyDb;
  if (!env || !histDb || !items) return 0;
  const prevWriteTime = getLastD1HistoryWriteTime();
  // جلوگیری از نوشتن تکراری خارج از بازه ۵ دقیقه‌ای کران
  if (!forceCron && prevWriteTime > 0 && now - prevWriteTime < 260) {
    return 0;
  }
  setLastD1HistoryWriteTime(now);
  const lastD1RecordedMap = getLastD1RecordedMap();

  try {
    // ۱. ابتدا بازیابی آخرین نقاط ثبت‌شده از حافظه و KV Snapshot برای حذف کامل ۲۷ کوئری Cold Start از D1
    if (inMemoryPrices) {
      hydrateLastHistoryFromSnapshot(inMemoryPrices);
    }
    if (lastD1RecordedMap.size === 0 && !inMemoryKvLoaded && hasPricesKv(env)) {
      try {
        const snap = await readPricesKvSnapshot(env);
        if (snap && !inMemoryPrices) {
          inMemoryPrices = snap;
          inMemoryPricesTime = snap.checkedAt || snap.updatedAt || 0;
          inMemoryKvLoaded = true;
        }
      } catch {}
    }

    // ۲. فقط برای دارایی‌هایی که در KV Snapshot نیز سابقهٔ ثبت‌شده ندارند و در items فعلی قیمت معتبر دارند، با PK از D1 استعلام بگیر
    const missingIds = D1_HISTORY_ASSET_IDS.filter(
      (id) => !lastD1RecordedMap.has(id) && items[id] && Number(items[id].price) > 0
    );
    let useSrcCol = null;
    if (missingIds.length > 0) {
      useSrcCol = await hasPriceHistorySrcColumn(env, histDb);
      try {
        const sqlSelect = useSrcCol
          ? 'SELECT asset_id,t,price,src FROM price_history_v2 WHERE asset_id=? ORDER BY t DESC LIMIT 1'
          : 'SELECT asset_id,t,price FROM price_history_v2 WHERE asset_id=? ORDER BY t DESC LIMIT 1';
        const batchRes = await histDb.batch(missingIds.map((id) => histDb.prepare(sqlSelect).bind(id)));
        for (const res of batchRes || []) {
          const r = res && res.results && res.results[0];
          if (r && r.asset_id && Number(r.price) > 0) {
            lastD1RecordedMap.set(r.asset_id, {
              price: Number(r.price),
              t: Number(r.t),
              src: normalizeHistorySourceTag(r.src)
            });
          }
        }
      } catch {}
    }

    const pendingRecorded = [];
    for (const id of D1_HISTORY_ASSET_IDS) {
      const it = items[id];
      if (!it || !(Number(it.price) > 0)) continue;
      if (isPriceItemStale(it, id, now)) continue;
      const price = preservePricePrecision(it.price);
      if (!(price > 0)) continue;
      const srcTag = normalizeHistorySourceTag(it.src);
      const srcTs = Number(it.sourceTimestamp) > 0 ? Math.floor(Number(it.sourceTimestamp)) : 0;
      const itemT = Number(it.t) > 1500000000 ? Math.floor(Number(it.t)) : 0;
      // هرگز قیمت قدیمی یا بدون تغییر را با زمان فعلی (now) ثبت نکن؛ زمان معتبر منبع یا t واقعی داده حفظ می‌شود
      const effectiveTs = srcTs > 0 ? srcTs : itemT > 0 ? itemT : now;
      const prev = lastD1RecordedMap.get(id);
      const prevSrc = normalizeHistorySourceTag(prev?.src);
      const sameSource = Boolean(prev && ((srcTag && prevSrc && srcTag === prevSrc) || (!srcTag && !prevSrc)));
      // جلوگیری از عقب رفتن آخرین زمان ثبت‌شده و داده‌های زنده هنگام دریافت داده قدیمی‌تر از همان منبع
      if (prev && sameSource && effectiveTs < prev.t) {
        continue;
      }
      const priceChanged = !prev || prev.price !== price;
      const sourceChanged = Boolean(prev && srcTag && prev.src && prev.src !== srcTag && effectiveTs > prev.t);
      const hasNewerTimestampHeartbeat = Boolean(
        prev && effectiveTs > prev.t && effectiveTs - prev.t >= 900 && now - effectiveTs <= 900
      );
      if (priceChanged || sourceChanged || hasNewerTimestampHeartbeat) {
        pendingRecorded.push({ id, price, t: effectiveTs, src: srcTag });
      }
    }

    const stmts = [];
    let batchRes = [];
    if (pendingRecorded.length > 0) {
      if (useSrcCol === null) useSrcCol = await hasPriceHistorySrcColumn(env, histDb);
      for (const rec of pendingRecorded) {
        if (useSrcCol) {
          stmts.push(
            histDb
              .prepare('INSERT OR IGNORE INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)')
              .bind(rec.id, rec.t, rec.price, rec.src)
          );
        } else {
          stmts.push(
            histDb
              .prepare('INSERT OR IGNORE INTO price_history_v2 (asset_id, t, price) VALUES (?, ?, ?)')
              .bind(rec.id, rec.t, rec.price)
          );
        }
      }
      batchRes = await histDb.batch(stmts);
    }

    const prevRecordedD1TsMap = getPrevRecordedD1TsMap();
    const newlyDirty = {};
    for (let i = 0; i < pendingRecorded.length; i++) {
      const rec = pendingRecorded[i];
      const res = Array.isArray(batchRes) ? batchRes[i] : null;
      const inserted = !res || !res.meta || res.meta.changes === undefined || Number(res.meta.changes) > 0;
      const prevEntry = lastD1RecordedMap.get(rec.id);
      if (prevEntry && prevEntry.t > 0) {
        if (rec.t > prevEntry.t) {
          prevRecordedD1TsMap.set(rec.id, prevEntry.t);
          lastD1RecordedMap.set(rec.id, { price: rec.price, t: rec.t, src: rec.src });
        } else if (inserted) {
          // هرگز lastD1RecordedMap را به عقب برنگردان؛ فقط این دارایی را برای بازیابی نقطه دیرهنگام علامت‌گذاری کن
          markSparksDirtySince(rec.id, rec.t);
          if (!newlyDirty[rec.id] || rec.t < newlyDirty[rec.id]) {
            newlyDirty[rec.id] = rec.t;
          }
        }
      } else {
        lastD1RecordedMap.set(rec.id, { price: rec.price, t: rec.t, src: rec.src });
      }
    }
    if (Object.keys(newlyDirty).length > 0) {
      await syncDirtySparksToCoordinator(env, newlyDirty);
    }
    if (inMemoryPrices && (pendingRecorded.length > 0 || missingIds.length > 0)) {
      inMemoryPrices.lastHistory = serializeLastHistoryMap(inMemoryPrices.lastHistory);
      const dirtySparksSince = serializeDirtySparksSinceMap();
      if (Object.keys(dirtySparksSince).length > 0) {
        inMemoryPrices.dirtySparksSince = dirtySparksSince;
      }
    }
    return stmts.length;
  } catch (e) {
    setLastD1HistoryWriteTime(prevWriteTime);
    console.error('recordD1DomesticHistory error:', e?.message);
    return 0;
  }
}
