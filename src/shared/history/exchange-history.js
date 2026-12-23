// Shared crypto exchange klines history orchestration (runtime-independent)
import { CHART_KLINE_CONFIG, isPriceItemStale } from '../market/index.js';
import { normalizeHistorySourceTag, validateHistoryPoints, resampleHistoryPointsForRange, hasSufficientRangeCoverage } from './series.js';

export function formatExchangePair(exchangeName, base, liveItem = null) {
  if (liveItem && exchangeName === liveItem.src && liveItem.pair) {
    return liveItem.pair;
  }
  if (exchangeName === 'gate') return `${base}_USDT`;
  if (exchangeName === 'binance') return `${base}USDT`;
  return `${base}-USDT`;
}

export function resolveExchangeHistoryOrder(range, liveSrc = null) {
  if (range === '1Y' || range === '3Y' || range === 'ALL') {
    return [...new Set([liveSrc && liveSrc !== 'okx' ? liveSrc : null, 'binance', 'kucoin', 'gate', 'okx'].filter(Boolean))];
  }
  return [...new Set([liveSrc || null, 'binance', 'kucoin', 'okx', 'gate'].filter(Boolean))];
}

export async function resolveExchangeCryptoHistory({
  id,
  range,
  liveItem = null,
  nowSec = Math.floor(Date.now() / 1000),
  sources = {},
  liveRefTs = 0,
  overrideInterval = null,
  overrideLimit = null,
  skipResample = false
}) {
  const [defaultIv, defaultLim] = CHART_KLINE_CONFIG[range] || ['30m', 48];
  const iv = overrideInterval || defaultIv;
  const lim = Number(overrideLimit) > 0 ? Number(overrideLimit) : defaultLim;
  const base = String(liveItem?.sym || id).toUpperCase();
  const refP = (liveItem && !isPriceItemStale(liveItem, id, nowSec)) ? (liveItem.price || 0) : 0;
  const exchangeOrder = resolveExchangeHistoryOrder(range, liveItem?.src || null);

  const tryExchangeKlines = async (name) => {
    const src = sources[name];
    if (!src || typeof src.klines !== 'function') throw new Error('missing_source');
    const pair = formatExchangePair(name, base, liveItem);
    const rawPts = await src.klines(pair, iv, lim);
    const allowCryptoLiveAppend = !liveItem?.src || normalizeHistorySourceTag(liveItem.src) === normalizeHistorySourceTag(name);
    const validated = validateHistoryPoints(rawPts, range, nowSec, false, refP, allowCryptoLiveAppend, liveRefTs);
    const points = skipResample ? validated : resampleHistoryPointsForRange(validated, range);
    if (points.length >= 2 && (skipResample || hasSufficientRangeCoverage(points, range))) {
      return { name, points };
    }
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
