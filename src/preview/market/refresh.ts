// Preview market price refresh engine (domestic, Tether, and crypto feeds) backed by src/shared/providers
import {
  KV_SNAPSHOT_VERSION,
  pruneStaleCryptoItems,
  buildPriceItemRecord
} from '../../shared/market/index.js';
import {
  fetchBonbastData as sharedFetchBonbastData,
  fetchCryptoTickersWithFallback,
  fetchDomesticAndTetherBatch
} from '../../shared/providers/index.js';
import { upsertDomesticIntradayTick } from '../../shared/history/index.js';
import { savePricesCacheToDisk, flushIntradayHistoryToDisk } from '../storage/local-store.ts';
import { evaluateAllStoredAlerts } from '../services/alerts.ts';
import { getDomesticPrevCloses } from './history.ts';
import { updateServerSparks, scheduleRemainingServerSparksWarmup } from './sparks.ts';
import type { PreviewContext } from '../types.ts';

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

    // 1. Independent Tether & Per-Asset Domestic Rates (NerkhAra -> Bonbast -> IranMarket -> Nerkhsanj -> PersianToolbox)
    const domesticTask = async () => {
      const { tetherResult, domesticRecords, resolvedDomesticIds, sourcesSummary } =
        await fetchDomesticAndTetherBatch({
          fetchJson: ctx.fetchJSON,
          fetchBonbast: (nowSec: number) => fetchBonbastData(nowSec),
          getPrevCloses: () => getDomesticPrevCloses(ctx),
          systemFeeds: ctx.systemFeeds,
          prevItems: ctx.cachedPrices.items,
          nowSec: now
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
      feeds.tether = { ok: usdtResolved, checkedAt: now, source: usdtSourceUsed || feeds.tether?.source || null };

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
          sources: sourcesSummary
        };
      } else {
        feeds.domestic = {
          ok: false,
          checkedAt: now,
          error: 'no_fresh_domestic_source',
          fallback: 'cached_values_preserved'
        };
      }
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
