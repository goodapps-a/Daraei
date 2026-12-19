// ساخت کاتالوگ مرکزی مالِت، نگاشت نمادهای داخلی + Tabloo، اعتبارسنجی واحد/ارز مبنا و اعتبارسنجی OHLC
import { DOMESTIC_META, IRAN_MARKET_MAP, ALL_DOMESTIC_IDS } from '../market/constants.js';
import {
  TABLOO_SYNC_INTERVAL_SEC,
  TABLOO_PRIMARY_BASE_URL,
  TABLOO_MIRROR_BASE_URL,
  TABLOO_SOURCE_ID,
  TABLOO_HISTORY_SOURCE_TAG,
  normalizeAssetCurrencyAndUnit,
  parseTablooPriceRecord as rawParseTablooPriceRecord,
  validateTablooOhlcCandle
} from '../providers/tabloo.js';
import { classifyTablooSymbol, mapLegacyCategoryToMalet } from './categories.js';

export {
  TABLOO_SYNC_INTERVAL_SEC,
  TABLOO_PRIMARY_BASE_URL,
  TABLOO_MIRROR_BASE_URL,
  TABLOO_SOURCE_ID,
  TABLOO_HISTORY_SOURCE_TAG,
  normalizeAssetCurrencyAndUnit,
  validateTablooOhlcCandle
};

// نگاشت معکوس نماد رسمی TGJU/Tabloo به شناسه داخلی ثابت دارایی‌های فعلی مالِت (جلوگیری از ساخت دارایی تکراری)
export const CANONICAL_TABLOO_TO_INTERNAL_ID = Object.freeze(
  Object.fromEntries(
    Object.entries(IRAN_MARKET_MAP)
      .filter(([internalId]) => internalId !== 'usdt') // تتر هرگز نباید از Tabloo دریافت شود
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

export function parseTablooPriceRecord(item, opts = {}) {
  return rawParseTablooPriceRecord(item, {
    ...opts,
    resolveAssetId: opts.resolveAssetId || makeTablooInternalId
  });
}

// ساخت بذر کاتالوگ دارایی‌های داخلی موجود (۲۶ داخلی + تتر) با حفظ شناسه ثابت
export function buildExistingDomesticCatalogSeeds(nowSec = Math.floor(Date.now() / 1000)) {
  const out = [];

  // تتر: دسته ارز، منبع مستقل Wallex REST (هرگز از Tabloo دریافت نمی‌شود)
  out.push({
    id: 'usdt',
    externalId: 'USDT_TMN',
    symbol: 'USDT',
    nameFa: 'تتر',
    nameEn: 'Tether USD',
    categoryId: 'currency',
    sourceCategory: 'tether',
    baseCurrency: 'IRT',
    unit: 'toman',
    unitSize: 1,
    priceStatus: 'no_price',
    historyStatus: 'active',
    isActive: true,
    isPublic: true,
    icon: 'usdt',
    needsReview: false,
    primarySourceId: 'f_wallex',
    meta: { independentTether: true, excludeFromTabloo: true },
    mappings: [
      { apiSourceId: 'f_wallex', externalSymbol: 'USDTTMN', priority: 1, isPrimary: true, isEnabled: true, unit: 'toman', currency: 'IRT', unitSize: 1 },
      { apiSourceId: 'f_nerkhara', externalSymbol: 'usdt', priority: 2, isPrimary: false, isEnabled: true, unit: 'toman', currency: 'IRT', unitSize: 1 },
      { apiSourceId: 'f_nerkh', externalSymbol: 'USDT_IRR', priority: 3, isPrimary: false, isEnabled: true, unit: 'toman', currency: 'IRT', unitSize: 1 },
      { apiSourceId: 'f_tetherland', externalSymbol: 'USDT', priority: 4, isPrimary: false, isEnabled: true, unit: 'toman', currency: 'IRT', unitSize: 1 },
      { apiSourceId: 'f_bitpin', externalSymbol: 'USDT_IRT', priority: 5, isPrimary: false, isEnabled: true, unit: 'toman', currency: 'IRT', unitSize: 1 },
      { apiSourceId: 'f_wallex_depth', externalSymbol: 'USDTTMN', priority: 6, isPrimary: false, isEnabled: true, unit: 'toman', currency: 'IRT', unitSize: 1 }
    ],
    createdAt: nowSec,
    updatedAt: nowSec
  });

  for (const id of ALL_DOMESTIC_IDS) {
    const meta = DOMESTIC_META[id];
    const imEntry = IRAN_MARKET_MAP[id];
    const externalId = imEntry ? imEntry[0] : id.toUpperCase();
    const categoryId = mapLegacyCategoryToMalet(meta.cat, id);
    const mappings = [
      { apiSourceId: 'f_nerkhara', externalSymbol: id, priority: 1, isPrimary: true, isEnabled: true, unit: 'toman', currency: 'IRT', unitSize: 1 },
      { apiSourceId: 'f_bonbast', externalSymbol: id, priority: 2, isPrimary: false, isEnabled: true, unit: 'toman', currency: 'IRT', unitSize: 1 },
      { apiSourceId: 'f_nerkh', externalSymbol: externalId, priority: 3, isPrimary: false, isEnabled: true, unit: 'toman', currency: 'IRT', unitSize: 1 }
    ];
    if (imEntry) {
      mappings.push({ apiSourceId: 'f_tabloo', externalSymbol: externalId, priority: 4, isPrimary: false, isEnabled: true, unit: 'toman', currency: 'IRT', unitSize: 1 });
    }
    if (id === 'gold18' || id === 'usd') {
      mappings.push({ apiSourceId: 'f_persiantoolbox', externalSymbol: id, priority: 5, isPrimary: false, isEnabled: true, unit: 'toman', currency: 'IRT', unitSize: 1 });
    }
    mappings.push({ apiSourceId: 'f_nerkhsanj', externalSymbol: id, priority: 6, isPrimary: false, isEnabled: true, unit: 'toman', currency: 'IRT', unitSize: 1 });

    out.push({
      id,
      externalId,
      symbol: meta.sym,
      nameFa: meta.name,
      nameEn: meta.sym,
      categoryId,
      sourceCategory: meta.cat,
      baseCurrency: 'IRT',
      unit: id === 'silver999' || id === 'gold18' || id === 'gold24' ? 'gram' : (id === 'gram' ? 'mesghal' : 'unit'),
      unitSize: 1,
      priceStatus: 'no_price',
      historyStatus: 'active',
      isActive: true,
      isPublic: true,
      icon: id,
      needsReview: false,
      primarySourceId: 'f_nerkhara',
      meta: { existingDomestic: true, reclassifiedFromGold: id === 'silver999' },
      mappings,
      createdAt: nowSec,
      updatedAt: nowSec
    });
  }
  return out;
}

/**
 * پردازش و ادغام کاتالوگ واقعی symbols.json + latest-toman.json + history/index.json
 * خروجی: تمام نمادهای غیررمزارزی (با حذف قطعی رمزارزها) بدون ساخت دارایی تکراری
 */
export function buildTablooMergedCatalog({
  symbolsData = [],
  latestItemsMap = {},
  historyIndexMap = {},
  existingAssetsMap = {},
  nowSec = Math.floor(Date.now() / 1000)
} = {}) {
  const seenInternalIds = new Set();
  const assets = [];
  const excludedCrypto = [];
  const stats = {
    totalRaw: 0,
    excludedCryptoCount: 0,
    nonCryptoCount: 0,
    withPriceCount: 0,
    withoutPriceCount: 0,
    withHistoryCount: 0,
    withoutHistoryCount: 0,
    needsReviewCount: 0,
    byCategory: {}
  };

  for (const raw of (Array.isArray(symbolsData) ? symbolsData : [])) {
    if (!raw || typeof raw !== 'object') continue;
    stats.totalRaw++;
    const externalSymbol = String(raw.symbol || raw.id || '').trim().toUpperCase();
    if (!externalSymbol) continue;

    const classification = classifyTablooSymbol(raw);
    if (classification.excludedCrypto || externalSymbol === 'USDT_IRR') {
      stats.excludedCryptoCount++;
      excludedCrypto.push(externalSymbol);
      continue;
    }

    const internalId = makeTablooInternalId(externalSymbol);
    if (!internalId || seenInternalIds.has(internalId)) continue;
    seenInternalIds.add(internalId);

    const existing = existingAssetsMap[internalId] || null;
    const latestRec = latestItemsMap[externalSymbol] || null;
    const histRec = historyIndexMap[externalSymbol] || null;

    const hasPrice = Boolean(latestRec && Number(latestRec.price) > 0);
    const hasHistory = Boolean(histRec && Number(histRec.records ?? histRec.count ?? 0) > 0);
    const unitMeta = normalizeAssetCurrencyAndUnit({
      currency: latestRec?.currency || raw.currency || existing?.baseCurrency || '',
      unit: latestRec?.unit || raw.unit || existing?.unit || 'unit',
      unit_size: latestRec?.unitSize ?? raw.unit_size ?? existing?.unitSize ?? 1
    });

    const isExistingDomestic = Boolean(existing && existing.meta?.existingDomestic);
    const categoryId = isExistingDomestic
      ? existing.categoryId // حفظ دسته‌بندی اصلاح‌شده دارایی‌های داخلی (silver999 -> metal)
      : classification.categoryId;

    stats.nonCryptoCount++;
    if (hasPrice) stats.withPriceCount++; else stats.withoutPriceCount++;
    if (hasHistory) stats.withHistoryCount++; else stats.withoutHistoryCount++;
    if (classification.needsReview && !isExistingDomestic) stats.needsReviewCount++;
    stats.byCategory[categoryId] = (stats.byCategory[categoryId] || 0) + 1;

    const icon = isExistingDomestic
      ? existing.icon
      : (categoryId === 'currency' && /^[A-Z]{3}_/.test(externalSymbol)
        ? externalSymbol.slice(0, 3).toLowerCase()
        : `cat:${categoryId}`);

    assets.push({
      id: internalId,
      externalId: externalSymbol,
      symbol: existing?.symbol || externalSymbol,
      nameFa: existing?.nameFa || String(raw.name_fa || raw.name || externalSymbol).trim(),
      nameEn: existing?.nameEn || String(raw.name_en || externalSymbol).trim(),
      categoryId,
      sourceCategory: String(raw.category || existing?.sourceCategory || '').toLowerCase(),
      baseCurrency: unitMeta.valid ? unitMeta.currency : (existing?.baseCurrency || 'UNKNOWN'),
      unit: unitMeta.unit,
      unitSize: unitMeta.unitSize,
      priceStatus: hasPrice ? 'active' : 'no_price',
      historyStatus: hasHistory ? 'active' : 'no_history',
      isActive: isExistingDomestic ? true : hasPrice,
      isPublic: isExistingDomestic ? true : false, // نمایش عمومی دارایی‌های جدید با انتخاب مدیر کنترل می‌شود
      icon,
      needsReview: isExistingDomestic ? false : Boolean(classification.needsReview),
      primarySourceId: isExistingDomestic ? existing.primarySourceId : TABLOO_SOURCE_ID,
      lastPrice: hasPrice ? Number(latestRec.price) : null,
      lastPriceAt: hasPrice ? (latestRec.sourceTimestamp || nowSec) : null,
      lastSyncAt: nowSec,
      meta: {
        ...(existing?.meta || {}),
        tablooSynced: true,
        classificationReason: classification.reason,
        market: raw.market || latestRec?.market || null,
        expectedHistoryRows: hasHistory ? Number(histRec.records ?? histRec.count ?? 0) : 0,
        historyFrom: histRec?.from || null,
        historyTo: histRec?.to || null,
        currencyValid: unitMeta.valid
      },
      mappings: isExistingDomestic
        ? existing.mappings
        : [
            {
              apiSourceId: TABLOO_SOURCE_ID,
              externalSymbol,
              priority: 1,
              isPrimary: true,
              isEnabled: true,
              unit: unitMeta.unit,
              currency: unitMeta.valid ? unitMeta.currency : '',
              unitSize: unitMeta.unitSize
            }
          ],
      createdAt: existing?.createdAt || nowSec,
      updatedAt: nowSec
    });
  }

  return { assets, excludedCrypto, stats };
}
