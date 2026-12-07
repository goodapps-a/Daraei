// Preview dynamic crypto icons fetcher & in-memory cache backed by src/shared/icons
import { buildLocalCryptoIconsMap, buildDynamicCryptoIconsMap } from '../../shared/icons/index.js';
import type { PreviewContext } from '../types.ts';

async function fetchJsonQuick(url: string, timeoutMs = 5500): Promise<any> {
  const res = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'Darayi/1.0' },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function getDynamicCryptoIcons(ctx: PreviewContext): Promise<Record<string, string>> {
  const now = Math.floor(Date.now() / 1000);
  const memTtl =
    ctx.dynamicCryptoIconsCache && Object.keys(ctx.dynamicCryptoIconsCache).length >= 300 ? 43200 : 60;
  if (ctx.dynamicCryptoIconsCache && now - ctx.dynamicCryptoIconsTime < memTtl) {
    return ctx.dynamicCryptoIconsCache;
  }
  if (ctx.dynamicCryptoIconsJob) return ctx.dynamicCryptoIconsJob;
  const job = (async (): Promise<Record<string, string>> => {
    const localIcons: Record<string, string> = buildLocalCryptoIconsMap();
    const { icons: out } = await buildDynamicCryptoIconsMap({
      pricesItems: ctx.cachedPrices?.items || {},
      localIcons,
      fetchJson: (url: string, sec: number) => fetchJsonQuick(url, sec * 1000),
      cmcTopLimit: 1500,
      timeouts: { cmc: 6.5, cp: 6.5, cg: 5.5 }
    });
    ctx.dynamicCryptoIconsCache = out as Record<string, string>;
    ctx.dynamicCryptoIconsTime = now;
    return out as Record<string, string>;
  })().finally(() => {
    ctx.dynamicCryptoIconsJob = null;
  });
  ctx.dynamicCryptoIconsJob = job;
  return job;
}
