// @module ui/status-alerts — Topbar connection status pill sizing/updates and client-side price alert evaluation
function fitStatusPillText() {
  const topbar = $('#homeTopbar');
  const slot = topbar?.querySelector('.brand-live-slot');
  const pill = $('#homeServerStatus');
  if (!topbar || !slot || !pill) return;
  const slotW = slot.clientWidth || 196;
  const maxW = Math.min(196, Math.max(96, slotW - 2));
  topbar.style.setProperty('--pill-max-w', maxW + 'px');
  topbar.style.setProperty('--pill-detail-max-w', Math.max(70, maxW - 24) + 'px');
  if (!topbar.classList.contains('is-status-expanded')) {
    pill.style.fontSize = '';
    return;
  }
  const detail = pill.querySelector('.brand-status-detail');
  const detailMaxW = Math.max(70, maxW - 24);
  let fs = 10;
  pill.style.fontSize = fs + 'px';
  while ((pill.scrollWidth > maxW + 1 || (detail && detail.scrollWidth > detailMaxW + 1)) && fs > 7) {
    fs -= 0.5;
    pill.style.fontSize = fs + 'px';
  }
}

function updateTrust(){
  const positions=safeLedger().positions;
  if ($('#homeQuality')) { $('#homeQuality').textContent = ''; $('#homeQuality').style.display = 'none'; }
  if ($('#portfolioQuality')) { $('#portfolioQuality').textContent = ''; $('#portfolioQuality').style.display = 'none'; }
  if ($('#dailyBrief')) { $('#dailyBrief').textContent = ''; $('#dailyBrief').style.display = 'none'; }
  const fresh = assets.filter(a => a.price > 0 && !isStale(a)).length, any = assets.some(a => a.price > 0);
  const snapshotStale = Boolean(serverSnapshotStale) || !fresh;
  const statusText = !any ? 'در انتظار به‌روزرسانی سرور' : snapshotStale ? 'دادهٔ قدیمی' : 'به‌روز';
  if ($('#homePillText')) $('#homePillText').textContent = statusText;
  if ($('#marketPill')) $('#marketPill').textContent = statusText;
  if ($('#homePill')) $('#homePill').classList.toggle('sample', !any || snapshotStale);
  if ($('#marketPill')) $('#marketPill').classList.toggle('sample', !any || snapshotStale);
  if ($('#storageStatus')) $('#storageStatus').textContent = state.user?.remote ? (syncConflict ? 'همگام‌سازی منتظر انتخاب نسخه از سوی شماست.' : needsAfterLoginRetry ? 'در حال تلاش مجدد برای دریافت اطلاعات حساب...' : syncDirty ? 'تغییرات این دستگاه هنوز همگام نشده‌اند.' : 'معاملات با حساب همگام می‌شوند.') : 'اطلاعات فقط روی همین مرورگر ذخیره می‌شود.';
  if (window.feedStatus && $('#syncStatus')) {
    const f = window.feedStatus;
    const snapTag = serverSnapshotStatus === 'empty' ? ' · بدون اسنپ‌شات' : (serverSnapshotStale ? ' · داده قدیمی' : '');
    $('#syncStatus').textContent = 'رمزارز: ' + (f.crypto?.ok ? 'همگام با سرور' : 'دریافت ناموفق') + ' · داخلی: ' + (f.domestic?.ok ? 'آخرین قیمت منتشرشده' : 'دریافت ناموفق') + snapTag;
  }

  // به‌روزرسانی وضعیت اتصال در کنار «دارایی من» و نوار بالای بازار (با زمان واقعی آخرین اسنپ‌شات سرور)
  const onlineNow = navigator.onLine !== false && serverConnected === true;
  const offlineNow = navigator.onLine === false || serverConnected === false;
  const effectiveSnapTs = serverSnapshotUpdatedAt > 0
    ? serverSnapshotUpdatedAt
    : (lastServerReceiveTime > 0 ? Math.floor(lastServerReceiveTime / 1000) : 0);
  const relTimeText = effectiveSnapTs > 0
    ? formatRelativeDate(effectiveSnapTs)
    : '';
  const stateLabel = onlineNow ? (serverSnapshotStatus === 'empty' ? 'در انتظار قیمت' : (serverSnapshotStale ? 'دادهٔ قدیمی' : 'متصل')) : (offlineNow ? 'عدم اتصال' : 'در حال اتصال...');
  $$('.js-server-status').forEach(bar => {
    if (bar.classList.contains('is-refreshing')) {
      const stEl = bar.querySelector('.server-status-state');
      const sepEl = bar.querySelector('.server-status-sep');
      const tmEl = bar.querySelector('.server-status-time');
      if (stEl) stEl.textContent = 'در حال بروزرسانی قیمت';
      if (tmEl) tmEl.textContent = '';
      if (sepEl) sepEl.style.display = 'none';
      return;
    }
    bar.classList.toggle('is-online', onlineNow);
    bar.classList.toggle('is-offline', offlineNow);
    const stEl = bar.querySelector('.server-status-state');
    const sepEl = bar.querySelector('.server-status-sep');
    const tmEl = bar.querySelector('.server-status-time');
    const wasRefreshingText = stEl && stEl.textContent === 'در حال بروزرسانی قیمت';
    if (wasRefreshingText) {
      if (stEl) {
        stEl.style.transition = 'opacity 0.24s ease, transform 0.24s cubic-bezier(.22,1,.36,1)';
        stEl.style.opacity = '0';
        stEl.style.transform = 'translateY(4px)';
      }
      if (tmEl) {
        tmEl.style.transition = 'opacity 0.24s ease, transform 0.24s cubic-bezier(.22,1,.36,1)';
        tmEl.style.opacity = '0';
        tmEl.style.transform = 'translateY(4px)';
      }
      if (sepEl) {
        sepEl.style.transition = 'opacity 0.24s ease';
        sepEl.style.opacity = '0';
      }
      setTimeout(() => {
        if (bar.classList.contains('is-refreshing')) return;
        if (stEl) {
          stEl.textContent = stateLabel;
          stEl.style.opacity = '1';
          stEl.style.transform = 'translateY(0)';
        }
        if (tmEl) {
          tmEl.textContent = relTimeText;
          tmEl.style.opacity = '1';
          tmEl.style.transform = 'translateY(0)';
        }
        if (sepEl) {
          sepEl.style.display = relTimeText ? '' : 'none';
          sepEl.style.opacity = '1';
        }
        fitStatusPillText();
      }, 110);
    } else {
      if (stEl) stEl.textContent = stateLabel;
      if (tmEl) tmEl.textContent = relTimeText;
      if (sepEl) sepEl.style.display = relTimeText ? '' : 'none';
    }
  });
  $$('.js-market-sync-meta').forEach(el => {
    el.classList.toggle('is-online', onlineNow);
    el.classList.toggle('is-offline', offlineNow);
    el.innerHTML = `<span class="sync-meta-state"><span class="sync-meta-dot" aria-hidden="true"></span><span>${escapeHtml(stateLabel)}</span></span>${relTimeText ? `<span class="sync-meta-time">${escapeHtml(relTimeText)}</span>` : ''}`;
  });
  fitStatusPillText();

  document.querySelectorAll('[data-detail] .change').forEach(el => {
    const a = asset(el.closest('[data-detail]')?.dataset?.detail);
    if (a && !Number.isFinite(a.change)) el.textContent = '—';
  });
}
function alertCurrent(al){const a=asset(al.assetId);return (al.currency||'IRT')==='IRT'?quoteToman(a):a.price;}
function evaluateAlerts(){
  if (!Array.isArray(state.alerts) || !state.alerts.length) return;
  let changed = false;
  const nowMs = Date.now();
  for (const al of state.alerts) {
    if (al.triggeredAt) continue;
    const a = asset(al.assetId);
    if (!a || !(a.price > 0) || isStale(a)) continue;
    const curPrice = alertCurrent(al);
    if (!(curPrice > 0)) continue;
    const hit = al.direction === 'above' ? (curPrice >= al.price) : (curPrice <= al.price);
    if (hit) {
      al.triggeredAt = nowMs;
      changed = true;
      toast(`✓ هشدار قیمت ${a.name}: به هدف رسید!`);
    }
  }
  if (changed) {
    persist();
    renderAlertsPreview();
    if (typeof drawDetail === 'function' && typeof activeDetailId !== 'undefined' && activeDetailId && document.querySelector('#detailChart')) {
      drawDetail();
    }
  }
}
