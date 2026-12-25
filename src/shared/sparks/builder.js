// Shared server-side sparkline snapshot builder with explicit runtime adapters (runtime-independent)
import {
  ALL_DOMESTIC_IDS,
  PRIORITY_SPARK_CRYPTO_IDS,
  preservePricePrecision
} from '../market/index.js';
import {
  normalizeHistorySourceTag,
  selectConsistentIntradaySeries,
  isLivePointCompatibleWithChart,
  validateHistoryPoints
} from '../history/series.js';
import {
  SPARKS_SNAPSHOT_VERSION,
  SPARK_MAX_POINTS,
  SPARK_WINDOW_SEC,
  downsampleSparkPoints,
  hasSparkSeriesGap,
  mergeRollingSparkPoints,
  emptySparksSnapshot,
  normalizeSparksSnapshotMeta
} from './normalize.js';

const CRYPTO_EXCHANGE_TAGS = new Set(['binance', 'kucoin', 'okx', 'gate']);

export const DOMESTIC_SPARK_PRIORITY = [
  'usd', 'eur', 'gbp', 'aed', 'try', 'gold18', 'gold24', 'coin', 'gram', 'silver999',
  'bahar', 'halfcoin', 'quartercoin', 'gramcoin'
];

export function rankCryptoSparkBackfillCandidates(candidates, items = {}) {
  const priorityRank = new Map();
  const assignRank = (id) => {
    if (id && !priorityRank.has(id)) priorityRank.set(id, priorityRank.size);
  };
  PRIORITY_SPARK_CRYPTO_IDS.slice(0, 8).forEach(assignRank);
  const cryptoRows = Object.entries(items)
    .filter(([id, it]) => id !== 'usdt' && it && it.crypto && it.unit === 'USDT' && Number(it.price) > 0);
  const topGainers = cryptoRows
    .filter(([, it]) => Number(it.change) > 0)
    .sort((a, b) => (Number(b[1].change) || 0) - (Number(a[1].change) || 0))
    .slice(0, 8);
  const topLosers = cryptoRows
    .filter(([, it]) => Number(it.change) < 0)
    .sort((a, b) => (Number(a[1].change) || 0) - (Number(b[1].change) || 0))
    .slice(0, 8);
  for (let k = 0; k < 8; k++) {
    if (topGainers[k]) assignRank(topGainers[k][0]);
    if (topLosers[k]) assignRank(topLosers[k][0]);
  }
  PRIORITY_SPARK_CRYPTO_IDS.slice(8).forEach(assignRank);

  return candidates.slice().sort((a, b) => {
    const ra = priorityRank.has(a) ? priorityRank.get(a) : 9999;
    const rb = priorityRank.has(b) ? priorityRank.get(b) : 9999;
    if (ra !== rb) return ra - rb;
    return (Number(items[b]?.vol) || 0) - (Number(items[a]?.vol) || 0);
  });
}

export async function buildSparksSnapshot({
  prevSnap = null,
  items = {},
  nowSec = Math.floor(Date.now() / 1000),
  domesticSeriesMap = new Map(),
  adapters = {},
  options = {}
}) {
  const prevSparks = (prevSnap && prevSnap.sparks && typeof prevSnap.sparks === 'object') ? prevSnap.sparks : {};
  if (!items || (!Object.keys(items).length && !Object.keys(prevSparks).length)) {
    return {
      snapshot: prevSnap || emptySparksSnapshot(),
      changed: false,
      remainingCandidates: 0,
      attempted: 0,
      aborted: false
    };
  }

  const skipSparksBackfill = Boolean(options.skipSparksBackfill);
  const enableDomArchiveBackfill = options.sparseDomArchiveBackfill !== undefined
    ? Boolean(options.sparseDomArchiveBackfill)
    : !skipSparksBackfill;
  const maxCryptoBackfill = Math.max(0, Number(options.maxCryptoBackfill ?? 16));
  const domBackfillCap = options.domBackfillCap == null ? Infinity : Math.max(0, Number(options.domBackfillCap));
  const sortDomByPriority = Boolean(options.sortDomByPriority);
  const cryptoConcurrency = Math.max(1, Number(options.cryptoConcurrency ?? 4));
  const shouldAbort = typeof adapters.shouldAbort === 'function' ? adapters.shouldAbort : () => false;
  const canAttemptBackfill = typeof adapters.canAttemptBackfill === 'function' ? adapters.canAttemptBackfill : () => true;
  const onBackfillResult = typeof adapters.onBackfillResult === 'function' ? adapters.onBackfillResult : () => {};

  const nextSparks = {};
  for (const [id, entry] of Object.entries(prevSparks)) {
    if (items[id] || ALL_DOMESTIC_IDS.includes(id)) {
      nextSparks[id] = {
        r: entry?.r || '1D',
        p: Array.isArray(entry?.p) ? entry.p.slice() : [],
        ...(entry?.s ? { s: entry.s } : {}),
        ...(entry?.u ? { u: entry.u } : {})
      };
    }
  }

  // ۱. اسپارک‌لاین دارایی‌های داخلی (یک منبع پیوسته)
  const sparseDomIds = [];
  for (const id of ALL_DOMESTIC_IDS) {
    if (id === 'usdt') continue;
    const item = items[id];
    const curSrc = normalizeHistorySourceTag(item?.src);
    const seriesEntry = domesticSeriesMap instanceof Map ? domesticSeriesMap.get(id) : domesticSeriesMap?.[id];
    const rawPts = Array.isArray(seriesEntry) ? seriesEntry : (Array.isArray(seriesEntry?.pts) ? seriesEntry.pts : []);
    const rangeUsed = (!Array.isArray(seriesEntry) && seriesEntry?.range)
      ? seriesEntry.range
      : (rawPts.length >= 2 ? '1D' : (nextSparks[id]?.r || '1D'));
    const windowSec = rangeUsed === '1W' ? 7 * 86400 : SPARK_WINDOW_SEC;
    const curPrice = item && Number(item.price) > 0 ? preservePricePrecision(item.price) : 0;
    const rawTs = item ? Math.floor(Number(item.sourceTimestamp || item.t || nowSec)) : nowSec;
    const curTs = (rawTs > 1500000000 && rawTs <= nowSec + 60) ? rawTs : nowSec;
    const livePt = curPrice > 0 ? [curTs, curPrice, curSrc] : null;

    if (rawPts.length >= 2) {
      const consistent = selectConsistentIntradaySeries(rawPts, {
        preferredSource: curSrc,
        minTs: nowSec - windowSec,
        maxTs: nowSec + 60,
        livePoint: livePt
      });
      const merged = downsampleSparkPoints(consistent.points, SPARK_MAX_POINTS);
      if (merged.length >= 2) {
        nextSparks[id] = {
          r: rangeUsed,
          p: merged,
          s: 'd1_intraday',
          ...(consistent.canonicalSource ? { u: consistent.canonicalSource } : {})
        };
        if (rangeUsed === '1D' && merged[0][0] > nowSec - SPARK_WINDOW_SEC + 7200 && curPrice > 0 && !skipSparksBackfill && canAttemptBackfill(`dom:${id}`, nowSec)) {
          sparseDomIds.push(id);
        }
      } else if (curPrice > 0 && !skipSparksBackfill && canAttemptBackfill(`dom:${id}`, nowSec)) {
        sparseDomIds.push(id);
      }
    } else if (Array.isArray(nextSparks[id]?.p) && nextSparks[id].p.length >= 2) {
      const prevUpSrc = normalizeHistorySourceTag(nextSparks[id]?.u);
      const taggedPrev = nextSparks[id].p.map((pt) => (prevUpSrc ? [pt[0], pt[1], prevUpSrc] : pt));
      const consistent = selectConsistentIntradaySeries(taggedPrev, {
        preferredSource: prevUpSrc || curSrc,
        minTs: nowSec - windowSec,
        maxTs: nowSec + 60,
        livePoint: livePt
      });
      const prevRangeUsed = nextSparks[id]?.r || '1D';
      const merged = downsampleSparkPoints(consistent.points, SPARK_MAX_POINTS);
      if (merged.length >= 2) {
        nextSparks[id] = {
          r: prevRangeUsed,
          p: merged,
          s: nextSparks[id]?.s || 'rolling',
          ...(consistent.canonicalSource ? { u: consistent.canonicalSource } : {})
        };
        if ((nextSparks[id].r === '1D') && merged[0][0] > nowSec - SPARK_WINDOW_SEC + 7200 && curPrice > 0 && !skipSparksBackfill && canAttemptBackfill(`dom:${id}`, nowSec)) {
          sparseDomIds.push(id);
        }
      } else if (curPrice > 0 && !skipSparksBackfill && canAttemptBackfill(`dom:${id}`, nowSec)) {
        sparseDomIds.push(id);
      }
    } else if (curPrice > 0 && !skipSparksBackfill && canAttemptBackfill(`dom:${id}`, nowSec)) {
      sparseDomIds.push(id);
    }
  }

  // تکمیل کنترل‌شده دارایی‌های داخلی در شروع سرد یا بازار کم‌تیک از آرشیو هم‌منبع ۱ روزه
  if (sparseDomIds.length > 0 && enableDomArchiveBackfill && !skipSparksBackfill && typeof adapters.fetchDomestic1DArchive === 'function') {
    const orderedDom = sortDomByPriority
      ? sparseDomIds.slice().sort((a, b) => {
          const ia = DOMESTIC_SPARK_PRIORITY.indexOf(a);
          const ib = DOMESTIC_SPARK_PRIORITY.indexOf(b);
          return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
        })
      : sparseDomIds;
    const domBatch = Number.isFinite(domBackfillCap) ? orderedDom.slice(0, domBackfillCap) : orderedDom;
    for (let i = 0; i < domBatch.length; i += 4) {
      if (shouldAbort()) break;
      const chunk = domBatch.slice(i, i + 4);
      await Promise.allSettled(chunk.map(async (id) => {
        const item = items[id];
        if (!item || !(Number(item.price) > 0)) return;
        const archRes = await adapters.fetchDomestic1DArchive(id, item);
        const pts = downsampleSparkPoints(archRes?.points || [], SPARK_MAX_POINTS);
        if (pts.length >= 2 && (!nextSparks[id] || pts[0][0] <= (nextSparks[id]?.p?.[0]?.[0] || Infinity) - 1800 || (nextSparks[id]?.p?.length || 0) < 2)) {
          nextSparks[id] = {
            r: '1D',
            p: pts,
            s: archRes.source || 'd1_intraday',
            ...(archRes.chartSource ? { u: archRes.chartSource } : {})
          };
          onBackfillResult(`dom:${id}`, true, nowSec);
        } else {
          onBackfillResult(`dom:${id}`, false, nowSec);
        }
      }));
    }
  }

  // ۲. اسپارک‌لاین تتر (ترکیب هم‌منبع سابقه قبلی + تاریخچه کوتاه‌مدت + در صورت کمبود، دریافت Wallex 1D)
  if (items.usdt && Number(items.usdt.price) > 0) {
    const usdtPrice = preservePricePrecision(items.usdt.price);
    const usdtLiveSrc = normalizeHistorySourceTag(items.usdt.src);
    const rawUsdtTs = Math.floor(Number(items.usdt.sourceTimestamp || items.usdt.t || nowSec));
    const usdtTs = (rawUsdtTs > 1500000000 && rawUsdtTs <= nowSec + 60) ? rawUsdtTs : nowSec;
    const rawUsdtEntry = domesticSeriesMap instanceof Map ? domesticSeriesMap.get('usdt') : domesticSeriesMap?.usdt;
    const d1UsdtRaw = Array.isArray(rawUsdtEntry) ? rawUsdtEntry : (Array.isArray(rawUsdtEntry?.pts) ? rawUsdtEntry.pts : []);
    const d1Consistent = selectConsistentIntradaySeries(d1UsdtRaw, {
      preferredSource: usdtLiveSrc,
      minTs: nowSec - SPARK_WINDOW_SEC,
      maxTs: nowSec + 60,
      livePoint: [usdtTs, usdtPrice, usdtLiveSrc]
    });
    const prevUsdtConsistent = selectConsistentIntradaySeries(
      (nextSparks.usdt?.p || []).map((pt) => (nextSparks.usdt?.u ? [pt[0], pt[1], nextSparks.usdt.u] : pt)),
      {
        preferredSource: normalizeHistorySourceTag(nextSparks.usdt?.u) || usdtLiveSrc,
        minTs: nowSec - SPARK_WINDOW_SEC,
        maxTs: nowSec + 60,
        livePoint: [usdtTs, usdtPrice, usdtLiveSrc]
      }
    );
    const d1Pts = d1Consistent.points || [];
    const prevPts = prevUsdtConsistent.points || [];
    const d1Span = d1Pts.length >= 2 ? d1Pts[d1Pts.length - 1][0] - d1Pts[0][0] : 0;
    const prevSpan = prevPts.length >= 2 ? prevPts[prevPts.length - 1][0] - prevPts[0][0] : 0;
    const d1CoversPrevLeft = d1Pts.length >= 2 && prevPts.length >= 2 && d1Pts[0][0] <= prevPts[0][0] + 3600;
    const useD1 = prevPts.length < 2 || (
      d1Pts.length >= 2 &&
      (d1Span > prevSpan + 3600 || (d1CoversPrevLeft && d1Pts.length >= prevPts.length))
    );
    let usdtPts = downsampleSparkPoints(useD1 ? d1Pts : prevPts, SPARK_MAX_POINTS);
    let usdtSrc = useD1 ? (d1Pts.length ? 'd1_intraday' : 'rolling') : (nextSparks.usdt?.s || 'rolling');
    let usdtUpSrc = useD1
      ? (d1Consistent.canonicalSource || usdtLiveSrc)
      : (normalizeHistorySourceTag(nextSparks.usdt?.u) || usdtLiveSrc);

    if ((usdtPts.length < 6 || hasSparkSeriesGap(usdtPts, nowSec, { maxHeadGapSec: 7200 })) && !skipSparksBackfill && canAttemptBackfill('usdt', nowSec) && typeof adapters.fetchUsdt1DWallex === 'function') {
      let usdtFilled = false;
      try {
        const wPts = await adapters.fetchUsdt1DWallex(usdtPrice);
        if (Array.isArray(wPts) && wPts.length >= 2) {
          const liveWallexPrice = (!usdtLiveSrc || usdtLiveSrc === 'wallex' || usdtLiveSrc === 'wallex_depth_mid') ? usdtPrice : 0;
          const mergedWallex = liveWallexPrice > 0
            ? mergeRollingSparkPoints(wPts, usdtTs, liveWallexPrice, { windowSec: SPARK_WINDOW_SEC, maxPoints: SPARK_MAX_POINTS, minStepSec: 3600 })
            : downsampleSparkPoints(wPts, SPARK_MAX_POINTS);
          if (mergedWallex.length >= 2) {
            const wallexSpan = mergedWallex[mergedWallex.length - 1][0] - mergedWallex[0][0];
            const curSpan = usdtPts.length >= 2 ? usdtPts[usdtPts.length - 1][0] - usdtPts[0][0] : 0;
            if (usdtPts.length < 2 || mergedWallex[0][0] <= usdtPts[0][0] - 1800 || wallexSpan > curSpan + 1800 || usdtPts.length < 6) {
              usdtPts = mergedWallex;
              usdtSrc = 'wallex';
              usdtUpSrc = 'wallex';
              usdtFilled = mergedWallex.length >= 6 && !hasSparkSeriesGap(mergedWallex, nowSec, { maxHeadGapSec: 7200 });
            }
          }
        }
      } catch {}
      onBackfillResult('usdt', usdtFilled, nowSec);
    }
    if (usdtPts.length >= 2) {
      nextSparks.usdt = {
        r: '1D',
        p: usdtPts,
        s: usdtSrc,
        ...(usdtUpSrc ? { u: usdtUpSrc } : {})
      };
    }
  }

  // ۳. به‌روزرسانی غلتان (Rolling 24h) تمام رمزارزها با قیمت لحظه‌ای جدید بدون هیچ درخواست خارجی اضافه
  const backfillCandidates = [];
  for (const [id, item] of Object.entries(items)) {
    if (id === 'usdt' || !item || !item.crypto || item.unit !== 'USDT' || !(Number(item.price) > 0)) continue;
    const curPrice = preservePricePrecision(item.price);
    const rawTs = Math.floor(Number(item.sourceTimestamp || item.t || nowSec));
    const curTs = (rawTs > 1500000000 && rawTs <= nowSec + 60) ? rawTs : nowSec;
    const prevArr = Array.isArray(nextSparks[id]?.p) ? nextSparks[id].p : [];
    const prevUpSrc = normalizeHistorySourceTag(nextSparks[id]?.u || nextSparks[id]?.s);
    const liveCryptoSrc = normalizeHistorySourceTag(item.src);
    const lastPrevPrice = prevArr.length ? Number(prevArr[prevArr.length - 1]?.[1] || 0) : 0;
    const canAppendLive = !prevArr.length || isLivePointCompatibleWithChart(prevUpSrc, liveCryptoSrc, lastPrevPrice, curPrice, 0.025);
    const merged = canAppendLive
      ? mergeRollingSparkPoints(prevArr, curTs, curPrice, { windowSec: SPARK_WINDOW_SEC, maxPoints: SPARK_MAX_POINTS, minStepSec: 1800 })
      : downsampleSparkPoints(prevArr, SPARK_MAX_POINTS);
    if (merged.length >= 1) {
      nextSparks[id] = {
        r: '1D',
        p: merged,
        s: nextSparks[id]?.s || 'rolling',
        ...(prevUpSrc || liveCryptoSrc ? { u: prevUpSrc || liveCryptoSrc } : {})
      };
    }
    const exchangeSwitched = Boolean(
      prevUpSrc &&
      liveCryptoSrc &&
      prevUpSrc !== liveCryptoSrc &&
      CRYPTO_EXCHANGE_TAGS.has(prevUpSrc) &&
      CRYPTO_EXCHANGE_TAGS.has(liveCryptoSrc)
    );
    if ((merged.length < 6 || hasSparkSeriesGap(merged, nowSec) || exchangeSwitched) && !skipSparksBackfill && canAttemptBackfill(id, nowSec)) {
      backfillCandidates.push(id);
    }
  }

  // ۴. تکمیل تدریجی رمزارزهای بدون سابقه با اولویت‌بندی (رمزارزهای محبوب، بیشترین رشد/افت، حجم معاملات)
  let attempted = 0;
  const cryptoKlineFetcher = typeof adapters.fetchCrypto1DKlines === 'function'
    ? adapters.fetchCrypto1DKlines
    : (typeof adapters.fetchCrypto1HKlines === 'function' ? adapters.fetchCrypto1HKlines : null);
  if (backfillCandidates.length > 0 && maxCryptoBackfill > 0 && !skipSparksBackfill && cryptoKlineFetcher) {
    const ranked = rankCryptoSparkBackfillCandidates(backfillCandidates, items);
    const batch = ranked.slice(0, maxCryptoBackfill);
    attempted = batch.length;
    for (let i = 0; i < batch.length; i += cryptoConcurrency) {
      if (shouldAbort()) break;
      const chunk = batch.slice(i, i + cryptoConcurrency);
      await Promise.allSettled(chunk.map(async (id) => {
        const item = items[id];
        const rawTs = Math.floor(Number(item?.sourceTimestamp || item?.t || nowSec));
        const curTs = (rawTs > 1500000000 && rawTs <= nowSec + 60) ? rawTs : nowSec;
        let filled = false;
        try {
          const res = await cryptoKlineFetcher(id, item);
          if (res && Array.isArray(res.points) && res.srcName) {
            const allowCryptoLive = !item?.src || normalizeHistorySourceTag(item.src) === normalizeHistorySourceTag(res.srcName);
            const validated = validateHistoryPoints(res.points, '1D', nowSec, false, Number(item.price) || 0, allowCryptoLive, curTs);
            if (validated.length >= 2) {
              const merged = allowCryptoLive
                ? mergeRollingSparkPoints(validated, curTs, item.price, { windowSec: SPARK_WINDOW_SEC, maxPoints: SPARK_MAX_POINTS, minStepSec: 1800 })
                : downsampleSparkPoints(validated, SPARK_MAX_POINTS);
              if (merged.length >= 2) {
                nextSparks[id] = { r: '1D', p: merged, s: res.srcName, u: res.srcName };
                filled = merged.length >= 6 && !hasSparkSeriesGap(merged, nowSec);
              }
            }
          }
        } catch {}
        onBackfillResult(id, filled, nowSec);
      }));
    }
  }

  if (shouldAbort()) {
    return {
      snapshot: prevSnap || emptySparksSnapshot(),
      changed: false,
      remainingCandidates: 0,
      attempted: 0,
      aborted: true
    };
  }

  // حذف دارایی‌هایی که هنوز کمتر از ۲ نقطه دارند (نمودار نامعتبر هرگز نمایش داده نمی‌شود)
  for (const [id, entry] of Object.entries(nextSparks)) {
    if (!entry || !Array.isArray(entry.p) || entry.p.length < 2) {
      delete nextSparks[id];
    }
  }

  if (!Object.keys(nextSparks).length) {
    return {
      snapshot: prevSnap || emptySparksSnapshot(),
      changed: false,
      remainingCandidates: Math.max(0, backfillCandidates.length - attempted),
      attempted,
      aborted: false
    };
  }

  const nextSeq = (Number(prevSnap?.snapshotSeq) || 0) + 1;
  const nextSnap = normalizeSparksSnapshotMeta({
    version: SPARKS_SNAPSHOT_VERSION,
    snapshotId: `spark_${nowSec}_${nextSeq}`,
    snapshotSeq: nextSeq,
    updatedAt: nowSec,
    checkedAt: nowSec,
    sparks: nextSparks
  });

  return {
    snapshot: nextSnap,
    changed: true,
    remainingCandidates: Math.max(0, backfillCandidates.length - attempted),
    attempted,
    aborted: false
  };
}
