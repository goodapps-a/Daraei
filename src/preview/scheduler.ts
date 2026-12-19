// Preview background price refresh & showcase chart pre-warming scheduler
import {
  setBoundedMapEntry,
  isPriceItemStale
} from '../shared/market/index.js';
import {
  SHOWCASE_HISTORY_ASSET_IDS,
  buildHistoryMetadata,
  validateHistoryPoints,
  hasSufficientRangeCoverage,
  appendCompatibleUsdtLiveTail,
  isLivePointCompatibleWithChart,
  normalizeHistorySourceTag,
  getStorefrontHistoryTtlSec,
  isPayloadResolutionCurrent
} from '../shared/history/index.js';
import { updateAllPrices } from './market/refresh.ts';
import { archiveHistory, wallexHistory } from './market/history.ts';
import type { PreviewContext } from './types.ts';

export interface SchedulerHandle {
  stop: () => void;
  isRunning: () => boolean;
}

const PREWARM_RANGES = ['1W', '1M', '1Y', '3Y'] as const;
const PREWARM_PRIORITY_IDS = ['usd', 'usdt', 'eur', 'gbp', 'try', 'aed', 'gold18', 'coin', 'halfcoin', 'quartercoin', 'gram'];

async function prewarmShowcaseCharts(ctx: PreviewContext, isStopped: () => boolean): Promise<void> {
  if (isStopped()) return;
  const items = ctx.cachedPrices?.items || {};
  if (!Object.keys(items).length) return;
  const now = Math.floor(Date.now() / 1000);

  const orderedIds = Array.from(new Set([
    ...PREWARM_PRIORITY_IDS,
    ...SHOWCASE_HISTORY_ASSET_IDS.filter((id) => items[id]?.kind === 'domestic' || id === 'usdt')
  ]));

  for (const id of orderedIds) {
    if (isStopped()) return;
    const item = items[id];
    if (!item || !(Number(item.price) > 0)) continue;
    if (item.crypto && id !== 'usdt') continue;

    for (const range of PREWARM_RANGES) {
      if (isStopped()) return;
      const cacheKey = `${id}:${range}`;
      const ttlSec = getStorefrontHistoryTtlSec(range);
      const mem = ctx.historyMemCache.get(cacheKey);
      if (mem && now - mem.at < ttlSec && mem.data?.points?.length >= 2 && isPayloadResolutionCurrent(id, range, mem.data)) {
        continue;
      }

      try {
        const refP = !isPriceItemStale(item, id, now) ? item.price || 0 : 0;
        const liveRefTs = Number(item.sourceTimestamp) > 1500000000
          ? Math.floor(Number(item.sourceTimestamp))
          : Number(item.t) > 1500000000
            ? Math.floor(Number(item.t))
            : 0;

        if (id === 'usdt') {
          let pts = await wallexHistory(ctx, 'USDTTMN', range, refP);
          let srcUsed = 'wallex';
          let archChartSource: string | null = null;
          if (pts.length < 2) {
            const archRes = await archiveHistory(ctx, 'usdt', range, item);
            pts = validateHistoryPoints(archRes.points, range, now, true, refP, false, liveRefTs);
            srcUsed = archRes.source || 'archive';
            archChartSource = archRes.chartSource || null;
          }
          if (pts.length >= 2 && hasSufficientRangeCoverage(pts, range)) {
            const usdtChartSource =
              srcUsed === 'wallex' || srcUsed === 'wallex_cache'
                ? 'wallex'
                : normalizeHistorySourceTag(archChartSource || srcUsed) || null;
            pts = appendCompatibleUsdtLiveTail(pts, {
              chartSource: usdtChartSource,
              liveItem: item,
              refPrice: refP,
              liveRefTs,
              nowSec: now,
              compatibilityCheck: isLivePointCompatibleWithChart
            });
            const meta = buildHistoryMetadata({
              id,
              range,
              source: srcUsed,
              chartSource: usdtChartSource,
              points: pts,
              liveItem: item,
              nowSec: now,
              isDomestic: true
            });
            setBoundedMapEntry(ctx.historyMemCache, cacheKey, { at: now, data: { id, range, currency: 'IRT', ...meta, points: pts } }, 400);
          }
        } else {
          const archRes = await archiveHistory(ctx, id, range, item);
          const points = validateHistoryPoints(archRes.points, range, now, true, refP, false, liveRefTs);
          if (points.length >= 2 && hasSufficientRangeCoverage(points, range)) {
            const meta = buildHistoryMetadata({
              id,
              range,
              source: archRes.source || 'archive',
              chartSource: archRes.chartSource || null,
              points,
              liveItem: item,
              nowSec: now,
              isDomestic: true
            });
            setBoundedMapEntry(ctx.historyMemCache, cacheKey, { at: now, data: { id, range, currency: item?.unit || 'IRT', ...meta, points } }, 400);
          }
        }
      } catch {
        // Keep background warming non-fatal
      }
    }
  }
}

export function startPriceRefreshScheduler(
  ctx: PreviewContext,
  opts: {
    refreshFn?: (ctx: PreviewContext, force?: boolean) => Promise<any>;
    intervalMs?: number;
    initialDelayMs?: number;
    skipPrewarm?: boolean;
  } = {}
): SchedulerHandle {
  const runRefresh = opts.refreshFn || updateAllPrices;
  const intervalMs = opts.intervalMs ?? ctx.config.priceFreshnessSec * 1000;
  const initialDelayMs = opts.initialDelayMs ?? 200;

  let stopped = false;
  let prewarming = false;

  const triggerPrewarm = () => {
    if (stopped || prewarming || opts.skipPrewarm) return;
    prewarming = true;
    prewarmShowcaseCharts(ctx, () => stopped)
      .catch(() => {})
      .finally(() => { prewarming = false; });
  };

  const intervalId = setInterval(() => {
    if (stopped) return;
    runRefresh(ctx, false)
      .then(() => triggerPrewarm())
      .catch((err) => console.error('Scheduled price refresh error:', err));
  }, intervalMs);

  const timeoutId = setTimeout(() => {
    if (stopped) return;
    runRefresh(ctx, true)
      .then(() => triggerPrewarm())
      .catch((err) => console.error('Initial price refresh error:', err));
  }, initialDelayMs);

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(intervalId);
      clearTimeout(timeoutId);
      try { ctx.tetherWsMonitor?.stop?.(); } catch {}
    },
    isRunning() {
      return !stopped;
    }
  };
}
