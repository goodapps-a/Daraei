// @module views/home-converter — Hero font fitting, Jalali calendar utilities, Home view rendering, and interactive currency/asset converter
function fitHero(){$$('.hero-metric b,.hero-value').forEach(b=>{b.style.fontSize='';let fs=parseFloat(getComputedStyle(b).fontSize);while(b.scrollWidth>b.clientWidth+1&&fs>8){fs-=.5;b.style.fontSize=fs+'px'}})}
const JALALI_MONTHS = [
  'فروردین', 'اردیبهشت', 'خرداد', 'تیر', 'مرداد', 'شهریور',
  'مهر', 'آبان', 'آذر', 'دی', 'بهمن', 'اسفند'
];

function gregorianToJalali(gy, gm, gd) {
  const g_d_m = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
  let gy2 = (gm > 2) ? (gy + 1) : gy;
  let days = 355666 + (365 * gy) + Math.floor((gy2 + 3) / 4) - Math.floor((gy2 + 99) / 100) + Math.floor((gy2 + 399) / 400) + gd + g_d_m[gm - 1];
  let jy = -1595 + (33 * Math.floor(days / 12053));
  days %= 12053;
  jy += 4 * Math.floor(days / 1461);
  days %= 1461;
  if (days > 365) {
    jy += Math.floor((days - 1) / 365);
    days = (days - 1) % 365;
  }
  let jm = (days < 186) ? 1 + Math.floor(days / 31) : 7 + Math.floor((days - 186) / 30);
  let jd = 1 + ((days < 186) ? (days % 31) : ((days - 186) % 30));
  return [jy, jm, jd];
}

function jalaliToGregorian(jy, jm, jd) {
  let jy2 = jy + 1595;
  let days = -355668 + (365 * jy2) + Math.floor(jy2 / 33) * 8 + Math.floor(((jy2 % 33) + 3) / 4) + jd + ((jm < 7) ? (jm - 1) * 31 : ((jm - 7) * 30) + 186);
  let gy = 400 * Math.floor(days / 146097);
  days %= 146097;
  if (days > 36524) {
    gy += 100 * Math.floor(--days / 36524);
    days %= 36524;
    if (days >= 365) days++;
  }
  gy += 4 * Math.floor(days / 1461);
  days %= 1461;
  if (days > 365) {
    gy += Math.floor((days - 1) / 365);
    days = (days - 1) % 365;
  }
  let gd = days + 1;
  const sal_a = [0, 31, ((gy % 4 === 0 && gy % 100 !== 0) || (gy % 400 === 0)) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  let gm = 0;
  for (gm = 0; gm < 13 && gd > sal_a[gm]; gm++) gd -= sal_a[gm];
  return [gy, gm, gd];
}

function parseIsoToJalali(isoStr) {
  const now = new Date();
  let gy = now.getFullYear(), gm = now.getMonth() + 1, gd = now.getDate();
  if (isoStr) {
    const parts = String(isoStr).split('-').map(Number);
    if (parts.length === 3 && parts[0] > 1900 && parts[1] >= 1 && parts[1] <= 12 && parts[2] >= 1 && parts[2] <= 31) {
      gy = parts[0]; gm = parts[1]; gd = parts[2];
    }
  }
  return gregorianToJalali(gy, gm, gd);
}

function jalaliToIso(jy, jm, jd) {
  const [gy, gm, gd] = jalaliToGregorian(Number(jy), Number(jm), Number(jd));
  return `${gy}-${String(gm).padStart(2, '0')}-${String(gd).padStart(2, '0')}`;
}

function formatShamsiDate(dateStr) {
  if (!dateStr) return '—';
  try {
    const parts = String(dateStr).split('-');
    if (parts.length === 3) {
      const [jy, jm, jd] = parseIsoToJalali(dateStr);
      return `${jd} ${JALALI_MONTHS[jm - 1]} ${jy}`;
    }
    const d = new Date(dateStr);
    if (!isNaN(d.getTime())) {
      return d.toLocaleDateString('fa-IR', { year: 'numeric', month: 'short', day: 'numeric' });
    }
  } catch {}
  return dateStr;
}

function renderHome(){
  const val = totalValue(), cost = totalCost(), profit = pnl(), missing = hasMissingPrice();
  if ($('#homeValue')) $('#homeValue').innerHTML = missing ? 'ارزش در دسترس نیست' : money(val);
  if ($('#homeReturn')) {
    const rVal = roi();
    $('#homeReturn').textContent = missing ? '—' : fmtPctSignText(rVal);
    $('#homeReturn').style.direction = 'ltr';
    $('#homeReturn').style.unicodeBidi = 'isolate';
    $('#homeReturn').style.background = rVal < 0 ? 'var(--redbg)' : 'var(--greenbg)';
    $('#homeReturn').style.color = rVal < 0 ? 'var(--red)' : 'var(--green)';
  }
  if ($('#homeCost')) $('#homeCost').innerHTML = money(cost);
  if ($('#homePL')) {
    $('#homePL').innerHTML = missing ? 'نامشخص' : money(Math.abs(profit));
    $('#homePL').style.color = profit >= 0 ? 'var(--green)' : 'var(--red)';
  }
  if ($('#assetCount')) $('#assetCount').textContent = fmt.format(assets.length) + ' بازار';
  if ($('#tradeCount')) $('#tradeCount').textContent = fmt.format(state.holdings.length) + ' ثبت';
  if ($('#watchCount')) $('#watchCount').textContent = fmt.format(new Set([...state.featured, ...state.alerts.map(x => x.assetId)]).size) + ' دارایی زیرنظر';
  if ($('#homeChart')) renderSnapshots($('#homeChart'), 'ALL');
  renderFeatured();
  renderMarketMovers();
  renderWatch();
  if ($('#homeAllocation')) renderAllocation($('#homeAllocation'));
  fitHero();
  renderAlertsPreview();
}
let marketLimit = 60, marketKey = '';
let marketSort = 'volume';
let marketViewMode = 'grid'; // 'grid' | 'list'

let convFromId = 'usdt';
let convToId = 'toman';

function convDisplayName(id, aObj = null) {
  if (id === 'toman') return 'تومان';
  if (id === 'rial') return 'ریال';
  const meta = (typeof PORTFOLIO_UNIT_NAMES !== 'undefined' && PORTFOLIO_UNIT_NAMES[id]) || null;
  if (meta?.label) return meta.label;
  const a = aObj || assets.find(x => x.id === id);
  if (a) {
    if (a.cat === 'crypto') {
      const sym = String(a.symbol || a.id || '').toUpperCase().trim();
      if (typeof FA_COIN !== 'undefined' && FA_COIN[sym]) return FA_COIN[sym];
      const full = getCryptoFullName(a);
      const cleaned = cleanDisplayName(sym, full).replace(/\s*\([^)]*\)\s*/g, '').trim();
      if (cleaned) return cleaned;
    }
    const cleanedName = String(a.name || a.symbol || id).replace(/\s*\([^)]*\)\s*/g, '').trim();
    if (cleanedName) return cleanedName;
  }
  return String(id).toUpperCase();
}

function convAssetData(id, iconOpts = {}) {
  const loading = iconOpts && iconOpts.loading === 'eager' ? 'eager' : 'lazy';
  if (id === 'toman') {
    const flagUrl = safeImgUrl(getCountryFlag('toman')) || '/logos/flags/ir.svg';
    return {
      id: 'toman',
      name: 'تومان ایران',
      displayName: 'تومان',
      symbol: 'تومان',
      cat: 'domestic',
      iconHtml: `<span class="asset-icon asset-icon-flag"><img src="${escapeHtml(flagUrl)}" alt="تومان ایران" width="30" height="30" class="country-flag-img" referrerpolicy="no-referrer" loading="${loading}" decoding="async" data-flag="ir" data-fb="تومان"></span>`
    };
  }
  if (id === 'rial') {
    const flagUrl = safeImgUrl(getCountryFlag('rial')) || '/logos/flags/ir.svg';
    return {
      id: 'rial',
      name: 'ریال ایران',
      displayName: 'ریال',
      symbol: 'ریال',
      cat: 'domestic',
      iconHtml: `<span class="asset-icon asset-icon-flag"><img src="${escapeHtml(flagUrl)}" alt="ریال ایران" width="30" height="30" class="country-flag-img" referrerpolicy="no-referrer" loading="${loading}" decoding="async" data-flag="ir" data-fb="ریال"></span>`
    };
  }
  const found = assets.find(x => x.id === id);
  const meta = (typeof PORTFOLIO_UNIT_NAMES !== 'undefined' && PORTFOLIO_UNIT_NAMES[id]) || null;
  const a = found || {
    id,
    name: meta ? (meta.sub || meta.label) : String(id).toUpperCase(),
    symbol: meta ? meta.unit : String(id).toUpperCase(),
    cat: meta ? (meta.cat === 'currency' ? 'currency' : (meta.cat === 'gold' || meta.cat === 'gold_coin') ? 'gold_coin' : 'crypto') : 'crypto',
    icon: meta ? meta.unit : String(id).toUpperCase(),
    color: '#8a8f88'
  };
  return {
    id: a.id,
    name: meta ? (meta.sub || meta.label || a.name) : a.name,
    displayName: convDisplayName(a.id, a),
    symbol: a.symbol,
    cat: a.cat,
    iconHtml: assetIcon(a, { loading })
  };
}

function updateConverterButtonsUI() {
  const fromData = convAssetData(convFromId, { loading: 'eager' });
  const toData = convAssetData(convToId, { loading: 'eager' });

  const fromIcon = $('#convFromIcon');
  const fromSym = $('#convFromSymbol');
  if (fromIcon) fromIcon.innerHTML = fromData.iconHtml;
  if (fromSym) fromSym.textContent = fromData.displayName || fromData.name || fromData.symbol;

  const toIcon = $('#convToIcon');
  const toSym = $('#convToSymbol');
  if (toIcon) toIcon.innerHTML = toData.iconHtml;
  if (toSym) toSym.textContent = toData.displayName || toData.name || toData.symbol;

  calculateConversion();
}

function openConverterAssetModal(side) {
  const currentSelected = side === 'from' ? convFromId : convToId;
  const listItems = [
    { id: 'toman', name: 'تومان ایران', symbol: 'IRT / تومان', cat: 'domestic' },
    { id: 'rial', name: 'ریال ایران', symbol: 'IRR / ریال', cat: 'domestic' },
    ...sortAssetsStandard(assets)
  ];
  const searchEntries = listItems.map(it => ({
    it,
    s: normFa(
      it.name + ' ' + it.symbol + ' ' + (it.en || '') + ' ' +
      (it.cat === 'crypto' ? (getCryptoFullName(it) + ' ' + (typeof FA_COIN !== 'undefined' ? (FA_COIN[String(it.symbol).toUpperCase()] || '') : '')) : '') +
      ' ' + it.id
    )
  }));

  openModal(side === 'from' ? 'انتخاب ارز مبدأ' : 'انتخاب ارز مقصد', `
    <div class="asset-picker conv-picker-tall" style="border:0;padding:0;background:transparent">
      <input id="convPickerSearch" class="asset-picker-search" type="search" placeholder="جست‌وجوی ارز، رمزارز یا طلا…" autocomplete="off" aria-label="جست‌وجوی دارایی">
      
      <div class="filter-row picker-cat-row" id="convPickerFilter" style="margin-bottom:10px;justify-content:flex-start">
        <button type="button" class="filter active" data-cp-cat="all">همه</button>
        <button type="button" class="filter" data-cp-cat="currency">ارز</button>
        <button type="button" class="filter" data-cp-cat="crypto">ارز دیجیتال</button>
        <button type="button" class="filter" data-cp-cat="gold_coin">طلا و سکه</button>
        <button type="button" class="filter" data-cp-cat="metal">فلز</button>
        <button type="button" class="filter" data-cp-cat="energy">انرژی</button>
        <button type="button" class="filter" data-cp-cat="index">شاخص</button>
        <button type="button" class="filter" data-cp-cat="other">متفرقه</button>
        <button type="button" class="filter" data-cp-cat="domestic">ریال/تومان</button>
      </div>

      <div class="asset-picker-list" id="convPickerList" role="radiogroup" style="gap:5px"></div>
    </div>
  `);

  const listEl = $('#convPickerList');
  let currentCat = 'all';
  let filtered = listItems;
  let renderedCount = 0;

  const renderConvRow = (it) => {
    const isSelected = it.id === currentSelected;
    const aData = convAssetData(it.id, { loading: 'lazy' });
    const pr = (it.id === 'toman' || it.id === 'rial') ? '' : quote(it);
    const t = assetTitles(it);
    return `
      <button type="button" class="asset-option" role="radio" aria-checked="${isSelected}" data-pick-conv="${escapeHtml(it.id)}">
        ${aData.iconHtml}
        <span class="option-copy" style="text-align:right;${t.isCrypto ? 'direction:ltr' : 'direction:rtl'}">
          <strong style="text-align:right;${t.isCrypto ? 'direction:ltr;font-weight:900' : 'direction:rtl'}">${escapeHtml(t.title)}</strong>
          <small style="text-align:right;${t.isCrypto ? 'direction:ltr' : 'direction:rtl'}">${escapeHtml(t.sub)}</small>
        </span>
        ${pr ? `<span style="font-weight:800;font-size:11px;color:var(--muted);direction:ltr;margin-inline-end:8px">${pr}</span>` : ''}
        <span class="radio-dot"></span>
      </button>
    `;
  };

  const appendBatch = () => {
    if (!listEl || renderedCount >= filtered.length) return;
    const slice = filtered.slice(renderedCount, renderedCount + PICKER_BATCH_SIZE);
    renderedCount += slice.length;
    if (slice.length) listEl.insertAdjacentHTML('beforeend', slice.map(renderConvRow).join(''));
  };

  const filterList = () => {
    if (!listEl) return;
    const rawVal = ($('#convPickerSearch')?.value || '').trim();
    const q = normFa(rawVal);
    const words = q.split(/\s+/).filter(Boolean);
    filtered = (words.length || currentCat !== 'all')
      ? searchEntries.filter(e => {
          const ec = String(e.it.cat || '').toLowerCase();
          const matchCat = words.length
            ? true
            : (currentCat === 'all' || (currentCat === 'gold_coin' ? (ec === 'gold_coin' || ec === 'gold' || ec === 'coin') : ec === currentCat));
          const matchQ = !words.length || words.every(w => e.s.includes(w));
          return matchCat && matchQ;
        }).map(e => e.it)
      : listItems;
    renderedCount = 0;
    listEl.innerHTML = '';
    listEl.scrollTop = 0;
    if (!filtered.length) {
      listEl.innerHTML = '<div class="muted" style="font-size:11.5px;padding:12px;text-align:center">موردی یافت نشد</div>';
      return;
    }
    appendBatch();
  };

  filterList();
  listEl?.addEventListener('scroll', () => {
    if (renderedCount < filtered.length && listEl.scrollTop + listEl.clientHeight >= listEl.scrollHeight - 180) {
      appendBatch();
    }
  }, { passive: true });

  $('#convPickerSearch')?.addEventListener('input', filterList);
  setTimeout(() => $('#convPickerSearch')?.focus(), 80);
  $('#convPickerFilter')?.addEventListener('click', e => {
    const b = e.target.closest('[data-cp-cat]');
    if (!b) return;
    $$('#convPickerFilter .filter').forEach(x => x.classList.remove('active'));
    b.classList.add('active');
    currentCat = b.dataset.cpCat;
    filterList();
  });

  listEl?.addEventListener('click', e => {
    const btn = e.target.closest('[data-pick-conv]');
    if (!btn) return;
    const selectedId = btn.dataset.pickConv;
    if (side === 'from') {
      convFromId = selectedId;
    } else {
      convToId = selectedId;
    }
    closeModal();
    updateConverterButtonsUI();
  });
}

function calculateConversion() {
  const amtInput = $('#convAmount');
  const rawStr = String(amtInput?.value ?? '').trim();
  const parsed = rawStr === '' ? 0 : parseValue(rawStr);
  const amt = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  const fromId = convFromId;
  const toId = convToId;

  const fromA = convAssetData(fromId);
  let unitToman = 0;
  if (fromId === 'toman') unitToman = 1;
  else if (fromId === 'rial') unitToman = 0.1;
  else unitToman = quoteToman(asset(fromId));

  const totalToman = amt * unitToman;

  let targetVal = 0;
  let unitRateVal = 0;
  let targetUnit = '';
  if (toId === 'toman') {
    targetVal = totalToman;
    unitRateVal = unitToman;
    targetUnit = 'تومان';
  } else if (toId === 'rial') {
    targetVal = totalToman * 10;
    unitRateVal = unitToman * 10;
    targetUnit = 'ریال';
  } else {
    const toA = asset(toId);
    const toUnitToman = quoteToman(toA);
    targetVal = toUnitToman > 0 ? (totalToman / toUnitToman) : 0;
    unitRateVal = toUnitToman > 0 ? (unitToman / toUnitToman) : 0;
    targetUnit = toA.symbol || toId;
  }

  const valEl = $('#convValue');
  const fromSubEl = $('#convFromSub');
  const toSubEl = $('#convToSub');
  const rateLineEl = $('#convRateLine');
  const isDomesticTarget = toId === 'toman' || toId === 'rial';
  const fromShortUnit = fromId === 'toman' ? 'تومان' : (fromId === 'rial' ? 'ریال' : String(fromA.symbol || fromId).toUpperCase());
  const toShortUnit = toId === 'toman' ? 'تومان' : (toId === 'rial' ? 'ریال' : String(targetUnit || toId).toUpperCase());

  if (amtInput && !(typeof CSS !== 'undefined' && CSS.supports && CSS.supports('field-sizing', 'content'))) {
    const sample = rawStr || amtInput.placeholder || '0';
    const narrowCount = (sample.match(/[.,]/g) || []).length;
    const ch = Math.max(1, sample.length - narrowCount * 0.45 + 0.25);
    amtInput.style.width = `${ch}ch`;
  }
  if (fromSubEl) fromSubEl.textContent = fromShortUnit;
  if (toSubEl) toSubEl.textContent = toShortUnit;
  if (valEl) {
    valEl.textContent = formatEnPrice(targetVal, isDomesticTarget ? 0 : undefined);
  }
  if (rateLineEl) {
    if (unitRateVal > 0 && Number.isFinite(unitRateVal)) {
      const rateFmt = formatEnPrice(unitRateVal, isDomesticTarget ? 0 : undefined);
      rateLineEl.innerHTML = `<span dir="ltr">1 <bdi>${escapeHtml(fromShortUnit)}</bdi> = ${escapeHtml(rateFmt)} <bdi>${escapeHtml(toShortUnit)}</bdi></span>`;
    } else {
      rateLineEl.textContent = '—';
    }
  }
}
