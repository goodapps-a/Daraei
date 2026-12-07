// Preview background price refresh scheduler with explicit start/stop lifecycle handle
import { updateAllPrices } from './market/refresh.ts';
import type { PreviewContext } from './types.ts';

export interface SchedulerHandle {
  stop: () => void;
  isRunning: () => boolean;
}

export function startPriceRefreshScheduler(
  ctx: PreviewContext,
  opts: {
    refreshFn?: (ctx: PreviewContext, force?: boolean) => Promise<any>;
    intervalMs?: number;
    initialDelayMs?: number;
  } = {}
): SchedulerHandle {
  const runRefresh = opts.refreshFn || updateAllPrices;
  const intervalMs = opts.intervalMs ?? ctx.config.priceFreshnessSec * 1000;
  const initialDelayMs = opts.initialDelayMs ?? 200;

  let stopped = false;

  const intervalId = setInterval(() => {
    if (stopped) return;
    runRefresh(ctx, false).catch((err) => console.error('Scheduled price refresh error:', err));
  }, intervalMs);

  const timeoutId = setTimeout(() => {
    if (stopped) return;
    runRefresh(ctx, true).catch((err) => console.error('Initial price refresh error:', err));
  }, initialDelayMs);

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(intervalId);
      clearTimeout(timeoutId);
    },
    isRunning() {
      return !stopped;
    }
  };
}
