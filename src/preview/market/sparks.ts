// Preview precomputed sparklines builder & background warmup orchestrator
import { ALL_DOMESTIC_IDS } from '../../shared/market/index.js';
import { formatExchangePair } from '../../shared/history/index.js';
import { SPARK_WINDOW_SEC, buildSparksSnapshot } from '../../shared/sparks/index.js';
import { saveSparksCacheToDisk } from '../storage/local-store.ts';
import { archiveHistory, wallexHistory } from './history.ts';
import type { PreviewContext } from '../types.ts';

export async function updateServerSparks(
  ctx: PreviewContext,
  items: Record<string, any>,
  nowSec: number,
  maxBackfill = 48
) {
  const epochAtStart = ctx.sparksCacheEpoch;
  const prevSparks =
    ctx.cachedSparks && ctx.cachedSparks.sparks && typeof ctx.cachedSparks.sparks === 'object'
      ? ctx.cachedSparks.sparks
      : {};
  if (!items || (!Object.keys(items).length && !Object.keys(prevSparks).length)) {
    return { snapshot: ctx.cachedSparks, remainingCandidates: 0, attempted: 0 };
  }

  const domesticSeriesMap = new Map<string, any>();
  for (const id of ALL_DOMESTIC_IDS) {
    if (id === 'usdt') continue;
    const ticksAll = ctx.domesticIntradayTicks.get(id) || [];
    const ticks24h = ticksAll.filter((p) => p[0] >= nowSec - SPARK_WINDOW_SEC && p[0] <= nowSec + 60);
    if (ticks24h.length >= 2) {
      domesticSeriesMap.set(id, ticks24h);
    } else {
      const ticks7d = ticksAll.filter((p) => p[0] >= nowSec - 7 * 86400 && p[0] <= nowSec + 60);
      if (ticks7d.length >= 2) {
        domesticSeriesMap.set(id, { pts: ticks7d, range: '1W' });
      }
    }
  }
  const ticksUsdt = (ctx.domesticIntradayTicks.get('usdt') || []).filter(
    (p) => p[0] >= nowSec - SPARK_WINDOW_SEC && p[0] <= nowSec + 60
  );
  if (ticksUsdt.length) domesticSeriesMap.set('usdt', ticksUsdt);

  const built = await buildSparksSnapshot({
    prevSnap: ctx.cachedSparks,
    items,
    domesticSeriesMap,
    nowSec,
    options: {
      sparseDomArchiveBackfill: maxBackfill > 0,
      skipSparksBackfill: false,
      maxCryptoBackfill: maxBackfill,
      cryptoConcurrency: 6,
      sortDomByPriority: false
    },
    adapters: {
      shouldAbort: () => ctx.sparksCacheEpoch !== epochAtStart,
      canAttemptBackfill: (key: string, now: number) => now >= (ctx.sparkBackfillCooldownUntil.get(key) || 0),
      onBackfillResult: (key: string, filled: boolean, now: number) => {
        if (filled) ctx.sparkBackfillCooldownUntil.delete(key);
        else ctx.sparkBackfillCooldownUntil.set(key, now + 600);
      },
      fetchDomestic1DArchive: (id: string, item: any) => archiveHistory(ctx, id, '1D', item),
      fetchUsdt1DWallex: (usdtPrice: number) => wallexHistory(ctx, 'USDTTMN', '1D', usdtPrice),
      fetchCrypto1DKlines: async (id: string, item: any) => {
        const preferred = item?.src && ctx.exchangeSources[item.src] ? item.src : 'binance';
        const order = [preferred, ...['binance', 'kucoin', 'okx', 'gate'].filter((x) => x !== preferred)];
        const base = String(item?.sym || id).toUpperCase();
        for (const srcName of order) {
          const src = ctx.exchangeSources[srcName];
          if (!src || typeof src.klines !== 'function') continue;
          const pair = srcName === item?.src && item?.pair ? item.pair : formatExchangePair(srcName, base, item);
          const points = await src.klines(pair, '30m', 48);
          if (Array.isArray(points) && points.length >= 2) {
            return { srcName, points };
          }
        }
        return null;
      }
    }
  });

  if (built.aborted || ctx.sparksCacheEpoch !== epochAtStart) {
    return { snapshot: ctx.cachedSparks, remainingCandidates: 0, attempted: 0 };
  }

  if (!built.changed || !Object.keys(built.snapshot?.sparks || {}).length) {
    return {
      snapshot: ctx.cachedSparks,
      remainingCandidates: built.remainingCandidates,
      attempted: built.attempted
    };
  }

  ctx.cachedSparks = built.snapshot;
  saveSparksCacheToDisk(ctx);
  return {
    snapshot: ctx.cachedSparks,
    remainingCandidates: built.remainingCandidates,
    attempted: built.attempted
  };
}

export function scheduleRemainingServerSparksWarmup(ctx: PreviewContext) {
  if (ctx.isWarmingSparks) return;
  ctx.isWarmingSparks = true;
  (async () => {
    try {
      const startEpoch = ctx.sparksCacheEpoch;
      for (let pass = 0; pass < 12; pass++) {
        await new Promise((r) => setTimeout(r, 300));
        if (ctx.sparksCacheEpoch !== startEpoch) break;
        const items = ctx.cachedPrices?.items;
        if (!items || !Object.keys(items).length) break;
        const res = await updateServerSparks(ctx, items, Math.floor(Date.now() / 1000), 60);
        if (!res || res.attempted === 0 || res.remainingCandidates === 0) break;
      }
    } catch (e) {
      console.warn('Background sparks warmup error:', e);
    } finally {
      ctx.isWarmingSparks = false;
    }
  })();
}
