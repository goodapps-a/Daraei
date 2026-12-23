// Worker market price refresh pipeline, exchange source wiring, and server-scheduled coordination
import {
  KV_SNAPSHOT_VERSION,
  domesticTime as sharedDomesticTime,
  pruneStaleCryptoItems,
  parseDomesticPrevClosesFromArchiveText,
  buildPriceItemRecord
} from '../../shared/market/index.js';
import {
  createFetchJson,
  fetchBonbastData,
  createExchangeSources,
  fetchCryptoTickersWithFallback,
  fetchDomesticAndTetherBatch
} from '../../shared/providers/index.js';
import { listPublicPricedCatalogAssets } from '../../shared/catalog/service.js';
import { nowS, IN_FLIGHT_WAIT_MS, isInFlightStateActive, waitForCoordinationState } from '../http.js';
import { getSystemFeeds, hasPricesKv } from '../services/settings.js';
import { checkAlerts } from '../services/alerts.js';
import { recordDomesticTick, serializeLastHistoryMap } from './d1-history.js';
import {
  ASSETS,
  emptyCanonicalSnapshot,
  normalizeSnapshotMeta,
  hasPriceCoordinator,
  getPriceCoordinatorStub,
  syncIsolateSnapshot,
  setIsolatePricesSnapshot,
  getIsolatePricesSnapshot,
  getPrices,
  writePricesKvSnapshot,
  recordD1DomesticHistory
} from './snapshots.js';

export const BINANCE = 'https://data-api.binance.vision/api/v3';

export const fetchJSON = createFetchJson({
  defaultHeaders: {
    accept: 'application/json',
    'cache-control': 'no-cache',
    'user-agent': 'Darayi/1.0 (personal portfolio app)'
  },
  defaultTimeoutSec: 8,
  buildInit: (init, cfOpts) => {
    if (cfOpts) init.cf = cfOpts;
  }
});

export function domesticTime(j, now = Date.now()) {
  return sharedDomesticTime(j, now);
}

// منابع صرافی‌ها: کوکوین، اوکی‌ایکس (با صفحه‌بندی کامل ۳۶۵ روزه)، گیت و بایننس
export const SOURCES = createExchangeSources({
  fetchJson: fetchJSON,
  nowSec: nowS,
  timeouts: {
    kucoinTicker: 7,
    kucoinKline: 4,
    okxTicker: 6,
    okxKline: 4,
    gateTicker: 7,
    gateKline: 4,
    binance: 3
  },
  binanceHosts: [BINANCE, 'https://api.binance.com/api/v3'],
  breakOnBinance403: true
});

let domesticPrevCloseCache = null;
let domesticPrevCloseTime = 0;
let inMemoryRefreshLock = 0;
let inFlightRefreshJob = null;
let inMemoryRefreshFailureAt = 0;

export function resetRefreshState() {
  domesticPrevCloseCache = null;
  domesticPrevCloseTime = 0;
  inMemoryRefreshLock = 0;
  inFlightRefreshJob = null;
  inMemoryRefreshFailureAt = 0;
}

export async function getDomesticPrevCloses() {
  const now = nowS();
  if (domesticPrevCloseCache && now - domesticPrevCloseTime < 1800) {
    return domesticPrevCloseCache;
  }
  try {
    const r = await fetch('https://nerkh.jahankhahan.shop/data/rates.json', {
      headers: { accept: 'application/json', 'user-agent': 'Darayi/1.0' },
      signal: AbortSignal.timeout(7000),
      cf: { cacheTtl: 1800, cacheEverything: true }
    });
    if (!r.ok) return domesticPrevCloseCache || {};
    const text = await r.text();
    const map = parseDomesticPrevClosesFromArchiveText(text);
    if (Object.keys(map).length) {
      domesticPrevCloseCache = map;
      domesticPrevCloseTime = now;
    }
    return map;
  } catch {
    return domesticPrevCloseCache || {};
  }
}

export async function refreshPricesLocal(env, force = false, skipSideEffects = false, ctx = null, seedSnapshot = null) {
  if (isInFlightStateActive(inFlightRefreshJob)) {
    const activeState = inFlightRefreshJob;
    const settled = await waitForCoordinationState(() => activeState, IN_FLIGHT_WAIT_MS);
    const currentSnap = getIsolatePricesSnapshot();
    if (settled?.done && settled.result) {
      return {
        items: { ...(settled.result.items || {}) },
        updated: [...(settled.result.updated || [])],
        snapshot: settled.result.snapshot || currentSnap,
        coalesced: true
      };
    }
    if (currentSnap?.items && Object.keys(currentSnap.items).length) {
      return { items: { ...currentSnap.items }, updated: [], snapshot: currentSnap, busy: true };
    }
  }
  if (inFlightRefreshJob && !isInFlightStateActive(inFlightRefreshJob)) {
    inFlightRefreshJob = null;
  }

  const t = nowS();
  const jobState = { startedAt: Date.now(), done: false, result: null };
  inFlightRefreshJob = jobState;
  try {
    const current =
      seedSnapshot && seedSnapshot.items && Object.keys(seedSnapshot.items).length
        ? syncIsolateSnapshot(seedSnapshot)
        : await getPrices(env, { skipCoordinator: true });
    const hasCryptoNow = Object.values(current.items || {}).some((i) => i.crypto && i.unit === 'USDT');
    if (!force && hasCryptoNow && t - inMemoryRefreshLock < 14) {
      const busyOutcome = { items: current.items || {}, updated: [], snapshot: current, busy: true };
      jobState.result = busyOutcome;
      jobState.done = true;
      return busyOutcome;
    }
    if (!force && hasCryptoNow && inMemoryRefreshFailureAt > 0 && t - inMemoryRefreshFailureAt < 15) {
      const failCooldownOutcome = { items: current.items || {}, updated: [], snapshot: current, failureCooldown: true };
      jobState.result = failCooldownOutcome;
      jobState.done = true;
      return failCooldownOutcome;
    }
    inMemoryRefreshLock = t;
    const prev = current;
    const items = { ...prev.items };
    const fresh = new Set();
    const feeds = { ...(prev.feeds || {}) };

    const put = (id, price, change, src, sourceTimestamp, unit = 'IRT', extra = {}) => {
      const built = buildPriceItemRecord({
        price,
        change,
        src,
        sourceTimestamp,
        unit,
        extra,
        oldItem: items[id],
        nowSec: t
      });
      if (!built) return false;
      items[id] = built.record;
      if (unit === 'IRT') recordDomesticTick(id, built.effectiveT, price, src);
      fresh.add(id);
      return true;
    };

    // ۱. دریافت مستقل نرخ تتر به تومان (USDT/IRT) و تصمیم‌گیری مستقل به ازای هر دارایی داخلی
    const domestic = async () => {
      if (!force && t - (feeds.domestic?.checkedAt || 0) < 15 && feeds.domestic?.ok && feeds.tether?.ok) return;

      let sysFeeds = [];
      try {
        sysFeeds = await getSystemFeeds(env, true);
      } catch {}

      const {
        tetherResult,
        domesticRecords,
        resolvedDomesticIds,
        sourcesSummary,
        fallbackReasons,
        tablooLatestCount,
        tablooPublishedTs
      } = await fetchDomesticAndTetherBatch({
        fetchJson: fetchJSON,
        fetchBonbast: (nowSec) => fetchBonbastData({ nowSec }),
        getPrevCloses: getDomesticPrevCloses,
        systemFeeds: sysFeeds,
        prevItems: prev.items,
        nowSec: t
      });

      let usdtResolved = false;
      let usdtSourceUsed = null;
      if (tetherResult.ok && tetherResult.record) {
        const rec = tetherResult.record;
        if (put(rec.id, rec.price, rec.change, rec.src, rec.sourceTimestamp, rec.unit, rec.extra)) {
          usdtResolved = true;
          usdtSourceUsed = tetherResult.source;
        }
      }
      feeds.tether = {
        ok: usdtResolved,
        checkedAt: t,
        source: usdtSourceUsed || feeds.tether?.source || null,
        usedFallback: Boolean(tetherResult.usedFallback),
        fallbackReason: tetherResult.fallbackReason || null,
        transport: tetherResult.transport || (usdtSourceUsed === 'nobitex_ws' ? 'wss_snapshot' : 'rest')
      };

      const persistedDomesticIds = new Set();
      for (const rec of domesticRecords) {
        if (put(rec.id, rec.price, rec.change, rec.src, rec.sourceTimestamp, rec.unit, rec.extra)) {
          persistedDomesticIds.add(rec.id);
        }
      }

      if (persistedDomesticIds.size > 0 && resolvedDomesticIds.size > 0) {
        const primarySrc = Object.entries(sourcesSummary).sort((a, b) => b[1] - a[1])[0]?.[0] || 'multi';
        feeds.domestic = {
          ok: true,
          checkedAt: t,
          count: persistedDomesticIds.size,
          source: primarySrc,
          sources: sourcesSummary,
          fallbackReasons: fallbackReasons || {},
          tablooLatestCount: Number(tablooLatestCount || 0),
          tablooPublishedTs: tablooPublishedTs || null
        };
      } else {
        feeds.domestic = {
          ok: false,
          checkedAt: t,
          error: 'no_fresh_domestic_source',
          fallback: 'cached_values_preserved',
          tablooLatestCount: Number(tablooLatestCount || 0)
        };
      }

      // Bake public non-crypto catalog assets into showcase snapshot inside refresh cycle (zero per-user D1 reads)
      if (env && env.DB) {
        try {
          const pubAssets = await listPublicPricedCatalogAssets(env);
          for (const pa of pubAssets) {
            if (!pa || !(pa.price > 0) || pa.categoryId === 'crypto') continue;
            if (persistedDomesticIds.has(pa.id) || (pa.id === 'usdt' && usdtResolved)) {
              if (items[pa.id]) {
                items[pa.id].cat = pa.categoryId;
                if (pa.displayUnit) items[pa.id].displayUnit = pa.displayUnit;
                if (pa.specUnitFa) items[pa.id].specUnitFa = pa.specUnitFa;
                if (pa.unitSize && pa.unitSize !== 1) items[pa.id].unitSize = pa.unitSize;
              }
              continue;
            }
            put(pa.id, pa.price, null, pa.primarySourceId || 'tabloo', pa.priceTimestamp || null, pa.currency || 'UNKNOWN', {
              kind: 'domestic',
              name: pa.nameFa,
              sym: pa.symbol,
              cat: pa.categoryId,
              displayUnit: pa.displayUnit,
              specUnitFa: pa.specUnitFa || '',
              unitSize: pa.unitSize,
              icon: pa.icon || undefined
            });
          }
        } catch {}
      }
    };

    // ۲. دریافت رمزارزها بر اساس اولویت و وضعیت فعال فیدهای تنظیم‌شده در پنل مدیریت
    const cryptoFeed = async () => {
      if (!force && t - (feeds.crypto?.checkedAt || 0) < 15 && feeds.crypto?.ok && hasCryptoNow) return;
      let sysFeeds = [];
      try {
        sysFeeds = await getSystemFeeds(env, true);
      } catch {}
      const cap = Math.max(50, Number(env && env.MAX_COINS) || 350);
      const res = await fetchCryptoTickersWithFallback({
        sources: SOURCES,
        systemFeeds: sysFeeds,
        cap,
        requireUnicodeAlnumBase: true,
        maxErrorLen: 60,
        maxJoinedErrorLen: 220
      });
      if (res.ok) {
        const freshCryptoIds = new Set();
        for (const x of res.rows) {
          const base = String(x.base);
          const id = base.toLowerCase();
          freshCryptoIds.add(id);
          const srcTs = Number.isFinite(x.ts) && x.ts > 1500000000 && x.ts <= t + 300 ? Math.floor(x.ts) : null;
          put(id, x.last, x.open > 0 ? (x.last / x.open - 1) * 100 : NaN, res.source, srcTs, 'USDT', {
            crypto: 1,
            name: ASSETS[id] || base,
            sym: base,
            pair: x.pair,
            vol: x.vol || 0,
            priceType: 'last'
          });
        }
        pruneStaleCryptoItems(items, freshCryptoIds);
        feeds.crypto = { ok: true, checkedAt: t, count: res.rows.length, source: res.source };
        return;
      }
      feeds.crypto = { ...feeds.crypto, ok: false, checkedAt: t, error: res.error, fallback: 'cached_values_preserved' };
    };

    await Promise.allSettled([domestic(), cryptoFeed()]);

    const hasFreshUpdates = fresh.size > 0;
    if (hasFreshUpdates) {
      inMemoryRefreshFailureAt = 0;
    } else {
      inMemoryRefreshFailureAt = t;
    }

    const prevHadItems = Object.keys(prev.items || {}).length > 0;
    const prevSeq = Number(prev.snapshotSeq) || (prevHadItems ? 1 : 0);
    const nextSeq = hasFreshUpdates ? prevSeq + 1 : prevSeq;
    const nextUpdatedAt = hasFreshUpdates ? t : prev.updatedAt || 0;
    const nextCheckedAt = hasFreshUpdates ? t : prev.checkedAt || 0;
    const nextSnapshotId = hasFreshUpdates
      ? `snap_${nextCheckedAt}_${nextSeq}`
      : prevHadItems
        ? prev.snapshotId || `snap_${nextCheckedAt}_${prevSeq}`
        : null;

    const data = {
      version: KV_SNAPSHOT_VERSION,
      snapshotId: nextSnapshotId,
      snapshotSeq: nextSeq,
      items,
      feeds,
      updatedAt: nextUpdatedAt,
      // تنها زمانی که دادهٔ معتبر تازه دریافت شد checkedAt و snapshotId به‌روز می‌شوند تا آخرین اسنپ‌شات معتبر حفظ شود
      checkedAt: nextCheckedAt,
      lastHistory: serializeLastHistoryMap(prev.lastHistory)
    };
    if (hasFreshUpdates || prevHadItems) {
      setIsolatePricesSnapshot(data, t);
    }

    if (!skipSideEffects && hasFreshUpdates) {
      // ذخیره کنترل‌شده تاریخچه کوتاه‌مدت دارایی‌های داخلی در D1 و سپس Snapshot در KV با آخرین وضعیت تاریخچه
      const sideEffectWork = (async () => {
        if (env && env.DB) {
          try {
            await recordD1DomesticHistory(env, items, t, false);
          } catch {}
          checkAlerts(env, items).catch(() => {});
        }
        if (hasPricesKv(env)) {
          try {
            await writePricesKvSnapshot(env, data, false);
          } catch {}
        }
      })();
      if (ctx && typeof ctx.waitUntil === 'function') {
        try {
          ctx.waitUntil(sideEffectWork);
        } catch {}
      }
    }

    const outcome = { items, updated: [...fresh], snapshot: data };
    jobState.result = outcome;
    jobState.done = true;
    return outcome;
  } catch (err) {
    console.error('refreshPricesLocal failed:', err?.message);
    inMemoryRefreshFailureAt = nowS();
    const curSnap = getIsolatePricesSnapshot();
    const errOutcome = { items: curSnap?.items || {}, updated: [], snapshot: curSnap || null, error: err?.message };
    jobState.result = errOutcome;
    jobState.done = true;
    return errOutcome;
  } finally {
    jobState.done = true;
    if (inFlightRefreshJob === jobState) {
      inFlightRefreshJob = null;
    }
  }
}

export async function refreshPrices(env, force = false, skipSideEffects = false, ctx = null, opts = {}) {
  const fromCron = Boolean(opts && opts.fromCron === true);
  const source = typeof opts?.source === 'string' ? opts.source : fromCron ? 'cron' : '';
  const authorizedServerJob = fromCron || source === 'cron' || source === 'admin';
  if (!authorizedServerJob) {
    const curSnap = getIsolatePricesSnapshot();
    const current = curSnap ? normalizeSnapshotMeta(curSnap) : emptyCanonicalSnapshot();
    return {
      ok: false,
      blocked: true,
      error: 'server_scheduled_only',
      items: current.items || {},
      updated: [],
      snapshot: current
    };
  }

  if (hasPriceCoordinator(env)) {
    try {
      const stub = getPriceCoordinatorStub(env);
      const res = await stub.fetch('https://price-coordinator.internal/refresh', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          force: Boolean(force),
          skipSideEffects: Boolean(skipSideEffects),
          fromCron,
          source: source || 'cron'
        })
      });
      if (res && res.ok) {
        const data = await res.json();
        if (data && data.snapshot && data.snapshot.items && Object.keys(data.snapshot.items).length > 0) {
          syncIsolateSnapshot(data.snapshot);
        }
        const curSnap = getIsolatePricesSnapshot();
        return {
          items: data?.items || data?.snapshot?.items || curSnap?.items || {},
          updated: Array.isArray(data?.updated) ? data.updated : [],
          snapshot: data?.snapshot || curSnap || emptyCanonicalSnapshot(),
          coordinated: true,
          cached: Boolean(data?.cached),
          coalesced: Boolean(data?.coalesced)
        };
      }
    } catch (err) {
      console.error('PriceCoordinator refresh fallback:', err?.message);
    }
  }
  return refreshPricesLocal(env, force, skipSideEffects, ctx);
}
