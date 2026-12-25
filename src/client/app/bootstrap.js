// @module app/bootstrap — Global event listeners, privacy/theme/backup controls, splash callback, initial data boot, refresh timers, back guard, pull-to-refresh
function download(name,data){const blob=new Blob([JSON.stringify(data,null,2)],{type:'application/json'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000)}
// Drag and drop is implemented in the dedicated order modal; this avoids accidental card taps on mobile.
$$('[data-page]').forEach(b=>b.addEventListener('click',()=>goto(b.dataset.page)));document.addEventListener('click',e=>{const google=e.target.closest('.google-btn');if(google){e.preventDefault();e.stopPropagation();handleGoogleSignIn($('#aEmail')?.value||'');return}const mm=e.target.closest('[data-more-market]');if(mm){marketLimit+=60;renderMarket();return}const pick=e.target.closest('[data-pick-asset]');if(pick){const hidden=pick.closest('.asset-picker')?.querySelector('input[type=hidden]');if(hidden)hidden.value=pick.dataset.pickAsset;const ap=$('#alertPrice'),pa=asset(pick.dataset.pickAsset);if(ap&&!ap.dataset.touched)ap.value=groupedValue(String((pa.price||0)*(pa.currency==='IRT'&&rialOn()?10:1)));if($('#alertUnit')&&pa)$('#alertUnit').textContent='قیمت هدف ('+quoteUnit(pa)+')';if($('#alertCurRefVal')&&pa)$('#alertCurRefVal').textContent=pa.price>0?quote(pa):'نامشخص';if($('#alertUseCurrentBtn')&&pa)$('#alertUseCurrentBtn').disabled=!(pa.price>0);$$('[data-pick-asset]').forEach(b=>b.setAttribute('aria-checked',String(b===pick)));}});document.addEventListener('click',e=>{const retry=e.target.closest('[data-retry-alert]');if(retry){retry.disabled=true;api('/api/me/alerts/'+encodeURIComponent(retry.dataset.retryAlert)+'/retry',{method:'POST'}).then(()=>{const a=state.alerts.find(a=>a.id===retry.dataset.retryAlert);if(a){a.attempts=0;a.triggeredAt=null;}toast('هشدار دوباره در صف بررسی قرار گرفت.');}).catch(()=>{retry.disabled=false;toast('تلاش مجدد ثبت نشد.');});return}const go=e.target.closest('[data-goto]');if(go){goto(go.dataset.goto);return}const buy=e.target.closest('[data-open-buy]');if(buy){buyForm();return}const d=e.target.closest('[data-detail]');if(d&&!e.target.closest('[data-watch]')&&!e.target.closest('[data-featured-handle]')&&!e.target.closest('[data-unwatch]')){if(d.tagName==='A')e.preventDefault();detail(d.dataset.detail);return}const w=e.target.closest('[data-watch]');if(w){e.stopPropagation();toggleWatch(w.dataset.watch);return}const del=e.target.closest('[data-delete-holding]');if(del){askConfirm('این خرید حذف شود؟',()=>{const id=del.dataset.deleteHolding;const next=state.holdings.filter(h=>h.id!==id);try{ledger(next)}catch(e){toast(e.message);return}state.holdings=next;persist();renderAll();toast('خرید حذف شد')});return}const edit=e.target.closest('[data-edit-holding]');if(edit){buyForm(edit.dataset.editHolding);return}const da=e.target.closest('[data-del-alert]');if(da){e.stopPropagation();state.alerts.splice(Number(da.dataset.delAlert),1);persist();renderAll();toast('هشدار حذف شد');return}const ea=e.target.closest('[data-edit-alert]');if(ea){alertForm(null,Number(ea.dataset.editAlert));return}const uw=e.target.closest('[data-unwatch]');if(uw){e.stopPropagation();toggleWatch(uw.dataset.unwatch);}});
if ($('#editFeatured')) $('#editFeatured').onclick=featuredPicker;
if ($('#loginBtn')) $('#loginBtn').onclick=loginForm;
addEventListener('resize',fitHero);
document.fonts?.ready.then(fitHero);
if ($('#quickAdd')) $('#quickAdd').onclick=()=>buyForm();
if ($('#addHolding')) $('#addHolding').onclick=()=>buyForm();
if ($('#newAlert')) $('#newAlert').onclick=()=>alertForm();
if ($('#watchNewAlert')) $('#watchNewAlert').onclick=()=>alertForm();
if ($('#portfolioRanges')) $('#portfolioRanges').addEventListener('click',e=>{const b=e.target.closest('[data-range]');if(!b)return;portfolioRange=b.dataset.range;$$('#portfolioRanges button').forEach(x=>x.classList.toggle('active',x.dataset.range===portfolioRange));renderSnapshots($('#portfolioHistoryChart'),portfolioRange);});
if ($('#portfolioUnitBtn')) $('#portfolioUnitBtn').addEventListener('click',openPortfolioUnitModal);
if ($('#closeModal')) $('#closeModal').onclick=closeModal;
if ($('#modalBackdrop')) $('#modalBackdrop').addEventListener('click',e=>{
  if(e.target!==$('#modalBackdrop'))return;
  const as=$('#buyAssetSheet'),cs=$('#buyCalendarSheet');
  if(as&&!as.hidden){as.hidden=true;$('#assetPickerBtn')?.setAttribute('aria-expanded','false');return;}
  if(cs&&!cs.hidden){cs.hidden=true;$('#buyDateTrigger')?.setAttribute('aria-expanded','false');return;}
  closeModal();
});
document.addEventListener('keydown',e=>{if(e.key==='Escape')closeModal()});
if ($('#marketSearch')) $('#marketSearch').addEventListener('input',e=>{state.query=e.target.value;renderMarket()});
if ($('#marketFilters')) $('#marketFilters').addEventListener('click',e=>{const b=e.target.closest('[data-filter]');if(!b)return;state.filter=b.dataset.filter;renderMarket()});
if ($('#marketSortSelect')) $('#marketSortSelect').addEventListener('change',e=>{marketSort=e.target.value;renderMarket()});
if ($('#marketViewToggle')) $('#marketViewToggle').addEventListener('click',e=>{const b=e.target.closest('[data-vmode]');if(!b)return;marketViewMode=b.dataset.vmode;renderMarket()});
if ($('#convAmount')) $('#convAmount').addEventListener('input', calculateConversion);
if ($('#convFromBtn')) $('#convFromBtn').onclick = () => openConverterAssetModal('from');
if ($('#convToBtn')) $('#convToBtn').onclick = () => openConverterAssetModal('to');
let convSwapAngle = 0;
if ($('#convSwapBtn')) $('#convSwapBtn').onclick = (e) => {
  const btn = e?.currentTarget || $('#convSwapBtn');
  const tmp = convFromId;
  convFromId = convToId;
  convToId = tmp;
  updateConverterButtonsUI();
  convSwapAngle += 180;
  const svg = btn?.querySelector('svg');
  if (svg) svg.style.transform = `rotate(${convSwapAngle}deg)`;
  if (btn) {
    btn.classList.remove('is-swapping');
    void btn.offsetWidth;
    btn.classList.add('is-swapping');
  }
  try { btn?.blur(); } catch {}
};
const focusConverterFromCard = () => {
  const inp = $('#convAmount');
  if (!inp) return;
  try {
    inp.focus({ preventScroll: true });
    const len = inp.value ? inp.value.length : 0;
    if (typeof inp.setSelectionRange === 'function') inp.setSelectionRange(len, len);
  } catch {
    try { inp.focus(); } catch {}
  }
};
const navigateToCalculator = (pushPath = false) => {
  goto('market');
  if (pushPath) {
    try { history.pushState({ page: 'calculator' }, '', '/calculator'); } catch {}
  }
  document.title = 'ماشین حساب تبدیل ارز، طلا، سکه و رمزارز — مالِت';
  setTimeout(() => {
    const card = $('#marketConverterCard') || $('.market-converter-card');
    if (card && typeof card.scrollIntoView === 'function') {
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    focusConverterFromCard();
  }, 60);
};
document.addEventListener('click', (e) => {
  const calcLink = e.target.closest('[data-goto-calc]');
  if (calcLink) {
    e.preventDefault();
    navigateToCalculator(true);
    return;
  }
  const convCard = e.target.closest('.conv-card-from, .conv-card-to');
  if (convCard && !e.target.closest('#convFromBtn') && !e.target.closest('#convToBtn') && !e.target.closest('button')) {
    focusConverterFromCard();
  }
});
let deferredInstallPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
});
updateConverterButtonsUI();
if ($('#refreshBtn')) $('#refreshBtn').onclick=syncCrypto;
if ($('#syncNow')) $('#syncNow').onclick=syncCrypto;
if ($('#themeSelect')) $('#themeSelect').onchange=e=>{state.theme=e.target.value;persist();renderAll()};
if ($('#unitSelect')) $('#unitSelect').onchange=e=>{state.unit=e.target.value;persist();renderAll()};
if ($('#adminTabs')) {
  $('#adminTabs').addEventListener('click', e => {
    const b = e.target.closest('[data-admin-tab]');
    if (!b) return;
    activeAdminTab = b.dataset.adminTab;
    renderAdmin();
  });
}
if ($('#adminRefreshFeeds')) {
  $('#adminRefreshFeeds').onclick = async () => {
    try {
      await api('/api/admin/refresh-prices', { method: 'POST' });
      await loadPrices(true);
      toast('فیدها به‌روز شدند');
      renderAdmin();
    } catch (e) {
      toast('خطا در به‌روزرسانی: ' + e.message);
    }
  };
}
function updatePrivacyUI(){
  document.body.classList.toggle('hide-value',!!state.privacy);
  const pBtn=$('#privacyBtn');
  if(pBtn){
    pBtn.innerHTML=state.privacy?
      `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/></svg>`:
      `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`;
  }
  const pSw=$('#privacySwitch');
  if(pSw)pSw.classList.toggle('on',!!state.privacy);
}
function togglePrivacy(){state.privacy=!state.privacy;persist();renderAll();updatePrivacyUI();}
if ($('#privacyBtn')) $('#privacyBtn').onclick=togglePrivacy;
if ($('#portfolioShareBtn')) $('#portfolioShareBtn').onclick=()=>{if(typeof openPortfolioShareCard==='function')openPortfolioShareCard();};
if ($('#themeBtn')) $('#themeBtn').onclick=()=>{state.theme=state.theme==='dark'?'light':'dark';persist();renderAll()};
if ($('#backupBtn')) $('#backupBtn').onclick=()=>download('darayi-backup.json',{version:6,exportedAt:new Date().toISOString(),state,snapshots});if ($('#exportBtn')) $('#exportBtn').onclick=$('#backupBtn').onclick;$('#importBtn').onclick=()=>$('#importFile').click();$('#importFile').onchange=async e=>{const f=e.target.files[0];if(!f)return;try{const d=JSON.parse(await f.text()),s=d.state||d;if(!Array.isArray(s.holdings)||!Array.isArray(s.watch))throw Error('invalid');const oldState=state;state={...state,...s,user:state.user,ownerEmail:state.ownerEmail};if(Array.isArray(s.featured))state.featuredCustomized=true;sanitizeState();try{ledger()}catch(e){state=oldState;throw e}if(Array.isArray(d.snapshots))snapshots=d.snapshots.filter(p=>Array.isArray(p)&&p.length===2&&p.every(Number.isFinite));saveSnapshotsFor(state.ownerEmail,snapshots);persist();renderAll();toast('پشتیبان بازیابی شد')}catch{toast('فایل پشتیبان معتبر نیست')}e.target.value=''};$('#clearData').onclick=()=>{askConfirm('همهٔ خریدها، هشدارها و تنظیمات ذخیره‌شده روی این دستگاه حذف شوند؟',()=>{const curEmail=state.ownerEmail||state.user?.email||null;setStoredAuthToken('');applying=true;try{localStorage.removeItem('darayi-v5');localStorage.removeItem('darayi-valuations-v1');localStorage.removeItem(GUEST_STATE_KEY);localStorage.removeItem(GUEST_SNAP_KEY);if(curEmail){localStorage.removeItem(acctStateKey(curEmail));localStorage.removeItem(acctSnapKey(curEmail));}}catch{}snapshots=[];clearTimeout(syncTimer);clearTimeout(afterLoginTimer);clearAccountPollTimer();syncDirty=false;syncConflict=false;syncBlocked=false;state={ownerEmail:null,featuredCustomized:false,pendingGuestCleanup:false,dirty:false,remoteRevision:0,syncedSig:'',holdings:[],watch:[],alerts:[],featured:DEFAULT_FEATURED.slice(),homeView:'grid',theme:'dark',unit:'toman',portfolioUnit:'toman',privacy:false,filter:'all',query:'',lastSync:null};saveLocalOnly();applying=false;renderAll();toast('اطلاعات این دستگاه پاک شد')})};
const cardObserver=new MutationObserver(()=>{hydrateSparks()});['#marketGrid','#featuredGrid','#winners','#losers'].forEach(sel=>{const el=$(sel);if(el)cardObserver.observe(el,{childList:true});});loadPriceCache();loadCryptoIconsOnce();setupFeaturedDrag();setupDragToScroll();setupPageSwipeNavigation();renderAll();goto('home');
let splashPending = false;
let statusIntroTimer = 0;
let statusIntroTriggered = false;
try { splashPending = !sessionStorage.getItem('darayi_splashed') && !!document.getElementById('coin-splash'); } catch (e) {}
function expandHomeStatus(durationMs = 2200) {
  const topbar = $('#homeTopbar');
  if (!topbar) return;
  topbar.classList.add('is-status-expanded');
  fitStatusPillText();
  requestAnimationFrame(fitStatusPillText);
  clearTimeout(statusIntroTimer);
  statusIntroTimer = setTimeout(() => {
    topbar.classList.remove('is-status-expanded');
    fitStatusPillText();
  }, durationMs);
}
function triggerServerStatusIntro() {
  if (splashPending || statusIntroTriggered) return;
  statusIntroTriggered = true;
  requestAnimationFrame(() => expandHomeStatus(2200));
}
if ($('#homeServerStatus')) {
  $('#homeServerStatus').addEventListener('click', () => {
    const topbar = $('#homeTopbar');
    if (topbar && topbar.classList.contains('is-status-expanded')) {
      clearTimeout(statusIntroTimer);
      topbar.classList.remove('is-status-expanded');
    } else {
      expandHomeStatus(2200);
    }
  });
}
window.onSplashDone = function() {
  splashPending = false;
  if (!statusIntroTriggered) {
    setTimeout(() => { if (!statusIntroTriggered) triggerServerStatusIntro(); }, 180);
  }
};
// دریافت متمرکز تمام قیمت‌ها و نمودارهای کوچک فقط از اسنپ‌شات مرکزی سرور (/api/prices و /api/sparks)
function parsePriceRouteAssetId(pathname) {
  const m = /^\/price\/([a-z0-9_]{1,64})\/?$/i.exec(String(pathname || ''));
  return m ? m[1].toLowerCase() : null;
}
function isCalculatorRoute(pathname) {
  return /^\/(calculator|converter)\/?$/i.test(String(pathname || ''));
}
let pendingDeepLinkId = parsePriceRouteAssetId(location.pathname);
const tryOpenPendingDeepLink = () => {
  if (!pendingDeepLinkId) return;
  const targetId = pendingDeepLinkId;
  const curA = typeof asset === 'function' ? asset(targetId) : null;
  if (curA && curA.id) {
    pendingDeepLinkId = null;
    detail(targetId);
  }
};
if (isCalculatorRoute(location.pathname)) {
  navigateToCalculator(false);
}
loadPrices().finally(tryOpenPendingDeepLink);
loadSparks();
if (pendingDeepLinkId) setTimeout(tryOpenPendingDeepLink, 220);
setTimeout(() => { if (!splashPending && !statusIntroTriggered) triggerServerStatusIntro(); }, 900);



checkSession();
api('/api/auth/config').then(j=>{window.authConfig=j}).catch(()=>{});
// زمان‌بندی هوشمند دریافت قیمت‌ها و همگام‌سازی حساب (بدون پولینگ ۳۰ یا ۴۵ ثانیه‌ای اضافه)
setInterval(()=>{if(!document.hidden){updateTrust();snapshot();}},30000);
addEventListener('online',()=>{
  updateTrust();
  if(document.hidden)return;
  if(needsAfterLoginRetry){afterLogin();}else{pushRemote();}
  if(serverConnected===false||shouldFetchPricesOnResume()){loadPrices();}else{scheduleNextPricePoll();}
  if(!sparksJob&&(serverSparksIncomplete||serverSparksUnavailable||!serverSparksLoadedOnce)){loadSparks(true);}
  if(!needsAfterLoginRetry&&shouldPollRemoteOnResume()){pollRemote();}else{scheduleNextAccountPoll();}
});
addEventListener('offline',()=>{
  serverConnected=false;
  clearPricePollTimer();
  clearAccountPollTimer();
  clearSparksRetryTimer();
  clearTimeout(syncTimer);
  clearTimeout(afterLoginTimer);
  updateTrust();
});
document.addEventListener('visibilitychange',()=>{
  if(document.hidden){
    clearPricePollTimer();
    clearAccountPollTimer();
    clearSparksRetryTimer();
    clearTimeout(afterLoginTimer);
    return;
  }
  updateTrust();
  if(navigator.onLine===false)return;
  if(shouldFetchPricesOnResume()){loadPrices();}else{scheduleNextPricePoll();}
  if(!sparksJob&&(serverSparksIncomplete||serverSparksUnavailable||!serverSparksLoadedOnce)){loadSparks(true);}
  if(needsAfterLoginRetry){afterLogin();}
  else if(shouldPollRemoteOnResume()){pollRemote();}
  else{scheduleNextAccountPoll();}
});
(function setupBackButtonGuard(){
  const armOnce = () => {
    ensureBackGuard();
    window.removeEventListener('pointerdown', armOnce, true);
    window.removeEventListener('touchstart', armOnce, true);
  };
  window.addEventListener('pointerdown', armOnce, true);
  window.addEventListener('touchstart', armOnce, true);
  setTimeout(ensureBackGuard, 400);
  window.addEventListener('popstate', () => {
    const deepId = parsePriceRouteAssetId(location.pathname);
    if (deepId) {
      if (activeDetailId !== deepId) detail(deepId);
      return;
    }
    if (isCalculatorRoute(location.pathname)) {
      navigateToCalculator(false);
      return;
    }
    if ($('#modalBackdrop')?.classList.contains('open')) {
      if (typeof closeModalAnimated === 'function') closeModalAnimated({ fromPopstate: true });
      else closeModal({ fromPopstate: true });
      ensureBackGuard();
      return;
    }
    const homeActive = $('#home')?.classList.contains('active');
    if (!homeActive) {
      goto('home');
      ensureBackGuard();
      return;
    }
    const now = Date.now();
    if (now - lastBackPressAt < 2200) {
      backGuardActive = false;
      try { history.back(); } catch {}
      return;
    }
    lastBackPressAt = now;
    toast('برای خروج، دوباره دکمهٔ بازگشت را بزنید');
    ensureBackGuard();
  });
})();
(function setupPullToRefresh(){
  const topbar = $('#homeTopbar');
  const pill = $('#homeServerStatus');
  if (!topbar || !pill) return;
  const TRIGGER = 54, SHOW_AT = 24;
  let startY = 0, pullY = 0, active = false, refreshing = false;
  const showRefreshingPill = () => {
    clearTimeout(statusIntroTimer);
    pill.classList.remove('is-online', 'is-offline');
    pill.classList.add('is-refreshing');
    const stEl = pill.querySelector('.server-status-state');
    const sepEl = pill.querySelector('.server-status-sep');
    const tmEl = pill.querySelector('.server-status-time');
    if (stEl) {
      const oldText = stEl.textContent;
      if (oldText !== 'در حال بروزرسانی قیمت') {
        stEl.style.transition = 'opacity 0.25s ease, transform 0.25s cubic-bezier(.22,1,.36,1)';
        stEl.style.opacity = '0';
        stEl.style.transform = 'translateY(-4px)';
        setTimeout(() => {
          stEl.textContent = 'در حال بروزرسانی قیمت';
          stEl.style.opacity = '1';
          stEl.style.transform = 'translateY(0)';
        }, 120);
      } else {
        stEl.textContent = 'در حال بروزرسانی قیمت';
      }
    }
    if (tmEl) tmEl.textContent = '';
    if (sepEl) sepEl.style.display = 'none';
    topbar.classList.add('is-status-expanded');
    fitStatusPillText();
    requestAnimationFrame(fitStatusPillText);
  };
  const getScrollTop = () => Math.max(window.scrollY || 0, document.documentElement.scrollTop || 0, document.body.scrollTop || 0);
  window.addEventListener('touchstart', e => {
    if (refreshing || e.touches.length !== 1 || getScrollTop() > 2) return;
    if (document.body.classList.contains('is-reordering') || document.body.classList.contains('modal-open')) return;
    const t = e.target;
    if (t && t.closest && t.closest('.modal-backdrop.open,.market-strip,#winners,#losers,[data-chart],.detail-chart')) return;
    startY = e.touches[0].clientY;
    pullY = 0;
    active = true;
  }, { passive: true });
  window.addEventListener('touchmove', e => {
    if (!active || refreshing || e.touches.length !== 1) return;
    if (getScrollTop() > 2) {
      active = false;
      pullY = 0;
      if (pill.classList.contains('is-refreshing')) {
        pill.classList.remove('is-refreshing');
        updateTrust();
        topbar.classList.remove('is-status-expanded');
        fitStatusPillText();
      }
      return;
    }
    const dy = e.touches[0].clientY - startY;
    if (dy <= 0) {
      pullY = 0;
      return;
    }
    pullY = dy * 0.5;
    if (pullY >= SHOW_AT && $('#home')?.classList.contains('active')) {
      showRefreshingPill();
    }
  }, { passive: true });
  const finishPtr = async () => {
    if (!active) return;
    active = false;
    const triggered = pullY >= TRIGGER;
    pullY = 0;
    if (!triggered) {
      if (pill.classList.contains('is-refreshing')) {
        pill.classList.remove('is-refreshing');
        updateTrust();
        topbar.classList.remove('is-status-expanded');
        fitStatusPillText();
      }
      return;
    }
    refreshing = true;
    if ($('#home')?.classList.contains('active')) {
      showRefreshingPill();
    } else if ($('#market')?.classList.contains('active')) {
      syncCrypto();
      refreshing = false;
      return;
    }
    try {
      if (isConnectionFreshForSmartRefresh()) {
        await new Promise(r => setTimeout(r, 600));
        lastServerReceiveTime = Date.now();
        serverConnected = true;
        state.lastSync = new Date().toISOString();
        softRender();
      } else {
        await Promise.all([loadPrices(true), new Promise(r => setTimeout(r, 650))]);
        softRender();
      }
    } finally {
      pill.classList.remove('is-refreshing');
      if (navigator.onLine !== false && lastServerReceiveTime > 0) {
        serverConnected = true;
      }
      updateTrust();
      expandHomeStatus(2200);
      refreshing = false;
    }
  };
  window.addEventListener('touchend', finishPtr, { passive: true });
  window.addEventListener('touchcancel', finishPtr, { passive: true });
})();
(function setupIconTooltips() {
  const TIP_SEL = '.icon-btn,.detail-icon-btn,.market-view-btn,.nav-tab,.close,.buy-sheet-close,#convSwapBtn,#converter-swap-btn,#portfolioUnitBtn,button[aria-label]';
  let tipEl = null;
  let holdTimer = 0;
  let hideTimer = 0;
  let activeEl = null;
  let touchStartX = 0;
  let touchStartY = 0;
  const ensureTip = () => {
    if (!tipEl) {
      tipEl = document.createElement('div');
      tipEl.className = 'malet-tooltip';
      tipEl.setAttribute('role', 'tooltip');
      document.body.appendChild(tipEl);
    }
    return tipEl;
  };
  const labelFor = (el) => {
    if (!el || !el.getAttribute) return '';
    return String(el.getAttribute('aria-label') || el.getAttribute('title') || el.dataset.tooltip || '').trim();
  };
  const showTip = (el, autoHideMs = 0) => {
    const text = labelFor(el);
    if (!text) return;
    const tip = ensureTip();
    tip.textContent = text;
    const rect = el.getBoundingClientRect();
    const cx = Math.min(window.innerWidth - 64, Math.max(64, rect.left + rect.width / 2));
    const placeAbove = rect.top > 56;
    tip.style.left = `${cx}px`;
    tip.style.top = placeAbove ? `${rect.top - 38}px` : `${rect.bottom + 8}px`;
    tip.classList.add('show');
    activeEl = el;
    clearTimeout(hideTimer);
    if (autoHideMs > 0) {
      hideTimer = setTimeout(hideTip, autoHideMs);
    }
  };
  const hideTip = () => {
    clearTimeout(holdTimer);
    clearTimeout(hideTimer);
    if (tipEl) tipEl.classList.remove('show');
    activeEl = null;
  };
  document.addEventListener('pointerenter', (e) => {
    if (e.pointerType !== 'mouse') return;
    const btn = e.target?.closest?.(TIP_SEL);
    if (!btn || !labelFor(btn)) return;
    if (btn.hasAttribute('title') && !btn.dataset.tooltip) {
      btn.dataset.tooltip = btn.getAttribute('title');
      btn.removeAttribute('title');
    }
    showTip(btn, 0);
  }, true);
  document.addEventListener('pointerleave', (e) => {
    if (e.pointerType !== 'mouse') return;
    if (activeEl && e.target === activeEl) hideTip();
  }, true);
  document.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    const btn = e.target?.closest?.(TIP_SEL);
    if (!btn || !labelFor(btn)) return;
    touchStartX = e.touches[0].clientX;
    touchStartY = e.touches[0].clientY;
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => showTip(btn, 1800), 420);
  }, { passive: true, capture: true });
  document.addEventListener('touchmove', (e) => {
    if (!holdTimer || e.touches.length !== 1) return;
    if (Math.hypot(e.touches[0].clientX - touchStartX, e.touches[0].clientY - touchStartY) > 10) {
      clearTimeout(holdTimer);
      holdTimer = 0;
    }
  }, { passive: true, capture: true });
  document.addEventListener('touchend', () => { clearTimeout(holdTimer); holdTimer = 0; }, { passive: true, capture: true });
  document.addEventListener('touchcancel', () => { hideTip(); }, { passive: true, capture: true });
  document.addEventListener('scroll', hideTip, { passive: true, capture: true });
  document.addEventListener('click', hideTip, true);
})();

