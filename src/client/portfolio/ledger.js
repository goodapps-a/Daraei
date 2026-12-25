// @module portfolio/ledger — Holdings ledger, cost/PnL calculations, valuation snapshots, portfolio unit conversion, portfolio history chart
function currentValue(h){return h.qty*quoteToman(asset(h.assetId))}
function ledger(records=state.holdings){const positions=new Map();let realized=0;const sorted=records.map((h,i)=>({...h,_i:i})).sort((a,b)=>String(a.date).localeCompare(String(b.date))||(a.createdAt||a._i)-(b.createdAt||b._i));for(const h of sorted){let p=positions.get(h.assetId)||{assetId:h.assetId,qty:0,cost:0,wallets:{}};const wallet=h.wallet||'اصلی',side=h.side||'buy';if(side==='buy'){p.qty+=h.qty;p.cost+=h.qty*h.buyPrice+(h.fee||0);p.wallets[wallet]=(p.wallets[wallet]||0)+h.qty;}else{if((p.wallets[wallet]||0)+1e-10<h.qty)throw Error('موجودی کیف پول '+wallet+' برای این معامله کافی نیست.');if(side==='sell'){const cost=p.qty?h.qty*p.cost/p.qty:0;p.qty-=h.qty;p.cost-=cost;realized+=h.qty*h.buyPrice-(h.fee||0)-cost;}else{if(!h.toWallet||h.toWallet===wallet)throw Error('کیف پول مقصد باید متفاوت باشد.');p.wallets[h.toWallet]=(p.wallets[h.toWallet]||0)+h.qty;realized-=h.fee||0;}p.wallets[wallet]-=h.qty;}positions.set(h.assetId,p)}return {positions:[...positions.values()].filter(p=>p.qty>1e-10),realized};}
function safeLedger(){try{return ledger()}catch{return {positions:[],realized:0,invalid:true}}}
function hasMissingPrice(){return safeLedger().positions.some(p=>!(quoteToman(asset(p.assetId))>0))}
function totalCost(){return safeLedger().positions.reduce((v,p)=>v+p.cost,0)}function totalValue(){return safeLedger().positions.reduce((v,p)=>v+p.qty*quoteToman(asset(p.assetId)),0)}function pnl(){return totalValue()-totalCost()}function roi(){return totalCost()?pnl()/totalCost()*100:0}
function loadSnapshotsFor(email){try{const raw=localStorage.getItem(acctSnapKey(email))||(!email?localStorage.getItem('darayi-valuations-v1'):'');return JSON.parse(raw||'[]').filter(x=>Array.isArray(x)&&x.length===2&&x.every(Number.isFinite))}catch{return[]}}
function saveSnapshotsFor(email,list){const arr=Array.isArray(list)?list:[];try{localStorage.setItem(acctSnapKey(email),JSON.stringify(arr));localStorage.setItem('darayi-valuations-v1',JSON.stringify(arr))}catch{}}
let snapshots=loadSnapshotsFor(state.ownerEmail);
function snapshot(){const positions=safeLedger().positions;if(!positions.length||positions.some(p=>!(asset(p.assetId).price>0)||isStale(asset(p.assetId))||asset(p.assetId).currency!=='IRT'&&(!(asset('usdt').price>0)||isStale(asset('usdt')))))return;const t=Math.floor(Date.now()/1000);if(snapshots.length&&t-snapshots.at(-1)[0]<60)return;snapshots.push([t,totalValue()]);snapshots=snapshots.filter(p=>t-p[0]<366*86400).slice(-5000);saveSnapshotsFor(state.ownerEmail,snapshots)}
function parseHoldingTimeSec(h) {
  if (!h) return null;
  let createdSec = null;
  if (Number.isFinite(h.createdAt) && h.createdAt > 0) {
    createdSec = h.createdAt > 1e11 ? Math.floor(h.createdAt / 1000) : Math.floor(h.createdAt);
  }
  if (h.date) {
    const parts = String(h.date).split('-');
    let dateSec = null;
    if (parts.length === 3 && Number(parts[0]) > 1900) {
      const d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 0, 0, 0);
      const t = Math.floor(d.getTime() / 1000);
      if (Number.isFinite(t) && t > 0) dateSec = t;
    } else {
      const t = Math.floor(new Date(h.date).getTime() / 1000);
      if (Number.isFinite(t) && t > 0) dateSec = t;
    }
    if (dateSec) {
      if (createdSec && createdSec >= dateSec && createdSec < dateSec + 86400) {
        return createdSec;
      }
      return dateSec;
    }
  }
  return createdSec;
}

function getOldestHoldingTime() {
  if (!state.holdings.length) return null;
  const times = state.holdings.map(parseHoldingTimeSec).filter(Boolean);
  return times.length ? Math.min(...times) : null;
}

function positionsAtTimeStrict(records, ts) {
  if (!Array.isArray(records) || !records.length) return [];
  const activeRecords = records.filter(h => (parseHoldingTimeSec(h) || 0) <= ts);
  if (!activeRecords.length) return [];
  try {
    return ledger(activeRecords).positions;
  } catch {
    return safeLedger().positions;
  }
}

function positionsAtTime(records, ts, windowStartTs) {
  if (!Array.isArray(records) || !records.length) return [];
  const withTime = records.map(h => ({ h, t: parseHoldingTimeSec(h) || 0 }));
  const validTimes = withTime.map(x => x.t).filter(t => t > 0);
  if (!validTimes.length) return safeLedger().positions;
  const minT = Math.min(...validTimes);
  const maxT = Math.max(...validTimes);
  if (minT === maxT || maxT <= windowStartTs) {
    return safeLedger().positions;
  }
  const cutoff = Math.max(ts, minT);
  const activeRecords = withTime.filter(x => x.t <= cutoff).map(x => x.h);
  if (!activeRecords.length) return safeLedger().positions;
  try {
    return ledger(activeRecords).positions;
  } catch {
    return safeLedger().positions;
  }
}

let portfolioChartSeq = 0;

function priceAtTime(series, ts, fallbackVal = 0) {
  if (!Array.isArray(series) || !series.length) return fallbackVal;
  if (ts <= series[0][0]) return series[0][1];
  let lo = 0, hi = series.length - 1, ans = series[0][1];
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid][0] <= ts) {
      ans = series[mid][1];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

const PORTFOLIO_UNIT_NAMES = {
  toman: { label: 'تومان', sub: 'تومان ایران', unit: 'تومان', cat: 'fiat' },
  rial: { label: 'ریال', sub: 'ریال ایران', unit: 'ریال', cat: 'fiat' },
  usd: { label: 'دلار', sub: 'دلار آمریکا', unit: 'USD', cat: 'currency' },
  eur: { label: 'یورو', sub: 'یورو اروپا', unit: 'EUR', cat: 'currency' },
  usdt: { label: 'تتر', sub: 'تتر (USDT)', unit: 'USDT', cat: 'currency' },
  gbp: { label: 'پوند', sub: 'پوند انگلیس', unit: 'GBP', cat: 'currency' },
  aed: { label: 'درهم', sub: 'درهم امارات', unit: 'AED', cat: 'currency' },
  try: { label: 'لیر', sub: 'لیر ترکیه', unit: 'TRY', cat: 'currency' },
  cny: { label: 'یوان', sub: 'یوان چین', unit: 'CNY', cat: 'currency' },
  cad: { label: 'دلار کانادا', sub: 'دلار کانادا', unit: 'CAD', cat: 'currency' },
  aud: { label: 'دلار استرالیا', sub: 'دلار استرالیا', unit: 'AUD', cat: 'currency' },
  chf: { label: 'فرانک سوئیس', sub: 'فرانک سوئیس', unit: 'CHF', cat: 'currency' },
  sar: { label: 'ریال عربستان', sub: 'ریال عربستان', unit: 'SAR', cat: 'currency' },
  qar: { label: 'ریال قطر', sub: 'ریال قطر', unit: 'QAR', cat: 'currency' },
  kwd: { label: 'دینار کویت', sub: 'دینار کویت', unit: 'KWD', cat: 'currency' },
  omr: { label: 'ریال عمان', sub: 'ریال عمان', unit: 'OMR', cat: 'currency' },
  iqd: { label: 'دینار عراق', sub: 'دینار عراق', unit: 'IQD', cat: 'currency' },
  afn: { label: 'افغانی', sub: 'افغانی', unit: 'AFN', cat: 'currency' },
  rub: { label: 'روبل', sub: 'روبل روسیه', unit: 'RUB', cat: 'currency' },
  inr: { label: 'روپیه', sub: 'روپیه هند', unit: 'INR', cat: 'currency' },
  btc: { label: 'بیت‌کوین', sub: 'Bitcoin', unit: 'BTC', cat: 'crypto' },
  eth: { label: 'اتریوم', sub: 'Ethereum', unit: 'ETH', cat: 'crypto' },
  sol: { label: 'سولانا', sub: 'Solana', unit: 'SOL', cat: 'crypto' },
  gold18: { label: 'گرم طلا ۱۸', sub: 'طلای ۱۸ عیار (گرم)', unit: 'گرم طلا ۱۸', cat: 'gold' },
  gold24: { label: 'گرم طلا ۲۴', sub: 'طلای ۲۴ عیار (گرم)', unit: 'گرم طلا ۲۴', cat: 'gold' },
  gram: { label: 'مثقال طلا', sub: 'طلای آب‌شده / مثقال', unit: 'مثقال', cat: 'gold' },
  coin: { label: 'سکه امامی', sub: 'سکه تمام بهار (امامی)', unit: 'سکه امامی', cat: 'gold' },
  bahar: { label: 'بهار آزادی', sub: 'سکه بهار آزادی', unit: 'بهار آزادی', cat: 'gold' },
  halfcoin: { label: 'نیم‌سکه', sub: 'نیم‌سکه بهار آزادی', unit: 'نیم‌سکه', cat: 'gold' },
  quartercoin: { label: 'ربع‌سکه', sub: 'ربع‌سکه بهار آزادی', unit: 'ربع‌سکه', cat: 'gold' },
  gramcoin: { label: 'سکه گرمی', sub: 'سکه یک گرمی', unit: 'سکه گرمی', cat: 'gold' },
  silver999: { label: 'نقره ۹۹۹', sub: 'نقره ۹۹۹ (هر گرم)', unit: 'گرم نقره', cat: 'metal' }
};

function portfolioUnitInfo(unitId = state.portfolioUnit) {
  const id = PORTFOLIO_UNIT_IDS.includes(unitId) ? unitId : 'toman';
  const meta = PORTFOLIO_UNIT_NAMES[id] || PORTFOLIO_UNIT_NAMES.toman;
  if (id === 'toman') {
    return { id, label: meta.label, sub: meta.sub, unitText: meta.unit, tomanPerUnit: 1, ok: true, isIrt: true, isCrypto: false };
  }
  if (id === 'rial') {
    return { id, label: meta.label, sub: meta.sub, unitText: meta.unit, tomanPerUnit: 0.1, ok: true, isIrt: true, isCrypto: false };
  }
  const a = asset(id);
  const rate = quoteToman(a);
  return {
    id,
    label: meta.label || a.name,
    sub: meta.sub || a.symbol || id,
    unitText: meta.unit || a.symbol || id.toUpperCase(),
    tomanPerUnit: rate > 0 ? rate : 0,
    ok: rate > 0,
    isIrt: false,
    isCrypto: meta.cat === 'crypto'
  };
}

function formatPortfolioUnitValue(rawVal, unitInfo, opts = {}) {
  const val = Number(rawVal);
  if (!Number.isFinite(val)) {
    return `<span class="price-wrap" style="direction:ltr;unicode-bidi:isolate;display:inline-flex;align-items:baseline"><span class="p-num">0</span><span class="p-unit">${escapeHtml(unitInfo.unitText)}</span></span>`;
  }
  if (unitInfo.isIrt) {
    const sign = val < 0 ? '−' : '';
    const numStr = formatEnPrice(Math.abs(val), 0);
    return `<span class="price-wrap" style="direction:ltr;unicode-bidi:isolate;display:inline-flex;align-items:baseline">${sign}<span class="p-num">${numStr}</span><span class="p-unit">${escapeHtml(unitInfo.unitText)}</span></span>`;
  }
  const abs = Math.abs(val);
  let maxDec = 2;
  if (unitInfo.isCrypto) {
    maxDec = abs >= 100 ? 2 : abs >= 1 ? 4 : abs >= 0.01 ? 5 : 6;
  } else {
    maxDec = abs >= 10000 ? 0 : abs >= 10 ? 2 : abs >= 0.1 ? 3 : 4;
  }
  if (typeof opts.forceDec === 'number') maxDec = opts.forceDec;
  const sign = val < 0 ? '−' : '';
  const roundedStr = abs.toLocaleString('en-US', {
    minimumFractionDigits: (abs > 0 && abs < 1 && maxDec > 2) ? 2 : 0,
    maximumFractionDigits: maxDec
  });
  return `<span class="price-wrap" style="direction:ltr;unicode-bidi:isolate;display:inline-flex;align-items:baseline">${sign}<span class="p-num">${roundedStr}</span><span class="p-unit">${escapeHtml(unitInfo.unitText)}</span></span>`;
}

function formatPortfolioMoney(tomanAmount, unitId = state.portfolioUnit, opts = {}) {
  const u = portfolioUnitInfo(unitId);
  if (!u.ok || !(u.tomanPerUnit > 0)) {
    return '<span class="p-num">—</span>';
  }
  const converted = (Number(tomanAmount) || 0) / u.tomanPerUnit;
  return formatPortfolioUnitValue(converted, u, opts);
}

function updatePortfolioUnitUI() {
  const u = portfolioUnitInfo(state.portfolioUnit);
  const btnEl = $('#portfolioUnitBtn');
  if (btnEl) {
    btnEl.title = 'واحد نمایش: ' + u.label;
    btnEl.setAttribute('aria-label', 'تغییر واحد نمایش دارایی (' + u.label + ')');
  }
}

function openPortfolioUnitModal() {
  const current = PORTFOLIO_UNIT_IDS.includes(state.portfolioUnit) ? state.portfolioUnit : 'toman';
  openModal('واحد نمایش دارایی', `
    <div class="asset-picker" style="border:0;padding:0;background:transparent">
      <input id="pUnitSearch" class="asset-picker-search" type="search" placeholder="جست‌وجوی واحد (تومان، دلار، یورو، بیت‌کوین، سکه…)" autocomplete="off" aria-label="جست‌وجوی واحد نمایش">
      <div class="asset-picker-list" id="pUnitList" role="radiogroup" style="gap:5px">
        ${PORTFOLIO_UNIT_IDS.map(id => {
          const meta = PORTFOLIO_UNIT_NAMES[id] || { label: id, sub: id, unit: id };
          const a = asset(id);
          const aData = convAssetData(id);
          const rateTxt = (id === 'toman' || id === 'rial') ? '' : (quoteToman(a) > 0 ? formatEnPrice(quoteToman(a), 0) + ' تومان' : '—');
          return `
            <button type="button" class="asset-option" role="radio" aria-checked="${id === current}" data-pick-punit="${escapeHtml(id)}" data-search="${escapeHtml(normFa(meta.label + ' ' + meta.sub + ' ' + meta.unit + ' ' + (a?.name || '') + ' ' + (a?.symbol || '') + ' ' + id))}">
              ${aData.iconHtml}
              <span class="option-copy" style="text-align:right;direction:rtl">
                <strong style="text-align:right;direction:rtl">${escapeHtml(meta.label)}</strong>
                <small style="text-align:right;direction:rtl">${escapeHtml(meta.sub)}</small>
              </span>
              ${rateTxt ? `<span style="font-weight:700;font-size:10.5px;color:var(--muted);direction:ltr;margin-inline-end:6px">${rateTxt}</span>` : ''}
              <span class="radio-dot"></span>
            </button>
          `;
        }).join('')}
      </div>
    </div>
  `);
  $('#pUnitSearch')?.addEventListener('input', e => {
    const q = normFa(e.target.value.trim());
    const words = q.split(/\s+/).filter(Boolean);
    $$('#pUnitList [data-pick-punit]').forEach(btn => {
      const s = btn.dataset.search || '';
      const match = !words.length || words.every(w => s.includes(w));
      btn.hidden = !match;
      btn.classList.toggle('is-hidden', !match);
      btn.style.setProperty('display', match ? 'flex' : 'none', 'important');
    });
  });
  $$('#pUnitList [data-pick-punit]').forEach(btn => {
    btn.onclick = () => {
      state.portfolioUnit = btn.dataset.pickPunit;
      persist();
      closeModal();
      updatePortfolioUnitUI();
      renderPortfolio();
    };
  });
}

async function computePortfolioHistoryPoints(range, unitId = 'toman') {
  const currentPositions = safeLedger().positions;
  if (!state.holdings.length || !currentPositions.length) return { status: 'empty', points: [], returnPct: 0 };
  if (hasMissingPrice()) return { status: 'loading', points: [], returnPct: 0 };

  const uInfo = portfolioUnitInfo(unitId);
  if (!uInfo.ok || !(uInfo.tomanPerUnit > 0)) {
    return { status: 'loading', points: [], returnPct: 0 };
  }

  const now = Math.floor(Date.now() / 1000);
  const curValToman = totalValue();
  const tOldest = getOldestHoldingTime();

  const allAssetIds = [...new Set([...currentPositions.map(p => p.assetId), ...state.holdings.map(h => h.assetId).filter(Boolean)])];
  const hasDomestic = allAssetIds.some(id => isDomesticMarketAsset(asset(id), histories.get(id + ':' + range)?.meta || null));

  let apiRange = range;
  if (range === 'ALL' || !range) {
    const age = tOldest ? Math.max(0, now - tOldest) : 0;
    if (age > 0 && age <= 86400) apiRange = '1D';
    else if (age > 0 && age <= 3 * 86400) apiRange = '3D';
    else if (age > 0 && age <= 7 * 86400) apiRange = '1W';
    else if (age > 0 && age <= 30 * 86400) apiRange = '1M';
    else if (age > 365 * 86400) apiRange = '3Y';
    else apiRange = '1Y';
  }

  let spanSec = CLIENT_RANGES[apiRange] || 86400;
  let windowStartTs = now - spanSec;
  const needsUsdt = allAssetIds.some(id => asset(id).currency === 'USDT') || (!uInfo.isIrt && asset(uInfo.id).currency === 'USDT');
  const seriesMap = new Map();

  const loadSeriesForRange = async (r) => {
    seriesMap.clear();
    await Promise.all(allAssetIds.map(async assetId => {
      const a = asset(assetId);
      const raw = await getHistory(assetId, r);
      const valid = withCurrent(raw, a, r, histories.get(assetId + ':' + r)?.meta || null);
      if (valid.length >= 2) {
        seriesMap.set(assetId, valid);
      }
    }));
  };

  await loadSeriesForRange(apiRange);

  if ((range === 'ALL' || !range) && apiRange === '1D' && currentPositions.some(p => !seriesMap.has(p.assetId))) {
    apiRange = '1W';
    spanSec = CLIENT_RANGES[apiRange] || 7 * 86400;
    windowStartTs = now - spanSec;
    await loadSeriesForRange(apiRange);
  }

  let usdtSeries = [];
  if (needsUsdt) {
    if (seriesMap.has('usdt')) {
      usdtSeries = seriesMap.get('usdt');
    } else {
      const usdtAsset = asset('usdt');
      const uRange = (apiRange === '1D' || apiRange === '1H') ? '1D' : apiRange;
      const uRaw = await getHistory('usdt', uRange);
      usdtSeries = withCurrent(uRaw, usdtAsset, uRange, histories.get('usdt:' + uRange)?.meta || null);
      if (usdtSeries.length < 2 && uRange === '1D') {
        const uRawW = await getHistory('usdt', '1W');
        usdtSeries = withCurrent(uRawW, usdtAsset, '1W', histories.get('usdt:1W')?.meta || null);
      }
    }
  }

  // دریافت تاریخچه واحد نمایش (اگر غیر از تومان/ریال باشد) برای تبدیل دقیق‌تر نقاط نمودار
  let unitAssetSeries = null;
  if (!uInfo.isIrt) {
    if (seriesMap.has(uInfo.id)) {
      unitAssetSeries = seriesMap.get(uInfo.id);
    } else {
      const targetA = asset(uInfo.id);
      const tRaw = await getHistory(uInfo.id, apiRange);
      const tValid = withCurrent(tRaw, targetA, apiRange, histories.get(uInfo.id + ':' + apiRange)?.meta || null);
      if (tValid.length >= 2) unitAssetSeries = tValid;
    }
  }

  const liveUsdt = asset('usdt').price > 0 ? asset('usdt').price : 0;
  const unitDivisorAtTs = (ts) => {
    if (uInfo.id === 'toman') return 1;
    if (uInfo.id === 'rial') return 0.1;
    if (unitAssetSeries && unitAssetSeries.length >= 2) {
      const pr = priceAtTime(unitAssetSeries, ts, 0);
      if (pr > 0) {
        const ta = asset(uInfo.id);
        if (ta.currency === 'USDT') {
          const fx = usdtSeries.length >= 2 ? priceAtTime(usdtSeries, ts, liveUsdt) : liveUsdt;
          if (fx > 0) return pr * fx;
        } else {
          return pr;
        }
      }
    }
    return uInfo.tomanPerUnit;
  };

  // درصد سود واقعی بر اساس خریدهای مجزا (برای کل دوره دقیقاً معادل ROI هزینه خرید هر معامله؛ برای بازه‌های زمانی بر اساس بازده تعدیل‌شده با جریان نقد)
  const calcAllTimeReturnPct = () => {
    const tCost = totalCost();
    return tCost > 0 ? ((curValToman - tCost) / tCost) * 100 : 0;
  };

  const missingCurrentSeries = currentPositions.some(p => !seriesMap.has(p.assetId));
  if (missingCurrentSeries || (needsUsdt && usdtSeries.length < 2)) {
    const realSnaps = snapshots.filter(pt => pt[0] >= windowStartTs && pt[1] > 0);
    if (realSnaps.length >= 2) {
      const snapOut = realSnaps.map(pt => [pt[0], pt[1] / unitDivisorAtTs(pt[0])]);
      const curDisp = curValToman / uInfo.tomanPerUnit;
      if (curDisp > 0 && now > snapOut[snapOut.length - 1][0]) {
        snapOut.push([now, curDisp]);
      }
      const fallbackPct = (range === 'ALL' || !range)
        ? calcAllTimeReturnPct()
        : (snapOut[0][1] > 0 ? ((snapOut.at(-1)[1] - snapOut[0][1]) / snapOut[0][1]) * 100 : 0);
      return { status: 'ok', points: snapOut, apiRange, isDaily: false, isDomestic: hasDomestic, returnPct: fallbackPct, splitTs: null };
    }
    return { status: 'unavailable', points: [], apiRange, isDomestic: hasDomestic, returnPct: 0, splitTs: null };
  }

  const tsSet = new Set();
  for (const pts of seriesMap.values()) {
    for (const pt of pts) {
      if (pt[0] >= windowStartTs - 3600) tsSet.add(pt[0]);
    }
  }
  if (needsUsdt && usdtSeries.length >= 2) {
    for (const pt of usdtSeries) {
      if (pt[0] >= windowStartTs - 3600) tsSet.add(pt[0]);
    }
  }
  let allTs = [...tsSet].sort((a, b) => a - b);

  if ((range === 'ALL' || !range) && tOldest && (now - tOldest >= 2 * 86400)) {
    const clipped = allTs.filter(ts => ts >= tOldest - 43200);
    if (clipped.length >= 2) allTs = clipped;
  }

  // مشخص کردن مرز دقیق زمان خرید (splitTs):
  // نقاط پیش از splitTs به رنگ خاکستری (نمای بازار پیش از خرید) و نقاط از splitTs به بعد به رنگ سود/زیان نمایش داده می‌شوند.
  const firstWindowTs = allTs.length ? allTs[0] : windowStartTs;
  const splitTs = (tOldest && tOldest > firstWindowTs && tOldest < now)
    ? Math.min(tOldest, now - 1)
    : null;

  if (splitTs !== null && !allTs.includes(splitTs)) {
    allTs.push(splitTs);
    allTs.sort((a, b) => a - b);
  }

  if (allTs.length > 180) {
    const step = Math.ceil(allTs.length / 180);
    allTs = allTs.filter((ts, idx) => idx === 0 || idx % step === 0 || idx === allTs.length - 1 || (splitTs !== null && ts === splitTs));
  }

  const valuePositionsAtTs = (positionsList, ts) => {
    let sumToman = 0;
    const fxAtTs = needsUsdt ? priceAtTime(usdtSeries, ts, liveUsdt) : 1;
    if (needsUsdt && !(fxAtTs > 0)) return null;
    for (const p of positionsList) {
      const a = asset(p.assetId);
      const s = seriesMap.get(p.assetId);
      if (!s || !s.length) return null;
      const pr = priceAtTime(s, ts, 0);
      if (!(pr > 0)) return null;
      const unitToman = a.currency === 'USDT' ? pr * fxAtTs : pr;
      sumToman += p.qty * unitToman;
    }
    return sumToman;
  };

  const baselinePositions = splitTs !== null
    ? (positionsAtTimeStrict(state.holdings, splitTs).length ? positionsAtTimeStrict(state.holdings, splitTs) : currentPositions)
    : currentPositions;

  const out = [];
  const evalRecords = [];
  for (const ts of allTs) {
    const activePositions = (splitTs !== null && ts < splitTs)
      ? baselinePositions
      : (positionsAtTimeStrict(state.holdings, ts).length ? positionsAtTimeStrict(state.holdings, ts) : baselinePositions);
    if (!activePositions.length) continue;
    const sumToman = valuePositionsAtTs(activePositions, ts);
    if (sumToman !== null && sumToman > 0) {
      const div = unitDivisorAtTs(ts);
      const dispVal = div > 0 ? (sumToman / div) : 0;
      if (dispVal > 0) {
        out.push([ts, dispVal]);
        evalRecords.push({ ts, positions: activePositions, val: dispVal });
      }
    }
  }

  const curDispVal = curValToman / uInfo.tomanPerUnit;
  if (curDispVal > 0 && out.length >= 1) {
    if (now > out[out.length - 1][0]) {
      out.push([now, curDispVal]);
      evalRecords.push({ ts: now, positions: currentPositions, val: curDispVal });
    } else {
      out[out.length - 1] = [now, curDispVal];
      evalRecords[evalRecords.length - 1] = { ts: now, positions: currentPositions, val: curDispVal };
    }
  }

  if (out.length < 2) return { status: 'unavailable', points: [], apiRange, returnPct: 0, splitTs: null };

  // محاسبه دقیق درصد سود فقط روی دوره نگهداری واقعی (از زمان خرید به بعد؛ بدون اثر بخش خاکستری پیش از خرید و واریز جدید)
  let returnPct = 0;
  if (range === 'ALL' || !range) {
    returnPct = calcAllTimeReturnPct();
  } else {
    const activeRecords = splitTs !== null
      ? evalRecords.filter(r => r.ts >= splitTs)
      : evalRecords;
    if (activeRecords.length >= 2) {
      const t0 = activeRecords[0].ts;
      const tEnd = activeRecords[activeRecords.length - 1].ts;
      const totalWindow = Math.max(1, tEnd - t0);
      const vStart = activeRecords[0].val;
      const vEnd = activeRecords[activeRecords.length - 1].val;
      let netFlows = 0;
      let weightedFlows = 0;

      const sigOf = (list) => list.map(p => p.assetId + ':' + p.qty.toFixed(10)).sort().join('|');
      for (let i = 1; i < activeRecords.length; i++) {
        const prev = activeRecords[i - 1];
        const cur = activeRecords[i];
        if (sigOf(prev.positions) !== sigOf(cur.positions)) {
          const prevValAtCurToman = cur.ts === now
            ? prev.positions.reduce((s, p) => s + p.qty * quoteToman(asset(p.assetId)), 0)
            : valuePositionsAtTs(prev.positions, cur.ts);
          if (prevValAtCurToman !== null && prevValAtCurToman >= 0) {
            const div = cur.ts === now ? uInfo.tomanPerUnit : unitDivisorAtTs(cur.ts);
            const prevValAtCur = div > 0 ? (prevValAtCurToman / div) : cur.val;
            const flow = cur.val - prevValAtCur;
            netFlows += flow;
            weightedFlows += flow * ((tEnd - cur.ts) / totalWindow);
          }
        }
      }
      const pureGain = (vEnd - vStart) - netFlows;
      const avgCapital = vStart + weightedFlows;
      returnPct = avgCapital > 0 && Number.isFinite(pureGain) ? (pureGain / avgCapital) * 100 : calcAllTimeReturnPct();
    } else {
      returnPct = calcAllTimeReturnPct();
    }
  }

  const isDaily = apiRange === '1M' || apiRange === '1Y' || apiRange === '3Y' || (hasDomestic && apiRange !== '1D' && apiRange !== '1H');
  return { status: 'ok', points: out, apiRange, isDaily, isDomestic: hasDomestic, returnPct, splitTs };
}

const portfolioHistoryCache = new Map();
const portfolioHistoryBusy = new Map();
function getPortfolioCacheKey(range, unitId) {
  const hSig = (state.holdings || []).map(h => `${h.id}:${h.assetId}:${h.qty}:${h.date || ''}:${h.side || 'buy'}`).join('|');
  const valBucket = Math.round(totalValue());
  return `${range}|${unitId}|${hSig}|${valBucket}`;
}
async function getPortfolioHistoryCached(range, unitId = 'toman') {
  const key = getPortfolioCacheKey(range, unitId);
  const cached = portfolioHistoryCache.get(key);
  if (cached && Date.now() - cached.at < 60000) return cached.res;
  if (portfolioHistoryBusy.has(key)) return portfolioHistoryBusy.get(key);
  const job = computePortfolioHistoryPoints(range, unitId).then(res => {
    if (res && res.status === 'ok' && res.points?.length >= 2) {
      portfolioHistoryCache.set(key, { at: Date.now(), res });
    }
    return res;
  }).finally(() => portfolioHistoryBusy.delete(key));
  portfolioHistoryBusy.set(key, job);
  return job;
}
function prefetchPortfolioRanges(unitId = state.portfolioUnit || 'toman', activeRange = portfolioRange) {
  if (!state.holdings.length || hasMissingPrice()) return;
  const ranges = ['1D', '3D', '1W', '1M', '1Y', '3Y', 'ALL'];
  for (const r of ranges) {
    if (r === activeRange) continue;
    getPortfolioHistoryCached(r, unitId).catch(() => {});
  }
}

function renderSnapshots(box, range) {
  if (!box) return false;
  if (!state.holdings.length) {
    box.innerHTML = '<div class="muted" style="padding:28px 12px;text-align:center;font-size:12px">پس از ثبت دارایی، نمودار واقعی ارزش سبد بر اساس تاریخچهٔ بازار رسم می‌شود</div>';
    return false;
  }
  const unitId = box.id === 'portfolioHistoryChart' ? (state.portfolioUnit || 'toman') : 'toman';
  const uInfo = portfolioUnitInfo(unitId);
  const seq = ++portfolioChartSeq;
  const applyRes = (res) => {
    if (seq !== portfolioChartSeq && box.id === 'portfolioHistoryChart') return;
    if (res.status === 'empty') {
      box.innerHTML = '<div class="muted" style="padding:28px 12px;text-align:center;font-size:12px">پس از ثبت دارایی، نمودار واقعی ارزش سبد بر اساس تاریخچهٔ بازار رسم می‌شود</div>';
      return;
    }
    if (res.status === 'loading') {
      box.innerHTML = '<div class="muted" style="padding:28px 12px;text-align:center;font-size:12px">در حال دریافت قیمت روز دارایی‌های سبد…</div>';
      return;
    }
    if (res.status !== 'ok' || res.points.length < 2) {
      box.innerHTML = '<div class="muted" style="padding:28px 12px;text-align:center;font-size:12px">نمودار تاییدشده‌ای برای این بازه زمانی در دسترس نیست</div>';
      if (box.id === 'portfolioHistoryChart') {
        if ($('#portfolioRangeStart')) $('#portfolioRangeStart').textContent = '—';
        if ($('#portfolioRangeEnd')) $('#portfolioRangeEnd').textContent = '—';
      }
      return;
    }
    const pts = res.points;
    const pPct = Number.isFinite(res.returnPct) ? res.returnPct : 0;
    const chartColor = pPct >= 0 ? '#16865b' : '#d84b55';
    const valFormatter = box.id === 'portfolioHistoryChart'
      ? (n => formatPortfolioUnitValue(n, uInfo))
      : money;
    const detectedDomestic = typeof res.isDomestic === 'boolean'
      ? res.isDomestic
      : safeLedger().positions.some(p => isDomesticMarketAsset(asset(p.assetId)));
    paintChart(box, pts, chartColor, valFormatter, {
      isDaily: res.isDaily,
      range: res.apiRange || range,
      isDomestic: detectedDomestic,
      splitTs: res.splitTs || null
    });
    if (box.id === 'portfolioHistoryChart') {
      const pCh = $('#portfolioChartChange');
      if (pCh) {
        pCh.textContent = fmtPctSignText(pPct);
        pCh.style.direction = 'ltr';
        pCh.style.unicodeBidi = 'isolate';
        pCh.style.color = pPct >= 0 ? 'var(--green)' : 'var(--red)';
      }
      if ($('#portfolioRangeStart')) {
        $('#portfolioRangeStart').textContent = formatAxisTime(pts[0][0], res.apiRange || range, res.isDaily);
      }
      if ($('#portfolioRangeEnd')) {
        $('#portfolioRangeEnd').textContent = 'اکنون (' + formatAxisTime(pts.at(-1)[0], res.apiRange || range, res.isDaily) + ')';
      }
    }
  };
  const key = getPortfolioCacheKey(range, unitId);
  const cached = portfolioHistoryCache.get(key);
  if (cached && Date.now() - cached.at < 60000) {
    applyRes(cached.res);
    return true;
  }
  getPortfolioHistoryCached(range, unitId).then(applyRes);
  return true;
}
function assetQtyUnit(a) {
  if (!a) return '';
  const id = String(a.id || '').toLowerCase();
  const name = String(a.name || '');
  if (id === 'gold18' || id === 'gold24' || id === 'melted' || id.startsWith('gold') || id === 'silver999' || name.includes('عیار') || ((a.cat === 'gold' || a.cat === 'gold_coin') && !id.includes('coin') && id !== 'bahar' && id !== 'gram')) {
    return 'گرم';
  }
  if (id === 'coin' || id === 'bahar' || id === 'halfcoin' || id === 'quartercoin' || id === 'gramcoin') {
    return 'عدد';
  }
  return a.symbol || '';
}

function renderPositions(){const box=$('#positions');if(!box)return;box.innerHTML=safeLedger().positions.map(p=>{const a=asset(p.assetId),value=p.qty*quoteToman(a),pl=value-p.cost,t=assetTitles(a),u=assetQtyUnit(a);return `<article class="holding"><div><b>${t.isCrypto?`${escapeHtml(t.title)} <span style="font-size:11px;font-weight:500;color:var(--muted)">(${escapeHtml(t.sub)})</span>`:escapeHtml(t.title)}</b><div class="table-note">موجودی: ${qtyFmt.format(p.qty)} ${escapeHtml(u)} · میانگین خرید: ${money(p.cost/p.qty)}</div><div class="table-note">${Object.entries(p.wallets).filter(([w,q])=>q>1e-10).map(([w,q])=>escapeHtml(w)+': '+qtyFmt.format(q)).join(' · ')}</div></div><div class="holding-right"><b>${value>0?money(value):'—'}</b><small>سود/زیان باز: ${value>0?money(pl):'نامشخص'}</small></div></article>`}).join('')}
function updateSummary(){
  const positions=safeLedger().positions, v=totalValue(), p=pnl(), missing=positions.some(p=>!(asset(p.assetId).price>0)||asset(p.assetId).currency!=='IRT'&&!(asset('usdt').price>0));
  const pUnit = state.portfolioUnit || 'toman';
  const homeChartBusy = Number($('#homeChart')?.dataset?.activeUntil || 0) > Date.now();
  const portChartBusy = Number($('#portfolioHistoryChart')?.dataset?.activeUntil || 0) > Date.now();
  if ($('#homeValue') && !homeChartBusy) $('#homeValue').innerHTML = missing ? 'ارزش در دسترس نیست' : money(v);
  if ($('#portfolioValue') && !portChartBusy) $('#portfolioValue').innerHTML = missing ? 'ارزش در دسترس نیست' : formatPortfolioMoney(v, pUnit);
  if ($('#homeCost')) $('#homeCost').innerHTML = money(totalCost());
  if ($('#homePL')) {
    $('#homePL').innerHTML = missing ? 'نامشخص' : money(Math.abs(p));
    $('#homePL').style.color = p>=0?'var(--green)':'var(--red)';
  }
  const plEl = $('#portfolioPL');
  if (plEl) {
    plEl.classList.remove('is-profit', 'is-loss', 'is-neutral');
    if (missing) {
      plEl.innerHTML = 'نامشخص';
      plEl.classList.add('is-neutral');
      plEl.style.setProperty('color', 'var(--muted)', 'important');
    } else {
      const sign = p > 0 ? '+' : (p < 0 ? '−' : '');
      plEl.innerHTML = `${sign}${formatPortfolioMoney(Math.abs(p), pUnit)}`;
      if (p > 0) {
        plEl.classList.add('is-profit');
        plEl.style.setProperty('color', 'var(--green)', 'important');
      } else if (p < 0) {
        plEl.classList.add('is-loss');
        plEl.style.setProperty('color', 'var(--red)', 'important');
      } else {
        plEl.classList.add('is-neutral');
        plEl.style.setProperty('color', 'var(--muted)', 'important');
      }
    }
  }
  if ($('#homeReturn')) {
    const rVal = roi();
    $('#homeReturn').textContent = missing ? '—' : fmtPctSignText(rVal);
    $('#homeReturn').style.direction = 'ltr';
    $('#homeReturn').style.unicodeBidi = 'isolate';
    $('#homeReturn').style.background = rVal<0?'var(--redbg)':'var(--greenbg)';
    $('#homeReturn').style.color = rVal<0?'var(--red)':'var(--green)';
  }
  if ($('#portfolioROI')) $('#portfolioROI').textContent = missing ? '—' : (fmt.format(roi())+'٪ بازده');
  const realized = safeLedger().realized || 0;
  if ($('#realizedPL')) {
    if (realized !== 0) {
      $('#realizedPL').innerHTML = 'سود/زیان محقق‌شده: ' + money(Math.abs(realized));
      $('#realizedPL').style.color = realized >= 0 ? 'var(--green)' : 'var(--red)';
      $('#realizedPL').style.display = '';
    } else {
      $('#realizedPL').textContent = '';
      $('#realizedPL').style.display = 'none';
    }
  }
  updatePortfolioUnitUI();
  renderPositions();
}
