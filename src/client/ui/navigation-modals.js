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
  const bgCol = isDark ? '#0b0d11' : '#f8fafc';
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

function goto(page){
  $$('.view').forEach(v => {
    const isTarget = v.id === page;
    v.classList.toggle('active', isTarget);
    if (isTarget) {
      v.removeAttribute('hidden');
      v.style.display = 'block';
    } else {
      v.style.display = 'none';
    }
  });
  $$('.bottom-nav button').forEach(b => b.classList.toggle('active', b.dataset.page === page));
  window.scrollTo({top:0, behavior:'smooth'});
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
function openModal(title,html,onClose=null){if(typeof modalCleanup==='function'){try{modalCleanup()}catch{}}modalCleanup=typeof onClose==='function'?onClose:null;activeDetailId=null;$('#modalTitle').textContent=title;$('#modalBody').innerHTML=html;$('#modalBackdrop').classList.add('open');document.body.classList.add('modal-open');document.body.style.overflow='hidden';ensureBackGuard();if(!matchMedia('(pointer:coarse)').matches)setTimeout(()=>($('#assetSearch')||$('#modalBody input, #modalBody select'))?.focus(),60)}function askConfirm(msg,yes){openModal('تأیید',`<p style="margin:0 0 4px">${escapeHtml(msg)}</p><div class="form-actions"><button class="btn btn-danger" type="button" id="cYes">بله، حذف شود</button><button class="btn btn-soft" type="button" id="cNo">انصراف</button></div>`);$('#cNo').onclick=closeModal;$('#cYes').onclick=()=>{closeModal();yes()}}function closeModal(){if(typeof modalCleanup==='function'){try{modalCleanup()}catch{}modalCleanup=null}activeDetailId=null;$('#modalBackdrop').classList.remove('open');document.body.classList.remove('modal-open');document.body.style.overflow=''}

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
  return `<div class="asset-picker"><input id="assetSearch" class="asset-picker-search" type="search" placeholder="جست‌وجوی ارز، طلا یا رمزارز…" autocomplete="off" aria-label="جست‌وجوی دارایی"><div class="asset-picker-list" id="assetPickerList" role="radiogroup" aria-label="انتخاب دارایی">${initial.map(a=>renderAssetPickerRow(a,selected)).join('')}</div><input id="${escapeHtml(hid)}" type="hidden" value="${escapeHtml(selected)}"></div>`;
}
function wireAssetPicker(){
  const search=$('#assetSearch'),list=$('#assetPickerList');
  if(!search||!list)return;
  const sorted=sortAssetsStandard(assets);
  const searchEntries=sorted.map(a=>({a,s:pickerSearchKey(a)}));
  const getHiddenVal=()=>list.closest('.asset-picker')?.querySelector('input[type=hidden]')?.value||'';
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
  list.addEventListener('scroll',()=>{
    if(cursor<filtered.length&&list.scrollTop+list.clientHeight>=list.scrollHeight-180)appendBatch();
  },{passive:true});
  search.addEventListener('input',()=>{
    const q=normFa(search.value.trim());
    const words=q.split(/\s+/).filter(Boolean);
    filtered=words.length?searchEntries.filter(e=>words.every(w=>e.s.includes(w))).map(e=>e.a):sorted;
    renderedIds=new Set();
    cursor=0;
    list.innerHTML='';
    list.scrollTop=0;
    if(!filtered.length){
      list.innerHTML='<div class="muted" style="font-size:11.5px;padding:12px;text-align:center">موردی یافت نشد</div>';
      return;
    }
    appendBatch();
  });
}
function buyForm(edit=null,presetId=null){
  const h=edit?state.holdings.find(x=>x.id===edit):null;
  const a=h?asset(h.assetId):null;
  let cur='IRT';
  const usdRate=()=>asset('usd').price>0?asset('usd').price:0;
  const initialIso = h?.date || new Date().toISOString().slice(0, 10);
  const [initJy, initJm, initJd] = parseIsoToJalali(initialIso);
  const defaultAssetId = presetId || "gold18";
  const initialAsset = a || asset(defaultAssetId);
  let initialPriceVal = '';
  if (h) {
    initialPriceVal = groupedValue(String(h.buyPrice));
  } else if (initialAsset) {
    const tm = quoteToman(initialAsset);
    if (tm > 0) {
      initialPriceVal = groupedValue(String(Math.round(tm)));
    }
  }
  const headerAssetHtml=h?`
    <div class="edit-asset-badge" style="display:flex;align-items:center;gap:8px;padding:7px 11px;border:1px solid var(--line);border-radius:12px;background:var(--bg);margin-bottom:6px">
      ${assetIcon(a,{loading:'eager'})}
      <div style="flex:1;min-width:0;text-align:right;${a.cat==='crypto'?'direction:ltr':'direction:rtl'}">
        <strong style="font-size:13px;display:block;text-align:right;${a.cat==='crypto'?'direction:ltr;font-weight:900':'direction:rtl'}">${escapeHtml(assetTitles(a).title)}</strong>
        <span class="muted" style="font-size:10px;text-align:right;display:block;${a.cat==='crypto'?'direction:ltr':'direction:rtl'}">${escapeHtml(assetTitles(a).sub)}</span>
      </div>
    </div>
    <input id="buyAsset" type="hidden" value="${h.assetId}">
  `:`
    <div class="field full">
      <label>انتخاب دارایی</label>
      ${assetPicker(defaultAssetId)}
    </div>
  `;
  openModal(h?'ویرایش معامله':'ثبت معامله',`
    <div id="buyForm">
      <div class="form-grid">
        ${headerAssetHtml}
        <input id="tradeSide" type="hidden" value="${h?.side||'buy'}">
        <input id="wallet" type="hidden" value="${escapeHtml(h?.wallet||'اصلی')}">
        <input id="toWallet" type="hidden" value="${escapeHtml(h?.toWallet||'')}">
        <div class="field">
          <div class="field-label-row">
            <label for="buyQty">مقدار</label>
          </div>
          <input id="buyQty" class="form-input" inputmode="decimal" placeholder="مثلاً ۰٫۵" value="${h?.qty??''}" required>
          <div class="field-helper-row"><span class="field-helper-text"></span></div>
        </div>
        <div class="field">
          <div class="field-label-row">
            <label for="buyPrice">قیمت هر واحد</label>
            <button type="button" class="link-btn" id="priceNow">قیمت الان</button>
          </div>
          <div class="input-with-button">
            <input id="buyPrice" class="form-input" inputmode="decimal" placeholder="قیمت هر واحد" value="${initialPriceVal}" ${h?'data-touched="1"':''} required>
            <button type="button" class="inner-cur-btn" id="curToggleBtn">تومان</button>
          </div>
          <div class="field-helper-row"><span id="priceHint" class="field-helper-text"></span></div>
        </div>
        <div class="field">
          <div class="field-label-row">
            <label for="buyFee">کارمزد (تومان)</label>
          </div>
          <input id="buyFee" class="form-input" inputmode="decimal" value="${h?.fee??0}" placeholder="۰">
          <div class="field-helper-row"><span class="field-helper-text">اختیاری</span></div>
        </div>
        <div class="field">
          <div class="field-label-row">
            <label>تاریخ معامله (شمسی)</label>
          </div>
          <div class="shamsi-date-wrap">
            <select id="shamsiDay" class="form-select date-select-day">
              ${Array.from({length: 31}, (_, i) => i + 1).map(d => `<option value="${d}" ${d === initJd ? 'selected' : ''}>${d}</option>`).join('')}
            </select>
            <select id="shamsiMonth" class="form-select date-select-month">
              ${JALALI_MONTHS.map((m, i) => `<option value="${i + 1}" ${i + 1 === initJm ? 'selected' : ''}>${m}</option>`).join('')}
            </select>
            <select id="shamsiYear" class="form-select date-select-year">
              ${[1405, 1404, 1403, 1402, 1401, 1400, 1399, 1398, 1397, 1396, 1395, 1394, 1393].map(y => `<option value="${y}" ${y === initJy ? 'selected' : ''}>${y}</option>`).join('')}
            </select>
          </div>
          <input id="buyDate" type="hidden" value="${initialIso}">
          <div class="field-helper-row"><span id="buyDateBadge" class="field-helper-text">${initJd} ${JALALI_MONTHS[initJm - 1]} ${initJy}</span></div>
        </div>
      </div>
      <div class="form-actions" style="margin-top:12px">
        <button class="btn btn-dark" type="button" id="buySubmit">${h?'ذخیره تغییرات':'ثبت معامله'}</button>
        <button class="btn btn-soft" type="button" id="cancelBuy">انصراف</button>
        ${h ? `<button class="btn btn-danger" type="button" id="deleteHoldingInModal" style="margin-right:auto">حذف</button>` : ''}
      </div>
    </div>
  `);
  if(!h) {
    wireAssetPicker();
    const pickerList = $('#assetPickerList');
    if (pickerList) {
      pickerList.addEventListener('click', e => {
        const opt = e.target.closest('[data-pick-asset]');
        if (!opt) return;
        const newAsset = asset(opt.dataset.pickAsset);
        if (newAsset) {
          const tm = quoteToman(newAsset);
          const rate = usdRate();
          const val = cur === 'USD' ? (newAsset.currency === 'USDT' ? newAsset.price : (rate && tm ? tm / rate : 0)) : tm;
          if (val > 0) {
            const pInput = $('#buyPrice');
            if (pInput) {
              pInput.value = groupedValue(String(cur === 'USD' && val < 1000 ? +val.toPrecision(6) : Math.round(val)));
              delete pInput.dataset.touched;
              setHint();
            }
          }
        }
      });
    }
  }
  wireGroupedInputs($('#buyForm'));
  const updateShamsi = () => {
    const jy = Number($('#shamsiYear')?.value || 1403);
    const jm = Number($('#shamsiMonth')?.value || 1);
    let jd = Number($('#shamsiDay')?.value || 1);
    const maxDays = jm <= 6 ? 31 : (jm <= 11 ? 30 : ((([1, 5, 9, 13, 17, 22, 26, 30].includes(jy % 33)) ? 30 : 29)));
    const daySelect = $('#shamsiDay');
    if (daySelect && daySelect.options.length !== maxDays) {
      const curVal = Math.min(jd, maxDays);
      daySelect.innerHTML = Array.from({length: maxDays}, (_, i) => i + 1).map(d => `<option value="${d}" ${d === curVal ? 'selected' : ''}>${d}</option>`).join('');
      jd = curVal;
    }
    const iso = jalaliToIso(jy, jm, jd);
    const dateInput = $('#buyDate');
    if (dateInput) dateInput.value = iso;
    const badge = $('#buyDateBadge');
    if (badge) badge.textContent = `${jd} ${JALALI_MONTHS[jm - 1]} ${jy}`;
  };
  $('#shamsiDay')?.addEventListener('change', updateShamsi);
  $('#shamsiMonth')?.addEventListener('change', updateShamsi);
  $('#shamsiYear')?.addEventListener('change', updateShamsi);
  if ($('#deleteHoldingInModal')) {
    $('#deleteHoldingInModal').onclick = () => {
      askConfirm('این معامله به طور کامل حذف شود؟', () => {
        const next = state.holdings.filter(x => x.id !== h.id);
        try { ledger(next); } catch (e) { toast(e.message); return; }
        state.holdings = next;
        persist();
        renderAll();
        closeModal();
        toast('معامله حذف شد');
      });
    };
  }
  const setHint=()=>{
    const v=parseValue($('#buyPrice').value);
    $('#priceHint').innerHTML=cur==='USD'&&v>0&&usdRate()?'معادل '+money(v*usdRate()):'';
  };
  setHint();
  $('#buyPrice').addEventListener('input',e=>{e.target.dataset.touched='1';setHint();});
  $('#curToggleBtn').onclick=()=>{
    const prev=cur;
    cur=prev==='IRT'?'USD':'IRT';
    $('#curToggleBtn').textContent=cur==='IRT'?'تومان':'دلار';
    const v=parseValue($('#buyPrice').value),rate=usdRate();
    if(v>0&&rate){
      $('#buyPrice').value=groupedValue(String(cur==='USD'?+(v/rate).toPrecision(6):Math.round(v*rate)));
    }
    setHint();
  };
  const nowIn=()=>{
    const currentAsset=asset($('#buyAsset').value),tm=quoteToman(currentAsset);
    return cur==='USD'?(currentAsset.currency==='USDT'?currentAsset.price:(usdRate()&&tm?tm/usdRate():0)):tm;
  };
  $('#priceNow').onclick=()=>{
    const v=nowIn();
    if(!(v>0)){toast('قیمت فعلی در دسترس نیست.');return;}
    $('#buyPrice').value=groupedValue(String(cur==='USD'&&v<1000?+v.toPrecision(6):Math.round(v)));
    $('#buyPrice').dataset.touched='1';
    setHint();
  };
  $('#cancelBuy').onclick=closeModal;
  const doBuy=()=>{
    if(cur==='USD'&&!usdRate()){toast('نرخ دلار در دسترس نیست؛ قیمت را به تومان وارد کن.');return;}
    const qty=parseValue($('#buyQty').value);
    const price=parseValue($('#buyPrice').value)*(cur==='USD'?usdRate():1);
    const fee=parseValue($('#buyFee').value);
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
    try{ledger(next)}catch(e){toast(e.message);return;}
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
  openModal(al?'ویرایش هشدار قیمت':'ساخت هشدار قیمت',`
    <div id="alertForm">
      <div class="form-grid">
        <div class="field full"><label>انتخاب دارایی</label>${assetPicker(sel,'alertAsset')}</div>
        <div class="field">
          <label for="alertDirection">وقتی قیمت…</label>
          <select id="alertDirection">
            <option value="above">بالاتر رفت</option>
            <option value="below" ${al?.direction==='below'?'selected':''}>پایین‌تر آمد</option>
          </select>
        </div>
        <div class="field">
          <label for="alertPrice" id="alertUnit">به قیمت (${quoteUnit({...asset(sel),currency:al?.currency||asset(sel).currency})})</label>
          <input id="alertPrice" inputmode="decimal" placeholder="قیمت هدف" value="${groupedValue(String((al?.price??asset(sel).price??0)*((al?.currency||asset(sel).currency)==='IRT'&&rialOn()?10:1)))}" ${al?'data-touched="1"':''}>
        </div>
      </div>
      <p class="table-note" style="color:var(--muted);font-size:11px;margin:8px 0;line-height:1.6">هشدارهای شما به حساب کاربری متصل بوده و پایش اهداف قیمتی به‌صورت بلادرنگ انجام می‌شود.</p>
      <div class="form-actions">
        <button class="btn btn-dark" type="button" id="alertSubmit">${al?'ذخیره تغییرات':'ذخیره هشدار'}</button>
        <button class="btn btn-soft" type="button" id="cancelAlert">انصراف</button>
        ${al ? `<button class="btn btn-danger" type="button" id="deleteAlertInModal" style="margin-right:auto">حذف</button>` : ''}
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
  $('#assetPickerList [aria-checked=true]')?.scrollIntoView({block:'nearest'});
  $('#cancelAlert').onclick=closeModal;
  const doAlert=()=>{
    const price=parseValue($('#alertPrice').value)/((al&&al.assetId===$('#alertAsset').value?al.currency:asset($('#alertAsset').value).currency)==='IRT'&&rialOn()?10:1);
    if(!(price>0)){toast('قیمت هدف را وارد کن.');$('#alertPrice').focus();return}
    const assetId=$('#alertAsset').value,data={id:al?.id||uid(),assetId,direction:$('#alertDirection').value,price,currency:al&&al.assetId===assetId?al.currency:asset(assetId).currency,triggeredAt:null};
    if(al)state.alerts[editIdx]=data;else state.alerts.push(data);
    if(!state.featured.includes(assetId)&&state.featured.length<24){state.featured.push(assetId);state.featuredCustomized=true;}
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
function detail(id) {
  const a = asset(id);
  const fxUsdt = asset('usdt').price > 0 ? asset('usdt').price : (asset('usd').price > 0 ? asset('usd').price : 0);
  const fxUsd = asset('usd').price > 0 ? asset('usd').price : fxUsdt;
  
  let altLabel = '';
  let altVal = '';
  if (a.currency === 'USDT' || a.cat === 'crypto') {
    if (fxUsdt > 0 && a.price > 0) {
      altLabel = 'قیمت به ' + (rialOn() ? 'ریال' : 'تومان');
      const tomanVal = a.price * fxUsdt * (rialOn() ? 10 : 1);
      altVal = `<span class="p-num">${formatEnPrice(tomanVal)}</span><span class="p-unit">${rialOn() ? 'ریال' : 'تومان'}</span>`;
    }
  } else {
    if (fxUsd > 0 && a.price > 0) {
      altLabel = 'معادل دلاری / قیمت جهانی';
      const usdVal = a.price / fxUsd;
      altVal = `<span class="p-num">${formatEnPrice(usdVal)}</span><span class="p-unit">USD</span>`;
    }
  }

  const t = assetTitles(a);
  const symText = String(a.symbol || a.id || '').toUpperCase();
  const modalTitle = t.isCrypto ? `${t.title} (${t.sub})` : t.title;
  const heroPrimary = t.isCrypto ? symText : t.title;
  const heroSymbolOnly = '';
  const has1H = (a.cat === 'crypto' && a.id !== 'usdt');
  const sparkEntry = (typeof serverSparksMap !== 'undefined' && serverSparksMap && serverSparksMap[id]) ? serverSparksMap[id] : null;
  const defaultRange = (sparkEntry && sparkEntry.r === '1W' && Array.isArray(sparkEntry.p) && sparkEntry.p.length >= 2) ? '1W' : '1D';
  openModal(modalTitle, `
    <div class="detail-hero">
      <div style="display:flex;align-items:center;gap:10px">
        ${assetIcon(a,{loading:'eager'})}
        <div style="text-align:right;${t.isCrypto ? 'direction:ltr' : 'direction:rtl'}">
          <div style="font-size:16px;font-weight:900;text-align:right;${t.isCrypto ? 'direction:ltr' : 'direction:rtl'}">${escapeHtml(heroPrimary)}</div>
          <div class="detail-price">${quote(a)}</div>
          <span id="detailHeaderChange" class="change ${(a.change || 0) >= 0 ? 'up' : 'down'}" style="display:inline-flex;align-items:center;gap:5px">${Number.isFinite(a.change) ? fmtPctSign(a.change) : '—'}</span>
        </div>
      </div>
      <div class="detail-chart" id="detailChart"></div>
      <div class="detail-chart-caption"><span id="detailRangeStart">—</span><span>—</span></div>
      <div class="detail-source-meta" id="detailSourceMeta"></div>
      <div class="table-note" id="detailNote">در حال بارگذاری نمودار…</div>
      <div class="detail-range-tabs" id="detailRanges">
        ${has1H ? `<button data-detail-range="1H">۱ ساعته</button>` : ''}
        <button${defaultRange === '1D' ? ' class="active"' : ''} data-detail-range="1D">۱ روزه</button>
        <button data-detail-range="3D">۳ روزه</button>
        <button${defaultRange === '1W' ? ' class="active"' : ''} data-detail-range="1W">۱ هفته</button>
        <button data-detail-range="1M">۱ ماه</button>
        <button data-detail-range="1Y">۱ سال</button>
        <button data-detail-range="3Y">۳ سال</button>
      </div>
    </div>
    <div class="asset-detail-grid">
      <div class="detail-metric">
        <small>قیمت فعلی</small>
        <b data-detail-live>${quote(a)}</b>
      </div>
      <div class="detail-metric">
        <small>${escapeHtml(altLabel || 'نرخ برابری')}</small>
        <b style="color:var(--primary)">${altVal || '—'}</b>
      </div>
      <div class="detail-metric">
        <small>تغییر ۲۴ ساعته</small>
        <b style="color:${(a.change || 0) >= 0 ? 'var(--green)' : 'var(--red)'};direction:ltr;unicode-bidi:isolate;text-align:right">${Number.isFinite(a.change) ? fmtPctSign(a.change) : '—'}</b>
      </div>
      <div class="detail-metric">
        <small>دسته‌بندی</small>
        <b>${escapeHtml(catName(a.cat))}</b>
      </div>
    </div>
    <div class="page-actions detail-actions" style="margin-top:14px">
      <button class="btn btn-lime" type="button" id="detailBuy" style="flex:1 1 130px"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-1px;margin-left:4px"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>ثبت معامله</button>
      <button class="btn btn-soft" type="button" id="detailAlert" style="flex:1 1 130px"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-1px;margin-left:4px"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>هشدار قیمت</button>
      <button class="btn btn-soft ${state.featured.includes(id) ? 'detail-watch-active' : ''}" type="button" id="detailWatch" aria-pressed="${state.featured.includes(id)}" style="flex:1 1 100%"></button>
    </div>
  `);
  activeDetailId = id;
  updateDetailWatchBtn(id);

  $('#detailBuy').onclick = () => buyForm(null, id);
  $('#detailAlert').onclick = () => alertForm(id);
  $('#detailWatch').onclick = (e) => {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    toggleWatch(id);
  };
  $('#detailRanges').addEventListener('click', e => {
    const b = e.target.closest('[data-detail-range]');
    if (!b) return;
    $$('#detailRanges button').forEach(x => x.classList.toggle('active', x === b));
    loadChart(a, b.dataset.detailRange, false);
  });
  loadChart(a, defaultRange, true);
}
function updateDetailWatchBtn(id){
  const btn = $('#detailWatch');
  if (!btn) return;
  const watched = Array.isArray(state.featured) && state.featured.includes(id);
  btn.classList.toggle('detail-watch-active', watched);
  btn.setAttribute('aria-pressed', String(watched));
  btn.innerHTML = watched
    ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-left:5px"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>حذف از واچ‌لیست`
    : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-left:5px"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>افزودن به واچ‌لیست`;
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
  if(typeof id!=='string'||!/^[a-z0-9]{1,20}$/.test(id))return;
  const MAX=24;
  const cur=Array.isArray(state.featured)?[...new Set(state.featured)]:DEFAULT_FEATURED.slice();
  const exists=cur.includes(id);
  if(exists){
    if(cur.length<=1){toast('حداقل یک ارز باید در واچ‌لیست باقی بماند');return;}
    state.featured=cur.filter(x=>x!==id);
  }else{
    if(cur.length>=MAX){toast('حداکثر ۲۴ ارز در واچ‌لیست قابل انتخاب است');return;}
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
