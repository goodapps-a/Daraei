// اتصال واقعی به Tabloo (hidevs/tabloo) با آینه جایگزین jsDelivr، زمان‌بندی ۳۰ دقیقه‌ای و حذف قطعی رمزارزها
import { createFetchJson } from './http.js';
import { IRAN_MARKET_MAP } from '../market/constants.js';

export const TABLOO_SYNC_INTERVAL_SEC = 1800; // بروزرسانی واقعی Tabloo تقریباً هر ۳۰ دقیقه است
export const TABLOO_PRIMARY_BASE_URL = 'https://raw.githubusercontent.com/hidevs/tabloo/main/data';
export const TABLOO_MIRROR_BASE_URL = 'https://cdn.jsdelivr.net/gh/hidevs/tabloo@main/data';
export const TABLOO_SOURCE_ID = 'f_tabloo';
export const TABLOO_HISTORY_SOURCE_TAG = 'tabloo';

export const CANONICAL_TABLOO_TO_INTERNAL_ID = Object.freeze(
  Object.fromEntries(
    Object.entries(IRAN_MARKET_MAP)
      .filter(([internalId]) => internalId !== 'usdt')
      .map(([internalId, meta]) => [String(meta[0]).toUpperCase(), internalId])
  )
);

export function makeTablooInternalId(externalSymbol) {
  const upper = String(externalSymbol || '').trim().toUpperCase();
  if (!upper) return '';
  if (CANONICAL_TABLOO_TO_INTERNAL_ID[upper]) {
    return CANONICAL_TABLOO_TO_INTERNAL_ID[upper];
  }
  const slug = upper.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return slug ? `tb_${slug}` : '';
}

const VALID_CURRENCIES = new Set(['IRT', 'IRR', 'USD', 'EUR', 'GBP', 'POINTS', 'AED', 'TRY', 'CNY', 'UNIT', 'PERCENT', 'OZ', 'GRAM', 'TON', 'BBL', 'JPY', 'CHF', 'CAD', 'AUD', 'SAR', 'QAR', 'KWD', 'OMR', 'BHD', 'IQD', 'AFN', 'RUB', 'INR', 'KRW', 'SEK', 'NOK', 'DKK', 'AZN', 'AMD', 'GEL', 'PKR', 'THB', 'MYR', 'SGD', 'HKD', 'BRL', 'MXN', 'ZAR', 'INDEX']);

export function parseLocaleNumericString(val) {
  if (val === null || val === undefined || val === '') return NaN;
  if (typeof val === 'number') return Number.isFinite(val) ? val : NaN;
  const cleaned = String(val)
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 1776))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 1632))
    .replace(/[,\s٬،]/g, '')
    .trim();
  if (!cleaned) return NaN;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : NaN;
}

export function sanitizeUnitForCurrency(currency, rawUnit) {
  const cur = String(currency || '').trim().toUpperCase();
  const unit = String(rawUnit || '').trim().toLowerCase() || 'unit';
  const isTomanLabel = unit === 'toman' || unit === 'tmn' || unit === 'irt' || unit === 'تومان';
  const isRialLabel = unit === 'rial' || unit === 'irr' || unit === 'rls' || unit === 'ریال';
  if (cur && cur !== 'IRT' && isTomanLabel) {
    if (cur === 'POINTS' || cur === 'INDEX') return 'points';
    if (cur === 'PERCENT') return 'percent';
    if (cur === 'USD') return 'usd';
    if (cur === 'EUR') return 'eur';
    if (cur === 'GBP') return 'gbp';
    if (cur === 'IRR') return 'rial';
    return 'unit';
  }
  if (cur && cur !== 'IRR' && isRialLabel) {
    if (cur === 'IRT') return 'toman';
    if (cur === 'POINTS' || cur === 'INDEX') return 'points';
    if (cur === 'PERCENT') return 'percent';
    if (cur === 'USD') return 'usd';
    if (cur === 'EUR') return 'eur';
    if (cur === 'GBP') return 'gbp';
    return 'unit';
  }
  return unit;
}

// نمادهای رمزارزی که ممکن است در دسته‌های دیگر (مثل other) در Tabloo دیده شوند — نباید از Tabloo دریافت شوند
export const EXCLUDED_TABLOO_CRYPTO_SYMBOLS = new Set([
  'USDT_IRR', 'USDT_TMN', 'BTC_IRR', 'ETH_IRR', 'XRP_IRR', 'XLM_IRR',
  'LTC_IRR', 'BNB_IRR', 'SOL_IRR', 'DOGE_IRR', 'ADA_IRR', 'TRX_IRR',
  'TON_IRR', 'BCH_IRR', 'DOT_IRR', 'SHIB_IRR', 'MATIC_IRR', 'AVAX_IRR',
  'LINK_IRR', 'UNI_IRR', 'ATOM_IRR', 'BTC_USD', 'ETH_USD', 'USDT_USD'
]);

export function isExcludedTablooCrypto(symbol, category = '') {
  const cat = String(category || '').trim().toLowerCase();
  const sym = String(symbol || '').trim().toUpperCase();
  if (cat === 'crypto') return true;
  if (EXCLUDED_TABLOO_CRYPTO_SYMBOLS.has(sym)) return true;
  return false;
}

export function normalizeAssetCurrencyAndUnit(raw = {}) {
  const rawCurrency = String(raw.currency || '').trim().toUpperCase();
  const rawUnitSize = parseLocaleNumericString(raw.unit_size ?? raw.unitSize ?? 1);
  const unitSize = Number.isFinite(rawUnitSize) && rawUnitSize > 0 ? rawUnitSize : 1;

  // اگر ارز مبنا خالی یا نامعتبر باشد، هرگز قیمت را کورکورانه تبدیل نکن
  if (!rawCurrency) {
    return { valid: false, currency: 'UNKNOWN', unit: sanitizeUnitForCurrency('UNKNOWN', raw.unit), unitSize, reason: 'missing_currency' };
  }
  if (!VALID_CURRENCIES.has(rawCurrency)) {
    return { valid: false, currency: 'UNKNOWN', unit: sanitizeUnitForCurrency('UNKNOWN', raw.unit), unitSize, reason: `unknown_currency:${rawCurrency}` };
  }
  const unit = sanitizeUnitForCurrency(rawCurrency, raw.unit);
  return { valid: true, currency: rawCurrency, unit, unitSize, reason: null };
}

export function parseTablooPriceRecord(item, { sourceFile = 'latest-toman.json', fallbackTs = 0, resolveAssetId = null } = {}) {
  if (!item || typeof item !== 'object') return { valid: false, reason: 'invalid_object' };
  const externalSymbol = String(item.symbol || '').trim().toUpperCase();
  const srcCat = String(item.category || '').trim().toLowerCase();
  if (!externalSymbol) return { valid: false, reason: 'missing_symbol' };
  if (isExcludedTablooCrypto(externalSymbol, srcCat)) {
    return { valid: false, reason: 'excluded_crypto' };
  }

  const price = parseLocaleNumericString(item.price);
  if (!Number.isFinite(price) || price <= 0) {
    return { valid: false, reason: 'no_price' };
  }

  const unitMeta = normalizeAssetCurrencyAndUnit(item);
  if (!unitMeta.valid) {
    return { valid: false, reason: unitMeta.reason };
  }

  // اعتبارسنجی تطابق فایل منبع با ارز مبنا: فایل latest-toman.json نباید ریال بدون برچسب برگرداند
  if (sourceFile === 'latest-toman.json' && unitMeta.currency === 'IRR') {
    return { valid: false, reason: 'currency_file_mismatch_irr_in_toman' };
  }

  let ts = fallbackTs || 0;
  const rawTs = item.timestamp || item.updated_at || item.time;
  if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
    ts = rawTs > 1e12 ? Math.floor(rawTs / 1000) : Math.floor(rawTs);
  } else if (typeof rawTs === 'string' && rawTs.trim()) {
    const parsedMs = Date.parse(rawTs);
    if (Number.isFinite(parsedMs)) ts = Math.floor(parsedMs / 1000);
  }

  const slug = externalSymbol.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const assetId = typeof resolveAssetId === 'function' ? resolveAssetId(externalSymbol) : (slug ? `tb_${slug}` : '');

  return {
    valid: true,
    externalSymbol,
    assetId,
    category: srcCat,
    price,
    currency: unitMeta.currency,
    unit: unitMeta.unit,
    unitSize: unitMeta.unitSize,
    changePct: Number.isFinite(Number(item.change_pct)) ? Number(item.change_pct) : null,
    open: Number.isFinite(Number(item.open)) && Number(item.open) > 0 ? Number(item.open) : null,
    high: Number.isFinite(Number(item.high)) && Number(item.high) > 0 ? Number(item.high) : null,
    low: Number.isFinite(Number(item.low)) && Number(item.low) > 0 ? Number(item.low) : null,
    prevClose: Number.isFinite(Number(item.prev_close)) && Number(item.prev_close) > 0 ? Number(item.prev_close) : null,
    sourceTimestamp: ts > 1500000000 ? ts : null,
    market: String(item.market || ''),
    stale: Boolean(item.stale),
    sourceFile,
    source: TABLOO_HISTORY_SOURCE_TAG
  };
}

function getTehranCalendarDayUtcTs(tsSec) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Tehran',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(new Date(tsSec * 1000));
    const y = Number(parts.find((p) => p.type === 'year')?.value);
    const m = Number(parts.find((p) => p.type === 'month')?.value);
    const d = Number(parts.find((p) => p.type === 'day')?.value);
    if (Number.isFinite(y) && Number.isFinite(m) && Number.isFinite(d)) {
      return Math.floor(Date.UTC(y, m - 1, d) / 1000);
    }
  } catch {}
  return Math.floor(tsSec / 86400) * 86400;
}

export function validateTablooOhlcCandle(raw, { defaultCurrency = 'UNKNOWN', defaultUnit = 'unit', dayBoundary = 'auto' } = {}) {
  if (!raw || typeof raw !== 'object') return { valid: false, reason: 'invalid_row' };

  let ts = 0;
  let isPureIsoDate = false;
  const isoDateOnlyRe = /^\d{4}-\d{2}-\d{2}$/;
  if (typeof raw.t === 'number' && Number.isFinite(raw.t)) {
    ts = raw.t > 1e12 ? Math.floor(raw.t / 1000) : Math.floor(raw.t);
  } else if (typeof raw.t === 'string' && raw.t.trim()) {
    const trimmed = raw.t.trim();
    isPureIsoDate = isoDateOnlyRe.test(trimmed);
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) ts = Math.floor(parsed / 1000);
  } else if (typeof raw.timestamp === 'number' && Number.isFinite(raw.timestamp)) {
    ts = raw.timestamp > 1e12 ? Math.floor(raw.timestamp / 1000) : Math.floor(raw.timestamp);
  } else if (typeof raw.date === 'string' && raw.date.trim()) {
    const trimmed = raw.date.trim();
    isPureIsoDate = isoDateOnlyRe.test(trimmed);
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) ts = Math.floor(parsed / 1000);
  }

  // محدوده زمانی منطقی: از ۲۰۱۰ میلادی تا حداکثر ۲ روز آینده
  const maxFutureTs = Math.floor(Date.now() / 1000) + 2 * 86400;
  if (!Number.isFinite(ts) || ts < 1262304000 || ts > maxFutureTs) {
    return { valid: false, reason: 'invalid_timestamp' };
  }
  const dayTs =
    dayBoundary === 'utc' || isPureIsoDate
      ? Math.floor(ts / 86400) * 86400
      : getTehranCalendarDayUtcTs(ts);

  const close = parseLocaleNumericString(raw.close ?? raw.c ?? raw.price);
  if (!(close > 0) || !Number.isFinite(close)) {
    return { valid: false, reason: 'non_positive_ohlc' };
  }

  const rawOpenPresent = raw.open !== null && raw.open !== undefined && raw.open !== '' || (raw.o !== null && raw.o !== undefined && raw.o !== '');
  const rawHighPresent = raw.high !== null && raw.high !== undefined && raw.high !== '' || (raw.h !== null && raw.h !== undefined && raw.h !== '');
  const rawLowPresent = raw.low !== null && raw.low !== undefined && raw.low !== '' || (raw.l !== null && raw.l !== undefined && raw.l !== '');
  const allOhlcPresent = rawOpenPresent && rawHighPresent && rawLowPresent;
  const anyOhlcPresent = rawOpenPresent || rawHighPresent || rawLowPresent;

  const open = rawOpenPresent ? parseLocaleNumericString(raw.open ?? raw.o) : close;
  const high = rawHighPresent ? parseLocaleNumericString(raw.high ?? raw.h) : Math.max(open, close);
  const low = rawLowPresent ? parseLocaleNumericString(raw.low ?? raw.l) : Math.min(open, close);

  if (!(open > 0) || !(high > 0) || !(low > 0)) {
    return { valid: false, reason: 'non_positive_ohlc' };
  }
  if (!Number.isFinite(open) || !Number.isFinite(high) || !Number.isFinite(low)) {
    return { valid: false, reason: 'non_finite_ohlc' };
  }
  const ohlcTol = Math.max(1e-12, Math.max(open, high, low, close) * 1e-9);
  if (high + ohlcTol < Math.max(open, close) || low - ohlcTol > Math.min(open, close) || low > high + ohlcTol) {
    return { valid: false, reason: 'inconsistent_ohlc' };
  }

  const hasVolumeField = raw.volume !== null && raw.volume !== undefined && raw.volume !== '';
  const volumeRaw = hasVolumeField ? parseLocaleNumericString(raw.volume) : NaN;
  if (hasVolumeField && (!Number.isFinite(volumeRaw) || volumeRaw < 0)) {
    return { valid: false, reason: 'invalid_volume' };
  }
  const volume = Number.isFinite(volumeRaw) ? volumeRaw : null;

  const hasTicksField = raw.ticks !== null && raw.ticks !== undefined && raw.ticks !== '';
  const ticksRaw = hasTicksField ? parseLocaleNumericString(raw.ticks) : NaN;
  if (hasTicksField && (!Number.isFinite(ticksRaw) || ticksRaw < 0)) {
    return { valid: false, reason: 'invalid_ticks' };
  }
  const ticks = Number.isFinite(ticksRaw) ? Math.floor(ticksRaw) : null;

  const cur = String(raw.currency || defaultCurrency || 'UNKNOWN').trim().toUpperCase();
  const unit = sanitizeUnitForCurrency(cur, raw.unit || defaultUnit);
  const qualityTokens = (Array.isArray(raw.quality) ? raw.quality : String(raw.quality || '').split(','))
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  if (!allOhlcPresent) {
    const tag = anyOhlcPresent ? 'partial_ohlc' : 'close_only';
    if (!qualityTokens.includes(tag)) qualityTokens.push(tag);
  }

  return {
    valid: true,
    dayTs,
    timestamp: ts,
    dayBoundary: dayBoundary === 'utc' || isPureIsoDate ? 'utc' : 'asia_tehran',
    openPrice: open,
    highPrice: high,
    lowPrice: low,
    closePrice: close,
    hasOhlc: allOhlcPresent,
    ohlcComplete: allOhlcPresent,
    volume,
    ticks,
    currency: cur,
    unit,
    quality: qualityTokens.join(','),
    origin: String(raw.origin || 'TGJU'),
    dateJalali: String(raw.date_jalali || '')
  };
}

export function isTablooSyncDue(lastSuccessAt, nowSec = Math.floor(Date.now() / 1000), intervalSec = TABLOO_SYNC_INTERVAL_SEC) {
  const last = Number(lastSuccessAt) || 0;
  if (last <= 0) return true;
  return (Number(nowSec) - last) >= Math.max(300, Number(intervalSec) || TABLOO_SYNC_INTERVAL_SEC);
}

export async function fetchTablooFile(fileName, { fetchJson = null, timeoutSec = 10, baseUrl = TABLOO_PRIMARY_BASE_URL, mirrorUrl = TABLOO_MIRROR_BASE_URL } = {}) {
  const safeFile = String(fileName || '').replace(/^\/+/, '');
  if (!safeFile || safeFile.includes('..') || !/^[a-zA-Z0-9_./-]+$/.test(safeFile)) {
    throw new Error('نام فایل Tabloo نامعتبر است.');
  }
  const fetcher = typeof fetchJson === 'function' ? fetchJson : createFetchJson();
  const candidates = [
    `${baseUrl.replace(/\/+$/, '')}/${safeFile}`,
    `${mirrorUrl.replace(/\/+$/, '')}/${safeFile}`
  ];
  let lastErr = null;
  for (const url of candidates) {
    try {
      const data = await fetcher(url, timeoutSec);
      if (data && typeof data === 'object') {
        return { ok: true, data, url };
      }
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(`دریافت فایل ${safeFile} از Tabloo ناموفق بود.`);
}

export async function fetchTablooSymbols(opts = {}) {
  const res = await fetchTablooFile('symbols.json', { timeoutSec: 12, ...opts });
  const raw = res.data;
  const list = Array.isArray(raw)
    ? raw
    : (Array.isArray(raw?.data) ? raw.data : (Array.isArray(raw?.symbols) ? raw.symbols : []));
  const nonCrypto = [];
  let excludedCrypto = 0;
  for (const sym of list) {
    if (!sym || typeof sym !== 'object') continue;
    const cat = String(sym.category || '').toLowerCase().trim();
    const code = String(sym.symbol || '').toUpperCase().trim();
    if (isExcludedTablooCrypto(code, cat)) {
      excludedCrypto += 1;
      continue;
    }
    nonCrypto.push(sym);
  }
  return {
    ok: true,
    url: res.url,
    publishedAt: String(raw?.meta?.published_at || raw?.published_at || ''),
    totalRaw: list.length,
    excludedCrypto,
    symbols: nonCrypto
  };
}

export async function fetchTablooLatestPrices(opts = {}) {
  const fileName = opts.sourceFile || 'latest-toman.json';
  const res = await fetchTablooFile(fileName, { timeoutSec: 15, ...opts });
  const raw = res.data;
  const publishedAt = String(raw?.meta?.published_at || raw?.published_at || raw?.data?.generated_at || raw?.updated_at || '');
  const publishedTs = publishedAt && Number.isFinite(Date.parse(publishedAt)) ? Math.floor(Date.parse(publishedAt) / 1000) : 0;

  let records = [];
  if (Array.isArray(raw)) {
    records = raw;
  } else if (raw?.data?.categories && typeof raw.data.categories === 'object' && !Array.isArray(raw.data.categories)) {
    for (const [catName, bucket] of Object.entries(raw.data.categories)) {
      const items = Array.isArray(bucket) ? bucket : (bucket && typeof bucket === 'object' ? Object.values(bucket) : []);
      for (const item of items) {
        if (item && typeof item === 'object') {
          records.push(item.category ? item : { ...item, category: catName });
        }
      }
    }
  } else if (Array.isArray(raw?.data)) {
    records = raw.data;
  } else if (Array.isArray(raw?.prices)) {
    records = raw.prices;
  } else if (Array.isArray(raw?.items)) {
    records = raw.items;
  } else if (raw?.prices && typeof raw.prices === 'object') {
    records = Object.entries(raw.prices).map(([symbol, v]) => ({ symbol, ...(v || {}) }));
  } else if (raw?.data && typeof raw.data === 'object' && !Array.isArray(raw.data)) {
    records = Object.entries(raw.data).map(([symbol, v]) => ({ symbol, ...(v || {}) }));
  }

  const parsed = new Map();
  let excludedCrypto = 0;
  let invalidOrNoPrice = 0;
  const rejectedReasons = {};

  for (const item of records) {
    const out = parseTablooPriceRecord(item, { sourceFile: fileName, fallbackTs: publishedTs, resolveAssetId: opts.resolveAssetId });
    if (!out.valid) {
      if (out.reason === 'excluded_crypto') excludedCrypto += 1;
      else invalidOrNoPrice += 1;
      rejectedReasons[out.reason] = (rejectedReasons[out.reason] || 0) + 1;
      continue;
    }
    parsed.set(out.externalSymbol, out);
  }

  return {
    ok: true,
    url: res.url,
    publishedAt,
    publishedTs,
    totalRaw: records.length,
    excludedCrypto,
    invalidOrNoPrice,
    rejectedReasons,
    pricesBySymbol: parsed
  };
}

export async function fetchTablooHistoryIndex(opts = {}) {
  const res = await fetchTablooFile('history/index.json', { timeoutSec: 12, ...opts });
  const raw = res.data;
  let rawEntries = [];
  if (Array.isArray(raw)) {
    rawEntries = raw;
  } else if (Array.isArray(raw?.data)) {
    rawEntries = raw.data;
  } else if (Array.isArray(raw?.symbols)) {
    rawEntries = raw.symbols;
  } else if (Array.isArray(raw?.items)) {
    rawEntries = raw.items;
  } else if (raw?.files && typeof raw.files === 'object') {
    rawEntries = Object.entries(raw.files).map(([symbol, v]) => ({ symbol, ...(v || {}) }));
  }

  const entries = [];
  let excludedCrypto = 0;
  for (const item of rawEntries) {
    if (!item || typeof item !== 'object') continue;
    const symbol = String(item.symbol || '').trim().toUpperCase();
    const cat = String(item.category || '').trim().toLowerCase();
    if (!symbol) continue;
    if (isExcludedTablooCrypto(symbol, cat)) {
      excludedCrypto += 1;
      continue;
    }
    const entryCur = String(item.currency || 'UNKNOWN').trim().toUpperCase();
    entries.push({
      symbol,
      category: cat,
      currency: VALID_CURRENCIES.has(entryCur) ? entryCur : 'UNKNOWN',
      unit: sanitizeUnitForCurrency(entryCur, item.unit),
      records: Number(item.records || item.count || 0) || 0,
      firstDate: String(item.from || item.first_date || ''),
      lastDate: String(item.to || item.last_date || ''),
      file: String(item.file || item.history_file || `history/${symbol}.json`).replace(/^\/+/, ''),
      url: String(item.url || '')
    });
  }

  return {
    ok: true,
    url: res.url,
    publishedAt: String(raw?.meta?.published_at || raw?.published_at || raw?.updated_at || ''),
    totalRaw: rawEntries.length,
    excludedCrypto,
    entries
  };
}

export async function fetchTablooSymbolHistory(symbol, opts = {}) {
  const upper = String(symbol || '').trim().toUpperCase();
  if (!upper || !/^[A-Z0-9_.-]+$/.test(upper)) {
    throw new Error('نماد تاریخچه Tabloo نامعتبر است.');
  }
  if (isExcludedTablooCrypto(upper, '')) {
    throw new Error('دریافت تاریخچه رمزارزها از Tabloo مجاز نیست.');
  }

  const startFile = String(opts.file || `history/${upper}.json`).replace(/^\/+/, '');
  const visitedFiles = new Set();
  const seenDays = new Map(); // dayTs -> index in validRows
  const validRows = [];
  let rawCount = 0;
  let invalidCount = 0;
  let duplicateInSource = 0;
  let pagesFetched = 0;
  let currentFile = startFile;
  let metaCurrency = String(opts.defaultCurrency || 'UNKNOWN').trim().toUpperCase();
  let metaUnit = sanitizeUnitForCurrency(metaCurrency, opts.defaultUnit || 'unit');
  let metaSource = 'TGJU';
  let lastUrl = '';

  const maxPages = Math.max(1, Math.min(20, Number(opts.maxPages) || 10));

  while (currentFile && pagesFetched < maxPages) {
    if (visitedFiles.has(currentFile)) break;
    visitedFiles.add(currentFile);

    const res = await fetchTablooFile(currentFile, { timeoutSec: 18, ...opts });
    lastUrl = res.url;
    pagesFetched += 1;
    const raw = res.data;
    const meta = raw?.meta || {};

    if (String(meta.category || raw?.category || '').toLowerCase() === 'crypto') {
      throw new Error('نمادهای رمزارزی از Tabloo دریافت نمی‌شوند.');
    }

    if (meta.currency || raw?.currency) metaCurrency = String(meta.currency || raw.currency).trim().toUpperCase();
    if (meta.unit || raw?.unit) metaUnit = sanitizeUnitForCurrency(metaCurrency, meta.unit || raw.unit);
    else metaUnit = sanitizeUnitForCurrency(metaCurrency, metaUnit);
    if (meta.source || raw?.source) metaSource = String(meta.source || raw.source);

    const rows = Array.isArray(raw)
      ? raw
      : (Array.isArray(raw?.data) ? raw.data : (Array.isArray(raw?.candles) ? raw.candles : (Array.isArray(raw?.records) ? raw.records : [])));

    rawCount += rows.length;
    for (const row of rows) {
      const checked = validateTablooOhlcCandle(row, {
        defaultCurrency: metaCurrency,
        defaultUnit: metaUnit,
        dayBoundary: opts.dayBoundary || 'auto'
      });
      if (!checked.valid) {
        invalidCount += 1;
        continue;
      }
      if (checked.origin === 'source') checked.origin = metaSource;
      const existingIdx = seenDays.get(checked.dayTs);
      if (existingIdx !== undefined) {
        duplicateInSource += 1;
        const prev = validRows[existingIdx];
        const valuesChanged =
          prev.openPrice !== checked.openPrice ||
          prev.highPrice !== checked.highPrice ||
          prev.lowPrice !== checked.lowPrice ||
          prev.closePrice !== checked.closePrice ||
          prev.volume !== checked.volume ||
          prev.ticks !== checked.ticks;
        const richerOhlc = checked.hasOhlc && !prev.hasOhlc;
        const newerTs = checked.timestamp > prev.timestamp;
        if (richerOhlc || (!prev.hasOhlc || checked.hasOhlc) && (valuesChanged || newerTs)) {
          validRows[existingIdx] = checked;
        }
        continue;
      }
      seenDays.set(checked.dayTs, validRows.length);
      validRows.push(checked);
    }

    // پشتیبانی از صفحه‌بندی / cursor در صورت وجود در پاسخ Tabloo
    const nextCursor = meta.next_cursor || raw?.next_cursor || raw?.nextCursor || null;
    if (nextCursor && typeof nextCursor === 'string') {
      currentFile = nextCursor.startsWith('history/') ? nextCursor : `history/${nextCursor.replace(/^\/+/, '')}`;
    } else if (meta.next_file && typeof meta.next_file === 'string') {
      currentFile = meta.next_file.replace(/^\/+/, '');
    } else if (raw?.next_file && typeof raw.next_file === 'string') {
      currentFile = raw.next_file.replace(/^\/+/, '');
    } else {
      currentFile = '';
    }
  }

  validRows.sort((a, b) => a.dayTs - b.dayTs);
  return {
    ok: true,
    symbol: upper,
    url: lastUrl,
    pagesFetched,
    currency: metaCurrency,
    unit: metaUnit,
    upstreamSource: metaSource,
    rawCount,
    validCount: validRows.length,
    invalidCount,
    duplicateInSource,
    firstDayTs: validRows.length ? validRows[0].dayTs : null,
    lastDayTs: validRows.length ? validRows[validRows.length - 1].dayTs : null,
    rows: validRows
  };
}
