// Shared crypto exchange klines history orchestration (runtime-independent)
import { CHART_KLINE_CONFIG, isPriceItemStale } from '../market/index.js';
import { normalizeHistorySourceTag, validateHistoryPoints } from './series.js';

export function formatExchangePair(exchangeName, base, liveItem = null) {
  if (liveItem && exchangeName === liveItem.src && liveItem.pair) {
    return liveItem.pair;
  }
  if (exchangeName === 'gate') return `${base}_USDT`;
  if (exchangeName === 'binance') return `${base}USDT`;
  return `${base}-USDT`;
}

export function resolveExchangeHistoryOrder(range, liveSrc = null) {
  if (range === '1Y') {
    return [...new Set([liveSrc && liveSrc !== 'okx' ? liveSrc : null, 'kucoin', 'gate', 'okx', 'binance'].filter(Boolean))];
  }
  return [...new Set([liveSrc || null, 'kucoin', 'okx', 'gate', 'binance'].filter(Boolean))];
}

export async function resolveExchangeCryptoHistory({
  id,
  range,
  liveItem = null,
  nowSec = Math.floor(Date.now() / 1000),
  sources = {},
  liveRefTs = 0
}) {
  const [iv, lim] = CHART_KLINE_CONFIG[range] || ['5m', 288];
  const base = String(liveItem?.sym || id).toUpperCase();
  const refP = (liveItem && !isPriceItemStale(liveItem, id, nowSec)) ? (liveItem.price || 0) : 0;
  const exchangeOrder = resolveExchangeHistoryOrder(range, liveItem?.src || null);

  const tryExchangeKlines = async (name) => {
    const src = sources[name];
    if (!src || typeof src.klines !== 'function') throw new Error('missing_source');
    const pair = formatExchangePair(name, base, liveItem);
    const rawPts = await src.klines(pair, iv, lim);
    const allowCryptoLiveAppend = !liveItem?.src || normalizeHistorySourceTag(liveItem.src) === normalizeHistorySourceTag(name);
    const points = validateHistoryPoints(rawPts, range, nowSec, false, refP, allowCryptoLiveAppend, liveRefTs);
    if (points.length >= 2) return { name, points };
    throw new Error('insufficient_points');
  };

  if (!exchangeOrder.length) return null;
  try {
    return await tryExchangeKlines(exchangeOrder[0]);
  } catch {}
  if (exchangeOrder.length > 1) {
    try {
      return await Promise.any(exchangeOrder.slice(1).map((name) => tryExchangeKlines(name)));
    } catch {}
  }
  return null;
}
