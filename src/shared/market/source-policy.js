// سیاست مرکزی استخرهای منبع قیمت، سازگاری منابع با دارایی‌ها و منطق اولویت اصلی Tabloo با آستانه ۶ ساعت

export const TABLOO_FALLBACK_AFTER_SEC = 6 * 3600; // ۶ ساعت: تا زمانی که داده معتبر Tabloo قدیمی‌تر از ۶ ساعت نشده، منبع اصلی باقی می‌ماند

export const SOURCE_POOLS = Object.freeze({
  NON_CRYPTO: 'non_crypto',
  TETHER: 'tether',
  CRYPTO: 'crypto',
  CUSTOM: 'custom'
});

export const SOURCE_POOL_LABELS_FA = Object.freeze({
  non_crypto: 'موتور غیررمزارز (ارز، طلا و سکه، فلز، انرژی، شاخص، متفرقه)',
  tether: 'موتور تتر به تومان (USDT / IRT)',
  crypto: 'موتور مستقل رمزارزها (ارز دیجیتال)',
  custom: 'منابع سفارشی'
});

export function getSourcePool(source) {
  const id = String(typeof source === 'string' ? source : (source?.id || '')).trim().toLowerCase();
  const type = String(typeof source === 'object' ? (source?.sourceType || source?.type || '') : '').trim().toLowerCase();
  if (['f_binance_rest', 'f_kucoin', 'f_okx', 'f_gate'].includes(id) || type === 'crypto') {
    return SOURCE_POOLS.CRYPTO;
  }
  if (['f_nobitex_ws', 'f_wallex', 'f_tetherland', 'f_bitpin', 'f_wallex_depth'].includes(id) || type === 'tether' || type === 'websocket') {
    return SOURCE_POOLS.TETHER;
  }
  if (['f_tabloo', 'f_nerkhara', 'f_bonbast', 'f_nerkh', 'f_nerkhsanj', 'f_persiantoolbox'].includes(id) || type === 'tabloo' || type === 'domestic') {
    return SOURCE_POOLS.NON_CRYPTO;
  }
  return SOURCE_POOLS.CUSTOM;
}

export function getAssetPool(asset) {
  const id = String(asset?.id || '').trim().toLowerCase();
  const cat = String(asset?.categoryId || asset?.category_id || asset?.cat || '').trim().toLowerCase();
  if (id === 'usdt') return SOURCE_POOLS.TETHER;
  if (cat === 'crypto') return SOURCE_POOLS.CRYPTO;
  return SOURCE_POOLS.NON_CRYPTO;
}

export function isSourceCompatibleWithAsset(source, asset) {
  const sId = String(typeof source === 'string' ? source : (source?.id || '')).trim().toLowerCase();
  const aId = String(asset?.id || '').trim().toLowerCase();
  const aPool = getAssetPool(asset);
  const sPool = getSourcePool(source);

  // قانون قطعی: هیچ رمزارزی از Tabloo دریافت نمی‌شود و تتر هم از Tabloo مستثناست
  if (sId === 'f_tabloo' && (aPool === SOURCE_POOLS.CRYPTO || aPool === SOURCE_POOLS.TETHER)) {
    return false;
  }
  if (aPool === SOURCE_POOLS.CRYPTO) {
    return sPool === SOURCE_POOLS.CRYPTO;
  }
  if (aPool === SOURCE_POOLS.TETHER) {
    // تتر می‌تواند از منابع استخر تتر + NerkhAra/IranMarket (که فید USDT دارند) و منابع سفارشی تغذیه شود
    return sPool === SOURCE_POOLS.TETHER || sId === 'f_nerkhara' || sId === 'f_nerkh' || sPool === SOURCE_POOLS.CUSTOM;
  }
  // سایر دسته‌های غیررمزارزی
  return sPool === SOURCE_POOLS.NON_CRYPTO || sPool === SOURCE_POOLS.CUSTOM || (aId === 'usdt' && sPool === SOURCE_POOLS.TETHER);
}

export function filterCompatibleSources(sources, asset) {
  if (!Array.isArray(sources)) return [];
  return sources.filter((s) => isSourceCompatibleWithAsset(s, asset));
}

export function isValidTablooLivePrice(item, nowSec = Math.floor(Date.now() / 1000)) {
  if (!item || typeof item !== 'object') return { valid: false, reason: 'tabloo_symbol_missing' };
  const price = Number(item.price);
  if (!Number.isFinite(price) || price <= 0) return { valid: false, reason: 'tabloo_invalid_payload' };
  if (item.stale === true || item.upstreamStale === true) return { valid: false, reason: 'tabloo_upstream_stale' };
  const currency = String(item.currency || item.unit || '').trim().toUpperCase();
  if (!currency || currency === 'UNKNOWN') return { valid: false, reason: 'tabloo_invalid_currency' };
  const ts = Number(item.sourceTimestamp ?? item.ts ?? item.t ?? 0);
  if (ts > 1500000000 && ts > nowSec + 1800) return { valid: false, reason: 'tabloo_future_timestamp' };
  return { valid: true, reason: null, ts: ts > 1500000000 ? Math.floor(ts) : 0 };
}

/**
 * تصمیم‌گیرنده دقیق منبع اصلی (Tabloo) و پشتیبان‌ها برای دارایی‌های غیررمزارزی
 * قانون: تا وقتی از آخرین دریافت معتبر Tabloo کمتر از ۶ ساعت (۲۱٬۶۰۰ ثانیه) گذشته باشد،
 * Tabloo منبع اصلی می‌ماند و پشتیبان‌ها جایگزین آن نمی‌شوند.
 */
export function selectEffectiveNonCryptoSource({
  assetId,
  feedOrder = ['tabloo', 'nerkhara', 'bonbast', 'iran_market'],
  candidates = {},
  prevItem = null,
  nowSec = Math.floor(Date.now() / 1000),
  fallbackAfterSec = TABLOO_FALLBACK_AFTER_SEC,
  tablooEnabled = true
} = {}) {
  const cleanOrder = Array.isArray(feedOrder) && feedOrder.length
    ? feedOrder
    : ['tabloo', 'nerkhara', 'bonbast', 'iran_market'];

  const prevSrc = String(prevItem?.src || '').toLowerCase();
  const prevTablooValidAt = Number(prevItem?.lastValidTablooAt || (prevSrc === 'tabloo' ? (prevItem?.sourceTimestamp || prevItem?.t || 0) : 0));

  const tryPick = (srcKey) => {
    const fn = candidates[srcKey];
    if (typeof fn !== 'function') return null;
    const built = fn();
    if (!built || !(Number(built.price) > 0)) return null;
    return built;
  };

  // اگر Tabloo در ترتیب اولویت (معمولاً اولویت ۱) است، قانون آستانه ۶ ساعت را اعمال کن
  const primaryKey = cleanOrder[0];
  if (primaryKey === 'tabloo') {
    const tablooCandidate = tablooEnabled ? tryPick('tabloo') : null;
    let tablooValidity = { valid: false, reason: tablooEnabled ? 'tabloo_symbol_missing' : 'tabloo_disabled', ts: 0 };
    if (tablooCandidate) {
      tablooValidity = isValidTablooLivePrice(tablooCandidate, nowSec);
      if (tablooValidity.valid) {
        const refTs = tablooValidity.ts || prevTablooValidAt || nowSec;
        const ageSec = Math.max(0, nowSec - refTs);
        if (ageSec < fallbackAfterSec) {
          const recovered = Boolean(prevSrc && prevSrc !== 'tabloo');
          return {
            chosen: {
              ...tablooCandidate,
              extra: {
                ...(tablooCandidate.extra || {}),
                effectivePool: SOURCE_POOLS.NON_CRYPTO,
                primarySource: 'tabloo',
                lastValidTablooAt: refTs,
                fallbackReason: null,
                switchReason: recovered ? 'tabloo_recovered' : (prevItem?.switchReason || null),
                lastSwitchAt: recovered ? nowSec : (prevItem?.lastSwitchAt || null)
              }
            },
            usedFallback: false,
            fallbackReason: null,
            recovered
          };
        }
        tablooValidity = { valid: false, reason: 'tabloo_stale_over_6h', ts: refTs };
      }
    } else if (tablooEnabled && prevTablooValidAt > 0 && (nowSec - prevTablooValidAt) < fallbackAfterSec && prevSrc === 'tabloo' && Number(prevItem?.price) > 0) {
      // اگر در این لحظه پاسخ تازه نیامده ولی هنوز کمتر از ۶ ساعت از آخرین قیمت معتبر Tabloo گذشته، قیمت معتبر قبلی Tabloo حفظ می‌شود
      return {
        chosen: {
          src: 'tabloo',
          price: Number(prevItem.price),
          rawChg: prevItem.change ?? null,
          ts: Number(prevItem.sourceTimestamp || prevTablooValidAt),
          extra: {
            priceType: prevItem.priceType || 'published',
            effectivePool: SOURCE_POOLS.NON_CRYPTO,
            primarySource: 'tabloo',
            lastValidTablooAt: prevTablooValidAt,
            fallbackReason: null,
            heldWithinGraceWindow: true
          }
        },
        usedFallback: false,
        fallbackReason: null,
        held: true
      };
    }

    // آستانه ۶ ساعت عبور کرده یا نماد در Tabloo نیست یا غیرفعال است -> فقط از پشتیبان‌های بعدی استفاده کن
    for (const srcKey of cleanOrder.slice(1)) {
      const picked = tryPick(srcKey);
      if (picked) {
        const switched = prevSrc !== picked.src;
        return {
          chosen: {
            ...picked,
            extra: {
              ...(picked.extra || {}),
              effectivePool: SOURCE_POOLS.NON_CRYPTO,
              primarySource: 'tabloo',
              lastValidTablooAt: tablooValidity.ts || prevTablooValidAt || null,
              fallbackReason: tablooValidity.reason,
              switchReason: tablooValidity.reason,
              lastSwitchAt: switched ? nowSec : (prevItem?.lastSwitchAt || null)
            }
          },
          usedFallback: true,
          fallbackReason: tablooValidity.reason
        };
      }
    }
    return { chosen: null, usedFallback: false, fallbackReason: tablooValidity.reason, assetId };
  }

  // اگر مدیر خودش منبع اصلی غیررمزارزها را از Tabloo به منبع دیگری تغییر داده باشد، دقیقاً ترتیب مدیر رعایت می‌شود
  for (let i = 0; i < cleanOrder.length; i++) {
    const srcKey = cleanOrder[i];
    const picked = tryPick(srcKey);
    if (picked) {
      const isFb = i > 0;
      const reason = isFb ? `${primaryKey}_unavailable` : null;
      const switched = prevSrc !== picked.src;
      return {
        chosen: {
          ...picked,
          extra: {
            ...(picked.extra || {}),
            effectivePool: SOURCE_POOLS.NON_CRYPTO,
            primarySource: primaryKey,
            lastValidTablooAt: picked.src === 'tabloo' ? (picked.ts || nowSec) : (prevTablooValidAt || null),
            fallbackReason: reason,
            switchReason: reason || (switched ? 'admin_priority_change' : (prevItem?.switchReason || null)),
            lastSwitchAt: switched ? nowSec : (prevItem?.lastSwitchAt || null)
          }
        },
        usedFallback: isFb,
        fallbackReason: reason
      };
    }
  }
  return { chosen: null, usedFallback: false, fallbackReason: `${primaryKey}_unavailable`, assetId };
}

export const FALLBACK_REASON_LABELS_FA = Object.freeze({
  tabloo_stale_over_6h: 'عدم دریافت قیمت معتبر از Tabloo بیش از ۶ ساعت',
  tabloo_symbol_missing: 'این نماد در خروجی Tabloo وجود ندارد',
  tabloo_invalid_payload: 'داده دریافتی از Tabloo نامعتبر بود',
  tabloo_invalid_currency: 'واحد یا ارز مبنای Tabloo نامعتبر بود',
  tabloo_upstream_stale: 'منبع Tabloo داده را منقضی اعلام کرده است',
  tabloo_future_timestamp: 'برچسب زمانی Tabloo نامعتبر است',
  tabloo_disabled: 'منبع Tabloo توسط مدیر غیرفعال شده است',
  tabloo_recovered: 'بازگشت خودکار به منبع اصلی Tabloo پس از بازیابی',
  ws_unavailable: 'اتصال WebSocket نوبیتکس برقرار نشد',
  ws_stale: 'عدم دریافت تیک جدید از WebSocket نوبیتکس'
});
