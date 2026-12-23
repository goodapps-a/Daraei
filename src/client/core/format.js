// @module core/format — Price/currency formatting, Tehran market hours & staleness, source labels, relative time, quality badge
function countDecimals(val) {
  if (!Number.isFinite(val) || Math.floor(val) === val) return 0;
  const s = String(val);
  if (s.includes('e-')) {
    const parts = s.split('e-');
    return (parts[0].split('.')[1]?.length || 0) + parseInt(parts[1], 10);
  }
  const parts = s.split('.');
  return parts[1] ? parts[1].length : 0;
}

function formatEnPrice(n, maxDec) {
  if (!Number.isFinite(n) || n === null || n === undefined) return '—';
  if (n === 0) return '0';
  const abs = Math.abs(n);
  if (maxDec === 0) {
    return Math.round(n).toLocaleString('en-US', { maximumFractionDigits: 0, minimumFractionDigits: 0 });
  }
  if (typeof maxDec === 'number') {
    const d = Math.max(0, Math.min(12, maxDec));
    return n.toLocaleString('en-US', {
      minimumFractionDigits: (abs % 1 === 0 ? 0 : (abs < 0.0001 ? 0 : Math.min(2, d))),
      maximumFractionDigits: d
    });
  }
  if (abs % 1 === 0) {
    return n.toLocaleString('en-US', { maximumFractionDigits: 0 });
  }
  if (abs >= 1000) {
    const naturalDec = Math.min(4, Math.max(2, countDecimals(n)));
    return n.toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: naturalDec
    });
  }
  if (abs >= 1) {
    const d = Math.min(4, Math.max(2, countDecimals(n)));
    return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: d });
  } else {
    const naturalDec = Math.min(12, Math.max(2, countDecimals(n)));
    return n.toLocaleString('en-US', { minimumFractionDigits: abs < 0.0001 ? 0 : Math.min(2, naturalDec), maximumFractionDigits: naturalDec });
  }
}

function quoteUnit(a) {
  const cur = String(a?.currency || '').toUpperCase();
  if (cur === 'IRT' || cur === 'IRR') return rialOn() ? 'ریال' : 'تومان';
  if (cur === 'USDT') return 'USDT';
  if (cur === 'USD') return 'USD';
  if (cur === 'POINTS' || cur === 'INDEX') return 'POINTS';
  if (a?.displayUnit && !/\/(lb|oz|barrel|bu|ton|gal)/i.test(String(a.displayUnit))) return String(a.displayUnit);
  if (cur && cur !== 'UNKNOWN') return cur;
  return 'نامشخص';
}

function quote(a, n = a.price, maxDec = undefined) {
  if (!Number.isFinite(n) || n <= 0) return '<span class="p-num">—</span>';
  const isTomanOrRial = a.currency === 'IRT';
  const val = n * (isTomanOrRial && rialOn() ? 10 : 1);
  const effectiveDec = maxDec !== undefined ? maxDec : (isTomanOrRial ? 0 : undefined);
  return `<span class="price-wrap" style="direction:ltr;unicode-bidi:isolate;display:inline-flex;align-items:baseline"><span class="p-num">${formatEnPrice(val, effectiveDec)}</span><span class="p-unit">${escapeHtml(quoteUnit(a))}</span></span>`;
}

function quoteText(a, n = a.price, maxDec = undefined) {
  if (!Number.isFinite(n) || n <= 0) return '—';
  const isTomanOrRial = a.currency === 'IRT';
  const val = n * (isTomanOrRial && rialOn() ? 10 : 1);
  const effectiveDec = maxDec !== undefined ? maxDec : (isTomanOrRial ? 0 : undefined);
  return `${formatEnPrice(val, effectiveDec)} ${quoteUnit(a)}`;
}

function money(n, maxDec = 0) {
  if (!Number.isFinite(n)) return `<span class="price-wrap" style="direction:ltr;unicode-bidi:isolate;display:inline-flex;align-items:baseline"><span class="p-num">0</span><span class="p-unit">${rialOn() ? 'ریال' : 'تومان'}</span></span>`;
  const val = Number(n) * (rialOn() ? 10 : 1);
  const sign = val < 0 ? '−' : '';
  return `<span class="price-wrap" style="direction:ltr;unicode-bidi:isolate;display:inline-flex;align-items:baseline">${sign}<span class="p-num">${formatEnPrice(Math.abs(val), maxDec)}</span><span class="p-unit">${rialOn() ? 'ریال' : 'تومان'}</span></span>`;
}

function moneyText(n, maxDec = 0) {
  if (!Number.isFinite(n)) return `0 ${rialOn() ? 'ریال' : 'تومان'}`;
  const val = Number(n) * (rialOn() ? 10 : 1);
  const sign = val < 0 ? '−' : '';
  return `${sign}${formatEnPrice(Math.abs(val), maxDec)} ${rialOn() ? 'ریال' : 'تومان'}`;
}

function quoteToman(a) {
  if (!Number.isFinite(a.price)) return 0;
  if (a.currency === 'IRT') return a.price;
  if (a.currency === 'USD' || a.currency === 'USDT') {
    const fx = asset('usdt');
    return fx.price > 0 ? a.price * fx.price : 0;
  }
  return 0;
}
function alertQuote(al){const a=asset(al.assetId);return quote({...a,currency:al.currency||'IRT'},al.price)}
function isClientTehranMarketOpen(nowMs = Date.now()) {
  const tehranMs = nowMs + (3.5 * 3600 * 1000);
  const d = new Date(tehranMs);
  const dow = d.getUTCDay(); // 5 = Friday
  const hour = d.getUTCHours() + d.getUTCMinutes() / 60;
  if (dow === 5) return false;
  if (dow === 4) return hour >= 10 && hour <= 15.5;
  return hour >= 10 && hour <= 19.5;
}
function getClientStaleThresholdSec(a, nowSec = Math.floor(Date.now() / 1000)) {
  const id = String(a?.id || '').toLowerCase();
  if (id === 'usdt') return 1800;
  const isCrypto = Boolean((a?.cat === 'crypto' || a?.kind === 'crypto' || a?.currency === 'USDT') && id !== 'usdt');
  if (isCrypto) return 900;
  if (id === 'sp500' || id === 'silver') {
    const d = new Date(nowSec * 1000);
    const utcDow = d.getUTCDay();
    const utcHour = d.getUTCHours() + d.getUTCMinutes() / 60;
    const isGlobalWeekend = (utcDow === 5 && utcHour >= 22) || utcDow === 6 || utcDow === 0 || (utcDow === 1 && utcHour < 2);
    return isGlobalWeekend ? 64 * 3600 : 14400;
  }
  const tehranMs = (nowSec + 12600) * 1000;
  const d = new Date(tehranMs);
  const dow = d.getUTCDay();
  const hour = d.getUTCHours() + d.getUTCMinutes() / 60;
  if ((dow === 4 && hour > 15.5) || dow === 5 || (dow === 6 && hour < 11.5)) return 52 * 3600;
  if (!isClientTehranMarketOpen(nowSec * 1000) || hour < 11.5) return 20 * 3600;
  return ['usd', 'eur', 'gold18', 'gold24', 'coin', 'gram'].includes(id) ? 14400 : 21600;
}
function isStale(a){
  if (!a || !(a.price > 0)) return true;
  if (a.stale) return true;
  const ts = a.sourceTimestamp || a.updatedAt || a.receivedAt;
  if (!ts) return true;
  const nowSec = Math.floor(Date.now() / 1000);
  return (nowSec - ts) > getClientStaleThresholdSec(a, nowSec);
}
const API_SOURCE_LABELS = {
  nerkhara: 'NerkhAra',
  bonbast: 'Bonbast',
  iran_market: 'IranMarket',
  tabloo: 'Tabloo',
  nerkhsanj: 'NerkhSanj',
  persiantoolbox: 'PersianToolbox',
  wallex: 'Wallex',
  wallex_depth_mid: 'Wallex Depth',
  nobitex: 'Nobitex',
  nobitex_ws: 'Nobitex WS',
  tetherland: 'TetherLand',
  bitpin: 'Bitpin',
  binance: 'Binance REST',
  kucoin: 'KuCoin',
  okx: 'OKX',
  gate: 'Gate.io',
  coingecko: 'CoinGecko',
  wallex_cache: 'Wallex (آرشیو)',
  d1_intraday: 'ثبت لحظه‌ای سرور',
  memory_intraday: 'ثبت لحظه‌ای سرور',
  archive: 'آرشیو روزانه',
  cache: 'Cache',
  live: 'Live'
};
function formatApiSourceName(src) {
  if (!src) return 'نامشخص';
  const k = String(src).toLowerCase().trim().replace(/^f_/, '');
  return API_SOURCE_LABELS[k] || src;
}
function formatChartTooltipDateTime(ts, isDaily = false) {
  if (!ts) return { time: '—', date: '—' };
  const d = new Date(ts * 1000);
  const now = new Date();
  const time = isDaily ? 'ثبت روزانه' : d.toLocaleTimeString('fa-IR', { hour: '2-digit', minute: '2-digit', hour12: false });
  const dStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const nowStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const diffDays = Math.round((nowStart - dStart) / 86400000);
  let date = '';
  if (diffDays === 0) {
    date = 'امروز';
  } else if (diffDays === 1) {
    date = 'دیروز';
  } else {
    date = d.toLocaleDateString('fa-IR', { year: 'numeric', month: 'short', day: 'numeric' });
  }
  return { time, date };
}
function formatRelativeDate(ts){
  if (!ts) return '—';
  const d = new Date(ts * 1000);
  const now = new Date();
  const timeStr = d.toLocaleTimeString('fa-IR', { hour: '2-digit', minute: '2-digit', hour12: false });
  const dStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const nowStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const diffDays = Math.round((nowStart - dStart) / 86400000);
  if (diffDays === 0) return 'امروز · ' + timeStr;
  if (diffDays === 1) return 'دیروز · ' + timeStr;
  return d.toLocaleDateString('fa-IR', { year: 'numeric', month: 'numeric', day: 'numeric' }) + ' · ' + timeStr;
}
function quality(a){
  if (!(a.price > 0)) return '—';
  const ts = a.sourceTimestamp || a.updatedAt || a.receivedAt;
  const srcName = formatApiSourceName(a.source);
  if (!ts) return srcName;
  return `${formatRelativeDate(ts)} · ${srcName}`;
}
