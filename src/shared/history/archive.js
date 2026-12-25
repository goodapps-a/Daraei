// Shared domestic archive history extraction and single-source stitching (runtime-independent)
import {
  CHART_RANGES,
  IRAN_MARKET_MAP,
  NERKHARA_MAP,
  NERKH,
  DOMESTIC_EXTRA,
  preservePricePrecision,
  jalaliToGregorian,
  isPriceItemStale
} from '../market/index.js';
import {
  normalizeHistorySourceTag,
  isDomesticProviderSource,
  selectConsistentIntradaySeries,
  isArchiveAnchorCompatible,
  isLivePointCompatibleWithChart,
  parseArchiveRecTs,
  resampleHistoryPointsForRange
} from './series.js';

export function extractIranMarket1DAnchors(jIm, { windowStart, upperBoundTs, nowSec }) {
  if (!jIm) return [];
  const ptsOut = [];
  const records = Array.isArray(jIm?.data) ? jIm.data : jIm?.data?.records;
  const isToman = jIm?.meta?.unit === 'toman' || jIm?.meta?.currency === 'IRT';
  const div = isToman ? 1 : 10;
  if (Array.isArray(records) && records.length) {
    const recent = records.slice(-5);
    let prevCloseForWindow = null;
    for (const rec of recent) {
      const startTs = parseArchiveRecTs(rec);
      if (!startTs) continue;
      const openVal = Number(rec.open) > 0 ? preservePricePrecision(Number(rec.open) / div) : 0;
      const closeVal = Number(rec.close) > 0 ? preservePricePrecision(Number(rec.close) / div) : 0;
      if (startTs >= windowStart - 2 * 86400 && startTs <= windowStart && (closeVal > 0 || openVal > 0)) {
        prevCloseForWindow = closeVal || openVal;
      }
      if (openVal > 0 && startTs >= windowStart && startTs <= nowSec && startTs < upperBoundTs) {
        ptsOut.push([startTs, openVal]);
      }
      if (closeVal > 0) {
        const pubMs = typeof jIm?.meta?.published_at === 'string' ? Date.parse(jIm.meta.published_at) : NaN;
        const recEndTs = (rec === recent[recent.length - 1] && Number.isFinite(pubMs))
          ? Math.floor(pubMs / 1000)
          : (startTs + 45000);
        if (recEndTs >= windowStart && recEndTs <= nowSec && recEndTs < upperBoundTs) {
          ptsOut.push([recEndTs, closeVal]);
        }
      }
    }
    if (prevCloseForWindow && prevCloseForWindow > 0 && windowStart < upperBoundTs) {
      ptsOut.unshift([windowStart, prevCloseForWindow]);
    }
  }
  return ptsOut;
}

export function extractNerkhara1DAnchors(nj, { windowStart, upperBoundTs, nowSec }) {
  if (!nj) return [];
  const ptsOut = [];
  const pts = nj?.points;
  if (Array.isArray(pts) && pts.length) {
    const recentNa = pts.slice(-4);
    let bestVal = 0;
    for (const row of recentNa) {
      if (!Array.isArray(row) || row.length < 2) continue;
      const dStr = String(row[0] || '').trim();
      const v = preservePricePrecision(row[1]);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dStr) || !(v > 0)) continue;
      const ts = Math.floor(Date.parse(`${dStr}T12:00:00Z`) / 1000);
      if (ts >= windowStart - 2 * 86400 && ts <= windowStart + 43200) bestVal = v;
      if (ts >= windowStart && ts <= nowSec && ts < upperBoundTs) {
        ptsOut.push([ts, v]);
      }
    }
    if (bestVal > 0 && windowStart < upperBoundTs) {
      if (ptsOut.length && ptsOut[0][1] === bestVal) {
        ptsOut[0] = [windowStart, bestVal];
      } else if (!ptsOut.length || ptsOut[0][0] > windowStart + 3600) {
        ptsOut.unshift([windowStart, bestVal]);
      }
    }
  }
  return ptsOut;
}

export function extractIranMarketMultiDay(jIm, { minTs, nowSec, maxSlice }) {
  if (!jIm) return [];
  const records = Array.isArray(jIm?.data) ? jIm.data : jIm?.data?.records;
  const isToman = jIm?.meta?.unit === 'toman' || jIm?.meta?.currency === 'IRT';
  const div = isToman ? 1 : 10;
  if (!Array.isArray(records) || records.length < 2) return [];
  const effMinTs = minTs > 1500000000 ? Math.floor(minTs / 86400) * 86400 : minTs;
  const parsedOut = [];
  for (const rec of records) {
    const closeRaw = Number(rec.close);
    if (!(closeRaw > 0)) continue;
    const closeToman = preservePricePrecision(closeRaw / div);
    const baseTs = parseArchiveRecTs(rec);
    if (baseTs >= effMinTs && baseTs <= nowSec) {
      parsedOut.push([baseTs, closeToman]);
    }
  }
  parsedOut.sort((a, b) => a[0] - b[0]);
  return parsedOut.slice(-maxSlice);
}

export function extractNerkharaMultiDay(nj, { minTs, nowSec, maxSlice }) {
  if (!nj) return [];
  const pts = nj?.points;
  if (!Array.isArray(pts) || pts.length < 2) return [];
  const effMinTs = minTs > 1500000000 ? Math.floor(minTs / 86400) * 86400 : minTs;
  const parsedOut = [];
  for (const row of pts) {
    if (!Array.isArray(row) || row.length < 2) continue;
    const dateStr = String(row[0] || '').trim();
    const val = preservePricePrecision(row[1]);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !(val > 0)) continue;
    const ts = Math.floor(Date.parse(`${dateStr}T12:00:00Z`) / 1000);
    if (Number.isFinite(ts) && ts >= effMinTs && ts <= nowSec) {
      parsedOut.push([ts, val]);
    }
  }
  parsedOut.sort((a, b) => a[0] - b[0]);
  return parsedOut.slice(-maxSlice);
}

export function extractNerkhsanjMultiDay(ratesText, key, { minTs, nowSec, maxSlice }) {
  if (!ratesText || !key) return [];
  const marker = `"key":"${key}"`;
  const idx = ratesText.indexOf(marker);
  if (idx === -1) return [];
  const daysIdx = ratesText.indexOf('"days":', idx);
  const endDaysIdx = ratesText.indexOf(']]', daysIdx);
  if (daysIdx === -1 || endDaysIdx === -1) return [];
  try {
    const days = JSON.parse(ratesText.slice(daysIdx + 7, endDaysIdx + 2));
    const effMinTs = minTs > 1500000000 ? Math.floor(minTs / 86400) * 86400 : minTs;
    const parsedOut = [];
    for (const [d, v] of days) {
      const m = /^(\d{4})\/(\d{2})\/(\d{2})$/.exec(d);
      if (!m || !(v > 0)) continue;
      const [gy, gm, gd] = jalaliToGregorian(+m[1], +m[2], +m[3]);
      const ts = Math.floor(Date.UTC(gy, gm - 1, gd, 12) / 1000) - 12600;
      if (ts >= effMinTs && ts <= nowSec) {
        parsedOut.push([ts, Number(v)]);
      }
    }
    parsedOut.sort((a, b) => a[0] - b[0]);
    return parsedOut.slice(-maxSlice);
  } catch {
    return [];
  }
}

function dedupeSortedPairs(points) {
  points.sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const pt of points) {
    if (out.length && out[out.length - 1][0] === pt[0]) {
      out[out.length - 1][1] = pt[1];
    } else {
      out.push(pt);
    }
  }
  return out;
}

const SUBDAILY_BACKFILL_STEP_BY_RANGE = {
  '3D': 3600,
  '1W': 14400,
  '1M': 28800
};

// گسترش کندل‌های روزانه به بازه‌های برابر ۴ ساعته/۸ ساعته/۱ ساعته پیش از اولین کندل زیرروزانه واقعی،
// بدون ساختن هیچ نقطه‌ای قبل از قدیمی‌ترین تاریخچه ثبت‌شده تا نمودار روی شکاف سمت چپ خط صاف بماند.
export function expandDailyArchiveToSubdailySlots(
  dailyPts,
  firstRealSubdailyTs = 0,
  range = '1M',
  { minTs = 0, nowSec = Math.floor(Date.now() / 1000), coveredDays = null } = {}
) {
  const stepSec = SUBDAILY_BACKFILL_STEP_BY_RANGE[range];
  if (!stepSec || !Array.isArray(dailyPts) || !dailyPts.length) {
    return Array.isArray(dailyPts) ? dailyPts : [];
  }

  const coveredSet = coveredDays instanceof Set ? coveredDays : null;
  const hasSubdailyCutoff = !coveredSet && Number.isFinite(Number(firstRealSubdailyTs)) && Number(firstRealSubdailyTs) > 1500000000;
  const subdailyCutoffBucket = hasSubdailyCutoff
    ? Math.floor(Number(firstRealSubdailyTs) / stepSec) * stepSec
    : (Math.floor(nowSec) + 60);
  const firstSubdailyDayStart = hasSubdailyCutoff
    ? Math.floor(Number(firstRealSubdailyTs) / 86400) * 86400
    : Number.MAX_SAFE_INTEGER;
  const effectiveMinSlot = Number.isFinite(Number(minTs)) && Number(minTs) > 1500000000
    ? Math.floor(Number(minTs) / stepSec) * stepSec
    : 0;

  const byDayAndSrc = new Map();
  for (let i = 0; i < dailyPts.length; i++) {
    const pt = dailyPts[i];
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const rawTs = Math.floor(Number(pt[0]));
    const price = preservePricePrecision(pt[1]);
    if (!Number.isFinite(rawTs) || rawTs <= 1500000000 || !(price > 0)) continue;
    const dayStart = Math.floor(rawTs / 86400) * 86400;
    if (coveredSet && coveredSet.has(dayStart)) continue;
    if (hasSubdailyCutoff && dayStart >= firstSubdailyDayStart) continue;
    const src = typeof pt[2] === 'string' && pt[2] ? pt[2] : undefined;
    const dayKey = `${dayStart}\u0000${src || ''}`;
    const prev = byDayAndSrc.get(dayKey);
    if (!prev || rawTs >= prev.rawTs) {
      byDayAndSrc.set(dayKey, { rawTs, dayStart, price, src });
    }
  }

  if (!byDayAndSrc.size) return [];
  const days = [...byDayAndSrc.values()].sort((a, b) => a.dayStart - b.dayStart || a.rawTs - b.rawTs);
  const expanded = [];
  for (const d of days) {
    const dayEnd = d.dayStart + 86400;
    for (let slotTs = d.dayStart; slotTs < dayEnd; slotTs += stepSec) {
      if (slotTs < effectiveMinSlot) continue;
      if (slotTs > nowSec + 60) break;
      if (hasSubdailyCutoff && slotTs >= subdailyCutoffBucket) break;
      expanded.push(d.src ? [slotTs, d.price, d.src] : [slotTs, d.price]);
    }
  }
  return expanded;
}

// پرکردن صرفاً بخش خالی ابتدای بازه تا اولین کندل زیرروزانه واقعی با آخرین قیمت ثبت‌شدهٔ روز قبل،
// تنها زمانی که واقعاً تاریخچهٔ معتبر پیش از آن روز وجود داشته باشد (بدون ساخت داده پیش از قدیمی‌ترین تاریخچه).
export function buildLeftBoundaryBridge(dailyPts, firstRealSubdailyTs, range, { minTs = 0 } = {}) {
  const stepSec = SUBDAILY_BACKFILL_STEP_BY_RANGE[range];
  if (!stepSec || !Array.isArray(dailyPts) || !dailyPts.length) return [];
  const firstSub = Number(firstRealSubdailyTs);
  if (!Number.isFinite(firstSub) || firstSub <= 1500000000) return [];
  const effMinSlot = Math.floor(Number(minTs) / stepSec) * stepSec;
  const bridgeEnd = Math.floor(firstSub / stepSec) * stepSec;
  if (!(effMinSlot > 1500000000) || bridgeEnd <= effMinSlot) return [];
  const firstSubDayStart = Math.floor(firstSub / 86400) * 86400;
  let anchor = null;
  let oldestTs = Infinity;
  for (let i = 0; i < dailyPts.length; i++) {
    const pt = dailyPts[i];
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const ts = Math.floor(Number(pt[0]));
    const val = preservePricePrecision(pt[1]);
    if (!Number.isFinite(ts) || ts <= 1500000000 || !(val > 0)) continue;
    if (ts < oldestTs) oldestTs = ts;
    if (ts < firstSubDayStart && (!anchor || ts >= anchor[0])) {
      anchor = [ts, val];
    }
  }
  if (!anchor || !Number.isFinite(oldestTs)) return [];
  const gapFromAnchor = firstSub - anchor[0];
  if (!(gapFromAnchor > stepSec) || gapFromAnchor > 4 * 86400) return [];
  // Never emit any point earlier than the oldest real recorded date
  const bridgeStart = Math.max(effMinSlot, firstSubDayStart, Math.floor(oldestTs / stepSec) * stepSec);
  if (bridgeEnd <= bridgeStart) return [];
  const out = [];
  for (let sTs = bridgeStart; sTs < bridgeEnd; sTs += stepSec) {
    out.push([sTs, anchor[1]]);
  }
  return out;
}

// استخراج تاریخچه واقعی طلا، سکه و ارز بدون هیچ‌گونه نقطه مصنوعی، خط فرضی، یا ترکیب منابع ناسازگار
export async function resolveArchiveHistory({
  id,
  range,
  liveItem = null,
  nowSec = Math.floor(Date.now() / 1000),
  adapters = {},
  policies = {}
}) {
  const selectSeries = policies.selectConsistentIntradaySeries || selectConsistentIntradaySeries;
  const checkAnchor = policies.isArchiveAnchorCompatible || isArchiveAnchorCompatible;
  const checkLive = policies.isLivePointCompatibleWithChart || isLivePointCompatibleWithChart;

  const span = CHART_RANGES[range] || 86400;
  const minTs = range === 'ALL' ? 1262304000 : (nowSec - span);
  const maxSlice = range === '3D' ? 72 : range === '1W' ? 48 : range === '1M' ? 90 : range === '3Y' ? 1200 : range === 'ALL' ? 3650 : 400;
  const liveSrc = normalizeHistorySourceTag(liveItem?.src);
  const curPrice = (liveItem && Number(liveItem.price) > 0 && !isPriceItemStale(liveItem, id, nowSec))
    ? preservePricePrecision(liveItem.price)
    : 0;
  const curTs = Number(liveItem?.sourceTimestamp) > 0
    ? Math.floor(Number(liveItem.sourceTimestamp))
    : (Number(liveItem?.t) > 1500000000 ? Math.floor(Number(liveItem.t)) : (Number(liveItem?.receivedAt) > 1500000000 ? Math.floor(Number(liveItem.receivedAt)) : 0));

  const fetchImDaily = typeof adapters.fetchIranMarketDaily === 'function' ? adapters.fetchIranMarketDaily : async () => null;
  const fetchNaDaily = typeof adapters.fetchNerkharaDaily === 'function' ? adapters.fetchNerkharaDaily : async () => null;
  const fetchRatesText = typeof adapters.fetchNerkhsanjRatesText === 'function' ? adapters.fetchNerkhsanjRatesText : async () => null;

  // ۱. برای بازه‌های کوتاه‌مدت (1H و 1D): نقاط واقعی یک منبع واحد + پر کردن هم‌منبع و کنترل‌شده ابتدای ۲۴ ساعت
  if (range === '1H' || range === '1D') {
    const windowStart = nowSec - span;
    const rawIntraday = typeof adapters.getIntradayPoints === 'function'
      ? await adapters.getIntradayPoints(id, windowStart, nowSec)
      : [];
    const livePoint = (curPrice > 0 && curTs >= windowStart && curTs <= nowSec + 60)
      ? [curTs, curPrice, liveSrc]
      : null;

    const consistent = selectSeries(rawIntraday, {
      preferredSource: liveSrc,
      minTs: windowStart,
      maxTs: nowSec + 60,
      livePoint
    });
    const deduped = consistent.points;
    const canonicalSrc = consistent.canonicalSource || '';

    if (range === '1D' && (!deduped.length || deduped[0][0] > windowStart + 3600)) {
      const sym = id === 'usdt' ? 'USDT_IRR' : (IRAN_MARKET_MAP[id] || [])[0];
      const naId = NERKHARA_MAP[id];
      const targetAnchorSrc = canonicalSrc || liveSrc;

      const shouldFetchIm = Boolean(sym);
      const shouldFetchNa = Boolean(naId);

      const [imAnchorSettled, naAnchorSettled] = await Promise.allSettled([
        shouldFetchIm ? fetchImDaily(sym) : Promise.resolve(null),
        shouldFetchNa ? fetchNaDaily(naId) : Promise.resolve(null)
      ]);
      const jIm = imAnchorSettled.status === 'fulfilled' ? imAnchorSettled.value : null;
      const nj = naAnchorSettled.status === 'fulfilled' ? naAnchorSettled.value : null;

      const upperBoundTs = deduped.length ? (deduped[0][0] - 300) : ((curTs > windowStart ? curTs : nowSec) + 1);
      const anchorCtx = { windowStart, upperBoundTs, nowSec };

      const anchorCandidates = targetAnchorSrc === 'iran_market'
        ? [
            { src: 'iran_market', pts: extractIranMarket1DAnchors(jIm, anchorCtx) },
            { src: 'nerkhara', pts: extractNerkhara1DAnchors(nj, anchorCtx) }
          ]
        : [
            { src: 'nerkhara', pts: extractNerkhara1DAnchors(nj, anchorCtx) },
            { src: 'iran_market', pts: extractIranMarket1DAnchors(jIm, anchorCtx) }
          ];

      if (deduped.length >= 2) {
        const compatibleAnchor = anchorCandidates.find(
          (cand) => cand.pts.length > 0 && checkAnchor(cand.src, canonicalSrc, cand.pts[cand.pts.length - 1][1], deduped[0][1])
        );
        if (compatibleAnchor) {
          const finalOut = dedupeSortedPairs([...compatibleAnchor.pts, ...deduped]);
          if (finalOut.length >= 2) {
            return {
              points: range === '1D' ? resampleHistoryPointsForRange(finalOut, '1D', { include1D: true }) : finalOut,
              source: 'd1_intraday',
              chartSource: canonicalSrc || compatibleAnchor.src || null
            };
          }
        }
      } else {
        const singleArchive = anchorCandidates.find((cand) => cand.pts.length > 0);
        if (singleArchive) {
          const merged = [...singleArchive.pts];
          for (const pt of deduped) {
            if (pt[0] > (merged[merged.length - 1]?.[0] || 0)) {
              const lastP = merged[merged.length - 1]?.[1] || 0;
              const crossDomContinuous = Boolean(
                canonicalSrc &&
                isDomesticProviderSource(canonicalSrc) &&
                isDomesticProviderSource(singleArchive.src) &&
                lastP > 0 &&
                Math.abs(pt[1] - lastP) / lastP <= 0.03
              );
              const sameSrcOrContinuous =
                (canonicalSrc === singleArchive.src) ||
                crossDomContinuous ||
                (!canonicalSrc && lastP > 0 && Math.abs(pt[1] - lastP) / lastP <= 0.03);
              if (sameSrcOrContinuous) merged.push(pt);
            }
          }
          if (curPrice > 0 && curTs >= windowStart && curTs <= nowSec + 60 && curTs > (merged.at(-1)?.[0] || 0)) {
            const lastP = merged.at(-1)?.[1] || 0;
            if (checkLive(singleArchive.src, liveSrc, lastP, curPrice, 0.03)) merged.push([curTs, curPrice]);
          }
          const finalOut = dedupeSortedPairs(merged);
          if (finalOut.length >= 2) {
            return {
              points: range === '1D' ? resampleHistoryPointsForRange(finalOut, '1D', { include1D: true }) : finalOut,
              source: 'd1_intraday',
              chartSource: singleArchive.src || null
            };
          }
        }
      }
    }

    const outIntraday = deduped.length >= 2
      ? (range === '1D' ? resampleHistoryPointsForRange(deduped, '1D', { include1D: true }) : deduped)
      : [];
    return { points: outIntraday, source: 'd1_intraday', chartSource: canonicalSrc || null };
  }

  const rawTail = (range === '3D' || range === '1W' || range === '1M') && typeof adapters.getRecentIntradayForMultiTail === 'function'
    ? await adapters.getRecentIntradayForMultiTail(id, minTs, nowSec, range)
    : [];
  const recentIntradayForTail = Array.isArray(rawTail) ? rawTail : [];

  const mergeMultiArchiveWithRecentTail = (out, archSource) => {
    const sortedTail = recentIntradayForTail
      .filter((pt) => Array.isArray(pt) && pt.length >= 2 && Number(pt[0]) >= minTs && Number(pt[0]) <= nowSec + 60 && Number(pt[1]) > 0)
      .slice()
      .sort((a, b) => Number(a[0]) - Number(b[0]));

    let activeTail = [];
    let tailUsedSource = archSource;
    if (sortedTail.length >= 2) {
      const tailSel = selectSeries(sortedTail, {
        preferredSource: liveSrc || archSource,
        minTs,
        maxTs: nowSec + 60
      });
      const candTail = tailSel.points;
      if (candTail.length >= 2) {
        const firstTailTs = candTail[0][0];
        const firstTailVal = candTail[0][1];
        const anchorBar = out.filter((d) => d[0] <= firstTailTs).at(-1)
          || out.find((d) => d[0] >= firstTailTs && d[0] - firstTailTs <= 43200)
          || out[0];
        const anchorVal = Number(anchorBar?.[1] || 0);
        const selSrc = normalizeHistorySourceTag(tailSel.canonicalSource);
        const maxAnchorDiff = (selSrc && archSource && selSrc === archSource) ? 0.20 : (selSrc ? 0.03 : 0.015);
        if (anchorVal > 0 && Math.abs(firstTailVal - anchorVal) / anchorVal <= maxAnchorDiff) {
          activeTail = candTail.map((p) => [p[0], p[1]]);
          tailUsedSource = selSrc || archSource;
        }
      }
    } else if (sortedTail.length === 1) {
      const pt = sortedTail[0];
      const ptTs = Math.floor(Number(pt[0]));
      const ptVal = preservePricePrecision(pt[1]);
      const ptSrc = normalizeHistorySourceTag(pt[2]);
      const refVal = out.at(-1)?.[1] || 0;
      const domCompat = isDomesticProviderSource(ptSrc) && isDomesticProviderSource(archSource);
      if (ptVal > 0 && ((ptSrc && archSource && ptSrc === archSource) || (domCompat && refVal > 0 && Math.abs(ptVal - refVal) / refVal <= 0.025) || (!ptSrc && refVal > 0 && Math.abs(ptVal - refVal) / refVal <= 0.015))) {
        activeTail = [[ptTs, ptVal]];
        tailUsedSource = ptSrc || archSource;
      }
    }

    const firstSubdailyTs = activeTail.length >= 2 ? activeTail[0][0] : 0;
    const rawEarlierDaily = activeTail.length >= 2
      ? out.filter((d) => d[0] < activeTail[0][0] - 1800)
      : out;
    const expandedEarlierDaily = (range === '3D' || range === '1W' || range === '1M') && rawEarlierDaily.length
      ? expandDailyArchiveToSubdailySlots(rawEarlierDaily, firstSubdailyTs, range, { minTs, nowSec })
      : rawEarlierDaily;
    const bridgeSlots = (activeTail.length >= 2 && (range === '3D' || range === '1W' || range === '1M'))
      ? buildLeftBoundaryBridge(rawEarlierDaily, firstSubdailyTs, range, { minTs })
      : [];
    const minTailAfter = activeTail.length >= 2 ? 0 : (out.at(-1)?.[0] || 0);
    const tailToAppend = activeTail.length >= 2
      ? activeTail
      : activeTail.filter((p) => p[0] > minTailAfter);
    const merged = dedupeSortedPairs([...expandedEarlierDaily, ...bridgeSlots, ...tailToAppend]);

    if (curPrice > 0 && curTs >= minTs && curTs <= nowSec + 60) {
      const lastTs = merged.at(-1)?.[0] || 0;
      const lastP = merged.at(-1)?.[1] || 0;
      if (curTs > lastTs && checkLive(tailUsedSource, liveSrc, lastP, curPrice, 0.015)) {
        merged.push([curTs, curPrice]);
      } else if (curTs === lastTs && merged.length && checkLive(tailUsedSource, liveSrc, lastP, curPrice, 0.015)) {
        merged[merged.length - 1] = [curTs, curPrice];
      }
    }
    return merged;
  };

  const finalizeMultiDaySeries = (pts) => {
    if (!Array.isArray(pts) || pts.length < 2) return pts || [];
    return resampleHistoryPointsForRange(pts, range);
  };

  // ۲. برای بازه‌های چندروزه و بلندمدت (3D, 1W, 1M, 1Y, 3Y, ALL): ابتدا اولویت با تاریخچه سه‌لایه D1 مرحله ۳ در صورت پوشش کافی بازه (صفر درخواست خارجی اضافه)
  let preloadedD1Fallback = null;
  if ((range === '3D' || range === '1W' || range === '1M' || range === '1Y' || range === '3Y' || range === 'ALL') && typeof adapters.getMultiDayFallbackPoints === 'function') {
    const rawFallbackRes = await adapters.getMultiDayFallbackPoints(id, minTs, nowSec, range);
    const rawFallback = Array.isArray(rawFallbackRes)
      ? rawFallbackRes
      : (Array.isArray(rawFallbackRes?.points) ? rawFallbackRes.points : []);
    const fallbackSource = (!Array.isArray(rawFallbackRes) && typeof rawFallbackRes?.source === 'string' && rawFallbackRes.source)
      ? rawFallbackRes.source
      : 'd1_intraday';
    const livePtFallback = (curPrice > 0 && curTs >= minTs && curTs <= nowSec + 3600) ? [curTs, curPrice, liveSrc] : null;
    const consistentObjFallback = selectSeries(rawFallback, {
      preferredSource: liveSrc,
      minTs,
      maxTs: nowSec + 3600,
      livePoint: livePtFallback
    });
    if (consistentObjFallback.points.length >= 2) {
      preloadedD1Fallback = {
        points: finalizeMultiDaySeries(consistentObjFallback.points, fallbackSource),
        source: fallbackSource,
        chartSource: consistentObjFallback.canonicalSource || null
      };
      if (policies.preferTieredD1First !== false && hasSufficientD1MultiDayCoverage(consistentObjFallback.points, range, nowSec)) {
        return preloadedD1Fallback;
      }
    }
  }

  // ۳. در صورت ناکافی‌بودن پوشش سه‌لایه D1 (مانند دیتابیس تازه)، واکشی کنترل‌شده آرشیو روزانه با اولویت هم‌منبع
  const sym = id === 'usdt' ? 'USDT_IRR' : (IRAN_MARKET_MAP[id] || [])[0];
  const naId = NERKHARA_MAP[id];
  const [imMultiSettled, naMultiSettled] = await Promise.allSettled([
    sym ? fetchImDaily(sym) : Promise.resolve(null),
    naId ? fetchNaDaily(naId) : Promise.resolve(null)
  ]);

  const tryImMulti = () => {
    if (!sym || imMultiSettled.status !== 'fulfilled' || !imMultiSettled.value) return null;
    try {
      const rawOut = extractIranMarketMultiDay(imMultiSettled.value, { minTs, nowSec, maxSlice });
      if (rawOut.length >= 2 || (rawOut.length >= 1 && (recentIntradayForTail.length || curPrice > 0))) {
        const merged = mergeMultiArchiveWithRecentTail(rawOut, 'iran_market');
        if (merged.length >= 2) return { points: finalizeMultiDaySeries(merged), source: 'iran_market', chartSource: 'iran_market' };
      }
    } catch {}
    return null;
  };

  const tryNaMulti = () => {
    if (!naId || naMultiSettled.status !== 'fulfilled' || !naMultiSettled.value) return null;
    try {
      const rawOut = extractNerkharaMultiDay(naMultiSettled.value, { minTs, nowSec, maxSlice });
      if (rawOut.length >= 2 || (rawOut.length >= 1 && (recentIntradayForTail.length || curPrice > 0))) {
        const merged = mergeMultiArchiveWithRecentTail(rawOut, 'nerkhara');
        if (merged.length >= 2) return { points: finalizeMultiDaySeries(merged), source: 'nerkhara', chartSource: 'nerkhara' };
      }
    } catch {}
    return null;
  };

  const multiOrder = liveSrc === 'nerkhara' ? [tryNaMulti, tryImMulti] : [tryImMulti, tryNaMulti];
  const primaryCandidates = [];
  for (const fn of multiOrder) {
    const hit = fn();
    if (hit) primaryCandidates.push(hit);
  }

  const getCandidateCoverage = (cand) => {
    const pts = cand?.points;
    if (!Array.isArray(pts) || pts.length < 2) {
      return { spanSec: 0, coversFull: false, firstTs: Infinity, lastTs: 0, len: 0 };
    }
    const firstTs = Number(pts[0]?.[0] || 0);
    const lastTs = Number(pts[pts.length - 1]?.[0] || 0);
    const spanSec = Math.max(0, lastTs - firstTs);
    // Tolerance allows weekends/holidays or 2-day archive lag without rejecting a full-range archive
    const fullStartGrace = range === '3D'
      ? 5 * 3600
      : range === '1W'
        ? 12 * 3600
        : range === '1M'
          ? 2 * 86400
          : range === '1Y'
            ? 30 * 86400
            : range === 'ALL'
              ? 365 * 86400
              : 120 * 86400;
    const coversFull = range === 'ALL'
      ? (firstTs > 1262304000 && spanSec >= 400 * 86400)
      : (firstTs > 1500000000 && firstTs <= minTs + fullStartGrace);
    return { spanSec, coversFull, firstTs, lastTs, len: pts.length };
  };

  const pickBetterCandidate = (candidates) => {
    if (!candidates.length) return null;
    let best = candidates[0];
    let bestCov = getCandidateCoverage(best);
    // Minimum meaningful advantage to override live-source preference
    const minBetterSpanSec = Math.max(2 * 86400, Math.floor(span * 0.12));
    for (let i = 1; i < candidates.length; i++) {
      const cand = candidates[i];
      const cov = getCandidateCoverage(cand);
      if (cov.coversFull && !bestCov.coversFull) {
        best = cand;
        bestCov = cov;
      } else if (cov.coversFull === bestCov.coversFull && cov.spanSec > bestCov.spanSec + minBetterSpanSec) {
        best = cand;
        bestCov = cov;
      }
    }
    return best;
  };

  let bestExternal = pickBetterCandidate(primaryCandidates);
  const bestExternalCov = getCandidateCoverage(bestExternal);

  // منبع سوم تاریخچه روزانه (پشتیبان): آرشیو نرخ‌سنج (rates.json) در صورت نبود پوشش کامل از منابع اصلی
  if (!bestExternal || !bestExternalCov.coversFull) {
    const key = (NERKH[id] || [])[0] || (DOMESTIC_EXTRA[id] || [])[0];
    if (key) {
      try {
        const text = await fetchRatesText();
        if (text) {
          const rawOut = extractNerkhsanjMultiDay(text, key, { minTs, nowSec, maxSlice });
          if (rawOut.length >= 2 || (rawOut.length >= 1 && (recentIntradayForTail.length || curPrice > 0))) {
            const merged = mergeMultiArchiveWithRecentTail(rawOut, 'nerkhsanj');
            if (merged.length >= 2) {
              const nsCand = { points: finalizeMultiDaySeries(merged), source: 'nerkhsanj', chartSource: 'nerkhsanj' };
              bestExternal = pickBetterCandidate(bestExternal ? [bestExternal, nsCand] : [nsCand]);
            }
          }
        }
      } catch {}
    }
  }

  if (bestExternal) {
    // If D1 fallback actually covers strictly more history than the best available external archive, keep D1
    if (preloadedD1Fallback) {
      const extCov = getCandidateCoverage(bestExternal);
      const d1Cov = getCandidateCoverage(preloadedD1Fallback);
      const d1LeadMargin = Math.max(2 * 86400, Math.floor(span * 0.12));
      if (d1Cov.spanSec > extCov.spanSec + d1LeadMargin && d1Cov.firstTs < extCov.firstTs - d1LeadMargin) {
        return preloadedD1Fallback;
      }
    }
    return bestExternal;
  }

  // بازگشت به تاریخچه D1 مرحله ۳ در صورت نبود یا خطای آرشیوهای خارجی
  if (preloadedD1Fallback) {
    return preloadedD1Fallback;
  }
  return { points: [], source: 'archive', chartSource: null };
}

export function hasSufficientD1MultiDayCoverage(points, range, nowSec = Math.floor(Date.now() / 1000)) {
  if (!Array.isArray(points) || points.length < 2) return false;
  const firstTs = Number(points[0]?.[0] || 0);
  const lastTs = Number(points[points.length - 1]?.[0] || 0);
  if (!(firstTs > 1500000000) || !(lastTs > firstTs)) return false;
  if (range === '3D') return points.length >= 6 && firstTs <= nowSec - 67 * 3600;
  if (range === '1W') return points.length >= 10 && firstTs <= nowSec - 6.5 * 86400;
  if (range === '1M') return points.length >= 15 && firstTs <= nowSec - 25 * 86400;
  if (range === '1Y') return points.length >= 15 && firstTs <= nowSec - 300 * 86400;
  if (range === '3Y') return points.length >= 15 && firstTs <= nowSec - 400 * 86400;
  if (range === 'ALL') return points.length >= 20 && firstTs <= nowSec - 700 * 86400;
  return false;
}
