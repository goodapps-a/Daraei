// Shared history series normalization, source consistency, validation, and metadata (runtime-independent)
import {
  CHART_RANGES,
  CHART_KLINE_CONFIG,
  D1_HISTORY_ASSET_IDS,
  DOMESTIC_META,
  NERKH,
  DOMESTIC_EXTRA,
  IRAN_MARKET_MAP,
  preservePricePrecision,
  isTehranMarketOpen,
  isPriceItemStale,
  applyCanonicalPriceScale,
  applyCanonicalOhlcScale,
  resolveCanonicalCurrency
} from '../market/index.js';

// نرمال‌سازی یکسان زمان شروع کندل (openTime) بر حسب ثانیه در همه صرافی‌ها (بایننس، کوکوین، اوکی‌ایکس، گیت)
export function normalizeCandleOpenTimeSec(rawTs) {
  const n = Number(rawTs);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
}

// پارس کندل بایننس بر پایه c[0] (openTime) و c[4] (close) — هرگز از closeTime (c[6]) استفاده نمی‌شود
export function parseBinanceKlineEntry(candle) {
  if (!Array.isArray(candle) || candle.length < 5) return null;
  const openSec = normalizeCandleOpenTimeSec(candle[0]);
  const closePrice = Number(candle[4]);
  if (!(openSec > 1500000000) || !(closePrice > 0) || !Number.isFinite(closePrice)) return null;
  return [openSec, closePrice];
}

// فیلتر سخت‌گیرانه بازه زمانی نمودارها (به‌ویژه طلا و ارز): هیچ نقطه‌ای خارج از [now - span, now + maxLeadSec] مجاز نیست
export function filterPointsStrictlyInRange(points, range, nowSec = Math.floor(Date.now() / 1000), maxLeadSec = 3600) {
  const span = CHART_RANGES[range];
  if (!span || !Array.isArray(points) || !points.length) return [];
  const minTs = nowSec - span;
  const maxTs = nowSec + Math.max(0, Number(maxLeadSec) || 0);
  return points.filter((p) => Array.isArray(p) && p.length >= 2 && Number(p[0]) >= minTs && Number(p[0]) <= maxTs && Number(p[1]) > 0);
}

export function computeRangeChangePct(points) {
  if (!Array.isArray(points) || points.length < 2) return null;
  const first = Number(points[0]?.[1]);
  const last = Number(points[points.length - 1]?.[1]);
  if (!(first > 0) || !Number.isFinite(last) || last <= 0) return null;
  return ((last - first) / first) * 100;
}

export const HISTORY_RESAMPLE_BUCKET_SEC = {
  '1D': 3600,
  '3D': 3600,
  '1W': 14400,
  '1M': 28800,
  '1Y': 86400,
  '3Y': 259200,
  'ALL': 259200
};

export const HISTORY_RESAMPLE_TARGET_POINTS = {
  '1D': 24,
  '3D': 72,
  '1W': 42,
  '1M': 90,
  '1Y': 365,
  '3Y': 365,
  'ALL': 420
};

export function resampleHistoryPointsForRange(points, range, opts = {}) {
  if (!Array.isArray(points) || points.length < 3) return Array.isArray(points) ? points : [];
  const allow1D = Boolean(opts && opts.include1D);
  if (
    !(allow1D && range === '1D') &&
    range !== '3D' &&
    range !== '1W' &&
    range !== '1M' &&
    range !== '1Y' &&
    range !== '3Y' &&
    range !== 'ALL'
  ) {
    return points;
  }
  const step = HISTORY_RESAMPLE_BUCKET_SEC[range];
  if (!step) return points;
  const buckets = new Map();
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const ts = Number(pt[0]);
    const val = Number(pt[1]);
    if (!Number.isFinite(ts) || !(val > 0)) continue;
    const key = Math.floor(ts / step);
    const prev = buckets.get(key);
    const ptSrc = typeof pt[2] === 'string' ? normalizeHistorySourceTag(pt[2]) : '';
    if (!prev || ts >= prev[0]) {
      buckets.set(key, ptSrc ? [ts, val, ptSrc] : [ts, val]);
    }
  }
  const out = Array.from(buckets.values()).sort((a, b) => a[0] - b[0]);
  return out.length >= 2 ? out : points;
}

export const MIN_HISTORY_RANGE_SPAN_SEC = {
  '1H': 0,
  '1D': 0,
  '3D': 21600,    // >= ۶ ساعت واقعی (پوشش تاریخچه جزئی با برچسب نبود تاریخچه)
  '1W': 86400,    // >= ۱ روز واقعی
  '1M': 172800,   // >= ۲ روز واقعی
  '1Y': 604800,   // >= ۷ روز واقعی
  '3Y': 604800,   // >= ۷ روز واقعی
  'ALL': 604800   // >= ۷ روز واقعی
};

export function hasSufficientRangeCoverage(points, range) {
  if (!Array.isArray(points) || points.length < 2) return false;
  const minSpan = MIN_HISTORY_RANGE_SPAN_SEC[range] || 0;
  if (minSpan <= 0) return true;
  const firstTs = Number(points[0]?.[0] || 0);
  const lastTs = Number(points[points.length - 1]?.[0] || 0);
  if (!(firstTs > 1500000000) || !(lastTs > firstTs)) return false;
  return (lastTs - firstTs) >= minSpan;
}

export function resolveHistoryResolution(range, source, isDomestic, id = '') {
  const src = String(source || '').toLowerCase();
  const assetId = String(id || '').toLowerCase();
  if (range === '1H') {
    const nonCrypto = Boolean(isDomestic || assetId === 'usdt' || src === 'wallex' || src === 'wallex_cache' || src === 'd1_intraday');
    return nonCrypto ? '5m' : '1m';
  }
  if (range === '1D') {
    const nonCrypto = Boolean(isDomestic || assetId === 'usdt' || src === 'wallex' || src === 'wallex_cache' || src === 'd1_intraday');
    return nonCrypto ? '1h' : '5m';
  }
  if (range === '3D') return '1h';
  if (range === '1W') return '4h';
  if (range === '1M') return '8h';
  if (range === '1Y') return '1d';
  if (range === '3Y' || range === 'ALL') return '3d';
  return (CHART_KLINE_CONFIG[range] && CHART_KLINE_CONFIG[range][0]) || '5m';
}

export function isPayloadResolutionCurrent(id, range, payload) {
  if (!payload || typeof payload !== 'object') return false;
  const actual = String(payload.resolution || '').toLowerCase();
  if (!actual) return false;
  const assetId = String(id || payload.id || '').toLowerCase();
  const isDom = Boolean(
    payload.isDomestic ||
    assetId === 'usdt' ||
    DOMESTIC_META[assetId] ||
    NERKH[assetId] ||
    DOMESTIC_EXTRA[assetId] ||
    IRAN_MARKET_MAP[assetId]
  );
  const expected = resolveHistoryResolution(range, payload.source || '', isDom, assetId);
  return actual === expected;
}

export function resolveHistoryDataStatus({ range, source, isDomestic, liveItem, nowSec = Math.floor(Date.now() / 1000) }) {
  const src = String(source || '').toLowerCase();
  const isIntraday = range === '1H' || range === '1D';
  if (src === 'd1_hourly' || src === 'd1_daily' || src === 'archive' || src === 'iran_market' || src === 'nerkhara' || src === 'nerkhsanj' || src === 'wallex_cache') {
    return 'archived';
  }
  if (isDomestic) {
    if (!isIntraday) return 'archived';
    const pt = String(liveItem?.priceType || '').toLowerCase();
    if (!isTehranMarketOpen(nowSec) || pt === 'published' || pt === 'sell' || pt === 'average') {
      return 'published';
    }
    return liveItem && !isPriceItemStale(liveItem, liveItem.id || '', nowSec) ? 'live' : 'published';
  }
  return 'live';
}

export function normalizeHistorySourceTag(src) {
  const s = String(src || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'iran-market' || s === 'iranmarket' || s === 'f_nerkh') return 'iran_market';
  if (s === 'f_nerkhara') return 'nerkhara';
  if (s === 'f_bonbast') return 'bonbast';
  if (s === 'wallex_cache') return 'wallex';
  if (
    s === 'd1_intraday' || s === 'd1_hourly' || s === 'd1_daily' || s === 'memory_intraday' || s === 'archive' ||
    s === 'rolling' || s === 'unknown' || s === 'legacy' ||
    s === 'server-sparks-snapshot' || s === 'live' || s === 'cache' || s === 'stale_snapshot'
  ) return '';
  return s;
}

export function buildHistoryMetadata({ id, range, source, chartSource = /** @type {string | null} */ (null), points, liveItem, nowSec = Math.floor(Date.now() / 1000), isDomestic = false }) {
  const lastPtTs = Array.isArray(points) && points.length ? Number(points[points.length - 1]?.[0] || 0) : 0;
  const itemSrcTs = Number(liveItem?.sourceTimestamp || 0);
  const itemT = Number(liveItem?.t || 0);
  const candidates = [lastPtTs, itemSrcTs > 0 ? itemSrcTs : itemT].filter((x) => Number.isFinite(x) && x > 1500000000 && x <= nowSec + 43200);
  const lastDataAt = candidates.length ? Math.max(...candidates) : null;
  const resolvedChartSource = normalizeHistorySourceTag(chartSource) || normalizeHistorySourceTag(source) || null;
  const priceSource = resolvedChartSource || ((liveItem && (liveItem.src || liveItem.source)) ? (liveItem.src || liveItem.source) : (source || null));
  const resolution = resolveHistoryResolution(range, source, isDomestic, id);
  const dataStatus = resolveHistoryDataStatus({ range, source, isDomestic, liveItem, nowSec });
  return {
    source: source || null,
    chartSource: resolvedChartSource,
    priceSource,
    lastDataAt,
    resolution,
    dataStatus,
    isDomestic: !!isDomestic
  };
}

// حذف اسپایک‌های تک‌نقطه‌ای پرت (فقط نقطه‌ای که هر دو همسایه مجاورش در روند عادی هم‌سطح باشند اما خودش جهش/سقوط لحظه‌ای غیرعادی داشته باشد)
export function filterIsolatedHistorySpikes(points, isDomestic = false) {
  if (!Array.isArray(points) || points.length < 3) return Array.isArray(points) ? points : [];
  const neighborTol = isDomestic ? 0.08 : 0.14;
  const upRatio = isDomestic ? 1.18 : 1.30;
  const downRatio = isDomestic ? 0.84 : 0.74;
  const out = [points[0]];
  for (let i = 1; i < points.length - 1; i++) {
    const prevVal = Number(out[out.length - 1]?.[1]);
    const curVal = Number(points[i]?.[1]);
    const nextVal = Number(points[i + 1]?.[1]);
    if (!(prevVal > 0) || !(curVal > 0) || !(nextVal > 0)) continue;
    const minSide = Math.min(prevVal, nextVal);
    const maxSide = Math.max(prevVal, nextVal);
    const neighborsClose = ((maxSide - minSide) / minSide) <= neighborTol;
    const isOutlier = (curVal >= maxSide * upRatio) || (curVal <= minSide * downRatio);
    if (neighborsClose && isOutlier) {
      continue;
    }
    out.push(points[i]);
  }
  out.push(points[points.length - 1]);
  return out;
}

// تفکیک سگمنت‌های نمودار روی شکاف‌های واقعی زمانی تا بازه‌های قطع‌شده با خط مستقیم به هم وصل نشوند
export function splitHistoryGapSegments(points, range = '1D', isDomestic = false) {
  if (!Array.isArray(points) || !points.length) return [];
  const gapThresholds = {
    '1H': 900,
    '1D': isDomestic ? 64800 : 7200,
    '3D': isDomestic ? 86400 : 28800,
    '1W': isDomestic ? 216000 : 86400,
    '1M': 432000,
    '1Y': 1814400,
    '3Y': 5184000,
    'ALL': 5184000
  };
  const maxGap = gapThresholds[range] || (isDomestic ? 64800 : 7200);
  const firstTs = Number(points[0]?.[0] || 0);
  // برای نمودارهای شاخص‌محور بدون مهر زمان یونیکس، شکاف زمانی اعمال نمی‌شود
  if (!(firstTs > 1500000000)) return [points];
  const segments = [[points[0]]];
  for (let i = 1; i < points.length; i++) {
    const prevTs = Number(points[i - 1]?.[0] || 0);
    const curTs = Number(points[i]?.[0] || 0);
    if (curTs - prevTs > maxGap) {
      segments.push([points[i]]);
    } else {
      segments[segments.length - 1].push(points[i]);
    }
  }
  return segments;
}

export const CRYPTO_EXCHANGE_SOURCE_TAGS = new Set(['binance', 'kucoin', 'okx', 'gate']);
export const EXCHANGE_SOURCE_TAGS = new Set(['binance', 'kucoin', 'okx', 'gate', 'wallex', 'wallex_depth_mid', 'wallex_cache', 'nobitex']);

export function isDomesticProviderSource(src) {
  const s = normalizeHistorySourceTag(src);
  return Boolean(s && !EXCHANGE_SOURCE_TAGS.has(s));
}

export function isLivePointCompatibleWithChart(chartSource, liveSource, chartLastPrice, livePrice, maxUnlabeledDiff = 0.015, opts = {}) {
  const cSrc = normalizeHistorySourceTag(chartSource);
  const lSrc = normalizeHistorySourceTag(liveSource);
  const lPrice = Number(livePrice);
  const lastP = Number(chartLastPrice);
  if (!(lPrice > 0) || !(lastP > 0)) return false;
  const diffRatio = Math.abs(lPrice - lastP) / lastP;
  if (cSrc && lSrc) {
    if (cSrc === lSrc) return true;
    if ((cSrc === 'wallex' && lSrc === 'wallex_depth_mid') || (cSrc === 'wallex_depth_mid' && lSrc === 'wallex')) {
      return diffRatio <= maxUnlabeledDiff;
    }
    if (opts?.allowDomesticCrossSource !== false && isDomesticProviderSource(cSrc) && isDomesticProviderSource(lSrc)) {
      const maxDomDiff = Math.max(maxUnlabeledDiff, Number(opts?.maxDomesticDiff) > 0 ? Number(opts.maxDomesticDiff) : 0.025);
      return diffRatio <= maxDomDiff;
    }
    return false;
  }
  return diffRatio <= maxUnlabeledDiff;
}

// انتخاب سری زمانی پیوسته برای نمودارها با حفظ تاریخچه بین منابع داخلی هم‌خانواده (فارغ از تغییر API) و جداسازی سخت صرافی‌های رمزارز
export function selectConsistentIntradaySeries(rawPoints, opts = {}) {
  const minTs = Number.isFinite(Number(opts.minTs)) ? Math.floor(Number(opts.minTs)) : 0;
  const maxTs = Number.isFinite(Number(opts.maxTs)) ? Math.floor(Number(opts.maxTs)) : Number.MAX_SAFE_INTEGER;
  const preferredSource = normalizeHistorySourceTag(opts.preferredSource);
  const legacyBoundaryMaxDiff = Number(opts.legacyBoundaryMaxDiff) > 0 ? Number(opts.legacyBoundaryMaxDiff) : 0.015;
  const domesticSingleTickMaxDiff = Number(opts.domesticSingleTickMaxDiff) > 0 ? Number(opts.domesticSingleTickMaxDiff) : 0.025;

  const normalized = [];
  if (Array.isArray(rawPoints)) {
    for (let i = 0; i < rawPoints.length; i++) {
      const pt = rawPoints[i];
      if (!Array.isArray(pt) || pt.length < 2) continue;
      let ts = Math.floor(Number(pt[0]));
      if (ts > 1e11) ts = Math.floor(ts / 1000);
      const val = preservePricePrecision(pt[1]);
      const src = normalizeHistorySourceTag(pt[2]);
      if (Number.isFinite(ts) && ts > 1500000000 && ts >= minTs && ts <= maxTs && Number.isFinite(val) && val > 0) {
        normalized.push([ts, val, src]);
      }
    }
  }

  let validLivePt = null;
  if (Array.isArray(opts.livePoint) && opts.livePoint.length >= 2) {
    let lTs = Math.floor(Number(opts.livePoint[0]));
    if (lTs > 1e11) lTs = Math.floor(lTs / 1000);
    const lVal = preservePricePrecision(opts.livePoint[1]);
    const lSrc = normalizeHistorySourceTag(opts.livePoint[2]);
    if (Number.isFinite(lTs) && lTs > 1500000000 && lTs >= minTs && lTs <= maxTs && Number.isFinite(lVal) && lVal > 0) {
      validLivePt = [lTs, lVal, lSrc];
    }
  }

  if (!normalized.length) {
    return {
      points: [],
      canonicalSource: validLivePt ? (validLivePt[2] || preferredSource) : preferredSource,
      rejectedCount: 0
    };
  }

  // مرتب‌سازی بر اساس زمان؛ در نقاط هم‌زمان، نقطه دارای منبع برچسب‌دار بر نقطه بدون منبع ارجح است
  normalized.sort((a, b) => (a[0] - b[0]) || (a[2] === b[2] ? 0 : (!a[2] ? -1 : 1)));

  // شمارش منابع مشخص در بازه
  const sourceStats = new Map();
  const dedupedByTsAndSrc = new Map();
  for (const [ts, val, src] of normalized) {
    dedupedByTsAndSrc.set(`${ts}:${src}`, [ts, val, src]);
  }
  const uniqueEntries = [...dedupedByTsAndSrc.values()].sort((a, b) => a[0] - b[0]);

  for (const [ts, _val, src] of uniqueEntries) {
    if (!src) continue;
    const prev = sourceStats.get(src);
    if (!prev) {
      sourceStats.set(src, { count: 1, firstTs: ts, lastTs: ts });
    } else {
      prev.count++;
      if (ts < prev.firstTs) prev.firstTs = ts;
      if (ts > prev.lastTs) prev.lastTs = ts;
    }
  }

  const dedupeSameTimestamp = (arr) => {
    const out = [];
    for (const [ts, val] of arr) {
      if (out.length && out[out.length - 1][0] === ts) {
        out[out.length - 1][1] = val;
      } else {
        out.push([ts, val]);
      }
    }
    return out;
  };

  // حالت الف: تمام نقاط قدیمی/بدون برچسب منبع هستند (سازگاری کامل با داده‌های قبل از Migration با کنترل سخت‌گیرانه اختلاف ۱.۵٪)
  if (sourceStats.size === 0) {
    const legacyOut = dedupeSameTimestamp(uniqueEntries);
    let legacyCanonical = '';
    if (validLivePt && legacyOut.length) {
      const last = legacyOut[legacyOut.length - 1];
      const diffRatio = Math.abs(validLivePt[1] - last[1]) / (last[1] || validLivePt[1]);
      if (validLivePt[0] > last[0] && diffRatio <= legacyBoundaryMaxDiff) {
        legacyOut.push([validLivePt[0], validLivePt[1]]);
        legacyCanonical = validLivePt[2] || preferredSource;
      } else if (validLivePt[0] === last[0] && diffRatio <= legacyBoundaryMaxDiff) {
        legacyOut[legacyOut.length - 1][1] = validLivePt[1];
        legacyCanonical = validLivePt[2] || preferredSource;
      }
    }
    return {
      points: legacyOut,
      canonicalSource: legacyCanonical,
      rejectedCount: 0
    };
  }

  // حالت ب: انتخاب منبع اصلی پیوسته (Canonical Source)
  const rankedSources = [...sourceStats.entries()].sort((a, b) => (b[1].count - a[1].count) || (b[1].lastTs - a[1].lastTs));
  const [topSrc, topMeta] = rankedSources[0];
  let canonicalSource = topSrc;

  if (preferredSource && sourceStats.has(preferredSource) && preferredSource !== topSrc) {
    const prefMeta = sourceStats.get(preferredSource);
    const isSustainedActive = prefMeta.count >= 4 && (prefMeta.lastTs >= topMeta.lastTs || prefMeta.count >= topMeta.count * 0.4);
    if (isSustainedActive) {
      canonicalSource = preferredSource;
    }
  }

  const canonEntries = uniqueEntries.filter(([, , src]) => src === canonicalSource);
  const firstCanonTs = canonEntries[0]?.[0] || Number.MAX_SAFE_INTEGER;
  const firstCanonPrice = canonEntries[0]?.[1] || 0;

  const hasCryptoExchangeSrc = [...sourceStats.keys()].some((s) => CRYPTO_EXCHANGE_SOURCE_TAGS.has(s));
  const liveIsCryptoExchange = Boolean(validLivePt?.[2] && CRYPTO_EXCHANGE_SOURCE_TAGS.has(validLivePt[2]));
  const allowDomesticCrossProvider = opts.singleSourceOnly !== true && !hasCryptoExchangeSrc && !liveIsCryptoExchange;

  const findNearestPrice = (sortedPts, targetTs) => {
    if (!sortedPts || !sortedPts.length) return 0;
    let lo = 0;
    let hi = sortedPts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sortedPts[mid][0] < targetTs) lo = mid + 1;
      else hi = mid;
    }
    let best = sortedPts[lo];
    if (lo > 0) {
      const prev = sortedPts[lo - 1];
      if (Math.abs(prev[0] - targetTs) <= Math.abs(best[0] - targetTs)) best = prev;
    }
    return Number(best?.[1] || 0);
  };

  let keptLegacyBefore = [];
  let keptCrossProvider = [];
  if (allowDomesticCrossProvider && canonEntries.length) {
    // حفظ تاریخچه ثبت‌شده در سایر منابع داخلی (پیش و پس از تغییر API)، بدون ورود اسپایک لحظه‌ای یا پرش واحد
    const bySrc = new Map();
    for (const entry of uniqueEntries) {
      const s = entry[2];
      if (s === canonicalSource) continue;
      let arr = bySrc.get(s);
      if (!arr) {
        arr = [];
        bySrc.set(s, arr);
      }
      arr.push(entry);
    }
    for (const [otherSrc, list] of bySrc.entries()) {
      if (!otherSrc) {
        const legacyBefore = list.filter(([ts]) => ts < firstCanonTs);
        if (legacyBefore.length && firstCanonPrice > 0) {
          const lastLeg = legacyBefore[legacyBefore.length - 1];
          if (Math.abs(firstCanonPrice - lastLeg[1]) / firstCanonPrice <= legacyBoundaryMaxDiff) {
            keptLegacyBefore.push(...legacyBefore);
          }
        }
        continue;
      }
      const stat = sourceStats.get(otherSrc);
      const count = stat ? stat.count : list.length;
      if (count === 1) {
        const pt = list[0];
        const refP = findNearestPrice(canonEntries, pt[0]);
        if (refP > 0 && Math.abs(pt[1] - refP) / refP <= domesticSingleTickMaxDiff) {
          keptCrossProvider.push(pt);
        }
      } else {
        // پیدا کردن نزدیک‌ترین نقطه مرز بین این منبع و سری مرجع
        let minEdgeDist = Infinity;
        let edgeDiff = Infinity;
        let edgeMaxAdjDiff = 0;
        for (const pt of list) {
          let lo = 0;
          let hi = canonEntries.length - 1;
          while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (canonEntries[mid][0] < pt[0]) lo = mid + 1;
            else hi = mid;
          }
          let refTs = canonEntries[lo][0];
          let refVal = canonEntries[lo][1];
          let altVal = refVal;
          if (lo > 0) {
            const prevTs = canonEntries[lo - 1][0];
            const prevVal = canonEntries[lo - 1][1];
            const dCur = Math.abs(refTs - pt[0]);
            const dPrev = Math.abs(prevTs - pt[0]);
            if (dPrev < dCur) {
              refTs = prevTs;
              altVal = refVal;
              refVal = prevVal;
            } else if (dPrev === dCur) {
              altVal = prevVal;
            }
          }
          if (!(refVal > 0)) continue;
          const dist = Math.abs(pt[0] - refTs);
          const rel = Math.abs(pt[1] - refVal) / refVal;
          const relAlt = altVal > 0 ? Math.abs(pt[1] - altVal) / altVal : rel;
          if (dist < minEdgeDist || (dist === minEdgeDist && rel < edgeDiff)) {
            minEdgeDist = dist;
            edgeDiff = rel;
            edgeMaxAdjDiff = Math.max(rel, relAlt);
          }
        }
        const maxEdge = domesticSingleTickMaxDiff;
        const effectiveDiff = edgeMaxAdjDiff > 0 ? Math.max(edgeDiff, edgeMaxAdjDiff) : edgeDiff;
        if (effectiveDiff <= maxEdge) {
          let prevAccepted = 0;
          for (const pt of list) {
            if (prevAccepted > 0) {
              const r = pt[1] / prevAccepted;
              if (r < 0.35 || r > 2.85) continue;
            }
            keptCrossProvider.push(pt);
            prevAccepted = pt[1];
          }
        }
      }
    }
  } else {
    // حفظ نقاط قدیمی بدون برچسب (src === '') فقط قبل از اولین نقطه برچسب‌دار و مشروط به پیوستگی قیمتی در مرز انتقال
    const legacyBefore = uniqueEntries.filter(([ts, , src]) => !src && ts < firstCanonTs);
    if (legacyBefore.length && firstCanonPrice > 0) {
      const lastLeg = legacyBefore[legacyBefore.length - 1];
      const boundaryDiff = Math.abs(firstCanonPrice - lastLeg[1]) / firstCanonPrice;
      if (boundaryDiff <= legacyBoundaryMaxDiff) {
        keptLegacyBefore = legacyBefore;
      }
    }
  }

  const combined = [...keptLegacyBefore, ...keptCrossProvider, ...canonEntries];
  if (validLivePt) {
    const liveSrc = validLivePt[2];
    const sameLiveSrc = Boolean(liveSrc && liveSrc === canonicalSource);
    const refLast = combined.length
      ? combined.slice().sort((a, b) => a[0] - b[0])[combined.length - 1][1]
      : (canonEntries.length ? canonEntries[canonEntries.length - 1][1] : 0);
    const unlabelledCompatible = !liveSrc && (!canonicalSource || (refLast > 0 && Math.abs(validLivePt[1] - refLast) / refLast <= legacyBoundaryMaxDiff));
    const crossDomesticCompatible = Boolean(
      allowDomesticCrossProvider &&
      liveSrc &&
      isDomesticProviderSource(liveSrc) &&
      (!canonicalSource || isDomesticProviderSource(canonicalSource)) &&
      refLast > 0 &&
      Math.abs(validLivePt[1] - refLast) / refLast <= domesticSingleTickMaxDiff
    );
    if (sameLiveSrc || unlabelledCompatible || crossDomesticCompatible) {
      combined.push(validLivePt);
    }
  }

  const sourcePriority = (src) => {
    if (src && preferredSource && src === preferredSource) return 3;
    if (src && canonicalSource && src === canonicalSource) return 2;
    return src ? 1 : 0;
  };
  combined.sort((a, b) => (a[0] - b[0]) || (sourcePriority(a[2]) - sourcePriority(b[2])));
  const out = dedupeSameTimestamp(combined);
  const keptCount = keptLegacyBefore.length + keptCrossProvider.length + canonEntries.length;
  const rejectedCount = Math.max(0, uniqueEntries.length - keptCount);

  return {
    points: out,
    canonicalSource,
    rejectedCount
  };
}

export function isArchiveAnchorCompatible(anchorSource, seriesSource, anchorLastPrice, seriesFirstPrice, maxLegacyBridgeDiff = 0.015) {
  const aSrc = normalizeHistorySourceTag(anchorSource);
  const sSrc = normalizeHistorySourceTag(seriesSource);
  if (!aSrc) return false;
  const aP = Number(anchorLastPrice);
  const sP = Number(seriesFirstPrice);
  if (!(aP > 0) || !(sP > 0)) return false;
  const relDiff = Math.abs(aP - sP) / sP;
  if (sSrc) {
    if (aSrc === sSrc) return relDiff <= 0.20;
    if (isDomesticProviderSource(aSrc) && isDomesticProviderSource(sSrc)) {
      return relDiff <= Math.max(maxLegacyBridgeDiff, 0.03);
    }
    return false;
  }
  return relDiff <= maxLegacyBridgeDiff;
}

// پالایش و اعتبارسنجی نقاط نمودار از API صرافی‌ها و آرشیوها بدون حذف نوسانات واقعی بازار، بدون نقاط خارج از بازه و بدون برچسب زمان مصنوعی
export function validateHistoryPoints(rawPoints, range, now, isDomestic, refPrice = 0, allowLiveAppend = true, refTs = 0) {
  const span = CHART_RANGES[range];
  if (!span || !Array.isArray(rawPoints) || rawPoints.length < 2) return [];

  const cleaned = [];
  for (const p of rawPoints) {
    if (!Array.isArray(p) || p.length < 2) continue;
    let ts = Math.floor(Number(p[0]));
    if (ts > 100000000000) ts = Math.floor(ts / 1000);
    const val = Number(p[1]);
    const ptSrc = typeof p[2] === 'string' ? normalizeHistorySourceTag(p[2]) : '';
    if (Number.isFinite(ts) && ts > 1500000000 && ts <= now + 86400 && Number.isFinite(val) && val > 0) {
      cleaned.push(ptSrc ? [ts, val, ptSrc] : [ts, val]);
    }
  }
  if (cleaned.length < 2) return [];
  cleaned.sort((a, b) => a[0] - b[0]);

  const deduped = [];
  for (const pt of cleaned) {
    if (deduped.length && deduped[deduped.length - 1][0] === pt[0]) {
      deduped[deduped.length - 1][1] = pt[1];
      if (pt[2]) deduped[deduped.length - 1][2] = pt[2];
    } else {
      deduped.push(pt);
    }
  }
  if (deduped.length < 2) return [];

  // فیلتر خطای واحد (مانند پرش ۱۰ برابری ریال/تومان در داده‌های داخلی) بدون حذف نوسانات واقعی رمزارزها
  const minRatio = isDomestic ? 0.35 : 0.05;
  const maxRatio = isDomestic ? 2.85 : 20.0;
  const filtered = [deduped[0]];
  for (let i = 1; i < deduped.length; i++) {
    const prev = filtered[filtered.length - 1][1];
    const cur = deduped[i][1];
    const ratio = cur / prev;
    if (ratio >= minRatio && ratio <= maxRatio) {
      filtered.push(deduped[i]);
    }
  }
  const despiked = filterIsolatedHistorySpikes(filtered, isDomestic);
  if (despiked.length < 2) return [];

  const isIntraday = range === '1H' || range === '1D';
  const cryptoBucketLead = isIntraday
    ? 300
    : range === '1Y'
      ? 2 * 86400
      : range === '3Y'
        ? 4 * 86400
        : range === 'ALL'
          ? 7 * 86400
          : 86400;
  const domesticBucketLead = (range === '3D' || range === '1W' || range === '1M') ? 86400 : 0;
  const minTs = range === 'ALL' ? 1262304000 : (isDomestic ? (now - span - domesticBucketLead) : (now - span - cryptoBucketLead));
  const maxTs = now + (isIntraday ? 60 : 3600);
  const pts = despiked.filter((p) => p[0] >= minTs && p[0] <= maxTs);
  if (pts.length < 2) return [];

  // اتصال نقطه فعلی بازار فقط با زمان واقعی منبع و در محدوده بازه مجاز (هرگز زمان now را به داده قدیمی الصاق نکن)
  const validRefTs = Number(refTs) > 1500000000 ? Math.floor(Number(refTs)) : 0;
  if (allowLiveAppend && refPrice > 0 && validRefTs >= minTs && validRefTs <= now + 60) {
    const lastPt = pts[pts.length - 1];
    const diffRatio = Math.abs(lastPt[1] - refPrice) / refPrice;
    if (diffRatio <= 0.35 && validRefTs > lastPt[0]) {
      pts.push([validRefTs, refPrice]);
    }
  }

  return pts;
}

export function parseArchiveRecTs(rec) {
  if (!rec) return 0;
  if (typeof rec.t === 'number' && Number.isFinite(rec.t)) {
    return rec.t > 1e12 ? Math.floor(rec.t / 1000) : Math.floor(rec.t);
  }
  if (typeof rec.t === 'string' && rec.t.trim()) {
    const ms = Date.parse(rec.t);
    if (Number.isFinite(ms) && ms > 1500000000000) return Math.floor(ms / 1000);
  }
  if (typeof rec.date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(rec.date)) {
    const ms = Date.parse(rec.date.slice(0, 10) + 'T12:00:00Z');
    if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  }
  return 0;
}

export function upsertDomesticIntradayTick(ticksMap, id, ts, price, src = '', opts = {}) {
  const minTs = Number(opts.minTs) || 1500000000;
  const retentionSec = Number(opts.retentionSec) || 172800;
  const maxLen = Number(opts.maxLen) || 420;
  const trimTo = Number(opts.trimTo) || maxLen;
  if (!ticksMap || !id || !(price > 0) || !Number.isFinite(ts) || ts <= minTs) return false;
  const exactPrice = preservePricePrecision(price);
  if (!(exactPrice > 0)) return false;
  const cleanSrc = normalizeHistorySourceTag(src);
  let arr = ticksMap.get(id);
  if (!arr) {
    arr = [];
    ticksMap.set(id, arr);
  }
  const cutoff = ts - retentionSec;
  if (opts.pruneBeforeInsert) {
    while (arr.length && arr[0][0] < cutoff) arr.shift();
  }
  const last = arr[arr.length - 1];
  if (!last || (ts - last[0] >= 180) || last[1] !== exactPrice || (cleanSrc && (last[2] || '') !== cleanSrc)) {
    if (last && last[0] === ts && (last[2] || '') === cleanSrc) {
      last[1] = exactPrice;
    } else if (!last || ts > last[0]) {
      arr.push(cleanSrc ? [ts, exactPrice, cleanSrc] : [ts, exactPrice]);
    } else {
      const dupIdx = arr.findIndex((p) => p[0] === ts && (p[2] || '') === cleanSrc);
      if (dupIdx >= 0) {
        arr[dupIdx][1] = exactPrice;
      } else {
        arr.push(cleanSrc ? [ts, exactPrice, cleanSrc] : [ts, exactPrice]);
        arr.sort((a, b) => a[0] - b[0]);
      }
    }
    if (arr.length > maxLen || (arr[0] && arr[0][0] < cutoff)) {
      ticksMap.set(id, arr.filter((p) => p[0] >= cutoff).slice(-trimTo));
    }
    return true;
  }
  return false;
}

export function appendCompatibleUsdtLiveTail(points, { chartSource, liveItem, nowSec, refPrice, liveRefTs, compatibilityCheck = isLivePointCompatibleWithChart }) {
  if (!Array.isArray(points) || !points.length) return points || [];
  const itSrc = normalizeHistorySourceTag(liveItem?.src);
  if (refPrice > 0 && liveRefTs > 1500000000 && liveRefTs <= nowSec + 60) {
    const lastPt = points[points.length - 1];
    const roundedRef = Math.round(refPrice);
    if (lastPt && compatibilityCheck(chartSource, itSrc, lastPt[1], roundedRef, 0.015)) {
      if (liveRefTs > lastPt[0]) {
        return [...points, [liveRefTs, roundedRef]];
      }
      if (liveRefTs === lastPt[0]) {
        const copy = points.slice();
        copy[copy.length - 1] = [lastPt[0], roundedRef];
        return copy;
      }
    }
  }
  return points;
}

export const HISTORY_BUNDLE_KEY = 'charts:bundle:v1';
export const HISTORY_BUNDLE_VERSION = 1;
// فهرست ۱۵ دارایی پرمخاطب ویترین برای پیش‌ساخت نوبتی و بودجه‌دار در Cron (سازگار با سقف پلن رایگان کلادفلر)
export const PRECOMPUTED_HISTORY_ASSET_IDS = [
  'usd', 'usdt', 'eur', 'aed',
  'gold18', 'coin', 'halfcoin', 'quartercoin', 'gram',
  'btc', 'eth', 'sol', 'bnb', 'xrp', 'ton'
];
// فهرست کامل ویترین: ۱۵ دارایی پرمخاطب + تمام ارزهای فیات، طلا، سکه و تتر داخلی برای پیش‌ساخت بدون کوئری DB سمت کاربر
export const SHOWCASE_HISTORY_ASSET_IDS = Array.from(new Set([
  ...PRECOMPUTED_HISTORY_ASSET_IDS,
  ...D1_HISTORY_ASSET_IDS
]));
export const PRECOMPUTED_HISTORY_RANGES = ['1H', '1D', '3D', '1W', '1M', '1Y', '3Y'];
export const STOREFRONT_HISTORY_TTL_SEC = {
  '1H': 300,
  '1D': 300,
  '3D': 1800,
  '1W': 1800,
  '1M': 7200,
  '1Y': 21600,
  '3Y': 43200,
  'ALL': 43200
};
export function getStorefrontHistoryTtlSec(range) {
  return STOREFRONT_HISTORY_TTL_SEC[range] || 300;
}

function hashPointsCompact(points) {
  if (!Array.isArray(points) || !points.length) return '0';
  let h = 2166136261;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (!Array.isArray(p)) continue;
    const t = Math.floor(Number(p[0]) || 0);
    const v = Number(p[1]) || 0;
    h ^= t & 0xffffffff;
    h = Math.imul(h, 16777619) >>> 0;
    h ^= Math.round(v * 10000) & 0xffffffff;
    h = Math.imul(h, 16777619) >>> 0;
  }
  const first = points[0] || [];
  const last = points[points.length - 1] || [];
  return `${points.length}:${first[0] || 0},${first[1] || 0}:${last[0] || 0},${last[1] || 0}:${h.toString(36)}`;
}

export function computeSingleChartSignature(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const pts = Array.isArray(payload.points) ? payload.points : [];
  return [
    payload.id || '',
    payload.range || '',
    payload.source || '',
    payload.chartSource || '',
    payload.stale ? 1 : 0,
    payload.unavailable ? 1 : 0,
    hashPointsCompact(pts)
  ].join('|');
}

export function computeHistoryBundleSignature(assets = {}) {
  if (!assets || typeof assets !== 'object') return '';
  const parts = [];
  for (const id of Object.keys(assets).sort()) {
    const rMap = assets[id];
    if (!rMap || typeof rMap !== 'object') continue;
    for (const r of Object.keys(rMap).sort()) {
      const entry = rMap[r];
      const dataObj = entry && typeof entry === 'object'
        ? (entry.data && typeof entry.data === 'object'
            ? entry.data
            : (entry.payload && typeof entry.payload === 'object' ? entry.payload : entry))
        : null;
      if (!dataObj || !Array.isArray(dataObj.points) || dataObj.points.length < 2) continue;
      parts.push(`${id}:${r}:${computeSingleChartSignature(dataObj)}`);
    }
  }
  return parts.join(';');
}

export function emptyHistoryBundle() {
  return {
    version: HISTORY_BUNDLE_VERSION,
    bundleId: null,
    bundleSeq: 0,
    updatedAt: 0,
    checkedAt: 0,
    sig: '',
    assets: {}
  };
}

export function normalizeHistoryBundleMeta(bundle) {
  if (!bundle || typeof bundle !== 'object') return emptyHistoryBundle();
  const rawAssets = bundle.assets && typeof bundle.assets === 'object' ? bundle.assets : {};
  const assets = {};
  let hasAny = false;
  for (const id of Object.keys(rawAssets)) {
    const rMap = rawAssets[id];
    if (!rMap || typeof rMap !== 'object') continue;
    const cleanRanges = {};
    for (const r of Object.keys(rMap)) {
      const entry = rMap[r];
      if (!entry || typeof entry !== 'object') continue;
      const dataObj = entry.data && typeof entry.data === 'object'
        ? entry.data
        : (entry.payload && typeof entry.payload === 'object' ? entry.payload : entry);
      if (!Array.isArray(dataObj.points) || dataObj.points.length < 2) continue;
      cleanRanges[r] = {
        cachedAt: Number(entry.cachedAt) || Number(entry.builtAt) || Number(bundle.updatedAt) || Number(bundle.checkedAt) || 0,
        data: dataObj
      };
      hasAny = true;
    }
    if (Object.keys(cleanRanges).length > 0) {
      assets[id] = cleanRanges;
    }
  }
  const updatedAt = hasAny ? Math.max(0, Math.floor(Number(bundle.updatedAt) || 0)) : 0;
  const checkedAt = hasAny ? Math.max(0, Math.floor(Number(bundle.checkedAt || bundle.updatedAt) || 0)) : 0;
  const bundleSeq = hasAny ? Math.max(1, Math.floor(Number(bundle.bundleSeq) || 1)) : 0;
  const bundleId = hasAny
    ? (typeof bundle.bundleId === 'string' && bundle.bundleId.trim()
        ? bundle.bundleId.trim()
        : `hbundle_${checkedAt || updatedAt || 0}_${bundleSeq}`)
    : null;
  const sig = hasAny
    ? (typeof bundle.sig === 'string' && bundle.sig ? bundle.sig : computeHistoryBundleSignature(assets))
    : '';
  return {
    version: Number(bundle.version) || HISTORY_BUNDLE_VERSION,
    bundleId,
    bundleSeq,
    updatedAt,
    checkedAt,
    sig,
    assets
  };
}

/**
 * یکتاسازی نقاط سری زمانی بر اساس زمان (bucket_ts / day_ts) مستقل از نام API.
 * منبع (`src`) فقط به‌عنوان متادیتای ممیزی حفظ می‌شود و نباید تاریخچه یک دارایی را دوپاره کند.
 */
export function dedupeHistoryByTimestamp(rawPoints, {
  preferredSources = ['tabloo', 'nerkhara', 'bonbast', 'iran_market'],
  bucketSec = 0,
  minTs = 1262304000,
  maxTs = Number.MAX_SAFE_INTEGER,
  maxSourceSwitchJumpPct = 0.25,
  preserveOhlc = false
} = {}) {
  if (!Array.isArray(rawPoints) || !rawPoints.length) return [];
  const prioMap = new Map();
  preferredSources.forEach((s, idx) => prioMap.set(normalizeHistorySourceTag(s), idx));
  const rankOf = (src) => {
    const k = normalizeHistorySourceTag(src);
    return prioMap.has(k) ? prioMap.get(k) : 999;
  };

  const extractOhlc = (pt, closePrice) => {
    if (!pt || Array.isArray(pt) || typeof pt !== 'object') {
      return { open: null, high: null, low: null, close: closePrice, hasOhlc: false, ohlcComplete: false, quality: 'close_only' };
    }
    const rawOpen = preservePricePrecision(pt.open ?? pt.openPrice ?? pt.open_price);
    const rawHigh = preservePricePrecision(pt.high ?? pt.highPrice ?? pt.high_price);
    const rawLow = preservePricePrecision(pt.low ?? pt.lowPrice ?? pt.low_price);
    const qualityStr = String(pt.quality || '').trim();
    const flaggedCloseOnly = /(?:^|,)\s*close_only\s*(?:,|$)/i.test(qualityStr);
    const explicitFlag = typeof pt.hasOhlc === 'boolean' ? pt.hasOhlc : (typeof pt.ohlcComplete === 'boolean' ? pt.ohlcComplete : null);
    const allPositive =
      Number.isFinite(rawOpen) && rawOpen > 0 &&
      Number.isFinite(rawHigh) && rawHigh > 0 &&
      Number.isFinite(rawLow) && rawLow > 0;
    const consistent =
      allPositive &&
      rawHigh >= Math.max(rawOpen, closePrice) &&
      rawLow <= Math.min(rawOpen, closePrice) &&
      rawHigh >= rawLow;
    const hasOhlc = explicitFlag === false || flaggedCloseOnly ? false : consistent;
    if (!hasOhlc) {
      return {
        open: null,
        high: null,
        low: null,
        close: closePrice,
        hasOhlc: false,
        ohlcComplete: false,
        quality: qualityStr || 'close_only'
      };
    }
    return {
      open: rawOpen,
      high: rawHigh,
      low: rawLow,
      close: closePrice,
      hasOhlc: true,
      ohlcComplete: true,
      quality: qualityStr || 'ohlc'
    };
  };

  const byTs = new Map();
  for (const pt of rawPoints) {
    if (!pt) continue;
    let ts = Array.isArray(pt) ? Number(pt[0]) : Number(pt.ts ?? pt.dayTs ?? pt.bucket_ts ?? pt.t);
    if (!Number.isFinite(ts)) continue;
    if (ts > 1e11) ts = Math.floor(ts / 1000);
    ts = Math.floor(ts);
    if (bucketSec > 0) ts = Math.floor(ts / bucketSec) * bucketSec;
    if (ts < minTs || ts > maxTs) continue;
    const price = preservePricePrecision(Array.isArray(pt) ? pt[1] : (pt.price ?? pt.closePrice ?? pt.close_price ?? pt.close));
    if (!(price > 0)) continue;
    const src = normalizeHistorySourceTag(Array.isArray(pt) ? pt[2] : (pt.src ?? pt.source));
    const ohlc = preserveOhlc ? extractOhlc(pt, price) : null;
    const volume = preserveOhlc && !Array.isArray(pt) && Number.isFinite(Number(pt.volume)) && Number(pt.volume) >= 0 ? Number(pt.volume) : null;
    const ticks = preserveOhlc && !Array.isArray(pt) && Number.isFinite(Number(pt.ticks)) && Number(pt.ticks) >= 0 ? Math.floor(Number(pt.ticks)) : null;
    const currency = preserveOhlc && !Array.isArray(pt) && pt.currency ? String(pt.currency) : '';
    const unit = preserveOhlc && !Array.isArray(pt) && pt.unit ? String(pt.unit) : '';
    const dateJalali = preserveOhlc && !Array.isArray(pt) && pt.dateJalali ? String(pt.dateJalali) : (preserveOhlc && !Array.isArray(pt) && pt.date_jalali ? String(pt.date_jalali) : '');
    const upstreamSource = preserveOhlc && !Array.isArray(pt) && (pt.upstreamSource || pt.upstream_source) ? String(pt.upstreamSource || pt.upstream_source) : '';

    const prev = byTs.get(ts);
    const shouldReplace =
      !prev ||
      rankOf(src) < rankOf(prev.src) ||
      (preserveOhlc && rankOf(src) === rankOf(prev.src) && ohlc?.hasOhlc && !prev.ohlc?.hasOhlc);
    if (shouldReplace) {
      byTs.set(ts, { ts, price, src, ohlc, volume, ticks, currency, unit, dateJalali, upstreamSource });
    }
  }

  const ordered = [...byTs.values()].sort((a, b) => a.ts - b.ts);
  const formatItem = (x) => {
    if (preserveOhlc) {
      return {
        ts: x.ts,
        open: x.ohlc?.hasOhlc ? x.ohlc.open : null,
        high: x.ohlc?.hasOhlc ? x.ohlc.high : null,
        low: x.ohlc?.hasOhlc ? x.ohlc.low : null,
        close: x.price,
        price: x.price,
        hasOhlc: Boolean(x.ohlc?.hasOhlc),
        ohlcComplete: Boolean(x.ohlc?.ohlcComplete),
        quality: x.ohlc?.quality || 'close_only',
        src: x.src,
        ...(x.upstreamSource ? { upstreamSource: x.upstreamSource } : {}),
        ...(x.volume !== null ? { volume: x.volume } : {}),
        ...(x.ticks !== null ? { ticks: x.ticks } : {}),
        ...(x.currency ? { currency: x.currency } : {}),
        ...(x.unit ? { unit: x.unit } : {}),
        ...(x.dateJalali ? { dateJalali: x.dateJalali } : {})
      };
    }
    return x.src ? [x.ts, x.price, x.src] : [x.ts, x.price];
  };

  if (ordered.length < 3 || !(maxSourceSwitchJumpPct > 0)) {
    return ordered.map(formatItem);
  }

  // گارد پرش مصنوعی در صورت تغییر منبع در یک تک‌نقطه وسط سری
  const cleaned = [ordered[0]];
  for (let i = 1; i < ordered.length - 1; i++) {
    const prev = cleaned[cleaned.length - 1];
    const cur = ordered[i];
    const next = ordered[i + 1];
    const switched = cur.src && prev.src && cur.src !== prev.src;
    if (switched) {
      const ref = (prev.price + next.price) / 2;
      const diffNeighbors = Math.abs(next.price - prev.price) / Math.max(prev.price, next.price, 1e-12);
      if (diffNeighbors <= 0.08 && ref > 0 && Math.abs(cur.price - ref) / ref > maxSourceSwitchJumpPct) {
        continue;
      }
    }
    cleaned.push(cur);
  }
  cleaned.push(ordered[ordered.length - 1]);
  return cleaned.map(formatItem);
}

/**
 * ادغام غیرمخرب تاریخچه روزانه قدیمی (`price_history_daily`) و تاریخچه خام کاتالوگ (`source_history_daily`)
 * با کنترل هم‌واحدبودن ارز/مقیاس و اولویت منبع اصلی (Tabloo) بدون تولید ردیف تکراری.
 * در حالت پیش‌فرض آرایه `[ts, price, src]` برمی‌گرداند؛ با `preserveOhlc: true` آبجکت کندل کامل همراه `hasOhlc` برمی‌گردد.
 */
export function mergeUnifiedDailyHistory({
  assetId = '',
  legacyDailyRows = [],
  sourceDailyRows = [],
  expectedCurrency = 'IRT',
  preferredSources = ['tabloo', 'nerkhara', 'bonbast', 'iran_market'],
  minTs = 1262304000,
  maxTs = Number.MAX_SAFE_INTEGER,
  preserveOhlc = false
} = {}) {
  const targetCur = assetId
    ? resolveCanonicalCurrency({ id: assetId, rawCurrency: expectedCurrency || 'IRT' })
    : String(expectedCurrency || 'IRT').trim().toUpperCase();
  const combined = [];

  for (const r of (Array.isArray(legacyDailyRows) ? legacyDailyRows : [])) {
    if (Array.isArray(r)) {
      combined.push({ ts: r[0], price: r[1], src: r[2] || '', hasOhlc: false, quality: 'close_only' });
    } else if (r && typeof r === 'object') {
      const scaled = assetId ? applyCanonicalOhlcScale(r, { id: assetId }) : r;
      combined.push({
        ts: r.day_ts ?? r.dayTs ?? r.t,
        open: scaled.open_price ?? scaled.openPrice ?? scaled.open,
        high: scaled.high_price ?? scaled.highPrice ?? scaled.high,
        low: scaled.low_price ?? scaled.lowPrice ?? scaled.low,
        price: scaled.price ?? scaled.close_price ?? scaled.closePrice,
        src: r.src ?? r.source ?? '',
        quality: r.quality || ''
      });
    }
  }

  for (const r of (Array.isArray(sourceDailyRows) ? sourceDailyRows : [])) {
    if (!r || typeof r !== 'object') continue;
    const rawCur = String(r.currency || '').trim().toUpperCase();
    const rowCur = assetId ? resolveCanonicalCurrency({ id: assetId, rawCurrency: rawCur }) : rawCur;
    // جلوگیری از اختلاط واحدهای ناسازگار (مثلاً USD یا POINTS با IRT)
    if (targetCur && targetCur !== 'UNKNOWN' && rowCur && rowCur !== 'UNKNOWN' && rowCur !== targetCur) {
      continue;
    }
    const scaledRow = assetId ? applyCanonicalOhlcScale(r, { id: assetId }) : r;
    const rawClose = scaledRow.close_price ?? scaledRow.closePrice ?? scaledRow.price;
    const scaledPrice = assetId && scaledRow === r ? applyCanonicalPriceScale(rawClose, { id: assetId }) : rawClose;
    combined.push({
      ts: r.day_ts ?? r.dayTs ?? r.t,
      open: scaledRow.open_price ?? scaledRow.openPrice ?? scaledRow.open,
      high: scaledRow.high_price ?? scaledRow.highPrice ?? scaledRow.high,
      low: scaledRow.low_price ?? scaledRow.lowPrice ?? scaledRow.low,
      price: scaledPrice,
      src: r.source ?? r.src ?? 'tabloo',
      upstreamSource: r.upstream_source ?? r.upstreamSource ?? '',
      volume: r.volume,
      ticks: r.ticks,
      currency: rowCur || rawCur,
      unit: r.unit || '',
      quality: r.quality || '',
      dateJalali: r.date_jalali ?? r.dateJalali ?? ''
    });
  }

  return dedupeHistoryByTimestamp(combined, {
    preferredSources,
    bucketSec: 86400,
    minTs,
    maxTs,
    preserveOhlc
  });
}
