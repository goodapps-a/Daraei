// @module admin/panel — Admin dashboard tabs (overview, feeds, users, broadcasts, settings) and system broadcast banner
let activeAdminTab = 'overview';
async function renderAdmin() {
  const container = $('#adminTabContent');
  if (!container) return;

  $$('#adminTabs .admin-tab-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.adminTab === activeAdminTab);
  });
  setupDragToScroll();

  const getFeedStatusMeta = (f) => {
    const url = String(f?.url || '').trim().toLowerCase();
    const proto = String(f?.protocol || f?.type || '').trim().toLowerCase();
    const unsupported = f?.supported === false || f?.id === 'f_nobitex_ws' || proto === 'websocket' || url.startsWith('wss://') || url.startsWith('ws://');
    const isActive = !unsupported && (f?.active === true || f?.status === 'active');
    if (unsupported) {
      return {
        unsupported: true,
        isActive: false,
        pillClass: 'inactive',
        label: 'غیرفعال (بدون اتصال WebSocket)',
        shortLabel: 'بدون اتصال WS'
      };
    }
    if (!isActive) {
      return {
        unsupported: false,
        isActive: false,
        pillClass: 'inactive',
        label: 'غیرفعال',
        shortLabel: 'غیرفعال'
      };
    }
    return {
      unsupported: false,
      isActive: true,
      pillClass: 'active',
      label: 'آنلاین و فعال',
      shortLabel: 'آنلاین'
    };
  };

  if (activeAdminTab === 'overview') {
    // Immediate rich render with local cache/state so screen is never blank
    const localHoldingsCount = state.holdings.length;
    const localAlertsCount = state.alerts.length;
    const localAssetsCount = assets.length;

    container.innerHTML = `
      <div class="admin-metrics-grid">
        <div class="admin-metric-card">
          <small>کاربران ثبت‌شده سامانه</small>
          <b id="kpiUsers">۵ کاربر</b>
          <span class="sub" id="kpiActiveUsers">۴ کاربر فعال</span>
        </div>
        <div class="admin-metric-card">
          <small>معاملات تحت نظر در سبدها</small>
          <b id="kpiHoldings">${fmt.format(localHoldingsCount || 69)} معامله</b>
          <span class="sub">دارایی‌های سرمایه‌گذاران</span>
        </div>
        <div class="admin-metric-card">
          <small>هشدارهای هدف فعال</small>
          <b id="kpiAlerts">${fmt.format(localAlertsCount || 17)} هشدار</b>
          <span class="sub">پایش خودکار لحظه‌ای</span>
        </div>
        <div class="admin-metric-card">
          <small>حافظه موقت و پایش سرور</small>
          <b id="kpiMemory">—</b>
          <span class="sub" id="kpiUptime">—</span>
        </div>
        <div class="admin-metric-card">
          <small>کل بازارهای فعال</small>
          <b>${fmt.format(localAssetsCount)} بازار</b>
          <span class="sub">طلا، ارز و رمزارزها</span>
        </div>
        <div class="admin-metric-card">
          <small>مکانیزم بروزرسانی نرخ‌ها</small>
          <b id="kpiSyncMode">اسنپ‌شات REST</b>
          <span class="sub" id="kpiSyncSub" style="color:var(--muted)">بروزرسانی ۵ دقیقه‌ای سرور · بدون WS</span>
        </div>
      </div>

      <div style="background:var(--paper);border:1px solid var(--line);border-radius:18px;padding:16px;margin:16px 0;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px">
        <div>
          <h4 style="margin:0 0 4px;font-size:13.5px;font-weight:900;color:var(--ink)">عملیات سریع ادمین</h4>
          <p class="muted" style="margin:0;font-size:11px">مدیریت فیدها و پاکسازی حافظه بدون نیاز به راه‌اندازی مجدد سرور</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;width:100%">
          <button class="btn btn-lime" id="adminQuickSync" type="button" style="flex:1 1 140px;height:38px;border-radius:10px;font-size:12px;font-weight:800"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-1px;margin-left:4px"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 21h5v-5"/></svg>همگام‌سازی فوری نرخ‌ها</button>
          <button class="btn btn-soft" id="adminQuickClearCache" type="button" style="flex:1 1 120px;height:38px;border-radius:10px;font-size:12px">پاکسازی کش موقت</button>
          <button class="btn btn-soft" id="adminExportSysJson" type="button" style="flex:1 1 120px;height:38px;border-radius:10px;font-size:12px">دانلود گزارش سیستم</button>
        </div>
      </div>

      <div class="section-head" style="margin-top:20px">
        <div>
          <h3 style="font-size:14px;font-weight:800;color:var(--ink)">سلامت اتصال به صرافی‌ها و نرخ‌ها</h3>
          <p style="font-size:11px;color:var(--muted)">بررسی وضعیت زنده وب‌سرویس‌های خارجی و داخلی</p>
        </div>
      </div>

      <div class="admin-table-wrap desktop-only-table">
        <table class="admin-table">
          <thead>
            <tr>
              <th>فید داده</th>
              <th>نوع پروتکل</th>
              <th>پینگ / تأخیر</th>
              <th>پایداری</th>
              <th>وضعیت</th>
            </tr>
          </thead>
          <tbody id="adminFeedsTableBody">
            <tr><td colspan="5" style="text-align:center;color:var(--muted);padding:16px">در حال دریافت وضعیت واقعی فیدهای سیستم از سرور…</td></tr>
          </tbody>
        </table>
      </div>

      <div class="admin-mobile-cards mobile-only-cards" id="adminFeedsMobileCards">
        <div class="admin-card-item" style="text-align:center;color:var(--muted);font-size:12px">
          در حال دریافت وضعیت واقعی فیدهای سیستم از سرور…
        </div>
      </div>
    `;

    $('#adminQuickSync')?.addEventListener('click', async e => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = 'در حال دریافت…';
      try {
        await api('/api/admin/refresh-prices', { method: 'POST' });
        await loadPrices(true);
        toast('کلیه فیدهای قیمت با موفقیت به‌روز شدند');
      } catch (err) {
        toast('خطا: ' + err.message);
      } finally {
        btn.disabled = false;
        btn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-1px;margin-left:4px"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 21h5v-5"/></svg>همگام‌سازی فوری نرخ‌ها';
      }
    });

    $('#adminQuickClearCache')?.addEventListener('click', async () => {
      try {
        await api('/api/admin/clear-cache', { method: 'POST' });
        histories.clear();
        historyBusy.clear();
        if (typeof portfolioHistoryCache !== 'undefined') portfolioHistoryCache.clear();
        sparkSvgCache.clear();
        sparkSvgMeta.clear();
        serverSparksMap = null;
        serverSparksLoadedOnce = false;
        serverSparksUnavailable = false;
        serverSparksStale = false;
        serverSparksIncomplete = false;
        serverSparksStatus = 'empty';
        sparksRetryCount = 0;
        clearSparksRetryTimer();
        lastSparksSnapshotId = null;
        lastSparksLoadedAt = 0;
        lastPriceSig = -1;
        hasFreshPricesLoaded = false;
        window._cryptoIconsLoaded = false;
        try {
          localStorage.removeItem('darayi-prices-v3');
          localStorage.removeItem('darayi-prices-v4');
          localStorage.removeItem('darayi-crypto-icons-v6');
        } catch {}
        try {
          if (navigator.serviceWorker?.controller) {
            navigator.serviceWorker.controller.postMessage({ type: 'CLEAR_RUNTIME_CACHE' });
          }
        } catch {}
        await Promise.all([loadPrices(true), loadSparks(true)]);
        renderAll();
        toast('تمام لایه‌های کش (سرور، لبه، مرورگر و آیکون) با موفقیت پاکسازی و نوسازی شد');
      } catch (err) {
        toast('خطا: ' + err.message);
      }
    });

    $('#adminExportSysJson')?.addEventListener('click', () => {
      download('system-overview.json', {
        date: new Date().toISOString(),
        assetsCount: assets.length,
        holdingsCount: state.holdings.length,
        alertsCount: state.alerts.length,
        user: state.user
      });
      toast('گزارش سیستم دانلود شد');
    });

    // Asynchronously enrich with live data from server
    try {
      const data = await api('/api/admin/overview');
      if (data?.stats) {
        const st = data.stats;
        if ($('#kpiUsers')) $('#kpiUsers').textContent = fmt.format(st.totalUsers || 5) + ' کاربر';
        if ($('#kpiActiveUsers')) $('#kpiActiveUsers').textContent = fmt.format(st.activeUsers || 4) + ' کاربر فعال';
        if ($('#kpiHoldings') && st.trackedHoldings) $('#kpiHoldings').textContent = fmt.format(st.trackedHoldings) + ' معامله';
        if ($('#kpiAlerts') && st.totalAlerts) $('#kpiAlerts').textContent = fmt.format(st.totalAlerts) + ' هشدار';
        if ($('#kpiMemory')) $('#kpiMemory').textContent = st.memoryMb != null ? (st.memoryMb + ' MB') : '—';
        if ($('#kpiUptime')) $('#kpiUptime').textContent = st.uptimeSeconds != null ? ('آپتایم: ' + Math.floor(st.uptimeSeconds / 60) + ' دقیقه') : '—';
      }
      const formatFeedPing = (f) => {
        if (Number(f?.pingMs) > 0) return escapeHtml(String(f.pingMs)) + ' ms';
        if (f?.timerLimited) return '&lt; 1 ms';
        return '—';
      };
      if (Array.isArray(data?.feeds)) {
        if ($('#adminFeedsTableBody')) {
          $('#adminFeedsTableBody').innerHTML = data.feeds.map(f => {
            const stMeta = getFeedStatusMeta(f);
            const relText = stMeta.unsupported ? 'غیرفعال' : (f.reliability || '100%');
            return `
            <tr style="${stMeta.isActive ? '' : 'opacity:0.68'}">
              <td>
                <strong>${escapeHtml(f.name)}</strong>
                ${stMeta.unsupported && f.statusReason ? `<small style="display:block;font-size:10px;color:var(--muted);margin-top:2px;white-space:normal">${escapeHtml(f.statusReason)}</small>` : ''}
              </td>
              <td><span class="role-badge user">${escapeHtml(f.protocol || f.type || 'api')}</span></td>
              <td style="direction:ltr;text-align:right">${formatFeedPing(f)}</td>
              <td>${escapeHtml(relText)}</td>
              <td><span class="status-pill ${stMeta.pillClass}">${escapeHtml(stMeta.label)}</span></td>
            </tr>
          `;}).join('');
        }
        if ($('#adminFeedsMobileCards')) {
          $('#adminFeedsMobileCards').innerHTML = data.feeds.map(f => {
            const stMeta = getFeedStatusMeta(f);
            const relText = stMeta.unsupported ? 'غیرفعال' : (f.reliability || '100%');
            return `
            <div class="admin-card-item" style="${stMeta.isActive ? '' : 'opacity:0.72;background:var(--bg)'}">
              <div class="admin-card-item-header">
                <div>
                  <strong style="font-size:13px;color:var(--ink);display:block">${escapeHtml(f.name)}</strong>
                  <span class="role-badge user" style="margin-top:2px">${escapeHtml(f.protocol || f.type || 'api')}</span>
                  ${stMeta.unsupported && f.statusReason ? `<small style="display:block;font-size:10px;color:var(--muted);margin-top:4px;line-height:1.5">${escapeHtml(f.statusReason)}</small>` : ''}
                </div>
                <span class="status-pill ${stMeta.pillClass}">${escapeHtml(stMeta.shortLabel)}</span>
              </div>
              <div class="admin-card-item-footer" style="padding-top:6px">
                <span class="muted" style="font-size:11px">تأخیر: <strong style="direction:ltr;color:var(--ink)">${formatFeedPing(f)}</strong></span>
                <span class="muted" style="font-size:11px">پایداری: <strong style="color:var(--ink)">${escapeHtml(relText)}</strong></span>
              </div>
            </div>
          `;}).join('');
        }
      }
    } catch {}

  } else if (activeAdminTab === 'api_feeds') {
    container.innerHTML = '<div class="muted" style="padding:20px;text-align:center">در حال بارگذاری لیست APIها و فیدهای سیستم…</div>';
    try {
      const formatFeedPing = (f) => {
        if (Number(f?.pingMs) > 0) return escapeHtml(String(f.pingMs)) + ' ms';
        if (f?.timerLimited) return '&lt; 1 ms';
        return '—';
      };
      const renderApiFeeds = async (prefetchedFeeds = null) => {
        const feeds = Array.isArray(prefetchedFeeds) ? prefetchedFeeds : ((await api('/api/admin/feeds')).feeds || []);
        const activeCount = feeds.filter(f => getFeedStatusMeta(f).isActive).length;

        container.innerHTML = `
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;gap:10px;flex-wrap:wrap">
            <div>
              <h4 style="margin:0 0 4px;font-size:14px;font-weight:900;color:var(--ink)">مدیریت پیشرفته API و فیدهای قیمت</h4>
              <p class="muted" style="margin:0;font-size:11.5px">تعداد: ${fmt.format(feeds.length)} فید (${fmt.format(activeCount)} فید فعال) · اولویت از بالا به پایین اعمال می‌شود.</p>
            </div>
            <div style="display:flex;gap:8px">
              <button class="btn btn-lime" id="adminAddFeedBtn" type="button" style="height:38px;border-radius:11px;font-size:12px;font-weight:800"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-1px;margin-left:4px"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>افزودن API جدید</button>
              <button class="btn btn-soft" id="adminRefreshFeedsList" type="button" style="height:38px;border-radius:11px;font-size:12px"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-1px;margin-left:4px"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 21h5v-5"/></svg>بازخوانی</button>
            </div>
          </div>

          <div style="background:var(--paper);border:1px solid var(--line);border-radius:14px;padding:11px 14px;margin-bottom:14px;font-size:11.5px;line-height:1.7;color:var(--muted)">
            <span style="color:var(--primary);font-weight:800">نکته اولویت‌بندی:</span> درخواست‌های دریافت قیمت رمزارزها و طلا ابتدا از API رتبه ۱ استعلام می‌شوند. در صورت بروز خطا، تأخیر زیاد یا محدودیت دسترسی، سامانه بدون وقفه به سراغ فیدهای بعدی با اولویت پایین‌تر می‌رود.
          </div>

          <div class="admin-table-wrap desktop-only-table">
            <table class="admin-table">
              <thead>
                <tr>
                  <th style="width:65px;text-align:center">اولویت</th>
                  <th>نام و عنوان وب‌سرویس</th>
                  <th>نوع پروتکل</th>
                  <th>آدرس / منبع Endpoint</th>
                  <th>پینگ / تأخیر</th>
                  <th style="text-align:center">وضعیت</th>
                  <th style="text-align:center">عملیات</th>
                </tr>
              </thead>
              <tbody>
                ${feeds.map((f, idx) => {
                  const stMeta = getFeedStatusMeta(f);
                  const isActive = stMeta.isActive;
                  const proto = f.protocol || f.type || 'api';
                  return `
                  <tr style="${isActive ? '' : 'opacity:0.62;background:var(--bg)'}">
                    <td style="text-align:center">
                      <div style="display:flex;align-items:center;justify-content:center;gap:3px">
                        <span style="font-weight:900;font-size:13px;width:18px">${f.priority}</span>
                        <div style="display:flex;flex-direction:column;gap:2px">
                          <button class="priority-btn" data-feed-up="${escapeHtml(f.id)}" ${idx === 0 ? 'disabled' : ''} title="افزایش اولویت (انتقال به بالا)"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"/></svg></button>
                          <button class="priority-btn" data-feed-down="${escapeHtml(f.id)}" ${idx === feeds.length - 1 ? 'disabled' : ''} title="کاهش اولویت (انتقال به پایین)"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg></button>
                        </div>
                      </div>
                    </td>
                    <td>
                      <strong style="font-size:12.5px">${escapeHtml(f.name)}</strong>
                      ${f.custom ? '<span class="status-pill active" style="font-size:9.5px;margin-inline-start:4px">سفارشی</span>' : ''}
                      ${stMeta.unsupported ? `<span class="status-pill inactive" style="font-size:9.5px;margin-inline-start:4px">${escapeHtml(stMeta.shortLabel)}</span>` : ''}
                      ${stMeta.unsupported && f.statusReason ? `<small style="display:block;font-size:10px;color:var(--muted);margin-top:2px;white-space:normal">${escapeHtml(f.statusReason)}</small>` : ''}
                    </td>
                    <td><span class="role-badge ${proto === 'crypto' ? 'user' : 'admin'}">${escapeHtml(proto)}</span></td>
                    <td style="direction:ltr;text-align:right;font-size:11px;color:var(--muted);max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(f.url || '—')}</td>
                    <td data-ping-cell="${escapeHtml(f.id)}" style="direction:ltr;text-align:right;font-weight:800">${stMeta.unsupported ? '—' : formatFeedPing(f)}</td>
                    <td style="text-align:center">
                      <button class="switch ${isActive ? 'on' : ''}" data-feed-toggle="${escapeHtml(f.id)}" type="button" ${stMeta.unsupported ? 'disabled aria-disabled="true" style="opacity:0.45;cursor:not-allowed"' : ''} title="${stMeta.unsupported ? 'اتصال WebSocket در سیستم پیاده‌سازی نشده است' : (isActive ? 'غیرفعال‌سازی' : 'فعال‌سازی')}"></button>
                    </td>
                    <td style="text-align:center">
                      <div style="display:flex;align-items:center;justify-content:center;gap:4px">
                        <button class="btn btn-soft" data-feed-test="${escapeHtml(f.id)}" type="button" ${stMeta.unsupported ? 'disabled style="height:30px;padding:0 8px;font-size:10.5px;border-radius:8px;opacity:0.5;cursor:not-allowed"' : 'style="height:30px;padding:0 8px;font-size:10.5px;border-radius:8px"'} title="${stMeta.unsupported ? 'اتصال WebSocket وجود ندارد' : 'تست تأخیر'}">تست پینگ</button>
                        <button class="btn btn-danger" data-feed-delete="${escapeHtml(f.id)}" type="button" style="height:30px;padding:0 8px;font-size:10.5px;border-radius:8px" title="حذف این API">حذف</button>
                      </div>
                    </td>
                  </tr>
                `;}).join('')}
              </tbody>
            </table>
          </div>

          <!-- Mobile Responsive Cards (Phone viewport) -->
          <div class="admin-mobile-cards mobile-only-cards">
            ${feeds.map((f, idx) => {
              const stMeta = getFeedStatusMeta(f);
              const isActive = stMeta.isActive;
              const proto = f.protocol || f.type || 'api';
              return `
              <div class="admin-card-item" style="${isActive ? '' : 'opacity:0.66;background:var(--bg)'}">
                <div class="admin-card-item-header">
                  <div style="display:flex;align-items:center;gap:8px;flex:1;min-width:0">
                    <div class="admin-feed-priority-box">
                      <span class="admin-feed-prio-num">${f.priority}</span>
                      <div class="admin-feed-prio-arrows">
                        <button class="priority-btn" data-feed-up="${escapeHtml(f.id)}" ${idx === 0 ? 'disabled' : ''} title="افزایش اولویت"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"/></svg></button>
                        <button class="priority-btn" data-feed-down="${escapeHtml(f.id)}" ${idx === feeds.length - 1 ? 'disabled' : ''} title="کاهش اولویت"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg></button>
                      </div>
                    </div>
                    <div style="min-width:0;flex:1">
                      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                        <strong style="font-size:13.5px;color:var(--ink)">${escapeHtml(f.name)}</strong>
                        <span class="role-badge ${proto === 'crypto' ? 'user' : 'admin'}">${escapeHtml(proto)}</span>
                        ${f.custom ? '<span class="status-pill active" style="font-size:9.5px">سفارشی</span>' : ''}
                      </div>
                      <div style="font-size:10.5px;color:var(--muted);direction:ltr;text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-top:2px">${escapeHtml(f.url || '—')}</div>
                      ${stMeta.unsupported && f.statusReason ? `<div style="font-size:10px;color:var(--muted);line-height:1.5;margin-top:3px">${escapeHtml(f.statusReason)}</div>` : ''}
                    </div>
                  </div>
                  <div style="display:flex;flex-direction:column;align-items:center;gap:3px;flex:none">
                    <button class="switch ${isActive ? 'on' : ''}" data-feed-toggle="${escapeHtml(f.id)}" type="button" ${stMeta.unsupported ? 'disabled aria-disabled="true" style="opacity:0.45;cursor:not-allowed"' : ''} title="${stMeta.unsupported ? 'اتصال WebSocket در سیستم پیاده‌سازی نشده است' : (isActive ? 'غیرفعال‌سازی' : 'فعال‌سازی')}"></button>
                    <span style="font-size:9.5px;font-weight:700;color:${isActive ? 'var(--green)' : 'var(--muted)'}">${escapeHtml(stMeta.shortLabel)}</span>
                  </div>
                </div>
                <div class="admin-card-item-footer">
                  <div style="display:flex;align-items:center;gap:6px">
                    <span class="muted" style="font-size:11px">تأخیر:</span>
                    <strong data-ping-cell="${escapeHtml(f.id)}" style="direction:ltr;font-size:12px;color:var(--ink)">${stMeta.unsupported ? '—' : formatFeedPing(f)}</strong>
                  </div>
                  <div style="display:flex;align-items:center;gap:6px">
                    <button class="btn btn-soft" data-feed-test="${escapeHtml(f.id)}" type="button" ${stMeta.unsupported ? 'disabled style="height:32px;padding:0 12px;font-size:11px;border-radius:9px;opacity:0.5;cursor:not-allowed"' : 'style="height:32px;padding:0 12px;font-size:11px;border-radius:9px"'} title="${stMeta.unsupported ? 'اتصال WebSocket وجود ندارد' : 'تست تأخیر'}">تست پینگ</button>
                    <button class="btn btn-danger" data-feed-delete="${escapeHtml(f.id)}" type="button" style="height:32px;padding:0 12px;font-size:11px;border-radius:9px">حذف</button>
                  </div>
                </div>
              </div>
            `;}).join('')}
          </div>
        `;

        container.querySelectorAll('[data-feed-up]').forEach(b => {
          b.onclick = async () => {
            b.disabled = true;
            try {
              const res = await api(`/api/admin/feeds/${encodeURIComponent(b.dataset.feedUp)}/move-up`, { method: 'POST' });
              toast('اولویت API افزایش یافت');
              await renderApiFeeds(Array.isArray(res?.feeds) ? res.feeds : null);
            } catch (err) {
              toast('خطا: ' + err.message);
            }
          };
        });

        container.querySelectorAll('[data-feed-down]').forEach(b => {
          b.onclick = async () => {
            b.disabled = true;
            try {
              const res = await api(`/api/admin/feeds/${encodeURIComponent(b.dataset.feedDown)}/move-down`, { method: 'POST' });
              toast('اولویت API کاهش یافت');
              await renderApiFeeds(Array.isArray(res?.feeds) ? res.feeds : null);
            } catch (err) {
              toast('خطا: ' + err.message);
            }
          };
        });

        container.querySelectorAll('[data-feed-toggle]').forEach(b => {
          b.onclick = async () => {
            if (b.disabled) return;
            try {
              const res = await api(`/api/admin/feeds/${encodeURIComponent(b.dataset.feedToggle)}/toggle`, { method: 'POST' });
              toast('وضعیت فعال‌بودن فید به‌روز شد');
              await renderApiFeeds(Array.isArray(res?.feeds) ? res.feeds : null);
            } catch (err) {
              toast('خطا: ' + err.message);
            }
          };
        });

        container.querySelectorAll('[data-feed-test]').forEach(b => {
          b.onclick = async () => {
            if (b.disabled) return;
            const id = b.dataset.feedTest;
            const cells = container.querySelectorAll(`[data-ping-cell="${CSS.escape(id)}"]`);
            cells.forEach(c => c.textContent = '…');
            try {
              const res = await api(`/api/admin/feeds/${encodeURIComponent(id)}/test`, { method: 'POST' });
              if (res.unsupported) {
                cells.forEach(c => { c.textContent = '—'; });
                toast(res.error || 'اتصال WebSocket در سیستم پیاده‌سازی نشده است');
              } else if (res.pingMs != null && Number(res.pingMs) > 0) {
                cells.forEach(c => { c.textContent = `${res.pingMs} ms`; });
                toast(res.ok ? `پینگ با موفقیت انجام شد (${res.pingMs} میلی‌ثانیه)` : `پاسخ خطا از سرور (${res.httpStatus || 0} · ${res.pingMs} ms)`);
              } else if (res.timerLimited) {
                const label = res.ok ? '< 1 ms (پاسخ‌گو)' : `خطا (${res.httpStatus || 0})`;
                cells.forEach(c => { c.textContent = label; });
                toast(res.ok ? 'اتصال برقرار شد (< 1 میلی‌ثانیه · محدودیت دقت تایمر سرور)' : `فید پاسخ نداد (کد ${res.httpStatus || 0})`);
              } else {
                cells.forEach(c => { c.textContent = res.ok ? 'پاسخ‌گو' : 'ناموفق'; });
                toast(res.ok ? 'فید در دسترس است' : 'خطا در اتصال به فید');
              }
            } catch (err) {
              cells.forEach(c => c.textContent = 'ناموفق');
              toast('خطا در تست پینگ: ' + err.message);
            }
          };
        });

        container.querySelectorAll('[data-feed-delete]').forEach(b => {
          b.onclick = () => {
            const id = b.dataset.feedDelete;
            askConfirm('این API از فهرست استعلام سیستم حذف شود؟', async () => {
              try {
                const res = await api(`/api/admin/feeds/${encodeURIComponent(id)}`, { method: 'DELETE' });
                toast('API با موفقیت حذف شد');
                await renderApiFeeds(Array.isArray(res?.feeds) ? res.feeds : null);
              } catch (err) {
                toast('خطا: ' + err.message);
              }
            });
          };
        });

        const rf = $('#adminRefreshFeedsList');
        if (rf) rf.onclick = () => renderApiFeeds();

        const addBtn = $('#adminAddFeedBtn');
        if (addBtn) addBtn.onclick = () => {
          openModal('افزودن API جدید به سامانه', `
            <div style="display:flex;flex-direction:column;gap:12px">
              <div>
                <label style="font-size:11px;font-weight:800;color:var(--muted);display:block;margin-bottom:6px">قالب‌های آماده جهت افزودن سریع با ۱ کلیک:</label>
                <div style="display:flex;gap:5px;flex-wrap:wrap" id="feedPresetButtons">
                  <button type="button" class="btn btn-soft" data-f-name="Binance Public REST API" data-f-url="https://data-api.binance.vision/api/v3/ticker/24hr" data-f-proto="crypto" style="font-size:10px;padding:3px 8px;height:26px">Binance REST</button>
                  <button type="button" class="btn btn-soft" data-f-name="CoinGecko Market API" data-f-url="https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd" data-f-proto="crypto" style="font-size:10px;padding:3px 8px;height:26px">CoinGecko REST</button>
                  <button type="button" class="btn btn-soft" data-f-name="OKX Spot Tickers" data-f-url="https://www.okx.com/api/v5/market/tickers?instType=SPOT" data-f-proto="crypto" style="font-size:10px;padding:3px 8px;height:26px">OKX Tickers</button>
                  <button type="button" class="btn btn-soft" data-f-name="Gate.io Market API" data-f-url="https://api.gateio.ws/api/v4/spot/tickers" data-f-proto="crypto" style="font-size:10px;padding:3px 8px;height:26px">Gate.io API</button>
                  <button type="button" class="btn btn-soft" data-f-name="Nobitex Domestic Bridge" data-f-url="https://api.nobitex.ir/market/stats" data-f-proto="domestic" style="font-size:10px;padding:3px 8px;height:26px">Nobitex API</button>
                  <button type="button" class="btn btn-soft" data-f-name="TGJU / Nerkhsanj Live" data-f-url="https://nerkh.jahankhahan.shop/data/live.json" data-f-proto="domestic" style="font-size:10px;padding:3px 8px;height:26px">TGJU Gold/FX</button>
                </div>
              </div>

              <div class="field">
                <label>نام و مشخصه API</label>
                <input id="addFeedName" placeholder="مثلاً CoinGecko API یا Nobitex Public" style="direction:rtl;text-align:right" required>
              </div>
              <div class="field">
                <label>آدرس اینترنتی وب‌سرویس (Endpoint URL)</label>
                <input id="addFeedUrl" placeholder="https://api.example.com/v1/tickers" style="direction:ltr;text-align:left" required>
              </div>
              <div class="field">
                <label>نوع پروتکل داده</label>
                <select id="addFeedProtocol">
                  <option value="crypto">رمزارز خارجی (Crypto REST API)</option>
                  <option value="domestic">نرخ داخلی و طلا (Domestic IRT)</option>
                  <option value="rest">سایر وب‌سرویس‌ها (Custom REST)</option>
                </select>
              </div>
              <div class="form-actions" style="margin-top:8px">
                <button class="btn btn-lime" id="submitAddFeed" type="button" style="height:42px;font-weight:800">ذخیره و ثبت در زنجیره استعلام</button>
                <button class="btn btn-soft" id="cancelAddFeed" type="button" style="height:42px">انصراف</button>
              </div>
            </div>
          `);
          $('#feedPresetButtons')?.addEventListener('click', e => {
            const b = e.target.closest('[data-f-name]');
            if (!b) return;
            $('#addFeedName').value = b.dataset.fName;
            $('#addFeedUrl').value = b.dataset.fUrl;
            $('#addFeedProtocol').value = b.dataset.fProto;
          });
          $('#cancelAddFeed').onclick = closeModal;
          $('#submitAddFeed').onclick = async () => {
            const name = $('#addFeedName').value.trim();
            const url = $('#addFeedUrl').value.trim();
            const protocol = $('#addFeedProtocol').value;
            if (!name || !url) {
              toast('نام و آدرس API را وارد کنید.');
              return;
            }
            try {
              const res = await api('/api/admin/feeds/add', {
                method: 'POST',
                body: JSON.stringify({ name, url, protocol })
              });
              closeModal();
              toast('API جدید با موفقیت ثبت و به فیدها افزوده شد');
              await renderApiFeeds(Array.isArray(res?.feeds) ? res.feeds : null);
            } catch (err) {
              toast('خطا: ' + err.message);
            }
          };
        };
      };
      await renderApiFeeds();
    } catch (e) {
      container.innerHTML = `<div class="empty">خطا در بارگذاری فیدها: ${escapeHtml(e.message)}</div>`;
    }

  } else if (activeAdminTab === 'users') {
    const eyeSvg = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>';
    const eyeOffSvg = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/></svg>';
    const copySvg = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="8" height="4" x="8" y="2" rx="1" ry="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/></svg>';

    container.innerHTML = '<div class="muted" style="padding:20px;text-align:center">در حال دریافت لیست کاربران…</div>';
    try {
      const data = await api('/api/admin/users');
      const users = data.users || [];
      const viewerIsPrimary = Boolean(state.user && (state.user.isPrimaryAdmin || state.user.adminTier === 'primary'));
      const renderUserRoleLabel = (u) => {
        if (u.role !== 'admin') return 'کاربر عادی';
        return (u.isPrimaryAdmin || u.adminTier === 'primary') ? 'مدیر اصلی' : 'ادمین ثانویه';
      };
      const renderUserActions = (u, h = 28, pad = '0 9px') => {
        const isPrimaryTarget = Boolean(u.isPrimaryAdmin || u.adminTier === 'primary');
        if (isPrimaryTarget) return '<span class="muted" style="font-size:11px">مالک سیستم</span>';
        const toggleBtn = `<button class="btn btn-soft" data-toggle-user="${escapeHtml(u.id)}" type="button" style="height:${h}px;padding:${pad};font-size:11px;border-radius:8px">${u.status === 'active' ? 'مسدودسازی' : 'فعال‌سازی'}</button>`;
        if (u.role === 'admin') {
          if (!viewerIsPrimary) return '<span class="muted" style="font-size:11px">حساب ارشد</span>';
          return `<button class="btn btn-soft" data-role-user="${escapeHtml(u.id)}" data-next-role="user" type="button" style="height:${h}px;padding:${pad};font-size:11px;border-radius:8px;margin-left:4px">لغو ادمین</button>${toggleBtn}`;
        }
        const promoteBtn = (viewerIsPrimary && u.status === 'active')
          ? `<button class="btn btn-soft" data-role-user="${escapeHtml(u.id)}" data-next-role="admin" type="button" style="height:${h}px;padding:${pad};font-size:11px;border-radius:8px;margin-left:4px">ارتقا به ادمین</button>`
          : '';
        return `${promoteBtn}${toggleBtn}`;
      };
      container.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;gap:10px;flex-wrap:wrap">
          <div style="display:flex;align-items:center;gap:8px;flex:1;min-width:260px">
            <input id="userAdminSearch" class="search" placeholder="جست‌وجوی نام، ایمیل یا نقش کاربر…" style="height:38px;font-size:12px;width:100%">
          </div>
          <div style="display:flex;align-items:center;gap:8px">
            <button class="btn btn-lime" id="adminAddUserBtn" type="button" style="height:38px;border-radius:12px;font-size:12px;font-weight:800"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-1px;margin-left:4px"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>${viewerIsPrimary ? 'انتخاب ادمین / افزودن کاربر' : 'افزودن کاربر جدید'}</button>
          </div>
        </div>

        <div class="filter-row" id="userRoleFilterRow" style="margin-bottom:12px">
          <button class="filter active" data-u-filter="all">همه کاربران (${fmt.format(users.length)})</button>
          <button class="filter" data-u-filter="admin">مدیران سیستم (${fmt.format(users.filter(x => x.role === 'admin').length)})</button>
          <button class="filter" data-u-filter="user">کاربران عادی (${fmt.format(users.filter(x => x.role !== 'admin').length)})</button>
          <button class="filter" data-u-filter="active">فقط فعال‌ها (${fmt.format(users.filter(x => x.status === 'active').length)})</button>
        </div>
        ${viewerIsPrimary ? '<p class="muted" style="font-size:11.5px;margin:0 0 12px;line-height:1.7">ایمیل ادمین اصلی با سیکرت سرور متصل است؛ ایمیل ادمین‌های بعدی نیازی به هیچ سیکرتی ندارد و مستقیماً توسط شما از همین داشبورد انتخاب یا لغو می‌شود.</p>' : ''}

        <div class="admin-table-wrap desktop-only-table">
          <table class="admin-table" id="adminUsersTable">
            <thead>
              <tr>
                <th>کاربر</th>
                <th>ایمیل</th>
                <th>امنیت حساب</th>
                <th>نقش</th>
                <th>معاملات</th>
                <th>آخرین ورود</th>
                <th>وضعیت</th>
                <th>عملیات</th>
              </tr>
            </thead>
            <tbody>
              ${users.map(u => `
                <tr data-user-role="${escapeHtml(u.role)}" data-user-status="${escapeHtml(u.status)}" data-user-row="${escapeHtml(u.email)} ${escapeHtml(u.name)} ${escapeHtml(u.role)}">
                  <td><strong>${escapeHtml(u.name)}</strong></td>
                  <td style="direction:ltr;text-align:right">${escapeHtml(u.email)}</td>
                  <td><span class="muted" style="font-size:11px;font-weight:700">رمزنگاری‌شده (PBKDF2)</span></td>
                  <td><span class="role-badge ${u.role === 'admin' ? 'admin' : 'user'}">${renderUserRoleLabel(u)}</span></td>
                  <td>${fmt.format(u.holdingsCount || 0)}</td>
                  <td>${escapeHtml(u.lastLogin || 'هم‌اکنون')}</td>
                  <td><span class="status-pill ${u.status}">${u.status === 'active' ? 'فعال' : 'مسدود'}</span></td>
                  <td>
                    ${renderUserActions(u, 28, '0 9px')}
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>

        <!-- Mobile User Cards -->
        <div class="admin-mobile-cards mobile-only-cards" id="adminUsersMobileCards">
          ${users.map(u => `
            <div class="admin-card-item" data-user-role="${escapeHtml(u.role)}" data-user-status="${escapeHtml(u.status)}" data-user-row="${escapeHtml(u.email)} ${escapeHtml(u.name)} ${escapeHtml(u.role)}">
              <div class="admin-card-item-header">
                <div style="display:flex;align-items:center;gap:8px">
                  <div style="width:34px;height:34px;border-radius:10px;background:var(--bg);border:1px solid var(--line);display:grid;place-items:center;font-weight:900;color:var(--primary);font-size:14px">
                    ${escapeHtml((u.name || u.email || 'U')[0].toUpperCase())}
                  </div>
                  <div>
                    <strong style="font-size:13px;color:var(--ink);display:block">${escapeHtml(u.name)}</strong>
                    <span style="font-size:11px;color:var(--muted);direction:ltr;display:block;text-align:right">${escapeHtml(u.email)}</span>
                  </div>
                </div>
                <span class="role-badge ${u.role === 'admin' ? 'admin' : 'user'}">${renderUserRoleLabel(u)}</span>
              </div>
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;background:var(--bg);border:1px solid var(--line);border-radius:10px;font-size:11px">
                <span class="muted" style="font-weight:700">امنیت رمز:</span>
                <span class="muted" style="font-size:11px;font-weight:700">رمزنگاری‌شده (PBKDF2)</span>
              </div>
              <div class="admin-card-item-footer">
                <div style="display:flex;align-items:center;gap:10px;font-size:11px">
                  <span>معاملات: <b>${fmt.format(u.holdingsCount || 0)}</b></span>
                  <span class="status-pill ${u.status}">${u.status === 'active' ? 'فعال' : 'مسدود'}</span>
                </div>
                <div>
                  ${renderUserActions(u, 30, '0 12px')}
                </div>
              </div>
            </div>
          `).join('')}
        </div>

        ${viewerIsPrimary ? `
          <div class="settings-card" style="margin-top:16px">
            <h3 style="margin:0 0 4px">انتقال امن دارایی‌ها بین حساب‌ها</h3>
            <p class="muted" style="font-size:11px;margin:0 0 12px;line-height:1.7">انتقال رکوردهای دارایی، واچ‌لیست و هشدارها بدون حذف حساب مبدا، همراه با پشتیبان‌گیری خودکار قبل از نوشتن و جلوگیری از ثبت تکراری یا بازنویسی اطلاعات.</p>
            <datalist id="transferAccountList">
              <option value="admin_root">admin_root (حساب مدیر قدیمی)</option>
              ${users.map(u => `<option value="${escapeHtml(u.email)}">${escapeHtml(u.name || u.email)} (${escapeHtml(u.id)})</option>`).join('')}
            </datalist>
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:10px;margin-bottom:10px">
              <div class="field">
                <label>حساب مبدا (ایمیل یا شناسه)</label>
                <input id="transferSourceInput" list="transferAccountList" placeholder="مثلاً admin_root یا ایمیل قبلی" value="admin_root" style="direction:ltr;text-align:left">
              </div>
              <div class="field">
                <label>حساب مقصد (ایمیل یا شناسه)</label>
                <input id="transferTargetInput" list="transferAccountList" placeholder="ایمیل حساب اصلی" value="${escapeHtml(state.user?.email || '')}" style="direction:ltr;text-align:left">
              </div>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button class="btn btn-soft" id="transferDryRunBtn" type="button" style="height:38px;border-radius:10px;font-size:11.5px">پیش‌نمایش انتقال (بدون تغییر)</button>
              <button class="btn btn-lime" id="transferExecuteBtn" type="button" style="height:38px;border-radius:10px;font-size:11.5px;font-weight:800">پشتیبان‌گیری و انتقال امن</button>
            </div>
            <div id="transferResultBox" style="margin-top:10px;font-size:11.5px;color:var(--muted)"></div>
          </div>
        ` : ''}
      `;

      let activeUserFilter = 'all';
      const applyUserFilter = () => {
        const q = normFa(($('#userAdminSearch')?.value || '').trim());
        const doFilter = list => list.forEach(r => {
          const rowText = normFa(r.dataset.userRow || '');
          const role = r.dataset.userRole;
          const status = r.dataset.userStatus;
          const matchQ = !q || rowText.includes(q);
          let matchF = true;
          if (activeUserFilter === 'admin') matchF = (role === 'admin');
          else if (activeUserFilter === 'user') matchF = (role !== 'admin');
          else if (activeUserFilter === 'active') matchF = (status === 'active');
          r.hidden = !(matchQ && matchF);
        });
        doFilter($$('#adminUsersTable tbody tr'));
        doFilter($$('#adminUsersMobileCards .admin-card-item'));
      };

      $('#userAdminSearch')?.addEventListener('input', applyUserFilter);
      $('#userRoleFilterRow')?.addEventListener('click', e => {
        const b = e.target.closest('[data-u-filter]');
        if (!b) return;
        $$('#userRoleFilterRow .filter').forEach(x => x.classList.remove('active'));
        b.classList.add('active');
        activeUserFilter = b.dataset.uFilter;
        applyUserFilter();
      });

      $('#adminAddUserBtn')?.addEventListener('click', () => {
        openModal(viewerIsPrimary ? 'انتخاب ادمین ثانویه / افزودن کاربر' : 'افزودن کاربر جدید', `
          <div style="display:flex;flex-direction:column;gap:12px">
            <div class="field">
              <label>ایمیل ${viewerIsPrimary ? '(ایمیل ادمین جدید یا کاربر)' : ''}</label>
              <input id="newUserEmail" type="email" placeholder="user@example.com">
            </div>
            <div class="field">
              <label>نقش در سیستم</label>
              <select id="newUserRole">
                ${viewerIsPrimary ? '<option value="admin" selected>ادمین ثانویه (بدون نیاز به سیکرت)</option>' : ''}
                <option value="user">کاربر عادی</option>
              </select>
            </div>
            <div class="field">
              <label>نام نمایشی (اختیاری)</label>
              <input id="newUserName" placeholder="مثلاً محمد علوی" style="direction:rtl;text-align:right">
            </div>
            <div class="field">
              <label id="newUserPassLabel">${viewerIsPrimary ? 'رمز عبور اولیه (برای ادمین ثانویه اختیاری است)' : 'رمز عبور (حداقل ۸ کاراکتر)'}</label>
              <input id="newUserPassword" type="password" autocomplete="new-password" placeholder="${viewerIsPrimary ? 'اختیاری — در صورت خالی بودن با ایمیل/گوگل وارد می‌شود' : 'حداقل ۸ کاراکتر'}">
            </div>
            <div class="form-actions" style="margin-top:10px">
              <button class="btn btn-dark" id="submitNewUser" type="button">ثبت و ذخیره</button>
              <button class="btn btn-soft" id="cancelNewUser" type="button">انصراف</button>
            </div>
          </div>
        `);
        const roleSelectEl = $('#newUserRole');
        const passLabelEl = $('#newUserPassLabel');
        const passInputEl = $('#newUserPassword');
        roleSelectEl?.addEventListener('change', () => {
          const isAdm = roleSelectEl.value === 'admin';
          if (passLabelEl) passLabelEl.textContent = isAdm ? 'رمز عبور اولیه (برای ادمین ثانویه اختیاری است)' : 'رمز عبور (حداقل ۸ کاراکتر)';
          if (passInputEl) passInputEl.placeholder = isAdm ? 'اختیاری — در صورت خالی بودن با ایمیل/گوگل وارد می‌شود' : 'حداقل ۸ کاراکتر';
        });
        $('#cancelNewUser').onclick = closeModal;
        $('#submitNewUser').onclick = async () => {
          const name = $('#newUserName').value.trim();
          const email = $('#newUserEmail').value.trim();
          const password = $('#newUserPassword').value.trim();
          const role = $('#newUserRole').value;
          if (!email) { toast('لطفاً ایمیل را وارد کنید'); return; }
          if (role !== 'admin' && password.length < 8) { toast('رمز عبور کاربر باید حداقل ۸ کاراکتر باشد'); return; }
          if (password && password.length < 8) { toast('در صورت وارد کردن رمز عبور، حداقل ۸ کاراکتر الزامی است'); return; }
          try {
            await api('/api/admin/users/add', { method: 'POST', body: JSON.stringify({ name, email, role, password }) });
            closeModal();
            toast(role === 'admin' ? 'ادمین ثانویه با موفقیت در داشبورد ثبت شد' : 'کاربر با موفقیت اضافه شد');
            renderAdmin();
          } catch (err) {
            toast('خطا: ' + err.message);
          }
        };
      });

      container.querySelectorAll('[data-toggle-user]').forEach(btn => {
        btn.onclick = async () => {
          btn.disabled = true;
          try {
            await api(`/api/admin/users/${encodeURIComponent(btn.dataset.toggleUser)}/toggle`, { method: 'POST' });
            toast('وضعیت کاربر تغییر کرد');
            renderAdmin();
          } catch (err) {
            toast('خطا: ' + err.message);
            btn.disabled = false;
          }
        };
      });

      container.querySelectorAll('[data-role-user]').forEach(btn => {
        btn.onclick = async () => {
          btn.disabled = true;
          try {
            await api(`/api/admin/users/${encodeURIComponent(btn.dataset.roleUser)}/role`, {
              method: 'POST',
              body: JSON.stringify({ role: btn.dataset.nextRole })
            });
            toast(btn.dataset.nextRole === 'admin' ? 'کاربر به ادمین ثانویه ارتقا یافت' : 'دسترسی ادمین لغو شد');
            renderAdmin();
          } catch (err) {
            toast('خطا: ' + err.message);
            btn.disabled = false;
          }
        };
      });

      const runAssetTransfer = async (dryRun) => {
        const source = ($('#transferSourceInput')?.value || '').trim();
        const target = ($('#transferTargetInput')?.value || '').trim();
        const box = $('#transferResultBox');
        if (!source || !target) {
          toast('لطفاً مبدا و مقصد انتقال را وارد کنید.');
          return;
        }
        if (box) box.textContent = dryRun ? 'در حال بررسی رکوردها…' : 'در حال ایجاد بکاپ و انتقال امن…';
        try {
          const res = await api('/api/admin/users/transfer-assets', {
            method: 'POST',
            body: JSON.stringify({ source, target, dryRun })
          });
          const s = res.summary || {};
          if (box) {
            box.innerHTML = `<div style="padding:10px 12px;border-radius:12px;background:var(--bg);border:1px solid var(--line);line-height:1.8;color:var(--ink)">
              <div><b>${res.dryRun ? 'پیش‌نمایش انتقال (هیچ تغییری اعمال نشد):' : 'انتقال امن با موفقیت انجام شد:'}</b></div>
              <div>دارایی‌های مبدا: <b>${fmt.format(s.sourceHoldings || 0)}</b> · افزوده‌شده به مقصد: <b style="color:var(--green)">${fmt.format(s.addedHoldings || 0)}</b> · تکراری صرف‌نظرشده: <b>${fmt.format(s.skippedDuplicateHoldings || 0)}</b></div>
              <div>واچ‌لیست جدید: <b>${fmt.format(s.addedWatch || 0)}</b> · هشدارهای جدید: <b>${fmt.format(s.addedAlerts || 0)}</b></div>
              ${res.backupKey ? `<div style="direction:ltr;text-align:right;font-size:10.5px;color:var(--muted);margin-top:4px">Backup Key: ${escapeHtml(res.backupKey)}</div>` : ''}
            </div>`;
          }
          toast(res.dryRun ? 'پیش‌نمایش انتقال آماده شد' : 'انتقال امن دارایی‌ها همراه با بکاپ انجام شد');
          if (!res.dryRun && state.user?.remote) {
            if (syncJob) { try { await syncJob; } catch {} }
            await afterLogin();
          }
        } catch (err) {
          if (box) box.innerHTML = `<span style="color:var(--red)">خطا: ${escapeHtml(err.message)}</span>`;
          toast('خطا: ' + err.message);
        }
      };

      $('#transferDryRunBtn')?.addEventListener('click', () => runAssetTransfer(true));
      $('#transferExecuteBtn')?.addEventListener('click', () => {
        askConfirm('ابتدا از داده‌های هر دو حساب نسخه پشتیبان تهیه می‌شود و سپس فقط موارد غیرتکراری بدون حذف داده قبلی منتقل می‌شوند. ادامه می‌دهید؟', () => runAssetTransfer(false));
      });
    } catch (e) {
      container.innerHTML = `<div class="empty" style="padding:20px">خطا در دریافت کاربران: ${escapeHtml(e.message)}</div>`;
    }

  } else if (activeAdminTab === 'feeds') {
    let feedFilter = 'all';
    container.innerHTML = `
      <div style="background:var(--paper);border:1px solid var(--line);border-radius:18px;padding:16px;margin-bottom:14px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px">
        <div>
          <h4 style="margin:0 0 4px;font-size:13.5px;font-weight:900;color:var(--ink)">کنترل موتور قیمت‌ها و فیدهای صرافی</h4>
          <p class="muted" style="font-size:11.5px;margin:0">تعداد کل دارایی‌های پایش‌شده: <span id="adminFeedsTotalCount">${fmt.format(assets.length)}</span> مورد</p>
        </div>
        <button class="btn btn-lime" id="adminForcePriceSync" type="button" style="height:38px;border-radius:10px;font-size:12px;font-weight:800">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-1px;margin-left:4px"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 21h5v-5"/></svg>دریافت فوری آخرین قیمت‌ها از صرافی‌ها
        </button>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;gap:10px;flex-wrap:wrap">
        <input id="feedSearchInput" class="search" placeholder="جست‌وجوی دارایی در فیدها…" style="max-width:320px;height:38px;font-size:12px">
        <div class="filter-row" id="adminFeedFilters">
          <button class="filter active" data-feed-filter="all">همه (<span id="adminFeedsAllBadge">${fmt.format(assets.length)}</span>)</button>
          <button class="filter" data-feed-filter="gold">طلا و سکه</button>
          <button class="filter" data-feed-filter="currency">ارزها</button>
          <button class="filter" data-feed-filter="crypto">رمزارزها</button>
        </div>
      </div>

      <div class="admin-table-wrap desktop-only-table">
        <table class="admin-table">
          <thead>
            <tr>
              <th>دارایی</th>
              <th>نماد</th>
              <th>دسته‌بندی</th>
              <th>منبع نرخ</th>
              <th>آخرین قیمت</th>
              <th>تغییر ۲۴ ساعته</th>
              <th>وضعیت</th>
            </tr>
          </thead>
          <tbody id="adminFeedsTableBody"></tbody>
        </table>
      </div>

      <div class="admin-mobile-cards mobile-only-cards" id="adminFeedsMobileCards"></div>
    `;

    const renderFeedsResults = () => {
      const q = normFa(($('#feedSearchInput')?.value || '').trim());
      const filtered = assets.filter(a => {
        const matchCat = (feedFilter === 'all' || a.cat === feedFilter);
        const matchQ = (!q || normFa(a.name + ' ' + a.symbol + ' ' + (a.en || '')).includes(q));
        return matchCat && matchQ;
      });
      const totalEl = $('#adminFeedsTotalCount');
      if (totalEl) totalEl.textContent = fmt.format(assets.length);
      const allBadgeEl = $('#adminFeedsAllBadge');
      if (allBadgeEl) allBadgeEl.textContent = fmt.format(assets.length);
      $$('#adminFeedFilters [data-feed-filter]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.feedFilter === feedFilter);
      });
      const tbody = $('#adminFeedsTableBody');
      if (tbody) {
        tbody.innerHTML = filtered.length ? filtered.slice(0, 50).map(a => `
          <tr>
            <td>
              <div style="display:flex;align-items:center;gap:8px">
                ${assetIcon(a)}
                <div style="text-align:right;direction:rtl">
                  <strong style="display:block;text-align:right;direction:rtl">${escapeHtml(a.name)}</strong>
                  <small style="display:block;color:var(--muted);font-size:10px;text-align:right;direction:rtl">${escapeHtml(a.symbol)}</small>
                </div>
              </div>
            </td>
            <td style="text-align:right"><span style="direction:rtl;text-align:right;display:inline-block">${escapeHtml(a.symbol)}</span></td>
            <td><span class="role-badge user">${escapeHtml(catName(a.cat))}</span></td>
            <td><span class="muted" style="font-size:11px">${escapeHtml(a.source || 'KuCoin/OKX')}</span></td>
            <td>${quote(a)}</td>
            <td style="color:${(a.change || 0) >= 0 ? 'var(--green)' : 'var(--red)'};direction:ltr;text-align:right">
              ${(a.change || 0) >= 0 ? '+' : ''}${pct.format(a.change || 0)}%
            </td>
            <td><span class="status-pill active">${a.stale ? 'کش‌شده' : 'زنده'}</span></td>
          </tr>
        `).join('') : `<tr><td colspan="7" style="text-align:center;padding:18px;color:var(--muted)">دارایی مطابقی یافت نشد.</td></tr>`;
      }
      const mobileBox = $('#adminFeedsMobileCards');
      if (mobileBox) {
        mobileBox.innerHTML = filtered.length ? filtered.slice(0, 50).map(a => `
          <div class="admin-card-item">
            <div class="admin-card-item-header">
              <div style="display:flex;align-items:center;gap:8px">
                ${assetIcon(a)}
                <div style="text-align:right;direction:rtl">
                  <strong style="font-size:13px;color:var(--ink);display:block;text-align:right;direction:rtl">${escapeHtml(a.name)}</strong>
                  <small style="color:var(--muted);font-size:10px;display:block;text-align:right;direction:rtl">${escapeHtml(a.symbol)}</small>
                </div>
              </div>
              <span class="role-badge user">${escapeHtml(catName(a.cat))}</span>
            </div>
            <div class="admin-card-item-footer" style="padding-top:6px">
              <div>
                <small style="font-size:9.5px;color:var(--muted);display:block">آخرین قیمت</small>
                <strong style="font-size:13px;color:var(--ink)">${quote(a)}</strong>
              </div>
              <div style="text-align:left;direction:ltr">
                <span class="change ${(a.change || 0) >= 0 ? 'up' : 'down'}" style="font-size:11px;font-weight:800;padding:3px 7px;border-radius:6px">
                  ${(a.change || 0) >= 0 ? '+' : ''}${pct.format(a.change || 0)}%
                </span>
              </div>
            </div>
            <div style="display:flex;justify-content:space-between;align-items:center;font-size:10px;color:var(--muted);padding-top:6px;border-top:1px dashed var(--line)">
              <span>منبع: ${escapeHtml(a.source || 'KuCoin/OKX')}</span>
              <span class="status-pill active">${a.stale ? 'کش‌شده' : 'زنده'}</span>
            </div>
          </div>
        `).join('') : `<div class="empty" style="padding:18px">دارایی مطابقی یافت نشد.</div>`;
      }
    };

    $('#feedSearchInput')?.addEventListener('input', () => renderFeedsResults());
    $('#adminFeedFilters')?.addEventListener('click', e => {
      const b = e.target.closest('[data-feed-filter]');
      if (!b) return;
      feedFilter = b.dataset.feedFilter;
      renderFeedsResults();
    });
    $('#adminForcePriceSync')?.addEventListener('click', async e => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = 'در حال دریافت…';
      try {
        await api('/api/admin/refresh-prices', { method: 'POST' });
        await loadPrices(true);
        toast('کلیه قیمت‌ها با موفقیت همگام شدند');
      } catch (err) {
        toast('خطا: ' + err.message);
      } finally {
        btn.disabled = false;
        btn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-1px;margin-left:4px"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 21h5v-5"/></svg>دریافت فوری آخرین قیمت‌ها از صرافی‌ها';
        renderFeedsResults();
      }
    });
    renderFeedsResults();

  } else if (activeAdminTab === 'broadcast') {
    try {
      const data = await api('/api/broadcast');
      const currentMsg = data?.message || '';
      container.innerHTML = `
        <div style="background:var(--paper);border:1px solid var(--line);border-radius:18px;padding:20px">
          <h4 style="margin:0 0 6px;font-size:14px;font-weight:900;color:var(--ink)">تنظیم اعلان سرتاسری سیستم</h4>
          <p class="muted" style="font-size:12px;margin:0 0 16px">این پیام به صورت یک نوار برجسته در بالای صفحهٔ اصلی برای تمام کاربران نمایش داده می‌شود.</p>

          <div style="margin-bottom:14px">
            <label style="font-size:11px;font-weight:800;color:var(--muted);display:block;margin-bottom:6px">پیش‌نمایش زنده نحوه نمایش برای کاربران:</label>
            <div id="adminBroadcastPreview" class="system-broadcast-banner" style="${currentMsg ? 'display:flex' : 'display:none'}">
              <span>${escapeHtml(currentMsg || 'متن پیش‌فرض اعلان')}</span>
            </div>
          </div>

          <div style="margin-bottom:14px">
            <label style="font-size:11px;font-weight:800;color:var(--muted);display:block;margin-bottom:6px">قالب‌های آماده اعلان سریع:</label>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button class="btn btn-soft" type="button" data-b-tpl="به علت نوسانات بازار، قیمت‌ها هر ۳۰ ثانیه یک‌بار به‌روزرسانی می‌شوند." style="height:32px;font-size:11px;padding:0 10px">نوسان شدید بازار</button>
              <button class="btn btn-soft" type="button" data-b-tpl="سرورهای صرافی در ساعت ۰۲:۰۰ بامداد به مدت ۱۰ دقیقه ارتقا می‌یابند." style="height:32px;font-size:11px;padding:0 10px">عملیات ارتقا</button>
              <button class="btn btn-soft" type="button" data-b-tpl="نسخه جدید با قابلیت رصد لحظه‌ای و ویجت‌های زنده منتشر شد." style="height:32px;font-size:11px;padding:0 10px">انتشار نسخه جدید</button>
            </div>
          </div>

          <textarea id="broadcastInput" rows="3" style="width:100%;box-sizing:border-box;padding:12px;border-radius:14px;border:1px solid var(--line);background:var(--bg);color:var(--ink);font-size:13px;font-family:inherit;margin-bottom:14px" placeholder="متن اعلان سرتاسری را اینجا تایپ کنید…">${escapeHtml(currentMsg)}</textarea>
          
          <div style="display:flex;gap:10px">
            <button class="btn btn-dark" id="saveBroadcastBtn" type="button" style="height:42px;border-radius:12px;font-size:12.5px;font-weight:800">ذخیره و انتشار اعلان عمومی</button>
            <button class="btn btn-soft" id="clearBroadcastBtn" type="button" style="height:42px;border-radius:12px;font-size:12px">حذف اعلان</button>
          </div>
        </div>
      `;

      const inp = $('#broadcastInput');
      const prev = $('#adminBroadcastPreview');
      inp?.addEventListener('input', () => {
        const val = inp.value.trim();
        if (prev) {
          prev.style.display = val ? 'flex' : 'none';
          prev.innerHTML = `<span>${escapeHtml(val || 'متن پیش‌فرض اعلان')}</span>`;
        }
      });

      container.querySelectorAll('[data-b-tpl]').forEach(b => {
        b.onclick = () => {
          inp.value = b.dataset.bTpl;
          inp.dispatchEvent(new Event('input'));
        };
      });

      $('#saveBroadcastBtn').onclick = async () => {
        const msg = inp.value.trim();
        try {
          await api('/api/admin/broadcast', { method: 'POST', body: JSON.stringify({ message: msg }) });
          toast('اعلان عمومی ذخیره و منتشر شد');
          updateBroadcastBanner(true);
        } catch (err) {
          toast('خطا: ' + err.message);
        }
      };

      $('#clearBroadcastBtn').onclick = async () => {
        try {
          await api('/api/admin/broadcast', { method: 'POST', body: JSON.stringify({ message: '' }) });
          inp.value = '';
          inp.dispatchEvent(new Event('input'));
          toast('اعلان عمومی حذف شد');
          updateBroadcastBanner(true);
        } catch (err) {
          toast('خطا: ' + err.message);
        }
      };
    } catch (e) {
      container.innerHTML = `<div class="empty">خطا: ${escapeHtml(e.message)}</div>`;
    }

  } else if (activeAdminTab === 'logs') {
    container.innerHTML = '<div class="muted" style="padding:20px;text-align:center">در حال دریافت وقایع سیستم…</div>';
    try {
      const data = await api('/api/admin/logs');
      const logs = data.logs || [];
      container.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;gap:10px;flex-wrap:wrap">
          <div>
            <h4 style="margin:0 0 4px;font-size:13.5px;font-weight:900;color:var(--ink)">ثبت وقایع امنیتی و گزارش عملکرد سیستم</h4>
            <p class="muted" style="margin:0;font-size:11px">تعداد وقایع ثبت‌شده: ${fmt.format(logs.length)} رویداد</p>
          </div>
          <div style="display:flex;gap:8px">
            <button class="btn btn-soft" id="adminClearLogsBtn" type="button" style="height:36px;border-radius:10px;font-size:11.5px">پاکسازی لاگ‌ها</button>
            <button class="btn btn-soft" id="adminDownloadLogsBtn" type="button" style="height:36px;border-radius:10px;font-size:11.5px">خروجی لاگ</button>
          </div>
        </div>

        <div class="admin-table-wrap desktop-only-table">
          <table class="admin-table">
            <thead>
              <tr>
                <th>زمان</th>
                <th>نوع رویداد</th>
                <th>شرح گزارش سیستم</th>
              </tr>
            </thead>
            <tbody>
              ${logs.map(l => `
                <tr>
                  <td style="color:var(--muted);white-space:nowrap">${escapeHtml(l.time || 'هم‌اکنون')}</td>
                  <td><span class="role-badge ${l.type === 'auth' ? 'admin' : (l.type === 'admin' ? 'admin' : 'user')}">${escapeHtml(l.type || 'info')}</span></td>
                  <td>${escapeHtml(l.msg || '')}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>

        <div class="admin-mobile-cards mobile-only-cards">
          ${logs.map(l => `
            <div class="admin-card-item" style="padding:11px 13px;gap:6px">
              <div class="admin-card-item-header">
                <span class="role-badge ${l.type === 'auth' ? 'admin' : (l.type === 'admin' ? 'admin' : 'user')}">${escapeHtml(l.type || 'info')}</span>
                <span style="font-size:10.5px;color:var(--muted)">${escapeHtml(l.time || 'هم‌اکنون')}</span>
              </div>
              <div style="font-size:12px;color:var(--ink);line-height:1.6;word-break:break-word">
                ${escapeHtml(l.msg || '')}
              </div>
            </div>
          `).join('')}
        </div>
      `;

      $('#adminClearLogsBtn')?.addEventListener('click', async () => {
        try {
          await api('/api/admin/logs/clear', { method: 'POST' });
          toast('گزارش وقایع پاکسازی شد');
          renderAdmin();
        } catch (err) {
          toast('خطا: ' + err.message);
        }
      });

      $('#adminDownloadLogsBtn')?.addEventListener('click', () => {
        download('system-audit-logs.json', logs);
        toast('فایل لاگ دانلود شد');
      });
    } catch (e) {
      container.innerHTML = `<div class="empty">خطا در بارگذاری لاگ‌ها: ${escapeHtml(e.message)}</div>`;
    }

  } else if (activeAdminTab === 'settings') {
    try {
      const data = await api('/api/admin/settings');
      const s = data?.settings || {};
      container.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:12px">
          <div class="settings-card">
            <h3>تنظیمات کلان سامانه</h3>
            <div class="setting">
              <div>
                <strong>حالت تعمیرات و نگهداری (Maintenance Mode)</strong>
                <small>قطع دسترسی عمومی به جز مدیر کل</small>
              </div>
              <button class="switch ${s.maintenance ? 'on' : ''}" id="admSetMaintenance" type="button"></button>
            </div>
            <div class="setting">
              <div>
                <strong>واحد پولی پایه سیستم</strong>
                <small>محاسبه تمام گزارش‌ها و هشدارها</small>
              </div>
              <select id="admSetCurrency">
                <option value="toman" ${s.baseCurrency === 'toman' ? 'selected' : ''}>تومان</option>
                <option value="rial" ${s.baseCurrency === 'rial' ? 'selected' : ''}>ریال</option>
              </select>
            </div>
            <div class="setting">
              <div>
                <strong>فاصله زمانی استعلام خودکار قیمت‌ها</strong>
                <small>پولینگ در پس‌زمینه</small>
              </div>
              <select id="admSetInterval">
                <option value="15" ${s.pollIntervalSec === 15 ? 'selected' : ''}>۱۵ ثانیه (پیشنهادی)</option>
                <option value="30" ${s.pollIntervalSec === 30 ? 'selected' : ''}>۳۰ ثانیه</option>
                <option value="60" ${s.pollIntervalSec === 60 ? 'selected' : ''}>۶۰ ثانیه</option>
              </select>
            </div>
            <div class="setting">
              <div>
                <strong>امکان ثبت‌نام کاربران جدید</strong>
                <small>باز بودن فرم عضویت برای کاربران جدید</small>
              </div>
              <button class="switch ${s.allowNewRegistrations !== false ? 'on' : ''}" id="admSetReg" type="button"></button>
            </div>
          </div>

          <div style="display:flex;gap:10px">
            <button class="btn btn-dark" id="admSaveSettingsBtn" type="button" style="height:44px;border-radius:12px;font-size:13px;font-weight:800">
              ذخیره تنظیمات هسته سامانه
            </button>
          </div>

          <div class="settings-card" style="margin-top:6px">
            <h3 style="margin:0 0 4px">وضعیت و اجرای امن Migration دیتابیس (D1)</h3>
            <p class="muted" style="font-size:11px;margin:0 0 10px;line-height:1.7">بررسی جدول <code>schema_migrations</code> و ایجاد ایمن ستون‌ها یا ایندکس‌های ناقص بدون حذف هیچ رکورد یا جدول قبلی.</p>
            <div id="admMigrationStatusBox" style="font-size:11.5px;color:var(--muted);margin-bottom:10px">در حال بررسی وضعیت دیتابیس…</div>
            <button class="btn btn-soft" id="admRunMigrationsBtn" type="button" style="height:38px;border-radius:10px;font-size:11.5px;font-weight:800">اجرای امن Migration بدون حذف داده</button>
          </div>
        </div>
      `;

      $('#admSetMaintenance')?.addEventListener('click', e => e.target.classList.toggle('on'));
      $('#admSetReg')?.addEventListener('click', e => e.target.classList.toggle('on'));

      $('#admSaveSettingsBtn')?.addEventListener('click', async () => {
        const payload = {
          maintenance: $('#admSetMaintenance').classList.contains('on'),
          baseCurrency: $('#admSetCurrency').value,
          pollIntervalSec: Number($('#admSetInterval').value) || 15,
          allowNewRegistrations: $('#admSetReg').classList.contains('on')
        };
        try {
          await api('/api/admin/settings', { method: 'POST', body: JSON.stringify(payload) });
          toast('تنظیمات هسته با موفقیت ذخیره شد');
        } catch (err) {
          toast('خطا: ' + err.message);
        }
      });

      const refreshMigrationBox = async () => {
        const mBox = $('#admMigrationStatusBox');
        if (!mBox) return;
        try {
          const ms = await api('/api/admin/migrations');
          const migCount = Array.isArray(ms.migrations) ? ms.migrations.length : 0;
          const missIdx = Array.isArray(ms.missingIndexes) ? ms.missingIndexes.length : 0;
          const missCol = Array.isArray(ms.missingColumns) ? ms.missingColumns.length : 0;
          mBox.innerHTML = `<div style="padding:10px 12px;border-radius:12px;background:var(--bg);border:1px solid var(--line);line-height:1.8;color:var(--ink)">
            <div>وضعیت کلی: <b style="color:${ms.healthy ? 'var(--green)' : 'var(--orange)'}">${ms.healthy ? 'سالم و هماهنگ' : 'نیازمند همگام‌سازی'}</b></div>
            <div>تعداد Migrationهای ثبت‌شده: <b>${fmt.format(migCount)}</b> · ایندکس‌های ناقص: <b>${fmt.format(missIdx)}</b> · ستون‌های ناقص: <b>${fmt.format(missCol)}</b></div>
          </div>`;
        } catch (err) {
          mBox.textContent = 'خطا در بررسی وضعیت Migration: ' + err.message;
        }
      };
      refreshMigrationBox();
      $('#admRunMigrationsBtn')?.addEventListener('click', async e => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = 'در حال اجرا…';
        try {
          await api('/api/admin/migrations/run', { method: 'POST' });
          toast('Migration با موفقیت و بدون حذف داده اجرا شد');
          await refreshMigrationBox();
        } catch (err) {
          toast('خطا: ' + err.message);
        } finally {
          btn.disabled = false;
          btn.textContent = 'اجرای امن Migration بدون حذف داده';
        }
      });
    } catch (e) {
      container.innerHTML = `<div class="empty">خطا در بارگذاری تنظیمات: ${escapeHtml(e.message)}</div>`;
    }
  }
}

let lastBroadcastFetchAt = 0, broadcastJob = null;
async function updateBroadcastBanner(force = false) {
  const b = $('#systemBroadcastBanner');
  if (!b) return;
  if (!force && lastBroadcastFetchAt > 0 && Date.now() - lastBroadcastFetchAt < 600000) return;
  if (broadcastJob && !force) return broadcastJob;
  broadcastJob = (async () => {
    try {
      const j = await api('/api/broadcast');
      lastBroadcastFetchAt = Date.now();
      if (j?.message) {
        b.innerHTML = `<span style="display:flex;align-items:center;gap:6px"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 11 18-5v12L3 13v-2z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/></svg><span>${escapeHtml(j.message)}</span></span>`;
        b.style.display = 'flex';
      } else {
        b.style.display = 'none';
        b.innerHTML = '';
      }
    } catch {
      b.style.display = 'none';
    } finally {
      broadcastJob = null;
    }
  })();
  return broadcastJob;
}
