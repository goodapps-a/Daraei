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
function renderAllocation(target){if(!state.holdings.length){target.innerHTML=`<div class="empty" style="grid-column:1/-1"><b>هنوز خریدی ثبت نکردی</b><p style="margin:6px 0 0;line-height:1.7">بعد از ثبت خرید، ترکیب دارایی‌ها به شکل نمودار دایره‌ای نمایش داده می‌شود.</p><div style="margin-top:12px"><button class="btn btn-lime" data-open-buy="1">＋ ثبت خرید</button></div></div>`;return}const rows=safeLedger().positions.map(h=>({a:asset(h.assetId),val:currentValue(h)})).filter(x=>x.val>0);const byAsset=new Map();rows.forEach(x=>byAsset.set(x.a.id,{a:x.a,val:(byAsset.get(x.a.id)?.val||0)+x.val}));const items=[...byAsset.values()].sort((a,b)=>b.val-a.val);const total=items.reduce((sum,x)=>sum+x.val,0);const palette=['#F5B921','#2F6F9F','#1F9E78','#D96B52','#6B63B5','#3B9AB2','#C48B5C','#8E6C9E','#6A9A73','#7D8B99'];let at=0;const stops=items.map((x,i)=>{const from=at;at+=x.val/total*100;return `${palette[i%palette.length]} ${from.toFixed(2)}% ${at.toFixed(2)}%`}).join(',');target.innerHTML=`<div class="allocation-donut-wrap"><div class="allocation-donut" role="img" aria-label="نمودار دایره‌ای ترکیب سبد" style="background:conic-gradient(${stops})"></div><div class="donut-center"><span>ارزش سبد</span><b>${fmt.format(items.length)} دارایی</b></div></div><div class="allocation-legend">${items.map((x,i)=>`<div class="allocation-legend-row"><span class="swatch" style="background:${palette[i%palette.length]}"></span><span>${escapeHtml(x.a.name)}</span><strong>${fmt.format(x.val/total*100)}٪</strong></div>`).join('')}</div>`}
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
            <span class="holding-qty-text" style="text-align:right;${t.isCrypto ? 'direction:ltr' : 'direction:rtl'}">${escapeHtml(t.sub)} · ${isAbove ? 'هدف: بالاتر از قیمت' : 'هدف: پایین‌تر از قیمت'}</span>
          </div>
          <div class="holding-desktop-sub">
            <span>شرط: قیمت ${isAbove ? 'بالاتر رود' : 'پایین‌تر آید'}</span> · 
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
  if ($('#portfolioPL')) {
    if (missing) {
      $('#portfolioPL').textContent = 'نامشخص';
      $('#portfolioPL').style.color = 'var(--muted)';
    } else {
      const sign = p > 0 ? '+' : (p < 0 ? '−' : '');
      $('#portfolioPL').innerHTML = `${sign}${formatPortfolioMoney(Math.abs(p), pUnit)}`;
      $('#portfolioPL').style.color = p >= 0 ? 'var(--green)' : 'var(--red)';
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
}
