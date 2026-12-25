// @module views/market-portfolio — Market grid/list pagination, watchlist, portfolio allocation, market movers, alerts preview, and portfolio view
function marketListRow(a, iconOpts) {
  const up = (a.change || 0) >= 0;
  const t = assetTitles(a);
  const srcHtml = isAdminUser() ? `<div class="source" style="font-size:8.5px;color:var(--muted);margin-top:2px;border-top:0;padding-top:0">${escapeHtml(srcLabel(a))}</div>` : '';
  return `
    <article class="market-list-row" data-detail="${escapeHtml(a.id)}">
      <div style="display:flex;align-items:center;gap:7px;min-width:0">
        ${assetIcon(a, iconOpts && typeof iconOpts === 'object' ? iconOpts : { loading: 'lazy' })}
        <div style="min-width:0;text-align:right;${t.isCrypto ? 'direction:ltr' : 'direction:rtl'}">
          <div style="font-weight:900;font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:right;${t.isCrypto ? 'direction:ltr' : 'direction:rtl'}">${escapeHtml(t.title)}</div>
          <div class="asset-symbol" style="font-size:10px;color:var(--muted);text-align:right;${t.isCrypto ? 'direction:ltr' : 'direction:rtl'}">${escapeHtml(t.sub)} · ${escapeHtml(catName(a.cat))}</div>
        </div>
      </div>
      <div class="list-spark" style="width:75px;height:24px">${spark(a)}</div>
      <div style="direction:ltr;text-align:right">
        <div class="row-live-price" style="font-weight:900;font-size:13px">${quote(a)}</div>
        ${srcHtml}
      </div>
      <div style="text-align:left">
        <span class="change ${up ? 'up' : 'down'}" style="padding:4px 7px;border-radius:8px;background:${up ? 'var(--greenbg)' : 'var(--redbg)'};font-size:11px">
          ${fmtPctSign(a.change || 0)}
        </span>
      </div>
    </article>
  `;
}

let lastFilteredMarket = [];
const marketSentinelObserver = new IntersectionObserver(entries => {
  for (const e of entries) {
    if (e.isIntersecting) {
      loadMoreMarket();
      break;
    }
  }
}, { rootMargin: '900px 0px' });

function checkMarketAutoLoad() {
  const sentinel = $('#marketLoadSentinel');
  if (!sentinel) return;
  const r = sentinel.getBoundingClientRect();
  if (r.top < (window.innerHeight || 800) + 900) {
    loadMoreMarket();
  }
}

function loadMoreMarket() {
  const grid = $('#marketGrid');
  const sentinel = $('#marketLoadSentinel');
  if (!grid || !sentinel || !$('#market')?.classList.contains('active')) return;
  if (marketLimit >= lastFilteredMarket.length) {
    marketSentinelObserver.unobserve(sentinel);
    sentinel.remove();
    return;
  }
  const prevLimit = marketLimit;
  marketLimit += 60;
  const nextSlice = lastFilteredMarket.slice(prevLimit, marketLimit);
  if (nextSlice.length) {
    const html = marketViewMode === 'list'
      ? nextSlice.map(a => marketListRow(a, { loading: 'lazy' })).join('')
      : nextSlice.map(a => marketCard(a, { loading: 'lazy' })).join('');
    sentinel.insertAdjacentHTML('beforebegin', html);
  }
  if (marketLimit >= lastFilteredMarket.length) {
    marketSentinelObserver.unobserve(sentinel);
    sentinel.remove();
  } else {
    sentinel.textContent = `در حال نمایش ${fmt.format(marketLimit)} از ${fmt.format(lastFilteredMarket.length)} دارایی…`;
  }
  queueMicrotask(hydrateSparks);
}

function renderMarket(){
  const rawQ = state.query.trim(), q = normFa(rawQ), key = state.filter + '|' + q + '|' + marketSort + '|' + marketViewMode;
  if (key !== marketKey) { marketKey = key; marketLimit = 60; }
  
  const activeCat = state.filter === 'all' ? 'all' : normalizeClientCategory(state.filter);
  // Market Pulse Stats for active filter/category
  const targetCategoryAssets = assets.filter(a => {
    if (activeCat !== 'all') return normalizeClientCategory(a.cat) === activeCat;
    return true;
  });
  const activeWithPrices = targetCategoryAssets.filter(a => a.price > 0);
  const upItems = activeWithPrices.filter(a => Number(a.change) > 0.0001);
  const downItems = activeWithPrices.filter(a => Number(a.change) < -0.0001);
  const validChanges = activeWithPrices.map(a => Number(a.change)).filter(c => Number.isFinite(c));
  const avgChg = validChanges.length ? (validChanges.reduce((sum, c) => sum + c, 0) / validChanges.length) : 0;
  
  const totalTxt = fmt.format(targetCategoryAssets.length);
  const upTxt = fmt.format(upItems.length);
  const downTxt = fmt.format(downItems.length);
  const avgTxt = fmtPctSignText(avgChg);
  const avgCol = avgChg >= 0 ? 'var(--green)' : 'var(--red)';

  const pulseSig = `${totalTxt}|${upTxt}|${downTxt}|${avgTxt}|${avgCol}`;
  if (renderMarket._lastPulseSig !== pulseSig) {
    renderMarket._lastPulseSig = pulseSig;
    $$('.pulseTotalCount').forEach(el => { if (el.textContent !== totalTxt) el.textContent = totalTxt; });
    $$('.pulseUpCount').forEach(el => { if (el.textContent !== upTxt) el.textContent = upTxt; });
    $$('.pulseDownCount').forEach(el => { if (el.textContent !== downTxt) el.textContent = downTxt; });
    $$('.pulseAvgChange').forEach(el => {
      if (el.textContent !== avgTxt) el.textContent = avgTxt;
      if (el.style.color !== avgCol) el.style.color = avgCol;
      el.style.direction = 'ltr';
      el.style.unicodeBidi = 'isolate';
    });
  }

  // Filter items
  let filtered = assets.filter(a => {
    if (activeCat !== 'all' && normalizeClientCategory(a.cat) !== activeCat) return false;
    if (q && !normFa(a.name + ' ' + a.symbol + ' ' + (a.en || '')).includes(q)) return false;
    return true;
  });

  // Sort items
  if (marketSort === 'gainers') {
    filtered.sort((a, b) => (b.change || 0) - (a.change || 0));
  } else if (marketSort === 'losers') {
    filtered.sort((a, b) => (a.change || 0) - (b.change || 0));
  } else if (marketSort === 'price_desc') {
    filtered.sort((a, b) => quoteToman(b) - quoteToman(a));
  } else if (marketSort === 'price_asc') {
    filtered.sort((a, b) => quoteToman(a) - quoteToman(b));
  } else if (marketSort === 'name') {
    filtered.sort((a, b) => a.name.localeCompare(b.name, 'fa'));
  } else {
    // اول ارزها، تتر، طلا و بیت‌کوین و سپس سایر رمزارزها
    filtered = sortAssetsStandard(filtered);
  }

  lastFilteredMarket = filtered;
  const list = filtered.slice(0, marketLimit);
  const grid = $('#marketGrid');
  if (grid) {
    const sentinelHtml = filtered.length > list.length
      ? `<div id="marketLoadSentinel" class="market-load-sentinel">در حال بارگذاری بیشتر…</div>`
      : '';
    const emptyHtml = (!q && activeCat !== 'all' && !targetCategoryAssets.length)
      ? `<b>دارایی فعالی در دسته «${escapeHtml(catName(activeCat))}» منتشر نشده است</b>دارایی‌های این دسته پس از فعال‌سازی در پنل مدیریت نمایش داده می‌شوند.`
      : `<b>چیزی پیدا نشد</b>عبارت دیگه‌ای جست‌وجو کن یا فیلتر را تغییر بده.`;
    if (marketViewMode === 'list') {
      grid.className = 'market-list-mode';
      grid.innerHTML = list.length
        ? list.map((a, i) => marketListRow(a, { loading: i < 12 ? 'eager' : 'lazy' })).join('') + sentinelHtml
        : `<div class="empty">${emptyHtml}</div>`;
    } else {
      grid.className = 'market-grid';
      grid.innerHTML = list.length
        ? list.map((a, i) => marketCard(a, { loading: i < 12 ? 'eager' : 'lazy' })).join('') + sentinelHtml
        : `<div class="empty" style="grid-column:1/-1">${emptyHtml}</div>`;
    }
    const sentinel = $('#marketLoadSentinel');
    if (sentinel) marketSentinelObserver.observe(sentinel);
  }

  $$('#marketFilters .filter').forEach(b => b.classList.toggle('active', b.dataset.filter === state.filter));
  if ($('#marketSortSelect')) $('#marketSortSelect').value = marketSort;
  $$('#marketViewToggle button').forEach(b => b.classList.toggle('active', b.dataset.vmode === marketViewMode));
  calculateConversion();
  queueMicrotask(() => {
    hydrateSparks();
    checkMarketAutoLoad();
  });
}
function renderWatch(){
  // Watchlist is unified with dashboard featured assets (#featuredGrid), rendered by renderFeatured().
}
const ALLOC_COLORS_KEY = 'malet-allocation-colors-v1';
const ALLOC_DEFAULT_PALETTE = ['#FCD535','#2864F0','#E84375','#20BFA9','#9255E8','#F07836','#00C2FF','#A3E635','#FF5C8A','#FB923C'];
function getCustomAllocationColors(){
  try {
    const raw = localStorage.getItem(ALLOC_COLORS_KEY);
    if (!raw) return {};
    const obj = JSON.parse(raw);
    return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
  } catch { return {}; }
}
function saveCustomAllocationColors(map){
  try { localStorage.setItem(ALLOC_COLORS_KEY, JSON.stringify(map || {})); } catch {}
}
function normalizeHexColor(v){
  const s = String(v || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return s.toUpperCase();
  if (/^[0-9a-fA-F]{6}$/.test(s)) return '#' + s.toUpperCase();
  return null;
}
function hexToRgbObj(hex){
  const n = normalizeHexColor(hex) || '#FCD535';
  return {
    r: parseInt(n.slice(1, 3), 16),
    g: parseInt(n.slice(3, 5), 16),
    b: parseInt(n.slice(5, 7), 16)
  };
}
function rgbToHex(r, g, b){
  const clamp = v => Math.max(0, Math.min(255, Math.round(Number(v) || 0)));
  return '#' + [clamp(r), clamp(g), clamp(b)].map(x => x.toString(16).padStart(2, '0')).join('').toUpperCase();
}
function resolveAllocationColor(assetId, idx, customMap){
  const map = customMap || getCustomAllocationColors();
  const c = normalizeHexColor(map[assetId]);
  return c || ALLOC_DEFAULT_PALETTE[idx % ALLOC_DEFAULT_PALETTE.length];
}
function openAllocationColorPicker(assetId, defaultHex){
  const a = asset(assetId);
  const customMap = getCustomAllocationColors();
  const initial = normalizeHexColor(customMap[assetId]) || normalizeHexColor(defaultHex) || '#FCD535';
  let cur = hexToRgbObj(initial);
  const presetsHtml = ALLOC_DEFAULT_PALETTE.map(c =>
    `<button type="button" class="rgb-preset-btn" data-preset-hex="${c}" style="background:${c}" aria-label="رنگ ${c}"></button>`
  ).join('');
  openModal('تغییر رنگ نمودار', `
    <div class="rgb-picker">
      <div class="rgb-preview-head">
        <div class="rgb-preview-swatch" id="rgbPreviewSwatch" style="background:${initial}"></div>
        <div class="rgb-preview-meta">
          <strong>${escapeHtml(a?.name || assetId)}</strong>
          <small class="muted" style="font-size:11px">تنظیم رنگ در نمودار دایره‌ای و راهنما</small>
        </div>
        <input type="text" class="rgb-hex-input" id="rgbHexInput" value="${initial}" maxlength="7" aria-label="کد رنگ هگز" />
      </div>
      <div class="rgb-sliders">
        <div class="rgb-slider-row">
          <span class="rgb-slider-label" style="color:#EF4444">R</span>
          <input type="range" min="0" max="255" value="${cur.r}" class="rgb-range" id="rgbR" aria-label="قرمز" />
          <span class="rgb-slider-val" id="rgbRVal">${cur.r}</span>
        </div>
        <div class="rgb-slider-row">
          <span class="rgb-slider-label" style="color:#10B981">G</span>
          <input type="range" min="0" max="255" value="${cur.g}" class="rgb-range" id="rgbG" aria-label="سبز" />
          <span class="rgb-slider-val" id="rgbGVal">${cur.g}</span>
        </div>
        <div class="rgb-slider-row">
          <span class="rgb-slider-label" style="color:#3B82F6">B</span>
          <input type="range" min="0" max="255" value="${cur.b}" class="rgb-range" id="rgbB" aria-label="آبی" />
          <span class="rgb-slider-val" id="rgbBVal">${cur.b}</span>
        </div>
      </div>
      <div class="rgb-presets">${presetsHtml}</div>
      <div class="form-actions">
        <button type="button" class="btn btn-lime" id="rgbSaveBtn">ذخیره رنگ</button>
        <button type="button" class="btn btn-soft" id="rgbResetBtn">پیش‌فرض</button>
      </div>
    </div>
  `);
  const swatchEl = $('#rgbPreviewSwatch');
  const hexEl = $('#rgbHexInput');
  const rEl = $('#rgbR'), gEl = $('#rgbG'), bEl = $('#rgbB');
  const rVal = $('#rgbRVal'), gVal = $('#rgbGVal'), bVal = $('#rgbBVal');
  const syncUI = (fromHex = false) => {
    const hex = rgbToHex(cur.r, cur.g, cur.b);
    if (swatchEl) swatchEl.style.background = hex;
    if (!fromHex && hexEl) hexEl.value = hex;
    if (rEl) {
      rEl.value = cur.r;
      rEl.style.background = `linear-gradient(to right, rgb(0,${cur.g},${cur.b}), rgb(255,${cur.g},${cur.b}))`;
    }
    if (gEl) {
      gEl.value = cur.g;
      gEl.style.background = `linear-gradient(to right, rgb(${cur.r},0,${cur.b}), rgb(${cur.r},255,${cur.b}))`;
    }
    if (bEl) {
      bEl.value = cur.b;
      bEl.style.background = `linear-gradient(to right, rgb(${cur.r},${cur.g},0), rgb(${cur.r},${cur.g},255))`;
    }
    if (rVal) rVal.textContent = String(cur.r);
    if (gVal) gVal.textContent = String(cur.g);
    if (bVal) bVal.textContent = String(cur.b);
    $$('.rgb-preset-btn').forEach(btn => btn.classList.toggle('active', btn.dataset.presetHex === hex));
  };
  syncUI(false);
  if (rEl) rEl.oninput = () => { cur.r = Number(rEl.value); syncUI(false); };
  if (gEl) gEl.oninput = () => { cur.g = Number(gEl.value); syncUI(false); };
  if (bEl) bEl.oninput = () => { cur.b = Number(bEl.value); syncUI(false); };
  if (hexEl) hexEl.oninput = () => {
    const parsed = normalizeHexColor(hexEl.value);
    if (parsed) { cur = hexToRgbObj(parsed); syncUI(true); }
  };
  $$('.rgb-preset-btn').forEach(btn => {
    btn.onclick = () => { cur = hexToRgbObj(btn.dataset.presetHex); syncUI(false); };
  });
  if ($('#rgbSaveBtn')) $('#rgbSaveBtn').onclick = () => {
    const map = getCustomAllocationColors();
    map[assetId] = rgbToHex(cur.r, cur.g, cur.b);
    saveCustomAllocationColors(map);
    if ($('#portfolioAllocation')) renderAllocation($('#portfolioAllocation'));
    if ($('#homeAllocation')) renderAllocation($('#homeAllocation'));
    closeModal();
    toast('رنگ نمودار ذخیره شد');
  };
  if ($('#rgbResetBtn')) $('#rgbResetBtn').onclick = () => {
    const map = getCustomAllocationColors();
    delete map[assetId];
    saveCustomAllocationColors(map);
    if ($('#portfolioAllocation')) renderAllocation($('#portfolioAllocation'));
    if ($('#homeAllocation')) renderAllocation($('#homeAllocation'));
    closeModal();
    toast('رنگ به حالت پیش‌فرض برگشت');
  };
}
function renderAllocation(target){
  if(!target)return;
  if(!state.holdings.length){
    target.innerHTML=`<div class="empty" style="grid-column:1/-1"><b>هنوز خریدی ثبت نکردی</b><p style="margin:6px 0 0;line-height:1.7">بعد از ثبت خرید، ترکیب دارایی‌ها به شکل نمودار دایره‌ای نمایش داده می‌شود.</p><div style="margin-top:12px"><button class="btn btn-lime" data-open-buy="1">＋ ثبت خرید</button></div></div>`;
    return;
  }
  const rows=safeLedger().positions.map(h=>({a:asset(h.assetId),val:currentValue(h)})).filter(x=>x.val>0);
  const byAsset=new Map();
  rows.forEach(x=>byAsset.set(x.a.id,{a:x.a,val:(byAsset.get(x.a.id)?.val||0)+x.val}));
  const items=[...byAsset.values()].sort((a,b)=>b.val-a.val);
  const total=items.reduce((sum,x)=>sum+x.val,0);
  const customMap=getCustomAllocationColors();
  let at=0;
  const stops=items.map((x,i)=>{
    const from=at;
    at+=x.val/total*100;
    const col=resolveAllocationColor(x.a.id,i,customMap);
    return `${col} ${from.toFixed(2)}% ${at.toFixed(2)}%`;
  }).join(',');
  target.innerHTML=`<div class="allocation-donut-wrap"><div class="allocation-donut" role="img" aria-label="نمودار دایره‌ای ترکیب سبد" style="background:conic-gradient(${stops})"></div><div class="donut-center"><span>ارزش سبد</span><b>${fmt.format(items.length)} دارایی</b></div></div><div class="allocation-legend">${items.map((x,i)=>{const defCol=ALLOC_DEFAULT_PALETTE[i%ALLOC_DEFAULT_PALETTE.length];const col=resolveAllocationColor(x.a.id,i,customMap);return `<div class="allocation-legend-row"><button type="button" class="swatch swatch-btn" data-pick-color="${escapeHtml(x.a.id)}" data-default-color="${defCol}" style="background:${col}" aria-label="تغییر رنگ ${escapeHtml(x.a.name)}" title="تغییر رنگ"></button><span>${escapeHtml(x.a.name)}</span><strong>${fmt.format(x.val/total*100)}٪</strong></div>`;}).join('')}</div>`;
  target.querySelectorAll('[data-pick-color]').forEach(btn => {
    btn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      openAllocationColorPicker(btn.dataset.pickColor, btn.dataset.defaultColor);
    };
  });
}
let lastMoversSig = '';
function renderMarketMovers(){
  const list = assets.filter(a => a.price > 0 && Number.isFinite(a.change) && (!a.vol || a.vol >= 2e6));
  const win = list.filter(a => a.change > 0).sort((a, b) => b.change - a.change).slice(0, 8);
  const los = list.filter(a => a.change < 0).sort((a, b) => a.change - b.change).slice(0, 8);
  const sig = win.map(x => x.id).join(',') + '|' + los.map(x => x.id).join(',');

  const fill = (sel, arr, msg) => {
    const el = $(sel);
    if (!el) return;
    if (sig !== lastMoversSig || !el.children.length) {
      el.innerHTML = arr.length ? arr.map((a, i) => ticker(a, { loading: i < 4 ? 'eager' : 'lazy' })).join('') : `<div class="empty" style="flex:1">${escapeHtml(msg)}</div>`;
    } else {
      arr.forEach(a => {
        const card = el.querySelector(`[data-detail="${CSS.escape(String(a.id))}"]`);
        if (card) {
          const pr = card.querySelector('.ticker-price');
          if (pr) pr.innerHTML = quote(a);
          const ch = card.querySelector('.change');
          if (ch) {
            ch.textContent = fmtPctSignText(a.change);
            ch.className = `change ${a.change >= 0 ? 'up' : 'down'}`;
          }
        }
      });
    }
  };
  fill('#winners', win, 'دارایی صعودی وجود ندارد.');
  fill('#losers', los, 'دارایی نزولی وجود ندارد.');
  lastMoversSig = sig;
  setupDragToScroll();
}

function renderAlertsPreview(){
  const el = $('#alertPreview');
  if (!el) return;
  if (!state.alerts.length) {
    el.innerHTML = '<div class="muted" style="font-size:11.5px;padding:12px;text-align:center">هنوز هشداری تنظیم نشده؛ برای باخبر شدن از قیمت هدف، روی «＋ هشدار» بزن.</div>';
    return;
  }
  let autoTriggered = false;
  el.innerHTML = state.alerts.map((al, i) => {
    const a = asset(al.assetId);
    const curPrice = alertCurrent(al);
    const isAbove = al.direction === 'above';
    const hitNow = !al.triggeredAt && curPrice > 0 && !isStale(a) && (isAbove ? curPrice >= al.price : curPrice <= al.price);
    if (hitNow) {
      al.triggeredAt = Date.now();
      autoTriggered = true;
    }
    const isTriggered = Boolean(al.triggeredAt);
    const diff = curPrice > 0 ? (al.price - curPrice) : 0;
    const diffPct = curPrice > 0 ? (diff / curPrice) * 100 : 0;

    const t = assetTitles(a);
    return `<article class="holding holding-card-responsive clickable" data-edit-alert="${i}" style="cursor:pointer;margin-bottom:8px;${isTriggered ? 'border-color:var(--green);background:rgba(22,134,91,0.06)' : ''}">
      <div class="holding-info-col">
        ${assetIcon(a)}
        <div class="holding-meta" style="text-align:right;${t.isCrypto ? 'direction:ltr' : 'direction:rtl'}">
          <div class="holding-title" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;text-align:right;${t.isCrypto ? 'direction:ltr;font-weight:900' : 'direction:rtl'}">
            <span>${escapeHtml(t.title)}</span>
            ${isTriggered ? `<span style="display:inline-flex;align-items:center;gap:3px;background:var(--greenbg);color:var(--green);font-size:10px;font-weight:900;padding:2px 7px;border-radius:99px;direction:rtl"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>به هدف رسید</span>` : ''}
          </div>
          <div class="holding-mobile-sub">
            <span class="holding-qty-text" style="text-align:right;${t.isCrypto ? 'direction:ltr' : 'direction:rtl'}">${escapeHtml(t.sub)} · رسیدن به قیمت هدف</span>
          </div>
          <div class="holding-desktop-sub">
            <span>شرط: رسیدن به قیمت هدف</span> · 
            <span>قیمت فعلی: ${quote(a)}</span>
          </div>
        </div>
      </div>

      <div class="holding-price-col" style="display:flex;align-items:center;gap:8px">
        <div style="text-align:left">
          <div class="holding-price-main">${alertQuote(al)}</div>
          <div class="holding-price-diff ${isTriggered ? 'change up' : 'table-note'}">
            ${isTriggered ? '✓ هدف زده شد' : (curPrice > 0 ? ('فاصله: ' + fmt.format(Math.abs(diffPct)) + '٪') : 'در انتظار')}
          </div>
        </div>
        <button type="button" class="btn btn-danger" data-del-alert="${i}" title="حذف هشدار" aria-label="حذف هشدار" style="height:30px;padding:0 10px;font-size:11px;font-weight:800;border-radius:9px;flex:none;display:inline-flex;align-items:center;gap:4px">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
          <span>حذف</span>
        </button>
      </div>
    </article>`;
  }).join('');
  if (autoTriggered) {
    queueMicrotask(() => persist());
  }
}

let portfolioRange = 'ALL';
function renderPortfolio(){
  renderPositions();
  updatePortfolioUnitUI();
  const pUnit = state.portfolioUnit || 'toman';
  const val = totalValue(), cost = totalCost(), p = val - cost, missing = hasMissingPrice();
  if ($('#portfolioValue')) $('#portfolioValue').innerHTML = missing ? 'ارزش در دسترس نیست' : formatPortfolioMoney(val, pUnit);
  const plEl = $('#portfolioPL');
  if (plEl) {
    plEl.classList.remove('is-profit', 'is-loss', 'is-neutral');
    if (missing) {
      plEl.textContent = 'نامشخص';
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
  if ($('#holdingCount')) $('#holdingCount').textContent = fmt.format(state.holdings.length) + ' معامله ثبت‌شده';
  if (!state.holdings.length) {
    if ($('#portfolioChartChange')) { $('#portfolioChartChange').textContent = '—'; $('#portfolioChartChange').style.color = 'var(--muted)'; }
    if ($('#portfolioRangeStart')) $('#portfolioRangeStart').textContent = '—';
    if ($('#portfolioRangeEnd')) $('#portfolioRangeEnd').textContent = '—';
  }
  renderSnapshots($('#portfolioHistoryChart'), portfolioRange);
  prefetchPortfolioRanges(pUnit, portfolioRange);
  $$('#portfolioRanges button').forEach(b => b.classList.toggle('active', b.dataset.range === portfolioRange));
  if ($('#portfolioAllocation')) renderAllocation($('#portfolioAllocation'));
  const el = $('#holdings');
  if (!el) return;
  if (!state.holdings.length) {
    el.innerHTML = '<div class="empty" style="grid-column:1/-1"><b>هنوز خریدی ثبت نکردی</b><p style="margin:6px 0 0;line-height:1.7">خریدهای طلا، ارز یا رمزارزت رو ثبت کن تا ارزش فعلی و سود و زیان محاسبه بشه.</p><div style="margin-top:12px"><button class="btn btn-lime" data-open-buy="1">＋ ثبت خرید اول</button></div></div>';
    return;
  }
  el.innerHTML = state.holdings.map((h, i) => {
    const a = asset(h.assetId);
    const curUnit = a.currency === 'USDT' ? quoteToman(a) : a.price;
    const hCost = (h.qty * h.buyPrice) + (h.fee || 0);
    const curVal = curUnit > 0 ? (h.qty * curUnit) : 0;
    const diff = curUnit > 0 ? (curVal - hCost) : 0;
    const diffPct = (hCost > 0) ? (diff / hCost) * 100 : 0;
    const isUp = diff >= 0;

    return `<article class="holding holding-card-responsive clickable" data-edit-holding="${escapeHtml(h.id)}" style="cursor:pointer">
      <div class="holding-info-col">
        ${assetIcon(a)}
        <div class="holding-meta">
          <div class="holding-title" dir="rtl">${escapeHtml(a.name)}</div>
          <div class="holding-sub-row">
            <span class="holding-qty-badge" dir="auto"><b>${qtyFmt.format(h.qty)}</b> <span class="holding-qty-sym">${escapeHtml(assetQtyUnit(a))}</span></span>
          </div>
        </div>
      </div>

      <div class="holding-price-col">
        <div class="holding-price-main">${curVal > 0 ? formatPortfolioMoney(curVal, pUnit) : '—'}</div>
        <div class="holding-price-diff change ${isUp ? 'up' : 'down'}">
          ${curVal > 0 ? (`<span class="holding-diff-val">${formatPortfolioMoney(Math.abs(diff), pUnit)}</span><span class="holding-diff-pct">(${pct.format(Math.abs(diffPct))}%)</span>`) : '—'}
        </div>
      </div>
    </article>`;
  }).join('');
  const shareBtn = $('#portfolioShareBtn');
  if (shareBtn && !shareBtn.dataset.shareBound) {
    shareBtn.dataset.shareBound = '1';
    shareBtn.onclick = () => openPortfolioShareCard();
  }
}

/* ==================== STORY SHARE CARD GENERATOR (9:16 PNG) ==================== */
const SHARE_RANGE_LABELS = {
  '1H': '۱ ساعته',
  '1D': '۱ روزه',
  '3D': '۳ روزه',
  '1W': '۱ هفته',
  '1M': '۱ ماه',
  '1Y': '۱ سال',
  '3Y': '۳ سال',
  'ALL': 'همه'
};

function shareRoundRect(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function loadShareAssetImage(a) {
  return new Promise(resolve => {
    if (!a) { resolve(null); return; }
    let src = '';
    const isFiatLike = a.category === 'fiat' || a.category === 'fx' || a.category === 'currency' || !a.category;
    const flagCode = (typeof getFlagCountryCode === 'function')
      ? (getFlagCountryCode(a.id) || getFlagCountryCode(a.symbol) || (isFiatLike ? getFlagCountryCode(a.name) : null))
      : null;

    if (flagCode && typeof LOCAL_FLAG_SVGS === 'object' && LOCAL_FLAG_SVGS && LOCAL_FLAG_SVGS[flagCode]) {
      src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(LOCAL_FLAG_SVGS[flagCode]);
    } else if (typeof getCryptoIcon === 'function') {
      const ci = getCryptoIcon(a);
      if (ci && ci.startsWith('/')) src = ci;
    }

    if (!src) { resolve(null); return; }
    let settled = false;
    const done = img => { if (!settled) { settled = true; resolve(img); } };
    const timer = setTimeout(() => done(null), 1200);
    const img = new Image();
    img.onload = () => { clearTimeout(timer); done(img); };
    img.onerror = () => { clearTimeout(timer); done(null); };
    img.src = src;
  });
}

function drawShareCircularBadge(ctx, cx, cy, radius, img, a) {
  ctx.save();
  if (img && img.naturalWidth > 0) {
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.clip();
    const aspect = img.naturalWidth / Math.max(1, img.naturalHeight);
    let dw = radius * 2, dh = radius * 2;
    if (aspect > 1) dw = dh * aspect; else dh = dw / aspect;
    ctx.drawImage(img, cx - dw / 2, cy - dh / 2, dw, dh);
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.lineWidth = Math.max(2, radius * 0.06);
    ctx.stroke();
    ctx.restore();
    return;
  }

  // Crisp fallback vector badge (gold / silver / coin / crypto / commodity)
  const cat = String(a?.category || '').toLowerCase();
  const idLow = String(a?.id || '').toLowerCase();
  const nameStr = String(a?.name || '');
  const isSilver = idLow.includes('silver') || idLow.includes('xag') || nameStr.includes('نقره');
  const isGold = !isSilver && (cat === 'gold' || cat === 'coin' || idLow.includes('gold') || idLow.includes('xau') || idLow.includes('seke') || idLow.includes('emami') || idLow.includes('bahar') || idLow.includes('abshode') || nameStr.includes('طلا') || nameStr.includes('سکه'));
  let badgeTxt = String(a?.symbol || a?.id || 'M').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3);
  if (isSilver) {
    badgeTxt = 'Ag';
  } else if (idLow.includes('gold18') || nameStr.includes('۱۸ عیار') || nameStr.includes('18 عیار')) {
    badgeTxt = '18K';
  } else if (idLow.includes('gold24') || nameStr.includes('۲۴ عیار') || nameStr.includes('24 عیار')) {
    badgeTxt = '24K';
  } else if (idLow.includes('gramcoin') || nameStr.includes('گرمی')) {
    badgeTxt = '1g';
  } else if (idLow.includes('quarter') || nameStr.includes('ربع')) {
    badgeTxt = '¼';
  } else if (idLow.includes('half') || nameStr.includes('نیم')) {
    badgeTxt = '½';
  } else if (isGold && (!badgeTxt || badgeTxt === 'M' || badgeTxt.length > 3)) {
    badgeTxt = 'AU';
  } else if (!badgeTxt) {
    badgeTxt = 'M';
  }

  const grad = ctx.createLinearGradient(cx - radius, cy - radius, cx + radius, cy + radius);
  if (isGold) {
    grad.addColorStop(0, '#FFF1A8');
    grad.addColorStop(0.45, '#FCD535');
    grad.addColorStop(1, '#B8860B');
  } else if (isSilver) {
    grad.addColorStop(0, '#F8FAFC');
    grad.addColorStop(0.5, '#CBD5E1');
    grad.addColorStop(1, '#64748B');
  } else {
    grad.addColorStop(0, '#2B3139');
    grad.addColorStop(1, '#181A20');
  }
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fillStyle = grad;
  ctx.fill();
  ctx.strokeStyle = isGold ? 'rgba(255, 238, 150, 0.65)' : (isSilver ? 'rgba(255,255,255,0.55)' : 'rgba(252, 213, 53, 0.5)');
  ctx.lineWidth = Math.max(2, radius * 0.065);
  ctx.stroke();

  ctx.direction = 'ltr';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = (isGold || isSilver) ? '#0B0E11' : '#FCD535';
  const fontScale = badgeTxt.length >= 3 ? 0.52 : (badgeTxt.length === 2 ? 0.62 : 0.72);
  ctx.font = `900 ${Math.round(radius * fontScale)}px Inter, Vazirmatn, sans-serif`;
  ctx.fillText(badgeTxt, cx, cy + radius * 0.03);
  ctx.restore();
}

function drawMaletBarsLogo(ctx, x, y, h) {
  ctx.save();
  const barW = Math.round(h * 0.25);
  const gap = Math.round(h * 0.14);
  const heights = [h * 0.44, h * 0.72, h];
  const grad = ctx.createLinearGradient(x, y + h, x + barW * 3 + gap * 2, y);
  grad.addColorStop(0, '#E8A800');
  grad.addColorStop(0.55, '#FCD535');
  grad.addColorStop(1, '#FFE680');
  ctx.fillStyle = grad;
  ctx.shadowColor = 'rgba(252, 213, 53, 0.35)';
  ctx.shadowBlur = 14;
  heights.forEach((bh, idx) => {
    const bx = x + idx * (barW + gap);
    const by = y + (h - bh);
    shareRoundRect(ctx, bx, by, barW, bh, barW * 0.42);
    ctx.fill();
  });
  ctx.restore();
  return barW * 3 + gap * 2;
}

function drawGoldFadeRule(ctx, x1, x2, y, alphaPeak = 0.72) {
  ctx.save();
  const g = ctx.createLinearGradient(x1, y, x2, y);
  g.addColorStop(0, `rgba(252, 213, 53, ${alphaPeak})`);
  g.addColorStop(1, 'rgba(252, 213, 53, 0)');
  ctx.strokeStyle = g;
  ctx.lineWidth = 2.6;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(x1, y);
  ctx.lineTo(x2, y);
  ctx.stroke();
  ctx.restore();
}

function drawShareHalftoneCluster(ctx, originX, originY, dirX, dirY, cols, rows, step) {
  ctx.save();
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const dist = Math.hypot(c / cols, r / rows);
      if (dist > 1.02) continue;
      const falloff = Math.max(0, 1 - dist);
      const rad = 1.4 + falloff * 4.8;
      const alpha = 0.035 + falloff * falloff * 0.34;
      ctx.fillStyle = `rgba(252, 213, 53, ${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(originX + c * step * dirX, originY + r * step * dirY, rad, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

function drawReferenceBackdrop(ctx, W, H, accentColor) {
  // Deep cinematic obsidian base
  const bg = ctx.createLinearGradient(0, 0, W * 0.32, H);
  bg.addColorStop(0, '#040507');
  bg.addColorStop(0.36, '#0A0D12');
  bg.addColorStop(0.72, '#06080B');
  bg.addColorStop(1, '#020305');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Layered silky curved dark satin waves matching studio reference texture
  ctx.save();
  const w1 = ctx.createLinearGradient(0, H * 0.14, W, H * 0.42);
  w1.addColorStop(0, 'rgba(255, 255, 255, 0.032)');
  w1.addColorStop(0.5, 'rgba(255, 255, 255, 0.012)');
  w1.addColorStop(1, 'rgba(255, 255, 255, 0.0)');
  ctx.fillStyle = w1;
  ctx.beginPath();
  ctx.moveTo(-100, H * 0.23);
  ctx.bezierCurveTo(W * 0.28, H * 0.08, W * 0.66, H * 0.36, W + 100, H * 0.18);
  ctx.lineTo(W + 100, H * 0.36);
  ctx.bezierCurveTo(W * 0.62, H * 0.52, W * 0.24, H * 0.24, -100, H * 0.39);
  ctx.closePath();
  ctx.fill();

  const w2 = ctx.createLinearGradient(0, H * 0.60, W * 0.9, H * 0.96);
  w2.addColorStop(0, 'rgba(255, 255, 255, 0.024)');
  w2.addColorStop(0.55, 'rgba(255, 255, 255, 0.008)');
  w2.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = w2;
  ctx.beginPath();
  ctx.moveTo(-120, H * 0.66);
  ctx.bezierCurveTo(W * 0.34, H * 0.78, W * 0.68, H * 0.56, W + 120, H * 0.80);
  ctx.lineTo(W + 120, H * 0.95);
  ctx.bezierCurveTo(W * 0.62, H * 0.72, W * 0.30, H * 0.94, -120, H * 0.82);
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  // Warm ambient gold halo behind the tilted card & top-left corner flare
  const cardGlow = ctx.createRadialGradient(W * 0.48, H * 0.59, 40, W * 0.48, H * 0.59, 680);
  cardGlow.addColorStop(0, 'rgba(252, 213, 53, 0.19)');
  cardGlow.addColorStop(0.45, 'rgba(217, 158, 6, 0.08)');
  cardGlow.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = cardGlow;
  ctx.fillRect(0, 0, W, H);

  const cornerFlare = ctx.createRadialGradient(W * 0.14, H * 0.48, 8, W * 0.14, H * 0.48, 300);
  cornerFlare.addColorStop(0, 'rgba(255, 232, 128, 0.24)');
  cornerFlare.addColorStop(0.45, 'rgba(252, 213, 53, 0.07)');
  cornerFlare.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = cornerFlare;
  ctx.fillRect(0, 0, W, H);

  // Subtle bottom-left golden glow under yellow anchor pill
  const botGlow = ctx.createRadialGradient(W * 0.28, H * 0.80, 20, W * 0.28, H * 0.80, 440);
  botGlow.addColorStop(0, 'rgba(252, 213, 53, 0.15)');
  botGlow.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = botGlow;
  ctx.fillRect(0, 0, W, H);

  // Subtle performance tint behind upper-right chart zone
  const perfGlow = ctx.createRadialGradient(W * 0.74, H * 0.55, 20, W * 0.74, H * 0.55, 440);
  perfGlow.addColorStop(0, accentColor === '#0ECB81' ? 'rgba(14, 203, 129, 0.11)' : 'rgba(246, 70, 93, 0.11)');
  perfGlow.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = perfGlow;
  ctx.fillRect(0, 0, W, H);

  // Crisp gold halftone dot clusters (top-left & bottom-right)
  drawShareHalftoneCluster(ctx, 22, 22, 1, 1, 12, 10, 28);
  drawShareHalftoneCluster(ctx, W - 22, H - 22, -1, -1, 12, 10, 28);

  // Sweeping golden arcs framing top-right and left rim of tilted card
  ctx.save();
  const arcGrad1 = ctx.createLinearGradient(W * 0.52, 0, W, H * 0.24);
  arcGrad1.addColorStop(0, 'rgba(252, 213, 53, 0.04)');
  arcGrad1.addColorStop(0.5, 'rgba(252, 213, 53, 0.42)');
  arcGrad1.addColorStop(1, 'rgba(252, 213, 53, 0.06)');
  ctx.strokeStyle = arcGrad1;
  ctx.lineWidth = 2.8;
  ctx.beginPath();
  ctx.arc(W * 0.72, -H * 0.03, 372, 0.14 * Math.PI, 0.94 * Math.PI);
  ctx.stroke();

  const arcGrad2 = ctx.createLinearGradient(0, H * 0.46, W * 0.28, H * 0.74);
  arcGrad2.addColorStop(0, 'rgba(255, 226, 106, 0.62)');
  arcGrad2.addColorStop(0.55, 'rgba(252, 213, 53, 0.20)');
  arcGrad2.addColorStop(1, 'rgba(252, 213, 53, 0)');
  ctx.strokeStyle = arcGrad2;
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.arc(W * 0.26, H * 0.65, 344, 0.88 * Math.PI, 1.46 * Math.PI);
  ctx.stroke();

  // Secondary delicate inner hairline arc on left
  ctx.strokeStyle = 'rgba(252, 213, 53, 0.18)';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.arc(W * 0.24, H * 0.65, 316, 0.95 * Math.PI, 1.42 * Math.PI);
  ctx.stroke();
  ctx.restore();
}

function drawCardBackdropProp(ctx, W, H, a, isPortfolio = false) {
  ctx.save();
  if (isPortfolio) {
    // Sleek stacked secondary dark glass card peeking behind main portfolio card
    ctx.translate(W / 2 + 64, 1030);
    ctx.rotate(0.18);
    const pw = 660, ph = 380;
    ctx.shadowColor = 'rgba(0, 0, 0, 0.65)';
    ctx.shadowBlur = 42;
    const pg = ctx.createLinearGradient(-pw / 2, -ph / 2, pw / 2, ph / 2);
    pg.addColorStop(0, '#1D222B');
    pg.addColorStop(1, '#0C0F14');
    ctx.fillStyle = pg;
    shareRoundRect(ctx, -pw / 2, -ph / 2, pw, ph, 36);
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.strokeStyle = 'rgba(252, 213, 53, 0.34)';
    ctx.lineWidth = 2.5;
    ctx.stroke();
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.lineWidth = 1.5;
    shareRoundRect(ctx, -pw / 2 + 22, -ph / 2 + 22, pw - 44, ph - 44, 24);
    ctx.stroke();
    // Subtle decorative mini bars on top-right edge
    ctx.fillStyle = 'rgba(252, 213, 53, 0.18)';
    for (let i = 0; i < 5; i++) {
      const bh = 28 + i * 18;
      shareRoundRect(ctx, pw / 2 - 190 + i * 28, -ph / 2 + 128 - bh, 18, bh, 5);
      ctx.fill();
    }
    ctx.restore();
    return;
  }

  const cat = String(a?.category || '').toLowerCase();
  const idLow = String(a?.id || '').toLowerCase();
  const sym = String(a?.symbol || a?.id || '').toUpperCase();
  const nameStr = String(a?.name || '');
  const isSilver = idLow.includes('silver') || idLow.includes('xag') || nameStr.includes('نقره');
  const isGold = !isSilver && (cat === 'gold' || cat === 'gold_coin' || cat === 'coin' || idLow.includes('gold') || idLow.includes('xau') || idLow.includes('coin') || idLow.includes('bahar') || idLow.includes('seke') || nameStr.includes('طلا') || nameStr.includes('سکه'));
  const isCrypto = cat === 'crypto' || ['BTC', 'ETH', 'SOL', 'USDT', 'BNB', 'XRP', 'TRX', 'TON', 'DOGE'].includes(sym);

  if (isGold || isSilver) {
    // Moody 3D metallic bullion/coin silhouette peeking behind upper-right edge of card
    ctx.translate(W * 0.78, 868);
    ctx.rotate(-0.36);
    const bw = 420, bh = 210;
    ctx.shadowColor = 'rgba(0, 0, 0, 0.72)';
    ctx.shadowBlur = 40;
    const bg = ctx.createLinearGradient(-bw / 2, -bh / 2, bw / 2, bh / 2);
    if (isSilver) {
      bg.addColorStop(0, '#94A3B8');
      bg.addColorStop(0.35, '#475569');
      bg.addColorStop(0.7, '#CBD5E1');
      bg.addColorStop(1, '#334155');
    } else {
      bg.addColorStop(0, '#D4A024');
      bg.addColorStop(0.32, '#6E4E09');
      bg.addColorStop(0.68, '#F5C83B');
      bg.addColorStop(1, '#4C3504');
    }
    ctx.fillStyle = bg;
    shareRoundRect(ctx, -bw / 2, -bh / 2, bw, bh, 26);
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.strokeStyle = isSilver ? 'rgba(241, 245, 249, 0.35)' : 'rgba(255, 232, 130, 0.45)';
    ctx.lineWidth = 3;
    shareRoundRect(ctx, -bw / 2 + 16, -bh / 2 + 16, bw - 32, bh - 32, 16);
    ctx.stroke();
    ctx.direction = 'ltr';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = isSilver ? 'rgba(255,255,255,0.42)' : 'rgba(255, 243, 180, 0.5)';
    ctx.font = '900 48px Inter, Vazirmatn, sans-serif';
    ctx.fillText(isSilver ? '999 FINE' : '999.9 FINE', 0, 2);
    ctx.restore();
    return;
  }

  if (isCrypto) {
    // Brushed metallic hexagonal token disc peeking behind upper-right corner
    ctx.translate(W * 0.78, 868);
    ctx.rotate(0.26);
    const r = 186;
    ctx.shadowColor = 'rgba(0, 0, 0, 0.7)';
    ctx.shadowBlur = 44;
    const cg = ctx.createRadialGradient(-40, -40, 12, 0, 0, r);
    cg.addColorStop(0, '#363C47');
    cg.addColorStop(0.55, '#1D2129');
    cg.addColorStop(1, '#0D1014');
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.fillStyle = cg;
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.strokeStyle = 'rgba(252, 213, 53, 0.42)';
    ctx.lineWidth = 4;
    ctx.stroke();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.lineWidth = 2;
    ctx.setLineDash([12, 10]);
    ctx.beginPath();
    ctx.arc(0, 0, r - 22, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.direction = 'ltr';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(252, 213, 53, 0.28)';
    ctx.font = '900 66px Inter, Vazirmatn, sans-serif';
    ctx.fillText(sym.slice(0, 4), 0, 4);
    ctx.restore();
    return;
  }

  // Engraved moody banknote peeking behind upper-right corner of the card (exact reference silhouette!)
  const markMap = {
    USD: '$', EUR: '€', GBP: '£', TRY: '₺', CNY: '¥', JPY: '¥',
    AED: 'DH', CHF: 'Fr', CAD: 'C$', AUD: 'A$', SAR: '﷼', INR: '₹', RUB: '₽', PKR: '₨'
  };
  const tintMap = {
    USD: ['#4E5A50', '#232B25', '#151916'],
    EUR: ['#3D4B63', '#1D2433', '#12161F'],
    GBP: ['#5A414A', '#291E23', '#171114'],
    TRY: ['#5D4242', '#2B1F1F', '#181111'],
    AED: ['#385249', '#192622', '#0F1714'],
    CHF: ['#5C3C42', '#2A1B1F', '#180F12'],
    CNY: ['#5E443B', '#2C1F1B', '#18110F'],
    SAR: ['#375443', '#18271F', '#0F1813']
  };
  const [c1, c2, c3] = tintMap[sym] || ['#4A525C', '#22272E', '#13161B'];
  const billW = 540, billH = 266;
  ctx.translate(W * 0.77, 864);
  ctx.rotate(-0.36);

  ctx.shadowColor = 'rgba(0, 0, 0, 0.78)';
  ctx.shadowBlur = 46;
  const noteGrad = ctx.createLinearGradient(-billW / 2, -billH / 2, billW / 2, billH / 2);
  noteGrad.addColorStop(0, c1);
  noteGrad.addColorStop(0.52, c2);
  noteGrad.addColorStop(1, c3);
  ctx.fillStyle = noteGrad;
  shareRoundRect(ctx, -billW / 2, -billH / 2, billW, billH, 16);
  ctx.fill();
  ctx.shadowColor = 'transparent';

  // Fine engraved banknote border & guilloche lines
  ctx.save();
  shareRoundRect(ctx, -billW / 2, -billH / 2, billW, billH, 16);
  ctx.clip();
  ctx.strokeStyle = 'rgba(235, 240, 235, 0.22)';
  ctx.lineWidth = 3;
  shareRoundRect(ctx, -billW / 2 + 14, -billH / 2 + 14, billW - 28, billH - 28, 10);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(235, 240, 235, 0.12)';
  ctx.lineWidth = 1.4;
  shareRoundRect(ctx, -billW / 2 + 24, -billH / 2 + 24, billW - 48, billH - 48, 6);
  ctx.stroke();

  // Micro crosshatch engraved pattern
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.045)';
  ctx.lineWidth = 1;
  for (let gx = -billW / 2; gx < billW / 2 + billH; gx += 18) {
    ctx.beginPath();
    ctx.moveTo(gx, -billH / 2);
    ctx.lineTo(gx - billH * 0.6, billH / 2);
    ctx.stroke();
  }

  // Right security strip & subtle oval guilloche medallion
  ctx.fillStyle = 'rgba(252, 213, 53, 0.08)';
  ctx.fillRect(billW / 2 - 122, -billH / 2, 16, billH);
  ctx.strokeStyle = 'rgba(235, 240, 235, 0.22)';
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.ellipse(-28, 0, 74, 96, 0, 0, Math.PI * 2);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(235, 240, 235, 0.12)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.ellipse(-28, 0, 62, 82, 0, 0, Math.PI * 2);
  ctx.stroke();

  // Engraved watermark currency symbol & corner stamp
  ctx.direction = 'ltr';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = 'rgba(240, 245, 240, 0.28)';
  ctx.font = '900 84px Georgia, serif';
  ctx.fillText(markMap[sym] || sym.slice(0, 2), -28, 4);

  ctx.textAlign = 'right';
  ctx.font = '900 30px Inter, Vazirmatn, sans-serif';
  ctx.fillStyle = 'rgba(240, 245, 240, 0.34)';
  ctx.fillText(sym.slice(0, 3), billW / 2 - 36, -billH / 2 + 52);
  ctx.fillText('100', billW / 2 - 36, billH / 2 - 50);

  // Dark fade vignette over bottom-left so note tucks organically behind card
  const fade = ctx.createLinearGradient(-billW / 2, billH / 2, billW * 0.25, -billH * 0.2);
  fade.addColorStop(0, 'rgba(5, 7, 9, 0.85)');
  fade.addColorStop(0.55, 'rgba(5, 7, 9, 0.22)');
  fade.addColorStop(1, 'rgba(5, 7, 9, 0)');
  ctx.fillStyle = fade;
  ctx.fillRect(-billW / 2, -billH / 2, billW, billH);
  ctx.restore();

  // Crisp subtle rim highlight
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
  ctx.lineWidth = 1.6;
  shareRoundRect(ctx, -billW / 2, -billH / 2, billW, billH, 16);
  ctx.stroke();
  ctx.restore();
}

function drawShareRefHeader(ctx, W, subtitle) {
  const cy = 122;
  ctx.save();
  ctx.direction = 'rtl';
  ctx.font = '900 76px Vazirmatn, Tahoma, sans-serif';
  const word = 'مالِت';
  const wordW = ctx.measureText(word).width;
  const logoH = 58;
  const logoW = Math.round(logoH * 0.25) * 3 + Math.round(logoH * 0.14) * 2;
  const gap = 24;
  const totalW = logoW + gap + wordW;
  const leftEdge = (W - totalW) / 2;

  // Flanking luminous gold fade rules
  drawGoldFadeRule(ctx, leftEdge - 38, Math.max(66, leftEdge - 224), cy - 4, 0.88);
  drawGoldFadeRule(ctx, leftEdge + totalW + 38, Math.min(W - 66, leftEdge + totalW + 224), cy - 4, 0.88);

  // Soft glow halo behind brand lockup
  const hGlow = ctx.createRadialGradient(W / 2, cy, 20, W / 2, cy, 240);
  hGlow.addColorStop(0, 'rgba(252, 213, 53, 0.12)');
  hGlow.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = hGlow;
  ctx.fillRect(W / 2 - 260, cy - 90, 520, 180);

  // 3 rising golden bars logo on the left of مالِت
  drawMaletBarsLogo(ctx, leftEdge, cy - logoH / 2 - 4, logoH);

  // Crisp white مالِت wordmark
  ctx.fillStyle = '#FFFFFF';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(word, leftEdge + logoW + gap, cy);

  // Subtitle
  ctx.direction = 'rtl';
  ctx.textAlign = 'center';
  ctx.fillStyle = '#C0C6CE';
  ctx.font = '700 33px Vazirmatn, Tahoma, sans-serif';
  ctx.fillText(subtitle || 'قیمت لحظه‌ای بازارهای مالی', W / 2, cy + 76);
  ctx.restore();
}

function drawShareRefFooter(ctx, W, H, pillText) {
  // Prominent golden callout pill matching reference silhouette & glow
  const pillW = 768, pillH = 132;
  const pillX = (W - pillW) / 2, pillY = H - 352;

  // Bold golden sparkle dashes on upper-left of pill
  ctx.save();
  ctx.strokeStyle = '#FCD535';
  ctx.lineWidth = 12;
  ctx.lineCap = 'round';
  ctx.shadowColor = 'rgba(252, 213, 53, 0.45)';
  ctx.shadowBlur = 14;
  ctx.beginPath();
  ctx.moveTo(pillX - 64, pillY + 6);
  ctx.lineTo(pillX - 24, pillY + 34);
  ctx.moveTo(pillX - 88, pillY + 62);
  ctx.lineTo(pillX - 40, pillY + 72);
  ctx.stroke();

  // Warm ambient glow behind pill
  ctx.shadowColor = 'rgba(252, 213, 53, 0.44)';
  ctx.shadowBlur = 46;
  ctx.shadowOffsetY = 8;
  const pillGrad = ctx.createLinearGradient(pillX, pillY, pillX, pillY + pillH);
  pillGrad.addColorStop(0, '#FFE45E');
  pillGrad.addColorStop(0.5, '#FCD535');
  pillGrad.addColorStop(1, '#EBB000');
  ctx.fillStyle = pillGrad;
  shareRoundRect(ctx, pillX, pillY, pillW, pillH, pillH / 2);
  ctx.fill();
  ctx.restore();

  // Subtle top glossy highlight inside yellow pill
  ctx.save();
  shareRoundRect(ctx, pillX + 10, pillY + 6, pillW - 20, pillH / 2, pillH / 2);
  const gloss = ctx.createLinearGradient(0, pillY, 0, pillY + pillH / 2);
  gloss.addColorStop(0, 'rgba(255, 255, 255, 0.32)');
  gloss.addColorStop(1, 'rgba(255, 255, 255, 0)');
  ctx.fillStyle = gloss;
  ctx.fill();
  ctx.restore();

  // Inner dark icon badge + text inside pill
  ctx.save();
  const iconCx = pillX + 98, iconCy = pillY + pillH / 2;
  ctx.strokeStyle = '#0B0E11';
  ctx.lineWidth = 5.5;
  ctx.beginPath();
  ctx.arc(iconCx, iconCy, 34, 0, Math.PI * 2);
  ctx.stroke();
  drawMaletBarsLogoDark(ctx, iconCx - 16, iconCy - 14, 28);

  ctx.direction = 'rtl';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#0B0E11';
  ctx.font = '900 44px Vazirmatn, Tahoma, sans-serif';
  ctx.fillText(pillText || 'رصد لحظه‌ای در مالِت', pillX + pillW / 2 + 34, pillY + pillH / 2 + 2);
  ctx.restore();

  // Crisp malet.ir watermark flanked by golden hairline rules
  const fy = H - 118;
  ctx.save();
  ctx.direction = 'ltr';
  ctx.font = '800 40px Inter, Vazirmatn, sans-serif';
  const url = 'malet.ir';
  const uw = ctx.measureText(url).width;
  drawGoldFadeRule(ctx, W / 2 - uw / 2 - 38, 134, fy, 0.8);
  drawGoldFadeRule(ctx, W / 2 + uw / 2 + 38, W - 134, fy, 0.8);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#D1D7DE';
  ctx.fillText(url, W / 2, fy + 2);
  ctx.restore();
}

function drawMaletBarsLogoDark(ctx, x, y, h) {
  const barW = Math.max(4, Math.round(h * 0.24));
  const gap = Math.max(3, Math.round(h * 0.14));
  const heights = [h * 0.45, h * 0.74, h];
  ctx.fillStyle = '#0B0E11';
  heights.forEach((bh, idx) => {
    const bx = x + idx * (barW + gap);
    const by = y + (h - bh);
    shareRoundRect(ctx, bx, by, barW, bh, barW * 0.42);
    ctx.fill();
  });
}

function drawRisingGoldArrow(ctx, x, y, scale = 1) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);

  // Soft warm ambient glow cast behind the 3D arrow
  ctx.shadowColor = 'rgba(252, 213, 53, 0.52)';
  ctx.shadowBlur = 30;
  ctx.shadowOffsetY = 10;

  // Solid 3D extruded metallic zigzag underside bevel (depth shadow face)
  const depthGrad = ctx.createLinearGradient(-220, 140, 80, -140);
  depthGrad.addColorStop(0, 'rgba(120, 74, 0, 0)');
  depthGrad.addColorStop(0.32, '#8F5B00');
  depthGrad.addColorStop(0.75, '#B87900');
  depthGrad.addColorStop(1, '#9E6500');
  ctx.fillStyle = depthGrad;
  ctx.beginPath();
  ctx.moveTo(-226, 162);
  ctx.lineTo(-142, 82);
  ctx.lineTo(-82, 124);
  ctx.lineTo(36, -68);
  ctx.lineTo(76, -34);
  ctx.lineTo(84, -144);
  ctx.lineTo(68, -158);
  ctx.lineTo(-42, -110);
  ctx.lineTo(-22, -96);
  ctx.lineTo(-82, 74);
  ctx.lineTo(-142, 34);
  ctx.lineTo(-244, 134);
  ctx.closePath();
  ctx.fill();

  // Primary bright golden upper face polygon (sharp mitered corners matching reference!)
  ctx.shadowColor = 'transparent';
  const faceGrad = ctx.createLinearGradient(-220, 135, 86, -158);
  faceGrad.addColorStop(0, 'rgba(252, 213, 53, 0)');
  faceGrad.addColorStop(0.24, '#D99B00');
  faceGrad.addColorStop(0.58, '#FCD535');
  faceGrad.addColorStop(0.86, '#FFE875');
  faceGrad.addColorStop(1, '#FFF4B8');
  ctx.fillStyle = faceGrad;
  ctx.beginPath();
  ctx.moveTo(-244, 132);
  ctx.lineTo(-144, 34);
  ctx.lineTo(-82, 74);
  ctx.lineTo(4, -84);
  ctx.lineTo(-42, -112);
  ctx.lineTo(82, -162);
  ctx.lineTo(74, -40);
  ctx.lineTo(32, -68);
  ctx.lineTo(-78, 114);
  ctx.lineTo(-142, 72);
  ctx.lineTo(-222, 152);
  ctx.closePath();
  ctx.fill();

  // Crisp top specular edge sheen along the arrow crest
  ctx.strokeStyle = 'rgba(255, 250, 214, 0.72)';
  ctx.lineWidth = 2.6;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(-144, 36);
  ctx.lineTo(-82, 76);
  ctx.lineTo(4, -84);
  ctx.lineTo(-40, -112);
  ctx.lineTo(81, -160);
  ctx.stroke();

  ctx.restore();
}

function drawMonotoneCanvasChart(ctx, points, rect, color, showMinMaxLabels = false, labelFmt = null, minimal = false, themeOpts = {}) {
  const { x, y, w, h } = rect;
  const dotBg = themeOpts.dotBg || '#0E1217';
  const dotEndBg = themeOpts.dotEndBg || themeOpts.dotBg || '#0D1216';
  const gridColor = themeOpts.gridColor || 'rgba(255, 255, 255, 0.06)';
  const emptyBg = themeOpts.emptyBg || 'rgba(255,255,255,0.03)';
  const emptyTextColor = themeOpts.emptyTextColor || '#848E9C';
  const minMaxColor = themeOpts.minMaxColor || 'rgba(255,255,255,0.72)';
  const endpointCenterColor = themeOpts.endpointCenterColor || '#FFFFFF';
  const glowBlur = themeOpts.glowBlur !== undefined ? themeOpts.glowBlur : 18;
  const isUpColor = color === '#0ECB81' || color === '#059669' || color === '#10B981';

  if (!Array.isArray(points) || points.length < 2) {
    if (!minimal) {
      ctx.fillStyle = emptyBg;
      shareRoundRect(ctx, x, y, w, h, 24);
      ctx.fill();
      ctx.save();
      ctx.direction = 'rtl';
      ctx.textAlign = 'center';
      ctx.fillStyle = emptyTextColor;
      ctx.font = '700 26px Vazirmatn, Tahoma, sans-serif';
      ctx.fillText('نمودار در حال تکمیل است', x + w / 2, y + h / 2);
      ctx.restore();
    }
    return;
  }

  if (!minimal) {
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1.5;
    for (let i = 0; i <= 3; i++) {
      const gy = y + 20 + ((h - 40) * i / 3);
      ctx.beginPath();
      ctx.moveTo(x, gy);
      ctx.lineTo(x + w, gy);
      ctx.stroke();
    }
  }

  const vals = points.map(p => Number(p[1])).filter(Number.isFinite);
  const minV = Math.min(...vals);
  const maxV = Math.max(...vals);
  const spanV = (maxV - minV) || (Math.abs(minV) * 0.01) || 1;
  const t0 = Number(points[0][0]);
  const t1 = Number(points[points.length - 1][0]);
  const spanT = (t1 - t0) || 1;

  const padX = 16, padTop = minimal ? 26 : 42, padBot = minimal ? 24 : 42;
  const coords = points.map(p => [
    x + padX + ((Number(p[0]) - t0) / spanT) * (w - padX * 2),
    y + padTop + (1 - ((Number(p[1]) - minV) / spanV)) * (h - padTop - padBot)
  ]);

  // Compute Fritsch-Carlson monotone cubic tangents
  const n = coords.length;
  const dx = [], dy = [], m = [];
  for (let i = 0; i < n - 1; i++) {
    const dxi = coords[i + 1][0] - coords[i][0];
    const dyi = coords[i + 1][1] - coords[i][1];
    dx.push(dxi);
    dy.push(dyi);
    m.push(Math.abs(dxi) > 1e-6 ? dyi / dxi : 0);
  }
  const tang = new Array(n).fill(0);
  tang[0] = m[0];
  tang[n - 1] = m[n - 2];
  for (let i = 1; i < n - 1; i++) {
    tang[i] = (m[i - 1] * m[i] <= 0) ? 0 : (m[i - 1] + m[i]) * 0.5;
  }
  for (let i = 0; i < n - 1; i++) {
    if (Math.abs(m[i]) < 1e-9) {
      tang[i] = 0; tang[i + 1] = 0;
    } else {
      const a = tang[i] / m[i], b = tang[i + 1] / m[i];
      const s = a * a + b * b;
      if (s > 9) {
        const k = 3 / Math.sqrt(s);
        tang[i] = k * a * m[i];
        tang[i + 1] = k * b * m[i];
      }
    }
  }

  const traceCurve = () => {
    ctx.beginPath();
    ctx.moveTo(coords[0][0], coords[0][1]);
    for (let i = 0; i < n - 1; i++) {
      const hh = dx[i];
      if (hh <= 1e-6) {
        ctx.lineTo(coords[i + 1][0], coords[i + 1][1]);
      } else {
        ctx.bezierCurveTo(
          coords[i][0] + hh / 3, coords[i][1] + tang[i] * hh / 3,
          coords[i + 1][0] - hh / 3, coords[i + 1][1] - tang[i + 1] * hh / 3,
          coords[i + 1][0], coords[i + 1][1]
        );
      }
    }
  };

  // Gradient area fill
  traceCurve();
  ctx.lineTo(coords[n - 1][0], y + h - 8);
  ctx.lineTo(coords[0][0], y + h - 8);
  ctx.closePath();
  const fillGrad = ctx.createLinearGradient(0, y + 10, 0, y + h);
  fillGrad.addColorStop(0, isUpColor ? 'rgba(14, 203, 129, 0.36)' : 'rgba(246, 70, 93, 0.34)');
  fillGrad.addColorStop(1, isUpColor ? 'rgba(14, 203, 129, 0.02)' : 'rgba(246, 70, 93, 0.02)');
  ctx.fillStyle = fillGrad;
  ctx.fill();

  // Baseline subtle track line extending left from start point
  const first = coords[0];
  ctx.save();
  ctx.strokeStyle = isUpColor ? 'rgba(14, 203, 129, 0.42)' : 'rgba(246, 70, 93, 0.42)';
  ctx.lineWidth = 4;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(x + 2, first[1]);
  ctx.lineTo(first[0], first[1]);
  ctx.stroke();
  ctx.restore();

  // Smooth curve stroke
  ctx.save();
  traceCurve();
  ctx.strokeStyle = color;
  ctx.lineWidth = 6.5;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (glowBlur > 0) {
    ctx.shadowColor = color;
    ctx.shadowBlur = glowBlur;
  }
  ctx.stroke();
  ctx.restore();

  // Start tiny ring dot
  ctx.beginPath();
  ctx.arc(first[0], first[1], 7.5, 0, Math.PI * 2);
  ctx.fillStyle = dotBg;
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = color;
  ctx.stroke();

  // Live endpoint ring dot
  const last = coords[n - 1];
  ctx.save();
  ctx.beginPath();
  ctx.arc(last[0], last[1], 24, 0, Math.PI * 2);
  ctx.fillStyle = isUpColor ? 'rgba(14, 203, 129, 0.24)' : 'rgba(246, 70, 93, 0.24)';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(last[0], last[1], 14, 0, Math.PI * 2);
  ctx.fillStyle = dotEndBg;
  ctx.fill();
  ctx.lineWidth = 5;
  ctx.strokeStyle = color;
  if (glowBlur > 0) {
    ctx.shadowColor = color;
    ctx.shadowBlur = Math.max(8, glowBlur - 2);
  }
  ctx.stroke();
  ctx.shadowColor = 'transparent';
  ctx.beginPath();
  ctx.arc(last[0], last[1], 5, 0, Math.PI * 2);
  ctx.fillStyle = endpointCenterColor;
  ctx.fill();
  ctx.restore();

  if (showMinMaxLabels && typeof labelFmt === 'function') {
    ctx.save();
    ctx.direction = 'rtl';
    ctx.textAlign = 'left';
    ctx.fillStyle = minMaxColor;
    ctx.font = '800 24px Vazirmatn, Tahoma, sans-serif';
    ctx.fillText('سقف: ' + labelFmt(maxV), x + 10, y + 24);
    ctx.fillText('کف: ' + labelFmt(minV), x + 10, y + h - 10);
    ctx.restore();
  }
}

function formatShareNumberAndUnit(a, val) {
  if (!Number.isFinite(val) || val <= 0) return { num: '—', unit: '' };
  if (a && a.currency === 'USDT') {
    const maxFrac = val < 0.01 ? 6 : (val < 1 ? 4 : (val < 100 ? 3 : 2));
    return {
      num: val.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: maxFrac }),
      unit: 'USD'
    };
  }
  return {
    num: fmt.format(Math.round(val)),
    unit: (a && a.currency === 'IRR') ? 'ریال' : 'تومان'
  };
}

function formatShareChangeAbs(a, delta) {
  if (!Number.isFinite(delta) || delta === 0) return '';
  const abs = Math.abs(delta);
  const sign = delta >= 0 ? '+' : '−';
  if (a && a.currency === 'USDT') {
    const maxFrac = abs < 0.01 ? 6 : (abs < 1 ? 4 : (abs < 100 ? 3 : 2));
    return `${sign}${abs.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: maxFrac })}`;
  }
  return `${sign}${fmt.format(Math.round(abs))}`;
}

function drawTiltedGoldCardFrame(ctx, w, h) {
  const rad = 42;
  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.80)';
  ctx.shadowBlur = 58;
  ctx.shadowOffsetY = 28;
  const cardBg = ctx.createLinearGradient(0, 0, w, h);
  cardBg.addColorStop(0, '#1A1F27');
  cardBg.addColorStop(0.45, '#0F1318');
  cardBg.addColorStop(1, '#080A0E');
  ctx.fillStyle = cardBg;
  shareRoundRect(ctx, 0, 0, w, h, rad);
  ctx.fill();
  ctx.restore();

  ctx.save();
  shareRoundRect(ctx, 0, 0, w, h, rad);
  ctx.clip();
  const sheen = ctx.createRadialGradient(w * 0.14, h * 0.08, 12, w * 0.24, h * 0.16, w * 0.72);
  sheen.addColorStop(0, 'rgba(255, 240, 180, 0.10)');
  sheen.addColorStop(0.4, 'rgba(255, 255, 255, 0.04)');
  sheen.addColorStop(1, 'rgba(255, 255, 255, 0)');
  ctx.fillStyle = sheen;
  ctx.fillRect(0, 0, w, h);
  ctx.restore();

  ctx.save();
  const borderGrad = ctx.createLinearGradient(0, 0, w, h);
  borderGrad.addColorStop(0, '#FFF8CC');
  borderGrad.addColorStop(0.24, '#FCD535');
  borderGrad.addColorStop(0.65, '#B88406');
  borderGrad.addColorStop(1, '#FFE680');
  ctx.strokeStyle = borderGrad;
  ctx.lineWidth = 5;
  ctx.shadowColor = 'rgba(252, 213, 53, 0.62)';
  ctx.shadowBlur = 22;
  shareRoundRect(ctx, 0, 0, w, h, rad);
  ctx.stroke();

  const flare = ctx.createRadialGradient(22, 22, 2, 22, 22, 68);
  flare.addColorStop(0, 'rgba(255, 250, 215, 0.85)');
  flare.addColorStop(0.4, 'rgba(252, 213, 53, 0.28)');
  flare.addColorStop(1, 'rgba(252, 213, 53, 0)');
  ctx.shadowColor = 'transparent';
  ctx.fillStyle = flare;
  ctx.beginPath();
  ctx.arc(22, 22, 68, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  ctx.save();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
  ctx.lineWidth = 1.6;
  shareRoundRect(ctx, 18, 18, w - 36, h - 36, rad - 14);
  ctx.stroke();
  ctx.restore();
}

const SHARE_CARD_STYLES = [
  { id: 'obsidian', label: 'طلایی تیره' },
  { id: 'editorial', label: 'سفید مینیمال' },
  { id: 'terminal', label: 'ترمینال مدرن' }
];

function collectAssetShareData(a) {
  const dState = (typeof detailState !== 'undefined' && detailState && detailState.id === a.id) ? detailState : null;
  const range = dState?.range || '1D';
  const rangeLabel = SHARE_RANGE_LABELS[range] || range;
  let pts = (dState && Array.isArray(dState.points) && dState.points.length >= 2) ? dState.points.slice() : [];
  if (pts.length >= 2 && typeof withCurrent === 'function') {
    try { pts = withCurrent(pts, a, range, dState?.meta || null); } catch {}
  }

  let chgPct = Number.isFinite(a.change) ? a.change : 0;
  let chgAbs = 0;
  let minVal = Number.isFinite(a.low24h) ? a.low24h : a.price;
  let maxVal = Number.isFinite(a.high24h) ? a.high24h : a.price;
  if (pts.length >= 2) {
    const vals = pts.map(p => Number(p[1])).filter(Number.isFinite);
    const p0 = vals[0], p1 = vals[vals.length - 1];
    if (p0 > 0) {
      chgAbs = p1 - p0;
      chgPct = ((p1 - p0) / p0) * 100;
    }
    if (vals.length) {
      minVal = Math.min(...vals);
      maxVal = Math.max(...vals);
    }
  }
  const isUp = chgPct >= 0;
  const t = assetTitles(a);
  const displayName = String(a.name || t.title || a.id).trim();
  const displaySym = String(a.symbol || a.id).toUpperCase().slice(0, 10);
  const { num: priceNum, unit: priceUnit } = formatShareNumberAndUnit(a, a.price);
  const sign = isUp ? '+' : '−';
  const pctStr = `${sign}${Math.abs(chgPct).toFixed(2)}%`;
  const absStr = formatShareChangeAbs(a, chgAbs);
  return {
    range, rangeLabel, pts, chgPct, chgAbs, minVal, maxVal,
    isUp, displayName, displaySym, priceNum, priceUnit, pctStr, absStr
  };
}

function collectPortfolioShareData(showAmount) {
  const pUnit = state.portfolioUnit || 'toman';
  const uInfo = typeof portfolioUnitInfo === 'function' ? portfolioUnitInfo(pUnit) : { label: 'تومان' };
  const val = totalValue();
  const cost = totalCost();
  const profit = val - cost;
  const roiPct = cost > 0 ? (profit / cost) * 100 : 0;

  let cachedRes = null;
  if (typeof portfolioHistoryCache !== 'undefined' && typeof getPortfolioCacheKey === 'function') {
    const key = getPortfolioCacheKey(portfolioRange, pUnit);
    cachedRes = portfolioHistoryCache.get(key)?.res || null;
  }
  const pts = (cachedRes && cachedRes.status === 'ok' && Array.isArray(cachedRes.points) && cachedRes.points.length >= 2)
    ? cachedRes.points
    : [];
  const activePct = (cachedRes && Number.isFinite(cachedRes.returnPct)) ? cachedRes.returnPct : roiPct;
  const isUp = activePct >= 0;
  const rangeLabel = SHARE_RANGE_LABELS[portfolioRange] || 'همه';
  const unitFactor = uInfo.tomanPerUnit || 1;
  const unitLbl = uInfo.label || 'تومان';
  const sign = isUp ? '+' : '−';
  const pctStr = `${sign}${Math.abs(activePct).toFixed(2)}%`;
  const profitSummary = showAmount
    ? `${profit >= 0 ? 'سود کل: ' : 'زیان کل: '}${fmt.format(Math.round(Math.abs(profit / unitFactor)))} ${unitLbl}`
    : 'مبالغ سبد برای حریم خصوصی مخفی است';

  const posRows = safeLedger().positions.map(h => ({ a: asset(h.assetId), val: currentValue(h) })).filter(x => x.val > 0);
  const byAsset = new Map();
  posRows.forEach(x => byAsset.set(x.a.id, { a: x.a, val: (byAsset.get(x.a.id)?.val || 0) + x.val }));
  const items = [...byAsset.values()].sort((a, b) => b.val - a.val);
  const tot = items.reduce((s, x) => s + x.val, 0) || 1;
  const customMap = getCustomAllocationColors();

  return {
    val, cost, profit, activePct, isUp, rangeLabel, unitFactor, unitLbl,
    pctStr, profitSummary, pts, items, tot, customMap
  };
}

function drawEditorialBackdropAndHeader(ctx, W, H, subtitle) {
  // Warm Swiss Gallery Ivory Paper
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, '#FBF9F4');
  bg.addColorStop(0.55, '#F5F1E7');
  bg.addColorStop(1, '#EFEAD9');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Subtle architectural outer hairline inset frame
  ctx.save();
  ctx.strokeStyle = 'rgba(24, 24, 27, 0.12)';
  ctx.lineWidth = 2;
  shareRoundRect(ctx, 36, 36, W - 72, H - 72, 34);
  ctx.stroke();

  // Top masthead lockup
  const cy = 128;
  drawMaletBarsLogoDark(ctx, W - 134, cy - 26, 52);

  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#111827';
  ctx.font = '900 46px Vazirmatn, Tahoma, sans-serif';
  ctx.fillText('مالِت', W - 166, cy - 2);

  ctx.textAlign = 'left';
  ctx.fillStyle = '#6B7280';
  ctx.font = '700 28px Vazirmatn, Tahoma, sans-serif';
  ctx.fillText(subtitle || 'قیمت لحظه‌ای بازارهای مالی', 80, cy);

  // Crisp editorial hairline rule
  ctx.strokeStyle = '#D9D2C5';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(80, 198);
  ctx.lineTo(W - 80, 198);
  ctx.stroke();
  ctx.restore();
}

function drawEditorialFooter(ctx, W, H, captionText) {
  const bx = 76, by = H - 240, bw = W - 152, bh = 148;
  ctx.save();
  ctx.shadowColor = 'rgba(17, 24, 39, 0.14)';
  ctx.shadowBlur = 30;
  ctx.shadowOffsetY = 12;
  ctx.fillStyle = '#111827';
  shareRoundRect(ctx, bx, by, bw, bh, 28);
  ctx.fill();
  ctx.restore();

  ctx.save();
  drawMaletBarsLogo(ctx, bx + bw - 96, by + bh / 2 - 22, 44);

  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#F9FAFB';
  ctx.font = '800 34px Vazirmatn, Tahoma, sans-serif';
  ctx.fillText(captionText || 'رصد هوشمند در مالِت', bx + bw - 122, by + bh / 2 + 2);

  ctx.direction = 'ltr';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#FCD535';
  ctx.font = '900 34px Inter, Vazirmatn, sans-serif';
  ctx.fillText('malet.ir', bx + 44, by + bh / 2 + 2);
  ctx.restore();
}

function buildEditorialAssetShareCanvas(a, flagImg, data) {
  const W = 1080, H = 1920;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  const accent = data.isUp ? '#059669' : '#DC2626';
  const badgeBg = data.isUp ? '#ECFDF5' : '#FEF2F2';
  const badgeBorder = data.isUp ? '#A7F3D0' : '#FECACA';
  const deltaInk = data.isUp ? '#047857' : '#B91C1C';

  drawEditorialBackdropAndHeader(ctx, W, H, 'گزارش لحظه‌ای بازار');

  // Centered Editorial Identity Block
  const flagCy = 328;
  drawShareCircularBadge(ctx, W / 2, flagCy, 56, flagImg, a);

  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#111827';
  const nameSize = data.displayName.length > 16 ? 56 : 70;
  ctx.font = `900 ${nameSize}px Vazirmatn, Tahoma, sans-serif`;
  ctx.fillText(data.displayName, W / 2, 434);

  ctx.direction = 'ltr';
  ctx.fillStyle = '#6B7280';
  ctx.font = '700 28px Inter, Vazirmatn, sans-serif';
  ctx.fillText(`${data.displaySym}  ·  ${data.rangeLabel}`, W / 2, 488);
  ctx.restore();

  // Giant Crisp Dark Hero Price
  const priceY = 594;
  ctx.save();
  const pFontSize = data.priceNum.length > 10 ? 94 : (data.priceNum.length > 8 ? 114 : 132);
  ctx.font = `900 ${pFontSize}px Inter, Vazirmatn, sans-serif`;
  ctx.direction = 'ltr';
  const pNumW = ctx.measureText(data.priceNum).width;
  ctx.font = '800 44px Vazirmatn, Tahoma, sans-serif';
  ctx.direction = 'rtl';
  const pUnitW = data.priceUnit ? ctx.measureText(data.priceUnit).width : 0;
  const pGap = data.priceUnit ? 24 : 0;
  const pLeft = (W - (pNumW + pGap + pUnitW)) / 2;

  ctx.direction = 'ltr';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#0F172A';
  ctx.font = `900 ${pFontSize}px Inter, Vazirmatn, sans-serif`;
  ctx.fillText(data.priceNum, pLeft, priceY);

  if (data.priceUnit) {
    ctx.direction = 'rtl';
    ctx.fillStyle = '#52525B';
    ctx.font = '800 44px Vazirmatn, Tahoma, sans-serif';
    ctx.fillText(data.priceUnit, pLeft + pNumW + pGap, priceY + 14);
  }
  ctx.restore();

  // Crisp Light Delta Pill
  const deltaText = data.absStr ? `${data.isUp ? '▲' : '▼'}  ${data.pctStr}   ·   ${data.absStr}` : `${data.isUp ? '▲' : '▼'}  ${data.pctStr}`;
  ctx.save();
  ctx.direction = 'ltr';
  ctx.font = '800 36px Inter, Vazirmatn, sans-serif';
  const dw = Math.min(W - 140, Math.max(360, ctx.measureText(deltaText).width + 96));
  const dx = (W - dw) / 2, dy = 684, dh = 78;
  ctx.fillStyle = badgeBg;
  shareRoundRect(ctx, dx, dy, dw, dh, dh / 2);
  ctx.fill();
  ctx.strokeStyle = badgeBorder;
  ctx.lineWidth = 2.5;
  ctx.stroke();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = deltaInk;
  ctx.fillText(deltaText, W / 2, dy + dh / 2 + 1);
  ctx.restore();

  // Clean White Paper Showcase Card
  const cx = 76, cy = 812, cw = W - 152, ch = 788;
  ctx.save();
  ctx.shadowColor = 'rgba(15, 23, 42, 0.08)';
  ctx.shadowBlur = 42;
  ctx.shadowOffsetY = 18;
  ctx.fillStyle = '#FFFFFF';
  shareRoundRect(ctx, cx, cy, cw, ch, 32);
  ctx.fill();
  ctx.restore();

  ctx.save();
  ctx.strokeStyle = '#E2DDD3';
  ctx.lineWidth = 2.4;
  shareRoundRect(ctx, cx, cy, cw, ch, 32);
  ctx.stroke();

  // Card top bar
  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#111827';
  ctx.font = '800 32px Vazirmatn, Tahoma, sans-serif';
  ctx.fillText(`روند تغییرات (${data.rangeLabel})`, cx + cw - 46, cy + 58);

  ctx.textAlign = 'left';
  ctx.fillStyle = '#6B7280';
  ctx.font = '700 26px Vazirmatn, Tahoma, sans-serif';
  ctx.fillText(data.priceUnit || '', cx + 46, cy + 58);

  ctx.strokeStyle = '#EFECE5';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(cx + 42, cy + 106);
  ctx.lineTo(cx + cw - 42, cy + 106);
  ctx.stroke();
  ctx.restore();

  // Crisp Light-Paper Monotone Chart
  drawMonotoneCanvasChart(
    ctx,
    data.pts,
    { x: cx + 38, y: cy + 128, w: cw - 76, h: 454 },
    accent,
    false,
    null,
    false,
    {
      dotBg: '#FFFFFF',
      dotEndBg: '#FFFFFF',
      endpointCenterColor: accent,
      gridColor: 'rgba(15, 23, 42, 0.08)',
      emptyBg: '#F8F7F3',
      emptyTextColor: '#64748B',
      glowBlur: 0
    }
  );

  // Clean Bottom Range High / Low Summary Strip
  const footY = cy + 618;
  ctx.save();
  ctx.strokeStyle = '#EFECE5';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(cx + 42, footY);
  ctx.lineTo(cx + cw - 42, footY);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(cx + cw / 2, footY + 24);
  ctx.lineTo(cx + cw / 2, cy + ch - 28);
  ctx.stroke();

  const lowStr = formatShareNumberAndUnit(a, data.minVal).num;
  const highStr = formatShareNumberAndUnit(a, data.maxVal).num;

  ctx.direction = 'rtl';
  ctx.textAlign = 'center';
  ctx.fillStyle = '#6B7280';
  ctx.font = '700 26px Vazirmatn, Tahoma, sans-serif';
  ctx.fillText('بیشترین قیمت بازه', cx + cw * 0.75, footY + 54);
  ctx.fillText('کمترین قیمت بازه', cx + cw * 0.25, footY + 54);

  ctx.direction = 'ltr';
  ctx.fillStyle = '#111827';
  ctx.font = '900 38px Inter, Vazirmatn, sans-serif';
  ctx.fillText(highStr, cx + cw * 0.75, footY + 114);
  ctx.fillText(lowStr, cx + cw * 0.25, footY + 114);
  ctx.restore();

  drawEditorialFooter(ctx, W, H, `قیمت لحظه‌ای ${data.displayName}`);
  return canvas;
}

function buildEditorialPortfolioShareCanvas(showAmount, data) {
  const W = 1080, H = 1920;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  const accent = data.isUp ? '#059669' : '#DC2626';
  const badgeBg = data.isUp ? '#ECFDF5' : '#FEF2F2';
  const badgeBorder = data.isUp ? '#A7F3D0' : '#FECACA';
  const deltaInk = data.isUp ? '#047857' : '#B91C1C';

  drawEditorialBackdropAndHeader(ctx, W, H, 'کارنامه لحظه‌ای سبد سرمایه');

  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#111827';
  ctx.font = '900 64px Vazirmatn, Tahoma, sans-serif';
  ctx.fillText('بازدهی سبد سرمایه من', W / 2, 324);

  ctx.fillStyle = '#6B7280';
  ctx.font = '700 30px Vazirmatn, Tahoma, sans-serif';
  ctx.fillText(`بازه محاسبه: ${data.rangeLabel}`, W / 2, 390);

  // Oversized Crisp ROI
  ctx.direction = 'ltr';
  ctx.fillStyle = deltaInk;
  ctx.font = '900 136px Inter, Vazirmatn, sans-serif';
  ctx.fillText(data.pctStr, W / 2, 536);
  ctx.restore();

  // Crisp Light Profit Pill
  ctx.save();
  ctx.direction = 'rtl';
  ctx.font = '800 32px Vazirmatn, Tahoma, sans-serif';
  const pw = Math.min(W - 140, Math.max(460, ctx.measureText(data.profitSummary).width + 92));
  const px = (W - pw) / 2, py = 648, ph = 82;
  ctx.fillStyle = showAmount ? badgeBg : '#F3F4F6';
  shareRoundRect(ctx, px, py, pw, ph, ph / 2);
  ctx.fill();
  ctx.strokeStyle = showAmount ? badgeBorder : '#D1D5DB';
  ctx.lineWidth = 2.4;
  ctx.stroke();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = showAmount ? deltaInk : '#4B5563';
  ctx.fillText(data.profitSummary, W / 2, py + ph / 2 + 1);
  ctx.restore();

  // White Editorial Card
  const cx = 76, cy = 786, cw = W - 152, ch = 822;
  ctx.save();
  ctx.shadowColor = 'rgba(15, 23, 42, 0.08)';
  ctx.shadowBlur = 42;
  ctx.shadowOffsetY = 18;
  ctx.fillStyle = '#FFFFFF';
  shareRoundRect(ctx, cx, cy, cw, ch, 32);
  ctx.fill();
  ctx.restore();

  ctx.save();
  ctx.strokeStyle = '#E2DDD3';
  ctx.lineWidth = 2.4;
  shareRoundRect(ctx, cx, cy, cw, ch, 32);
  ctx.stroke();

  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#111827';
  ctx.font = '900 34px Vazirmatn, Tahoma, sans-serif';
  ctx.fillText('نمودار رشد و ترکیب دارایی‌ها', cx + cw - 46, cy + 58);

  if (showAmount && data.val > 0) {
    ctx.textAlign = 'left';
    ctx.fillStyle = '#4B5563';
    ctx.font = '800 26px Vazirmatn, Tahoma, sans-serif';
    ctx.fillText(`ارزش کل: ${fmt.format(Math.round(data.val / data.unitFactor))} ${data.unitLbl}`, cx + 46, cy + 58);
  }
  ctx.restore();

  drawMonotoneCanvasChart(
    ctx,
    data.pts,
    { x: cx + 38, y: cy + 112, w: cw - 76, h: 312 },
    accent,
    false,
    null,
    false,
    {
      dotBg: '#FFFFFF',
      dotEndBg: '#FFFFFF',
      endpointCenterColor: accent,
      gridColor: 'rgba(15, 23, 42, 0.08)',
      emptyBg: '#F8F7F3',
      emptyTextColor: '#64748B',
      glowBlur: 0
    }
  );

  // Clean divider + allocation rows on white
  const sepY = cy + 458;
  ctx.strokeStyle = '#EFECE5';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(cx + 42, sepY);
  ctx.lineTo(cx + cw - 42, sepY);
  ctx.stroke();

  if (data.items.length) {
    const barX = cx + 46, barY = sepY + 34, barW = cw - 92, barH = 26;
    ctx.save();
    shareRoundRect(ctx, barX, barY, barW, barH, 13);
    ctx.clip();
    let curX = barX;
    data.items.forEach((it, idx) => {
      const segW = Math.max(4, (it.val / data.tot) * barW);
      ctx.fillStyle = resolveAllocationColor(it.a.id, idx, data.customMap);
      ctx.fillRect(curX, barY, segW + 1, barH);
      curX += segW;
    });
    ctx.restore();

    data.items.slice(0, 4).forEach((it, idx) => {
      const col = resolveAllocationColor(it.a.id, idx, data.customMap);
      const colIdx = idx % 2;
      const rowIdx = Math.floor(idx / 2);
      const colW = (cw - 140) / 2;
      const cellRight = cx + cw - 46 - colIdx * (colW + 48);
      const cellLeft = cellRight - colW;
      const rowY = sepY + 126 + rowIdx * 82;

      ctx.fillStyle = col;
      shareRoundRect(ctx, cellRight - 22, rowY - 11, 22, 22, 7);
      ctx.fill();

      ctx.save();
      ctx.direction = 'rtl';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#111827';
      ctx.font = '800 28px Vazirmatn, Tahoma, sans-serif';
      ctx.fillText(String(it.a.name || it.a.id).slice(0, 14), cellRight - 36, rowY + 1);

      ctx.direction = 'ltr';
      ctx.textAlign = 'left';
      ctx.fillStyle = '#334155';
      ctx.font = '900 28px Inter, Vazirmatn, sans-serif';
      ctx.fillText(`${((it.val / data.tot) * 100).toFixed(1)}%`, cellLeft, rowY + 1);
      ctx.restore();
    });
  } else {
    ctx.save();
    ctx.direction = 'rtl';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#6B7280';
    ctx.font = '700 26px Vazirmatn, Tahoma, sans-serif';
    ctx.fillText('هنوز دارایی فعالی ثبت نشده است', cx + cw / 2, sepY + 160);
    ctx.restore();
  }

  drawEditorialFooter(ctx, W, H, `سبد شخصی · بازه ${data.rangeLabel}`);
  return canvas;
}

function drawTerminalBackdropAndHeader(ctx, W, H, accent, badgeLabel) {
  // Deep Midnight Cobalt Telemetry Surface
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#040914');
  bg.addColorStop(0.52, '#071123');
  bg.addColorStop(1, '#030710');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Crisp subtle blueprint telemetry grid
  ctx.save();
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.055)';
  ctx.lineWidth = 1.4;
  for (let gx = 54; gx < W; gx += 64) {
    ctx.beginPath();
    ctx.moveTo(gx, 0);
    ctx.lineTo(gx, H);
    ctx.stroke();
  }
  for (let gy = 54; gy < H; gy += 64) {
    ctx.beginPath();
    ctx.moveTo(0, gy);
    ctx.lineTo(W, gy);
    ctx.stroke();
  }

  // Cyan & semantic performance ambient glows
  const cyanGlow = ctx.createRadialGradient(W * 0.22, H * 0.16, 20, W * 0.22, H * 0.16, 560);
  cyanGlow.addColorStop(0, 'rgba(56, 189, 248, 0.18)');
  cyanGlow.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = cyanGlow;
  ctx.fillRect(0, 0, W, H);

  const perfGlow = ctx.createRadialGradient(W * 0.72, H * 0.56, 30, W * 0.72, H * 0.56, 620);
  perfGlow.addColorStop(0, accent === '#10B981' ? 'rgba(16, 185, 129, 0.18)' : 'rgba(251, 113, 133, 0.18)');
  perfGlow.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = perfGlow;
  ctx.fillRect(0, 0, W, H);
  ctx.restore();

  // Terminal Top Header
  const cy = 122;
  ctx.save();
  // Cyan-tinted 3-bar emblem on right
  const bx = W - 128, by = cy - 26, bh = 52;
  const barW = Math.round(bh * 0.25), bGap = Math.round(bh * 0.14);
  const bgGrad = ctx.createLinearGradient(bx, by + bh, bx + bh, by);
  bgGrad.addColorStop(0, '#0EA5E9');
  bgGrad.addColorStop(1, '#34D399');
  ctx.fillStyle = bgGrad;
  [bh * 0.44, bh * 0.72, bh].forEach((hVal, idx) => {
    shareRoundRect(ctx, bx + idx * (barW + bGap), by + (bh - hVal), barW, hVal, barW * 0.42);
    ctx.fill();
  });

  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#F8FAFC';
  ctx.font = '900 46px Vazirmatn, Tahoma, sans-serif';
  ctx.fillText('مالِت', W - 160, cy - 2);

  // Left Terminal Badge
  ctx.direction = 'ltr';
  ctx.fillStyle = 'rgba(14, 165, 233, 0.14)';
  shareRoundRect(ctx, 72, cy - 26, 266, 52, 12);
  ctx.fill();
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.45)';
  ctx.lineWidth = 1.8;
  ctx.stroke();

  ctx.textAlign = 'center';
  ctx.fillStyle = '#7DD3FC';
  ctx.font = '800 22px Inter, Vazirmatn, sans-serif';
  ctx.fillText(badgeLabel || 'MALET · LIVE', 205, cy + 1);

  ctx.strokeStyle = 'rgba(56, 189, 248, 0.24)';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(72, 192);
  ctx.lineTo(W - 72, 192);
  ctx.stroke();
  ctx.restore();
}

function drawTerminalCornerBrackets(ctx, x, y, w, h, color = '#38BDF8', len = 28) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 4;
  ctx.lineCap = 'square';
  // Top-left
  ctx.beginPath();
  ctx.moveTo(x, y + len); ctx.lineTo(x, y); ctx.lineTo(x + len, y);
  // Top-right
  ctx.moveTo(x + w - len, y); ctx.lineTo(x + w, y); ctx.lineTo(x + w, y + len);
  // Bottom-left
  ctx.moveTo(x, y + h - len); ctx.lineTo(x, y + h); ctx.lineTo(x + len, y + h);
  // Bottom-right
  ctx.moveTo(x + w - len, y + h); ctx.lineTo(x + w, y + h); ctx.lineTo(x + w, y + h - len);
  ctx.stroke();
  ctx.restore();
}

function drawTerminalFooter(ctx, W, H, rightLabel) {
  const bx = 72, by = H - 230, bw = W - 144, bh = 136;
  ctx.save();
  ctx.fillStyle = 'rgba(8, 17, 33, 0.92)';
  shareRoundRect(ctx, bx, by, bw, bh, 22);
  ctx.fill();
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.36)';
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#E2E8F0';
  ctx.font = '800 32px Vazirmatn, Tahoma, sans-serif';
  ctx.fillText(rightLabel || 'دیتای زنده بازار در مالِت', bx + bw - 42, by + bh / 2 + 2);

  ctx.direction = 'ltr';
  ctx.fillStyle = '#38BDF8';
  shareRoundRect(ctx, bx + 32, by + 32, 206, 72, 14);
  ctx.fill();
  ctx.textAlign = 'center';
  ctx.fillStyle = '#040914';
  ctx.font = '900 34px Inter, Vazirmatn, sans-serif';
  ctx.fillText('malet.ir', bx + 135, by + bh / 2 + 2);
  ctx.restore();
}

function buildTerminalAssetShareCanvas(a, flagImg, data) {
  const W = 1080, H = 1920;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  const accent = data.isUp ? '#10B981' : '#FB7185';
  drawTerminalBackdropAndHeader(ctx, W, H, accent, `${data.displaySym} · LIVE`);

  // Asset Identity Row (Right-aligned RTL)
  drawShareCircularBadge(ctx, W - 134, 304, 54, flagImg, a);

  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#FFFFFF';
  const tSize = data.displayName.length > 16 ? 54 : 68;
  ctx.font = `900 ${tSize}px Vazirmatn, Tahoma, sans-serif`;
  ctx.fillText(data.displayName, W - 216, 286);

  ctx.fillStyle = '#38BDF8';
  ctx.font = '800 28px Inter, Vazirmatn, sans-serif';
  ctx.fillText(`${data.displaySym}  ·  بازه ${data.rangeLabel}`, W - 216, 344);
  ctx.restore();

  // Giant Price Hero
  ctx.save();
  const pFont = data.priceNum.length > 10 ? 96 : (data.priceNum.length > 8 ? 114 : 132);
  ctx.direction = 'ltr';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#FFFFFF';
  ctx.font = `900 ${pFont}px Inter, Vazirmatn, sans-serif`;
  ctx.shadowColor = 'rgba(56, 189, 248, 0.25)';
  ctx.shadowBlur = 24;
  ctx.fillText(data.priceNum, W - 82, 488);

  if (data.priceUnit) {
    ctx.shadowColor = 'transparent';
    ctx.direction = 'rtl';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#94A3B8';
    ctx.font = '800 42px Vazirmatn, Tahoma, sans-serif';
    ctx.fillText(data.priceUnit, 82, 496);
  }
  ctx.restore();

  // Telemetry Delta Bar
  const deltaStr = data.absStr ? `${data.isUp ? '▲' : '▼'}  ${data.pctStr}   |   ${data.absStr}` : `${data.isUp ? '▲' : '▼'}  ${data.pctStr}`;
  ctx.save();
  ctx.fillStyle = data.isUp ? 'rgba(16, 185, 129, 0.14)' : 'rgba(251, 113, 133, 0.14)';
  shareRoundRect(ctx, 76, 588, W - 152, 76, 16);
  ctx.fill();
  ctx.strokeStyle = data.isUp ? 'rgba(16, 185, 129, 0.45)' : 'rgba(251, 113, 133, 0.45)';
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.direction = 'ltr';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = accent;
  ctx.font = '900 36px Inter, Vazirmatn, sans-serif';
  ctx.fillText(deltaStr, W / 2, 628);
  ctx.restore();

  // Main HUD Telemetry Chart Box
  const px = 72, py = 716, pw = W - 144, ph = 884;
  ctx.save();
  ctx.fillStyle = 'rgba(8, 17, 33, 0.94)';
  shareRoundRect(ctx, px, py, pw, ph, 22);
  ctx.fill();
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.30)';
  ctx.lineWidth = 2;
  ctx.stroke();

  // Panel top strip
  ctx.fillStyle = 'rgba(14, 165, 233, 0.10)';
  shareRoundRect(ctx, px + 2, py + 2, pw - 4, 88, 20);
  ctx.fill();

  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#E2E8F0';
  ctx.font = '800 30px Vazirmatn, Tahoma, sans-serif';
  ctx.fillText(`نمودار قیمت (${data.rangeLabel})`, px + pw - 36, py + 48);

  ctx.direction = 'ltr';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#7DD3FC';
  ctx.font = '800 24px Inter, Vazirmatn, sans-serif';
  ctx.fillText(`RANGE: ${data.range}`, px + 36, py + 48);
  ctx.restore();

  drawTerminalCornerBrackets(ctx, px, py, pw, ph, '#38BDF8', 26);

  drawMonotoneCanvasChart(
    ctx,
    data.pts,
    { x: px + 28, y: py + 114, w: pw - 56, h: 520 },
    accent,
    false,
    null,
    false,
    {
      dotBg: '#081121',
      dotEndBg: '#081121',
      gridColor: 'rgba(56, 189, 248, 0.12)',
      emptyBg: 'rgba(56, 189, 248, 0.04)',
      emptyTextColor: '#7DD3FC',
      glowBlur: 22
    }
  );

  // Bottom 3-cell KPI strip inside HUD
  const kpiY = py + 676;
  ctx.save();
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.20)';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(px + 28, kpiY);
  ctx.lineTo(px + pw - 28, kpiY);
  ctx.stroke();

  const kpis = [
    { lbl: 'تغییر بازه', val: data.pctStr, color: accent },
    { lbl: 'کف بازه', val: formatShareNumberAndUnit(a, data.minVal).num, color: '#F8FAFC' },
    { lbl: 'سقف بازه', val: formatShareNumberAndUnit(a, data.maxVal).num, color: '#F8FAFC' }
  ];
  const cellW = pw / 3;
  kpis.forEach((k, i) => {
    const cxCell = px + cellW * i + cellW / 2;
    if (i > 0) {
      ctx.beginPath();
      ctx.moveTo(px + cellW * i, kpiY + 26);
      ctx.lineTo(px + cellW * i, py + ph - 26);
      ctx.stroke();
    }
    ctx.direction = 'rtl';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#94A3B8';
    ctx.font = '700 24px Vazirmatn, Tahoma, sans-serif';
    ctx.fillText(k.lbl, cxCell, kpiY + 62);

    ctx.direction = 'ltr';
    ctx.fillStyle = k.color;
    ctx.font = '900 32px Inter, Vazirmatn, sans-serif';
    ctx.fillText(k.val, cxCell, kpiY + 124);
  });
  ctx.restore();

  drawTerminalFooter(ctx, W, H, `رصد تکنیکال ${data.displayName}`);
  return canvas;
}

function buildTerminalPortfolioShareCanvas(showAmount, data) {
  const W = 1080, H = 1920;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  const accent = data.isUp ? '#10B981' : '#FB7185';
  drawTerminalBackdropAndHeader(ctx, W, H, accent, 'PORTFOLIO · LIVE');

  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#94A3B8';
  ctx.font = '800 32px Vazirmatn, Tahoma, sans-serif';
  ctx.fillText(`گزارش عملکرد سبد سرمایه · بازه ${data.rangeLabel}`, W / 2, 276);

  ctx.direction = 'ltr';
  ctx.fillStyle = accent;
  ctx.font = '900 144px Inter, Vazirmatn, sans-serif';
  ctx.shadowColor = accent;
  ctx.shadowBlur = 28;
  ctx.fillText(data.pctStr, W / 2, 424);
  ctx.restore();

  // Telemetry KPI Bar
  ctx.save();
  ctx.fillStyle = showAmount ? (data.isUp ? 'rgba(16, 185, 129, 0.14)' : 'rgba(251, 113, 133, 0.14)') : 'rgba(56, 189, 248, 0.10)';
  shareRoundRect(ctx, 76, 548, W - 152, 82, 16);
  ctx.fill();
  ctx.strokeStyle = showAmount ? (data.isUp ? 'rgba(16, 185, 129, 0.45)' : 'rgba(251, 113, 133, 0.45)') : 'rgba(56, 189, 248, 0.35)';
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.direction = 'rtl';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = showAmount ? '#FFFFFF' : '#7DD3FC';
  ctx.font = '800 32px Vazirmatn, Tahoma, sans-serif';
  ctx.fillText(data.profitSummary, W / 2, 590);
  ctx.restore();

  // Telemetry HUD Card
  const px = 72, py = 684, pw = W - 144, ph = 936;
  ctx.save();
  ctx.fillStyle = 'rgba(8, 17, 33, 0.94)';
  shareRoundRect(ctx, px, py, pw, ph, 22);
  ctx.fill();
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.30)';
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.fillStyle = 'rgba(14, 165, 233, 0.10)';
  shareRoundRect(ctx, px + 2, py + 2, pw - 4, 88, 20);
  ctx.fill();

  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#E2E8F0';
  ctx.font = '800 32px Vazirmatn, Tahoma, sans-serif';
  ctx.fillText('روند بازدهی و توزیع دارایی‌ها', px + pw - 36, py + 48);

  if (showAmount && data.val > 0) {
    ctx.textAlign = 'left';
    ctx.fillStyle = '#7DD3FC';
    ctx.font = '800 24px Vazirmatn, Tahoma, sans-serif';
    ctx.fillText(`${fmt.format(Math.round(data.val / data.unitFactor))} ${data.unitLbl}`, px + 36, py + 48);
  }
  ctx.restore();

  drawTerminalCornerBrackets(ctx, px, py, pw, ph, '#38BDF8', 26);

  drawMonotoneCanvasChart(
    ctx,
    data.pts,
    { x: px + 28, y: py + 114, w: pw - 56, h: 364 },
    accent,
    false,
    null,
    false,
    {
      dotBg: '#081121',
      dotEndBg: '#081121',
      gridColor: 'rgba(56, 189, 248, 0.12)',
      emptyBg: 'rgba(56, 189, 248, 0.04)',
      emptyTextColor: '#7DD3FC',
      glowBlur: 22
    }
  );

  // Allocation horizontal progress rows inside HUD
  const allocTop = py + 520;
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.22)';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(px + 28, allocTop);
  ctx.lineTo(px + pw - 28, allocTop);
  ctx.stroke();

  if (data.items.length) {
    data.items.slice(0, 4).forEach((it, idx) => {
      const shareRatio = it.val / data.tot;
      const pctText = `${(shareRatio * 100).toFixed(1)}%`;
      const col = resolveAllocationColor(it.a.id, idx, data.customMap);
      const rowY = allocTop + 56 + idx * 88;
      const rowLeft = px + 40;
      const rowRight = px + pw - 40;
      const barW = pw - 80;

      ctx.save();
      ctx.direction = 'rtl';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#F8FAFC';
      ctx.font = '800 26px Vazirmatn, Tahoma, sans-serif';
      ctx.fillText(String(it.a.name || it.a.id).slice(0, 18), rowRight, rowY);

      ctx.direction = 'ltr';
      ctx.textAlign = 'left';
      ctx.fillStyle = '#38BDF8';
      ctx.font = '900 26px Inter, Vazirmatn, sans-serif';
      ctx.fillText(pctText, rowLeft, rowY);

      // Horizontal progress bar
      ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
      shareRoundRect(ctx, rowLeft, rowY + 24, barW, 14, 7);
      ctx.fill();
      ctx.fillStyle = col;
      shareRoundRect(ctx, rowLeft, rowY + 24, Math.max(16, barW * shareRatio), 14, 7);
      ctx.fill();
      ctx.restore();
    });
  } else {
    ctx.save();
    ctx.direction = 'rtl';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#7DD3FC';
    ctx.font = '700 26px Vazirmatn, Tahoma, sans-serif';
    ctx.fillText('هنوز دارایی فعالی ثبت نشده است', px + pw / 2, allocTop + 180);
    ctx.restore();
  }

  drawTerminalFooter(ctx, W, H, `سبد سرمایه · بازه ${data.rangeLabel}`);
  return canvas;
}

function buildAssetShareCanvas(a, flagImg = null, style = 'obsidian') {
  const data = collectAssetShareData(a);
  if (style === 'editorial') return buildEditorialAssetShareCanvas(a, flagImg, data);
  if (style === 'terminal') return buildTerminalAssetShareCanvas(a, flagImg, data);

  const W = 1080, H = 1920;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  const accent = data.isUp ? '#0ECB81' : '#F6465D';
  const { rangeLabel, pts, displayName, displaySym, priceNum, priceUnit, pctStr, absStr, isUp } = data;

  drawReferenceBackdrop(ctx, W, H, accent);
  drawShareRefHeader(ctx, W, 'قیمت لحظه‌ای بازارهای مالی');

  // HERO TITLE ROW: [Circular Flag] [قیمت (white)] [Asset Name (metallic gold)]
  const titleY = 396;
  ctx.save();
  let titleFontSize = displayName.length > 16 ? 60 : (displayName.length > 12 ? 72 : 84);
  ctx.font = `900 ${titleFontSize}px Vazirmatn, Tahoma, sans-serif`;
  ctx.direction = 'rtl';
  const wordPrice = 'قیمت';
  const wName = ctx.measureText(displayName).width;
  const wPrice = ctx.measureText(wordPrice).width;
  const flagR = 50;
  const gap1 = 24, gap2 = 28;
  const maxTitleW = W - 104;
  if (wName + wPrice + gap1 + gap2 + flagR * 2 > maxTitleW) {
    const scale = maxTitleW / (wName + wPrice + gap1 + gap2 + flagR * 2);
    titleFontSize = Math.max(46, Math.floor(titleFontSize * scale));
    ctx.font = `900 ${titleFontSize}px Vazirmatn, Tahoma, sans-serif`;
  }
  const mName = ctx.measureText(displayName).width;
  const mPrice = ctx.measureText(wordPrice).width;
  const rowW = mName + gap1 + mPrice + gap2 + flagR * 2;
  const rowLeft = (W - rowW) / 2;

  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  const nameGrad = ctx.createLinearGradient(0, titleY - titleFontSize * 0.6, 0, titleY + titleFontSize * 0.6);
  nameGrad.addColorStop(0, '#FFF1A8');
  nameGrad.addColorStop(0.48, '#FCD535');
  nameGrad.addColorStop(1, '#E0A200');
  ctx.fillStyle = nameGrad;
  ctx.shadowColor = 'rgba(252, 213, 53, 0.25)';
  ctx.shadowBlur = 18;
  ctx.fillText(displayName, rowLeft, titleY);

  ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
  ctx.shadowBlur = 10;
  ctx.fillStyle = '#FFFFFF';
  ctx.fillText(wordPrice, rowLeft + mName + gap1, titleY);

  ctx.shadowColor = 'transparent';
  drawShareCircularBadge(ctx, rowLeft + mName + gap1 + mPrice + gap2 + flagR, titleY - 2, flagR, flagImg, a);
  ctx.restore();

  // HERO PRICE ROW: [Massive Metallic White Number] [Silver Unit]
  const priceY = 562;
  ctx.save();
  let pFontSize = priceNum.length > 10 ? 104 : (priceNum.length > 8 ? 124 : 144);
  ctx.font = `900 ${pFontSize}px Inter, Vazirmatn, sans-serif`;
  ctx.direction = 'ltr';
  const pNumW = ctx.measureText(priceNum).width;
  ctx.font = '800 50px Vazirmatn, Tahoma, sans-serif';
  ctx.direction = 'rtl';
  const pUnitW = priceUnit ? ctx.measureText(priceUnit).width : 0;
  const pGap = priceUnit ? 28 : 0;
  const pLeft = (W - (pNumW + pGap + pUnitW)) / 2;

  ctx.direction = 'ltr';
  ctx.font = `900 ${pFontSize}px Inter, Vazirmatn, sans-serif`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const pGrad = ctx.createLinearGradient(0, priceY - pFontSize * 0.5, 0, priceY + pFontSize * 0.5);
  pGrad.addColorStop(0, '#FFFFFF');
  pGrad.addColorStop(0.75, '#F2F5F8');
  pGrad.addColorStop(1, '#CBD2DA');
  ctx.fillStyle = pGrad;
  ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
  ctx.shadowBlur = 20;
  ctx.fillText(priceNum, pLeft, priceY);

  if (priceUnit) {
    ctx.shadowColor = 'transparent';
    ctx.direction = 'rtl';
    ctx.font = '800 50px Vazirmatn, Tahoma, sans-serif';
    ctx.fillStyle = '#B8BFC8';
    ctx.fillText(priceUnit, pLeft + pNumW + pGap, priceY + 16);
  }
  ctx.restore();

  // CENTERED DARK GLASS CHANGE PILL: ▲ +X.XX%  |  +XXX
  const pillY = 674, pillH = 92;
  const pillContent = absStr ? `${isUp ? '▲' : '▼'}  ${pctStr}   |   ${absStr}` : `${isUp ? '▲' : '▼'}  ${pctStr}`;

  ctx.save();
  ctx.font = '800 40px Inter, Vazirmatn, sans-serif';
  ctx.direction = 'ltr';
  const measuredW = ctx.measureText(pillContent).width;
  const cPillW = Math.min(W - 120, Math.max(390, measuredW + 116));
  const cPillX = (W - cPillW) / 2;

  const cpBg = ctx.createLinearGradient(0, pillY, 0, pillY + pillH);
  cpBg.addColorStop(0, 'rgba(26, 31, 38, 0.96)');
  cpBg.addColorStop(1, 'rgba(13, 16, 20, 0.96)');
  ctx.fillStyle = cpBg;
  shareRoundRect(ctx, cPillX, pillY, cPillW, pillH, pillH / 2);
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.2)';
  ctx.lineWidth = 2.4;
  ctx.stroke();

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = accent;
  ctx.fillText(pillContent, W / 2, pillY + pillH / 2 + 2);
  ctx.restore();

  // MOODY LAYERED BANKNOTE / BULLION / TOKEN PROP PEEKING BEHIND UPPER-RIGHT CORNER
  drawCardBackdropProp(ctx, W, H, a, false);

  // SIGNATURE TILTED FLOATING GOLD-BORDERED CARD
  const cardW = 876, cardH = 548;
  ctx.save();
  ctx.translate(W / 2 - 8, 1114);
  ctx.rotate(-0.072);
  ctx.translate(-cardW / 2, -cardH / 2);

  drawTiltedGoldCardFrame(ctx, cardW, cardH);

  // Inner left identity block (Name, Symbol, Flag)
  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#FFFFFF';
  const innerNameText = displayName.slice(0, 20);
  ctx.font = `900 ${innerNameText.length > 15 ? 34 : 42}px Vazirmatn, Tahoma, sans-serif`;
  const innerNameW = ctx.measureText(innerNameText).width;
  ctx.fillText(innerNameText, 54, 98);
  ctx.direction = 'ltr';
  ctx.fillStyle = '#9BA3AE';
  ctx.font = '700 28px Inter, Vazirmatn, sans-serif';
  const innerSymW = ctx.measureText(displaySym).width;
  ctx.fillText(displaySym, 54, 142);
  drawShareCircularBadge(ctx, Math.min(cardW - 84, 54 + Math.max(innerNameW, innerSymW) + 54), 108, 36, flagImg, a);
  ctx.restore();

  // Inner left bold price + unit
  ctx.save();
  ctx.direction = 'ltr';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#FFFFFF';
  let innerPriceFont = priceNum.length > 10 ? 48 : (priceNum.length > 8 ? 52 : 62);
  ctx.font = `900 ${innerPriceFont}px Inter, Vazirmatn, sans-serif`;
  let innerPriceW = ctx.measureText(priceNum).width;
  if (innerPriceW > 320) {
    innerPriceFont = Math.max(40, Math.floor(innerPriceFont * (320 / innerPriceW)));
    ctx.font = `900 ${innerPriceFont}px Inter, Vazirmatn, sans-serif`;
    innerPriceW = ctx.measureText(priceNum).width;
  }
  ctx.fillText(priceNum, 54, 248);
  if (priceUnit) {
    ctx.direction = 'rtl';
    ctx.fillStyle = '#9BA3AE';
    ctx.font = '700 30px Vazirmatn, Tahoma, sans-serif';
    ctx.fillText(priceUnit, 54, 300);
  }
  ctx.restore();

  // Inner left soft tinted % badge pill
  ctx.save();
  const ibW = 192, ibH = 66, ibX = 54, ibY = 348;
  ctx.fillStyle = isUp ? 'rgba(14, 203, 129, 0.16)' : 'rgba(246, 70, 93, 0.16)';
  shareRoundRect(ctx, ibX, ibY, ibW, ibH, ibH / 2);
  ctx.fill();
  ctx.strokeStyle = isUp ? 'rgba(14, 203, 129, 0.5)' : 'rgba(246, 70, 93, 0.5)';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.direction = 'ltr';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = accent;
  ctx.font = '900 30px Inter, Vazirmatn, sans-serif';
  ctx.fillText(pctStr, ibX + ibW / 2, ibY + ibH / 2 + 1);
  ctx.restore();

  const chartStartX = Math.max(304, Math.min(416, Math.round(54 + innerPriceW + 26)));
  drawMonotoneCanvasChart(
    ctx,
    pts,
    { x: chartStartX, y: 156, w: cardW - chartStartX - 44, h: cardH - 210 },
    accent,
    false,
    null,
    true
  );

  ctx.restore();

  drawRisingGoldArrow(ctx, W / 2 + 394, 1368, 0.98);
  drawShareRefFooter(ctx, W, H, `رصد لحظه‌ای · بازه ${rangeLabel}`);

  return canvas;
}

function buildPortfolioShareCanvas({ showAmount = true, style = 'obsidian' } = {}) {
  const data = collectPortfolioShareData(showAmount);
  if (style === 'editorial') return buildEditorialPortfolioShareCanvas(showAmount, data);
  if (style === 'terminal') return buildTerminalPortfolioShareCanvas(showAmount, data);

  const W = 1080, H = 1920;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  const accent = data.isUp ? '#0ECB81' : '#F6465D';
  const { val, isUp, rangeLabel, unitFactor, unitLbl, pctStr, profitSummary, pts, items, tot, customMap } = data;

  drawReferenceBackdrop(ctx, W, H, accent);
  drawShareRefHeader(ctx, W, 'عملکرد لحظه‌ای سبد سرمایه');

  // Hero Headline
  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '900 68px Vazirmatn, Tahoma, sans-serif';
  const wA = ctx.measureText('بازدهی ').width;
  const wB = ctx.measureText('سبد سرمایه من').width;
  const hlLeft = (W - (wA + wB)) / 2;
  ctx.textAlign = 'left';
  ctx.fillStyle = '#FCD535';
  ctx.fillText('سبد سرمایه من', hlLeft, 384);
  ctx.fillStyle = '#FFFFFF';
  ctx.fillText('بازدهی ', hlLeft + wB, 384);
  ctx.restore();

  // Giant Glowing ROI Percentage
  ctx.save();
  ctx.direction = 'ltr';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = accent;
  ctx.font = '900 138px Inter, Vazirmatn, sans-serif';
  ctx.shadowColor = accent;
  ctx.shadowBlur = 32;
  ctx.fillText(pctStr, W / 2, 540);
  ctx.restore();

  // Centered Dark Glass Pill (Profit amount or privacy badge)
  ctx.save();
  ctx.direction = 'rtl';
  ctx.font = '800 35px Vazirmatn, Tahoma, sans-serif';
  const cpW = Math.min(W - 120, Math.max(480, ctx.measureText(profitSummary).width + 100));
  const cpH = 88, cpX = (W - cpW) / 2, cpY = 650;
  const cpBg = ctx.createLinearGradient(0, cpY, 0, cpY + cpH);
  cpBg.addColorStop(0, 'rgba(26, 31, 38, 0.96)');
  cpBg.addColorStop(1, 'rgba(13, 16, 20, 0.96)');
  ctx.fillStyle = cpBg;
  shareRoundRect(ctx, cpX, cpY, cpW, cpH, cpH / 2);
  ctx.fill();
  ctx.strokeStyle = showAmount ? (isUp ? 'rgba(14, 203, 129, 0.48)' : 'rgba(246, 70, 93, 0.48)') : 'rgba(255, 255, 255, 0.2)';
  ctx.lineWidth = 2.4;
  ctx.stroke();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = showAmount ? '#FFFFFF' : '#B8BFC8';
  ctx.fillText(profitSummary, W / 2, cpY + cpH / 2 + 2);
  ctx.restore();

  // Stacked dark frosted card peeking behind upper-right corner
  drawCardBackdropProp(ctx, W, H, null, true);

  // SIGNATURE TILTED GOLD-BORDERED PORTFOLIO CARD
  const cardW = 876, cardH = 636;
  ctx.save();
  ctx.translate(W / 2 - 8, 1114);
  ctx.rotate(-0.068);
  ctx.translate(-cardW / 2, -cardH / 2);

  drawTiltedGoldCardFrame(ctx, cardW, cardH);

  // Inner header
  ctx.save();
  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.fillStyle = '#FFFFFF';
  ctx.font = '900 34px Vazirmatn, Tahoma, sans-serif';
  ctx.fillText('روند و ترکیب دارایی‌ها', cardW - 48, 72);
  if (showAmount && val > 0) {
    ctx.fillStyle = '#9BA3AE';
    ctx.font = '700 24px Vazirmatn, Tahoma, sans-serif';
    ctx.fillText(`ارزش کل: ${fmt.format(Math.round(val / unitFactor))} ${unitLbl}`, cardW - 48, 114);
  }
  ctx.fillStyle = 'rgba(252, 213, 53, 0.16)';
  shareRoundRect(ctx, 48, 44, 148, 52, 26);
  ctx.fill();
  ctx.strokeStyle = 'rgba(252, 213, 53, 0.48)';
  ctx.lineWidth = 1.8;
  ctx.stroke();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#FCD535';
  ctx.font = '800 24px Vazirmatn, Tahoma, sans-serif';
  ctx.fillText(rangeLabel, 122, 71);
  ctx.restore();

  drawMonotoneCanvasChart(
    ctx,
    pts,
    { x: 48, y: 136, w: cardW - 96, h: 214 },
    accent,
    false,
    null,
    true
  );

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.10)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(48, 368);
  ctx.lineTo(cardW - 48, 368);
  ctx.stroke();

  if (items.length) {
    const barX = 48, barY = 396, barW = cardW - 96, barH = 26;
    ctx.save();
    shareRoundRect(ctx, barX, barY, barW, barH, 13);
    ctx.clip();
    let curX = barX;
    items.forEach((it, idx) => {
      const segW = Math.max(4, (it.val / tot) * barW);
      ctx.fillStyle = resolveAllocationColor(it.a.id, idx, customMap);
      ctx.fillRect(curX, barY, segW + 1, barH);
      curX += segW;
    });
    ctx.restore();

    items.slice(0, 4).forEach((it, idx) => {
      const col = resolveAllocationColor(it.a.id, idx, customMap);
      const colIdx = idx % 2;
      const rowIdx = Math.floor(idx / 2);
      const colW = (cardW - 128) / 2;
      const cellRight = cardW - 48 - colIdx * (colW + 32);
      const cellLeft = cellRight - colW;
      const rowY = 468 + rowIdx * 66;

      ctx.fillStyle = col;
      shareRoundRect(ctx, cellRight - 22, rowY - 11, 22, 22, 7);
      ctx.fill();

      ctx.save();
      ctx.direction = 'rtl';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#EAECEF';
      ctx.font = '800 26px Vazirmatn, Tahoma, sans-serif';
      ctx.fillText(String(it.a.name || it.a.id).slice(0, 14), cellRight - 36, rowY + 1);

      ctx.direction = 'ltr';
      ctx.textAlign = 'left';
      ctx.fillStyle = '#FCD535';
      ctx.font = '900 26px Inter, Vazirmatn, sans-serif';
      ctx.fillText(`${((it.val / tot) * 100).toFixed(1)}%`, cellLeft, rowY + 1);
      ctx.restore();
    });
  } else {
    ctx.save();
    ctx.direction = 'rtl';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#94A3B8';
    ctx.font = '700 26px Vazirmatn, Tahoma, sans-serif';
    ctx.fillText('هنوز دارایی فعالی ثبت نشده است', cardW / 2, 500);
    ctx.restore();
  }

  ctx.restore();

  drawRisingGoldArrow(ctx, W / 2 + 416, 1456, 0.88);
  drawShareRefFooter(ctx, W, H, `سبد شخصی · بازه ${rangeLabel}`);

  return canvas;
}

function openShareCardModal({ title, filename, renderCanvas, preloadImage, shareText, hasPrivacyToggle = false }) {
  let showAmount = !state.privacy;
  let selectedStyle = 'obsidian';
  let lastCanvas = null;
  let lastDataUrl = '';
  let loadedImg = null;
  let closed = false;

  const styleButtonsHtml = SHARE_CARD_STYLES.map(st =>
    `<button type="button" class="share-style-tab ${st.id === selectedStyle ? 'active' : ''}" data-style="${st.id}">${escapeHtml(st.label)}</button>`
  ).join('');

  openModal(title, `
    <div class="share-modal-body">
      <div class="share-card-frame">
        <img id="shareCardPreviewImg" alt="${escapeHtml(title)}" />
      </div>
      <div class="share-style-tabs" id="shareStyleSelector" role="tablist" aria-label="انتخاب طرح استوری">
        ${styleButtonsHtml}
      </div>
      ${hasPrivacyToggle ? `
        <div class="share-toggle-row">
          <span>نمایش مبالغ روی تصویر</span>
          <button type="button" class="switch ${showAmount ? 'on' : ''}" id="sharePrivacySwitch" aria-label="نمایش یا مخفی کردن مبالغ"></button>
        </div>
      ` : ''}
      <div class="share-modal-actions">
        <button type="button" class="btn btn-lime" id="shareNativeBtn">اشتراک‌گذاری</button>
        <button type="button" class="btn btn-soft" id="shareDownloadBtn">دانلود تصویر</button>
      </div>
    </div>
  `);

  const redraw = () => {
    if (closed) return;
    lastCanvas = renderCanvas({ showAmount, flagImg: loadedImg, style: selectedStyle });
    lastDataUrl = lastCanvas.toDataURL('image/png');
    const img = $('#shareCardPreviewImg');
    if (img) img.src = lastDataUrl;
  };
  redraw();

  if (typeof preloadImage === 'function') {
    preloadImage().then(img => {
      if (!document.body.contains($('#shareCardPreviewImg'))) {
        closed = true;
        return;
      }
      if (img) {
        loadedImg = img;
        redraw();
      }
    }).catch(() => {});
  }

  const styleWrap = $('#shareStyleSelector');
  if (styleWrap) {
    styleWrap.querySelectorAll('.share-style-tab').forEach(btn => {
      btn.onclick = () => {
        const nextStyle = btn.getAttribute('data-style') || 'obsidian';
        if (nextStyle === selectedStyle) return;
        selectedStyle = nextStyle;
        styleWrap.querySelectorAll('.share-style-tab').forEach(b => {
          b.classList.toggle('active', b === btn);
        });
        redraw();
      };
    });
  }

  const sw = $('#sharePrivacySwitch');
  if (sw) {
    sw.onclick = () => {
      showAmount = !showAmount;
      sw.classList.toggle('on', showAmount);
      redraw();
    };
  }

  const resolveFilename = () => filename.replace(/\.png$/i, `-${selectedStyle}.png`);

  const triggerDownload = () => {
    if (!lastDataUrl) return;
    const link = document.createElement('a');
    link.href = lastDataUrl;
    link.download = resolveFilename();
    document.body.appendChild(link);
    link.click();
    link.remove();
    toast('تصویر ذخیره شد');
  };

  if ($('#shareDownloadBtn')) $('#shareDownloadBtn').onclick = triggerDownload;
  if ($('#shareNativeBtn')) {
    $('#shareNativeBtn').onclick = async () => {
      if (!lastCanvas) return;
      try {
        const blob = await new Promise(resolve => lastCanvas.toBlob(resolve, 'image/png'));
        if (blob && typeof File === 'function' && navigator.share) {
          const file = new File([blob], resolveFilename(), { type: 'image/png' });
          if (!navigator.canShare || navigator.canShare({ files: [file] })) {
            await navigator.share({
              files: [file],
              title: title,
              text: shareText || 'مالِت | Malet'
            });
            return;
          }
        }
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
      triggerDownload();
    };
  }
}

function openAssetShareCard(a) {
  if (!a) return;
  const safeId = String(a.id || 'asset').replace(/[^a-zA-Z0-9_-]/g, '');
  openShareCardModal({
    title: `استوری ${a.name || a.symbol || ''}`,
    filename: `malet-${safeId}.png`,
    preloadImage: () => loadShareAssetImage(a),
    renderCanvas: ({ flagImg, style }) => buildAssetShareCanvas(a, flagImg, style),
    shareText: `${a.name || a.symbol} در مالِت | Malet`,
    hasPrivacyToggle: false
  });
}

function openPortfolioShareCard() {
  if (!state.holdings.length) {
    toast('ابتدا حداقل یک معامله در اموالت ثبت کن');
    return;
  }
  openShareCardModal({
    title: 'اشتراک‌گذاری عملکرد سبد',
    filename: 'malet-portfolio.png',
    renderCanvas: ({ showAmount, style }) => buildPortfolioShareCanvas({ showAmount, style }),
    shareText: 'عملکرد سبد سرمایه من در مالِت | Malet',
    hasPrivacyToggle: true
  });
}

