// Preview historical chart data resolution (domestic intraday/archive, Wallex USDT, and exchange klines)
import { setBoundedMapEntry, parseDomesticPrevClosesFromArchiveText } from '../../shared/market/index.js';
import {
  selectConsistentIntradaySeries,
  isArchiveAnchorCompatible,
  isLivePointCompatibleWithChart,
  resolveArchiveHistory
} from '../../shared/history/index.js';
import { fetchWallexHistory } from '../../shared/providers/index.js';
import type { PreviewContext } from '../types.ts';

export async function getRatesArchiveText(ctx: PreviewContext): Promise<string> {
  const now = Date.now();
  if (ctx.cachedRatesArchiveText && now - ctx.cachedRatesArchiveTime < 1800000) {
    return ctx.cachedRatesArchiveText;
  }
  if (ctx.archiveFetchPromise) {
    return ctx.archiveFetchPromise;
  }
  ctx.archiveFetchPromise = (async () => {
    try {
      const archiveRes = await fetch('https://nerkh.jahankhahan.shop/data/rates.json', {
        headers: { accept: 'application/json', 'user-agent': 'Darayi/1.0' },
        signal: AbortSignal.timeout(12000)
      });
      if (archiveRes.ok) {
        ctx.cachedRatesArchiveText = await archiveRes.text();
        ctx.cachedRatesArchiveTime = Date.now();
        return ctx.cachedRatesArchiveText;
      }
    } catch {
      // Ignore network errors
    } finally {
      ctx.archiveFetchPromise = null;
    }
    return ctx.cachedRatesArchiveText;
  })();
  return ctx.archiveFetchPromise;
}

export async function getDomesticPrevCloses(ctx: PreviewContext): Promise<Record<string, number[]>> {
  const now = Math.floor(Date.now() / 1000);
  if (ctx.domesticPrevCloseCache && now - ctx.domesticPrevCloseTime < 1800) {
    return ctx.domesticPrevCloseCache;
  }
  try {
    const text = await getRatesArchiveText(ctx);
    if (!text) return ctx.domesticPrevCloseCache || {};
    const map = parseDomesticPrevClosesFromArchiveText(text);
    if (Object.keys(map).length) {
      ctx.domesticPrevCloseCache = map;
      ctx.domesticPrevCloseTime = now;
    }
    return map;
  } catch {
    return ctx.domesticPrevCloseCache || {};
  }
}

export async function fetchIranMarketDailyRaw(ctx: PreviewContext, sym: string): Promise<any | null> {
  const now = Math.floor(Date.now() / 1000);
  const hit = ctx.dailyArchiveMemCache.get('im:' + sym);
  if (hit && now - hit.at < 900) return hit.im;
  try {
    const j = await ctx.fetchJSON(`https://iran-market.github.io/data/history/${encodeURIComponent(sym)}.json`, 7);
    if (j) {
      setBoundedMapEntry(ctx.dailyArchiveMemCache, 'im:' + sym, { at: now, im: j }, 120);
      return j;
    }
  } catch {}
  return hit?.im || null;
}

export async function fetchNerkharaDailyRaw(ctx: PreviewContext, naId: string): Promise<any | null> {
  const now = Math.floor(Date.now() / 1000);
  const hit = ctx.dailyArchiveMemCache.get('na:' + naId);
  if (hit && now - hit.at < 900) return hit.na;
  try {
    const j = await ctx.fetchJSON(`https://nerkhara.com/api/v1/history/${encodeURIComponent(naId)}.json`, 7);
    if (j) {
      setBoundedMapEntry(ctx.dailyArchiveMemCache, 'na:' + naId, { at: now, na: j }, 120);
      return j;
    }
  } catch {}
  return hit?.na || null;
}

// Real history extraction with ZERO synthetic/interpolated points, strict range boundaries, and single-source continuity
export async function archiveHistory(
  ctx: PreviewContext,
  id: string,
  range: string,
  liveItem: any = null
): Promise<{ points: [number, number][]; source: string; chartSource?: string | null }> {
  const now = Math.floor(Date.now() / 1000);
  return resolveArchiveHistory({
    id,
    range,
    liveItem,
    nowSec: now,
    policies: {
      selectConsistentIntradaySeries,
      isArchiveAnchorCompatible,
      isLivePointCompatibleWithChart
    },
    adapters: {
      getIntradayPoints: async (assetId: string, windowStart: number, maxTs: number) =>
        (ctx.domesticIntradayTicks.get(assetId) || []).filter((p) => p[0] >= windowStart && p[0] <= maxTs),
      getRecentIntradayForMultiTail: async (assetId: string, minTs: number, maxTs: number) =>
        (ctx.domesticIntradayTicks.get(assetId) || []).filter((p) => p[0] >= minTs && p[0] <= maxTs),
      getMultiDayFallbackPoints: async (assetId: string, minTs: number, maxTs: number) =>
        (ctx.domesticIntradayTicks.get(assetId) || []).filter((p) => p[0] >= minTs && p[0] <= maxTs),
      fetchIranMarketDaily: (sym: string) => fetchIranMarketDailyRaw(ctx, sym),
      fetchNerkharaDaily: (naId: string) => fetchNerkharaDailyRaw(ctx, naId),
      fetchNerkhsanjRatesText: () => getRatesArchiveText(ctx)
    }
  });
}

export async function wallexHistory(
  ctx: PreviewContext,
  symbol: string,
  range: string,
  refPrice = 0
): Promise<[number, number][]> {
  return fetchWallexHistory({
    symbol,
    range,
    refPrice,
    nowSec: Math.floor(Date.now() / 1000),
    fetchJson: ctx.fetchJSON,
    timeoutSec: 5
  });
}
