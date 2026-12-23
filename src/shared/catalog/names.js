// استانداردسازی نام فارسی/انگلیسی، نماد کوتاه یکتا و واحد نمایش دارایی‌ها و تشخیص دقیق نمادهای «حباب» سکه

const TECHNICAL_ID_RE = /^(?:[A-Z]{2,}_[A-Z0-9_]+|[a-z]{2,}_[a-z0-9_]+|[A-Z0-9]{2,6})$/;
const FX_PAIR_SLASH_RE = /^[A-Z]{3}\/[A-Z]{3}$/;

// حذف پسوندهای مزاحم بازار مثل «(بازار آزاد)» و پسوندهای واحد از نام نمایشی
export function stripMarketSuffix(name) {
  return String(name || '')
    .replace(/\s*\(\s*بازار\s+آزاد\s*\)\s*/g, ' ')
    .replace(/\s*[-–—]\s*بازار\s+آزاد\s*$/g, '')
    .replace(/\s*\(\s*هر\s+(?:تن|گرم|مثقال|اونس|اونس\s+تروی|بشکه|پوند|بوشل|گالن|کیلو|کیلوگرم|واحد|عدد)\s*\)\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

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

const ASSET_SPEC_UNITS_FA = Object.freeze({
  gold18: 'هر گرم (عیار ۷۵۰)',
  GOLD_18K_IRR: 'هر گرم (عیار ۷۵۰)',
  GOLD_18K_740_IRR: 'هر گرم (عیار ۷۴۰)',
  gold24: 'هر گرم (عیار ۹۹۹)',
  GOLD_24K_IRR: 'هر گرم (عیار ۹۹۹)',
  gold_used: 'هر گرم',
  GOLD_USED_IRR: 'هر گرم',
  GOLD_17: 'هر گرم (عیار ۷۰۵)',
  mesghal: 'هر مثقال (۴.۶۰۸ گرم)',
  gram: 'هر مثقال (۴.۶۰۸ گرم)',
  GOLD_MESGHAL_IRR: 'هر مثقال (۴.۶۰۸ گرم)',
  GOLD_17_COIN: 'هر مثقال (بر مبنای سکه)',
  GOLD_MELTED_WHOLESALE: 'هر مثقال آبشده',
  GOLD_FUTURES: 'هر مثقال آبشده',
  GOLD_WORLD_FUTURES: 'هر مثقال آبشده',
  GOLD_MELTED_TRANSFER: 'هر مثقال آبشده',
  silver999: 'هر گرم',
  SILVER_999_IRR: 'هر گرم',
  xau: 'هر اونس تروی',
  XAU_USD: 'هر اونس تروی',
  silver: 'هر اونس تروی',
  SILVER: 'هر اونس تروی',
  platinum: 'هر اونس تروی',
  PLATINUM: 'هر اونس تروی',
  palladium: 'هر اونس تروی',
  PALLADIUM: 'هر اونس تروی',
  brent: 'هر بشکه',
  BRENT_USD: 'هر بشکه',
  wti: 'هر بشکه',
  OIL: 'هر بشکه',
  OPEC_BASKET_USD: 'هر بشکه',
  AZERI_LIGHT: 'هر بشکه',
  DME_OMAN: 'هر بشکه',
  LOUISIANA_LIGHT_OIL: 'هر بشکه',
  URALS: 'هر بشکه',
  CENTRAL_ALBERTA: 'هر بشکه',
  ENERGY_GASOLINE_RBOB: 'هر گالن',
  ENERGY_NATURAL_GAS: 'هر میلیون BTU',
  COKING_COAL: 'هر تن',
  NAPHTHA: 'هر تن',
  PROPANE: 'هر گالن',
  METHANOL: 'هر تن',
  ALUMINIUM: 'هر تن',
  BASE_GLOBAL_COPPER2: 'هر تن',
  BASE_GLOBAL_IRON_ORE: 'هر تن متریک',
  BASE_GLOBAL_NICKEL: 'هر تن',
  BASE_GLOBAL_ZINC: 'هر تن',
  BASE_GLOBAL_LEAD: 'هر تن',
  BASE_GLOBAL_TIN: 'هر تن',
  BASE_US_STEEL_COIL: 'هر تن',
  COMMODITY_LONDON_COFFEE: 'هر تن',
  COMMODITY_LONDON_COCOA: 'هر تن متریک',
  COMMODITY_LONDON_WHEAT: 'در انتظار تأیید واحد',
  COMMODITY_LONDON_SUGAR: 'هر تن',
  COMMODITY_US_COCOA: 'هر تن',
  COMMODITY_SOYBEAN_MEAL: 'هر تن',
  COMMODITY_US_COFFEE_C: 'هر پوند',
  COMMODITY_US_SUGAR_NO11: 'هر پوند',
  COMMODITY_COTTON: 'هر پوند',
  COMMODITY_ORANGE_JUICE: 'هر پوند',
  COMMODITY_SOYBEAN_OIL: 'هر پوند',
  COMMODITY_LIVE_CATTLE: 'هر پوند',
  COMMODITY_FEED_CATTLE: 'هر پوند',
  COMMODITY_CORN: 'هر بوشل',
  COMMODITY_US_WHEAT: 'هر بوشل',
  COMMODITY_SOYBEANS: 'هر بوشل',
  COMMODITY_OATS: 'هر بوشل',
  COMMODITY_ROUGH_RICE: 'هر صد پوند',
  COMMODITY_LUMBER: 'هر هزار فوت‌مربع',
  COMMODITY_BARLEY: 'هر تن متریک',
  COMMODITY_TEA: 'هر کیلوگرم',
  jpy: 'هر ۱ ین',
  JPY_IRR_FREE: 'هر ۱ ین',
  sp500: 'واحد شاخص',
  coin: 'هر عدد سکه',
  emami: 'هر عدد سکه',
  COIN_EMAMI_IRR: 'هر عدد سکه',
  COIN_EMAMI_RETAIL_IRR: 'هر عدد سکه',
  bahar: 'هر عدد سکه',
  COIN_BAHAR_IRR: 'هر عدد سکه',
  COIN_BAHAR_RETAIL_IRR: 'هر عدد سکه',
  half: 'هر عدد نیم سکه',
  halfcoin: 'هر عدد نیم سکه',
  COIN_HALF_IRR: 'هر عدد نیم سکه',
  COIN_HALF_RETAIL_IRR: 'هر عدد نیم سکه',
  quarter: 'هر عدد ربع سکه',
  quartercoin: 'هر عدد ربع سکه',
  COIN_QUARTER_IRR: 'هر عدد ربع سکه',
  COIN_QUARTER_RETAIL_IRR: 'هر عدد ربع سکه',
  grami: 'هر عدد سکه گرمی',
  gramcoin: 'هر عدد سکه گرمی',
  COIN_GRAMI_IRR: 'هر عدد سکه گرمی',
  COIN_GRAMI_RETAIL_IRR: 'هر عدد سکه گرمی'
});

export function getAssetSpecUnitFa({ id = '', externalSymbol = '', categoryId = '', currency = '', unit = '' } = {}) {
  const candidates = [
    String(externalSymbol || '').trim().toUpperCase(),
    String(id || '').replace(/^tb_/i, '').trim().toUpperCase(),
    String(id || '').trim().toLowerCase()
  ];
  for (const k of candidates) {
    if (k && ASSET_SPEC_UNITS_FA[k]) return ASSET_SPEC_UNITS_FA[k];
  }
  const u = String(unit || '').trim().toLowerCase();
  if (u === 'gram') return 'هر گرم';
  if (u === 'mesghal') return 'هر مثقال';
  if (u === 'oz' || u === 'ounce') return 'هر اونس';
  if (u === 'ton' || u === 'tonne' || u === 'metric_ton') return 'هر تن متریک';
  if (u === 'kg') return 'هر کیلوگرم';
  if (u === 'bbl' || u === 'barrel') return 'هر بشکه';
  if (u === 'lb' || u === 'pound') return 'هر پوند';
  if (u === 'gal' || u === 'gallon') return 'هر گالن';
  if (u === 'bu' || u === 'bushel') return 'هر بوشل';
  if (u === 'points' || String(currency || '').toUpperCase() === 'POINTS') return 'نرخ برابری';
  if (categoryId === 'index') return 'واحد شاخص';
  if (categoryId === 'crypto') return 'هر ۱ واحد';
  if (categoryId === 'currency') return 'هر ۱ واحد';
  if (categoryId === 'gold_coin') return 'هر عدد';
  return 'هر واحد';
}

// واحد نمایش استاندارد: دلاری فقط USD، داخلی تومان/ریال (در کلاینت)، غیر‌دلاری با ارز واقعی خودش (INR/CNY/GBP)، جفت‌ارز فقط POINTS
export function displayUnitForCurrency(currency) {
  const cur = String(currency || '').trim().toUpperCase();
  if (cur === 'IRT' || cur === 'IRR') return '';
  if (cur === 'USD') return 'USD';
  if (cur === 'USDT') return 'USDT';
  if (cur === 'POINTS' || cur === 'INDEX') return 'POINTS';
  if (cur && cur !== 'UNKNOWN') return cur;
  return '';
}

// نام‌ها و نمادهای کوتاه یکتای مرجع برای دارایی‌های داخلی + تمام ۹۱ دارایی تاریخچه‌دار Tabloo + نفت/گاز واقعی
export const CANONICAL_ASSET_NAMES = {
  // === تتر مستقل ===
  usdt: { nameFa: 'تتر', nameEn: 'Tether USD', sym: 'USDT' },

  // === ارزهای خارجی (۲۵ دارایی دارای تاریخچه + کلیدهای داخلی) ===
  USD_IRR_FREE: { nameFa: 'دلار آمریکا', nameEn: 'US Dollar', sym: 'USD' },
  usd: { nameFa: 'دلار آمریکا', nameEn: 'US Dollar', sym: 'USD' },
  EUR_IRR_FREE: { nameFa: 'یورو', nameEn: 'Euro', sym: 'EUR' },
  eur: { nameFa: 'یورو', nameEn: 'Euro', sym: 'EUR' },
  GBP_IRR_FREE: { nameFa: 'پوند انگلیس', nameEn: 'British Pound', sym: 'GBP' },
  gbp: { nameFa: 'پوند انگلیس', nameEn: 'British Pound', sym: 'GBP' },
  AED_IRR_FREE: { nameFa: 'درهم امارات', nameEn: 'UAE Dirham', sym: 'AED' },
  aed: { nameFa: 'درهم امارات', nameEn: 'UAE Dirham', sym: 'AED' },
  TRY_IRR_FREE: { nameFa: 'لیر ترکیه', nameEn: 'Turkish Lira', sym: 'TRY' },
  try: { nameFa: 'لیر ترکیه', nameEn: 'Turkish Lira', sym: 'TRY' },
  CAD_IRR_FREE: { nameFa: 'دلار کانادا', nameEn: 'Canadian Dollar', sym: 'CAD' },
  cad: { nameFa: 'دلار کانادا', nameEn: 'Canadian Dollar', sym: 'CAD' },
  CHF_IRR_FREE: { nameFa: 'فرانک سوئیس', nameEn: 'Swiss Franc', sym: 'CHF' },
  chf: { nameFa: 'فرانک سوئیس', nameEn: 'Swiss Franc', sym: 'CHF' },
  CNY_IRR_FREE: { nameFa: 'یوان چین', nameEn: 'Chinese Yuan', sym: 'CNY' },
  cny: { nameFa: 'یوان چین', nameEn: 'Chinese Yuan', sym: 'CNY' },
  JPY_IRR_FREE: { nameFa: 'ین ژاپن', nameEn: 'Japanese Yen', sym: 'JPY' },
  jpy: { nameFa: 'ین ژاپن', nameEn: 'Japanese Yen', sym: 'JPY' },
  IQD_IRR_FREE: { nameFa: 'دینار عراق', nameEn: 'Iraqi Dinar', sym: 'IQD' },
  iqd: { nameFa: 'دینار عراق', nameEn: 'Iraqi Dinar', sym: 'IQD' },
  AUD_IRR_FREE: { nameFa: 'دلار استرالیا', nameEn: 'Australian Dollar', sym: 'AUD' },
  aud: { nameFa: 'دلار استرالیا', nameEn: 'Australian Dollar', sym: 'AUD' },
  SGD_IRR_FREE: { nameFa: 'دلار سنگاپور', nameEn: 'Singapore Dollar', sym: 'SGD' },
  sgd: { nameFa: 'دلار سنگاپور', nameEn: 'Singapore Dollar', sym: 'SGD' },
  NZD_IRR_FREE: { nameFa: 'دلار نیوزیلند', nameEn: 'New Zealand Dollar', sym: 'NZD' },
  nzd: { nameFa: 'دلار نیوزیلند', nameEn: 'New Zealand Dollar', sym: 'NZD' },
  HKD_IRR_FREE: { nameFa: 'دلار هنگ‌کنگ', nameEn: 'Hong Kong Dollar', sym: 'HKD' },
  hkd: { nameFa: 'دلار هنگ‌کنگ', nameEn: 'Hong Kong Dollar', sym: 'HKD' },
  AFN_IRR_FREE: { nameFa: 'افغانی', nameEn: 'Afghan Afghani', sym: 'AFN' },
  afn: { nameFa: 'افغانی', nameEn: 'Afghan Afghani', sym: 'AFN' },
  PKR_IRR_FREE: { nameFa: 'روپیه پاکستان', nameEn: 'Pakistani Rupee', sym: 'PKR' },
  pkr: { nameFa: 'روپیه پاکستان', nameEn: 'Pakistani Rupee', sym: 'PKR' },
  RUB_IRR_FREE: { nameFa: 'روبل روسیه', nameEn: 'Russian Ruble', sym: 'RUB' },
  rub: { nameFa: 'روبل روسیه', nameEn: 'Russian Ruble', sym: 'RUB' },
  INR_IRR_FREE: { nameFa: 'روپیه هند', nameEn: 'Indian Rupee', sym: 'INR' },
  inr: { nameFa: 'روپیه هند', nameEn: 'Indian Rupee', sym: 'INR' },
  SAR_IRR_FREE: { nameFa: 'ریال عربستان', nameEn: 'Saudi Riyal', sym: 'SAR' },
  sar: { nameFa: 'ریال عربستان', nameEn: 'Saudi Riyal', sym: 'SAR' },
  QAR_IRR_FREE: { nameFa: 'ریال قطر', nameEn: 'Qatari Riyal', sym: 'QAR' },
  qar: { nameFa: 'ریال قطر', nameEn: 'Qatari Riyal', sym: 'QAR' },
  BHD_IRR_FREE: { nameFa: 'دینار بحرین', nameEn: 'Bahraini Dinar', sym: 'BHD' },
  bhd: { nameFa: 'دینار بحرین', nameEn: 'Bahraini Dinar', sym: 'BHD' },
  AZN_IRR_FREE: { nameFa: 'منات آذربایجان', nameEn: 'Azerbaijani Manat', sym: 'AZN' },
  azn: { nameFa: 'منات آذربایجان', nameEn: 'Azerbaijani Manat', sym: 'AZN' },
  OMR_IRR_FREE: { nameFa: 'ریال عمان', nameEn: 'Omani Rial', sym: 'OMR' },
  omr: { nameFa: 'ریال عمان', nameEn: 'Omani Rial', sym: 'OMR' },
  KWD_IRR_FREE: { nameFa: 'دینار کویت', nameEn: 'Kuwaiti Dinar', sym: 'KWD' },
  kwd: { nameFa: 'دینار کویت', nameEn: 'Kuwaiti Dinar', sym: 'KWD' },
  NOK_IRR_FREE: { nameFa: 'کرون نروژ', nameEn: 'Norwegian Krone', sym: 'NOK' },
  nok: { nameFa: 'کرون نروژ', nameEn: 'Norwegian Krone', sym: 'NOK' },
  sek: { nameFa: 'کرون سوئد', nameEn: 'Swedish Krona', sym: 'SEK' },
  dkk: { nameFa: 'کرون دانمارک', nameEn: 'Danish Krone', sym: 'DKK' },
  myr: { nameFa: 'رینگیت مالزی', nameEn: 'Malaysian Ringgit', sym: 'MYR' },
  thb: { nameFa: 'بات تایلند', nameEn: 'Thai Baht', sym: 'THB' },
  amd: { nameFa: 'درام ارمنستان', nameEn: 'Armenian Dram', sym: 'AMD' },
  gel: { nameFa: 'لاری گرجستان', nameEn: 'Georgian Lari', sym: 'GEL' },

  // === طلا و آبشده (۱۱ دارایی دارای تاریخچه + کلیدهای داخلی) ===
  GOLD_18K_IRR: { nameFa: 'طلای ۱۸ عیار', nameEn: 'Gold 18K', sym: '18K' },
  gold18: { nameFa: 'طلای ۱۸ عیار', nameEn: 'Gold 18K', sym: '18K' },
  GOLD_24K_IRR: { nameFa: 'طلای ۲۴ عیار', nameEn: 'Gold 24K', sym: '24K' },
  gold24: { nameFa: 'طلای ۲۴ عیار', nameEn: 'Gold 24K', sym: '24K' },
  GOLD_USED_IRR: { nameFa: 'طلای دست دوم', nameEn: 'Used Gold', sym: 'USEDGOLD' },
  gold_used: { nameFa: 'طلای دست دوم', nameEn: 'Used Gold', sym: 'USEDGOLD' },
  GOLD_MESGHAL_IRR: { nameFa: 'مثقال طلا', nameEn: 'Gold Mesghal', sym: 'MESGHAL' },
  mesghal: { nameFa: 'مثقال طلا', nameEn: 'Gold Mesghal', sym: 'MESGHAL' },
  gram: { nameFa: 'مثقال طلا', nameEn: 'Gold Mesghal', sym: 'MESGHAL' },
  GOLD_MELTED_WHOLESALE: { nameFa: 'آب‌شده بنکداری', nameEn: 'Abshode Wholesale', sym: 'MELTED-W' },
  GOLD_17: { nameFa: 'مثقال بدون حباب', nameEn: 'Mesghal Global Gold', sym: '17K' },
  GOLD_FUTURES: { nameFa: 'آب‌شده نقدی', nameEn: 'Gold Futures', sym: 'MELTED-C' },
  GOLD_WORLD_FUTURES: { nameFa: 'آب‌شده کمتر از کیلو', nameEn: 'Gold Under Kilo', sym: 'MELTED-UK' },
  GOLD_18K_740_IRR: { nameFa: 'طلای ۱۸ عیار ۷۴۰', nameEn: 'Gold 18K 740', sym: '18K740' },
  GOLD_17_COIN: { nameFa: 'مثقال بر مبنای سکه', nameEn: 'Mesghal Coin Basis', sym: 'MESGHAL-C' },
  GOLD_MELTED_TRANSFER: { nameFa: 'آب‌شده معاملاتی', nameEn: 'Abshode Trading', sym: 'MELTED-T' },

  // === سکه‌ها (۱۰ دارایی دارای تاریخچه + کلیدهای داخلی) ===
  COIN_EMAMI_IRR: { nameFa: 'سکه امامی', nameEn: 'Emami Coin', sym: 'EMAMI' },
  coin: { nameFa: 'سکه امامی', nameEn: 'Emami Coin', sym: 'EMAMI' },
  emami: { nameFa: 'سکه امامی', nameEn: 'Emami Coin', sym: 'EMAMI' },
  COIN_BAHAR_IRR: { nameFa: 'سکه بهار آزادی', nameEn: 'Bahar Azadi Coin', sym: 'BAHAR' },
  bahar: { nameFa: 'سکه بهار آزادی', nameEn: 'Bahar Azadi Coin', sym: 'BAHAR' },
  COIN_HALF_IRR: { nameFa: 'نیم‌سکه', nameEn: 'Half Coin', sym: 'HALF' },
  half: { nameFa: 'نیم‌سکه', nameEn: 'Half Coin', sym: 'HALF' },
  halfcoin: { nameFa: 'نیم‌سکه', nameEn: 'Half Coin', sym: 'HALF' },
  COIN_QUARTER_IRR: { nameFa: 'ربع‌سکه', nameEn: 'Quarter Coin', sym: 'QUARTER' },
  quarter: { nameFa: 'ربع‌سکه', nameEn: 'Quarter Coin', sym: 'QUARTER' },
  quartercoin: { nameFa: 'ربع‌سکه', nameEn: 'Quarter Coin', sym: 'QUARTER' },
  COIN_GRAMI_IRR: { nameFa: 'سکه گرمی', nameEn: 'One Gram Coin', sym: 'GRAMCOIN' },
  grami: { nameFa: 'سکه گرمی', nameEn: 'One Gram Coin', sym: 'GRAMCOIN' },
  gramcoin: { nameFa: 'سکه گرمی', nameEn: 'One Gram Coin', sym: 'GRAMCOIN' },
  COIN_EMAMI_RETAIL_IRR: { nameFa: 'سکه امامی تک‌فروشی', nameEn: 'Emami Retail Coin', sym: 'EMAMI-R' },
  COIN_BAHAR_RETAIL_IRR: { nameFa: 'سکه بهار آزادی تک‌فروشی', nameEn: 'Bahar Retail Coin', sym: 'BAHAR-R' },
  COIN_HALF_RETAIL_IRR: { nameFa: 'نیم‌سکه تک‌فروشی', nameEn: 'Half Retail Coin', sym: 'HALF-R' },
  COIN_QUARTER_RETAIL_IRR: { nameFa: 'ربع‌سکه تک‌فروشی', nameEn: 'Quarter Retail Coin', sym: 'QUARTER-R' },
  COIN_GRAMI_RETAIL_IRR: { nameFa: 'سکه گرمی تک‌فروشی', nameEn: 'Gram Retail Coin', sym: 'GRAM-R' },

  // === فلزات گران‌بها (۵ دارایی دارای تاریخچه) ===
  XAU_USD: { nameFa: 'انس طلا', nameEn: 'Gold', sym: 'XAU' },
  xau: { nameFa: 'انس طلا', nameEn: 'Gold', sym: 'XAU' },
  SILVER: { nameFa: 'انس نقره', nameEn: 'Silver', sym: 'XAG' },
  silver: { nameFa: 'انس نقره', nameEn: 'Silver', sym: 'XAG' },
  SILVER_999_IRR: { nameFa: 'نقره ۹۹۹', nameEn: 'Silver 999', sym: 'AG999' },
  silver999: { nameFa: 'نقره ۹۹۹', nameEn: 'Silver 999', sym: 'AG999' },
  PLATINUM: { nameFa: 'انس پلاتین', nameEn: 'Platinum', sym: 'XPT' },
  platinum: { nameFa: 'انس پلاتین', nameEn: 'Platinum', sym: 'XPT' },
  PALLADIUM: { nameFa: 'انس پالادیوم', nameEn: 'Palladium', sym: 'XPD' },
  palladium: { nameFa: 'انس پالادیوم', nameEn: 'Palladium', sym: 'XPD' },

  // === انرژی (۶ دارایی دارای تاریخچه + نفت/گاز واقعی Tabloo) ===
  BRENT_USD: { nameFa: 'نفت برنت', nameEn: 'Brent Crude Oil', sym: 'BRENT' },
  brent: { nameFa: 'نفت برنت', nameEn: 'Brent Crude Oil', sym: 'BRENT' },
  OIL: { nameFa: 'نفت خام', nameEn: 'Crude Oil', sym: 'OIL' },
  wti: { nameFa: 'نفت خام', nameEn: 'Crude Oil', sym: 'OIL' },
  ENERGY_NATURAL_GAS: { nameFa: 'گاز طبیعی', nameEn: 'Natural Gas', sym: 'NG' },
  OPEC_BASKET_USD: { nameFa: 'سبد نفتی اوپک', nameEn: 'OPEC Basket', sym: 'OPEC' },
  ENERGY_GASOLINE_RBOB: { nameFa: 'بنزین RBOB', nameEn: 'Gasoline RBOB', sym: 'RBOB' },
  COMMODITY_SOYBEAN_OIL: { nameFa: 'روغن سویا', nameEn: 'Soybean Oil', sym: 'SBO' },
  // نفت و گاز اضافی واقعی از Tabloo (بدون تاریخچه بلندمدت اما دارای قیمت لحظه‌ای)
  AZERI_LIGHT: { nameFa: 'نفت سبک آذربایجان', nameEn: 'Azeri Light Crude', sym: 'AZERI' },
  DME_OMAN: { nameFa: 'نفت عمان (DME)', nameEn: 'Oman Crude Oil (DME)', sym: 'OMAN-OIL' },
  LOUISIANA_LIGHT_OIL: { nameFa: 'نفت سبک لوئیزیانا', nameEn: 'Louisiana Light Sweet', sym: 'LLS' },
  URALS: { nameFa: 'نفت اورالز', nameEn: 'Urals Crude Oil', sym: 'URALS' },
  CENTRAL_ALBERTA: { nameFa: 'نفت آلبرتای مرکزی', nameEn: 'Central Alberta Crude', sym: 'CAB' },
  COKING_COAL: { nameFa: 'زغال‌سنگ کک', nameEn: 'Coking Coal', sym: 'COAL' },
  NAPHTHA: { nameFa: 'نفتا', nameEn: 'Naphtha', sym: 'NAPHTHA' },
  PROPANE: { nameFa: 'پروپان', nameEn: 'Propane', sym: 'PROPANE' },
  METHANOL: { nameFa: 'متانول', nameEn: 'Methanol', sym: 'METHANOL' },

  // === کالاها و فلزات صنعتی (۲۸ دارایی دارای تاریخچه) ===
  COMMODITY_LONDON_COFFEE: { nameFa: 'قهوه لندن، روبوستا', nameEn: 'London Robusta Coffee', sym: 'COFFEE-ROB' },
  COMMODITY_US_COFFEE_C: { nameFa: 'قهوه آمریکا، عربیکا', nameEn: 'US Coffee C', sym: 'COFFEE-ARA' },
  COMMODITY_LONDON_COCOA: { nameFa: 'کاکائو لندن', nameEn: 'London Cocoa', sym: 'COCOA-LDN' },
  COMMODITY_US_COCOA: { nameFa: 'کاکائو آمریکا', nameEn: 'US Cocoa', sym: 'COCOA-US' },
  COMMODITY_US_SUGAR_NO11: { nameFa: 'شکر آمریکا شماره ۱۱', nameEn: 'US Sugar No.11', sym: 'SUGAR-US' },
  COMMODITY_CORN: { nameFa: 'ذرت', nameEn: 'Corn', sym: 'CORN' },
  COMMODITY_LONDON_WHEAT: { nameFa: 'گندم لندن', nameEn: 'London Wheat', sym: 'WHEAT-LDN' },
  COMMODITY_US_WHEAT: { nameFa: 'گندم آمریکا', nameEn: 'US Wheat', sym: 'WHEAT-US' },
  COMMODITY_ROUGH_RICE: { nameFa: 'برنج', nameEn: 'Rough Rice', sym: 'RICE' },
  COMMODITY_SOYBEANS: { nameFa: 'سویا', nameEn: 'Soybeans', sym: 'SOY' },
  COMMODITY_COTTON: { nameFa: 'پنبه', nameEn: 'Cotton', sym: 'COTTON' },
  COMMODITY_BARLEY: { nameFa: 'جو', nameEn: 'Barley', sym: 'BARLEY' },
  COMMODITY_OATS: { nameFa: 'جو دوسر', nameEn: 'Oats', sym: 'OATS' },
  COMMODITY_TEA: { nameFa: 'چای', nameEn: 'Tea', sym: 'TEA' },
  COMMODITY_SOYBEAN_MEAL: { nameFa: 'کنجاله سویا', nameEn: 'Soybean Meal', sym: 'SOYMEAL' },
  COMMODITY_LUMBER: { nameFa: 'چوب', nameEn: 'Lumber', sym: 'LUMBER' },
  COMMODITY_LIVE_CATTLE: { nameFa: 'دام زنده', nameEn: 'Live Cattle', sym: 'LIVECATTLE' },
  COMMODITY_FEED_CATTLE: { nameFa: 'دام پرواری', nameEn: 'Feeder Cattle', sym: 'FEEDCATTLE' },
  COMMODITY_LONDON_SUGAR: { nameFa: 'شکر لندن', nameEn: 'London Sugar', sym: 'SUGAR-LDN' },
  COMMODITY_ORANGE_JUICE: { nameFa: 'آب پرتقال', nameEn: 'Orange Juice', sym: 'OJ' },
  ALUMINIUM: { nameFa: 'آلومینیوم', nameEn: 'Aluminium', sym: 'AL' },
  BASE_GLOBAL_COPPER2: { nameFa: 'مس', nameEn: 'Copper', sym: 'CU' },
  BASE_GLOBAL_IRON_ORE: { nameFa: 'سنگ آهن', nameEn: 'Iron Ore', sym: 'IRONORE' },
  BASE_GLOBAL_NICKEL: { nameFa: 'نیکل', nameEn: 'Nickel', sym: 'NI' },
  BASE_GLOBAL_ZINC: { nameFa: 'روی', nameEn: 'Zinc', sym: 'ZN' },
  BASE_GLOBAL_LEAD: { nameFa: 'سرب', nameEn: 'Lead', sym: 'PB' },
  BASE_GLOBAL_TIN: { nameFa: 'قلع', nameEn: 'Tin', sym: 'SN' },
  BASE_US_STEEL_COIL: { nameFa: 'فولاد آمریکا', nameEn: 'US Steel Coil', sym: 'STEEL-US' },

  // === جفت‌ارزها و شاخص‌ها (۶ دارایی دارای تاریخچه + S&P500) ===
  sp500: { nameFa: 'شاخص S&P 500', nameEn: 'S&P 500 Index', sym: 'SPX' },
  DIFF_EUR_USD: { nameFa: 'یورو به دلار', nameEn: 'Euro / US Dollar', sym: 'EUR/USD' },
  DIFF_GBP_USD: { nameFa: 'پوند به دلار', nameEn: 'British Pound / US Dollar', sym: 'GBP/USD' },
  DIFF_USD_JPY: { nameFa: 'دلار به ین', nameEn: 'US Dollar / Japanese Yen', sym: 'USD/JPY' },
  DIFF_USD_CHF: { nameFa: 'دلار به فرانک سوئیس', nameEn: 'US Dollar / Swiss Franc', sym: 'USD/CHF' },
  DIFF_AUD_USD: { nameFa: 'دلار استرالیا به دلار', nameEn: 'Australian Dollar / US Dollar', sym: 'AUD/USD' },
  DIFF_USD_CAD: { nameFa: 'دلار به دلار کانادا', nameEn: 'US Dollar / Canadian Dollar', sym: 'USD/CAD' }
};

export function getCanonicalAssetEntry({ id = '', externalSymbol = '', symbol = '' } = {}) {
  const candidates = [
    String(externalSymbol || '').trim().toUpperCase(),
    String(id || '').replace(/^tb_/i, '').trim().toUpperCase(),
    String(id || '').trim().toLowerCase(),
    String(symbol || '').trim().toLowerCase(),
    String(symbol || '').trim().toUpperCase()
  ];
  for (const k of candidates) {
    if (k && CANONICAL_ASSET_NAMES[k]) return CANONICAL_ASSET_NAMES[k];
  }
  return null;
}

/**
 * تشخیص دقیق نمادهای «حباب» سکه (بدون حذف غلط نمادهایی مثل «مثقال / بدون حباب»)
 */
export function isTablooBubbleSymbol(raw) {
  const sym = String(raw?.symbol || raw?.id || '').trim().toUpperCase();
  const nfa = String(raw?.name_fa || raw?.nameFa || '').replace(/[\u200c\s]+/g, ' ').trim();
  const nen = String(raw?.name_en || raw?.nameEn || '').toLowerCase();
  if (/(^|_)BUBBLE(_|$)|HOBAB/.test(sym)) return true;
  if (/بدون\s*حباب|no\s*bubble|ex[- ]?bubble|without\s*bubble/i.test(`${nfa} ${nen}`)) return false;
  if (nfa.includes('حباب') || /\bbubble\b/.test(nen)) return true;
  return false;
}

/**
 * تشخیص نام‌های خام/فنی/نامناسب (مثل BASE_GLOBAL_TIN، COMMODITY_CORN یا تکرار کد ارز در name_en)
 */
export function isTechnicalAssetName(name, code = '', { isEnglish = false } = {}) {
  const val = String(name || '').trim();
  if (!val) return true;
  const normCode = String(code || '').trim().toUpperCase();
  const normValUpper = val.toUpperCase();
  if (normCode && (normValUpper === normCode || normValUpper === normCode.replace(/_/g, ' '))) {
    return true;
  }
  if (!isEnglish && FX_PAIR_SLASH_RE.test(normValUpper)) {
    return true;
  }
  if (isEnglish && /^[A-Z0-9]{2,5}$/.test(val)) {
    return true;
  }
  return TECHNICAL_ID_RE.test(val) && val.includes('_');
}

function humanizeCodeFallback(rawCode) {
  const cleaned = String(rawCode || '')
    .replace(/^(COMMODITY|BASE_GLOBAL|BASE_US|ENERGY|DIFF)_/i, '')
    .replace(/_(IRR|USD|FREE)$/i, '')
    .replace(/_/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned
    .toLowerCase()
    .replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

/**
 * تولید نام استاندارد فارسی و انگلیسی و نماد کوتاه یکتا با احترام کامل به نام‌های سفارشی‌شده توسط مدیر
 */
export function resolveCanonicalAssetNames({
  id = '',
  externalSymbol = '',
  symbol = '',
  rawNameFa = '',
  rawNameEn = '',
  existingNameFa = '',
  existingNameEn = '',
  existingMeta = null
} = {}) {
  const canonical = getCanonicalAssetEntry({ id, externalSymbol, symbol });

  const codeRef = externalSymbol || symbol || id;
  const customizedFa = Boolean(existingMeta?.nameFaCustomized || existingMeta?.nameCustomized);
  const customizedEn = Boolean(existingMeta?.nameEnCustomized || existingMeta?.nameCustomized);

  let nameFa = String(existingNameFa || '').trim();
  if (!customizedFa && (!nameFa || isTechnicalAssetName(nameFa, codeRef, { isEnglish: false }))) {
    if (canonical?.nameFa) {
      nameFa = canonical.nameFa;
    } else if (rawNameFa && !isTechnicalAssetName(rawNameFa, codeRef, { isEnglish: false })) {
      nameFa = String(rawNameFa).trim();
    } else if (canonical?.nameEn) {
      nameFa = canonical.nameEn;
    } else if (rawNameEn && !isTechnicalAssetName(rawNameEn, codeRef, { isEnglish: true })) {
      nameFa = String(rawNameEn).trim();
    } else {
      nameFa = humanizeCodeFallback(codeRef) || String(codeRef).trim();
    }
  }
  if (!customizedFa) {
    nameFa = stripMarketSuffix(nameFa);
  }

  let nameEn = String(existingNameEn || '').trim();
  if (!customizedEn && (!nameEn || isTechnicalAssetName(nameEn, codeRef, { isEnglish: true }))) {
    if (canonical?.nameEn) {
      nameEn = canonical.nameEn;
    } else if (rawNameEn && !isTechnicalAssetName(rawNameEn, codeRef, { isEnglish: true })) {
      nameEn = String(rawNameEn).trim();
    } else {
      nameEn = humanizeCodeFallback(codeRef) || String(codeRef).trim();
    }
  }

  if (!customizedFa && canonical?.nameFa && (externalSymbol === 'COMMODITY_LONDON_WHEAT' || externalSymbol === 'COMMODITY_US_WHEAT')) {
    nameFa = canonical.nameFa;
  }

  const resolvedSym = canonical?.sym || String(symbol || externalSymbol || id).trim();

  return { nameFa, nameEn, symbol: resolvedSym };
}
