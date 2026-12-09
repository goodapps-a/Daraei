// Dynamic crypto icons cache backed by local icons, shared builder, and Cloudflare KV
import {
  CRYPTO_ICONS as SHARED_CRYPTO_ICONS,
  buildLocalCryptoIconsMap,
  buildDynamicCryptoIconsMap
} from '../../shared/icons/index.js';
import { nowS, IN_FLIGHT_WAIT_MS, isInFlightStateActive, waitForCoordinationState } from '../http.js';
import { getIsolatePricesSnapshot, getPrices } from '../market/snapshots.js';
import { fetchJSON } from '../market/refresh.js';
import { recordKvPut } from './settings.js';

export const CRYPTO_ICONS = SHARED_CRYPTO_ICONS;

let inMemoryDynamicIcons = null;
let inMemoryDynamicIconsTime = 0;
let inMemoryDynamicIconsJob = null;

export function resetDynamicIconsState() {
  inMemoryDynamicIcons = null;
  inMemoryDynamicIconsTime = 0;
  inMemoryDynamicIconsJob = null;
}

export async function getDynamicCryptoIcons(env) {
  const now = nowS();
  const memTtl = inMemoryDynamicIcons && Object.keys(inMemoryDynamicIcons).length >= 300 ? 43200 : 60;
  if (inMemoryDynamicIcons && now - inMemoryDynamicIconsTime < memTtl) {
    return inMemoryDynamicIcons;
  }
  if (isInFlightStateActive(inMemoryDynamicIconsJob)) {
    const activeJob = inMemoryDynamicIconsJob;
    const settled = await waitForCoordinationState(() => activeJob, IN_FLIGHT_WAIT_MS);
    if (settled?.done && settled.icons) {
      return settled.icons;
    }
    if (inMemoryDynamicIcons) return inMemoryDynamicIcons;
  }
  if (inMemoryDynamicIconsJob && !isInFlightStateActive(inMemoryDynamicIconsJob)) {
    inMemoryDynamicIconsJob = null;
  }

  const iconsState = { startedAt: Date.now(), done: false, icons: null };
  inMemoryDynamicIconsJob = iconsState;
  try {
    const localIcons = buildLocalCryptoIconsMap();
    const kvKey = 'darayi_dynamic_icons_v5';
    try {
      const kv = env && (env.KV || env.PRICES_KV);
      if (kv) {
        const saved = await kv.get(kvKey, { type: 'json' });
        if (saved && saved.icons && Object.keys(saved.icons).length >= 300 && now - (saved.t || 0) < 86400) {
          inMemoryDynamicIcons = { ...saved.icons, ...localIcons };
          inMemoryDynamicIconsTime = saved.t || now;
          iconsState.icons = inMemoryDynamicIcons;
          return inMemoryDynamicIcons;
        }
      }
    } catch {}

    let pricesItems = getIsolatePricesSnapshot()?.items || {};
    if (!Object.keys(pricesItems).length) {
      try {
        const p = await getPrices(env);
        pricesItems = p?.items || {};
      } catch {}
    }

    const { icons: out, usedLocalFastPath } = await buildDynamicCryptoIconsMap({
      pricesItems,
      localIcons,
      fetchJson: fetchJSON,
      cmcTopLimit: 3500,
      timeouts: { cmc: 6, cp: 6, cg: 5 }
    });

    inMemoryDynamicIcons = out;
    inMemoryDynamicIconsTime = now;
    if (!usedLocalFastPath) {
      try {
        const kv = env && (env.KV || env.PRICES_KV);
        if (kv && Object.keys(out).length >= 300) {
          await kv.put(kvKey, JSON.stringify({ t: now, icons: out }), { expirationTtl: 86400 });
          if (kv === env?.PRICES_KV) {
            recordKvPut('other');
          }
        }
      } catch {}
    }
    iconsState.icons = out;
    iconsState.done = true;
    return out;
  } finally {
    if (!iconsState.icons && inMemoryDynamicIcons) {
      iconsState.icons = inMemoryDynamicIcons;
    }
    iconsState.done = true;
    if (inMemoryDynamicIconsJob === iconsState) {
      inMemoryDynamicIconsJob = null;
    }
  }
}
