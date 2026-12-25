// @module charts/engine — Sparkline SVG caching, source canonicalization, gap segmentation, SVG curve generation, interactive chart painting
const sparkSvgCache = new Map();
const sparkSvgMeta = new Map();
let sparkSvgSeq = 0;
function instantiateSparkSvg(svgTemplate) {
  if (!svgTemplate) return '';
  return svgTemplate.replace(/__SGID__/g, 'sg_' + (++sparkSvgSeq));
}
function normalizeClientSourceTag(src) {
  const s = String(src || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'iran-market' || s === 'iranmarket' || s === 'f_nerkh') return 'iran_market';
  if (s === 'f_nerkhara') return 'nerkhara';
  if (s === 'f_bonbast') return 'bonbast';
  if (s === 'wallex_cache') return 'wallex';
  if (
    s === 'd1_intraday' || s === 'memory_intraday' || s === 'archive' ||
    s === 'rolling' || s === 'unknown' || s === 'legacy' ||
    s === 'server-sparks-snapshot' || s === 'live' || s === 'cache' || s === 'stale_snapshot'
  ) return '';
  return s;
}
function resolveChartCanonicalSource(meta = null) {
  if (!meta || typeof meta !== 'object') return '';
  return normalizeClientSourceTag(meta.chartSource)
    || normalizeClientSourceTag(meta.u)
    || normalizeClientSourceTag(meta.upstreamSource)
    || normalizeClientSourceTag(meta.source);
}
function isDomesticMarketAsset(a, meta = null) {
  if (a?.id === 'usdt') return false;
  if (meta && typeof meta.isDomestic === 'boolean') return meta.isDomestic;
  if (meta && (meta.currency === 'IRT' || meta.source === 'd1_intraday' || meta.source === 'iran_market' || meta.source === 'nerkhara' || meta.source === 'nerkhsanj')) {
    return true;
  }
  return Boolean(a && a.cat !== 'crypto');
}
function buildCanonicalSparkMeta(id, entry, curA = null) {
  if (!entry || typeof entry !== 'object') return null;
  const a = curA || (typeof asset === 'function' ? asset(id) : null);
  const entryRange = entry.r === '1W' ? '1W' : '1D';
  const isDom = entry.s === 'd1_intraday' || Boolean(a && a.id !== 'usdt' && a.cat !== 'crypto');
  const pts = Array.isArray(entry.p) ? entry.p : [];
  const lastPtTs = pts.length ? Number(pts[pts.length - 1]?.[0] || 0) : 0;
  return {
    source: entry.s || 'server-sparks-snapshot',
    chartSource: entry.u || normalizeClientSourceTag(entry.s) || null,
    priceSource: a?.source || entry.u || entry.s || null,
    lastDataAt: lastPtTs > 1500000000 ? lastPtTs : null,
    resolution: (isDom || id === 'usdt') ? (entryRange === '1W' ? '4h' : '1h') : '5m',
    dataStatus: isDom
      ? (typeof isClientTehranMarketOpen === 'function' && isClientTehranMarketOpen() && typeof isStale === 'function' && !isStale(a) ? 'live' : 'published')
      : (a?.stale ? 'published' : 'live'),
    isDomestic: isDom,
    currency: isDom || id === 'usdt' ? (a?.currency || 'IRT') : 'USDT',
    isPrecomputedSpark: true
  };
}
function renderSparkFromPoints(id, rawPts, usedRange = '1D', deferDom = false, sparkMeta = null) {
  if (!id) return '';
  const curA = asset(id);
  const cachedMeta = sparkMeta || histories.get(id + ':' + usedRange)?.meta || null;
  const p = withCurrent(rawPts, curA, usedRange, cachedMeta);
  if (p.length < 2) return '';
  const sparkPct = p[0][1] > 0
    ? ((p.at(-1)[1] - p[0][1]) / p[0][1]) * 100
    : (Number.isFinite(curA?.change) ? curA.change : 0);
  const isUp = sparkPct >= 0;
  const svg = chartSVG(p, isUp ? '#10b981' : '#f43f5e', true, true, usedRange, isDomesticMarketAsset(curA, cachedMeta));
  sparkSvgCache.set(id, svg);
  sparkSvgMeta.set(id, { at: Date.now(), range: usedRange, chartSource: resolveChartCanonicalSource(cachedMeta) || null });
  if (!deferDom) {
    document.querySelectorAll('[data-spark="' + id + '"]').forEach(el => {
      el.innerHTML = instantiateSparkSvg(svg);
      el.dataset.sparkState = 'ready';
    });
  }
  return svg;
}
function spark(a){
  if (!a || !a.id) {
    return `<span data-spark="" aria-hidden="true"></span>`;
  }
  const label = 'نمودار ۲۴ ساعت';
  let svgTpl = sparkSvgCache.get(a.id) || '';
  if (!svgTpl && serverSparksMap && serverSparksMap[a.id] && Array.isArray(serverSparksMap[a.id].p) && serverSparksMap[a.id].p.length >= 2) {
    const entry = serverSparksMap[a.id];
    svgTpl = renderSparkFromPoints(a.id, entry.p, entry.r || '1D', true, buildCanonicalSparkMeta(a.id, entry, a));
  }
  if (svgTpl) {
    return `<span data-spark="${escapeHtml(a.id)}" data-spark-state="ready" aria-label="${escapeHtml(label)}">${instantiateSparkSvg(svgTpl)}</span>`;
  }
  const hasAnySparks = Boolean(serverSparksMap && Object.keys(serverSparksMap).length > 0);
  const stateTag = (!serverSparksLoadedOnce || sparksJob || !hasAnySparks || serverSparksUnavailable) ? 'loading' : 'unavailable';
  return `<span data-spark="${escapeHtml(a.id)}" data-spark-state="${stateTag}" aria-label="${escapeHtml(label)}"></span>`;
}
function lineChart(values,color='#d7ff61',fill=true){return chartSVG(values.map((v,i)=>[i,v]),color,fill)}
function normalizeChartPoints(rawPoints) {
  if (!Array.isArray(rawPoints) || !rawPoints.length) return [];
  const cleaned = [];
  for (let i = 0; i < rawPoints.length; i++) {
    const pt = rawPoints[i];
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const ts = Number(pt[0]);
    const val = Number(pt[1]);
    const src = typeof pt[2] === 'string' ? normalizeClientSourceTag(pt[2]) : '';
    if (Number.isFinite(ts) && Number.isFinite(val) && val > 0) {
      cleaned.push(src ? [ts, val, src] : [ts, val]);
    }
  }
  if (!cleaned.length) return [];
  cleaned.sort((a, b) => a[0] - b[0]);
  const deduped = [cleaned[0]];
  for (let i = 1; i < cleaned.length; i++) {
    if (cleaned[i][0] === deduped[deduped.length - 1][0]) {
      deduped[deduped.length - 1] = cleaned[i];
    } else {
      deduped.push(cleaned[i]);
    }
  }
  return deduped;
}
function getMissingLeftHistoryInfo(points, opts = {}) {
  const pts = normalizeChartPoints(points);
  if (pts.length < 2) return { hasMissingLeft: false, rangeStartTs: 0, rangeEndTs: 0 };
  const range = String(opts.range || '1D');
  const isDom = Boolean(opts.isDomestic);
  const rangeMap = (typeof CLIENT_RANGES !== 'undefined' && CLIENT_RANGES) ? CLIENT_RANGES : { '1H': 3600, '1D': 86400, '3D': 259200, '1W': 604800, '1M': 2592000, '1Y': 31536000, '3Y': 94608000, 'ALL': 315360000 };
  const rangeSpan = Number(opts.rangeSpan) || Number(rangeMap[range]) || 0;
  const rawStart = Number(opts.rangeStartTs);
  const rawEnd = Number(opts.rangeEndTs);
  const lastTs = pts[pts.length - 1][0];
  const firstTs = pts[0][0];
  const rangeEndTs = (Number.isFinite(rawEnd) && rawEnd > 1500000000) ? Math.max(rawEnd, lastTs) : lastTs;
  const rangeStartTs = (Number.isFinite(rawStart) && rawStart > 1500000000)
    ? Math.floor(rawStart)
    : ((rangeSpan > 0 && Number.isFinite(rawEnd) && rawEnd > 1500000000) ? Math.max(1500000000, Math.floor(rangeEndTs - rangeSpan)) : 0);
  if (!(rangeStartTs > 1500000000) || !(firstTs > rangeStartTs) || !(rangeEndTs > rangeStartTs)) {
    return { hasMissingLeft: false, rangeStartTs, rangeEndTs };
  }
  const stepSec = range === '1H' ? (isDom ? 300 : 60) : (range === '1D' ? (isDom ? 3600 : 300) : (range === '3D' ? 3600 : (range === '1W' ? 14400 : (range === '1M' ? 28800 : (range === '1Y' ? 86400 : (range === '3Y' ? 259200 : 3600))))));
  const minGap = Math.max(stepSec * 3, rangeSpan * 0.08);
  const hasMissingLeft = (firstTs - rangeStartTs) > minGap;
  return { hasMissingLeft, rangeStartTs, rangeEndTs };
}
function chartGeometry(points, bounds = null) {
  const pts = normalizeChartPoints(points);
  if (!pts.length) return [];
  const vals = pts.map(p => p[1]);
  const rawMin = Math.min(...vals), rawMax = Math.max(...vals);
  const min = (bounds && Number.isFinite(bounds.minOverride)) ? Math.min(rawMin, bounds.minOverride) : rawMin;
  const max = (bounds && Number.isFinite(bounds.maxOverride)) ? Math.max(rawMax, bounds.maxOverride) : rawMax;
  const span = max - min || (min * 0.01 || 1);
  const rawT0 = pts[0][0], rawT1 = pts.at(-1)[0];
  const t0 = (bounds && Number.isFinite(bounds.t0Override) && bounds.t0Override > 1500000000 && bounds.t0Override < rawT0) ? bounds.t0Override : rawT0;
  const t1 = (bounds && Number.isFinite(bounds.t1Override) && bounds.t1Override > rawT1) ? bounds.t1Override : rawT1;
  return pts.map(p => [8 + ((p[0] - t0) / (t1 - t0 || 1)) * 624, 168 - ((p[1] - min) / span) * 140]);
}
function getClientGapThresholdSec(range='1D',isDomestic=false){
  if(range==='1H')return isDomestic?7200:1800;
  if(range==='1D')return isDomestic?90000:21600;
  if(range==='3D')return isDomestic?216000:43200;
  if(range==='1W')return isDomestic?345600:86400;
  if(range==='1M')return isDomestic?604800:432000;
  if(range==='1Y')return 1814400;
  if(range==='3Y')return 5184000;
  if(range==='ALL')return 5184000;
  return isDomestic?216000:43200;
}
function splitClientChartGapSegments(points,range='1D',isDomestic=false){
  if(!Array.isArray(points)||!points.length)return [];
  const maxGap=getClientGapThresholdSec(range,isDomestic);
  const segs=[];
  let cur=[[points[0],0]];
  for(let i=1;i<points.length;i++){
    if((points[i][0]-points[i-1][0])>maxGap){
      segs.push(cur);
      cur=[[points[i],i]];
    }else{
      cur.push([points[i],i]);
    }
  }
  if(cur.length)segs.push(cur);
  return segs;
}
function smoothPath(p){
  const n=p.length;
  if(n<2)return '';
  if(n===2)return `M${p[0][0].toFixed(2)},${p[0][1].toFixed(2)} L${p[1][0].toFixed(2)},${p[1][1].toFixed(2)}`;
  const dx=[],dy=[],m=[];
  for(let i=0;i<n-1;i++){
    const dxi=p[i+1][0]-p[i][0];
    const dyi=p[i+1][1]-p[i][1];
    dx.push(dxi);
    dy.push(dyi);
    m.push(Math.abs(dxi)>1e-6?dyi/dxi:0);
  }
  const t=new Array(n).fill(0);
  t[0]=m[0];
  t[n-1]=m[n-2];
  for(let i=1;i<n-1;i++){
    if(m[i-1]*m[i]<=0){
      t[i]=0;
    }else{
      t[i]=(m[i-1]+m[i])*0.5;
    }
  }
  for(let i=0;i<n-1;i++){
    if(Math.abs(m[i])<1e-9){
      t[i]=0;
      t[i+1]=0;
    }else{
      const a=t[i]/m[i];
      const b=t[i+1]/m[i];
      const s=a*a+b*b;
      if(s>9){
        const k=3/Math.sqrt(s);
        t[i]=k*a*m[i];
        t[i+1]=k*b*m[i];
      }
    }
  }
  let d=`M${p[0][0].toFixed(2)},${p[0][1].toFixed(2)}`;
  for(let i=0;i<n-1;i++){
    const h=dx[i];
    if(h<=1e-6){
      d+=` L${p[i+1][0].toFixed(2)},${p[i+1][1].toFixed(2)}`;
      continue;
    }
    const c1x=p[i][0]+h/3;
    const c1y=p[i][1]+t[i]*h/3;
    const c2x=p[i+1][0]-h/3;
    const c2y=p[i+1][1]-t[i+1]*h/3;
    d+=` C${c1x.toFixed(2)},${c1y.toFixed(2)} ${c2x.toFixed(2)},${c2y.toFixed(2)} ${p[i+1][0].toFixed(2)},${p[i+1][1].toFixed(2)}`;
  }
  return d;
}
function resolveOverlayLayout(points, overlay) {
  if (!overlay || typeof overlay !== 'object' || !points.length) return null;
  const vals = points.map(p => p[1]);
  const rawMin = Math.min(...vals), rawMax = Math.max(...vals);
  const rawSpan = Math.max(rawMax - rawMin, rawMin * 0.004 || 1);
  if (overlay.mode === 'reference') {
    const refVal = Number(overlay.value);
    if (!Number.isFinite(refVal) || !(refVal > 0)) return null;
    const combMin = Math.min(rawMin, refVal);
    const combMax = Math.max(rawMax, refVal);
    const combSpan = combMax - combMin;
    if (combSpan <= rawSpan * 2.8) {
      return { mode: 'reference', scaleMode: 'shared', refVal, minOverride: combMin, maxOverride: combMax };
    }
    return { mode: 'reference', scaleMode: 'clamped', refVal, clampedY: refVal > rawMax ? 14 : 166 };
  }
  const ovPts = normalizeChartPoints(overlay.points);
  if (ovPts.length < 2) return null;
  const refVals = ovPts.map(p => p[1]);
  const refMin = Math.min(...refVals), refMax = Math.max(...refVals);
  const refSpan = Math.max(refMax - refMin, refMin * 0.004 || 1);
  const combMin = Math.min(rawMin, refMin);
  const combMax = Math.max(rawMax, refMax);
  const combSpan = combMax - combMin;
  // Auto-switch to normalized relative scale whenever gap would flatten the main chart
  if (combSpan <= rawSpan * 2.8) {
    return {
      mode: 'series',
      scaleMode: 'shared',
      ovPts,
      ovMin: refMin,
      ovMax: refMax,
      ovSpan: refSpan,
      minOverride: combMin,
      maxOverride: combMax
    };
  }
  return {
    mode: 'series',
    scaleMode: 'normalized',
    ovPts,
    ovMin: refMin,
    ovMax: refMax,
    ovSpan: refSpan
  };
}
function computeOverlayY(val, layout, mainScaleMin, mainScaleSpan) {
  if (!layout || !(val > 0)) return 90;
  if (layout.mode === 'reference') {
    if (layout.scaleMode === 'clamped') return layout.clampedY;
    return Math.max(10, Math.min(174, 168 - ((val - mainScaleMin) / mainScaleSpan) * 140));
  }
  if (layout.scaleMode === 'normalized') {
    return 154 - ((val - layout.ovMin) / layout.ovSpan) * 124;
  }
  return 168 - ((val - mainScaleMin) / mainScaleSpan) * 140;
}
function buildOverlaySvgMarkup(points, geomBounds, overlay, layout, range, isDomestic) {
  if (!overlay || !layout || !points.length) return '';
  const ovColor = overlay.color || '#F59E0B';
  const vals = points.map(p => p[1]);
  const rawMin = Math.min(...vals), rawMax = Math.max(...vals);
  const min = (geomBounds && Number.isFinite(geomBounds.minOverride)) ? Math.min(rawMin, geomBounds.minOverride) : rawMin;
  const max = (geomBounds && Number.isFinite(geomBounds.maxOverride)) ? Math.max(rawMax, geomBounds.maxOverride) : rawMax;
  const span = max - min || (min * 0.01 || 1);
  const rawT0 = points[0][0], rawT1 = points.at(-1)[0];
  const t0 = (geomBounds && Number.isFinite(geomBounds.t0Override) && geomBounds.t0Override > 1500000000 && geomBounds.t0Override < rawT0) ? geomBounds.t0Override : rawT0;
  const t1 = (geomBounds && Number.isFinite(geomBounds.t1Override) && geomBounds.t1Override > rawT1) ? geomBounds.t1Override : rawT1;
  if (layout.mode === 'reference') {
    const y = computeOverlayY(layout.refVal, layout, min, span);
    return `<line class="chart-overlay-line is-reference" x1="8" y1="${y.toFixed(2)}" x2="632" y2="${y.toFixed(2)}" stroke="${ovColor}" stroke-width="1.9" stroke-dasharray="6 5" stroke-linecap="round" opacity="0.9" vector-effect="non-scaling-stroke"/>`;
  }
  const ovPts = layout.ovPts;
  const ovCoords = ovPts.map(pt => [8 + ((pt[0] - t0) / (t1 - t0 || 1)) * 624, computeOverlayY(pt[1], layout, min, span)]);
  const ovSegs = splitClientChartGapSegments(ovPts, range, isDomestic).map(seg => seg.map(([, idx]) => ovCoords[idx]));
  const ovD = ovSegs.filter(seg => seg.length >= 2).map(smoothPath).join(' ');
  if (!ovD) return '';
  return `<path class="chart-overlay-line" d="${ovD}" fill="none" stroke="${ovColor}" stroke-width="1.9" stroke-dasharray="5 4" stroke-linecap="round" stroke-linejoin="round" opacity="0.92" vector-effect="non-scaling-stroke"/>`;
}
function buildReferenceLineMarkup(refVal, min, span) {
  const v = Number(refVal);
  if (!Number.isFinite(v) || !(v > 0) || !(span > 0)) return '';
  const y = 168 - ((v - min) / span) * 140;
  if (y < 6 || y > 174) return '';
  return `<line class="chart-ref-line" x1="0" y1="${y.toFixed(2)}" x2="640" y2="${y.toFixed(2)}" stroke="currentColor" stroke-width="1" stroke-dasharray="4 6" opacity="0.28" vector-effect="non-scaling-stroke"/>`;
}
function buildAlertLinesSvgMarkup(alertLines, min, span) {
  if (!Array.isArray(alertLines) || !alertLines.length || !(span > 0)) return '';
  return alertLines.map((al) => {
    const v = Number(al?.value);
    if (!Number.isFinite(v) || !(v > 0)) return '';
    const rawY = 168 - ((v - min) / span) * 140;
    const y = Math.max(10, Math.min(170, rawY));
    return `<line class="chart-alert-saved-line" x1="0" y1="${y.toFixed(2)}" x2="640" y2="${y.toFixed(2)}" stroke="#F0B90B" stroke-width="1.25" stroke-dasharray="5 5" opacity="0.58" vector-effect="non-scaling-stroke"/>`;
  }).join('');
}
function chartSVG(points,color,fill=true,sparkMode=false,range='1D',isDomestic=false,splitTs=null,bounds=null,overlay=null,referenceVal=null,alertLines=null){
  points=normalizeChartPoints(points);
  if(points.length<2)return '';
  const rawSegs=splitClientChartGapSegments(points,range,isDomestic);
  if(sparkMode){
    const vals=points.map(p=>p[1]),min=Math.min(...vals),max=Math.max(...vals),span=max-min||(min*0.01||1),t0=points[0][0],t1=points.at(-1)[0];
    const sp=points.map(p=>[4+((p[0]-t0)/(t1-t0||1))*115,41-((p[1]-min)/span)*34]);
    const geomSegs=rawSegs.map(seg=>seg.map(([,idx])=>sp[idx]));
    const gid='__SGID__';
    const areaPaths=fill?geomSegs.filter(seg=>seg.length>=2).map(seg=>{const d=smoothPath(seg);return `<path d="${d} L${seg[seg.length-1][0]},47 L${seg[0][0]},47 Z" fill="url(#${gid})"/>`;}).join(''):'';
    const strokeD=geomSegs.filter(seg=>seg.length>=2).map(smoothPath).join(' ');
    const singleDots=geomSegs.filter(seg=>seg.length===1).map(seg=>`<circle cx="${seg[0][0]}" cy="${seg[0][1]}" r="1.8" fill="${color}" stroke="var(--paper, #ffffff)" stroke-width="0.7"/>`).join('');
    const last=sp[sp.length-1];
    return `<svg style="direction:ltr;overflow:visible" viewBox="0 0 128 48" preserveAspectRatio="xMidYMid meet" role="img" aria-label="نمودار روند قیمت"><defs><linearGradient id="${gid}" x1="0" x2="0" y1="0" y2="1"><stop stop-color="${color}" stop-opacity=".34"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient></defs>${areaPaths}${strokeD?`<path d="${strokeD}" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`:''}${singleDots}<circle class="spark-dot-halo" cx="${last[0]}" cy="${last[1]}" r="6.5" fill="${color}"/><circle class="spark-dot-core" cx="${last[0]}" cy="${last[1]}" r="3.2" fill="${color}" stroke="var(--paper, #ffffff)" stroke-width="1"/></svg>`;
  }
  const missingInfo=bounds?getMissingLeftHistoryInfo(points,{range,isDomestic,rangeStartTs:bounds.rangeStartTs,rangeEndTs:bounds.rangeEndTs}):{hasMissingLeft:false,rangeStartTs:0,rangeEndTs:0};
  const ovLayout=overlay?resolveOverlayLayout(points,overlay):null;
  const yBounds=(ovLayout&&ovLayout.scaleMode==='shared')?{minOverride:ovLayout.minOverride,maxOverride:ovLayout.maxOverride}:null;
  const geomBounds=(missingInfo.hasMissingLeft||yBounds)?{...(missingInfo.hasMissingLeft?{t0Override:missingInfo.rangeStartTs,t1Override:missingInfo.rangeEndTs}:{}),...(yBounds||{})}:null;
  const valsAll=points.map(pt=>pt[1]);
  const scaleMin=yBounds?Math.min(Math.min(...valsAll),yBounds.minOverride):Math.min(...valsAll);
  const scaleMax=yBounds?Math.max(Math.max(...valsAll),yBounds.maxOverride):Math.max(...valsAll);
  const scaleSpan=scaleMax-scaleMin||(scaleMin*0.01||1);
  const p=chartGeometry(points,geomBounds),gid='chart-'+uid();
  const refMarkup=referenceVal!=null?buildReferenceLineMarkup(referenceVal,scaleMin,scaleSpan):'';
  const alertMarkup=Array.isArray(alertLines)&&alertLines.length?buildAlertLinesSvgMarkup(alertLines,scaleMin,scaleSpan):'';
  const missingMarkup=(missingInfo.hasMissingLeft&&p.length&&p[0][0]>12)?`<line class="chart-missing-history-line" x1="8" y1="${p[0][1]}" x2="${p[0][0]}" y2="${p[0][1]}" stroke="var(--muted, #94a3b8)" stroke-width="1.8" stroke-dasharray="5 5" stroke-linecap="round" opacity="0.85" vector-effect="non-scaling-stroke"/><circle class="chart-missing-history-dot" cx="${p[0][0]}" cy="${p[0][1]}" r="2.8" fill="var(--muted, #94a3b8)" stroke="var(--paper, #ffffff)" stroke-width="1" vector-effect="non-scaling-stroke"/>`:'';
  const overlayMarkup=ovLayout?buildOverlaySvgMarkup(points,geomBounds,overlay,ovLayout,range,isDomestic):'';
  const hasPreSplit=Number.isFinite(splitTs)&&splitTs>points[0][0]&&splitTs<points[points.length-1][0];
  if(!hasPreSplit){
    const geomSegs=rawSegs.map(seg=>seg.map(([,idx])=>p[idx]));
    const areaPaths=fill?geomSegs.filter(seg=>seg.length>=2).map(seg=>{const d=smoothPath(seg);return `<path d="${d} L${seg[seg.length-1][0]},180 L${seg[0][0]},180 Z" fill="url(#${gid})"/>`;}).join(''):'';
    const strokeD=geomSegs.filter(seg=>seg.length>=2).map(smoothPath).join(' ');
    const singleDots=geomSegs.filter(seg=>seg.length===1).map(seg=>`<circle cx="${seg[0][0]}" cy="${seg[0][1]}" r="3" fill="${color}" stroke="var(--paper, #ffffff)" stroke-width="1.2"/>`).join('');
    return `<svg style="direction:ltr" viewBox="0 0 640 180" preserveAspectRatio="none" role="img" aria-label="تاریخچه واقعی قیمت؛ زمان از چپ به راست"><defs><linearGradient id="${gid}" x1="0" x2="0" y1="0" y2="1"><stop stop-color="${color}" stop-opacity=".26"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient></defs>${refMarkup}${alertMarkup}${missingMarkup}${areaPaths}${overlayMarkup}${strokeD?`<path d="${strokeD}" fill="none" stroke="${color}" stroke-width="2.15" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`:''}${singleDots}<g class="crosshair" visibility="hidden"><line y1="0" y2="180" stroke="${color}" stroke-dasharray="3 4" vector-effect="non-scaling-stroke"/></g></svg>`;
  }
  const preColor='#94a3b8';
  const preSegs=[],postSegs=[];
  let splitMarkerCoord=null;
  for(const seg of rawSegs){
    const pre=[],post=[];
    for(let k=0;k<seg.length;k++){
      const [pt,idx]=seg[k];
      const ts=pt[0];
      const coord=p[idx];
      if(ts<splitTs){
        pre.push(coord);
        if(k+1<seg.length){
          const nextTs=seg[k+1][0][0];
          const nextCoord=p[seg[k+1][1]];
          if(nextTs===splitTs){
            pre.push(nextCoord);
            splitMarkerCoord=nextCoord;
          }else if(nextTs>splitTs){
            const ratio=(splitTs-ts)/(nextTs-ts||1);
            const mid=[coord[0]+(nextCoord[0]-coord[0])*ratio,coord[1]+(nextCoord[1]-coord[1])*ratio];
            pre.push(mid);
            post.push(mid);
            splitMarkerCoord=mid;
          }
        }
      }else{
        if(ts===splitTs&&!splitMarkerCoord)splitMarkerCoord=coord;
        post.push(coord);
      }
    }
    if(pre.length)preSegs.push(pre);
    if(post.length)postSegs.push(post);
  }
  const preAreas=fill?preSegs.filter(s=>s.length>=2).map(s=>`<path d="${smoothPath(s)} L${s[s.length-1][0]},180 L${s[0][0]},180 Z" fill="url(#${gid}-pre)"/>`).join(''):'';
  const preStrokeD=preSegs.filter(s=>s.length>=2).map(smoothPath).join(' ');
  const postAreas=fill?postSegs.filter(s=>s.length>=2).map(s=>`<path d="${smoothPath(s)} L${s[s.length-1][0]},180 L${s[0][0]},180 Z" fill="url(#${gid})"/>`).join(''):'';
  const postStrokeD=postSegs.filter(s=>s.length>=2).map(smoothPath).join(' ');
  const singlePreDots=preSegs.filter(s=>s.length===1).map(s=>`<circle cx="${s[0][0]}" cy="${s[0][1]}" r="2.6" fill="${preColor}" stroke="var(--paper, #ffffff)" stroke-width="1"/>`).join('');
  const singlePostDots=postSegs.filter(s=>s.length===1).map(s=>`<circle cx="${s[0][0]}" cy="${s[0][1]}" r="3" fill="${color}" stroke="var(--paper, #ffffff)" stroke-width="1.2"/>`).join('');
  const splitDot=splitMarkerCoord?`<circle cx="${splitMarkerCoord[0]}" cy="${splitMarkerCoord[1]}" r="3.2" fill="${color}" stroke="${preColor}" stroke-width="1.4" vector-effect="non-scaling-stroke"/>`:'';
  return `<svg style="direction:ltr" viewBox="0 0 640 180" preserveAspectRatio="none" role="img" aria-label="تاریخچه واقعی قیمت؛ بخش خاکستری پیش از خرید و بخش رنگی دوره نگهداری"><defs><linearGradient id="${gid}-pre" x1="0" x2="0" y1="0" y2="1"><stop stop-color="${preColor}" stop-opacity=".18"/><stop offset="1" stop-color="${preColor}" stop-opacity="0"/></linearGradient><linearGradient id="${gid}" x1="0" x2="0" y1="0" y2="1"><stop stop-color="${color}" stop-opacity=".28"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient></defs>${missingMarkup}${preAreas}${preStrokeD?`<path data-chart-phase="pre" d="${preStrokeD}" fill="none" stroke="${preColor}" stroke-width="2" stroke-opacity="0.85" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`:''}${postAreas}${postStrokeD?`<path data-chart-phase="post" d="${postStrokeD}" fill="none" stroke="${color}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`:''}${singlePreDots}${singlePostDots}${splitDot}<g class="crosshair" visibility="hidden"><line y1="0" y2="180" stroke="${color}" stroke-dasharray="3 4" vector-effect="non-scaling-stroke"/></g></svg>`;
}
function paintChart(box, points, color, formatter, opts = {}) {
  points = normalizeChartPoints(points);
  box.style.position = 'relative';
  box.style.direction = 'ltr';
  if (points.length < 2) {
    box.innerHTML = '';
    return;
  }

  let tip = box.querySelector(':scope > .chart-tooltip');
  let glowDot = box.querySelector(':scope > .chart-glow-dot');
  const prevMissingLabel = box.querySelector(':scope > .chart-missing-history-label');
  if (prevMissingLabel) prevMissingLabel.remove();
  const prevTicks = box.querySelector(':scope > .chart-price-ticks');
  if (prevTicks) prevTicks.remove();
  const prevOvDot = box.querySelector(':scope > .chart-overlay-dot');
  if (prevOvDot) prevOvDot.remove();
  if (typeof box.querySelectorAll === 'function') {
    box.querySelectorAll(':scope > .chart-alert-saved-tag').forEach(el => el.remove());
  }
  const existingSvg = box.querySelector(':scope > svg');
  const splitTs = Number.isFinite(opts.splitTs) && opts.splitTs > 0 ? opts.splitTs : null;
  const rangeStr = opts.range || '1D';
  const overlay = (opts.overlay && typeof opts.overlay === 'object') ? opts.overlay : null;
  const referenceVal = Number.isFinite(Number(opts.referenceLine)) && Number(opts.referenceLine) > 0 ? Number(opts.referenceLine) : null;
  const alertLines = Array.isArray(opts.alertLines) ? opts.alertLines : null;
  const ovLayout = overlay ? resolveOverlayLayout(points, overlay) : null;
  const yBounds = (ovLayout && ovLayout.scaleMode === 'shared') ? { minOverride: ovLayout.minOverride, maxOverride: ovLayout.maxOverride } : null;
  const missingInfo = getMissingLeftHistoryInfo(points, {
    range: rangeStr,
    isDomestic: !!opts.isDomestic,
    rangeStartTs: opts.rangeStartTs,
    rangeEndTs: opts.rangeEndTs
  });
  const svgBounds = missingInfo.hasMissingLeft
    ? { rangeStartTs: missingInfo.rangeStartTs, rangeEndTs: missingInfo.rangeEndTs }
    : null;
  const geomBounds = (missingInfo.hasMissingLeft || yBounds)
    ? {
        ...(missingInfo.hasMissingLeft ? { t0Override: missingInfo.rangeStartTs, t1Override: missingInfo.rangeEndTs } : {}),
        ...(yBounds || {})
      }
    : null;
  const svgMarkup = chartSVG(points, color, true, false, rangeStr, !!opts.isDomestic, splitTs, svgBounds, overlay, referenceVal, alertLines);

  if (existingSvg && tip && glowDot) {
    const tmp = document.createElement('div');
    tmp.innerHTML = svgMarkup;
    const nextSvg = tmp.firstElementChild;
    if (nextSvg) existingSvg.replaceWith(nextSvg);
  } else {
    box.innerHTML = svgMarkup;
    tip = document.createElement('div');
    tip.className = 'chart-tooltip';
    tip.hidden = true;
    box.appendChild(tip);

    glowDot = document.createElement('span');
    glowDot.className = 'chart-glow-dot is-idle';
    box.appendChild(glowDot);
  }

  let ovDot = null;
  const ovPtsMap = new Map();
  if (ovLayout && ovLayout.mode === 'series' && Array.isArray(ovLayout.ovPts)) {
    for (const op of ovLayout.ovPts) {
      ovPtsMap.set(Number(op[0]), Number(op[1]));
    }
    if (ovPtsMap.size) {
      ovDot = document.createElement('span');
      ovDot.className = 'chart-overlay-dot';
      ovDot.hidden = true;
      box.appendChild(ovDot);
    }
  }

  glowDot.style.setProperty('--dot-color', color);
  glowDot.style.setProperty('--dot-halo', color === '#d84b55' || color === '#fb7185' || color === '#f43f5e' || color === '#F6465D' ? 'rgba(246,70,93,0.24)' : 'rgba(14,203,129,0.24)');

  if (box.id === 'detailChart') {
    const vals = points.map(p => p[1]);
    const minV = yBounds ? Math.min(Math.min(...vals), yBounds.minOverride) : Math.min(...vals);
    const maxV = yBounds ? Math.max(Math.max(...vals), yBounds.maxOverride) : Math.max(...vals);
    const spanV = maxV - minV || (minV * 0.01 || 1);
    const fmtTick = typeof opts.tickFormatter === 'function'
      ? opts.tickFormatter
      : (v) => (v >= 1000 ? Math.round(v).toLocaleString('en-US') : Number(v.toPrecision(4)).toString());
    const ticksEl = document.createElement('div');
    ticksEl.className = 'chart-price-ticks';
    ticksEl.setAttribute('aria-hidden', 'true');
    ticksEl.innerHTML =
      `<span>${escapeHtml(fmtTick(maxV))}</span>` +
      `<span>${escapeHtml(fmtTick(minV))}</span>`;
    box.appendChild(ticksEl);

    if (alertLines && alertLines.length) {
      for (const al of alertLines) {
        const av = Number(al?.value);
        if (!Number.isFinite(av) || !(av > 0)) continue;
        const rawY = 168 - ((av - minV) / spanV) * 140;
        const clampedY = Math.max(10, Math.min(170, rawY));
        const arrow = rawY < 10 ? ' ↑' : (rawY > 170 ? ' ↓' : '');
        const tag = document.createElement('div');
        tag.className = 'chart-alert-saved-tag';
        if (al.id) tag.dataset.alertId = String(al.id);
        tag.setAttribute('role', 'button');
        tag.setAttribute('tabindex', '0');
        tag.setAttribute('title', 'کلیک برای ویرایش یا حذف هشدار');
        tag.style.top = ((clampedY / 180) * 100).toFixed(2) + '%';
        tag.innerHTML = `<svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg><span dir="ltr">${escapeHtml(fmtTick(av) + arrow)}</span>`;
        box.appendChild(tag);
      }
    }
  }

  const geom = chartGeometry(points, geomBounds), svg = box.querySelector('svg'), cross = box.querySelector('.crosshair');
  const yScaleMin = (() => {
    const vals = points.map(p => p[1]);
    return yBounds ? Math.min(Math.min(...vals), yBounds.minOverride) : Math.min(...vals);
  })();
  const yScaleMax = (() => {
    const vals = points.map(p => p[1]);
    return yBounds ? Math.max(Math.max(...vals), yBounds.maxOverride) : Math.max(...vals);
  })();
  const yScaleSpan = yScaleMax - yScaleMin || (yScaleMin * 0.01 || 1);
  const onScrub = typeof opts.onScrub === 'function' ? opts.onScrub : null;
  if (missingInfo.hasMissingLeft && geom.length && geom[0][0] > 12) {
    const xFirst = geom[0][0];
    const yFirst = geom[0][1];
    const midX = (8 + xFirst) / 2;
    const leftPct = Math.max(12, Math.min(82, (midX / 640) * 100));
    const topPct = Math.max(14, Math.min(86, (yFirst / 180) * 100));
    const missingLabel = document.createElement('div');
    missingLabel.className = 'chart-missing-history-label';
    missingLabel.textContent = 'تاریخچه موجود نیست';
    missingLabel.style.left = `clamp(116px, ${leftPct.toFixed(2)}%, calc(100% - 68px))`;
    missingLabel.style.top = `clamp(18px, calc(${topPct.toFixed(2)}% - 14px), calc(100% - 18px))`;
    box.appendChild(missingLabel);
  }
  box.tabIndex = 0;

  const isModalChart = box.id === 'detailChart';
  const modalLives = isModalChart
    ? [...document.querySelectorAll('#modalBody [data-detail-live], #modalBody .detail-price, #modalBody .detail-hero-price')].map(el => ({ el, orig: el.innerHTML }))
    : [];
  const portLiveEl = (box.id === 'portfolioHistoryChart') ? document.querySelector('#portfolioValue') : ((box.id === 'homeChart') ? document.querySelector('#homeValue') : null);
  const origPortText = portLiveEl ? portLiveEl.innerHTML : '';

  const positionDot = (gx, gy, active) => {
    glowDot.style.left = ((gx / 640) * 100) + '%';
    glowDot.style.top = ((gy / 180) * 100) + '%';
    glowDot.classList.toggle('is-idle', !active);
    glowDot.classList.toggle('is-active', !!active);
  };

  const showAtX = (rawX, interactive = true) => {
    if (!geom.length) return;
    const minX = geom[0][0], maxX = geom[geom.length - 1][0];
    if (missingInfo.hasMissingLeft && rawX < minX - 4) {
      tip.hidden = true;
      cross.setAttribute('visibility', 'hidden');
      if (ovDot) ovDot.hidden = true;
      const last = geom[geom.length - 1];
      positionDot(last[0], last[1], false);
      for (const m of modalLives) m.el.innerHTML = m.orig;
      if (portLiveEl && origPortText) portLiveEl.innerHTML = origPortText;
      if (onScrub) onScrub(null);
      return;
    }
    const clampedX = Math.max(minX, Math.min(maxX, rawX));

    // اتصال دقیق به نزدیک‌ترین نقطه واقعی ثبت‌شده (بدون هیچ‌گونه درون‌یابی خطی یا ساخت قیمت/ساعت فرضی بین دو نقطه)
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let k = 0; k < geom.length; k++) {
      const dist = Math.abs(geom[k][0] - clampedX);
      if (dist <= bestDist) {
        bestDist = dist;
        bestIdx = k;
      }
    }

    const pt = points[bestIdx];
    const g = geom[bestIdx];
    const curX = g[0];
    const curY = g[1];
    const curVal = pt[1];
    const curTime = pt[0];

    positionDot(curX, curY, interactive);
    if (!interactive) return;

    const ovVal = (overlay && overlay.mode === 'series')
      ? (ovPtsMap.get(curTime) || null)
      : (overlay && overlay.mode === 'reference' && Number(overlay.value) > 0 ? Number(overlay.value) : null);

    if (ovDot) {
      if (ovVal && ovVal > 0 && ovLayout) {
        const ovY = computeOverlayY(ovVal, ovLayout, yScaleMin, yScaleSpan);
        ovDot.style.left = ((curX / 640) * 100) + '%';
        ovDot.style.top = ((Math.max(4, Math.min(176, ovY)) / 180) * 100) + '%';
        ovDot.hidden = false;
      } else {
        ovDot.hidden = true;
      }
    }

    const isDailyPoint = !!opts.isDaily && bestIdx < points.length - 1;
    const { time, date } = formatChartTooltipDateTime(curTime, isDailyPoint);
    const isPrePurchase = Boolean(splitTs && curTime < splitTs);

    const maxDataDec = countDecimals(curVal);
    let allowedDecimals = 0;
    if (curVal >= 1000) {
      allowedDecimals = 0;
    } else if (curVal >= 1) {
      allowedDecimals = maxDataDec > 0 ? Math.min(4, maxDataDec) : 2;
    } else {
      allowedDecimals = Math.min(6, Math.max(2, maxDataDec));
    }

    const factor = Math.pow(10, allowedDecimals);
    const valFormatted = Math.round(curVal * factor) / factor;
    const priceStr = formatter(valFormatted, allowedDecimals);

    const overlayTipHtml = (ovVal && ovVal > 0 && typeof opts.tickFormatter === 'function')
      ? `<span class="tip-overlay">ذاتی: <bdi dir="ltr">${escapeHtml(opts.tickFormatter(ovVal))}</bdi></span>`
      : '';
    const isLastPoint = bestIdx === points.length - 1;
    const rawPtSrc = (typeof pt[2] === 'string' && pt[2])
      ? pt[2]
      : (isLastPoint ? (opts.liveSource || opts.seriesSource || '') : (opts.seriesSource || ''));
    const canShowAdminSource = typeof isAdminUser === 'function' && isAdminUser();
    const formattedSrc = (canShowAdminSource && rawPtSrc && typeof formatApiSourceName === 'function')
      ? formatApiSourceName(rawPtSrc)
      : '';
    const sourceTipHtml = (formattedSrc && formattedSrc !== 'نامشخص')
      ? `<span class="tip-source" dir="ltr">${escapeHtml(formattedSrc)}</span>`
      : '';
    tip.innerHTML = '<span class="tip-time">' + escapeHtml(time) + '</span><span class="tip-date">' + escapeHtml(date + (isPrePurchase ? ' · پیش از خرید' : '')) + '</span>' + overlayTipHtml + sourceTipHtml;
    tip.hidden = false;

    const rect = svg.getBoundingClientRect();
    const w = rect.width || 340;
    const h = rect.height || box.clientHeight || 120;
    const pxX = (curX / 640) * w;
    const dotPxY = (curY / 180) * h;
    const tipW = tip.offsetWidth || ((ovVal || sourceTipHtml) ? 108 : 76);
    const halfTip = Math.ceil(tipW / 2) + 4;
    const tipH = tip.offsetHeight || 40;
    tip.style.left = Math.max(halfTip, Math.min(w - halfTip, pxX)) + 'px';
    tip.style.top = (dotPxY - tipH - 16) + 'px';

    cross.setAttribute('visibility', 'visible');
    const line = cross.querySelector('line');
    if (line) {
      line.setAttribute('x1', curX);
      line.setAttribute('x2', curX);
    }

    for (const m of modalLives) m.el.innerHTML = priceStr;
    if (portLiveEl) portLiveEl.innerHTML = priceStr;
    if (onScrub) onScrub({ value: curVal, time: curTime, index: bestIdx, point: pt, overlayVal: ovVal, isDailyPoint });
  };

  let scrubbing = false;
  let gestureMode = 'none'; // 'none' | 'pending' | 'scrub' | 'sheet'
  let gestureStartX = 0;
  let gestureStartY = 0;
  const isDetailSheetChart = () => Boolean(
    isModalChart && box.closest('#modalBackdrop .modal')
  );
  const setGestureMode = (mode) => {
    gestureMode = mode;
    if (mode === 'none') delete box.dataset.gestureMode;
    else box.dataset.gestureMode = mode;
  };
  const moveClientX = (clientX) => {
    box.dataset.activeUntil = String(Date.now() + 4000);
    const rect = svg.getBoundingClientRect();
    const x = ((clientX - rect.left) / (rect.width || 1)) * 640;
    showAtX(x, true);
  };

  const endScrub = () => {
    scrubbing = false;
    setGestureMode('none');
    box.dataset.activeUntil = '0';
    tip.hidden = true;
    cross.setAttribute('visibility', 'hidden');
    if (ovDot) ovDot.hidden = true;
    const last = geom[geom.length - 1];
    positionDot(last[0], last[1], false);
    for (const m of modalLives) m.el.innerHTML = m.orig;
    if (portLiveEl && origPortText) portLiveEl.innerHTML = origPortText;
    if (onScrub) onScrub(null);
  };

  const resolveGestureIntent = (x, y) => {
    const dx = x - gestureStartX;
    const dy = y - gestureStartY;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 7) return 'pending';
    if (Math.abs(dy) > Math.abs(dx) * 1.1) return 'sheet';
    return 'scrub';
  };

  box.onpointerdown = e => {
    if (e.pointerType === 'touch' && isDetailSheetChart()) {
      gestureStartX = e.clientX;
      gestureStartY = e.clientY;
      setGestureMode('pending');
      return;
    }
    if (e.pointerType === 'touch') {
      setGestureMode('scrub');
      scrubbing = true;
      moveClientX(e.clientX);
      return;
    }
    setGestureMode('scrub');
    scrubbing = true;
    moveClientX(e.clientX);
    try { box.setPointerCapture(e.pointerId); } catch {}
  };
  box.onpointermove = e => {
    if (e.pointerType === 'touch') {
      if (gestureMode === 'sheet') return;
      if (gestureMode === 'pending') {
        const intent = resolveGestureIntent(e.clientX, e.clientY);
        if (intent === 'pending') return;
        if (intent === 'sheet') {
          endScrub();
          setGestureMode('sheet');
          return;
        }
        setGestureMode('scrub');
        scrubbing = true;
      }
      if (!scrubbing) return;
      moveClientX(e.clientX);
      return;
    }
    moveClientX(e.clientX);
  };
  box.onpointerup = endScrub;
  box.onpointercancel = endScrub;
  box.onpointerleave = e => {
    if (!scrubbing || e.pointerType === 'mouse') endScrub();
  };
  box.ontouchstart = e => {
    if (!e.touches?.length) return;
    const t = e.touches[0];
    gestureStartX = t.clientX;
    gestureStartY = t.clientY;
    if (isDetailSheetChart()) {
      scrubbing = false;
      setGestureMode('pending');
      return;
    }
    setGestureMode('scrub');
    scrubbing = true;
    moveClientX(t.clientX);
  };
  box.ontouchmove = e => {
    if (!e.touches?.length) return;
    const t = e.touches[0];
    if (gestureMode === 'sheet') return;
    if (gestureMode === 'pending') {
      const intent = resolveGestureIntent(t.clientX, t.clientY);
      if (intent === 'pending') return;
      if (intent === 'sheet') {
        endScrub();
        setGestureMode('sheet');
        return;
      }
      setGestureMode('scrub');
      scrubbing = true;
    }
    if (e.cancelable) e.preventDefault();
    scrubbing = true;
    moveClientX(t.clientX);
  };
  box.ontouchend = endScrub;
  box.ontouchcancel = endScrub;

  const last = geom[geom.length - 1];
  positionDot(last[0], last[1], false);
}
