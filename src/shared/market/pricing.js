// توابع خالص قیمت‌گذاری، زمان، تقویم جلالی، تشخیص کهنگی و نرخ تغییرات بازار داخلی
import { DOMESTIC_EXTRA, NERKH } from './constants.js';

export function preservePricePrecision(rawVal) {
  const num = Number(rawVal);
  if (!Number.isFinite(num) || num <= 0) return 0;
  if (num < 1e-6) return Number(num.toPrecision(8));
  return num < 1 ? Number(num.toFixed(8)) : Number(num.toFixed(4));
}

// تبدیل رشته زمانی UTC (مانند خروجی NerkhAra یا ISO) به ثانیه یونیکس معتبر
export function parseUtcTimestamp(raw, nowSec = Math.floor(Date.now() / 1000)) {
  if (!raw) return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const sec = raw > 1e11 ? Math.floor(raw / 1000) : Math.floor(raw);
    return (sec > 1500000000 && sec <= nowSec + 600) ? sec : null;
  }
  const s = String(raw).trim();
  if (!s) return null;
  // اگر رشته ISO بدون پسوند منطقه زمانی باشد (مانند "2026-11-12T15:04:43")، آن را UTC در نظر بگیر
  const normalized = (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?$/.test(s)) ? `${s}Z` : s;
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) return null;
  const sec = Math.floor(ms / 1000);
  return (sec > 1500000000 && sec <= nowSec + 600) ? sec : null;
}

export function jalaliToGregorian(jy, jm, jd) {
  jy += 1595;
  let days = -355668 + 365 * jy + Math.trunc(jy / 33) * 8 + Math.trunc(((jy % 33) + 3) / 4) + jd + (jm < 7 ? (jm - 1) * 31 : (jm - 7) * 30 + 186);
  let gy = 400 * Math.trunc(days / 146097);
  days %= 146097;
  if (days > 36524) {
    gy += 100 * Math.trunc(--days / 36524);
    days %= 36524;
    if (days >= 365) days++;
  }
  gy += 4 * Math.trunc(days / 1461);
  days %= 1461;
  if (days > 365) {
    gy += Math.trunc((days - 1) / 365);
    days = (days - 1) % 365;
  }
  let gd = days + 1;
  const sal = [0, 31, (gy % 4 === 0 && gy % 100 !== 0) || gy % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  let gm = 0;
  for (gm = 0; gm < 13 && gd > sal[gm]; gm++) gd -= sal[gm];
  return [gy, gm, gd];
}

export function domesticTime(j, now = Date.now()) {
  const d = /^(\d{4})\/(\d{2})\/(\d{2})$/.exec(j?.date || '');
  const h = /^(\d{2}):(\d{2})$/.exec(j?.time || '');
  if (!d || !h) return null;
  const [gy, gm, gd] = jalaliToGregorian(+d[1], +d[2], +d[3]);
  const t = (Date.UTC(gy, gm - 1, gd, +h[1], +h[2]) - 12600000) / 1000;
  return (t > 1500000000 && t <= now / 1000 + 3600) ? Math.floor(t) : null;
}

// بررسی باز بودن بازار فیزیکی طلا و ارز تهران (شنبه تا چهارشنبه ۱۰ الی ۱۹، پنجشنبه ۱۰ الی ۱۵ به وقت تهران)
export function isTehranMarketOpen(nowSec = Math.floor(Date.now() / 1000)) {
  // تهران: UTC + 3:30 (12600 ثانیه)
  const tehranEpochMs = (nowSec + 12600) * 1000;
  const d = new Date(tehranEpochMs);
  const dow = d.getUTCDay(); // 0=Sun, 1=Mon, ..., 4=Thu, 5=Fri, 6=Sat
  if (dow === 5) return false; // جمعه تعطیل رسمی بازار طلا و ارز
  const hour = d.getUTCHours() + d.getUTCMinutes() / 60;
  if (dow === 4) {
    return hour >= 10 && hour <= 15.5;
  }
  return hour >= 10 && hour <= 19.5;
}

const DOMESTIC_MAJOR_IDS = new Set(['usd', 'eur', 'gold18', 'gold24', 'coin', 'gram']);

// محاسبه آستانه کهنگی (Stale) بر اساس نوع دارایی و ساعات واقعی بازار تهران/جهانی
export function getStaleThresholdSec(id, isCrypto, nowSec = Math.floor(Date.now() / 1000)) {
  const normId = String(id || '').toLowerCase();
  if (normId === 'usdt') return 1800; // تتر: صرافی‌های داخلی ۲۴/۷ هستند (حداکثر ۳۰ دقیقه بدون آپدیت)
  if (isCrypto) return 900; // رمزارزهای اسپات ۲۴/۷: حداکثر ۱۵ دقیقه (پوشش ۳ چرخه کران ۵ دقیقه‌ای)

  if (normId === 'sp500' || normId === 'silver') {
    const d = new Date(nowSec * 1000);
    const utcDow = d.getUTCDay(); // 0=Sun..5=Fri, 6=Sat
    const utcHour = d.getUTCHours() + d.getUTCMinutes() / 60;
    const isGlobalWeekend = (utcDow === 5 && utcHour >= 22) || utcDow === 6 || utcDow === 0 || (utcDow === 1 && utcHour < 2);
    return isGlobalWeekend ? 64 * 3600 : 14400;
  }

  // دارایی‌های داخلی (طلا، سکه، ارز): وقت تهران (UTC+3:30)
  const tehranEpochMs = (nowSec + 12600) * 1000;
  const d = new Date(tehranEpochMs);
  const dow = d.getUTCDay(); // 0=Sun..4=Thu, 5=Fri, 6=Sat
  const hour = d.getUTCHours() + d.getUTCMinutes() / 60;

  // پنجره تعطیلی پایان هفته: بعد از بسته شدن پنجشنبه (۱۵:۳۰)، کل جمعه و تا ۱.۵ ساعت بعد از بازگشایی شنبه (۱۱:۳۰)
  if ((dow === 4 && hour > 15.5) || dow === 5 || (dow === 6 && hour < 11.5)) {
    return 52 * 3600;
  }
  // پنجره شبانه بین روزهای کاری یا ۱.۵ ساعت ابتدای بازگشایی بازار در یکشنبه تا پنجشنبه
  if (!isTehranMarketOpen(nowSec) || hour < 11.5) {
    return 20 * 3600;
  }
  // ساعات فعال روزانه بازار تهران
  return DOMESTIC_MAJOR_IDS.has(normId) ? 14400 : 21600;
}

export function isPriceItemStale(item, id, nowSec = Math.floor(Date.now() / 1000)) {
  if (!item || !(Number(item.price) > 0)) return true;
  if (item.upstreamStale === true) return true;
  const normId = String(id || '').toLowerCase();
  const isCrypto = Boolean((item.crypto || item.kind === 'crypto' || item.unit === 'USDT') && normId !== 'usdt');
  const refTs = Number(item.sourceTimestamp) > 0
    ? Number(item.sourceTimestamp)
    : (Number(item.t) > 0 ? Number(item.t) : Number(item.receivedAt) || 0);
  if (!(refTs > 0)) return true;
  const threshold = getStaleThresholdSec(normId, isCrypto, nowSec);
  return (nowSec - refTs) > threshold;
}

// حذف رمزارزهای قدیمی و منقضی‌شده از Snapshot فقط زمانی که فید صرافی با موفقیت تازه دریافت شده باشد
export function pruneStaleCryptoItems(items, freshCryptoIds) {
  if (!items || typeof items !== 'object' || !(freshCryptoIds instanceof Set) || freshCryptoIds.size < 15) {
    return 0;
  }
  let removed = 0;
  for (const id of Object.keys(items)) {
    if (id === 'usdt') continue;
    const it = items[id];
    if (it && (it.crypto || it.kind === 'crypto' || it.unit === 'USDT') && !freshCryptoIds.has(id)) {
      delete items[id];
      removed++;
    }
  }
  return removed;
}

// نگهداری کش حافظه با سقف تعداد مشخص برای جلوگیری از رشد بی‌رویه حافظه ایزوله Worker/Node
export function setBoundedMapEntry(map, key, value, maxEntries = 400) {
  if (!map || typeof map.set !== 'function') return;
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

export function parseDomesticPrevClosesFromArchiveText(text) {
  if (!text || typeof text !== 'string') return {};
  const map = {};
  const allIds = [...new Set([...Object.keys(NERKH), ...Object.keys(DOMESTIC_EXTRA)])];
  for (const id of allIds) {
    if (id === 'usdt') continue;
    const key = (NERKH[id] || [])[0] || (DOMESTIC_EXTRA[id] || [])[0];
    if (!key) continue;
    const idx = text.indexOf(`"key":"${key}"`);
    if (idx === -1) continue;
    const daysIdx = text.indexOf('"days":', idx);
    const endDaysIdx = text.indexOf(']]', daysIdx);
    if (daysIdx === -1 || endDaysIdx === -1) continue;
    try {
      const days = JSON.parse(text.slice(daysIdx + 7, endDaysIdx + 2));
      if (Array.isArray(days) && days.length >= 2) {
        map[id] = days.slice(-6).map((x) => Number(x[1])).filter((v) => v > 0);
      }
    } catch {}
  }
  return map;
}

export function resolveDomesticChange(id, price, rawChange, prevClosesMap, prevItem) {
  const ch = Number(rawChange);
  if (Number.isFinite(ch) && Math.abs(ch) > 0.0001) return +ch.toFixed(2);
  const recent = prevClosesMap && prevClosesMap[id];
  if (Array.isArray(recent) && recent.length) {
    for (let i = recent.length - 1; i >= 0; i--) {
      const pClose = recent[i];
      if (pClose > 0 && Math.abs(price - pClose) / pClose > 0.0001 && Math.abs(price - pClose) / pClose < 0.25) {
        return +(((price - pClose) / pClose) * 100).toFixed(2);
      }
    }
  }
  if (prevItem && prevItem.price === price && Number.isFinite(prevItem.change) && Math.abs(prevItem.change) > 0.0001) {
    return prevItem.change;
  }
  return Number.isFinite(ch) ? +ch.toFixed(2) : null;
}

// ساخت رکورد استاندارد قیمت بدون بازنویسی زمان قیمت بدون تغییر با زمان اکنون و بدون عقب‌گرد زمانی در همان منبع
export function buildPriceItemRecord({ oldItem, price, change, src, sourceTimestamp, unit = 'IRT', extra = {}, nowSec }) {
  if (!(price > 0) || !Number.isFinite(price)) return null;
  const validSrcTs = (Number(sourceTimestamp) > 1500000000 && Number(sourceTimestamp) <= nowSec + 600)
    ? Math.floor(Number(sourceTimestamp))
    : null;
  const normSource = (v) => String(v || '').trim().toLowerCase().replace(/^f_/, '').replace(/-/g, '_');
  const oldSrc = normSource(oldItem?.src);
  const newSrc = normSource(src);
  const sameSource = Boolean((oldSrc && newSrc && oldSrc === newSrc) || (!oldSrc && !newSrc));
  const oldValidT = oldItem && Number(oldItem.price) > 0 && Number(oldItem.t) > 1500000000
    ? Math.floor(Number(oldItem.t))
    : 0;
  const oldValidSrcT = oldItem && Number(oldItem.price) > 0 && Number(oldItem.sourceTimestamp) > 1500000000
    ? Math.floor(Number(oldItem.sourceTimestamp))
    : 0;
  const oldRefT = Math.max(oldValidT, oldValidSrcT);

  if (oldItem && Number(oldItem.price) > 0 && validSrcTs && oldRefT > 1500000000 && validSrcTs < oldRefT && sameSource) {
    return {
      record: {
        ...oldItem,
        checkedAt: nowSec,
        upstreamStale: false
      },
      effectiveT: oldValidT || oldRefT,
      regressed: true
    };
  }

  const finalChange = Number.isFinite(change)
    ? +Number(change).toFixed(2)
    : (oldItem && oldItem.price === price && Number.isFinite(oldItem.change) ? oldItem.change : null);
  const sameUnchangedPrice = Boolean(!validSrcTs && oldItem && oldItem.price === price && Number(oldItem.t) > 1500000000);
  const effectiveT = validSrcTs || (sameUnchangedPrice ? Math.floor(Number(oldItem.t)) : nowSec);
  const preservedSrcTs = validSrcTs || (sameUnchangedPrice && Number(oldItem?.sourceTimestamp) > 1500000000 ? Math.floor(Number(oldItem.sourceTimestamp)) : null);
  const record = {
    price,
    change: finalChange,
    t: effectiveT,
    sourceTimestamp: preservedSrcTs,
    receivedAt: sameUnchangedPrice && Number(oldItem?.receivedAt) > 1500000000 ? Math.floor(Number(oldItem.receivedAt)) : nowSec,
    checkedAt: nowSec,
    src,
    unit,
    priceType: extra.priceType || 'last',
    upstreamStale: false,
    ...extra
  };
  return { record, effectiveT };
}
