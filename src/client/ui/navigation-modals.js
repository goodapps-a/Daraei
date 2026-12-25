// @module ui/navigation-modals — Top-level renderAll, page routing, modal lifecycle, drag-to-scroll, asset picker, buy/alert/detail modals, watchlist toggle
function renderAll() {
  renderHome();
  renderMarket();
  renderPortfolio();
  setupDragToScroll();
  queueMicrotask(hydrateSparks);
  queueMicrotask(() => { updateSummary(); updateTrust(); });
  if ($('#themeSelect')) $('#themeSelect').value = state.theme;
  if ($('#unitSelect')) $('#unitSelect').value = state.unit;
  if ($('#privacySwitch')) $('#privacySwitch').classList.toggle('on', state.privacy);
  const isDark = state.theme === 'dark';
  const bgCol = isDark ? '#0B0E11' : '#FAFAFA';
  document.documentElement.dataset.theme = state.theme;
  document.documentElement.style.colorScheme = isDark ? 'dark' : 'light';
  document.documentElement.style.backgroundColor = bgCol;
  if (document.body) {
    document.body.style.backgroundColor = bgCol;
    document.body.style.colorScheme = isDark ? 'dark' : 'light';
  }
  if ($('#themeBtn')) $('#themeBtn').innerHTML = isDark ? SUN_SVG : MOON_SVG;
  const cm = $('#colorSchemeMeta') || $('meta[name=color-scheme]');
  if (cm) cm.setAttribute('content', isDark ? 'dark' : 'light');
  const prevTc = $('#themeColorMeta') || $('meta[name=theme-color]');
  if (!prevTc || prevTc.getAttribute('content') !== bgCol) {
    if (prevTc && prevTc.parentNode) prevTc.parentNode.removeChild(prevTc);
    const freshTc = document.createElement('meta');
    freshTc.name = 'theme-color';
    freshTc.id = 'themeColorMeta';
    freshTc.content = bgCol;
    document.head.appendChild(freshTc);
  }
  const am = $('#appleStatusMeta') || $('meta[name=apple-mobile-web-app-status-bar-style]');
  if (am) am.content = isDark ? 'black-translucent' : 'default';
  document.body.classList.toggle('hide-value', state.privacy);
  const loginBtn = $('#loginBtn');
  if (loginBtn) {
    if (state.user && state.user.remote) {
      loginBtn.classList.add('user-avatar-btn');
      loginBtn.innerHTML = `<svg width="20" height="20" viewBox="0 0 24 24" fill="#0f172a" stroke="none" style="display:block;margin:auto;flex:none"><path d="M12 12c2.7 0 4.8-2.1 4.8-4.8S14.7 2.4 12 2.4 7.2 4.5 7.2 7.2 9.3 12 12 12zm0 2.4c-3.2 0-9.6 1.6-9.6 4.8v2.4h19.2v-2.4c0-3.2-6.4-4.8-9.6-4.8z"/></svg>`;
      loginBtn.title = state.user.name || 'پروفایل کاربری';
      loginBtn.setAttribute('aria-label', 'پروفایل ' + (state.user.name || 'کاربر'));
    } else {
      loginBtn.classList.remove('user-avatar-btn');
      loginBtn.textContent = 'ورود';
      loginBtn.title = 'ورود به حساب کاربری';
      loginBtn.setAttribute('aria-label', 'ورود به حساب');
    }
  }

  updateBroadcastBanner();
}

let backGuardActive = false, lastBackPressAt = 0;
function ensureBackGuard() {
  try {
    if (!history.state || !history.state.darayiGuard) {
      history.pushState({ darayiGuard: true }, '');
    }
    backGuardActive = true;
  } catch {}
}

function goto(page, opts = {}){
  const swipeDir = opts && (opts.swipeDir === 'left' || opts.swipeDir === 'right') ? opts.swipeDir : '';
  $$('.view').forEach(v => {
    const isTarget = v.id === page;
    v.classList.remove('swipe-from-left', 'swipe-from-right');
    v.classList.toggle('active', isTarget);
    if (isTarget) {
      v.removeAttribute('hidden');
      v.style.display = 'block';
      if (swipeDir) {
        const cls = swipeDir === 'left' ? 'swipe-from-left' : 'swipe-from-right';
        void v.offsetWidth;
        v.classList.add(cls);
        const clearCls = () => v.classList.remove('swipe-from-left', 'swipe-from-right');
        v.addEventListener('animationend', clearCls, { once: true });
        setTimeout(clearCls, 340);
      }
    } else {
      v.style.display = 'none';
    }
  });
  $$('.bottom-nav button').forEach(b => b.classList.toggle('active', b.dataset.page === page));
  const curScrollY = window.scrollY || document.documentElement.scrollTop || 0;
  if (curScrollY > 4) {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  if (page !== 'home') ensureBackGuard();
  if (page === 'home') fitHero();
  if (page === 'market') renderMarket();
  if (page === 'portfolio') renderPortfolio();
  if (page === 'admin') renderAdmin();
  hydrateSparks();
  updateTrust();
  setupDragToScroll();
}

let activeDetailId = null, modalCleanup = null;
let modalClosingTimer=0;
function openModal(title,html,onClose=null){if(modalClosingTimer){clearTimeout(modalClosingTimer);modalClosingTimer=0;}if(typeof modalCleanup==='function'){try{modalCleanup()}catch{}}modalCleanup=typeof onClose==='function'?onClose:null;activeDetailId=null;const modalEl=document.querySelector('#modalBackdrop .modal');if(modalEl){modalEl.removeAttribute('data-sheet-state');modalEl.classList.remove('is-sheet-dragging','is-sheet-closing');modalEl.style.removeProperty('--sheet-h');modalEl.style.removeProperty('--sheet-radius');}$('#modalTitle').textContent=title;$('#modalBody').innerHTML=html;$('#modalBackdrop').classList.add('open');document.body.classList.add('modal-open');document.body.style.overflow='hidden';ensureBackGuard();if(!matchMedia('(pointer:coarse)').matches)setTimeout(()=>($('#assetSearch')||$('#modalBody input, #modalBody select'))?.focus(),60)}
function askConfirm(msg,yes){openModal('تأیید',`<p style="margin:0 0 4px">${escapeHtml(msg)}</p><div class="form-actions"><button class="btn btn-danger" type="button" id="cYes">بله، حذف شود</button><button class="btn btn-soft" type="button" id="cNo">انصراف</button></div>`);$('#cNo').onclick=closeModal;$('#cYes').onclick=()=>{closeModal();yes()}}
function clearStickyCardFocus(){try{const ae=document.activeElement;if(ae&&typeof ae.blur==='function'&&ae!==document.body&&ae!==document.documentElement)ae.blur();}catch{}}
function closeModal(opts=null){if(modalClosingTimer){clearTimeout(modalClosingTimer);modalClosingTimer=0;}const cb=modalCleanup;modalCleanup=null;if(typeof cb==='function'){try{cb(opts)}catch{}}activeDetailId=null;const modalEl=document.querySelector('#modalBackdrop .modal');if(modalEl){modalEl.removeAttribute('data-sheet-state');modalEl.classList.remove('is-sheet-dragging','is-sheet-closing');modalEl.style.removeProperty('--sheet-h');modalEl.style.removeProperty('--sheet-radius');}$('#modalBackdrop').classList.remove('open');document.body.classList.remove('modal-open');document.body.style.overflow='';clearStickyCardFocus();}
function closeModalAnimated(opts=null){const modalEl=document.querySelector('#modalBackdrop .modal');if(!modalEl||!modalEl.querySelector('.detail-v2')){closeModal(opts);return;}if(modalClosingTimer)return;modalEl.classList.remove('is-sheet-dragging');modalEl.classList.add('is-sheet-closing');modalClosingTimer=setTimeout(()=>{modalClosingTimer=0;modalEl.classList.remove('is-sheet-closing');closeModal(opts);},220);}

function setupDragToScroll() {
  document.querySelectorAll('.market-strip, #winners, #losers, .admin-tabs').forEach(el => {
    if (el.dataset.dragWired) return;
    el.dataset.dragWired = '1';
    let isDown = false, startX = 0, lastX = 0, hasDragged = false;
    let velocity = 0, animId = 0, lastTime = 0;

    // Desktop mouse drag
    el.addEventListener('mousedown', e => {
      if (e.button !== 0) return;
      isDown = true;
      hasDragged = false;
      startX = e.clientX;
      lastX = e.clientX;
      lastTime = performance.now();
      velocity = 0;
      cancelAnimationFrame(animId);
      el.style.cursor = 'grabbing';
      el.style.userSelect = 'none';
    });

    window.addEventListener('mousemove', e => {
      if (!isDown) return;
      const dx = e.clientX - lastX;
      const now = performance.now();
      const dt = Math.max(1, now - lastTime);
      velocity = (e.clientX - lastX) / dt;
      lastX = e.clientX;
      lastTime = now;
      if (Math.abs(e.clientX - startX) > 5) hasDragged = true;

      const prev = el.scrollLeft;
      el.scrollLeft -= dx;
      if (el.scrollLeft === prev && dx !== 0) el.scrollLeft += dx;
    });

    const finishDrag = () => {
      if (!isDown) return;
      isDown = false;
      el.style.cursor = '';
      el.style.removeProperty('user-select');
      if (Math.abs(velocity) > 0.15) {
        let v = velocity * 14;
        const coast = () => {
          v *= 0.92;
          if (Math.abs(v) > 0.5) {
            el.scrollLeft -= v;
            animId = requestAnimationFrame(coast);
          }
        };
        coast();
      }
    };
    window.addEventListener('mouseup', finishDrag);

    // Mobile touch handling: 100% native smooth scroll, prevent accidental card/tab click when swiping
    let touchStartX = 0, touchStartY = 0, touchMoved = false, touchResetTimer = 0;
    el.addEventListener('touchstart', e => {
      if (e.touches.length === 1) {
        touchStartX = e.touches[0].clientX;
        touchStartY = e.touches[0].clientY;
        touchMoved = false;
        clearTimeout(touchResetTimer);
      }
    }, { passive: true });

    el.addEventListener('touchmove', e => {
      if (e.touches.length === 1) {
        const dx = e.touches[0].clientX - touchStartX;
        const dy = e.touches[0].clientY - touchStartY;
        if (Math.abs(dx) > 8 || Math.abs(dy) > 8) {
          touchMoved = true;
        }
      }
    }, { passive: true });

    el.addEventListener('touchend', () => {
      if (touchMoved) {
        clearTimeout(touchResetTimer);
        touchResetTimer = setTimeout(() => { touchMoved = false; }, 250);
      }
    }, { passive: true });

    el.addEventListener('click', e => {
      if (hasDragged || touchMoved) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);

    el.addEventListener('wheel', e => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        el.scrollLeft += e.deltaY;
      }
    }, { passive: true });
  });
}

let pageSwipeWired = false;
function setupPageSwipeNavigation() {
  if (pageSwipeWired) return;
  pageSwipeWired = true;
  // RTL visual order in bottom-nav: market (right) -> home (center) -> portfolio (left)
  const SWIPE_PAGES = ['market', 'home', 'portfolio'];
  const BLOCK_SELECTOR = '.modal-backdrop.open,.chart-scrub,.detail-chart,.portfolio-history-chart,.hero-chart,[data-chart],.market-strip,#winners,#losers,.filter-row,.admin-tabs,.bottom-nav,input,select,textarea,button,a,label';
  const MIN_DX = 34;
  const RATIO = 1.12;
  const FLICK_MS = 260;
  const FLICK_MIN_DX = 22;
  let active = false, startX = 0, startY = 0, startTime = 0, isMouse = false, suppressClick = false;

  const currentPageIndex = () => {
    const activeView = document.querySelector('.view.active');
    if (!activeView) return -1;
    return SWIPE_PAGES.indexOf(activeView.id);
  };
  const isBlockedTarget = target => {
    if (!target || typeof target.closest !== 'function') return true;
    if (document.body.classList.contains('modal-open') || document.body.classList.contains('is-reordering')) return true;
    if (target.closest(BLOCK_SELECTOR)) return true;
    let node = target;
    while (node && node !== document.body && node !== document.documentElement) {
      if (node.scrollWidth > node.clientWidth + 6) {
        const ox = getComputedStyle(node).overflowX;
        if (ox === 'auto' || ox === 'scroll') return true;
      }
      node = node.parentElement;
    }
    return false;
  };
  const finishSwipe = (dx, dy) => {
    if (!active) return;
    active = false;
    const dt = performance.now() - startTime;
    if (isMouse) {
      try {
        const sel = window.getSelection?.();
        if (sel && sel.toString().length > 0) return;
      } catch {}
    }
    const absDx = Math.abs(dx);
    const absDy = Math.abs(dy);
    const isStandardSwipe = absDx >= MIN_DX && absDx > absDy * RATIO;
    const isQuickFlick = dt <= FLICK_MS && absDx >= FLICK_MIN_DX && absDx > absDy;
    if (!isStandardSwipe && !isQuickFlick) return;
    const idx = currentPageIndex();
    if (idx < 0) return;
    // In RTL: dragging right (dx > 0) pulls content rightward to reveal page on the left (idx + 1)
    // Dragging left (dx < 0) pulls content leftward to reveal page on the right (idx - 1)
    const nextIdx = dx > 0 ? idx + 1 : idx - 1;
    if (nextIdx < 0 || nextIdx >= SWIPE_PAGES.length) return;
    const swipeDir = dx > 0 ? 'left' : 'right';
    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 220);
    goto(SWIPE_PAGES[nextIdx], { swipeDir });
  };

  window.addEventListener('touchstart', e => {
    if (e.touches.length !== 1 || currentPageIndex() < 0 || isBlockedTarget(e.target)) {
      active = false;
      return;
    }
    active = true;
    isMouse = false;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    startTime = performance.now();
  }, { passive: true });
  window.addEventListener('touchend', e => {
    if (!active || isMouse || !e.changedTouches.length) return;
    const t = e.changedTouches[0];
    finishSwipe(t.clientX - startX, t.clientY - startY);
  }, { passive: true });
  window.addEventListener('touchcancel', () => { active = false; }, { passive: true });

  window.addEventListener('mousedown', e => {
    if (e.button !== 0 || currentPageIndex() < 0 || isBlockedTarget(e.target)) {
      active = false;
      return;
    }
    active = true;
    isMouse = true;
    startX = e.clientX;
    startY = e.clientY;
    startTime = performance.now();
  });
  window.addEventListener('mouseup', e => {
    if (!active || !isMouse) return;
    finishSwipe(e.clientX - startX, e.clientY - startY);
  });
  window.addEventListener('click', e => {
    if (suppressClick) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
}
function renderAssetPickerRow(a, selectedId) {
  const t = assetTitles(a);
  return `<button type="button" class="asset-option" role="radio" aria-checked="${a.id===selectedId}" data-pick-asset="${escapeHtml(a.id)}">${assetIcon(a,{loading:'lazy'})}<span class="option-copy" style="text-align:right;${t.isCrypto?'direction:ltr':'direction:rtl'}"><strong style="text-align:right;${t.isCrypto?'direction:ltr;font-weight:900':'direction:rtl'}">${escapeHtml(t.title)}</strong><small style="text-align:right;${t.isCrypto?'direction:ltr':'direction:rtl'}">${escapeHtml(t.sub)}</small></span><span class="radio-dot"></span></button>`;
}
function assetPicker(selected='gold18',hid='buyAsset'){
  const sorted=sortAssetsStandard(assets);
  const initial=sorted.slice(0,PICKER_BATCH_SIZE);
  if(selected&&!initial.some(a=>a.id===selected)){
    const selObj=sorted.find(a=>a.id===selected);
    if(selObj)initial.push(selObj);
  }
  return `<div class="asset-picker"><input id="assetSearch" class="asset-picker-search" type="search" placeholder="جست‌وجوی ارز، طلا یا رمزارز…" autocomplete="off" aria-label="جست‌وجوی دارایی"><div class="filter-row picker-cat-row" id="assetPickerCats" role="tablist" aria-label="دسته‌بندی دارایی"><button type="button" class="filter active" data-ap-cat="all">همه</button><button type="button" class="filter" data-ap-cat="currency">ارز</button><button type="button" class="filter" data-ap-cat="crypto">ارز دیجیتال</button><button type="button" class="filter" data-ap-cat="gold_coin">طلا و سکه</button><button type="button" class="filter" data-ap-cat="metal">فلز</button><button type="button" class="filter" data-ap-cat="energy">انرژی</button><button type="button" class="filter" data-ap-cat="index">شاخص</button><button type="button" class="filter" data-ap-cat="other">متفرقه</button></div><div class="asset-picker-list" id="assetPickerList" role="radiogroup" aria-label="انتخاب دارایی">${initial.map(a=>renderAssetPickerRow(a,selected)).join('')}</div><input id="${escapeHtml(hid)}" type="hidden" value="${escapeHtml(selected)}"></div>`;
}
function wireAssetPicker(){
  const search=$('#assetSearch'),list=$('#assetPickerList'),cats=$('#assetPickerCats');
  if(!search||!list)return;
  const sorted=sortAssetsStandard(assets);
  const searchEntries=sorted.map(a=>({a,s:pickerSearchKey(a)}));
  const getHiddenVal=()=>list.closest('.asset-picker')?.querySelector('input[type=hidden]')?.value||'';
  let currentCat='all';
  let filtered=sorted;
  let renderedIds=new Set([...list.querySelectorAll('[data-pick-asset]')].map(el=>el.dataset.pickAsset));
  let cursor=0;
  const appendBatch=()=>{
    const selId=getHiddenVal();
    const out=[];
    while(cursor<filtered.length&&out.length<PICKER_BATCH_SIZE){
      const a=filtered[cursor++];
      if(renderedIds.has(a.id))continue;
      renderedIds.add(a.id);
      out.push(renderAssetPickerRow(a,selId));
    }
    if(out.length)list.insertAdjacentHTML('beforeend',out.join(''));
  };
  const applyFilter=()=>{
    const q=normFa(search.value.trim());
    const words=q.split(/\s+/).filter(Boolean);
    filtered=(words.length||currentCat!=='all')
      ? searchEntries.filter(e=>{
          const catOk=words.length?true:(currentCat==='all'||e.a.cat===currentCat||(currentCat==='gold_coin'&&(e.a.cat==='gold'||e.a.cat==='coin')));
          const qOk=!words.length||words.every(w=>e.s.includes(w));
          return catOk&&qOk;
        }).map(e=>e.a)
      : sorted;
    renderedIds=new Set();
    cursor=0;
    list.innerHTML='';
    list.scrollTop=0;
    if(!filtered.length){
      list.innerHTML='<div class="muted" style="font-size:11.5px;padding:12px;text-align:center">موردی یافت نشد</div>';
      return;
    }
    appendBatch();
  };
  list.addEventListener('scroll',()=>{
    if(cursor<filtered.length&&list.scrollTop+list.clientHeight>=list.scrollHeight-180)appendBatch();
  },{passive:true});
  search.addEventListener('input',applyFilter);
  cats?.addEventListener('click',e=>{
    const b=e.target.closest('[data-ap-cat]');
    if(!b)return;
    e.preventDefault();
    e.stopPropagation();
    currentCat=b.dataset.apCat||'all';
    $$('#assetPickerCats .filter').forEach(x=>x.classList.toggle('active',x===b));
    applyFilter();
  });
}
function buyForm(edit=null,presetId=null){
  const h=edit?state.holdings.find(x=>x.id===edit):null;
  const a=h?asset(h.assetId):null;
  let cur='IRT';
  let activeField='qty';
  let priceFromCurrent=false;
  let histReqToken=0;
  let histDayData=null;
  const usdRate=()=>asset('usd').price>0?asset('usd').price:0;
  const todayIso=new Date().toISOString().slice(0,10);
  const [todayJy,todayJm,todayJd]=parseIsoToJalali(todayIso);
  const initialIso=h?.date||todayIso;
  const [initJy,initJm,initJd]=parseIsoToJalali(initialIso);
  let selectedJy=initJy,selectedJm=initJm,selectedJd=initJd;
  let calViewJy=initJy,calViewJm=initJm;

  const defaultAssetId=h?.assetId||presetId||'usd';
  const initialAsset=a||asset(defaultAssetId)||asset('gold18')||assets[0];
  const resolvedAssetId=initialAsset?.id||defaultAssetId;
  const initialPriceVal=h?groupedValue(String(h.buyPrice)):'';
  const initialQtyVal=h&&h.qty!=null?String(h.qty):'';
  const initialFeeVal=h&&Number(h.fee)>0?groupedValue(String(h.fee)):'';

  const toFaDigits=str=>String(str??'').replace(/\d/g,d=>'۰۱۲۳۴۵۶۷۸۹'[Number(d)]);
  const formatBuyJalaliLabel=(jy,jm,jd)=>`${toFaDigits(jd)} ${JALALI_MONTHS[jm-1]||''} ${toFaDigits(jy)}`;
  const jalaliMonthDays=(jy,jm)=>jm<=6?31:(jm<=11?30:(([1,5,9,13,17,22,26,30].includes(((jy%33)+33)%33))?30:29));
  const jalaliFirstWeekday=(jy,jm)=>{
    const [gy,gm,gd]=jalaliToGregorian(jy,jm,1);
    return (new Date(gy,gm-1,gd).getDay()+1)%7; // 0 = شنبه .. 6 = جمعه
  };
  const assetPillLabel=item=>{
    if(!item)return '—';
    const t=assetTitles(item);
    if(t.isCrypto)return String(item.symbol||t.title||item.id).toUpperCase();
    if(item.cat==='fx'){
      const sym=String(item.symbol||'').toUpperCase();
      if(sym&&sym.length<=5)return sym;
    }
    return t.title;
  };
  const chevronSvg=`<svg class="buy-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>`;

  const yearMin=1390,yearMax=Math.max(1410,todayJy+2);
  const yearOptionsHtml=Array.from({length:yearMax-yearMin+1},(_,i)=>yearMax-i)
    .map(y=>`<option value="${y}">${toFaDigits(y)}</option>`).join('');

  const assetSelectorHtml=h?`
    <div class="buy-asset-btn is-locked" id="assetPickerBtn" aria-label="دارایی انتخاب‌شده">
      ${assetIcon(initialAsset,{loading:'eager'})}
      <span class="buy-asset-code" id="buyAssetCode">${escapeHtml(assetPillLabel(initialAsset))}</span>
    </div>
    <input id="buyAsset" type="hidden" value="${escapeHtml(resolvedAssetId)}">
  `:`
    <button type="button" class="buy-asset-btn" id="assetPickerBtn" aria-haspopup="dialog" aria-expanded="false" aria-label="انتخاب ارز یا دارایی">
      <span class="buy-asset-icon-slot" id="buyAssetIconSlot">${assetIcon(initialAsset,{loading:'eager'})}</span>
      <span class="buy-asset-code" id="buyAssetCode">${escapeHtml(assetPillLabel(initialAsset))}</span>
      ${chevronSvg}
    </button>
  `;

  const assetSheetHtml=h?'':`
    <div class="buy-sheet-overlay" id="buyAssetSheet" hidden role="dialog" aria-modal="true" aria-label="انتخاب ارز یا دارایی">
      <div class="buy-sheet-head">
        <h3>انتخاب دارایی</h3>
        <button type="button" class="buy-sheet-close" id="closeAssetSheet" aria-label="بستن لیست دارایی‌ها">✕</button>
      </div>
      <div class="buy-sheet-body">
        ${assetPicker(resolvedAssetId,'buyAsset')}
      </div>
    </div>
  `;

  const calendarSheetHtml=`
    <div class="buy-sheet-overlay" id="buyCalendarSheet" hidden role="dialog" aria-modal="true" aria-label="انتخاب تاریخ شمسی">
      <div class="buy-sheet-head">
        <h3>انتخاب تاریخ خرید</h3>
        <button type="button" class="buy-sheet-close" id="closeCalendarSheet" aria-label="بستن تقویم">✕</button>
      </div>
      <div class="jalali-cal-wrap">
        <div class="jalali-cal-nav">
          <button type="button" class="jalali-cal-arrow" id="calPrevMonth" aria-label="ماه قبل">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
          </button>
          <div class="jalali-cal-ym">
            <span id="calMonthLabel" class="jalali-cal-month-name"></span>
            <select id="calYearSelect" class="jalali-cal-year-select" aria-label="انتخاب سال شمسی">${yearOptionsHtml}</select>
          </div>
          <button type="button" class="jalali-cal-arrow" id="calNextMonth" aria-label="ماه بعد">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>
          </button>
        </div>
        <div class="jalali-cal-weekdays" aria-hidden="true">
          <span>ش</span><span>ی</span><span>د</span><span>س</span><span>چ</span><span>پ</span><span class="is-friday">ج</span>
        </div>
        <div class="jalali-cal-grid" id="calDaysGrid" role="grid" aria-label="روزهای ماه"></div>
        <div class="jalali-cal-foot">
          <button type="button" class="buy-sheet-pill" id="calTodayBtn">امروز (${escapeHtml(formatBuyJalaliLabel(todayJy,todayJm,todayJd))})</button>
        </div>
      </div>
    </div>
  `;

  const onEscSubSheet=e=>{
    if(e.key!=='Escape')return;
    const as=$('#buyAssetSheet'),cs=$('#buyCalendarSheet');
    if(as&&!as.hidden){e.preventDefault();e.stopImmediatePropagation();as.hidden=true;$('#assetPickerBtn')?.setAttribute('aria-expanded','false');return;}
    if(cs&&!cs.hidden){e.preventDefault();e.stopImmediatePropagation();cs.hidden=true;$('#buyDateTrigger')?.setAttribute('aria-expanded','false');}
  };
  window.addEventListener('keydown',onEscSubSheet,true);

  openModal(h?'ویرایش معامله':'خرید جدید',`
    <div id="buyForm" class="buy-v2">
      <input id="tradeSide" type="hidden" value="${h?.side||'buy'}">
      <input id="wallet" type="hidden" value="${escapeHtml(h?.wallet||'اصلی')}">
      <input id="toWallet" type="hidden" value="${escapeHtml(h?.toWallet||'')}">
      <input id="buyDate" type="hidden" value="${escapeHtml(initialIso)}">

      <div class="buy-cards-stack">
        <div class="buy-card buy-amount-card is-active" data-buy-card="qty">
          <div class="buy-amount-main">
            <label class="buy-card-label" for="buyQty">مقدار</label>
            <input id="buyQty" class="buy-big-input" inputmode="decimal" autocomplete="off" placeholder="0" value="${escapeHtml(initialQtyVal)}" required>
          </div>
          ${assetSelectorHtml}
        </div>

        <button type="button" class="buy-card buy-date-card" id="buyDateTrigger" aria-haspopup="dialog" aria-expanded="false">
          <span class="buy-date-main">
            <span class="buy-card-label">تاریخ خرید</span>
            <span class="buy-date-val" id="buyDateDisplay">${escapeHtml(formatBuyJalaliLabel(selectedJy,selectedJm,selectedJd))}</span>
          </span>
          ${chevronSvg}
        </button>

        <div class="buy-card buy-price-card" data-buy-card="price">
          <div class="buy-price-top">
            <div class="buy-price-main">
              <label class="buy-card-label" for="buyPrice">قیمت خرید</label>
              <input id="buyPrice" class="buy-big-input" inputmode="decimal" autocomplete="off" placeholder="0" value="${escapeHtml(initialPriceVal)}" ${h?'data-touched="1"':''} required>
            </div>
            <button type="button" class="buy-unit-btn" id="curToggleBtn" aria-label="تغییر واحد قیمت">تومان</button>
          </div>
          <div id="priceHint" class="buy-price-hint" hidden></div>
          <div class="buy-hist-collapse" id="buyHistCollapse" aria-hidden="true">
            <div class="buy-hist-collapse-inner">
              <div class="buy-current-box buy-hist-box">
                <div class="buy-current-info">
                  <span class="buy-current-label" id="buyHistPriceLabel">میانگین قیمت تاریخ خرید</span>
                  <div class="buy-current-val-row">
                    <b id="buyHistPriceVal" class="buy-current-num">—</b>
                    <span id="buyHistPriceUnit" class="buy-current-unit">تومان</span>
                  </div>
                </div>
                <button type="button" class="buy-use-current-btn buy-use-hist-btn" id="priceOnDate">استفاده از قیمت تاریخ خرید</button>
              </div>
            </div>
          </div>
          <div class="buy-current-box">
            <div class="buy-current-info">
              <span class="buy-current-label">قیمت فعلی</span>
              <div class="buy-current-val-row">
                <b id="buyCurrentPriceVal" class="buy-current-num">—</b>
                <span id="buyCurrentPriceUnit" class="buy-current-unit">تومان</span>
              </div>
            </div>
            <button type="button" class="buy-use-current-btn" id="priceNow">استفاده از قیمت فعلی</button>
          </div>
        </div>
      </div>

      <div class="buy-paid-bar">
        <div class="buy-paid-summary">
          <span class="buy-paid-label">مبلغ پرداختی:</span>
          <b id="buyTotalPaid" class="buy-paid-val">0 تومان</b>
        </div>
        <button type="button" class="buy-fee-toggle" id="toggleBuyFeeBtn" aria-expanded="${initialFeeVal?'true':'false'}">${initialFeeVal?'کارمزد':'+ کارمزد'}</button>
      </div>

      <div class="buy-fee-row" id="buyFeeRow" ${initialFeeVal?'':'hidden'}>
        <label for="buyFee">کارمزد (تومان)</label>
        <input id="buyFee" class="buy-fee-input" inputmode="decimal" autocomplete="off" value="${escapeHtml(initialFeeVal||'0')}" placeholder="0">
      </div>

      <div class="buy-submit-wrap">
        <button class="buy-save-btn" type="button" id="buySubmit">${h?'ذخیره تغییرات':'ذخیره'}</button>
        ${h?`<button class="buy-delete-btn" type="button" id="deleteHoldingInModal">حذف این معامله</button>`:''}
      </div>

      ${assetSheetHtml}
      ${calendarSheetHtml}
    </div>
  `,()=>{
    histReqToken++;
    window.removeEventListener('keydown',onEscSubSheet,true);
  });

  const getSelectedAsset=()=>asset($('#buyAsset')?.value||resolvedAssetId)||initialAsset;
  const nowIn=()=>{
    const currentAsset=getSelectedAsset();
    if(!currentAsset)return 0;
    const tm=quoteToman(currentAsset);
    return cur==='USD'?(currentAsset.currency==='USDT'?currentAsset.price:(usdRate()&&tm?tm/usdRate():0)):tm;
  };
  const formatUnitAmount=val=>{
    if(!(val>0))return '—';
    if(cur==='USD')return formatEnPrice(val);
    return formatEnPrice(Math.round(val));
  };
  const setActiveField=field=>{
    activeField=field;
    $$('#buyForm [data-buy-card]').forEach(c=>c.classList.toggle('is-active',c.dataset.buyCard===field));
    $('#buyFeeRow')?.classList.toggle('is-active',field==='fee');
  };
  const refreshCurrentPriceBox=()=>{
    const v=nowIn();
    const numEl=$('#buyCurrentPriceVal'),unitEl=$('#buyCurrentPriceUnit'),btn=$('#priceNow');
    if(numEl)numEl.textContent=v>0?formatUnitAmount(v):'نامشخص';
    if(unitEl)unitEl.textContent=cur==='USD'?'دلار':'تومان';
    if(btn)btn.disabled=!(v>0);
  };
  const getHistValueInCur=()=>{
    if(!histDayData||!histDayData.found||!(histDayData.avgPrice>0))return 0;
    const rate=histDayData.usdRateOnDate>0?histDayData.usdRateOnDate:usdRate();
    const isUsdBase=histDayData.currency==='USDT'||histDayData.currency==='USD';
    if(isUsdBase){
      return cur==='USD'?histDayData.avgPrice:(rate>0?histDayData.avgPrice*rate:0);
    }
    return cur==='USD'?(rate>0?histDayData.avgPrice/rate:0):histDayData.avgPrice;
  };
  const renderHistPriceBox=()=>{
    const wrap=$('#buyHistCollapse');
    const numEl=$('#buyHistPriceVal'),unitEl=$('#buyHistPriceUnit'),btn=$('#priceOnDate');
    if(!wrap)return;
    const selectedIso=$('#buyDate')?.value||initialIso;
    const val=getHistValueInCur();
    const shouldShow=Boolean(selectedIso&&selectedIso<todayIso&&histDayData&&histDayData.found&&val>0);
    if(shouldShow){
      if(numEl)numEl.textContent=formatUnitAmount(val);
      if(unitEl)unitEl.textContent=cur==='USD'?'دلار':'تومان';
      if(btn)btn.disabled=false;
      wrap.classList.add('is-open');
      wrap.setAttribute('aria-hidden','false');
    }else{
      if(btn)btn.disabled=true;
      wrap.classList.remove('is-open');
      wrap.setAttribute('aria-hidden','true');
    }
  };
  const fetchHistDayPrice=async(assetId,isoDate)=>{
    const tok=++histReqToken;
    histDayData=null;
    renderHistPriceBox();
    if(!assetId||!isoDate||isoDate>=todayIso)return;
    try{
      const res=await fetch('/api/history/day-average?id='+encodeURIComponent(assetId)+'&date='+encodeURIComponent(isoDate));
      if(!res.ok)return;
      const json=await res.json();
      if(tok!==histReqToken||!$('#buyForm'))return;
      if(json&&json.ok&&json.found&&Number(json.avgPrice)>0){
        histDayData={
          found:true,
          id:json.id||assetId,
          date:json.date||isoDate,
          avgPrice:Number(json.avgPrice),
          currency:String(json.currency||'IRT'),
          usdRateOnDate:Number(json.usdRateOnDate)||0
        };
      }else{
        histDayData=null;
      }
      renderHistPriceBox();
    }catch{
      if(tok===histReqToken){
        histDayData=null;
        renderHistPriceBox();
      }
    }
  };
  const refreshTotals=()=>{
    const qty=parseValue($('#buyQty')?.value);
    const rawPrice=parseValue($('#buyPrice')?.value);
    const fee=parseValue($('#buyFee')?.value);
    const rate=usdRate();
    const priceToman=cur==='USD'?(rate>0?rawPrice*rate:0):rawPrice;
    const hintEl=$('#priceHint');
    if(hintEl){
      if(cur==='USD'&&rawPrice>0&&rate>0){
        hintEl.innerHTML='معادل '+money(rawPrice*rate);
        hintEl.hidden=false;
      }else{
        hintEl.innerHTML='';
        hintEl.hidden=true;
      }
    }
    const paidEl=$('#buyTotalPaid');
    if(paidEl){
      const totalToman=(qty>0&&priceToman>0)?(qty*priceToman+(fee>0?fee:0)):0;
      if(cur==='USD'&&rate>0&&qty>0&&rawPrice>0){
        const totalUsd=qty*rawPrice+(fee>0?fee/rate:0);
        paidEl.textContent=`${formatEnPrice(totalUsd)} دلار (${formatEnPrice(Math.round(totalToman))} تومان)`;
      }else{
        paidEl.textContent=`${totalToman>0?formatEnPrice(Math.round(totalToman)):'0'} تومان`;
      }
    }
    const submitBtn=$('#buySubmit');
    if(submitBtn){
      const ready=qty>0&&rawPrice>0&&(cur==='IRT'||rate>0);
      submitBtn.classList.toggle('is-ready',ready);
    }
  };

  // Wire full Asset Picker sheet
  if(!h){
    wireAssetPicker();
    const assetSheet=$('#buyAssetSheet');
    const pickerBtn=$('#assetPickerBtn');
    const closeAssetSheet=()=>{
      if(assetSheet)assetSheet.hidden=true;
      pickerBtn?.setAttribute('aria-expanded','false');
    };
    const openAssetSheet=()=>{
      if(!assetSheet)return;
      assetSheet.hidden=false;
      pickerBtn?.setAttribute('aria-expanded','true');
      const srch=$('#assetSearch');
      if(srch&&!matchMedia('(pointer:coarse)').matches)setTimeout(()=>srch.focus(),40);
      $('#assetPickerList [aria-checked="true"]')?.scrollIntoView({block:'nearest'});
    };
    pickerBtn?.addEventListener('click',openAssetSheet);
    $('#closeAssetSheet')?.addEventListener('click',closeAssetSheet);
    const pickerList=$('#assetPickerList');
    if(pickerList){
      pickerList.addEventListener('click',e=>{
        const opt=e.target.closest('[data-pick-asset]');
        if(!opt)return;
        const pickedId=opt.dataset.pickAsset;
        const hidden=$('#buyAsset');
        if(hidden)hidden.value=pickedId;
        const newAsset=asset(pickedId);
        if(newAsset){
          const iconSlot=$('#buyAssetIconSlot');
          if(iconSlot)iconSlot.innerHTML=assetIcon(newAsset,{loading:'eager'});
          const codeEl=$('#buyAssetCode');
          if(codeEl)codeEl.textContent=assetPillLabel(newAsset);
          if(priceFromCurrent){
            const v=nowIn();
            const pInput=$('#buyPrice');
            if(pInput&&v>0){
              pInput.value=groupedValue(String(cur==='USD'&&v<1000?+v.toPrecision(6):Math.round(v)));
            }
          }
          refreshCurrentPriceBox();
          fetchHistDayPrice(pickedId,$('#buyDate')?.value||initialIso);
          refreshTotals();
        }
        closeAssetSheet();
      });
    }
  }

  // Wire Interactive Jalali Calendar sheet
  const calSheet=$('#buyCalendarSheet');
  const dateTrigger=$('#buyDateTrigger');
  const renderJalaliCalendar=()=>{
    const mLabel=$('#calMonthLabel'),ySel=$('#calYearSelect'),grid=$('#calDaysGrid');
    if(!grid)return;
    if(mLabel)mLabel.textContent=JALALI_MONTHS[calViewJm-1]||'';
    if(ySel)ySel.value=String(calViewJy);
    const totalDays=jalaliMonthDays(calViewJy,calViewJm);
    const startCol=jalaliFirstWeekday(calViewJy,calViewJm);
    let cells='';
    for(let i=0;i<startCol;i++)cells+='<span class="jalali-cal-empty" aria-hidden="true"></span>';
    for(let d=1;d<=totalDays;d++){
      const col=(startCol+d-1)%7;
      const isSelected=(calViewJy===selectedJy&&calViewJm===selectedJm&&d===selectedJd);
      const isToday=(calViewJy===todayJy&&calViewJm===todayJm&&d===todayJd);
      const cls=['jalali-cal-day',isSelected?'is-selected':'',isToday?'is-today':'',col===6?'is-friday':''].filter(Boolean).join(' ');
      cells+=`<button type="button" class="${cls}" data-cal-day="${d}" aria-pressed="${isSelected}">${toFaDigits(d)}</button>`;
    }
    grid.innerHTML=cells;
  };
  const applyJalaliDate=(jy,jm,jd)=>{
    const maxD=jalaliMonthDays(jy,jm);
    selectedJy=jy;selectedJm=jm;selectedJd=Math.min(jd,maxD);
    const iso=jalaliToIso(selectedJy,selectedJm,selectedJd);
    if($('#buyDate'))$('#buyDate').value=iso;
    if($('#buyDateDisplay'))$('#buyDateDisplay').textContent=formatBuyJalaliLabel(selectedJy,selectedJm,selectedJd);
    fetchHistDayPrice(getSelectedAsset()?.id||resolvedAssetId,iso);
  };
  const closeCalendarSheet=()=>{
    if(calSheet)calSheet.hidden=true;
    dateTrigger?.setAttribute('aria-expanded','false');
  };
  const openCalendarSheet=()=>{
    if(!calSheet)return;
    calViewJy=selectedJy;calViewJm=selectedJm;
    renderJalaliCalendar();
    calSheet.hidden=false;
    dateTrigger?.setAttribute('aria-expanded','true');
  };
  dateTrigger?.addEventListener('click',openCalendarSheet);
  $('#closeCalendarSheet')?.addEventListener('click',closeCalendarSheet);
  $('#calPrevMonth')?.addEventListener('click',()=>{
    calViewJm--;
    if(calViewJm<1){calViewJm=12;calViewJy=Math.max(yearMin,calViewJy-1);}
    renderJalaliCalendar();
  });
  $('#calNextMonth')?.addEventListener('click',()=>{
    calViewJm++;
    if(calViewJm>12){calViewJm=1;calViewJy=Math.min(yearMax,calViewJy+1);}
    renderJalaliCalendar();
  });
  $('#calYearSelect')?.addEventListener('change',e=>{
    calViewJy=Number(e.target.value)||selectedJy;
    renderJalaliCalendar();
  });
  $('#calDaysGrid')?.addEventListener('click',e=>{
    const btn=e.target.closest('[data-cal-day]');
    if(!btn)return;
    applyJalaliDate(calViewJy,calViewJm,Number(btn.dataset.calDay));
    closeCalendarSheet();
  });
  $('#calTodayBtn')?.addEventListener('click',()=>{
    applyJalaliDate(todayJy,todayJm,todayJd);
    closeCalendarSheet();
  });

  // Card activation & native keyboard support
  const qtyInput=$('#buyQty'),priceInput=$('#buyPrice'),feeInput=$('#buyFee');
  const formatDecimalRaw=raw=>{
    let s=String(raw??'').replace(/[۰-۹]/g,d=>'۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).replace(/[٠-٩]/g,d=>'٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/٫/g,'.').replace(/[^0-9.]/g,'');
    const dot=s.indexOf('.');
    if(dot>=0)s=s.slice(0,dot+1)+s.slice(dot+1).replace(/\./g,'').slice(0,12);
    return s;
  };
  qtyInput?.addEventListener('focus',()=>setActiveField('qty'));
  priceInput?.addEventListener('focus',()=>setActiveField('price'));
  feeInput?.addEventListener('focus',()=>setActiveField('fee'));
  $('#buyForm [data-buy-card="qty"]')?.addEventListener('click',e=>{
    if(e.target.closest('#assetPickerBtn'))return;
    setActiveField('qty');
    qtyInput?.focus();
  });
  $('#buyForm [data-buy-card="price"]')?.addEventListener('click',e=>{
    if(e.target.closest('#curToggleBtn,#priceNow,#priceOnDate'))return;
    setActiveField('price');
    priceInput?.focus();
  });

  qtyInput?.addEventListener('input',()=>{
    const cleaned=formatDecimalRaw(qtyInput.value);
    if(qtyInput.value!==cleaned)qtyInput.value=cleaned;
    refreshTotals();
  });
  priceInput?.addEventListener('input',()=>{
    const old=priceInput.value,start=priceInput.selectionStart;
    const next=groupedValue(old);
    if(next!==old){
      const delta=next.length-old.length;
      priceInput.value=next;
      try{priceInput.setSelectionRange(Math.max(0,(start||0)+delta),Math.max(0,(start||0)+delta));}catch{}
    }
    priceInput.dataset.touched='1';
    priceFromCurrent=false;
    refreshTotals();
  });
  feeInput?.addEventListener('input',()=>{
    const next=groupedValue(feeInput.value);
    if(feeInput.value!==next)feeInput.value=next;
    refreshTotals();
  });

  $('#toggleBuyFeeBtn')?.addEventListener('click',()=>{
    const row=$('#buyFeeRow'),btn=$('#toggleBuyFeeBtn');
    if(!row)return;
    const willShow=row.hidden;
    row.hidden=!willShow;
    btn?.setAttribute('aria-expanded',String(willShow));
    if(willShow){
      setActiveField('fee');
      feeInput?.focus();
    }else{
      setActiveField('qty');
    }
  });

  $('#curToggleBtn').onclick=()=>{
    const prev=cur;
    cur=prev==='IRT'?'USD':'IRT';
    $('#curToggleBtn').textContent=cur==='IRT'?'تومان':'دلار';
    const v=parseValue(priceInput.value),rate=usdRate();
    if(v>0&&rate){
      priceInput.value=groupedValue(String(cur==='USD'?+(v/rate).toPrecision(6):Math.round(v*rate)));
    }
    refreshCurrentPriceBox();
    renderHistPriceBox();
    refreshTotals();
  };
  $('#priceNow').onclick=()=>{
    const v=nowIn();
    if(!(v>0)){toast('قیمت فعلی در دسترس نیست.');return;}
    priceInput.value=groupedValue(String(cur==='USD'&&v<1000?+v.toPrecision(6):Math.round(v)));
    priceInput.dataset.touched='1';
    priceFromCurrent=true;
    setActiveField('price');
    refreshTotals();
  };
  if($('#priceOnDate')){
    $('#priceOnDate').onclick=()=>{
      const v=getHistValueInCur();
      if(!(v>0)){toast('قیمت تاریخی برای این روز در دسترس نیست.');return;}
      priceInput.value=groupedValue(String(cur==='USD'&&v<1000?+v.toPrecision(6):Math.round(v)));
      priceInput.dataset.touched='1';
      priceFromCurrent=false;
      setActiveField('price');
      refreshTotals();
    };
  }

  if($('#deleteHoldingInModal')){
    $('#deleteHoldingInModal').onclick=()=>{
      askConfirm('این معامله به طور کامل حذف شود؟',()=>{
        const next=state.holdings.filter(x=>x.id!==h.id);
        try{ledger(next);}catch(e){toast(e.message);return;}
        state.holdings=next;
        persist();
        renderAll();
        closeModal();
        toast('معامله حذف شد');
      });
    };
  }

  const doBuy=()=>{
    if(cur==='USD'&&!usdRate()){toast('نرخ دلار در دسترس نیست؛ قیمت را به تومان وارد کن.');return;}
    const qty=parseValue($('#buyQty').value);
    const price=parseValue($('#buyPrice').value)*(cur==='USD'?usdRate():1);
    const fee=parseValue($('#buyFee').value)||0;
    if(!(qty>0&&price>0&&fee>=0)){
      toast('مقدار و قیمت باید بیشتر از صفر باشند.');
      return;
    }
    const data={
      id:h?.id||uid(),
      assetId:$('#buyAsset').value,
      side:'buy',
      wallet:'اصلی',
      qty,
      buyPrice:price,
      fee,
      date:$('#buyDate').value
    };
    const next=h?state.holdings.map(x=>x.id===h.id?data:x):[...state.holdings,data];
    try{ledger(next);}catch(e){toast(e.message);return;}
    state.holdings=next;
    persist();
    renderAll();
    closeModal();
    toast(h?'معامله ویرایش شد':'معامله ذخیره شد');
  };
  $('#buySubmit').onclick=doBuy;
  $('#buyForm').addEventListener('keydown',e=>{
    if(e.key==='Enter'&&e.target.tagName==='INPUT'&&e.target.type!=='search'){
      e.preventDefault();
      doBuy();
    }
  });

  refreshCurrentPriceBox();
  if(initialIso<todayIso){
    fetchHistDayPrice(resolvedAssetId,initialIso);
  }
  refreshTotals();
  if(!matchMedia('(pointer:coarse)').matches)setTimeout(()=>qtyInput?.focus(),70);
}
function groupedValue(raw){let s=String(raw??'').replace(/[۰-۹]/g,d=>'۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).replace(/[٠-٩]/g,d=>'٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[٬,،\s]/g,'').replace('٫','.');const parts=s.split('.');const integer=parts[0].replace(/\D/g,'');const decimal=parts.length>1?'.'+parts.slice(1).join('').replace(/\D/g,'').slice(0,12):'';return (integer?Number(integer).toLocaleString('en-US'):'')+decimal}
function wireGroupedInputs(root){root.querySelectorAll('input[inputmode="decimal"]').forEach(input=>{if(input.id==='buyQty')return;input.addEventListener('input',()=>{const old=input.value,start=input.selectionStart,next=groupedValue(old),delta=next.length-old.length;input.value=next;try{input.setSelectionRange(Math.max(0,(start||0)+delta),Math.max(0,(start||0)+delta))}catch{}})})}
function parseValue(s){return Number(String(s||'').replace(/[۰-۹]/g,d=>'۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).replace(/[٠-٩]/g,d=>'٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[٬,،\s]/g,'').replace('٫','.'))}
function alertForm(selectedId=null,editIdx=null){
  if (!state.user || !state.user.remote) {
    toast('برای تنظیم هشدار ابتدا باید وارد حساب کاربری شوید.');
    authModal('login');
    return;
  }
  const al=editIdx!=null?state.alerts[editIdx]:null;
  if(editIdx!=null&&!al)return;
  const sel=al?.assetId||(typeof selectedId==='string'?selectedId:'usd');
  const selAsset=asset(sel);
  const initCur=al?.currency||selAsset.currency||'IRT';
  const initMult=(initCur==='IRT'&&rialOn())?10:1;
  const initPriceRaw=al?.price!=null?al.price:(initCur==='IRT'?(quoteToman(selAsset)||selAsset.price||0):(selAsset.price||0));
  const curRefText=selAsset.price>0?quote(selAsset):'نامشخص';
  openModal(al?'ویرایش هشدار قیمت':'هشدار قیمت جدید',`
    <div id="alertForm" class="alert-v2 buy-v2">
      <div class="alert-picker-section">
        <label class="buy-card-label">انتخاب دارایی</label>
        ${assetPicker(sel,'alertAsset')}
      </div>
      <div class="buy-card alert-price-card is-active">
        <label class="buy-card-label" for="alertPrice" id="alertUnit">قیمت هدف (${quoteUnit({...selAsset,currency:initCur})})</label>
        <input id="alertPrice" class="buy-big-input alert-big-input" inputmode="decimal" autocomplete="off" placeholder="0" value="${groupedValue(String((initPriceRaw||0)*initMult))}" ${al?'data-touched="1"':''}>
        <div class="buy-current-box alert-cur-box">
          <div class="buy-current-info">
            <span class="buy-current-label">قیمت فعلی بازار</span>
            <b id="alertCurRefVal" class="buy-current-num">${curRefText}</b>
          </div>
          <button type="button" class="buy-use-current-btn" id="alertUseCurrentBtn" ${selAsset.price>0?'':'disabled'}>قیمت فعلی</button>
        </div>
      </div>
      <p class="alert-v2-note">به‌محض رسیدن قیمت به عدد هدف، هشدار به‌صورت خودکار فعال و اعلام می‌شود.</p>
      <div class="buy-submit-wrap alert-v2-actions">
        <button class="buy-save-btn is-ready" type="button" id="alertSubmit">${al?'ذخیره تغییرات':'ذخیره هشدار'}</button>
        <div class="alert-secondary-actions">
          <button class="btn btn-soft" type="button" id="cancelAlert">انصراف</button>
          ${al?`<button class="btn btn-danger" type="button" id="deleteAlertInModal">حذف هشدار</button>`:''}
        </div>
      </div>
    </div>
  `);
  wireAssetPicker();
  wireGroupedInputs($('#alertForm'));
  if ($('#deleteAlertInModal')) {
    $('#deleteAlertInModal').onclick = () => {
      askConfirm('این هشدار حذف شود؟', () => {
        state.alerts.splice(editIdx, 1);
        persist();
        renderAll();
        closeModal();
        toast('هشدار حذف شد');
      });
    };
  }
  $('#alertPrice').addEventListener('input',e=>{e.target.dataset.touched='1'});
  if ($('#alertUseCurrentBtn')) {
    $('#alertUseCurrentBtn').onclick = () => {
      const pa = asset($('#alertAsset').value);
      const curNow = (pa.currency === 'IRT' ? (quoteToman(pa) || pa.price || 0) : (pa.price || 0)) * (pa.currency === 'IRT' && rialOn() ? 10 : 1);
      if (!(curNow > 0)) return;
      $('#alertPrice').value = groupedValue(String(curNow >= 1000 ? Math.round(curNow) : +curNow.toPrecision(6)));
      $('#alertPrice').dataset.touched = '1';
      $('#alertPrice').focus();
    };
  }
  $('#assetPickerList [aria-checked=true]')?.scrollIntoView({block:'nearest'});
  $('#cancelAlert').onclick=closeModal;
  const doAlert=()=>{
    const assetId=$('#alertAsset').value;
    const targetAsset=asset(assetId);
    const targetCurrency=(al&&al.assetId===assetId?al.currency:targetAsset.currency)||'IRT';
    const price=parseValue($('#alertPrice').value)/(targetCurrency==='IRT'&&rialOn()?10:1);
    if(!(price>0)){toast('قیمت هدف را وارد کن.');$('#alertPrice').focus();return}
    const curRef=targetCurrency==='IRT'?(quoteToman(targetAsset)||targetAsset.price||0):(targetAsset.price||0);
    const direction=(curRef>0&&price<curRef)?'below':'above';
    const data={id:al?.id||uid(),assetId,direction,price,currency:targetCurrency,triggeredAt:null};
    if(al)state.alerts[editIdx]=data;else state.alerts.push(data);
    if(!state.featured.includes(assetId)){state.featured.push(assetId);state.featuredCustomized=true;}
    state.watch=state.featured.slice();
    evaluateAlerts();
    persist();
    renderAll();
    closeModal();
    toast(al?'هشدار ویرایش شد':'هشدار ذخیره شد و دارایی به واچ‌لیست اضافه شد');
  };
  $('#alertSubmit').onclick=doAlert;
  $('#alertForm').addEventListener('keydown',e=>{if(e.key==='Enter'&&e.target.tagName==='INPUT'&&e.target.type!=='search'){e.preventDefault();doAlert()}});
}
function safeColor(c,def='#7357ff'){return /^#[0-9a-f]{3,8}$/i.test(String(c||'').trim())?String(c).trim():def}
function safeImgUrl(u){const s=String(u||'').trim();return (/^https:\/\//i.test(s)||s.startsWith('/'))?s:''}
let defaultSeoTitle = null;
let defaultSeoDesc = null;
let detailPriorUrl = null;
function setCanonicalUrl(href) {
  let link = document.querySelector('link[rel="canonical"]');
  if (!link) {
    link = document.createElement('link');
    link.rel = 'canonical';
    document.head.appendChild(link);
  }
  link.href = href;
}
function applyAssetSeo(a) {
  if (!a || !a.id) return;
  if (defaultSeoTitle === null) defaultSeoTitle = document.title || 'مالِت — قیمت لحظه‌ای طلا، ارز، سکه و رمزارز';
  const descEl = document.querySelector('meta[name="description"]');
  if (defaultSeoDesc === null && descEl) defaultSeoDesc = descEl.getAttribute('content') || '';
  const t = assetTitles(a);
  const pricePlain = a.price > 0
    ? `${formatEnPrice(a.currency === 'IRT' && rialOn() ? a.price * 10 : a.price)} ${quoteUnit(a)}`
    : '';
  const titleStr = pricePlain
    ? `قیمت ${t.title} امروز | ${pricePlain} — مالِت`
    : `قیمت لحظه‌ای ${t.title} — مالِت`;
  document.title = titleStr;
  if (descEl) {
    descEl.setAttribute('content', `مشاهده قیمت لحظه‌ای، نمودار تاریخی، کمترین و بیشترین نرخ و تحلیل ${t.title}${pricePlain ? ` (${pricePlain})` : ''} در مالِت.`);
  }
  setCanonicalUrl(`${location.origin}/price/${encodeURIComponent(a.id)}`);
}
function restoreDefaultSeo() {
  if (defaultSeoTitle !== null) document.title = defaultSeoTitle;
  const descEl = document.querySelector('meta[name="description"]');
  if (descEl && defaultSeoDesc !== null) descEl.setAttribute('content', defaultSeoDesc);
  setCanonicalUrl(`${location.origin}/`);
}
function getAssetBubbleFormula(item) {
  const aid = String(item?.id || '').toLowerCase();
  const MESGHAL_G = 4.6083;
  if (aid === 'gold18' || aid === 'tb_gold_18k_irr' || aid === 'gold_used' || aid === 'tb_gold_used_irr') {
    return { metal: 'gold', factor: 0.75, label: aid.includes('used') ? 'حباب طلای دست‌دوم' : 'حباب طلای ۱۸ عیار' };
  }
  if (aid === 'tb_gold_18k_740_irr') {
    return { metal: 'gold', factor: 0.74, label: 'حباب طلای ۱۸ عیار (۷۴۰)' };
  }
  if (aid === 'gold24' || aid === 'tb_gold_24k_irr') {
    return { metal: 'gold', factor: 1.0, label: 'حباب طلای ۲۴ عیار' };
  }
  if (aid === 'gram' || aid === 'mesghal' || aid === 'tb_gold_mesghal_irr' || aid === 'tb_gold_17_coin') {
    return { metal: 'gold', factor: MESGHAL_G * 0.705, label: aid === 'tb_gold_17_coin' ? 'حباب آبشده سکه' : 'حباب مثقال طلا' };
  }
  if (aid === 'coin' || aid === 'emami' || aid === 'bahar' || aid === 'tb_coin_emami_retail_irr' || aid === 'tb_coin_bahar_retail_irr') {
    return { metal: 'gold', factor: 8.133 * 0.9, label: aid.includes('bahar') ? 'حباب سکه بهار آزادی' : 'حباب سکه' };
  }
  if (aid === 'half' || aid === 'halfcoin' || aid === 'tb_coin_half_retail_irr') {
    return { metal: 'gold', factor: 4.0665 * 0.9, label: 'حباب نیم‌سکه' };
  }
  if (aid === 'quarter' || aid === 'quartercoin' || aid === 'tb_coin_quarter_retail_irr') {
    return { metal: 'gold', factor: 2.03325 * 0.9, label: 'حباب ربع‌سکه' };
  }
  if (aid === 'grami' || aid === 'gramcoin' || aid === 'tb_coin_grami_retail_irr') {
    return { metal: 'gold', factor: 1.01 * 0.916, label: 'حباب سکه گرمی' };
  }
  if (aid === 'silver999' || aid === 'tb_silver_999_irr') {
    return { metal: 'silver', factor: 0.999, label: 'حباب نقره ۹۹۹' };
  }
  return null;
}

function setupDetailSheetBehavior() {
  const modal = document.querySelector('#modalBackdrop .modal');
  const head = modal?.querySelector('.modal-head');
  const scrollBody = modal?.querySelector('.detail-scroll-body');
  if (!modal || !head) return () => {};

  const getVh = () => Math.max(480, window.innerHeight || document.documentElement.clientHeight || 800);
  const computeHalfHeight = () => {
    const vh = getVh();
    const headH = head.offsetHeight || 26;
    const targetEl = modal.querySelector('.detail-tv-actions') || modal.querySelector('#detailRanges') || modal.querySelector('.detail-lohi-bar');
    let contentNeed = 0;
    if (targetEl && scrollBody) {
      const tRect = targetEl.getBoundingClientRect();
      const sRect = scrollBody.getBoundingClientRect();
      if (tRect.bottom > sRect.top) {
        contentNeed = (tRect.bottom - sRect.top) + 22;
      }
    }
    const desired = contentNeed > 160 ? Math.round(headH + contentNeed) : Math.round(vh * 0.78);
    return Math.round(Math.max(Math.min(vh * 0.68, 600), Math.min(vh * 0.88, desired)));
  };

  let halfH = computeHalfHeight();
  let sheetState = 'half';
  let closingTimer = 0;
  const applyHeight = (h, dragging = false) => {
    const vh = getVh();
    const clampedH = Math.max(160, Math.min(vh, h));
    const progress = Math.max(0, Math.min(1, (clampedH - halfH) / Math.max(1, vh - halfH)));
    const radius = Math.round(28 * (1 - progress));
    modal.style.setProperty('--sheet-h', clampedH + 'px');
    modal.style.setProperty('--sheet-radius', radius + 'px');
    if (dragging) {
      modal.classList.add('is-sheet-dragging');
    } else {
      modal.classList.remove('is-sheet-dragging');
    }
  };

  const setSheetState = (next) => {
    sheetState = next;
    modal.setAttribute('data-sheet-state', next);
    modal.classList.remove('is-sheet-dragging', 'is-sheet-closing');
    if (next === 'expanded') {
      modal.style.setProperty('--sheet-h', '100dvh');
      modal.style.setProperty('--sheet-radius', '0px');
    } else {
      halfH = computeHalfHeight();
      modal.style.setProperty('--sheet-h', halfH + 'px');
      modal.style.setProperty('--sheet-radius', '28px');
    }
  };

  const smoothCloseSheet = () => {
    if (closingTimer) return;
    modal.classList.remove('is-sheet-dragging');
    modal.classList.add('is-sheet-closing');
    closingTimer = setTimeout(() => {
      closingTimer = 0;
      modal.classList.remove('is-sheet-closing');
      closeModal();
    }, 220);
  };

  setSheetState('half');
  requestAnimationFrame(() => {
    if (modal.getAttribute('data-sheet-state') === 'half') {
      halfH = computeHalfHeight();
      modal.style.setProperty('--sheet-h', halfH + 'px');
    }
  });

  let dragActive = false;
  let dragFromBody = false;
  let touchOnChart = false;
  let touchOnInteractive = false;
  let touchIntent = 'none'; // 'none' | 'pending' | 'vertical' | 'horizontal' | 'scroll'
  let touchStartX = 0;
  let touchStartY = 0;
  let startY = 0;
  let startH = halfH;
  let lastY = 0;
  let lastTs = 0;
  let velocity = 0;
  let moved = false;
  let suppressClickUntil = 0;

  const isHardBlocked = (target) => {
    if (!target || typeof target.closest !== 'function') return true;
    return Boolean(target.closest('#detailAlertOverlay, .chart-alert-draft-handle, .chart-alert-draft-price, .chart-alert-draft-confirm, input, select, textarea'));
  };
  const isBlocked = (target) => {
    if (!target || typeof target.closest !== 'function') return true;
    return Boolean(target.closest('.close, #detailAlertOverlay, .chart-alert-draft-handle, .chart-alert-draft-price, .chart-alert-draft-confirm, button, input, select, textarea, a, label'));
  };

  const startDrag = (clientY, fromBody) => {
    dragActive = true;
    dragFromBody = fromBody;
    startY = clientY;
    lastY = clientY;
    lastTs = performance.now();
    velocity = 0;
    moved = false;
    startH = modal.getBoundingClientRect().height || halfH;
  };

  const moveDrag = (clientY, e) => {
    if (!dragActive) return false;
    const dy = clientY - startY;
    if (dragFromBody) {
      if (sheetState === 'expanded') {
        // When expanded, only pull down to collapse if user is at the very top of scroll body
        if (!scrollBody || scrollBody.scrollTop > 2 || dy < 0) {
          dragActive = false;
          return false;
        }
      }
    }
    if (Math.abs(dy) > 4) moved = true;
    if (!moved) return false;
    if (e && e.cancelable) e.preventDefault();
    const now = performance.now();
    const dt = Math.max(1, now - lastTs);
    velocity = (clientY - lastY) / dt;
    lastY = clientY;
    lastTs = now;
    const targetH = startH - dy;
    applyHeight(targetH, true);
    return true;
  };

  const endDrag = (clientY) => {
    if (!dragActive) return;
    const dy = clientY - startY;
    const wasMoved = moved;
    const wasInteractive = touchOnInteractive;
    const vel = velocity;
    dragActive = false;
    moved = false;
    touchIntent = 'none';
    touchOnChart = false;
    touchOnInteractive = false;
    modal.classList.remove('is-sheet-dragging');
    if (!wasMoved) return;
    if (wasInteractive) suppressClickUntil = Date.now() + 360;
    const vh = getVh();
    const curH = modal.getBoundingClientRect().height || startH;
    // Effortless upward expand: short 40px pull OR gentle upward flick
    if (sheetState === 'half' && (vel < -0.18 || dy < -40 || curH >= halfH + (vh - halfH) * 0.16)) {
      setSheetState('expanded');
      return;
    }
    if (sheetState === 'expanded' && (vel > 0.3 || dy > 85 || curH < vh - 95)) {
      setSheetState('half');
      if (scrollBody) scrollBody.scrollTop = 0;
      return;
    }
    if (sheetState === 'half' && (vel > 0.45 || dy > 110 || curH < halfH - 110)) {
      smoothCloseSheet();
      return;
    }
    setSheetState(curH >= halfH + (vh - halfH) * 0.22 ? 'expanded' : 'half');
  };

  const onHeadPointerDown = (e) => {
    if (isBlocked(e.target)) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    startDrag(e.clientY, false);
    try { head.setPointerCapture(e.pointerId); } catch {}
  };
  const onHeadPointerMove = (e) => { moveDrag(e.clientY, e); };
  const onHeadPointerUp = (e) => {
    const wasMoved = moved;
    endDrag(e.clientY);
    if (!wasMoved && !isBlocked(e.target)) {
      setSheetState(sheetState === 'expanded' ? 'half' : 'expanded');
    }
  };
  const onHeadPointerCancel = () => {
    if (dragActive) {
      dragActive = false;
      moved = false;
      touchIntent = 'none';
      touchOnChart = false;
      touchOnInteractive = false;
      setSheetState(sheetState);
    }
  };

  const onBodyTouchStart = (e) => {
    if (!e.touches || e.touches.length !== 1) return;
    if (modal.classList.contains('is-alert-drafting') || isHardBlocked(e.target)) {
      touchOnChart = false;
      touchOnInteractive = false;
      touchIntent = 'none';
      dragActive = false;
      return;
    }
    const t = e.touches[0];
    touchStartX = t.clientX;
    touchStartY = t.clientY;
    lastY = t.clientY;
    const onChart = Boolean(e.target && e.target.closest && e.target.closest('#detailChart'));
    if (onChart) {
      touchOnChart = true;
      touchOnInteractive = false;
      touchIntent = 'pending';
      dragActive = false;
      dragFromBody = true;
      return;
    }
    touchOnChart = false;
    touchOnInteractive = Boolean(e.target && e.target.closest && e.target.closest('button, a, label, #detailRanges'));
    dragFromBody = true;
    dragActive = false;
    touchIntent = 'pending';
  };
  const onBodyTouchMove = (e) => {
    if (!e.touches || !e.touches.length) return;
    const t = e.touches[0];
    if (touchIntent === 'none' || touchIntent === 'horizontal' || touchIntent === 'scroll') return;

    if (touchOnChart) {
      const chartEl = modal.querySelector('#detailChart');
      const chartMode = chartEl?.dataset?.gestureMode || '';
      if (chartMode === 'scrub') {
        touchIntent = 'horizontal';
        dragActive = false;
        return;
      }
      if (touchIntent === 'pending') {
        const dx = t.clientX - touchStartX;
        const dy = t.clientY - touchStartY;
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 7) return;
        if (Math.abs(dy) <= Math.abs(dx) * 1.1) {
          touchIntent = 'horizontal';
          dragActive = false;
          return;
        }
        if (sheetState === 'expanded') {
          if (scrollBody && scrollBody.scrollTop <= 2 && dy > 0) {
            touchIntent = 'vertical';
            startDrag(touchStartY, true);
          } else {
            // Let browser handle smooth vertical scroll natively over the chart
            touchIntent = 'scroll';
            dragActive = false;
            return;
          }
        } else {
          touchIntent = 'vertical';
          startDrag(touchStartY, true);
        }
      }
      if (touchIntent !== 'vertical' || !dragActive) return;
      moveDrag(t.clientY, e);
      return;
    }

    if (touchIntent === 'pending') {
      const dx = t.clientX - touchStartX;
      const dy = t.clientY - touchStartY;
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 7) return;
      if (Math.abs(dy) <= Math.abs(dx) * 1.1) {
        touchIntent = 'horizontal';
        dragActive = false;
        return;
      }
      if (sheetState === 'expanded') {
        if (scrollBody && scrollBody.scrollTop <= 2 && dy > 0) {
          touchIntent = 'vertical';
          startDrag(touchStartY, true);
        } else {
          // Let native scroll happen seamlessly over buttons, pills, and cards
          touchIntent = 'scroll';
          dragActive = false;
          return;
        }
      } else {
        touchIntent = 'vertical';
        startDrag(touchStartY, true);
      }
    }
    if (!dragActive || !dragFromBody) return;
    moveDrag(t.clientY, e);
  };
  const onBodyTouchEnd = (e) => {
    const endY = (e.changedTouches && e.changedTouches[0]) ? e.changedTouches[0].clientY : lastY;
    if (!dragActive || !dragFromBody) {
      touchOnChart = false;
      touchOnInteractive = false;
      touchIntent = 'none';
      return;
    }
    endDrag(endY);
  };
  const onBodyClickCapture = (e) => {
    if (suppressClickUntil && Date.now() < suppressClickUntil) {
      suppressClickUntil = 0;
      e.preventDefault();
      e.stopPropagation();
    }
  };
  // Smooth scroll-to-expand on desktop/trackpad/scroll wheel while in half state (works even over #detailChart)
  const onBodyWheel = (e) => {
    if (sheetState === 'half' && e.deltaY > 4) {
      if (e.cancelable) e.preventDefault();
      setSheetState('expanded');
    }
  };

  const onResize = () => {
    if (sheetState === 'half') {
      halfH = computeHalfHeight();
      modal.style.setProperty('--sheet-h', halfH + 'px');
    }
  };

  head.addEventListener('pointerdown', onHeadPointerDown);
  head.addEventListener('pointermove', onHeadPointerMove);
  head.addEventListener('pointerup', onHeadPointerUp);
  head.addEventListener('pointercancel', onHeadPointerCancel);
  if (scrollBody) {
    scrollBody.addEventListener('touchstart', onBodyTouchStart, { passive: true });
    scrollBody.addEventListener('touchmove', onBodyTouchMove, { passive: false });
    scrollBody.addEventListener('touchend', onBodyTouchEnd, { passive: true });
    scrollBody.addEventListener('touchcancel', onBodyTouchEnd, { passive: true });
    scrollBody.addEventListener('click', onBodyClickCapture, true);
    scrollBody.addEventListener('wheel', onBodyWheel, { passive: false });
  }
  window.addEventListener('resize', onResize, { passive: true });

  return () => {
    if (closingTimer) { clearTimeout(closingTimer); closingTimer = 0; }
    modal.classList.remove('is-sheet-closing', 'is-sheet-dragging');
    head.removeEventListener('pointerdown', onHeadPointerDown);
    head.removeEventListener('pointermove', onHeadPointerMove);
    head.removeEventListener('pointerup', onHeadPointerUp);
    head.removeEventListener('pointercancel', onHeadPointerCancel);
    if (scrollBody) {
      scrollBody.removeEventListener('touchstart', onBodyTouchStart);
      scrollBody.removeEventListener('touchmove', onBodyTouchMove);
      scrollBody.removeEventListener('touchend', onBodyTouchEnd);
      scrollBody.removeEventListener('touchcancel', onBodyTouchEnd);
      scrollBody.removeEventListener('click', onBodyClickCapture, true);
      scrollBody.removeEventListener('wheel', onBodyWheel);
    }
    window.removeEventListener('resize', onResize);
  };
}

function detail(id) {
  const a = asset(id);
  if (!a || !a.id) return;
  const fxUsdt = asset('usdt').price > 0 ? asset('usdt').price : (asset('usd').price > 0 ? asset('usd').price : 0);
  const fxUsd = asset('usd').price > 0 ? asset('usd').price : fxUsdt;

  let altLabel = '';
  let altVal = '';
  const curCode = String(a.currency || '').toUpperCase();
  if (curCode === 'USDT' || a.cat === 'crypto') {
    if (fxUsdt > 0 && a.price > 0) {
      altLabel = 'معادل به ' + (rialOn() ? 'ریال' : 'تومان');
      const tomanVal = a.price * fxUsdt * (rialOn() ? 10 : 1);
      altVal = `<span class="p-num">${formatEnPrice(tomanVal, 0)}</span><span class="p-unit">${rialOn() ? 'ریال' : 'تومان'}</span>`;
    }
  } else if (curCode === 'USD') {
    if (fxUsd > 0 && a.price > 0) {
      altLabel = 'معادل به ' + (rialOn() ? 'ریال' : 'تومان');
      const tomanVal = a.price * fxUsd * (rialOn() ? 10 : 1);
      altVal = `<span class="p-num">${formatEnPrice(tomanVal, 0)}</span><span class="p-unit">${rialOn() ? 'ریال' : 'تومان'}</span>`;
    }
  } else if (curCode === 'INR' || curCode === 'CNY' || curCode === 'GBP') {
    const fxMap = {
      INR: asset('inr').price > 0 ? asset('inr').price : (asset('tb_inr_irr_free').price || 0),
      CNY: asset('cny').price > 0 ? asset('cny').price : (asset('tb_cny_irr_free').price || 0),
      GBP: asset('gbp').price > 0 ? asset('gbp').price : (asset('tb_gbp_irr_free').price || 0),
    };
    const localFx = Number(fxMap[curCode]) || 0;
    if (localFx > 0 && a.price > 0) {
      altLabel = 'معادل به ' + (rialOn() ? 'ریال' : 'تومان');
      const tomanVal = a.price * localFx * (rialOn() ? 10 : 1);
      altVal = `<span class="p-num">${formatEnPrice(tomanVal, 0)}</span><span class="p-unit">${rialOn() ? 'ریال' : 'تومان'}</span>`;
    } else {
      altLabel = 'ارز قیمت‌گذاری';
      altVal = `<span class="p-unit">${escapeHtml(curCode)}</span>`;
    }
  } else if (curCode === 'POINTS') {
    altLabel = 'نوع نرخ';
    altVal = 'نرخ برابری';
  } else if ((curCode === 'IRT' || curCode === 'IRR') && fxUsd > 0 && a.price > 0) {
    altLabel = 'معادل دلاری';
    const usdVal = a.price / fxUsd;
    const usdDec = usdVal >= 100 ? 2 : (usdVal >= 1 ? 3 : (usdVal >= 0.01 ? 4 : (usdVal >= 0.0001 ? 5 : 6)));
    altVal = `<span class="p-num">${formatEnPrice(usdVal, usdDec)}</span><span class="p-unit">USD</span>`;
  }
  const resolveDetailUnitFa = (item) => {
    if (item.specUnitFa) return item.specUnitFa;
    const aid = String(item.id || '').toLowerCase();
    if (aid === 'tb_commodity_london_wheat') return 'در انتظار تأیید واحد';
    if (aid === 'gold18' || aid === 'gold24' || aid === 'gold_used' || aid === 'silver999') return 'هر گرم';
    if (aid === 'gram' || aid === 'mesghal') return 'هر مثقال';
    if (aid === 'jpy' || aid === 'tb_jpy_irr_free') return 'هر ۱ ین';
    if (['coin', 'emami', 'bahar', 'half', 'halfcoin', 'quarter', 'quartercoin', 'grami', 'gramcoin'].includes(aid)) return 'هر عدد سکه';
    if (item.currency === 'POINTS') return 'نرخ برابری';
    if (item.cat === 'index') return 'واحد شاخص';
    if (item.cat === 'currency' || item.cat === 'crypto') return 'هر ۱ واحد';
    return 'هر واحد';
  };
  const specUnitText = resolveDetailUnitFa(a);

  const resolveAssetBubble = (item) => {
    const price = Number(item?.price) || 0;
    if (!(price > 0) || (item?.currency !== 'IRT' && item?.currency !== 'IRR')) return null;
    if (item.bubble && Number.isFinite(Number(item.bubble.value))) {
      const val = Number(item.bubble.value);
      const intrinsic = price - val;
      return {
        label: item.bubble.label || 'حباب بازار',
        value: val,
        intrinsic: intrinsic > 0 ? intrinsic : null,
        isComputed: false,
      };
    }
    const formula = getAssetBubbleFormula(item);
    if (!formula) return null;
    const usdRate = Number(asset('usd').price) > 0 ? Number(asset('usd').price) : (Number(asset('usdt').price) || 0);
    const metalPrice = formula.metal === 'silver'
      ? (Number(asset('silver').price) || Number(asset('tb_silver').price) || Number(asset('tb_xag_usd').price) || 0)
      : (Number(asset('xau').price) || Number(asset('tb_xau_usd').price) || 0);
    const TROY_OZ_G = 31.1034768;
    if (!(usdRate > 0 && metalPrice > 0)) return null;
    const intrinsic = ((metalPrice * usdRate) / TROY_OZ_G) * formula.factor;
    if (!(intrinsic > 0) || !Number.isFinite(intrinsic)) return null;
    const val = price - intrinsic;
    const pct = (val / intrinsic) * 100;
    if (!Number.isFinite(pct) || Math.abs(pct) > 200) return null;
    return { label: formula.label, value: val, intrinsic, isComputed: true };
  };

  const t = assetTitles(a);
  const modalTitle = t.isCrypto ? `${t.title} (${t.sub})` : t.title;
  const has1H = (a.cat === 'crypto' && a.id !== 'usdt');
  const sparkEntry = (typeof serverSparksMap !== 'undefined' && serverSparksMap && serverSparksMap[id]) ? serverSparksMap[id] : null;
  const defaultRange = (sparkEntry && sparkEntry.r === '1W' && Array.isArray(sparkEntry.p) && sparkEntry.p.length >= 2) ? '1W' : '1D';
  const isUpInit = (a.change || 0) >= 0;
  const staleInit = isStale(a);
  const bubbleObj = resolveAssetBubble(a);
  const multUnit = (a.currency === 'IRT' && rialOn()) ? 10 : 1;
  const bubbleVal = bubbleObj ? Number(bubbleObj.value) * multUnit : 0;
  const bubbleIntrinsic = (bubbleObj && bubbleObj.intrinsic > 0) ? bubbleObj.intrinsic * multUnit : 0;
  const bubbleMarket = (bubbleObj && a.price > 0) ? a.price * multUnit : 0;
  const bubbleUnit = a.currency === 'IRT' && rialOn() ? 'ریال' : 'تومان';
  const bubblePct = (bubbleObj && bubbleObj.intrinsic > 0)
    ? ((Number(bubbleObj.value) / bubbleObj.intrinsic) * 100)
    : ((bubbleObj && a.price > 0) ? ((Number(bubbleObj.value) / a.price) * 100) : null);
  const bubbleAbsPct = Number.isFinite(bubblePct) ? Math.min(100, Math.abs(bubblePct) * 2) : 0;
  const bubbleBarHalfW = Math.min(50, Math.max(4, bubbleAbsPct / 2));
  const bubbleBarStyle = bubbleVal >= 0
    ? `left:50%;width:${bubbleBarHalfW.toFixed(1)}%`
    : `right:50%;width:${bubbleBarHalfW.toFixed(1)}%`;
  const bubbleDotLeft = bubbleVal >= 0
    ? Math.min(96, 50 + bubbleBarHalfW).toFixed(1)
    : Math.max(4, 50 - bubbleBarHalfW).toFixed(1);

  const targetPath = `/price/${encodeURIComponent(id)}`;
  if (location.pathname !== targetPath) {
    if (detailPriorUrl === null) detailPriorUrl = location.pathname + location.search + location.hash;
    try { history.pushState({ darayiGuard: true, detailAssetId: id }, '', targetPath); } catch {}
  } else if (detailPriorUrl === null) {
    detailPriorUrl = '/';
  }
  applyAssetSeo(a);

  const openValInit = Number(a.dayOpen) > 0 ? a.dayOpen : (Number(a.prevClose) > 0 ? a.prevClose : 0);
  const openLabelInit = Number(a.dayOpen) > 0 ? 'قیمت شروع روز' : (Number(a.prevClose) > 0 ? 'پایان روز قبل' : 'قیمت شروع بازه');
  const initDiffAmt = (openValInit > 0 && a.price > 0) ? (a.price - openValInit) : NaN;
  const initDiffSign = Number.isFinite(initDiffAmt) ? (initDiffAmt >= 0 ? '+' : '-') + formatPlainPrice(a, Math.abs(initDiffAmt)) : '';
  const initPctStr = Number.isFinite(a.change) ? fmtPctSign(a.change) : '—';
  const symText = String(a.symbol || a.id).toUpperCase();
  const srcTextRaw = a.source ? formatApiSourceName(a.source) : '';
  const tvSubtitle = srcTextRaw && srcTextRaw !== 'نامشخص' ? `${symText} • ${srcTextRaw}` : symText;
  const dotClass = staleInit ? 'is-stale' : 'is-live';
  const showRangeRowInit = defaultRange !== '1D';

  let cleanupDetailSheet = null;
  let cleanupAlertSlider = null;
  openModal(modalTitle, `
    <div class="detail-scroll-body">
      <div class="detail-hero detail-v2 detail-tv">
        <div class="detail-tv-head">
          <div class="detail-hero-icon">${assetIcon(a,{loading:'eager'})}</div>
          <div class="detail-tv-identity">
            <div class="detail-tv-title">${escapeHtml(modalTitle)}</div>
            <div class="detail-tv-sub" dir="ltr">
              <span>${escapeHtml(tvSubtitle)}</span>
              <span class="detail-tv-dot ${dotClass}" aria-hidden="true"></span>
            </div>
          </div>
          <button class="detail-tv-star ${state.featured.includes(id) ? 'detail-watch-active' : ''}" type="button" id="detailWatch" aria-pressed="${state.featured.includes(id)}"></button>
        </div>

        <div class="detail-tv-price-wrap">
          <div class="detail-hero-price" data-detail-live>${quote(a)}</div>
          <div id="detailTodayChange" class="detail-change-line ${isUpInit ? 'up' : 'down'}">
            <b id="detailTodayAmt" dir="ltr">${initDiffSign || '—'}</b>
            <b id="detailTodayPct" dir="ltr">${initPctStr}</b>
            <span class="detail-chg-period">امروز</span>
          </div>
          <div id="detailStackedChange" class="detail-change-line is-range ${isUpInit ? 'up' : 'down'}"${showRangeRowInit ? '' : ' hidden'}>
            <b id="detailChgAmount" dir="ltr">—</b>
            <b id="detailChgPct" dir="ltr">—</b>
            <span id="detailChgPeriod" class="detail-chg-period">${escapeHtml(RANGE_LABEL[defaultRange] || '۱ هفته اخیر')}</span>
          </div>
        </div>

        <div class="detail-chart-stage" id="detailChartStage">
          <div class="detail-chart" id="detailChart"></div>
          <div class="chart-alert-overlay" id="detailAlertOverlay" hidden>
            <div class="chart-alert-draft-line" id="detailAlertDraftLine">
              <button type="button" class="chart-alert-draft-delete" id="detailAlertDeleteBtn" aria-label="حذف هشدار قیمت" title="حذف هشدار قیمت" hidden>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
              </button>
              <div class="chart-alert-draft-center">
                <button type="button" class="chart-alert-draft-price" id="detailAlertPriceBtn" aria-label="ویرایش عدد هشدار">
                  <span id="detailAlertPriceText" dir="ltr">—</span>
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
                </button>
                <input id="detailAlertPriceInput" class="chart-alert-draft-input" type="text" inputmode="decimal" autocomplete="off" hidden aria-label="قیمت هدف هشدار">
                <button type="button" class="chart-alert-draft-handle" id="detailAlertDragHandle" aria-label="کشیدن خط هشدار">
                  <svg width="16" height="12" viewBox="0 0 16 12" fill="currentColor" aria-hidden="true"><circle cx="3" cy="3" r="1.4"/><circle cx="8" cy="3" r="1.4"/><circle cx="13" cy="3" r="1.4"/><circle cx="3" cy="9" r="1.4"/><circle cx="8" cy="9" r="1.4"/><circle cx="13" cy="9" r="1.4"/></svg>
                </button>
              </div>
              <button type="button" class="chart-alert-draft-confirm" id="detailAlertConfirmBtn" aria-label="ثبت هشدار قیمت" title="ثبت هشدار قیمت">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
              </button>
            </div>
          </div>
        </div>

        <div class="detail-chart-toolbar" id="detailChartToolbar">
          <div class="detail-toolbar-btns" id="detailToolbarBtns">
            <button type="button" class="detail-tool-pill" id="detailAlert" aria-label="ثبت هشدار قیمت" title="ثبت هشدار قیمت">
              <svg width="21" height="17" viewBox="0 0 28 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10" cy="13.5" r="7"/><path d="M4.5 4.5 2 7"/><path d="m18 7-2.5-2.5"/><path d="M10 10v3.5l2 1.8"/><path d="M23.5 13v6"/><path d="M20.5 16h6"/></svg>
              <span class="detail-alert-count" id="detailAlertCount" hidden></span>
            </button>
            <button type="button" class="detail-tool-pill is-soon" id="detailCandleToggle" aria-label="نمای کندل‌استیک (به‌زودی)" aria-disabled="true" title="نمای کندل‌استیک (به‌زودی)">
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="8" y1="3" x2="8" y2="21"/><rect x="5.5" y="7" width="5" height="9" rx="1"/><line x1="16" y1="4" x2="16" y2="20"/><rect x="13.5" y="9" width="5" height="7" rx="1" fill="currentColor" opacity="0.28"/></svg>
            </button>
          </div>
          <div class="detail-alert-hint" id="detailAlertHint" hidden>برای انصراف خارج از خط هشدار بزنید</div>
          <div class="detail-alert-popover" id="detailAlertPopover" hidden></div>
        </div>

        <div class="detail-chart-caption" dir="ltr"><span id="detailRangeStart">—</span><span>—</span><span>—</span><span>—</span></div>

        <div class="detail-segmented-ranges" id="detailRanges" dir="rtl" role="tablist" aria-label="بازه زمانی نمودار">
          ${has1H ? `<button type="button" dir="rtl" data-detail-range="1H">۱ س</button>` : ''}
          <button type="button" dir="rtl"${defaultRange === '1D' ? ' class="active"' : ''} data-detail-range="1D">۱ روزه</button>
          <button type="button" dir="rtl" data-detail-range="3D">۳ روزه</button>
          <button type="button" dir="rtl"${defaultRange === '1W' ? ' class="active"' : ''} data-detail-range="1W">۱ هفته</button>
          <button type="button" dir="rtl" data-detail-range="1M">۱ ماه</button>
          <button type="button" dir="rtl" data-detail-range="1Y">۱ سال</button>
          <button type="button" dir="rtl" data-detail-range="3Y">۳ سال</button>
          <button type="button" dir="rtl" data-detail-range="ALL">همه</button>
        </div>

        <div class="detail-tv-actions">
          <button class="btn detail-buy-btn" type="button" id="detailBuy"><span>خرید</span></button>
          <button class="btn detail-icon-btn detail-calc-btn" type="button" id="detailCalc" aria-label="تبدیل در مبدل" title="تبدیل در مبدل"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="2" width="16" height="20" rx="2"/><line x1="8" y1="6" x2="16" y2="6"/><line x1="8" y1="10" x2="8.01" y2="10"/><line x1="12" y1="10" x2="12.01" y2="10"/><line x1="16" y1="10" x2="16.01" y2="10"/><line x1="8" y1="14" x2="8.01" y2="14"/><line x1="12" y1="14" x2="12.01" y2="14"/><line x1="16" y1="14" x2="16.01" y2="14"/><line x1="8" y1="18" x2="12" y2="18"/><line x1="16" y1="18" x2="16.01" y2="18"/></svg><span>مبدل</span></button>
          <button class="btn detail-icon-btn" type="button" id="detailShare" aria-label="اشتراک‌گذاری نمودار" title="اشتراک‌گذاری نمودار"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg></button>
        </div>
      </div>

      <div class="detail-lohi-bar" dir="ltr">
        <div class="detail-lohi-end">
          <small>کمترین قیمت</small>
          <b id="detailLowPrice">${Number(a.dayLow) > 0 ? escapeHtml(formatPlainPrice(a, a.dayLow)) : '—'}</b>
        </div>
        <div class="detail-lohi-mid">
          <div class="detail-lohi-track">
            <span class="detail-lohi-dot" id="detailLoHiDot" style="left:50%"></span>
          </div>
          <small id="detailLoHiLabel">بازه امروز</small>
        </div>
        <div class="detail-lohi-end is-high">
          <small>بیشترین قیمت</small>
          <b id="detailHighPrice">${Number(a.dayHigh) > 0 ? escapeHtml(formatPlainPrice(a, a.dayHigh)) : '—'}</b>
        </div>
      </div>

      <div class="table-note" id="detailNote">در حال بارگذاری نمودار…</div>

      ${bubbleObj ? `
        <div class="detail-bubble-card ${bubbleVal >= 0 ? 'is-pos' : 'is-neg'}">
          <div class="detail-bubble-head">
            <div class="detail-bubble-info">
              <span class="detail-bubble-badge" aria-hidden="true">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.6a9.4 9.4 0 1 0 0 18.8 9.4 9.4 0 0 0 0-18.8Z"/><path d="M8.5 9.2a4.4 4.4 0 0 1 3.7-2.6"/><circle cx="15.8" cy="14.5" r="1" fill="currentColor" stroke="none"/></svg>
              </span>
              <div class="detail-bubble-title-wrap">
                <strong>${escapeHtml(bubbleObj.label || 'حباب')}</strong>
                <span class="detail-bubble-source-pill">${bubbleObj.isComputed ? 'انس و دلار' : 'منبع رسمی'}</span>
              </div>
            </div>
            <div class="detail-bubble-val">
              <b><bdi dir="ltr">${escapeHtml((bubbleVal >= 0 ? '+' : '') + formatEnPrice(bubbleVal, 0))}</bdi> <span>${bubbleUnit}</span></b>
              ${Number.isFinite(bubblePct) ? `<span class="detail-bubble-pct-pill" dir="ltr">${bubblePct >= 0 ? '+' : ''}${bubblePct.toFixed(1)}%</span>` : ''}
            </div>
          </div>
          <div class="detail-bubble-gauge" dir="ltr" aria-label="انحراف قیمت از ارزش ذاتی">
            <div class="detail-bubble-gauge-track">
              <span class="detail-bubble-gauge-center"></span>
              <span class="detail-bubble-gauge-fill" style="${bubbleBarStyle}"></span>
              <span class="detail-bubble-gauge-dot" style="left:${bubbleDotLeft}%"></span>
            </div>
            <div class="detail-bubble-gauge-labels" dir="ltr">
              <span>زیر ارزش ذاتی</span>
              <span>ارزش ذاتی</span>
              <span>بالای ارزش ذاتی</span>
            </div>
          </div>
          ${bubbleIntrinsic > 0 ? `
            <div class="detail-bubble-meta-row">
              <div class="detail-bubble-meta-cell">
                <small>ارزش ذاتی</small>
                <b dir="ltr">${escapeHtml(formatEnPrice(bubbleIntrinsic, 0))} <span>${bubbleUnit}</span></b>
              </div>
              <div class="detail-bubble-meta-divider"></div>
              <div class="detail-bubble-meta-cell">
                <small>قیمت بازار</small>
                <b dir="ltr">${escapeHtml(formatEnPrice(bubbleMarket, 0))} <span>${bubbleUnit}</span></b>
              </div>
            </div>
          ` : ''}
          <button type="button" class="detail-bubble-overlay-btn" id="detailBubbleOverlayToggle" aria-pressed="false">
            <span class="detail-bubble-overlay-lead">
              <span class="bubble-dash-swatch" aria-hidden="true"></span>
              <span>نمایش قیمت جهانی روی نمودار</span>
            </span>
            <span class="detail-bubble-overlay-switch" aria-hidden="true"></span>
          </button>
        </div>
      ` : ''}

      <div class="detail-tv-overview-card" role="region" aria-label="اطلاعات کلیدی">
        <div class="tv-ov-title">اطلاعات کلیدی</div>
        <div class="tv-ov-rows">
          <div class="tv-ov-row">
            <span class="tv-ov-label" id="detailCloseLabel">قیمت فعلی</span>
            <b class="tv-ov-val" id="detailClosePrice" data-detail-live>${quote(a)}</b>
          </div>
          <div class="tv-ov-row">
            <span class="tv-ov-label" id="detailOpenLabel">${openLabelInit}</span>
            <b class="tv-ov-val" id="detailOpenPrice">${openValInit > 0 ? quote(a, openValInit) : '—'}</b>
          </div>
          <div class="tv-ov-row">
            <span class="tv-ov-label">پایان روز قبل</span>
            <b class="tv-ov-val" id="detailPrevClose">${Number(a.prevClose) > 0 ? quote(a, a.prevClose) : '—'}</b>
          </div>
          <div class="tv-ov-row">
            <span class="tv-ov-label">بازه امروز</span>
            <b class="tv-ov-val" id="detailDayRangeText" dir="ltr">${(Number(a.dayLow) > 0 && Number(a.dayHigh) > 0) ? escapeHtml(`${formatPlainPrice(a, a.dayLow)} — ${formatPlainPrice(a, a.dayHigh)}`) : '—'}</b>
          </div>
          <div class="tv-ov-row">
            <span class="tv-ov-label" id="detailOvRangeLbl">بازه نمودار</span>
            <b class="tv-ov-val" id="detailSelRangeText" dir="ltr">—</b>
          </div>
          <div class="tv-ov-row">
            <span class="tv-ov-label" id="detailOvChgLbl">تغییر بازه</span>
            <b class="tv-ov-val" id="detailOverviewChg" dir="ltr">—</b>
          </div>
          <div class="tv-ov-row">
            <span class="tv-ov-label">میانگین بازه</span>
            <b class="tv-ov-val" id="detailAvgPrice">—</b>
          </div>
          <div class="tv-ov-row">
            <span class="tv-ov-label">دامنه نوسان بازه</span>
            <b class="tv-ov-val" id="detailRangeVolPct" dir="ltr">—</b>
          </div>
          <div class="tv-ov-row">
            <span class="tv-ov-label">${escapeHtml(altLabel || 'نرخ برابری')}</span>
            <b class="tv-ov-val is-accent">${altVal || '—'}</b>
          </div>
          <div class="tv-ov-row">
            <span class="tv-ov-label">واحد قیمت</span>
            <b class="tv-ov-val">${escapeHtml(specUnitText)}</b>
          </div>
          <div class="tv-ov-row">
            <span class="tv-ov-label">دسته‌بندی</span>
            <b class="tv-ov-val">${escapeHtml(catName(a.cat))}</b>
          </div>
          <div class="tv-ov-row">
            <span class="tv-ov-label">نماد</span>
            <b class="tv-ov-val" dir="ltr">${escapeHtml(symText)}</b>
          </div>
          <div class="tv-ov-row">
            <span class="tv-ov-label">تعداد نقاط ثبت‌شده</span>
            <b class="tv-ov-val" id="detailPointsCount">—</b>
          </div>
        </div>
      </div>

      <div class="detail-tv-overview-card detail-tv-source-card">
        <div class="tv-ov-title">منبع و وضعیت داده</div>
        <div class="detail-source-meta" id="detailSourceMeta">
          <div class="detail-meta-item"><small>منبع قیمت</small><b>—</b></div>
          <div class="detail-meta-item"><small>آخرین داده واقعی</small><b>—</b></div>
          <div class="detail-meta-item"><small>دقت نمونه‌برداری</small><b>—</b></div>
          <div class="detail-meta-item"><small>وضعیت داده</small><b>—</b></div>
        </div>
      </div>
    </div>
  `, (closeOpts) => {
    if (typeof cleanupAlertSlider === 'function') { try { cleanupAlertSlider(); } catch {} }
    if (typeof cleanupDetailSheet === 'function') { try { cleanupDetailSheet(); } catch {} }
    if (typeof resetDetailBubbleOverlay === 'function') resetDetailBubbleOverlay();
    restoreDefaultSeo();
    if (!closeOpts?.fromPopstate && detailPriorUrl !== null && location.pathname.startsWith('/price/')) {
      const restore = detailPriorUrl || '/';
      detailPriorUrl = null;
      try { history.replaceState({ darayiGuard: true }, '', restore); } catch {}
    } else {
      detailPriorUrl = null;
    }
  });
  if (typeof resetDetailBubbleOverlay === 'function') resetDetailBubbleOverlay();
  if (bubbleObj && bubbleObj.intrinsic > 0 && typeof activeDetailBubbleIntrinsic !== 'undefined') {
    activeDetailBubbleIntrinsic = Number(bubbleObj.intrinsic) || 0;
  }
  activeDetailId = id;
  updateDetailWatchBtn(id);
  cleanupDetailSheet = setupDetailSheetBehavior();

  // Interactive TradingView-style on-chart price alert slider + existing alert management
  cleanupAlertSlider = (() => {
    const modal = document.querySelector('#modalBackdrop .modal');
    const stage = $('#detailChartStage');
    const chartBox = $('#detailChart');
    const overlay = $('#detailAlertOverlay');
    const lineEl = $('#detailAlertDraftLine');
    const priceBtn = $('#detailAlertPriceBtn');
    const priceText = $('#detailAlertPriceText');
    const priceInput = $('#detailAlertPriceInput');
    const handle = $('#detailAlertDragHandle');
    const confirmBtn = $('#detailAlertConfirmBtn');
    const deleteBtn = $('#detailAlertDeleteBtn');
    const toolbarBtns = $('#detailToolbarBtns');
    const hintEl = $('#detailAlertHint');
    const alertBtn = $('#detailAlert');
    const countEl = $('#detailAlertCount');
    const popoverEl = $('#detailAlertPopover');
    if (!modal || !stage || !overlay || !lineEl || !priceBtn || !priceText || !priceInput || !handle || !confirmBtn || !alertBtn) {
      return () => {};
    }

    let drafting = false;
    let draftPrice = 0; // stored in asset native currency (IRT for domestic, USDT for crypto)
    let editingAlertId = null;
    let popoverOpen = false;
    let draggingLine = false;
    let editingInput = false;

    const getAssetAlerts = () => (
      Array.isArray(state.alerts)
        ? state.alerts.filter((al) => al && al.assetId === id && Number(al.price) > 0)
        : []
    );
    const toAssetNativePrice = (al) => {
      const raw = Number(al?.price) || 0;
      if (!(raw > 0)) return 0;
      const alCur = al.currency || a.currency || 'IRT';
      if (alCur === a.currency) return raw;
      const usdtRate = Number(asset('usdt')?.price) || 0;
      if (alCur === 'IRT' && a.currency === 'USDT' && usdtRate > 0) return raw / usdtRate;
      if (alCur === 'USDT' && a.currency === 'IRT' && usdtRate > 0) return raw * usdtRate;
      return raw;
    };
    const getUnitMult = () => (a.currency === 'IRT' && typeof rialOn === 'function' && rialOn() ? 10 : 1);
    const getScale = () => {
      if (typeof activeDetailChartScale !== 'undefined' && activeDetailChartScale && activeDetailChartScale.assetId === id) {
        return activeDetailChartScale;
      }
      const p = Number(a.price) > 0 ? Number(a.price) : 100;
      return { assetId: id, currency: a.currency || 'IRT', min: p * 0.96, max: p * 1.04, span: p * 0.08, currentPrice: p };
    };
    const formatDraftPrice = (nativeVal) => {
      const displayVal = Number(nativeVal) * getUnitMult();
      if (!(displayVal > 0)) return '—';
      const dec = displayVal >= 1000 ? 0 : (displayVal >= 1 ? (countDecimals(displayVal) > 0 ? Math.min(4, countDecimals(displayVal)) : 2) : Math.min(6, Math.max(2, countDecimals(displayVal))));
      return formatEnPrice(displayVal, dec);
    };
    const syncAlertBadge = () => {
      const list = getAssetAlerts();
      const cnt = list.length;
      alertBtn.classList.toggle('has-alerts', cnt > 0);
      if (countEl) {
        countEl.textContent = cnt > 0 ? String(cnt) : '';
        countEl.hidden = cnt === 0;
      }
      alertBtn.setAttribute('aria-label', cnt > 0 ? `مدیریت هشدارهای قیمت (${cnt})` : 'ثبت هشدار قیمت');
      alertBtn.setAttribute('title', cnt > 0 ? 'انتخاب، ویرایش یا حذف هشدار قیمت' : 'ثبت هشدار قیمت');
    };
    const closePopover = () => {
      popoverOpen = false;
      if (popoverEl) popoverEl.hidden = true;
    };
    const renderAlertPopover = () => {
      if (!popoverEl) return;
      const list = getAssetAlerts();
      if (!list.length) {
        closePopover();
        return;
      }
      const unitLbl = quoteUnit(a);
      popoverEl.innerHTML = `
        <div class="detail-alert-pop-head">
          <span>هشدارهای این دارایی</span>
          <button type="button" class="detail-alert-new-btn" id="detailAlertAddNewBtn">＋ هشدار جدید</button>
        </div>
        <div class="detail-alert-pop-list">
          ${list.map((al) => {
            const pText = formatDraftPrice(toAssetNativePrice(al));
            const triggered = Boolean(al.triggeredAt);
            const isActiveEdit = drafting && editingAlertId === al.id;
            return `<div class="detail-alert-item${isActiveEdit ? ' is-selected' : ''}${triggered ? ' is-triggered' : ''}">
              <button type="button" class="detail-alert-select-btn" data-alert-select="${escapeHtml(al.id)}">
                <span class="detail-alert-item-price" dir="ltr">${escapeHtml(pText)} <small>${escapeHtml(unitLbl)}</small></span>
                <span class="detail-alert-item-state">${triggered ? 'رسیده ✓' : 'فعال'}</span>
              </button>
              <button type="button" class="detail-alert-del-btn" data-alert-del="${escapeHtml(al.id)}" aria-label="حذف هشدار" title="حذف هشدار">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
              </button>
            </div>`;
          }).join('')}
        </div>
      `;
    };
    const openPopover = () => {
      renderAlertPopover();
      if (!popoverEl || !getAssetAlerts().length) return;
      popoverOpen = true;
      popoverEl.hidden = false;
    };
    const priceToTopPct = (nativeVal) => {
      const sc = getScale();
      const gy = 168 - ((nativeVal - sc.min) / (sc.span || 1)) * 140;
      const clampedGy = Math.max(12, Math.min(168, gy));
      return (clampedGy / 180) * 100;
    };
    const clientYToPrice = (clientY) => {
      const rect = stage.getBoundingClientRect();
      const h = rect.height || 220;
      const py = Math.max(10, Math.min(h - 10, clientY - rect.top));
      const gy = (py / h) * 180;
      const sc = getScale();
      const raw = sc.min + ((168 - gy) / 140) * sc.span;
      return Math.max(sc.min * 0.5, raw);
    };
    const syncDraftUI = () => {
      lineEl.style.top = priceToTopPct(draftPrice).toFixed(2) + '%';
      priceText.textContent = formatDraftPrice(draftPrice);
    };
    const stopInputEdit = (commit = true) => {
      if (!editingInput) return;
      editingInput = false;
      if (commit) {
        const parsed = parseValue(priceInput.value);
        if (parsed > 0) {
          draftPrice = parsed / getUnitMult();
        }
      }
      priceInput.hidden = true;
      priceBtn.hidden = false;
      syncDraftUI();
    };
    const closeDraft = () => {
      if (!drafting) return;
      stopInputEdit(false);
      drafting = false;
      editingAlertId = null;
      draggingLine = false;
      overlay.hidden = true;
      if (deleteBtn) deleteBtn.hidden = true;
      modal.classList.remove('is-alert-drafting');
      if (toolbarBtns) toolbarBtns.hidden = false;
      if (hintEl) hintEl.hidden = true;
    };
    const openDraft = (existingAlert = null) => {
      if (!state.user || !state.user.remote) {
        toast('برای تنظیم هشدار ابتدا باید وارد حساب کاربری شوید.');
        authModal('login');
        return;
      }
      closePopover();
      const sc = getScale();
      if (existingAlert && existingAlert.id) {
        editingAlertId = existingAlert.id;
        draftPrice = toAssetNativePrice(existingAlert) || (sc.currentPrice > 0 ? sc.currentPrice : (sc.min + sc.span * 0.5));
        if (deleteBtn) deleteBtn.hidden = false;
        if (hintEl) hintEl.textContent = 'خط هشدار را جابه‌جا کنید، تایید یا حذف بزنید';
      } else {
        editingAlertId = null;
        draftPrice = sc.currentPrice > 0 ? sc.currentPrice : (sc.min + sc.span * 0.5);
        // Place slightly inside visible range so the handle & price pill sit cleanly on-screen
        if (Math.abs(priceToTopPct(draftPrice) - 50) > 36) {
          draftPrice = sc.min + sc.span * 0.5;
        }
        if (deleteBtn) deleteBtn.hidden = true;
        if (hintEl) hintEl.textContent = 'برای انصراف خارج از خط هشدار بزنید';
      }
      drafting = true;
      editingInput = false;
      priceInput.hidden = true;
      priceBtn.hidden = false;
      overlay.hidden = false;
      modal.classList.add('is-alert-drafting');
      if (toolbarBtns) toolbarBtns.hidden = true;
      if (hintEl) hintEl.hidden = false;
      syncDraftUI();
    };
    const deleteAlertById = (targetId) => {
      if (!targetId || !Array.isArray(state.alerts)) return;
      const idx = state.alerts.findIndex((al) => al && al.id === targetId);
      if (idx < 0) return;
      state.alerts.splice(idx, 1);
      if (editingAlertId === targetId) closeDraft();
      persist();
      renderAll();
      if (typeof drawDetail === 'function') drawDetail();
      syncAlertBadge();
      if (popoverOpen) {
        if (getAssetAlerts().length) renderAlertPopover();
        else closePopover();
      }
      toast('هشدار حذف شد');
    };
    const saveDraftAlert = () => {
      if (editingInput) stopInputEdit(true);
      if (!(draftPrice > 0)) {
        toast('قیمت هدف معتبر نیست.');
        return;
      }
      const curNow = Number(a.price) > 0 ? Number(a.price) : getScale().currentPrice;
      const direction = (curNow > 0 && draftPrice < curNow) ? 'below' : 'above';
      if (!Array.isArray(state.alerts)) state.alerts = [];
      const existingIdx = editingAlertId ? state.alerts.findIndex((al) => al && al.id === editingAlertId) : -1;
      const data = {
        id: existingIdx >= 0 ? state.alerts[existingIdx].id : uid(),
        assetId: id,
        direction,
        price: draftPrice,
        currency: a.currency || 'IRT',
        triggeredAt: null
      };
      if (existingIdx >= 0) state.alerts[existingIdx] = data;
      else state.alerts.push(data);
      if (!state.featured.includes(id)) {
        state.featured.push(id);
        state.featuredCustomized = true;
      }
      state.watch = state.featured.slice();
      closeDraft();
      evaluateAlerts();
      persist();
      renderAll();
      if (typeof drawDetail === 'function') drawDetail();
      syncAlertBadge();
      toast(existingIdx >= 0 ? 'هشدار قیمت ویرایش شد' : 'هشدار قیمت ذخیره شد');
    };

    const onHandleDown = (e) => {
      if (!drafting) return;
      e.preventDefault();
      e.stopPropagation();
      draggingLine = true;
      handle.classList.add('is-dragging');
      try { handle.setPointerCapture(e.pointerId); } catch {}
    };
    const onHandleMove = (e) => {
      if (!draggingLine || !drafting) return;
      e.preventDefault();
      e.stopPropagation();
      draftPrice = clientYToPrice(e.clientY);
      syncDraftUI();
    };
    const onHandleUp = (e) => {
      if (!draggingLine) return;
      e.stopPropagation();
      draggingLine = false;
      handle.classList.remove('is-dragging');
    };
    const onHandleTouchStart = (e) => {
      if (!drafting || !e.touches?.length) return;
      e.preventDefault();
      e.stopPropagation();
      draggingLine = true;
      handle.classList.add('is-dragging');
    };
    const onHandleTouchMove = (e) => {
      if (!draggingLine || !drafting || !e.touches?.length) return;
      e.preventDefault();
      e.stopPropagation();
      draftPrice = clientYToPrice(e.touches[0].clientY);
      syncDraftUI();
    };
    const onHandleTouchEnd = () => {
      if (!draggingLine) return;
      draggingLine = false;
      handle.classList.remove('is-dragging');
    };

    const onPriceClick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!drafting) return;
      editingInput = true;
      priceBtn.hidden = true;
      priceInput.hidden = false;
      const mult = getUnitMult();
      const rawVal = draftPrice * mult;
      const cleanStr = rawVal >= 1000 ? String(Math.round(rawVal)) : String(+rawVal.toPrecision(6));
      priceInput.value = groupedValue(cleanStr);
      priceInput.focus();
      try { priceInput.select(); } catch {}
    };
    const onInputInput = () => {
      const old = priceInput.value, start = priceInput.selectionStart;
      const next = groupedValue(old);
      if (next !== old) {
        const delta = next.length - old.length;
        priceInput.value = next;
        try { priceInput.setSelectionRange(Math.max(0, (start || 0) + delta), Math.max(0, (start || 0) + delta)); } catch {}
      }
      const parsed = parseValue(priceInput.value);
      if (parsed > 0) {
        draftPrice = parsed / getUnitMult();
        lineEl.style.top = priceToTopPct(draftPrice).toFixed(2) + '%';
      }
    };
    const onInputKey = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        stopInputEdit(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        stopInputEdit(false);
      }
    };
    const onInputBlur = () => { stopInputEdit(true); };

    const onConfirmPointerDown = (e) => {
      if (editingInput) e.preventDefault();
    };
    const onConfirmClick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      saveDraftAlert();
    };
    const onDeleteBtnClick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (editingAlertId) deleteAlertById(editingAlertId);
    };
    const onPopoverClick = (e) => {
      const addNew = e.target.closest('#detailAlertAddNewBtn');
      if (addNew) {
        e.preventDefault();
        e.stopPropagation();
        openDraft(null);
        return;
      }
      const delBtn = e.target.closest('[data-alert-del]');
      if (delBtn) {
        e.preventDefault();
        e.stopPropagation();
        deleteAlertById(delBtn.dataset.alertDel);
        return;
      }
      const selBtn = e.target.closest('[data-alert-select]');
      if (selBtn) {
        e.preventDefault();
        e.stopPropagation();
        const found = getAssetAlerts().find((al) => al.id === selBtn.dataset.alertSelect);
        if (found) openDraft(found);
      }
    };
    const onSavedTagClick = (e) => {
      const tag = e.target.closest('.chart-alert-saved-tag[data-alert-id]');
      if (!tag) return;
      e.preventDefault();
      e.stopPropagation();
      const found = getAssetAlerts().find((al) => al.id === tag.dataset.alertId);
      if (found) openDraft(found);
    };
    const onOutsideClick = (e) => {
      if (popoverOpen && !e.target.closest('#detailAlertPopover, #detailAlert')) {
        closePopover();
      }
      if (!drafting) return;
      if (e.target.closest('#detailAlertDraftLine, #detailAlert, #detailAlertPopover, .chart-alert-saved-tag')) return;
      closeDraft();
    };
    const onEscDraft = (e) => {
      if (e.key !== 'Escape') return;
      if (popoverOpen) {
        e.preventDefault();
        e.stopPropagation();
        closePopover();
        return;
      }
      if (!drafting) return;
      e.preventDefault();
      e.stopPropagation();
      closeDraft();
    };

    alertBtn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!state.user || !state.user.remote) {
        toast('برای تنظیم هشدار ابتدا باید وارد حساب کاربری شوید.');
        authModal('login');
        return;
      }
      if (drafting) {
        closeDraft();
        return;
      }
      const list = getAssetAlerts();
      if (list.length > 0) {
        if (popoverOpen) closePopover();
        else openPopover();
      } else {
        openDraft(null);
      }
    };
    syncAlertBadge();
    handle.addEventListener('pointerdown', onHandleDown);
    handle.addEventListener('pointermove', onHandleMove);
    handle.addEventListener('pointerup', onHandleUp);
    handle.addEventListener('pointercancel', onHandleUp);
    handle.addEventListener('touchstart', onHandleTouchStart, { passive: false });
    handle.addEventListener('touchmove', onHandleTouchMove, { passive: false });
    handle.addEventListener('touchend', onHandleTouchEnd);
    handle.addEventListener('touchcancel', onHandleTouchEnd);
    priceBtn.addEventListener('click', onPriceClick);
    priceInput.addEventListener('input', onInputInput);
    priceInput.addEventListener('keydown', onInputKey);
    priceInput.addEventListener('blur', onInputBlur);
    confirmBtn.addEventListener('pointerdown', onConfirmPointerDown);
    confirmBtn.addEventListener('click', onConfirmClick);
    deleteBtn?.addEventListener('click', onDeleteBtnClick);
    popoverEl?.addEventListener('click', onPopoverClick);
    chartBox?.addEventListener('click', onSavedTagClick);
    modal.addEventListener('click', onOutsideClick, true);
    window.addEventListener('keydown', onEscDraft, true);

    return () => {
      modal.classList.remove('is-alert-drafting');
      handle.removeEventListener('pointerdown', onHandleDown);
      handle.removeEventListener('pointermove', onHandleMove);
      handle.removeEventListener('pointerup', onHandleUp);
      handle.removeEventListener('pointercancel', onHandleUp);
      handle.removeEventListener('touchstart', onHandleTouchStart);
      handle.removeEventListener('touchmove', onHandleTouchMove);
      handle.removeEventListener('touchend', onHandleTouchEnd);
      handle.removeEventListener('touchcancel', onHandleTouchEnd);
      priceBtn.removeEventListener('click', onPriceClick);
      priceInput.removeEventListener('input', onInputInput);
      priceInput.removeEventListener('keydown', onInputKey);
      priceInput.removeEventListener('blur', onInputBlur);
      confirmBtn.removeEventListener('pointerdown', onConfirmPointerDown);
      confirmBtn.removeEventListener('click', onConfirmClick);
      deleteBtn?.removeEventListener('click', onDeleteBtnClick);
      popoverEl?.removeEventListener('click', onPopoverClick);
      chartBox?.removeEventListener('click', onSavedTagClick);
      modal.removeEventListener('click', onOutsideClick, true);
      window.removeEventListener('keydown', onEscDraft, true);
    };
  })();

  const candleBtn = $('#detailCandleToggle');
  if (candleBtn) {
    candleBtn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      toast('نمای کندل‌استیک به‌زودی فعال می‌شود');
    };
  }

  const bubbleToggleBtn = $('#detailBubbleOverlayToggle');
  if (bubbleToggleBtn) {
    bubbleToggleBtn.onclick = () => {
      detailBubbleOverlayOn = !detailBubbleOverlayOn;
      detailBubbleOverlayAssetId = detailBubbleOverlayOn ? id : null;
      activeDetailBubbleOverlay = null;
      bubbleToggleBtn.classList.toggle('active', detailBubbleOverlayOn);
      bubbleToggleBtn.setAttribute('aria-pressed', String(detailBubbleOverlayOn));
      if (typeof refreshDetailBubbleOverlay === 'function') {
        refreshDetailBubbleOverlay(a);
      }
      if (detailBubbleOverlayOn) {
        const sb = document.querySelector('#modalBackdrop .detail-scroll-body');
        if (sb && sb.scrollTop > 40) {
          try { sb.scrollTo({ top: 0, behavior: 'smooth' }); } catch { sb.scrollTop = 0; }
        }
        toast('نمودار نقطه‌چین قیمت جهانی روی نمودار فعال شد');
      }
    };
  }

  $('#detailBuy').onclick = () => buyForm(null, id);
  if ($('#detailShare')) $('#detailShare').onclick = () => {
    if (typeof openAssetShareCard === 'function') openAssetShareCard(a);
  };
  $('#detailCalc').onclick = () => {
    closeModal();
    convFromId = id;
    goto('market');
    updateConverterButtonsUI();
    calculateConversion();
    setTimeout(() => {
      const amtEl = $('#convAmount');
      if (amtEl) {
        amtEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        amtEl.focus({ preventScroll: true });
        try { amtEl.select(); } catch {}
      }
    }, 90);
  };
  $('#detailWatch').onclick = (e) => {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    toggleWatch(id);
  };
  $('#detailRanges').addEventListener('click', e => {
    const b = e.target.closest('[data-detail-range]');
    if (!b) return;
    $$('#detailRanges button').forEach(x => x.classList.toggle('active', x === b));
    if (typeof activeDetailBubbleOverlay !== 'undefined') activeDetailBubbleOverlay = null;
    loadChart(a, b.dataset.detailRange, false);
  });
  loadChart(a, defaultRange, true);
}
function updateDetailWatchBtn(id){
  const btn = $('#detailWatch');
  if (!btn) return;
  const watched = Array.isArray(state.featured) && state.featured.includes(id);
  const label = watched ? 'حذف از واچ‌لیست' : 'افزودن به واچ‌لیست';
  btn.classList.toggle('detail-watch-active', watched);
  btn.setAttribute('aria-pressed', String(watched));
  btn.setAttribute('aria-label', label);
  btn.setAttribute('title', label);
  btn.innerHTML = watched
    ? `<svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`
    : `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`;
}
function setupFeaturedDrag(){const grid=$('#featuredGrid');if(!grid)return;let pend=null,raf=0,px=0,py=0;const reduce=matchMedia('(prefers-reduced-motion:reduce)').matches;
const cards=()=>[...grid.querySelectorAll('.market-card,.market-list-row')];
const inside=c=>{const r=c.getBoundingClientRect();return px>=r.left&&px<=r.right&&py>=r.top&&py<=r.bottom};
function cancelPend(){if(pend){clearTimeout(pend.timer);pend=null}}
function flip(list,before){if(reduce||!list[0]||!list[0].animate)return;list.forEach((c,i)=>{const b=c.getBoundingClientRect(),dx=before[i].left-b.left,dy=before[i].top-b.top;if(dx||dy)c.animate([{transform:`translate(${dx}px,${dy}px)`},{transform:'none'}],{duration:180,easing:'ease'})})}
function hit(){if(!fd||performance.now()<fd.lock)return;const list=cards(),t=list.find(c=>c!==fd.card&&inside(c));if(!t)return;const before=list.map(c=>c.getBoundingClientRect());if(list.indexOf(fd.card)<list.indexOf(t))t.after(fd.card);else t.before(fd.card);flip(list,before);fd.lock=performance.now()+200}
function move(){fd.ghost.style.transform=`translate(${px-fd.ox}px,${py-fd.oy}px) scale(1.04)`;hit()}
function tick(){if(!fd)return;const h=innerHeight;let dy=0;if(py<90)dy=-Math.ceil((90-py)/6);else if(py>h-120)dy=Math.ceil((py-(h-120))/6);if(dy)scrollBy(0,Math.max(-18,Math.min(18,dy)));hit();raf=requestAnimationFrame(tick)}
function start(){const c=pend.card,r=c.getBoundingClientRect(),g=c.cloneNode(true);g.classList.add('drag-ghost');g.removeAttribute('data-detail');g.style.width=r.width+'px';g.style.height=r.height+'px';document.body.appendChild(g);
fd={card:c,ghost:g,ox:pend.x-r.left,oy:pend.y-r.top,lock:0,orig:state.featured.join()};clearTimeout(pend.timer);pend=null;c.classList.add('drag-placeholder');document.body.classList.add('is-reordering');document.documentElement.style.scrollBehavior='auto';navigator.vibrate?.(15);move();tick()}
function end(commit){if(!fd)return;const f=fd;cancelAnimationFrame(raf);if(commit){state.featured=cards().map(c=>c.dataset.detail);state.watch=state.featured.slice();state.featuredCustomized=true;persist()}f.ghost.remove();document.body.classList.remove('is-reordering');document.documentElement.style.scrollBehavior='';fd=null;renderFeatured();if(commit&&state.featured.join()!==f.orig)toast('ترتیب جدید ذخیره شد');suppress=true;setTimeout(()=>{suppress=false},350)}
grid.addEventListener('pointerdown',e=>{if(!e.isPrimary||(e.pointerType==='mouse'&&e.button!==0)||pend||fd)return;const card=e.target.closest('.market-card,.market-list-row');if(!card)return;px=e.clientX;py=e.clientY;pend={card,id:e.pointerId,x:px,y:py,type:e.pointerType,timer:0};if(e.pointerType==='mouse'){try{card.setPointerCapture(e.pointerId)}catch{}}else pend.timer=setTimeout(()=>{if(pend)start()},320)});
grid.addEventListener('pointermove',e=>{if(!e.isPrimary)return;px=e.clientX;py=e.clientY;if(fd){move();return}if(!pend)return;const d=Math.hypot(px-pend.x,py-pend.y);if(pend.type==='mouse'){if(d>5)start()}else if(d>8)cancelPend()});
grid.addEventListener('pointerup',e=>{if(!e.isPrimary)return;if(fd)end(true);else cancelPend()});
grid.addEventListener('pointercancel',e=>{if(!e.isPrimary)return;if(fd)end(false);else cancelPend()});
grid.addEventListener('touchmove',e=>{if(fd)e.preventDefault()},{passive:false});
grid.addEventListener('contextmenu',e=>{if(pend||fd)e.preventDefault()});
grid.addEventListener('click',e=>{if(suppress){e.preventDefault();e.stopPropagation()}},true);
addEventListener('blur',()=>{if(fd)end(false);cancelPend()})}
function toggleWatch(id){
  if(typeof id!=='string'||!/^[a-z0-9_]{1,64}$/.test(id))return;
  const cur=Array.isArray(state.featured)?[...new Set(state.featured)]:DEFAULT_FEATURED.slice();
  const exists=cur.includes(id);
  if(exists){
    if(cur.length<=1){toast('حداقل یک ارز باید در واچ‌لیست باقی بماند');return;}
    state.featured=cur.filter(x=>x!==id);
  }else{
    state.featured=[...cur,id];
  }
  state.watch=state.featured.slice();
  state.featuredCustomized=true;
  sanitizeState();
  persist();
  if(state.user&&state.user.remote&&!syncBlocked&&!syncConflict&&navigator.onLine!==false){
    clearTimeout(syncTimer);
    pushRemote();
  }
  renderAll();
  toast(state.featured.includes(id)?'به واچ‌لیست اضافه شد':'از واچ‌لیست حذف شد');
  if($('#modalBackdrop').classList.contains('open')&&activeDetailId===id){
    if($('#detailWatch'))updateDetailWatchBtn(id);else detail(id);
  }
}
