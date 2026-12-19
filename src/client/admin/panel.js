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
    container.innerHTML = '<div class="muted" style="padding:20px;text-align:center">در حال بارگذاری مدیریت منابع قیمت، APIها و کاتالوگ دارایی‌ها…</div>';
    try {
      const formatFeedPing = (f) => {
        const ms = f?.lastPingMs ?? f?.pingMs;
        if (Number(ms) > 0) return escapeHtml(String(ms)) + ' ms';
        if (f?.timerLimited) return '&lt; 1 ms';
        return '—';
      };
      const formatShortTs = (ts) => {
        if (!ts || Number(ts) <= 0) return '—';
        try {
          const d = new Date(Number(ts) * 1000);
          return d.toLocaleDateString('fa-IR', { month: 'numeric', day: 'numeric' }) + ' · ' + d.toLocaleTimeString('fa-IR', { hour: '2-digit', minute: '2-digit', hour12: false });
        } catch {
          return '—';
        }
      };
      const formatAssetPriceBadge = (a) => {
        if (a.priceStatus !== 'priced' || !(Number(a.latestPrice) > 0)) return '<span class="cat-stat-chip">بدون قیمت</span>';
        const cur = a.baseCurrency || 'IRT';
        const curLabel = cur === 'IRT' ? 'تومان' : (cur === 'POINTS' ? 'واحد' : cur);
        const valStr = Number(a.latestPrice).toLocaleString('en-US', { maximumFractionDigits: cur === 'IRT' ? 0 : 4 });
        return `<strong style="direction:ltr;unicode-bidi:isolate;font-size:12px;color:var(--ink)">${valStr} <small style="color:var(--muted);font-weight:700">${escapeHtml(curLabel)}</small></strong>`;
      };
      const catState = {
        sources: [],
        adapters: [],
        summary: null,
        categories: [],
        importStatus: null,
        expandedCat: null,
        catQuery: {},
        catAssetsCache: {},
        selectedByCat: {}
      };

      const SOURCE_TYPE_LABELS = {
        crypto: 'رمزارز (مستقل)',
        domestic: 'بازار داخلی',
        tether: 'تتر (مستقل)',
        external_catalog: 'کاتالوگ خارجی',
        websocket: 'WebSocket',
        custom: 'سفارشی REST'
      };
      const AUTH_LABELS = {
        none: 'بدون احراز هویت',
        bearer_env: 'Bearer از متغیر محیطی',
        header_env: 'X-API-Key از متغیر محیطی',
        basic_env: 'Basic از متغیر محیطی'
      };
      const HISTORY_STATUS_LABELS = {
        active: 'تاریخچه فعال',
        partial: 'تاریخچه جزئی',
        available: 'آماده ایمپورت',
        no_history: 'بدون تاریخچه',
        failed: 'خطای ایمپورت'
      };

      const loadAllCatalogState = async () => {
        const [srcRes, catRes, impRes] = await Promise.all([
          api('/api/admin/sources'),
          api('/api/admin/categories'),
          api('/api/admin/imports/status')
        ]);
        catState.sources = Array.isArray(srcRes?.sources) ? srcRes.sources : [];
        catState.adapters = Array.isArray(srcRes?.adapters) ? srcRes.adapters : [];
        catState.summary = srcRes?.summary || null;
        catState.categories = Array.isArray(catRes?.categories) ? catRes.categories : [];
        catState.importStatus = impRes || null;
      };

      const loadCategoryAssets = async (catId) => {
        if (catId === 'crypto') return;
        const q = catState.catQuery[catId] || { search: '', status: 'all', offset: 0, limit: 30 };
        const params = new URLSearchParams({
          categoryId: catId,
          search: q.search || '',
          status: q.status === 'all' ? '' : q.status,
          limit: String(q.limit || 30),
          offset: String(q.offset || 0)
        });
        const res = await api(`/api/admin/catalog/assets?${params.toString()}`);
        catState.catAssetsCache[catId] = res;
      };

      const openSourceModal = (existing = null) => {
        const isEdit = Boolean(existing);
        const cfg = existing?.configJson || {};
        const adapterOpts = (catState.adapters.length ? catState.adapters : [
          { key: 'custom_json_rest', labelFa: 'REST JSON سفارشی (نگاشت مسیر داده)' },
          { key: 'tabloo_tgju', labelFa: 'Tabloo (TGJU غیرازمزارز)' },
          { key: 'nerkhara', labelFa: 'NerkhAra' },
          { key: 'bonbast', labelFa: 'Bonbast' },
          { key: 'wallex_rest', labelFa: 'Wallex REST' },
          { key: 'websocket_unsupported', labelFa: 'WebSocket (غیرفعال / ناموجود)' }
        ]).map(ad => `<option value="${escapeHtml(ad.key)}" ${(existing?.adapterKey || 'custom_json_rest') === ad.key ? 'selected' : ''}>${escapeHtml(ad.labelFa)}</option>`).join('');

        openModal(isEdit ? `ویرایش منبع: ${existing.name}` : 'افزودن API جدید به مدیریت مرکزی', `
          <div style="display:flex;flex-direction:column;gap:8px">
            <div class="cat-modal-scroll">
            <div class="cat-modal-grid">
              <div class="field">
                <label>نام منبع</label>
                <input id="srcName" value="${escapeHtml(existing?.name || '')}" placeholder="مثلاً TGJU Custom REST" required>
              </div>
              <div class="field">
                <label>شناسه داخلی (انگلیسی)</label>
                <input id="srcId" value="${escapeHtml(existing?.id || '')}" placeholder="مثلاً f_my_api" style="direction:ltr;text-align:left" ${isEdit ? 'disabled' : ''}>
              </div>
            </div>
            <div class="cat-modal-grid">
              <div class="field">
                <label>آدرس پایه (فقط HTTPS عمومی)</label>
                <input id="srcBaseUrl" value="${escapeHtml(existing?.baseUrl || existing?.url || '')}" placeholder="https://api.example.com" style="direction:ltr;text-align:left" required>
              </div>
              <div class="field">
                <label>مسیر Endpoint (اختیاری)</label>
                <input id="srcEndpoint" value="${escapeHtml(existing?.endpoint || '')}" placeholder="/v1/prices" style="direction:ltr;text-align:left">
              </div>
            </div>
            <div class="cat-modal-grid">
              <div class="field">
                <label>نوع منبع</label>
                <select id="srcType">
                  <option value="domestic" ${(existing?.sourceType || '') === 'domestic' ? 'selected' : ''}>بازار داخلی</option>
                  <option value="external_catalog" ${(existing?.sourceType || '') === 'external_catalog' ? 'selected' : ''}>کاتالوگ خارجی</option>
                  <option value="custom" ${(!existing || existing?.sourceType === 'custom') ? 'selected' : ''}>سفارشی REST</option>
                  <option value="tether" ${(existing?.sourceType || '') === 'tether' ? 'selected' : ''}>تتر</option>
                  <option value="crypto" ${(existing?.sourceType || '') === 'crypto' ? 'selected' : ''}>رمزارز (مستقل)</option>
                  <option value="websocket" ${(existing?.sourceType || '') === 'websocket' ? 'selected' : ''}>WebSocket (پشتیبانی‌نشده)</option>
                </select>
              </div>
              <div class="field">
                <label>آداپتور پردازش داده</label>
                <select id="srcAdapter">${adapterOpts}</select>
              </div>
            </div>
            <div class="cat-modal-grid">
              <div class="field">
                <label>روش HTTP</label>
                <select id="srcMethod">
                  <option value="GET" ${(existing?.method || 'GET') === 'GET' ? 'selected' : ''}>GET</option>
                  <option value="POST" ${(existing?.method || '') === 'POST' ? 'selected' : ''}>POST</option>
                </select>
              </div>
              <div class="field">
                <label>محدودیت نرخ (درخواست/دقیقه)</label>
                <input id="srcRateLimit" type="number" min="1" max="1000" value="${escapeHtml(String(existing?.rateLimitPerMin || 60))}" style="direction:ltr;text-align:left">
              </div>
            </div>
            <div class="cat-modal-grid">
              <div class="field">
                <label>احراز هویت (بدون ذخیره کلید خام)</label>
                <select id="srcAuthType">
                  <option value="none" ${(existing?.authType || 'none') === 'none' ? 'selected' : ''}>بدون احراز هویت</option>
                  <option value="bearer_env" ${(existing?.authType || '') === 'bearer_env' ? 'selected' : ''}>Bearer Token از Secret سرور</option>
                  <option value="header_env" ${(existing?.authType || '') === 'header_env' ? 'selected' : ''}>X-API-Key از Secret سرور</option>
                  <option value="basic_env" ${(existing?.authType || '') === 'basic_env' ? 'selected' : ''}>Basic Auth از Secret سرور</option>
                </select>
              </div>
              <div class="field">
                <label>نام متغیر محیطی Secret (اختیاری)</label>
                <input id="srcSecretName" value="${escapeHtml(existing?.authSecretName || '')}" placeholder="مثلاً MY_PROVIDER_API_KEY" style="direction:ltr;text-align:left">
              </div>
            </div>
            <div id="customJsonCfgBox" style="background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:10px;font-size:11px;display:${(existing?.adapterKey || 'custom_json_rest') === 'custom_json_rest' ? 'block' : 'none'}">
              <div style="font-weight:800;color:var(--ink);margin-bottom:6px">تنظیمات مسیر JSON (امن و بدون اجرای کد):</div>
              <div class="cat-modal-grid">
                <div class="field"><label>مسیر قیمت (pricePath)</label><input id="cfgPricePath" value="${escapeHtml(cfg.pricePath || '')}" placeholder="data.items.0.price" style="direction:ltr;text-align:left"></div>
                <div class="field"><label>مسیر نماد (symbolPath)</label><input id="cfgSymbolPath" value="${escapeHtml(cfg.symbolPath || '')}" placeholder="data.items.0.symbol" style="direction:ltr;text-align:left"></div>
                <div class="field"><label>واحد (unit)</label><input id="cfgUnit" value="${escapeHtml(cfg.unit || '')}" placeholder="toman / gram / barrel" style="direction:ltr;text-align:left"></div>
                <div class="field"><label>ارز مبنا (currency)</label><input id="cfgCurrency" value="${escapeHtml(cfg.currency || 'IRT')}" placeholder="IRT / USD / POINTS" style="direction:ltr;text-align:left"></div>
              </div>
            </div>
            <div style="font-size:11px;color:var(--muted);line-height:1.6">
              کلیدهای محرمانه در دیتابیس ذخیره نمی‌شوند؛ فقط نام متغیر محیطی سرور ثبت می‌شود. آدرس‌های محلی و WebSocket فعال نمی‌شوند.
            </div>
            </div>
            <div class="form-actions" style="margin-top:4px;padding-top:10px;border-top:1px solid var(--line)">
              <button class="btn btn-lime" id="submitSrcModal" type="button" style="height:40px;font-weight:800">${isEdit ? 'ذخیره تغییرات' : 'ثبت منبع API'}</button>
              <button class="btn btn-soft" id="cancelSrcModal" type="button" style="height:40px">انصراف</button>
            </div>
          </div>
        `);

        $('#srcAdapter')?.addEventListener('change', (ev) => {
          const box = $('#customJsonCfgBox');
          if (box) box.style.display = ev.target.value === 'custom_json_rest' ? 'block' : 'none';
        });
        $('#cancelSrcModal').onclick = closeModal;
        $('#submitSrcModal').onclick = async () => {
          const adapterKey = $('#srcAdapter').value;
          const payload = {
            id: isEdit ? existing.id : ($('#srcId').value.trim() || undefined),
            name: $('#srcName').value.trim(),
            baseUrl: $('#srcBaseUrl').value.trim(),
            endpoint: $('#srcEndpoint').value.trim(),
            sourceType: $('#srcType').value,
            adapterKey,
            method: $('#srcMethod').value,
            rateLimitPerMin: Number($('#srcRateLimit').value) || 60,
            authType: $('#srcAuthType').value,
            authSecretName: $('#srcSecretName').value.trim(),
            configJson: adapterKey === 'custom_json_rest' ? {
              pricePath: $('#cfgPricePath')?.value.trim() || '',
              symbolPath: $('#cfgSymbolPath')?.value.trim() || '',
              unit: $('#cfgUnit')?.value.trim() || '',
              currency: $('#cfgCurrency')?.value.trim() || 'IRT'
            } : (existing?.configJson || {})
          };
          if (!payload.name || !payload.baseUrl) {
            toast('نام و آدرس پایه الزامی است.');
            return;
          }
          try {
            if (isEdit) {
              await api(`/api/admin/sources/${encodeURIComponent(existing.id)}`, { method: 'PUT', body: JSON.stringify(payload) });
              toast('تنظیمات منبع API ذخیره شد');
            } else {
              await api('/api/admin/sources', { method: 'POST', body: JSON.stringify(payload) });
              toast('منبع API جدید ثبت شد');
            }
            closeModal();
            await loadAllCatalogState();
            renderView();
          } catch (err) {
            toast('خطا: ' + err.message);
          }
        };
      };

      const openAssetEditModal = (a, catId) => {
        const catOpts = catState.categories.map(c =>
          `<option value="${escapeHtml(c.id)}" ${a.categoryId === c.id ? 'selected' : ''}>${escapeHtml(c.nameFa)}</option>`
        ).join('');
        const srcOpts = catState.sources.filter(s => !(a.id === 'usdt' && s.id === 'f_tabloo')).map(s =>
          `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)} (${escapeHtml(s.id)})</option>`
        ).join('');

        openModal(`مدیریت دارایی: ${a.nameFa}`, `
          <div style="display:flex;flex-direction:column;gap:12px">
            <div class="cat-modal-grid">
              <div class="field">
                <label>نام فارسی</label>
                <input id="astNameFa" value="${escapeHtml(a.nameFa || '')}">
              </div>
              <div class="field">
                <label>دسته‌بندی اصلی</label>
                <select id="astCategory">${catOpts}</select>
              </div>
            </div>
            <div class="cat-modal-grid">
              <div class="field">
                <label>آیکون (کد پرچم/دارایی یا cat:...)</label>
                <input id="astIcon" value="${escapeHtml(a.icon || '')}" style="direction:ltr;text-align:left">
              </div>
              <div class="field" style="display:flex;align-items:center;gap:14px;padding-top:18px">
                <label style="display:flex;align-items:center;gap:6px;margin:0;font-size:12px"><input type="checkbox" id="astActive" ${a.isActive ? 'checked' : ''}> فعال</label>
                <label style="display:flex;align-items:center;gap:6px;margin:0;font-size:12px"><input type="checkbox" id="astPublic" ${a.isPublic ? 'checked' : ''}> نمایش عمومی</label>
                <label style="display:flex;align-items:center;gap:6px;margin:0;font-size:12px"><input type="checkbox" id="astReview" ${a.needsReview ? 'checked' : ''}> نیازمند بازبینی</label>
              </div>
            </div>
            <div style="background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:10px">
              <div style="font-size:11.5px;font-weight:800;margin-bottom:6px">منابع قیمت متصل به این دارایی (اصلی و جایگزین‌ها):</div>
              <div class="cat-mapping-list" style="margin-bottom:8px">
                ${(a.mappings || []).length ? (a.mappings || []).map(mp => `
                  <span class="cat-mapping-tag ${mp.isPrimary ? 'primary' : ''}">
                    <strong>${mp.isPrimary ? 'اصلی' : 'پشتیبان #' + mp.priority}:</strong> ${escapeHtml(mp.sourceName || mp.apiSourceId)}
                    <span style="direction:ltr;color:var(--muted)">(${escapeHtml(mp.externalSymbol)})</span>
                    <button type="button" data-del-map="${escapeHtml(String(mp.id))}" style="border:0;background:transparent;color:var(--red);cursor:pointer;font-weight:900;padding:0 2px" title="جدا کردن منبع">×</button>
                  </span>
                `).join('') : '<span class="muted" style="font-size:11px">هیچ منبعی متصل نشده است.</span>'}
              </div>
              <div class="cat-toolbar" style="margin-bottom:0">
                <select id="mapAddSource" style="flex:1 1 150px">${srcOpts}</select>
                <input id="mapAddSym" class="search" placeholder="نماد در API" value="${escapeHtml(a.externalId || a.symbol || a.id)}" style="flex:1 1 120px;direction:ltr;text-align:left">
                <label style="display:flex;align-items:center;gap:4px;font-size:11px"><input type="checkbox" id="mapAddPrimary"> اصلی</label>
                <button class="btn btn-soft" id="mapAddBtn" type="button" style="height:36px;padding:0 10px;font-size:11px">افزودن پیوند</button>
              </div>
            </div>
            <div class="form-actions">
              <button class="btn btn-lime" id="saveAssetBtn" type="button" style="height:40px;font-weight:800">ذخیره تغییرات دارایی</button>
              <button class="btn btn-soft" id="cancelAssetBtn" type="button" style="height:40px">بستن</button>
            </div>
          </div>
        `);

        $('#cancelAssetBtn').onclick = closeModal;
        $('#saveAssetBtn').onclick = async () => {
          try {
            await api(`/api/admin/catalog/assets/${encodeURIComponent(a.id)}`, {
              method: 'PUT',
              body: JSON.stringify({
                nameFa: $('#astNameFa').value.trim(),
                categoryId: $('#astCategory').value,
                icon: $('#astIcon').value.trim(),
                isActive: $('#astActive').checked,
                isPublic: $('#astPublic').checked,
                needsReview: $('#astReview').checked
              })
            });
            closeModal();
            toast('اطلاعات دارایی بروزرسانی شد');
            await loadAllCatalogState();
            await loadCategoryAssets(catId);
            if ($('#astCategory').value !== catId) await loadCategoryAssets($('#astCategory').value);
            renderView();
          } catch (err) {
            toast('خطا: ' + err.message);
          }
        };
        $('#mapAddBtn').onclick = async () => {
          try {
            const res = await api(`/api/admin/catalog/assets/${encodeURIComponent(a.id)}/mappings`, {
              method: 'POST',
              body: JSON.stringify({
                apiSourceId: $('#mapAddSource').value,
                externalSymbol: $('#mapAddSym').value.trim() || a.id,
                isPrimary: $('#mapAddPrimary').checked,
                priority: $('#mapAddPrimary').checked ? 1 : ((a.mappings?.length || 0) + 2)
              })
            });
            toast('پیوند API ثبت شد');
            await loadAllCatalogState();
            await loadCategoryAssets(catId);
            if (res?.asset) openAssetEditModal(res.asset, catId);
            renderView();
          } catch (err) {
            toast('خطا: ' + err.message);
          }
        };
        document.querySelectorAll('[data-del-map]').forEach(btn => {
          btn.onclick = async () => {
            try {
              await api(`/api/admin/catalog/assets/${encodeURIComponent(a.id)}/mappings/${encodeURIComponent(btn.dataset.delMap)}`, { method: 'DELETE' });
              toast('پیوند منبع جدا شد (دارایی و تاریخچه حفظ شدند)');
              await loadAllCatalogState();
              await loadCategoryAssets(catId);
              const refreshed = (catState.catAssetsCache[catId]?.assets || []).find(x => x.id === a.id);
              if (refreshed) openAssetEditModal(refreshed, catId);
              else closeModal();
              renderView();
            } catch (err) {
              toast('خطا: ' + err.message);
            }
          };
        });
      };

      const renderCategoryBodyHtml = (c) => {
        if (c.id === 'crypto') {
          return `
            <div style="background:var(--paper);border:1px solid var(--line);border-radius:12px;padding:12px;font-size:12px;line-height:1.8;color:var(--muted)">
              <strong style="color:var(--ink);display:block;margin-bottom:4px">سیستم مستقل رمزارزها (بدون تغییر و ایزوله از Tabloo)</strong>
              منابع رمزارزها (Binance Public REST، KuCoin، OKX و Gate.io)، کش، تاریخچه، آیکون‌ها و منطق محاسبه قیمت دقیقاً با موتور فعلی مالِت کار می‌کنند و هیچ رمزارزی از Tabloo دریافت نمی‌شود. برای مدیریت ترتیب صرافی‌های رمزارز از فهرست مرکزی APIها در بالا استفاده کنید.
            </div>
          `;
        }
        const q = catState.catQuery[c.id] || { search: '', status: 'all', offset: 0, limit: 30 };
        const data = catState.catAssetsCache[c.id];
        if (!data) return '<div class="muted" style="font-size:12px;padding:8px">در حال بارگذاری دارایی‌های این دسته…</div>';
        const rows = data.assets || [];
        const total = Number(data.total) || 0;
        const pageNum = Math.floor((q.offset || 0) / (q.limit || 30)) + 1;
        const pageCount = Math.max(1, Math.ceil(total / (q.limit || 30)));
        const sel = catState.selectedByCat[c.id] || new Set();
        const bulkSrcOpts = catState.sources.filter(s => s.isSupported && s.id !== 'f_nobitex_ws').map(s =>
          `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`
        ).join('');

        return `
          <div class="cat-toolbar">
            <input class="search" data-cat-search="${escapeHtml(c.id)}" value="${escapeHtml(q.search || '')}" placeholder="جست‌وجوی نام، نماد یا شناسه…" style="flex:1 1 200px">
            <select data-cat-status="${escapeHtml(c.id)}" style="background:var(--paper);border:1px solid var(--line);border-radius:10px;padding:0 10px;color:var(--ink)">
              <option value="all" ${q.status === 'all' ? 'selected' : ''}>همه وضعیت‌ها</option>
              <option value="priced" ${q.status === 'priced' ? 'selected' : ''}>دارای قیمت</option>
              <option value="no_price" ${q.status === 'no_price' ? 'selected' : ''}>بدون قیمت</option>
              <option value="has_history" ${q.status === 'has_history' ? 'selected' : ''}>دارای تاریخچه</option>
              <option value="no_history" ${q.status === 'no_history' ? 'selected' : ''}>بدون تاریخچه</option>
              <option value="needs_review" ${q.status === 'needs_review' ? 'selected' : ''}>نیازمند بازبینی</option>
            </select>
            <button class="btn btn-soft" data-cat-apply="${escapeHtml(c.id)}" type="button" style="height:36px;padding:0 12px;font-size:11.5px;border-radius:10px">اعمال فیلتر</button>
          </div>
          ${rows.length ? `
            <div class="cat-toolbar" style="background:var(--paper);border:1px solid var(--line);border-radius:10px;padding:8px 10px">
              <span style="font-size:11px;color:var(--muted)">اتصال گروهی (${fmt.format(sel.size)} انتخاب‌شده):</span>
              <select data-bulk-src="${escapeHtml(c.id)}" style="flex:1 1 160px;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:0 8px;color:var(--ink);height:32px;font-size:11.5px">${bulkSrcOpts}</select>
              <button class="btn btn-soft" data-bulk-apply="${escapeHtml(c.id)}" type="button" style="height:32px;padding:0 10px;font-size:11px;border-radius:8px">اتصال به موارد انتخابی</button>
            </div>
          ` : ''}
          <div>
            ${rows.length ? rows.map(a => {
              const primaryMap = (a.mappings || []).find(m => m.isPrimary) || (a.mappings || [])[0];
              const isSelected = sel.has(a.id);
              return `
                <div class="cat-asset-row">
                  <div class="cat-asset-top">
                    <div style="display:flex;align-items:center;gap:8px;min-width:0;flex:1">
                      <input type="checkbox" data-cat-check="${escapeHtml(c.id)}" data-asset-id="${escapeHtml(a.id)}" ${isSelected ? 'checked' : ''}>
                      <div style="min-width:0">
                        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                          <strong style="font-size:12.5px;color:var(--ink)">${escapeHtml(a.nameFa)}</strong>
                          <span class="role-badge user" style="direction:ltr">${escapeHtml(a.symbol || a.id)}</span>
                          ${a.id === 'usdt' ? '<span class="cat-stat-chip ok">Wallex REST مستقل</span>' : ''}
                          ${a.id === 'silver999' ? '<span class="cat-stat-chip ok">منتقل‌شده از طلا</span>' : ''}
                          ${a.needsReview ? '<span class="cat-stat-chip warn">نیازمند بازبینی</span>' : ''}
                        </div>
                        <div class="cat-asset-meta" style="margin-top:3px">
                          <span style="direction:ltr">${escapeHtml(a.id)}</span>
                          <span>· واحد: ${escapeHtml(a.unit || 'unit')} (${escapeHtml(a.baseCurrency || 'IRT')})</span>
                          <span>· ${escapeHtml(HISTORY_STATUS_LABELS[a.historyStatus] || a.historyStatus)}${a.historyRows > 0 ? ` (${fmt.format(a.historyRows)} ردیف)` : ''}</span>
                        </div>
                      </div>
                    </div>
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                      ${formatAssetPriceBadge(a)}
                      <button class="btn btn-soft" data-asset-edit="${escapeHtml(a.id)}" data-asset-cat="${escapeHtml(c.id)}" type="button" style="height:30px;padding:0 10px;font-size:11px;border-radius:8px">ویرایش / منابع</button>
                    </div>
                  </div>
                  <div class="cat-mapping-list">
                    ${primaryMap ? `<span class="cat-mapping-tag primary">منبع اصلی: ${escapeHtml(primaryMap.sourceName || primaryMap.apiSourceId)}</span>` : '<span class="cat-stat-chip">بدون منبع متصل</span>'}
                    ${(a.mappings || []).filter(m => !primaryMap || m.id !== primaryMap.id).slice(0, 3).map(m => `<span class="cat-mapping-tag">پشتیبان: ${escapeHtml(m.sourceName || m.apiSourceId)}</span>`).join('')}
                  </div>
                </div>
              `;
            }).join('') : '<div class="muted" style="text-align:center;padding:12px;font-size:12px">هیچ دارایی‌ای با این فیلتر یافت نشد.</div>'}
          </div>
          ${total > (q.limit || 30) ? `
            <div style="display:flex;justify-content:space-between;align-items:center;margin-top:8px;font-size:11.5px;color:var(--muted)">
              <span>نمایش ${fmt.format((q.offset || 0) + 1)} تا ${fmt.format(Math.min(total, (q.offset || 0) + rows.length))} از ${fmt.format(total)} دارایی</span>
              <div style="display:flex;gap:6px;align-items:center">
                <button class="btn btn-soft" data-cat-prev="${escapeHtml(c.id)}" ${pageNum <= 1 ? 'disabled' : ''} type="button" style="height:30px;padding:0 10px;font-size:11px;border-radius:8px">قبلی</button>
                <span>صفحه ${fmt.format(pageNum)} از ${fmt.format(pageCount)}</span>
                <button class="btn btn-soft" data-cat-next="${escapeHtml(c.id)}" ${pageNum >= pageCount ? 'disabled' : ''} type="button" style="height:30px;padding:0 10px;font-size:11px;border-radius:8px">بعدی</button>
              </div>
            </div>
          ` : ''}
        `;
      };

      const renderView = () => {
        const sm = catState.summary || { sources: {}, assets: {}, sourceHistoryRows: 0, syncStatus: {} };
        const imp = catState.importStatus || {};
        const job = imp.activeJob || null;
        const pc = imp.progressCounts || { done: 0, failed: 0, total: 0 };
        const pct = pc.total > 0 ? Math.min(100, Math.round(((pc.done || 0) / pc.total) * 100)) : 0;
        const tablooSync = sm.syncStatus?.tabloo_latest || {};
        const feeds = catState.sources;

        container.innerHTML = `
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;gap:10px;flex-wrap:wrap">
            <div>
              <h4 style="margin:0 0 4px;font-size:15px;font-weight:900;color:var(--ink)">مدیریت منابع قیمت و APIها</h4>
              <p class="muted" style="margin:0;font-size:11.5px">مدیریت مرکزی تمام منابع، اولویت‌بندی، کاتالوگ ۷ دسته دارایی، همگام‌سازی ۳۰ دقیقه‌ای Tabloo و ایمپورت قابل ادامه تاریخچه</p>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button class="btn btn-lime" id="adminAddFeedBtn" type="button" style="height:38px;border-radius:11px;font-size:12px;font-weight:800">افزودن API جدید</button>
              <button class="btn btn-soft" id="adminRefreshFeedsList" type="button" style="height:38px;border-radius:11px;font-size:12px">بازخوانی</button>
            </div>
          </div>

          <div class="admin-metrics-grid" style="margin-top:8px">
            <div class="admin-metric-card"><small>منابع API ثبت‌شده</small><b>${fmt.format(sm.sources?.total || 0)}</b><span class="sub">${fmt.format(sm.sources?.active || 0)} فعال · ${fmt.format(sm.sources?.unsupported || 0)} بدون پشتیبانی</span></div>
            <div class="admin-metric-card"><small>کل دارایی‌های کاتالوگ</small><b>${fmt.format(sm.assets?.total || 0)}</b><span class="sub">${fmt.format(sm.assets?.needsReview || 0)} نیازمند بازبینی</span></div>
            <div class="admin-metric-card"><small>وضعیت قیمت‌گذاری</small><b>${fmt.format(sm.assets?.priced || 0)}</b><span class="sub">${fmt.format(sm.assets?.noPrice || 0)} بدون قیمت</span></div>
            <div class="admin-metric-card"><small>تاریخچه واقعی ذخیره‌شده</small><b>${fmt.format(sm.sourceHistoryRows || 0)}</b><span class="sub">${fmt.format(sm.assets?.withHistory || 0)} دارایی با تاریخچه</span></div>
          </div>

          <div class="cat-section-card">
            <div class="cat-section-head">
              <div>
                <h4>همگام‌سازی و ایمپورت تاریخچه Tabloo (غیرازمزارز)</h4>
                <p class="muted" style="margin:0;font-size:11px">زمان‌بندی زنده: هر ۳۰ دقیقه · آخرین همگام‌سازی: ${escapeHtml(formatShortTs(tablooSync.lastSuccessAt))} · وضعیت: ${escapeHtml(tablooSync.lastStatus || 'idle')}${tablooSync.lastVersion ? ` · نسخه: <span dir="ltr" style="display:inline-block;unicode-bidi:isolate">${escapeHtml(tablooSync.lastVersion.slice(0, 16))}</span>` : ''}</p>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap">
                <button class="btn btn-soft" id="btnSyncTabloo" type="button" style="height:34px;padding:0 11px;font-size:11.5px;border-radius:9px">همگام‌سازی کاتالوگ و قیمت</button>
                <button class="btn btn-lime" id="btnStartTablooImport" type="button" style="height:34px;padding:0 11px;font-size:11.5px;font-weight:800;border-radius:9px">${job && job.status === 'paused' ? 'ادامه ایمپورت تاریخچه' : 'شروع / ادامه ایمپورت'}</button>
                <button class="btn btn-soft" id="btnPauseTablooImport" type="button" style="height:34px;padding:0 11px;font-size:11.5px;border-radius:9px">توقف</button>
                <button class="btn btn-soft" id="btnRetryTablooImport" type="button" style="height:34px;padding:0 11px;font-size:11.5px;border-radius:9px">تلاش مجدد خطاها</button>
              </div>
            </div>
            <div class="cat-progress-bar"><span style="width:${pct}%"></span></div>
            <div style="display:flex;gap:12px;flex-wrap:wrap;font-size:11px;color:var(--muted)">
              <span>وضعیت کار: <strong style="color:var(--ink)">${escapeHtml(job?.status || 'آماده')}</strong></span>
              <span>نمادها: <strong style="color:var(--ink)">${fmt.format(pc.done || 0)} / ${fmt.format(pc.total || 0)}</strong> (${fmt.format(pct)}%)</span>
              <span>دانلودشده: <strong style="color:var(--ink)">${fmt.format(job?.downloaded_rows ?? job?.rows_downloaded ?? 0)}</strong></span>
              <span>ذخیره‌شده: <strong style="color:var(--green)">${fmt.format(job?.saved_rows ?? job?.rows_saved ?? 0)}</strong></span>
              <span>تکراری ردشده: <strong style="color:var(--ink)">${fmt.format(job?.duplicate_rows ?? job?.rows_duplicates ?? 0)}</strong></span>
              <span>خطادار: <strong style="color:${(pc.failed || 0) > 0 ? 'var(--red)' : 'var(--ink)'}">${fmt.format(pc.failed || 0)}</strong></span>
              <span>سقف نوشتن روزانه D1: <strong style="color:var(--ink)">${fmt.format(job?.daily_write_budget || imp.defaultDailyWriteBudget || 25000)}</strong></span>
            </div>
            ${tablooSync.lastError ? `<div style="margin-top:6px;font-size:11px;color:var(--red)">آخرین خطای همگام‌سازی: ${escapeHtml(tablooSync.lastError)}</div>` : ''}
          </div>

          <div class="section-head" style="margin:14px 0 8px">
            <div>
              <h3 style="font-size:14px;font-weight:900;color:var(--ink)">فهرست مرکزی منابع API (${fmt.format(feeds.length)} منبع)</h3>
              <p style="font-size:11px;color:var(--muted)">ترتیب اولویت از بالا به پایین است. در صورت حذف یک منبع، دارایی‌ها و تاریخچه آنها حفظ می‌شود. رمزارزها و تتر (Wallex REST) مستقل باقی می‌مانند.</p>
            </div>
          </div>

          <div class="admin-table-wrap desktop-only-table">
            <table class="admin-table">
              <thead>
                <tr>
                  <th style="width:65px;text-align:center">اولویت</th>
                  <th>نام منبع / شناسه داخلی</th>
                  <th>نوع / آداپتور</th>
                  <th style="text-align:center">دارایی‌ها</th>
                  <th>آخرین درخواست / پینگ</th>
                  <th>آخرین موفقیت</th>
                  <th style="text-align:center">وضعیت</th>
                  <th style="text-align:center">عملیات</th>
                </tr>
              </thead>
              <tbody>
                ${feeds.map((f, idx) => {
                  const unsupported = !f.isSupported || f.id === 'f_nobitex_ws' || f.sourceType === 'websocket';
                  const isActive = !unsupported && Boolean(f.isActive);
                  const errText = f.lastError ? `<small style="display:block;color:var(--red);font-size:10px;max-width:200px;overflow:hidden;text-overflow:ellipsis">${escapeHtml(f.lastError)}</small>` : '';
                  return `
                  <tr style="${isActive ? '' : 'opacity:0.65;background:var(--bg)'}">
                    <td style="text-align:center">
                      <div style="display:flex;align-items:center;justify-content:center;gap:3px">
                        <span style="font-weight:900;font-size:12.5px;width:18px">${f.priority}</span>
                        <div style="display:flex;flex-direction:column;gap:2px">
                          <button class="priority-btn" data-src-up="${escapeHtml(f.id)}" ${idx === 0 ? 'disabled' : ''} title="افزایش اولویت"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="18 15 12 9 6 15"/></svg></button>
                          <button class="priority-btn" data-src-down="${escapeHtml(f.id)}" ${idx === feeds.length - 1 ? 'disabled' : ''} title="کاهش اولویت"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"/></svg></button>
                        </div>
                      </div>
                    </td>
                    <td>
                      <strong style="font-size:12.5px">${escapeHtml(f.name)}</strong>
                      <div style="font-size:10.5px;color:var(--muted);direction:ltr;text-align:right">${escapeHtml(f.id)}</div>
                      ${unsupported ? `<small style="display:block;font-size:10px;color:var(--muted)">بدون پشتیبانی WebSocket</small>` : ''}
                      ${f.authType && f.authType !== 'none' ? `<small style="display:block;font-size:10px;color:${f.authConfigured ? 'var(--green)' : '#d97706'}">${escapeHtml(AUTH_LABELS[f.authType] || f.authType)}: ${f.authConfigured ? 'تنظیم‌شده' : 'Secret تنظیم‌نشده'}</small>` : ''}
                    </td>
                    <td>
                      <span class="role-badge ${f.sourceType === 'crypto' ? 'user' : 'admin'}">${escapeHtml(SOURCE_TYPE_LABELS[f.sourceType] || f.sourceType)}</span>
                      <div style="font-size:10px;color:var(--muted);direction:ltr;text-align:right;margin-top:2px">${escapeHtml(f.adapterKey || '')}</div>
                    </td>
                    <td style="text-align:center;font-weight:800">${fmt.format(f.connectedAssets || 0)}</td>
                    <td data-ping-cell="${escapeHtml(f.id)}">
                      <span style="direction:ltr;font-weight:800">${unsupported ? '—' : formatFeedPing(f)}</span>
                      ${f.lastHttpStatus ? `<small style="display:block;font-size:10px;color:var(--muted)">HTTP ${f.lastHttpStatus}</small>` : ''}
                      ${errText}
                    </td>
                    <td style="font-size:11px;color:var(--muted)">${escapeHtml(formatShortTs(f.lastSuccessAt))}</td>
                    <td style="text-align:center">
                      <button class="switch ${isActive ? 'on' : ''}" data-src-toggle="${escapeHtml(f.id)}" data-feed-toggle="${escapeHtml(f.id)}" type="button" ${unsupported ? 'disabled style="opacity:0.45;cursor:not-allowed"' : ''}></button>
                    </td>
                    <td style="text-align:center">
                      <div style="display:flex;align-items:center;justify-content:center;gap:4px">
                        <button class="btn btn-soft" data-src-edit="${escapeHtml(f.id)}" type="button" style="height:28px;padding:0 8px;font-size:10.5px;border-radius:8px">ویرایش</button>
                        <button class="btn btn-soft" data-src-test="${escapeHtml(f.id)}" data-feed-test="${escapeHtml(f.id)}" type="button" ${unsupported ? 'disabled style="height:28px;padding:0 8px;font-size:10.5px;border-radius:8px;opacity:0.5"' : 'style="height:28px;padding:0 8px;font-size:10.5px;border-radius:8px"'}>تست</button>
                        <button class="btn btn-danger" data-src-delete="${escapeHtml(f.id)}" type="button" ${f.id === 'f_wallex' ? 'disabled style="height:28px;padding:0 8px;font-size:10.5px;border-radius:8px;opacity:0.45"' : 'style="height:28px;padding:0 8px;font-size:10.5px;border-radius:8px"'}>حذف</button>
                      </div>
                    </td>
                  </tr>
                `;
                }).join('')}
              </tbody>
            </table>
          </div>

          <div class="admin-mobile-cards mobile-only-cards">
            ${feeds.map((f, idx) => {
              const unsupported = !f.isSupported || f.id === 'f_nobitex_ws' || f.sourceType === 'websocket';
              const isActive = !unsupported && Boolean(f.isActive);
              return `
              <div class="admin-card-item" style="${isActive ? '' : 'opacity:0.68;background:var(--bg)'}">
                <div class="admin-card-item-header">
                  <div style="display:flex;align-items:center;gap:8px;flex:1;min-width:0">
                    <div class="admin-feed-priority-box">
                      <span class="admin-feed-prio-num">${f.priority}</span>
                      <div class="admin-feed-prio-arrows">
                        <button class="priority-btn" data-src-up="${escapeHtml(f.id)}" ${idx === 0 ? 'disabled' : ''}><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="18 15 12 9 6 15"/></svg></button>
                        <button class="priority-btn" data-src-down="${escapeHtml(f.id)}" ${idx === feeds.length - 1 ? 'disabled' : ''}><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"/></svg></button>
                      </div>
                    </div>
                    <div style="min-width:0;flex:1">
                      <strong style="font-size:13px;color:var(--ink);display:block">${escapeHtml(f.name)}</strong>
                      <div style="font-size:10.5px;color:var(--muted);direction:ltr;text-align:right">${escapeHtml(f.id)} · ${escapeHtml(f.adapterKey || '')}</div>
                      <div style="font-size:10.5px;color:var(--muted);margin-top:2px">دارایی‌ها: ${fmt.format(f.connectedAssets || 0)} · آخرین موفقیت: ${escapeHtml(formatShortTs(f.lastSuccessAt))}</div>
                    </div>
                  </div>
                  <button class="switch ${isActive ? 'on' : ''}" data-src-toggle="${escapeHtml(f.id)}" type="button" ${unsupported ? 'disabled style="opacity:0.45"' : ''}></button>
                </div>
                <div class="admin-card-item-footer">
                  <span data-ping-cell="${escapeHtml(f.id)}" style="direction:ltr;font-size:11.5px;font-weight:800">${unsupported ? 'WS غیرفعال' : formatFeedPing(f)}</span>
                  <div style="display:flex;gap:5px">
                    <button class="btn btn-soft" data-src-edit="${escapeHtml(f.id)}" type="button" style="height:30px;padding:0 10px;font-size:11px;border-radius:8px">ویرایش</button>
                    <button class="btn btn-soft" data-src-test="${escapeHtml(f.id)}" type="button" ${unsupported ? 'disabled style="height:30px;padding:0 10px;font-size:11px;border-radius:8px;opacity:0.5"' : 'style="height:30px;padding:0 10px;font-size:11px;border-radius:8px"'}>تست</button>
                    <button class="btn btn-danger" data-src-delete="${escapeHtml(f.id)}" type="button" ${f.id === 'f_wallex' ? 'disabled style="height:30px;padding:0 10px;font-size:11px;border-radius:8px;opacity:0.45"' : 'style="height:30px;padding:0 10px;font-size:11px;border-radius:8px"'}>حذف</button>
                  </div>
                </div>
              </div>
              `;
            }).join('')}
          </div>

          <div class="section-head" style="margin:20px 0 8px">
            <div>
              <h3 style="font-size:14px;font-weight:900;color:var(--ink)">دسته‌بندی‌های اصلی مالِت (۷ دسته)</h3>
              <p style="font-size:11px;color:var(--muted)">برای مدیریت دارایی‌ها، تغییر دسته‌بندی و اتصال منابع اصلی و جایگزین هر دسته را باز کنید.</p>
            </div>
          </div>

          <div>
            ${catState.categories.map(c => {
              const isOpen = catState.expandedCat === c.id;
              const st = c.counts || {};
              return `
                <div class="cat-accordion" data-cat-acc="${escapeHtml(c.id)}">
                  <button class="cat-accordion-toggle" type="button" data-cat-toggle="${escapeHtml(c.id)}">
                    <span class="cat-accordion-title">
                      <span>${isOpen ? '▾' : '◂'}</span>
                      <span>${escapeHtml(c.nameFa)}</span>
                      <span class="role-badge user" style="direction:ltr">${escapeHtml(c.id)}</span>
                    </span>
                    <span class="cat-accordion-stats">
                      ${c.id === 'crypto' ? '<span class="cat-stat-chip ok">موتور مستقل رمزارز</span>' : `
                        <span class="cat-stat-chip">${fmt.format(st.total || 0)} دارایی</span>
                        <span class="cat-stat-chip ok">${fmt.format(st.priced || 0)} دارای قیمت</span>
                        <span class="cat-stat-chip">${fmt.format(st.noPrice || 0)} بدون قیمت</span>
                        <span class="cat-stat-chip">${fmt.format(st.withHistory || 0)} با تاریخچه</span>
                        ${(st.needsReview || 0) > 0 ? `<span class="cat-stat-chip warn">${fmt.format(st.needsReview)} بازبینی</span>` : ''}
                      `}
                    </span>
                  </button>
                  ${isOpen ? `<div class="cat-accordion-body">${renderCategoryBodyHtml(c)}</div>` : ''}
                </div>
              `;
            }).join('')}
          </div>
        `;

        // رویدادهای منابع API
        $('#adminAddFeedBtn')?.addEventListener('click', () => openSourceModal(null));
        $('#adminRefreshFeedsList')?.addEventListener('click', async () => {
          await loadAllCatalogState();
          if (catState.expandedCat) await loadCategoryAssets(catState.expandedCat);
          renderView();
          toast('اطلاعات منابع و کاتالوگ بازخوانی شد');
        });

        container.querySelectorAll('[data-src-up]').forEach(b => {
          b.onclick = async () => {
            try {
              const res = await api(`/api/admin/sources/${encodeURIComponent(b.dataset.srcUp)}/move-up`, { method: 'POST' });
              if (Array.isArray(res?.sources)) catState.sources = res.sources;
              renderView();
              toast('اولویت منبع افزایش یافت');
            } catch (err) { toast('خطا: ' + err.message); }
          };
        });
        container.querySelectorAll('[data-src-down]').forEach(b => {
          b.onclick = async () => {
            try {
              const res = await api(`/api/admin/sources/${encodeURIComponent(b.dataset.srcDown)}/move-down`, { method: 'POST' });
              if (Array.isArray(res?.sources)) catState.sources = res.sources;
              renderView();
              toast('اولویت منبع کاهش یافت');
            } catch (err) { toast('خطا: ' + err.message); }
          };
        });
        container.querySelectorAll('[data-src-toggle]').forEach(b => {
          b.onclick = async () => {
            if (b.disabled) return;
            try {
              await api(`/api/admin/sources/${encodeURIComponent(b.dataset.srcToggle)}/toggle`, { method: 'POST' });
              await loadAllCatalogState();
              renderView();
              toast('وضعیت منبع API تغییر کرد');
            } catch (err) { toast('خطا: ' + err.message); }
          };
        });
        container.querySelectorAll('[data-src-edit]').forEach(b => {
          b.onclick = () => {
            const src = catState.sources.find(x => x.id === b.dataset.srcEdit);
            if (src) openSourceModal(src);
          };
        });
        container.querySelectorAll('[data-src-test]').forEach(b => {
          b.onclick = async () => {
            if (b.disabled) return;
            const id = b.dataset.srcTest;
            container.querySelectorAll(`[data-ping-cell="${CSS.escape(id)}"]`).forEach(c => { c.textContent = 'در حال تست…'; });
            try {
              const res = await api(`/api/admin/sources/${encodeURIComponent(id)}/test`, { method: 'POST' });
              if (Array.isArray(res?.sources)) catState.sources = res.sources;
              renderView();
              toast(res.ok ? `اتصال برقرار شد (${res.httpStatus || 200}${res.pingMs ? ` · ${res.pingMs}ms` : ''})` : (res.error || `خطا در اتصال (${res.httpStatus || 0})`));
            } catch (err) {
              toast('خطا در تست اتصال: ' + err.message);
            }
          };
        });
        container.querySelectorAll('[data-src-delete]').forEach(b => {
          b.onclick = () => {
            const id = b.dataset.srcDelete;
            askConfirm('این منبع API حذف شود؟ دارایی‌ها و تاریخچه قیمت آن‌ها کاملاً حفظ می‌شوند.', async () => {
              try {
                await api(`/api/admin/sources/${encodeURIComponent(id)}`, { method: 'DELETE' });
                await loadAllCatalogState();
                if (catState.expandedCat) await loadCategoryAssets(catState.expandedCat);
                renderView();
                toast('منبع حذف شد و دارایی‌ها/تاریخچه حفظ شدند');
              } catch (err) { toast('خطا: ' + err.message); }
            });
          };
        });

        // رویدادهای همگام‌سازی و ایمپورت Tabloo
        $('#btnSyncTabloo')?.addEventListener('click', async (ev) => {
          const btn = ev.currentTarget;
          btn.disabled = true;
          btn.textContent = 'در حال همگام‌سازی…';
          try {
            const res = await api('/api/admin/catalog/sync-tabloo', { method: 'POST', body: JSON.stringify({ force: true, includeHistoryIndex: true }) });
            await loadAllCatalogState();
            if (catState.expandedCat) await loadCategoryAssets(catState.expandedCat);
            renderView();
            toast(res.ok ? `همگام‌سازی انجام شد (${fmt.format(res.totalNonCryptoAssets || 0)} نماد غیرازمزارز)` : ('خطا: ' + (res.error || 'ناموفق')));
          } catch (err) {
            btn.disabled = false;
            btn.textContent = 'همگام‌سازی کاتالوگ و قیمت';
            toast('خطا در همگام‌سازی Tabloo: ' + err.message);
          }
        });
        $('#btnStartTablooImport')?.addEventListener('click', async (ev) => {
          const btn = ev.currentTarget;
          btn.disabled = true;
          btn.textContent = 'در حال ایمپورت دسته…';
          try {
            const res = await api('/api/admin/imports/tabloo/start', { method: 'POST', body: JSON.stringify({ maxSymbols: 5, batchSize: 200 }) });
            await loadAllCatalogState();
            if (catState.expandedCat) await loadCategoryAssets(catState.expandedCat);
            renderView();
            const sr = res?.stepResult || {};
            toast(`دسته ایمپورت اجرا شد: ${fmt.format(sr.saved || 0)} ردیف جدید · ${fmt.format(sr.duplicates || 0)} تکراری`);
          } catch (err) {
            btn.disabled = false;
            toast('خطا در ایمپورت: ' + err.message);
          }
        });
        $('#btnPauseTablooImport')?.addEventListener('click', async () => {
          try {
            await api('/api/admin/imports/tabloo/pause', { method: 'POST' });
            await loadAllCatalogState();
            renderView();
            toast('فرآیند ایمپورت متوقف شد');
          } catch (err) { toast('خطا: ' + err.message); }
        });
        $('#btnRetryTablooImport')?.addEventListener('click', async () => {
          try {
            const res = await api('/api/admin/imports/tabloo/retry', { method: 'POST', body: JSON.stringify({ maxSymbols: 10 }) });
            await loadAllCatalogState();
            renderView();
            toast(`تلاش مجدد انجام شد: ${fmt.format(res?.stepResult?.saved || 0)} ردیف جدید`);
          } catch (err) { toast('خطا: ' + err.message); }
        });

        // رویدادهای آکاردئون ۷ دسته‌بندی
        container.querySelectorAll('[data-cat-toggle]').forEach(b => {
          b.onclick = async () => {
            const cid = b.dataset.catToggle;
            if (catState.expandedCat === cid) {
              catState.expandedCat = null;
              renderView();
              return;
            }
            catState.expandedCat = cid;
            renderView();
            if (cid !== 'crypto' && !catState.catAssetsCache[cid]) {
              await loadCategoryAssets(cid);
              renderView();
            }
          };
        });
        container.querySelectorAll('[data-cat-apply]').forEach(b => {
          b.onclick = async () => {
            const cid = b.dataset.catApply;
            const search = container.querySelector(`[data-cat-search="${CSS.escape(cid)}"]`)?.value || '';
            const status = container.querySelector(`[data-cat-status="${CSS.escape(cid)}"]`)?.value || 'all';
            catState.catQuery[cid] = { search, status, offset: 0, limit: 30 };
            await loadCategoryAssets(cid);
            renderView();
          };
        });
        container.querySelectorAll('[data-cat-prev]').forEach(b => {
          b.onclick = async () => {
            const cid = b.dataset.catPrev;
            const q = catState.catQuery[cid] || { search: '', status: 'all', offset: 0, limit: 30 };
            q.offset = Math.max(0, (q.offset || 0) - (q.limit || 30));
            catState.catQuery[cid] = q;
            await loadCategoryAssets(cid);
            renderView();
          };
        });
        container.querySelectorAll('[data-cat-next]').forEach(b => {
          b.onclick = async () => {
            const cid = b.dataset.catNext;
            const q = catState.catQuery[cid] || { search: '', status: 'all', offset: 0, limit: 30 };
            q.offset = (q.offset || 0) + (q.limit || 30);
            catState.catQuery[cid] = q;
            await loadCategoryAssets(cid);
            renderView();
          };
        });
        container.querySelectorAll('[data-cat-check]').forEach(ch => {
          ch.onchange = () => {
            const cid = ch.dataset.catCheck;
            const set = catState.selectedByCat[cid] || new Set();
            if (ch.checked) set.add(ch.dataset.assetId);
            else set.delete(ch.dataset.assetId);
            catState.selectedByCat[cid] = set;
            renderView();
          };
        });
        container.querySelectorAll('[data-bulk-apply]').forEach(b => {
          b.onclick = async () => {
            const cid = b.dataset.bulkApply;
            const ids = Array.from(catState.selectedByCat[cid] || []);
            if (!ids.length) { toast('ابتدا حداقل یک دارایی را انتخاب کنید.'); return; }
            const apiSourceId = container.querySelector(`[data-bulk-src="${CSS.escape(cid)}"]`)?.value || '';
            try {
              const res = await api('/api/admin/catalog/bulk-map', { method: 'POST', body: JSON.stringify({ assetIds: ids, apiSourceId, isPrimary: false }) });
              catState.selectedByCat[cid] = new Set();
              await loadAllCatalogState();
              await loadCategoryAssets(cid);
              renderView();
              toast(`اتصال گروهی انجام شد (${fmt.format(res.updated || 0)} مورد)`);
            } catch (err) { toast('خطا: ' + err.message); }
          };
        });
        container.querySelectorAll('[data-asset-edit]').forEach(b => {
          b.onclick = () => {
            const cid = b.dataset.assetCat;
            const a = (catState.catAssetsCache[cid]?.assets || []).find(x => x.id === b.dataset.assetEdit);
            if (a) openAssetEditModal(a, cid);
          };
        });
      };

      await loadAllCatalogState();
      renderView();
    } catch (e) {
      container.innerHTML = `<div class="empty">خطا در بارگذاری مدیریت منابع قیمت: ${escapeHtml(e.message)}</div>`;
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
