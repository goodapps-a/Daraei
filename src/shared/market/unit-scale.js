// Pure canonical unit/currency metadata and non-destructive price/OHLC scaling helpers.
// Shared across market, history, and catalog domains without upward cross-domain coupling.

// متادیتای رسمی واحد، ارز مبنا، مقیاس خام، ضریب تبدیل و وضعیت تأیید (بدون هیچ‌گونه تبدیل حدسی و بدون تخریب داده خام)
export const ASSET_UNIT_NOTES = Object.freeze({
  // ۱. ۱۱ قرارداد آتی با قیمت‌گذاری قطعی سنت آمریکا (US¢) -> تقسیم بر ۱۰۰ و ارز USD
  COMMODITY_US_COFFEE_C: { pricingCurrency: 'USD', baseUnit: 'lb', rawScale: 'US¢/lb', rawUnit: 'US¢/lb', conversionFactor: 0.01, verificationStatus: 'verified', needsUnitVerification: false, exchange: 'ICE Futures U.S. (KC)' },
  COMMODITY_US_SUGAR_NO11: { pricingCurrency: 'USD', baseUnit: 'lb', rawScale: 'US¢/lb', rawUnit: 'US¢/lb', conversionFactor: 0.01, verificationStatus: 'verified', needsUnitVerification: false, exchange: 'ICE Futures U.S. (SB)' },
  COMMODITY_CORN: { pricingCurrency: 'USD', baseUnit: 'bushel', rawScale: 'US¢/bushel', rawUnit: 'US¢/bushel', conversionFactor: 0.01, verificationStatus: 'verified', needsUnitVerification: false, exchange: 'CBOT (ZC)' },
  COMMODITY_US_WHEAT: { pricingCurrency: 'USD', baseUnit: 'bushel', rawScale: 'US¢/bushel', rawUnit: 'US¢/bushel', conversionFactor: 0.01, verificationStatus: 'verified', needsUnitVerification: false, exchange: 'CBOT (ZW)' },
  COMMODITY_SOYBEANS: { pricingCurrency: 'USD', baseUnit: 'bushel', rawScale: 'US¢/bushel', rawUnit: 'US¢/bushel', conversionFactor: 0.01, verificationStatus: 'verified', needsUnitVerification: false, exchange: 'CBOT (ZS)' },
  COMMODITY_COTTON: { pricingCurrency: 'USD', baseUnit: 'lb', rawScale: 'US¢/lb', rawUnit: 'US¢/lb', conversionFactor: 0.01, verificationStatus: 'verified', needsUnitVerification: false, exchange: 'ICE Futures U.S. (CT)' },
  COMMODITY_OATS: { pricingCurrency: 'USD', baseUnit: 'bushel', rawScale: 'US¢/bushel', rawUnit: 'US¢/bushel', conversionFactor: 0.01, verificationStatus: 'verified', needsUnitVerification: false, exchange: 'CBOT (ZO)' },
  COMMODITY_ORANGE_JUICE: { pricingCurrency: 'USD', baseUnit: 'lb', rawScale: 'US¢/lb', rawUnit: 'US¢/lb', conversionFactor: 0.01, verificationStatus: 'verified', needsUnitVerification: false, exchange: 'ICE Futures U.S. (OJ)' },
  COMMODITY_SOYBEAN_OIL: { pricingCurrency: 'USD', baseUnit: 'lb', rawScale: 'US¢/lb', rawUnit: 'US¢/lb', conversionFactor: 0.01, verificationStatus: 'verified', needsUnitVerification: false, exchange: 'CBOT (ZL)' },
  COMMODITY_LIVE_CATTLE: { pricingCurrency: 'USD', baseUnit: 'lb', rawScale: 'US¢/lb', rawUnit: 'US¢/lb', conversionFactor: 0.01, verificationStatus: 'verified', needsUnitVerification: false, exchange: 'CME (LE)' },
  COMMODITY_FEED_CATTLE: { pricingCurrency: 'USD', baseUnit: 'lb', rawScale: 'US¢/lb', rawUnit: 'US¢/lb', conversionFactor: 0.01, verificationStatus: 'verified', needsUnitVerification: false, exchange: 'CME (GF)' },

  // ۲. چهار کالای با ارز و واحد مشخص (بدون تبدیل به USD بدون نرخ ارز متناظر با تاریخ هر رکورد)
  COMMODITY_BARLEY: { pricingCurrency: 'INR', baseUnit: 'metric_ton', rawScale: 'INR/metric_ton', rawUnit: 'INR/metric_ton', conversionFactor: 1, verificationStatus: 'verified', needsUnitVerification: false, exchange: 'NCDEX / TGJU' },
  COMMODITY_TEA: { pricingCurrency: 'INR', baseUnit: 'kg', rawScale: 'INR/kg', rawUnit: 'INR/kg', conversionFactor: 1, verificationStatus: 'verified', needsUnitVerification: false, exchange: 'Indian Tea / TGJU' },
  BASE_GLOBAL_IRON_ORE: { pricingCurrency: 'CNY', baseUnit: 'metric_ton', rawScale: 'CNY/metric_ton', rawUnit: 'CNY/metric_ton', conversionFactor: 1, verificationStatus: 'verified', needsUnitVerification: false, exchange: 'DCE / TGJU' },
  COMMODITY_LONDON_COCOA: { pricingCurrency: 'GBP', baseUnit: 'metric_ton', rawScale: 'GBP/metric_ton', rawUnit: 'GBP/metric_ton', conversionFactor: 1, verificationStatus: 'verified', needsUnitVerification: false, exchange: 'ICE Futures Europe (C)' },

  // ۳. گندم لندن: ارز GBP تأیید شده، اما واحد بین TGJU (bushel) و ICE (metric_ton) اختلاف دارد -> provisional بدون تبدیل مقیاس
  COMMODITY_LONDON_WHEAT: { pricingCurrency: 'GBP', baseUnit: 'unverified', rawScale: 'GBP (unit unverified: TGJU bushel vs ICE metric_ton)', rawUnit: 'GBP (unit unverified)', conversionFactor: 1, verificationStatus: 'provisional', needsUnitVerification: true, exchange: 'ICE Futures Europe (W) / TGJU' },

  // ۴. ین ژاپن: Tabloo بر مبنای 100 ین گزارش می‌کند -> تبدیل تأییدشده به ۱ ین
  JPY_IRR_FREE: { pricingCurrency: 'IRT', baseUnit: '1_jpy', rawScale: '100 JPY (unit_size=100 در Tabloo)', rawUnit: '1 JPY (scaled from unit_size=100)', conversionFactor: 0.01, verificationStatus: 'verified', needsUnitVerification: false }
});

function lookupUnitNote({ id = '', externalSymbol = '' } = {}) {
  const candidates = [
    String(externalSymbol || '').trim().toUpperCase(),
    String(id || '').replace(/^tb_/i, '').trim().toUpperCase(),
    String(id || '').trim().toUpperCase()
  ];
  for (const k of candidates) {
    if (k && ASSET_UNIT_NOTES[k]) return { key: k, note: ASSET_UNIT_NOTES[k] };
  }
  return null;
}

export function getAssetUnitSpec({ id = '', externalSymbol = '', unitSize = 1, rawCurrency = '' } = {}) {
  const hit = lookupUnitNote({ id, externalSymbol });
  if (hit) {
    const cf = Number(hit.note.conversionFactor);
    const divisor = (Number.isFinite(cf) && cf > 0 && cf < 1)
      ? Math.round(1 / cf)
      : (hit.key === 'JPY_IRR_FREE' && Number(unitSize) > 1 ? Number(unitSize) : 1);
    return {
      ...hit.note,
      pricingCurrency: hit.note.pricingCurrency || String(rawCurrency || 'UNKNOWN').toUpperCase(),
      scaleDivisor: divisor
    };
  }
  const aid = String(id || '').trim().toLowerCase();
  if (aid === 'jpy' || aid === 'tb_jpy_irr_free') {
    const us = Number(unitSize);
    return {
      ...ASSET_UNIT_NOTES.JPY_IRR_FREE,
      scaleDivisor: (Number.isFinite(us) && us > 1) ? us : 100
    };
  }
  return {
    pricingCurrency: String(rawCurrency || '').trim().toUpperCase() || null,
    baseUnit: null,
    rawScale: null,
    rawUnit: null,
    conversionFactor: 1,
    verificationStatus: 'default',
    needsUnitVerification: false,
    scaleDivisor: 1
  };
}

// ضریب تقسیم مقیاس نمایش (مثلاً 100 ین ژاپن و ۱۱ قرارداد US¢ -> تقسیم بر ۱۰۰)
export function getUnitScaleFactor({ id = '', externalSymbol = '', unitSize = 1 } = {}) {
  return getAssetUnitSpec({ id, externalSymbol, unitSize }).scaleDivisor;
}

// ارز نمایش/قیمت‌گذاری استاندارد با احترام به متادیتای تأییدشده
export function resolveCanonicalCurrency({ id = '', externalSymbol = '', rawCurrency = '' } = {}) {
  const hit = lookupUnitNote({ id, externalSymbol });
  if (hit?.note?.pricingCurrency && hit.note.pricingCurrency !== 'UNKNOWN') {
    return hit.note.pricingCurrency;
  }
  return String(rawCurrency || 'UNKNOWN').trim().toUpperCase();
}

// تبدیل یکنواخت و غیرمخرب قیمت (زنده و تاریخچه دقیقاً از یک منطق پیروی می‌کنند)
export function applyCanonicalPriceScale(value, { id = '', externalSymbol = '', unitSize = 1 } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return value;
  const scale = getUnitScaleFactor({ id, externalSymbol, unitSize });
  if (scale <= 1) return n;
  return Number((n / scale).toPrecision(12));
}

// تبدیل یکنواخت OHLC تاریخچه روزانه بدون تغییر داده خام دیتابیس
export function applyCanonicalOhlcScale(row, { id = '', externalSymbol = '', unitSize = 1 } = {}) {
  if (!row || typeof row !== 'object') return row;
  const scale = getUnitScaleFactor({ id, externalSymbol, unitSize });
  if (scale <= 1) return row;
  const scaled = { ...row };
  for (const key of ['open_price', 'high_price', 'low_price', 'close_price', 'open', 'high', 'low', 'close', 'price']) {
    if (key in scaled && scaled[key] !== null && scaled[key] !== undefined) {
      const n = Number(scaled[key]);
      if (Number.isFinite(n)) scaled[key] = Number((n / scale).toPrecision(12));
    }
  }
  return scaled;
}
