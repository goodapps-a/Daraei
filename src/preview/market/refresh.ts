// Preview market price refresh engine (domestic, Tether, and crypto feeds) backed by src/shared/providers
import {
  KV_SNAPSHOT_VERSION,
  pruneStaleCryptoItems,
  buildPriceItemRecord
} from '../../shared/market/index.js';
import {
  fetchBonbastData as sharedFetchBonbastData,
  fetchCryptoTickersWithFallback,
  fetchDomesticAndTetherBatch,
  createTetherWsMonitor
} from '../../shared/providers/index.js';
import { upsertDomesticIntradayTick } from '../../shared/history/index.js';
import { listPublicPricedCatalogAssets, syncTablooCatalogAndPrices } from '../../shared/catalog/service.js';
import { savePricesCacheToDisk, flushIntradayHistoryToDisk } from '../storage/local-store.ts';
import { evaluateAllStoredAlerts } from '../services/alerts.ts';
import { getPreviewCatalogEnv } from '../services/catalog-store.ts';
import { getDomesticPrevCloses } from './history.ts';
import { updateServerSparks, scheduleRemainingServerSparksWarmup } from './sparks.ts';
import type { PreviewContext } from '../types.ts';

let tablooSyncPromise: Promise<any> | null = null;
function ensureTablooSyncedInPreview(catalogEnv: any, nowSec: number): Promise<any> {
  if (tablooSyncPromise) return tablooSyncPromise;
  tablooSyncPromise = syncTablooCatalogAndPrices(catalogEnv, {
    force: false,
    nowSec,
    includeHistoryIndex: false
  })
    .catch(() => null)
    .finally(() => {
      tablooSyncPromise = null;
    });
  return tablooSyncPromise;
}

function ensureTetherWsMonitor(ctx: PreviewContext) {
  if (!ctx.tetherWsMonitor) {
    ctx.tetherWsMonitor = createTetherWsMonitor({});
  }
  const wsFeed = (ctx.systemFeeds || []).find((f) => f.id === 'f_nobitex_ws');
  const shouldRun = Boolean(wsFeed && wsFeed.status === 'active');
  if (shouldRun) {
    if (!ctx.tetherWsMonitor.getStatus?.().running) {
      ctx.tetherWsMonitor.start?.();
    }
  } else if (ctx.tetherWsMonitor.getStatus?.().running) {
    ctx.tetherWsMonitor.stop?.();
  }
  return { monitor: ctx.tetherWsMonitor, shouldRun };
}

export function recordDomesticTick(
  ctx: PreviewContext,
  id: string,
  ts: number,
  price: number,
  src = ''
) {
  upsertDomesticIntradayTick(ctx.domesticIntradayTicks, id, ts, price, src, {
    minTs: 1500000000,
    retentionSec: 7 * 86400,
    maxLen: 2500,
    trimTo: 2400,
    pruneBeforeInsert: true
  });
}

export async function fetchBonbastData(nowSec = Math.floor(Date.now() / 1000)) {
  return sharedFetchBonbastData({ nowSec });
}

export async function updateAllPrices(ctx: PreviewContext, _force = false) {
  if (ctx.isFetching) return ctx.cachedPrices;
  ctx.isFetching = true;
  const now = Math.floor(Date.now() / 1000);

  try {
    const items: Record<string, any> = { ...ctx.cachedPrices.items };
    const feeds: Record<string, any> = { ...ctx.cachedPrices.feeds };
    let freshCount = 0;

    const put = (
      id: string,
      price: number,
      change: number | null,
      src: string,
      sourceTimestamp: number | null,
      unit = 'IRT',
      extra: any = {}
    ): boolean => {
      const built = buildPriceItemRecord({
        price,
        change,
        src,
        sourceTimestamp,
        unit,
        extra,
        oldItem: items[id],
        nowSec: now
      });
      if (!built) return false;
      const effectiveT = built.effectiveT;
      items[id] = built.record;
      if (unit === 'IRT') recordDomesticTick(ctx, id, effectiveT, price, src);
      freshCount++;
      return true;
    };

    // 1. Independent Tether (Nobitex WS primary -> REST fallbacks) & Per-Asset Domestic Rates (Tabloo 6h primary -> backups)
    const domesticTask = async () => {
      const { monitor, shouldRun } = ensureTetherWsMonitor(ctx);
      const tetherWsTick = shouldRun ? monitor.getFreshTick?.(now) || null : null;

      const {
        tetherResult,
        domesticRecords,
        resolvedDomesticIds,
        sourcesSummary,
        fallbackReasons,
        tablooLatestCount,
        tablooPublishedTs
      } = await fetchDomesticAndTetherBatch({
        fetchJson: ctx.fetchJSON,
        fetchBonbast: (nowSec: number) => fetchBonbastData(nowSec),
        getPrevCloses: () => getDomesticPrevCloses(ctx),
        systemFeeds: ctx.systemFeeds,
        prevItems: ctx.cachedPrices.items,
        nowSec: now,
        tetherWsTick
      });

      let usdtResolved = false;
      let usdtSourceUsed: string | null = null;
      if (tetherResult.ok && tetherResult.record) {
        const rec = tetherResult.record;
        if (put(rec.id, rec.price, rec.change, rec.src, rec.sourceTimestamp, rec.unit, rec.extra)) {
          usdtResolved = true;
          usdtSourceUsed = tetherResult.source;
        }
      }
      monitor.setFallbackInfo?.({
        effectiveSource: usdtSourceUsed || feeds.tether?.source || null,
        usedFallback: Boolean(tetherResult.usedFallback),
        fallbackReason: tetherResult.fallbackReason || null
      });
      const wsStatus = monitor.getStatus?.(now) || null;
      feeds.tether = {
        ok: usdtResolved,
        checkedAt: now,
        source: usdtSourceUsed || feeds.tether?.source || null,
        usedFallback: Boolean(tetherResult.usedFallback),
        fallbackReason: tetherResult.fallbackReason || null,
        transport: ('transport' in tetherResult && tetherResult.transport) ? tetherResult.transport : (usdtSourceUsed === 'nobitex_ws' ? 'wss' : 'rest')
      };
      if (wsStatus) {
        feeds.tetherWs = wsStatus;
      }

      const persistedDomesticIds = new Set<string>();
      for (const rec of domesticRecords) {
        if (put(rec.id, rec.price, rec.change, rec.src, rec.sourceTimestamp, rec.unit, rec.extra)) {
          persistedDomesticIds.add(rec.id);
        }
      }

      if (persistedDomesticIds.size > 0 && resolvedDomesticIds.size > 0) {
        const primarySrc =
          Object.entries(sourcesSummary).sort((a, b) => Number(b[1]) - Number(a[1]))[0]?.[0] || 'multi';
        feeds.domestic = {
          ok: true,
          checkedAt: now,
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
          checkedAt: now,
          error: 'no_fresh_domestic_source',
          fallback: 'cached_values_preserved',
          tablooLatestCount: Number(tablooLatestCount || 0)
        };
      }

      // Sync due Tabloo catalog assets automatically (coalesced, 30m gated) and bake public non-crypto assets into storefront snapshot
      try {
        const catalogEnv = await getPreviewCatalogEnv(ctx);
        try {
          await ensureTablooSyncedInPreview(catalogEnv, now);
        } catch {}
        const pubAssets = await listPublicPricedCatalogAssets(catalogEnv);
        for (const pa of pubAssets) {
          if (!pa || !(pa.price > 0) || pa.categoryId === 'crypto') continue;
          // Preserve fresher live domestic/tether entry if already resolved in this pass
          if (persistedDomesticIds.has(pa.id) || (pa.id === 'usdt' && usdtResolved)) {
            if (items[pa.id]) {
              items[pa.id].cat = pa.categoryId;
              items[pa.id].displayUnit = pa.displayUnit || '';
              if (pa.nameFa) items[pa.id].name = pa.nameFa;
              if (pa.symbol) items[pa.id].sym = pa.symbol;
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
            displayUnit: pa.displayUnit || '',
            specUnitFa: pa.specUnitFa || '',
            unitSize: pa.unitSize,
            icon: pa.icon || undefined
          });
        }
      } catch {}
    };

    // 2. Crypto Rates according to active feeds and prioritized order
    const cryptoTask = async () => {
      const res = await fetchCryptoTickersWithFallback({
        sources: ctx.exchangeSources,
        systemFeeds: ctx.systemFeeds,
        cap: 450,
        requireUnicodeAlnumBase: false,
        maxErrorLen: 200,
        maxJoinedErrorLen: 1000
      });
      if (res.ok) {
        const freshCryptoIds = new Set<string>();
        for (const x of res.rows) {
          const base = String(x.base);
          const id = base.toLowerCase();
          freshCryptoIds.add(id);
          const srcTs =
            Number.isFinite(x.ts) && x.ts > 1500000000 && x.ts <= now + 300 ? Math.floor(x.ts) : null;
          put(
            id,
            x.last,
            x.open > 0 ? (x.last / x.open - 1) * 100 : null,
            String(res.source || ''),
            srcTs,
            'USDT',
            {
              crypto: 1,
              name: ctx.assets[id] || base,
              sym: base,
              pair: x.pair,
              vol: x.vol || 0,
              priceType: 'last'
            }
          );
        }
        pruneStaleCryptoItems(items, freshCryptoIds);
        feeds.crypto = { ok: true, checkedAt: now, count: res.rows.length, source: res.source };
        return;
      }
      feeds.crypto = { ok: false, checkedAt: now, error: res.error };
    };

    await Promise.allSettled([domesticTask(), cryptoTask()]);

    const prevHadItems = Object.keys(ctx.cachedPrices.items || {}).length > 0;
    const prevSeq = Number(ctx.cachedPrices.snapshotSeq) || (prevHadItems ? 1 : 0);
    const nextSeq = freshCount > 0 ? prevSeq + 1 : prevSeq;
    const nextUpdatedAt = freshCount > 0 ? now : ctx.cachedPrices.updatedAt || 0;
    const nextCheckedAt = freshCount > 0 ? now : ctx.cachedPrices.checkedAt || 0;
    const nextSnapshotId =
      freshCount > 0
        ? `snap_${nextCheckedAt}_${nextSeq}`
        : prevHadItems
          ? ctx.cachedPrices.snapshotId || `snap_${nextCheckedAt}_${prevSeq}`
          : null;

    ctx.cachedPrices = {
      version: KV_SNAPSHOT_VERSION,
      snapshotId: nextSnapshotId,
      snapshotSeq: nextSeq,
      updatedAt: nextUpdatedAt,
      checkedAt: nextCheckedAt,
      items,
      feeds
    };
    if (freshCount > 0) {
      ctx.lastFetchTime = now;
    }

    if (freshCount > 0) {
      try {
        await updateServerSparks(ctx, ctx.cachedPrices.items, now, 48);
      } catch (e) {
        console.warn('Failed to update server sparklines:', e);
      }
      scheduleRemainingServerSparksWarmup(ctx);
      savePricesCacheToDisk(ctx);
      flushIntradayHistoryToDisk(ctx, now);
      evaluateAllStoredAlerts(ctx);
    }
  } catch (err: any) {
    console.error('Error updating prices:', err);
  } finally {
    ctx.isFetching = false;
  }
  return ctx.cachedPrices;
}
