// @module charts/history — Client history validation, detail chart rendering, /api/sparks hydration, and icon/spark prefetching
// تمام قیمت‌ها از جمله تتر (USDT/IRT) صرفاً از اسنپ‌شات مرکزی سرور (/api/prices) دریافت می‌شوند؛ مرورگر هرگز مستقیماً به صرافی‌ها متصل نمی‌شود.
let chartReq=0;const RANGE_LABEL={'1H':'۱ ساعت اخیر','1D':'۲۴ ساعت اخیر','3D':'۳ روز اخیر','1W':'۱ هفته اخیر','1M':'۱ ماه اخیر','1Y':'۱ سال اخیر','3Y':'۳ سال اخیر'};
const CLIENT_RANGES={'1H':3600,'1D':86400,'3D':259200,'1W':604800,'1M':2592000,'1Y':31536000,'3Y':94608000};
const CLIENT_MIN_RANGE_SPAN_SEC={'3D':21600,'1W':86400,'1M':172800,'1Y':604800,'3Y':604800};
function hasClientRangeCoverage(pts, range, skipCoverage = false) {
  if (!Array.isArray(pts) || pts.length < 2) return false;
  if (skipCoverage) return true;
  const minSpan = CLIENT_MIN_RANGE_SPAN_SEC[range];
  if (!minSpan) return true;
  const span = Number(pts[pts.length - 1]?.[0] || 0) - Number(pts[0]?.[0] || 0);
  return span >= minSpan;
}
function validateDomesticArchivePoints(deduped, range, now, span, refPrice, extraSkewSec = 0) {
  const cacheSkewGrace = (range === '1H' || range === '1D') ? (120 + (Number(extraSkewSec) > 0 ? Number(extraSkewSec) : 0)) : 0;
  const minTs = now - span - cacheSkewGrace;
  const maxTs = now + (range === '1H' || range === '1D' ? 60 : 3600);
  const pts = deduped.filter(p => p[0] >= minTs && p[0] <= maxTs);
  return pts.length >= 2 ? pts : [];
}
function validateClientHistory(rawPoints, range, a, opts = null) {
  const span = CLIENT_RANGES[range];
  if (!span || !Array.isArray(rawPoints) || rawPoints.length < 2) return [];
  const now = Math.floor(Date.now() / 1000);
  const isDomestic = isDomesticMarketAsset(a);

  const cleaned = [];
  for (const p of rawPoints) {
    if (!Array.isArray(p) || p.length < 2) continue;
    let ts = Math.floor(Number(p[0]));
    if (ts > 100000000000) ts = Math.floor(ts / 1000);
    const val = Number(p[1]);
    if (Number.isFinite(ts) && ts > 1500000000 && Number.isFinite(val) && val > 0) {
      cleaned.push([ts, val]);
    }
  }
  if (cleaned.length < 2) return [];
  cleaned.sort((x, y) => x[0] - y[0]);

  const deduped = [];
  for (const pt of cleaned) {
    if (deduped.length && deduped[deduped.length - 1][0] === pt[0]) {
      deduped[deduped.length - 1][1] = pt[1];
    } else {
      deduped.push(pt);
    }
  }
  if (deduped.length < 2) return [];

  const isDomIntraday = isDomestic && (range === '1H' || range === '1D');
  const minRatio = isDomIntraday ? 0.70 : (isDomestic ? 0.25 : 0.05);
  const maxRatio = isDomIntraday ? 1.43 : (isDomestic ? 4.0 : 20.0);
  const ratioFiltered = [deduped[0]];
  for (let i = 1; i < deduped.length; i++) {
    const prev = ratioFiltered[ratioFiltered.length - 1][1];
    const cur = deduped[i][1];
    const ratio = cur / prev;
    if (ratio >= minRatio && ratio <= maxRatio) {
      ratioFiltered.push(deduped[i]);
    }
  }
  const spikeNeighborTol = isDomestic ? 0.08 : 0.14;
  const spikeUp = isDomestic ? 1.18 : 1.30;
  const spikeDown = isDomestic ? 0.84 : 0.74;
  const filtered = ratioFiltered.length >= 3 ? [ratioFiltered[0]] : ratioFiltered;
  if (ratioFiltered.length >= 3) {
    for (let i = 1; i < ratioFiltered.length - 1; i++) {
      const prev = filtered[filtered.length - 1][1];
      const cur = ratioFiltered[i][1];
      const next = ratioFiltered[i + 1][1];
      if (Math.abs(next - prev) / Math.max(prev, next, 1e-12) <= spikeNeighborTol) {
        const rMid = cur / ((prev + next) / 2);
        if (rMid >= spikeUp || rMid <= spikeDown) continue;
      }
      filtered.push(ratioFiltered[i]);
    }
    filtered.push(ratioFiltered[ratioFiltered.length - 1]);
  }
  if (filtered.length < 2) return [];

  const skipCoverage = Boolean(opts?.precomputedSpark && range === '1W');
  const refPrice = (a && a.price > 0) ? a.price : 0;
  if (isDomestic) {
    const domPts = validateDomesticArchivePoints(filtered, range, now, span, refPrice, opts?.precomputedSpark ? 1680 : 0);
    return hasClientRangeCoverage(domPts, range, skipCoverage) ? domPts : [];
  }

  const isIntraday = range === '1H' || range === '1D';
  const cryptoBucketLead = isIntraday
    ? 300
    : range === '1Y'
      ? 7 * 86400
      : range === '3Y'
        ? 32 * 86400
        : 86400;
  const minTs = now - span - cryptoBucketLead;
  const maxTs = now + (isIntraday ? 60 : 3600);
  const pts = filtered.filter(p => p[0] >= minTs && p[0] <= maxTs);
  return hasClientRangeCoverage(pts, range, skipCoverage) ? pts : [];
}
const RESOLUTION_LABELS = {
  '1m': '۱ دقیقه‌ای',
  '5m': '۵ دقیقه‌ای',
  '15m': '۱۵ دقیقه‌ای',
  '30m': '۳۰ دقیقه‌ای',
  '1h': '۱ ساعته',
  '4h': '۴ ساعته',
  '6h': '۶ ساعته',
  '8h': '۸ ساعته',
  '1d': 'روزانه',
  '3d': '۳ روزه',
  '1w': 'هفتگی',
  '1mo': 'ماهانه'
};
const DATA_STATUS_LABELS = {
  live: 'زنده',
  archived: 'آرشیوی',
  published: 'آخرین قیمت منتشرشده'
};
const CLIENT_HISTORY_TTL_MS = {
  '1H': 300000,
  '1D': 300000,
  '3D': 1800000,
  '1W': 1800000,
  '1M': 7200000,
  '1Y': 21600000,
  '3Y': 43200000
};
function getClientHistoryTtlMs(range) {
  return CLIENT_HISTORY_TTL_MS[range] || 300000;
}
function formatChartResolutionLabel(res, range, isDomestic, id = '') {
  const k = String(res || '').toLowerCase();
  if (RESOLUTION_LABELS[k]) return RESOLUTION_LABELS[k];
  const isCrypto = !isDomestic && id !== 'usdt';
  return {
    '1H': isCrypto ? '۱ دقیقه‌ای' : '۵ دقیقه‌ای',
    '1D': isCrypto ? '۵ دقیقه‌ای' : '۱ ساعته',
    '3D': '۱ ساعته',
    '1W': '۴ ساعته',
    '1M': '۸ ساعته',
    '1Y': 'روزانه',
    '3Y': '۳ روزه'
  }[range] || '۱ ساعته';
}
function renderDetailSourceMeta(a, range, pts, meta = null) {
  const box = $('#detailSourceMeta');
  if (!box) return;
  const isDomestic = isDomesticMarketAsset(a, meta);
  const srcRaw = resolveChartCanonicalSource(meta) || meta?.priceSource || a?.source || meta?.source || '';
  const srcText = srcRaw ? formatApiSourceName(srcRaw) : 'نامشخص';
  const lastPtTs = Array.isArray(pts) && pts.length ? Number(pts[pts.length - 1]?.[0] || 0) : 0;
  const itemTs = Number(a?.sourceTimestamp || 0) || Number(a?.updatedAt || 0);
  const lastAt = Math.max(Number(meta?.lastDataAt || 0), lastPtTs, itemTs);
  const timeText = lastAt > 1500000000 ? formatRelativeDate(lastAt) : '—';
  const resText = formatChartResolutionLabel(meta?.resolution, range, isDomestic, a?.id || '');
  let statusKey = String(meta?.dataStatus || '').toLowerCase();
  if (!DATA_STATUS_LABELS[statusKey]) {
    if (isDomestic) {
      statusKey = (range === '1H' || range === '1D') ? (isClientTehranMarketOpen() && !isStale(a) ? 'live' : 'published') : 'archived';
    } else {
      statusKey = a?.stale ? 'published' : 'live';
    }
  }
  const statusText = DATA_STATUS_LABELS[statusKey] || 'زنده';
  const statusClass = statusKey === 'live' ? 'detail-meta-status-live' : (statusKey === 'published' ? 'detail-meta-status-published' : 'detail-meta-status-archived');
  box.innerHTML =
    `<div class="detail-meta-item"><small>منبع قیمت</small><b>${escapeHtml(srcText)}</b></div>` +
    `<div class="detail-meta-item"><small>آخرین داده واقعی</small><b>${escapeHtml(timeText)}</b></div>` +
    `<div class="detail-meta-item"><small>دقت نمونه‌برداری</small><b>${escapeHtml(resText)}</b></div>` +
    `<div class="detail-meta-item"><small>وضعیت داده</small><b class="${statusClass}">${escapeHtml(statusText)}</b></div>`;
}
function getCanonicalSparkSeries(id, requestedRange = '1D', allowHolidayFallback = false) {
  if (!id || typeof serverSparksMap === 'undefined' || !serverSparksMap || typeof serverSparksMap !== 'object') return null;
  const entry = serverSparksMap[id];
  if (!entry || !Array.isArray(entry.p) || entry.p.length < 2) return null;
  const entryRange = entry.r === '1W' ? '1W' : '1D';
  const matches = entryRange === requestedRange || (allowHolidayFallback && requestedRange === '1D' && entryRange === '1W');
  if (!matches) return null;
  const a = typeof asset === 'function' ? asset(id) : null;
  const valid = validateClientHistory(entry.p, entryRange, a, { precomputedSpark: true });
  if (valid.length < 2) return null;
  const meta = buildCanonicalSparkMeta(id, { ...entry, r: entryRange, p: valid }, a);
  return { range: entryRange, points: valid, meta };
}
let detailChartInFlight = 0;
async function loadChart(a, r, allowFallback = false) {
  const req = ++chartReq, box = $('#detailChart');
  // نمایش فوری و بدون ارسال هیچ درخواست اضافی از اسنپ‌شات آماده سرور (تطابق ۱۰۰٪ با نمودار کوچک)
  const sparkHit = getCanonicalSparkSeries(a.id, r, allowFallback);
  if (sparkHit) {
    if (sparkHit.range !== r) {
      r = sparkHit.range;
      $$('#detailRanges button').forEach(x => x.classList.toggle('active', x.dataset.detailRange === r));
    }
    histories.set(a.id + ':' + r, { at: Date.now(), points: sparkHit.points, meta: sparkHit.meta });
    detailState = { id: a.id, range: r, points: sparkHit.points, meta: sparkHit.meta };
    drawDetail();
    return;
  }
  const cachedKey = a.id + ':' + r;
  const cachedHit = histories.get(cachedKey);
  const cachedTtlMs = getClientHistoryTtlMs(r);
  if (cachedHit && cachedHit.points?.length >= 2 && Date.now() - cachedHit.at < cachedTtlMs) {
    const validCached = validateClientHistory(cachedHit.points, r, a, { precomputedSpark: Boolean(cachedHit.meta?.isPrecomputedSpark) });
    if (validCached.length >= 2) {
      detailState = { id: a.id, range: r, points: validCached, meta: cachedHit.meta || null };
      drawDetail();
      return;
    }
  }
  box.innerHTML = '<span class="muted">در حال بارگذاری نمودار…</span>';
  renderDetailSourceMeta(a, r, [], null);
  detailChartInFlight++;
  try {
    let pts = await getHistory(a.id, r);
    if (pts.length < 2 && allowFallback && (r === '1D' || r === '1H')) {
      r = '1W';
      pts = await getHistory(a.id, '1W');
      $$('#detailRanges button').forEach(x => x.classList.toggle('active', x.dataset.detailRange === '1W'));
    }
    if (req !== chartReq || !$('#detailChart')) return;
    const hitAfter = histories.get(a.id + ':' + r);
    detailState = { id: a.id, range: r, points: pts, meta: hitAfter?.meta || null };
    drawDetail();
  } finally {
    detailChartInFlight = Math.max(0, detailChartInFlight - 1);
  }
}
let detailState=null;
function formatAxisTime(ts, range, isDomestic) {
  if (!ts) return '—';
  const d = new Date(ts * 1000);
  if (range === '1H' || range === '1D') {
    return d.toLocaleTimeString('fa-IR', { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  if (range === '3Y') {
    return d.toLocaleDateString('fa-IR', { year: 'numeric', month: 'short' });
  }
  if (range === '1Y') {
    return d.toLocaleDateString('fa-IR', { year: 'numeric', month: 'short', day: 'numeric' });
  }
  if (range === '1M' || isDomestic) {
    return d.toLocaleDateString('fa-IR', { month: 'short', day: 'numeric' });
  }
  return d.toLocaleString('fa-IR', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}
function drawDetail(){
  if(!detailState||!$('#detailChart'))return;
  const a=asset(detailState.id),range=detailState.range,isDomestic=isDomesticMarketAsset(a,detailState.meta||null);
  const pts=withCurrent(detailState.points,a,range,detailState.meta||null);
  const box=$('#detailChart');
  const hdrChange=$('#detailHeaderChange');
  if(pts.length<2){
    box.innerHTML='<span class="muted">اطلاعات تاریخی کافی برای این بازه موجود نیست</span>';
    if($('#detailNote'))$('#detailNote').textContent=(isDomestic&&(range==='1D'||range==='1H'))?'تاریخچه کوتاه‌مدت در حال تکمیل است؛ بازه ۳ روزه یا هفتگی را مشاهده کنید.':('برای این ارز هنوز دادهٔ کافی در بازهٔ '+(RANGE_LABEL[range]||range)+' ثبت نشده است.');
    if($('#detailRangeStart'))$('#detailRangeStart').textContent='—';
    const end=$('.detail-chart-caption')?.lastElementChild;
    if(end)end.textContent='—';
    renderDetailSourceMeta(a,range,pts,detailState.meta||null);
    if(hdrChange){
      hdrChange.innerHTML=Number.isFinite(a.change)?(`${fmtPctSign(a.change)} <bdi dir="rtl">(۲۴ ساعته)</bdi>`):'—';
      hdrChange.className='change '+((a.change||0)>=0?'up':'down');
    }
    return;
  }
  const firstPrice=pts[0][1],lastPrice=pts.at(-1)[1];
  const rangePct=firstPrice>0?((lastPrice-firstPrice)/firstPrice)*100:0;
  const chartColor=rangePct>=0?'#16865b':'#d84b55';
  const isDailyTooltip = range === '1Y' || range === '3Y';
  const rangeSpan = CLIENT_RANGES[range] || 0;
  const nowSec = Math.floor(Date.now() / 1000);
  const lastTs = pts.at(-1)[0];
  const anchorEndTs = Math.abs(nowSec - lastTs) < Math.max(86400 * 7, rangeSpan * 0.25) ? Math.max(nowSec, lastTs) : lastTs;
  const rangeStartTs = rangeSpan > 0 ? Math.max(1500000000, anchorEndTs - rangeSpan) : pts[0][0];
  const missingInfo = getMissingLeftHistoryInfo(pts, { range, isDomestic, rangeStartTs, rangeEndTs: anchorEndTs });
  paintChart(box,pts,chartColor,(n,dec)=>quote(a,n,dec),{isDaily:isDailyTooltip,range,isDomestic,rangeStartTs,rangeEndTs:anchorEndTs});
  if(hdrChange){
    hdrChange.innerHTML=`${fmtPctSign(rangePct)} <bdi dir="rtl">(${escapeHtml(RANGE_LABEL[range]||range)})</bdi>`;
    hdrChange.className='change '+(rangePct>=0?'up':'down');
  }
  $('#detailNote').textContent='تاریخچهٔ واقعی و تاییدشده قیمت ('+(RANGE_LABEL[range]||range)+')';
  $('#detailRangeStart').textContent=formatAxisTime(missingInfo.hasMissingLeft?missingInfo.rangeStartTs:pts[0][0],range,isDomestic);
  const cap=$('.detail-chart-caption');
  if(cap)cap.style.direction='ltr';
  const end=cap?.lastElementChild;
  if(end)end.textContent=formatAxisTime(pts.at(-1)[0],range,isDomestic);
  renderDetailSourceMeta(a,range,pts,detailState.meta||null);
}
const histories=new Map(),historyBusy=new Map();
async function getHistory(id,range='1D'){
  const a=asset(id);
  const key=id+':'+range,old=histories.get(key);
  const sparkHit=getCanonicalSparkSeries(id,range,false);
  if(sparkHit){
    histories.set(key,{at:Date.now(),points:sparkHit.points,meta:sparkHit.meta});
    return sparkHit.points;
  }
  const ttlMs=getClientHistoryTtlMs(range);
  if(old&&old.points?.length>=2&&Date.now()-old.at<ttlMs){
    const validOld=validateClientHistory(old.points,range,a,{precomputedSpark:Boolean(old.meta?.isPrecomputedSpark)});
    if(validOld.length>=2)return validOld;
    histories.delete(key);
  }
  if(historyBusy.has(key))return historyBusy.get(key);
  const job=api(`/api/history?id=${encodeURIComponent(id)}&range=${range}`).then(j=>{
    const raw=Array.isArray(j.points)?j.points:[];
    const points=validateClientHistory(raw,range,asset(id));
    if(points.length>=2){
      const meta={
        source:j.source||null,
        chartSource:j.chartSource||normalizeClientSourceTag(j.source)||null,
        priceSource:j.priceSource||j.chartSource||j.source||null,
        lastDataAt:Number(j.lastDataAt)>0?Number(j.lastDataAt):null,
        resolution:j.resolution||null,
        dataStatus:j.dataStatus||null,
        isDomestic:typeof j.isDomestic==='boolean'?j.isDomestic:undefined,
        currency:j.currency||null
      };
      histories.set(key,{at:Date.now(),points,meta});
      if (range === '1D') {
        if (typeof serverSparksMap !== 'undefined') {
          if (!serverSparksMap || typeof serverSparksMap !== 'object') serverSparksMap = {};
          serverSparksMap[id] = {
            r: '1D',
            s: meta.source || 'history',
            u: meta.chartSource || undefined,
            p: points
          };
        }
        renderSparkFromPoints(id, points, '1D', false, meta);
      }
      const curA=asset(id);
      if(curA&&!(curA.price>0)){
        const lastPt=points.at(-1),firstPt=points[0];
        curA.price=lastPt[1];
        curA.updatedAt=lastPt[0];
        if(!Number.isFinite(curA.change)&&firstPt[1]>0){
          curA.change=+(((lastPt[1]-firstPt[1])/firstPt[1])*100).toFixed(2);
        }
        curA.stale=(Date.now()/1000-lastPt[0])>86400;
        paintLivePrices();
      }
    } else {
      histories.delete(key);
    }
    return points;
  }).catch(()=>{
    return [];
  }).finally(()=>historyBusy.delete(key));
  historyBusy.set(key,job);
  return job;
}
function withCurrent(points, a, range = '1D', meta = null) {
  if (!Array.isArray(points) || points.length < 2) return [];
  const valid = validateClientHistory(points, range, a, { precomputedSpark: Boolean(meta?.isPrecomputedSpark) });
  if (valid.length < 2) return [];
  const span = CLIENT_RANGES[range] || 86400;
  const nowSec = Math.floor(Date.now() / 1000);
  const refTs = a ? Math.floor(Number(a.sourceTimestamp || a.updatedAt || 0)) : 0;
  const rawLiveTag = String(a?.source || a?.src || '').trim().toLowerCase();
  if (!a || !(a.price > 0) || rawLiveTag === 'cache' || rawLiveTag === 'نمونه' || !(refTs > 1500000000) || refTs < nowSec - span || refTs > nowSec + 300) return valid;
  const last = valid.at(-1);
  if (!(last && last[1] > 0)) return valid;
  const chartSrc = resolveChartCanonicalSource(meta);
  const liveSrc = normalizeClientSourceTag(a.source || a.src);
  const diffRatio = Math.abs(a.price - last[1]) / last[1];
  if (chartSrc && liveSrc) {
    if (chartSrc !== liveSrc) {
      const isDom = isDomesticMarketAsset(a, meta);
      const isWallexPair = (chartSrc === 'wallex' && liveSrc === 'wallex_depth_mid') || (chartSrc === 'wallex_depth_mid' && liveSrc === 'wallex');
      const isCryptoExch = (s) => s === 'binance' || s === 'kucoin' || s === 'okx' || s === 'gate';
      const bothDomProviders = isDom && !isCryptoExch(chartSrc) && !isCryptoExch(liveSrc);
      const maxCrossDiff = isWallexPair ? 0.015 : ((range === '1H' || range === '1D') ? 0.025 : 0.05);
      if ((!isWallexPair && !bothDomProviders) || diffRatio > maxCrossDiff) return valid;
    } else {
      const ratio = a.price / last[1];
      const isDom = isDomesticMarketAsset(a, meta);
      const isDomIntraday = isDom && (range === '1H' || range === '1D');
      if (isDomIntraday ? (ratio < 0.70 || ratio > 1.43) : (isDom ? (ratio < 0.25 || ratio > 4.0) : (ratio < 0.05 || ratio > 20.0))) return valid;
    }
  } else {
    // داده‌های قدیمی بدون برچسب منبع یا منبع نامشخص: تنها تغییر پیوسته تا ۱.۵٪ مجاز است و پرش بین منابع رد می‌شود
    if (diffRatio > 0.015) return valid;
  }
  if (refTs > last[0]) {
    return [...valid, [refTs, a.price]];
  } else if (refTs === last[0]) {
    const copy = valid.slice();
    copy[copy.length - 1] = [refTs, a.price];
    return copy;
  }
  return valid;
}
function hasMissingVisibleSparks() {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return false;
  let missing = false;
  document.querySelectorAll('[data-spark]').forEach(el => {
    if (missing) return;
    const id = el.dataset?.spark;
    if (!id) return;
    const curA = typeof asset === 'function' ? asset(id) : null;
    if (curA && Number(curA.price) > 0 && !(serverSparksMap && Array.isArray(serverSparksMap[id]?.p) && serverSparksMap[id].p.length >= 2)) {
      missing = true;
    }
  });
  return missing;
}
// نمایش کاملاً ویترینی نمودارهای کوچک: دریافت یک‌جا از اسنپ‌شات پیش‌ساخته‌شده سرور (/api/sparks) بدون ارسال هیچ درخواستی هنگام اسکرول
function applyServerSparks(sparksMap, opts = {}) {
  if (!sparksMap || typeof sparksMap !== 'object') return 0;
  const onlyMissing = Boolean(opts && opts.onlyMissing);
  let built = 0;
  for (const [id, entry] of Object.entries(sparksMap)) {
    if (!id || !entry || !Array.isArray(entry.p) || entry.p.length < 2) continue;
    if (onlyMissing && sparkSvgCache.has(id)) continue;
    const usedRange = entry.r || '1D';
    const svg = renderSparkFromPoints(id, entry.p, usedRange, true, buildCanonicalSparkMeta(id, entry));
    if (svg) built++;
  }
  if (!opts?.skipHydrate) hydrateSparks(!onlyMissing);
  if (typeof detailState !== 'undefined' && detailState && detailState.id && typeof getCanonicalSparkSeries === 'function') {
    const refreshedDetail = getCanonicalSparkSeries(detailState.id, detailState.range, false);
    if (refreshedDetail && typeof $ === 'function' && $('#detailChart')) {
      histories.set(detailState.id + ':' + refreshedDetail.range, {
        at: Date.now(),
        points: refreshedDetail.points,
        meta: refreshedDetail.meta
      });
      detailState = {
        id: detailState.id,
        range: refreshedDetail.range,
        points: refreshedDetail.points,
        meta: refreshedDetail.meta
      };
      if (typeof drawDetail === 'function') drawDetail();
    }
  }
  return built;
}
function scheduleSparksRetry() {
  if (typeof clearSparksRetryTimer === 'function') {
    clearSparksRetryTimer();
  } else if (sparksRetryTimer) {
    clearTimeout(sparksRetryTimer);
    sparksRetryTimer = 0;
  }
  if (sparksRetryCount >= 6) return 0;
  const active = typeof isClientActiveForNetwork === 'function'
    ? isClientActiveForNetwork()
    : ((typeof document === 'undefined' || !document.hidden) && (typeof navigator === 'undefined' || navigator.onLine !== false));
  if (!active) return 0;
  const delayMs = Math.min(12000, 1500 * Math.pow(1.6, sparksRetryCount));
  sparksRetryCount++;
  sparksRetryTimer = setTimeout(() => {
    sparksRetryTimer = 0;
    const stillActive = typeof isClientActiveForNetwork === 'function'
      ? isClientActiveForNetwork()
      : ((typeof document === 'undefined' || !document.hidden) && (typeof navigator === 'undefined' || navigator.onLine !== false));
    if (!stillActive) return;
    loadSparks(true);
  }, delayMs);
  return delayMs;
}
async function loadSparks(manual = false) {
  if (sparksJob) return sparksJob;
  if (typeof clearSparksRetryTimer === 'function') {
    clearSparksRetryTimer();
  } else if (sparksRetryTimer) {
    clearTimeout(sparksRetryTimer);
    sparksRetryTimer = 0;
  }
  const active = typeof isClientActiveForNetwork === 'function'
    ? isClientActiveForNetwork()
    : ((typeof document === 'undefined' || !document.hidden) && (typeof navigator === 'undefined' || navigator.onLine !== false));
  if (!manual && !active) return 0;
  sparksJob = (async () => {
    try {
      const j = await api('/api/sparks', { cache: 'no-cache', signal: AbortSignal.timeout(20000) });
      lastSparksLoadedAt = Date.now();
      serverSparksLoadedOnce = true;
      serverSparksStatus = j?.snapshotStatus || (j?.unavailable ? 'empty' : (j?.stale ? 'stale' : 'fresh'));
      serverSparksStale = Boolean(j?.stale);
      const incoming = (j && j.sparks && typeof j.sparks === 'object') ? j.sparks : null;
      const incomingCount = incoming ? Object.keys(incoming).length : 0;
      const isIncomplete = Boolean(j?.incomplete);
      if (typeof serverSparksIncomplete !== 'undefined') {
        serverSparksIncomplete = isIncomplete;
      }
      serverSparksUnavailable = Boolean(j?.unavailable || incomingCount === 0);
      if (incoming && incomingCount > 0) {
        serverSparksMap = (isIncomplete && serverSparksMap && typeof serverSparksMap === 'object')
          ? { ...serverSparksMap, ...incoming }
          : incoming;
        if (j.snapshotId) lastSparksSnapshotId = j.snapshotId;
        applyServerSparks(serverSparksMap);
        // تنها زمانی تلاش مجدد زمان‌بندی می‌شود که سرور صراحتاً incomplete: true اعلام کرده باشد
        if (isIncomplete) {
          scheduleSparksRetry();
        } else {
          sparksRetryCount = 0;
          if (typeof clearSparksRetryTimer === 'function') {
            clearSparksRetryTimer();
          } else if (sparksRetryTimer) {
            clearTimeout(sparksRetryTimer);
            sparksRetryTimer = 0;
          }
        }
      } else {
        serverSparksMap = serverSparksMap || {};
        hydrateSparks();
        scheduleSparksRetry();
      }
      return incomingCount;
    } catch {
      serverSparksLoadedOnce = true;
      if (!serverSparksMap || Object.keys(serverSparksMap).length === 0) {
        serverSparksStatus = 'error';
      }
      hydrateSparks();
      scheduleSparksRetry();
      return 0;
    } finally {
      sparksJob = null;
    }
  })();
  return sparksJob;
}
const preloadedIconUrls = new Set();
const iconPreloadQueue = [];
let iconPreloadActive = 0;
function assetIconUrl(a) {
  if (!a) return '';
  const id = String(a.id || '').toLowerCase().trim();
  const sym = String(a.symbol || '').toLowerCase().trim();
  if (a.cat === 'gold' || a.cat === 'gold_coin' || id.includes('gold') || id.includes('coin')) return '';
  const flagUrl = getCountryFlag(id) || getCountryFlag(sym);
  if (flagUrl) return flagUrl;
  if (a.cat === 'crypto' || id === 'usdt') return getCryptoIcon(a);
  return '';
}
function enqueuePreloadIcon(url) {
  if (!url || preloadedIconUrls.has(url)) return;
  preloadedIconUrls.add(url);
  iconPreloadQueue.push(url);
}
function drainIconPreloads() {
  while (iconPreloadActive < 10 && iconPreloadQueue.length) {
    const url = iconPreloadQueue.shift();
    iconPreloadActive++;
    try {
      const img = new Image();
      img.referrerPolicy = 'no-referrer';
      img.decoding = 'async';
      img.onload = img.onerror = () => {
        iconPreloadActive--;
        drainIconPreloads();
      };
      img.src = url;
    } catch {
      iconPreloadActive--;
    }
  }
}
function prefetchUpcomingAssets() {
  const vh = window.innerHeight || 800;
  const activeScope = document.querySelector('.page.active') || document;
  activeScope.querySelectorAll('[data-detail]').forEach(card => {
    const r = card.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && r.top < vh + 950 && r.bottom > -300) {
      const existingImg = card.querySelector('img');
      if (existingImg && existingImg.complete && existingImg.naturalWidth > 0) {
        const curSrc = existingImg.getAttribute('src');
        if (curSrc) preloadedIconUrls.add(curSrc);
        return;
      }
      if (r.top >= vh - 50) {
        const a = asset(card.dataset.detail);
        const u = assetIconUrl(a);
        if (u) enqueuePreloadIcon(u);
      }
    }
  });
  if (Array.isArray(lastFilteredMarket) && lastFilteredMarket.length > marketLimit) {
    const upcomingSlice = lastFilteredMarket.slice(marketLimit, marketLimit + 12);
    for (const a of upcomingSlice) {
      if (!a?.id) continue;
      const u = assetIconUrl(a);
      if (u) enqueuePreloadIcon(u);
    }
  }
  drainIconPreloads();
}
function prefetchUpcomingSparks() { prefetchUpcomingAssets(); }
function hydrateSparks(forceUpdate = false){
  const hasAnySparks = Boolean(serverSparksMap && Object.keys(serverSparksMap).length > 0);
  document.querySelectorAll('[data-spark]').forEach(el=>{
    const id=el.dataset.spark;
    if(!id)return;
    let svgTpl=sparkSvgCache.get(id)||'';
    if(!svgTpl&&serverSparksMap&&serverSparksMap[id]&&Array.isArray(serverSparksMap[id].p)&&serverSparksMap[id].p.length>=2){
      const entry=serverSparksMap[id];
      svgTpl=renderSparkFromPoints(id,entry.p,entry.r||'1D',true,buildCanonicalSparkMeta(id,entry));
    }
    if(svgTpl){
      if(forceUpdate||!el.querySelector('svg')||el.dataset.sparkState!=='ready'){
        el.innerHTML=instantiateSparkSvg(svgTpl);
        el.dataset.sparkState='ready';
      }
      return;
    }
    if(!el.querySelector('svg')){
      el.dataset.sparkState=(!serverSparksLoadedOnce||sparksJob||!hasAnySparks||serverSparksUnavailable)?'loading':'unavailable';
    }
  });
  prefetchUpcomingAssets();
}
let sparkScrollTimer=0;
window.addEventListener('scroll',()=>{
  clearTimeout(sparkScrollTimer);
  sparkScrollTimer=setTimeout(()=>{
    prefetchUpcomingAssets();
    checkMarketAutoLoad();
  },60);
},{passive:true});
