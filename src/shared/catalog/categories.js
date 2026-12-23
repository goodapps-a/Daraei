// هفت دسته‌بندی اصلی و رسمی دارایی‌های مالِت (مستقل از دسته‌بندی منابع خارجی)
import { isExcludedTablooCrypto } from '../providers/tabloo.js';

export const MALET_CATEGORIES = [
  { id: 'currency', slug: 'currency', nameFa: 'ارز', nameEn: 'Currencies', sortOrder: 1, iconKey: 'cat_currency' },
  { id: 'crypto', slug: 'crypto', nameFa: 'ارز دیجیتال', nameEn: 'Cryptocurrencies', sortOrder: 2, iconKey: 'cat_crypto' },
  { id: 'gold_coin', slug: 'gold_coin', nameFa: 'طلا و سکه', nameEn: 'Gold & Coins', sortOrder: 3, iconKey: 'cat_gold_coin' },
  { id: 'metal', slug: 'metal', nameFa: 'فلز', nameEn: 'Metals', sortOrder: 4, iconKey: 'cat_metal' },
  { id: 'energy', slug: 'energy', nameFa: 'انرژی', nameEn: 'Energy', sortOrder: 5, iconKey: 'cat_energy' },
  { id: 'index', slug: 'index', nameFa: 'شاخص', nameEn: 'Indices', sortOrder: 6, iconKey: 'cat_index' },
  { id: 'other', slug: 'other', nameFa: 'متفرقه', nameEn: 'Other', sortOrder: 7, iconKey: 'cat_other' }
];

export const MALET_CATEGORY_IDS = new Set(MALET_CATEGORIES.map((c) => c.id));
export const MALET_CATEGORY_MAP = Object.fromEntries(MALET_CATEGORIES.map((c) => [c.id, c]));

export function normalizeCategoryFilter(cat) {
  const c = String(cat || '').trim().toLowerCase();
  if (!c || c === 'all') return 'all';
  if (c === 'gold' || c === 'coin' || c === 'gold_coin') return 'gold_coin';
  if (c === 'global') return 'index';
  if (c === 'precious_metal') return 'metal';
  if (MALET_CATEGORY_IDS.has(c)) return c;
  return 'all';
}

export const ASSET_STATUSES = new Set([
  'active',
  'inactive',
  'no_price',
  'no_history',
  'unavailable',
  'error'
]);

export const CATEGORY_FALLBACK_SVG = {
  currency: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v10M9.5 9.5c0-1.1 1.1-2 2.5-2s2.5.9 2.5 2-1.1 2-2.5 2-2.5.9-2.5 2 1.1 2 2.5 2 2.5-.9 2.5-2"/></svg>',
  crypto: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 21 7 21 17 12 22 3 17 3 7 12 2"/><path d="M12 22V12M21 7l-9 5-9-5"/></svg>',
  gold_coin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="4"/></svg>',
  metal: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 17l3-10h10l3 10H4z"/><path d="M8 7l1.5 10M16 7l-1.5 10"/></svg>',
  energy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2L4 14h7l-1 8 10-12h-7l1-8z"/></svg>',
  index: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17l6-6 4 4 8-8"/><path d="M17 7h4v4"/></svg>',
  other: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>'
};

// شناسه‌ها و کدهای قطعی فلزات صنعتی و گرانبها در بخش commodity/precious_metal منابع TGJU/Tabloo
const INDUSTRIAL_METAL_SYMBOL_EXACT = new Set([
  'COPPER', 'ALUMINUM', 'ALUMINIUM', 'ZINC', 'NICKEL', 'LEAD', 'TIN',
  'IRON', 'IRON_ORE', 'STEEL', 'REBAR', 'BILLET', 'HRC', 'CRC', 'SCRAP',
  'PLATINUM', 'PALLADIUM', 'RHODIUM', 'SILVER', 'COBALT', 'LITHIUM',
  'MOLYBDENUM', 'MAGNESIUM', 'TITANIUM', 'CHROME', 'CHROMIUM', 'TUNGSTEN',
  'BRASS', 'BRONZE', 'INDIUM', 'GALLIUM', 'GERMANIUM', 'ANTIMONY', 'BISMUTH',
  'URANIUM', 'RUTHENIUM', 'IRIDIUM', 'OSMIUM', 'RHENIUM', 'VANADIUM', 'MANGANESE',
  'SILICON', 'FERROCHROME', 'FERROSILICON', 'FERROMANGANESE', 'ZINC_LME', 'COPPER_LME',
  'ALUMINUM_LME', 'NICKEL_LME', 'LEAD_LME', 'TIN_LME'
]);

const INDUSTRIAL_METAL_SYMBOL_TOKENS = [
  'COPPER', 'ALUMIN', 'ZINC', 'NICKEL', 'LEAD', 'TIN', 'IRON', 'STEEL',
  'REBAR', 'BILLET', 'PLATIN', 'PALLAD', 'RHODIUM', 'SILVER', 'COBALT',
  'LITHIUM', 'MOLYBD', 'TITAN', 'CHROM', 'TUNGST', 'MAGNES', 'URANIUM',
  'VANAD', 'MANGAN', 'FERRO', 'BRASS', 'BRONZE', 'SCRAP', 'BASE_METAL',
  'IND_METAL', 'METAL', 'LME', 'HRC', 'CRC', 'WIRE_ROD', 'GALVANIZED', 'SLAB',
  'BEAM', 'PIPE', 'PROFILE', 'SPONGE_IRON', 'PELLET', 'CONCENTRATE'
];

const NON_METAL_COMMODITY_TOKENS = [
  'WHEAT', 'CORN', 'SOY', 'SUGAR', 'COFFEE', 'COCOA', 'COTTON', 'RICE',
  'BARLEY', 'OAT', 'RUBBER', 'TIMBER', 'LUMBER', 'ORANGE', 'MILK', 'CHEESE',
  'BUTTER', 'BEEF', 'CATTLE', 'HOG', 'PORK', 'POULTRY', 'WOOL', 'PALM',
  'CANOLA', 'RAPESEED', 'SUNFLOWER', 'BEAN', 'POTATO', 'TEA', 'FEEDER',
  'LIVE_CATTLE', 'LEAN_HOG', 'PORK_BELLY', 'CHICKEN', 'EGG', 'SALMON',
  'UREA', 'ETHANOL', 'METHANOL', 'PLASTIC', 'POLY', 'PVC', 'PET_', 'RESIN',
  'PAPER', 'PULP', 'CEMENT', 'BITUMEN', 'SULFUR', 'AMMONIA', 'CARBON', 'EMISSION'
];

const ENERGY_SYMBOL_TOKENS = [
  'OIL', 'BRENT', 'WTI', 'CRUDE', 'GASOLINE', 'DIESEL', 'NATURAL_GAS',
  'NAT_GAS', 'NGAS', 'HEATING_OIL', 'PROPANE', 'COAL', 'ELECTRICITY',
  'LNG', 'LPG', 'JET_FUEL', 'FUEL_OIL', 'NAPHTHA', 'KEROSENE', 'GASOIL',
  'MAUT', 'OPAL', 'OPEC', 'URALS', 'DUBAI_CRUDE', 'ENERGY', 'POWER', 'PETROL'
];

const COIN_BUBBLE_TOKENS = ['BUBBLE', 'EMAMI', 'BAHAR', 'AZADI', 'HALF', 'QUARTER', 'GRAMI', 'COIN', 'SEKEH'];
const GOLD_TOKENS = ['GOLD', 'MESGHAL', 'MITHQAL', 'XAU', 'ONS', 'OUNCE_GOLD', 'ABSHODEH', 'MELTED'];

// نگاشت قطعی برای حفظ دسته‌بندی صحیح دارایی‌های داخلی فعلی بدون تغییر شناسه
export function mapLegacyCategoryToMalet(legacyCat, assetId = '') {
  const id = String(assetId || '').toLowerCase();
  if (id === 'usdt') return 'currency';
  if (id === 'silver999' || id === 'silver') return 'metal';
  if (id === 'sp500') return 'index';
  const cat = String(legacyCat || '').toLowerCase();
  if (cat === 'currency') return 'currency';
  if (cat === 'gold' || cat === 'coin' || cat === 'gold_coin') return 'gold_coin';
  if (cat === 'metal' || cat === 'precious_metal') return 'metal';
  if (cat === 'energy') return 'energy';
  if (cat === 'index') return 'index';
  if (cat === 'crypto') return 'crypto';
  return 'other';
}

/**
 * طبقه‌بندی ساختاریافته نمادهای واقعی Tabloo مطابق قواعد هفت‌گانه مالِت
 * اولویت تصمیم‌گیری: دسته منبع و شناسه/توکن ساختاری نماد (نه صرفاً شباهت متنی نام فارسی)
 */
export function classifyTablooSymbol(raw) {
  const symbol = String(raw?.symbol || raw?.id || '').trim().toUpperCase();
  const srcCat = String(raw?.category || '').trim().toLowerCase();
  const nameEn = String(raw?.name_en || '').trim().toUpperCase();
  const nameFa = String(raw?.name_fa || '').trim();

  // قانون قطعی: تمام رمزارزهای Tabloo (حتی در صورت برچسب اشتباه other) باید از Import حذف شوند
  if (isExcludedTablooCrypto(symbol, srcCat)) {
    return { categoryId: 'crypto', excludedCrypto: true, needsReview: false, reason: 'tabloo_crypto_excluded' };
  }

  if (srcCat === 'currency') {
    return { categoryId: 'currency', excludedCrypto: false, needsReview: false, reason: 'source_currency' };
  }

  if (srcCat === 'gold') {
    // در صورت وجود نماد نقره داخل دسته gold در منبع، آن را به فلز منتقل و علامت‌گذاری کن
    if (/^SILVER\b|^XAG\b|_SILVER_/.test(symbol) && !/GOLD/.test(symbol)) {
      return { categoryId: 'metal', excludedCrypto: false, needsReview: true, reason: 'silver_reclassified_from_gold' };
    }
    return { categoryId: 'gold_coin', excludedCrypto: false, needsReview: false, reason: 'source_gold' };
  }

  if (srcCat === 'coin') {
    return { categoryId: 'gold_coin', excludedCrypto: false, needsReview: false, reason: 'source_coin' };
  }

  if (srcCat === 'precious_metal') {
    // انس طلا (XAU_USD) طبق قواعد مالِت در دسته «طلا و سکه» قرار می‌گیرد؛ نقره/پلاتین/پالادیوم در «فلز»
    if (/^XAU(_|$)|^GOLD(_|$)/.test(symbol)) {
      return { categoryId: 'gold_coin', excludedCrypto: false, needsReview: false, reason: 'gold_ounce_from_precious_metal' };
    }
    return { categoryId: 'metal', excludedCrypto: false, needsReview: false, reason: 'source_precious_metal' };
  }

  if (srcCat === 'energy') {
    if (/^COMMODITY_SOYBEAN_OIL\b|SOYBEAN_OIL|PALM_OIL|SUNFLOWER_OIL|CORN_OIL|RAPESEED_OIL|CANOLA_OIL|OLIVE_OIL/.test(symbol)) {
      return { categoryId: 'other', excludedCrypto: false, needsReview: false, reason: 'agricultural_oil_reclassified' };
    }
    return { categoryId: 'energy', excludedCrypto: false, needsReview: false, reason: 'source_energy' };
  }

  if (srcCat === 'index') {
    return { categoryId: 'index', excludedCrypto: false, needsReview: false, reason: 'source_index' };
  }

  if (srcCat === 'commodity') {
    const codeForMatch = symbol.replace(/[^A-Z0-9_]/g, '_');
    const enForMatch = nameEn.replace(/[^A-Z0-9]+/g, '_');

    // رد کردن کالاهای کشاورزی/غذایی/پلیمری پیش از بررسی توکن‌های کوتاه مثل TIN یا LEAD
    const isNonMetal = NON_METAL_COMMODITY_TOKENS.some((tok) => {
      if (tok.endsWith('_')) return codeForMatch.startsWith(tok) || codeForMatch.includes('_' + tok);
      return new RegExp(`(^|_)${tok}(_|$)`).test(codeForMatch) || new RegExp(`(^|_)${tok}(_|$)`).test(enForMatch);
    });
    if (isNonMetal) {
      return { categoryId: 'other', excludedCrypto: false, needsReview: false, reason: 'non_metal_commodity' };
    }

    // بررسی حامل‌های انرژی در داخل commodity
    const isEnergy = ENERGY_SYMBOL_TOKENS.some((tok) =>
      new RegExp(`(^|_)${tok}(_|$)`).test(codeForMatch) || new RegExp(`(^|_)${tok}(_|$)`).test(enForMatch)
    );
    if (isEnergy) {
      return { categoryId: 'energy', excludedCrypto: false, needsReview: true, reason: 'energy_reclassified_from_commodity' };
    }

    // بررسی دقیق شناسه و کد فلزات صنعتی
    if (INDUSTRIAL_METAL_SYMBOL_EXACT.has(codeForMatch)) {
      return { categoryId: 'metal', excludedCrypto: false, needsReview: false, reason: 'exact_industrial_metal_symbol' };
    }

    // بررسی توکن‌های مرزبندی‌شده روی نماد یا نام انگلیسی فنی
    const hasExactMetalToken = INDUSTRIAL_METAL_SYMBOL_TOKENS.some((tok) => {
      const re = tok.length <= 3
        ? new RegExp(`(^|_)${tok}(_|$)`)
        : new RegExp(`(^|_)${tok}`);
      return re.test(codeForMatch) || re.test(enForMatch);
    });

    // جلوگیری از خطای تشخیص مثلا "LEAD" به معنای غیرفلز یا "TIN" در کلمات دیگر
    if (hasExactMetalToken && !/\b(?:WHEAT|CORN|SOY|SUGAR|COFFEE|COCOA|COTTON|RICE|RUBBER|CATTLE|HOG)\b/.test(enForMatch)) {
      const ambiguous = nameEn === '' && codeForMatch.length <= 3;
      return {
        categoryId: 'metal',
        excludedCrypto: false,
        needsReview: ambiguous,
        reason: ambiguous ? 'metal_token_needs_review' : 'industrial_metal_symbol_match'
      };
    }

    // موارد طلای خام یا مبهم در commodity
    const isGoldLike = GOLD_TOKENS.some((tok) => new RegExp(`(^|_)${tok}(_|$)`).test(codeForMatch));
    if (isGoldLike) {
      return { categoryId: 'gold_coin', excludedCrypto: false, needsReview: true, reason: 'gold_reclassified_from_commodity' };
    }

    return {
      categoryId: 'other',
      excludedCrypto: false,
      needsReview: true,
      reason: 'commodity_unclassified_needs_review'
    };
  }

  // دسته other در Tabloo — فقط موارد کاملاً ساختاریافته را علامت‌گذاری کن تا مدیر بازبینی کند
  const upperSym = symbol.replace(/[^A-Z0-9_]/g, '_');
  const hasBubbleOrCoin =
    COIN_BUBBLE_TOKENS.some((tok) => new RegExp(`(^|_)${tok}(_|$)`).test(upperSym)) ||
    (nameFa.includes('حباب') && (nameFa.includes('سکه') || nameFa.includes('طلا') || nameFa.includes('آبشده')));
  if (hasBubbleOrCoin && (upperSym.includes('COIN') || upperSym.includes('GOLD') || upperSym.includes('BUBBLE'))) {
    return { categoryId: 'gold_coin', excludedCrypto: false, needsReview: true, reason: 'other_coin_bubble_needs_review' };
  }

  const looksLikeGold = /(^|_)GOLD(_|$)/.test(upperSym);
  const looksLikeMetal = /(^|_)(SILVER|PLATINUM|PALLADIUM|COPPER|ALUMINUM|STEEL|IRON|ZINC)(_|$)/.test(upperSym);
  const looksLikeEnergy = ENERGY_SYMBOL_TOKENS.some((tok) => new RegExp(`(^|_)${tok}(_|$)`).test(upperSym));
  const needsReview = looksLikeGold || looksLikeMetal || looksLikeEnergy;

  return {
    categoryId: 'other',
    excludedCrypto: false,
    needsReview,
    reason: needsReview ? 'other_ambiguous_needs_review' : 'source_other'
  };
}
