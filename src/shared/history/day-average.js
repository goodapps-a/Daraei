// Pure helpers and D1/archive resolver for real purchase-date average price lookup (zero synthetic/interpolated data)
import { applyCanonicalOhlcScale, resolveCanonicalCurrency } from '../market/index.js';
const TEHRAN_OFFSET_S = 12600; // UTC+03:30 (current standard offset; historical dates pre-Sep 2022 used +04:30 in summer)

const tehranDateFmt = (() => {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Tehran',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    });
  } catch {
    return null;
  }
})();

export function getTehranOffsetSecAt(tsSec) {
  const sec = Number(tsSec);
  if (!Number.isFinite(sec)) return TEHRAN_OFFSET_S;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Tehran',
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    }).formatToParts(new Date(sec * 1000));
    const map = {};
    for (const p of parts) {
      if (p.type !== 'literal') map[p.type] = Number(p.value);
    }
    const asUtc = Date.UTC(map.year, map.month - 1, map.day, map.hour, map.minute, map.second);
    return Math.round((asUtc / 1000) - sec);
  } catch {
    return TEHRAN_OFFSET_S;
  }
}

export function getTehranDayStartSecFromIso(isoDate) {
  const s = String(isoDate || '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const utcMidnight = Math.floor(Date.UTC(year, month - 1, day) / 1000);
  // First guess using offset at UTC midnight, refine once for DST transition days
  let off = getTehranOffsetSecAt(utcMidnight - TEHRAN_OFFSET_S);
  let candidate = utcMidnight - off;
  const refinedOff = getTehranOffsetSecAt(candidate);
  if (refinedOff !== off) candidate = utcMidnight - refinedOff;
  return candidate;
}

export function parseIsoDateToDayBounds(isoDate) {
  const s = String(isoDate || '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 2010 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  const utcStart = Math.floor(check.getTime() / 1000);
  const utcEnd = utcStart + 86400;
  const nextIso = new Date(utcEnd * 1000).toISOString().slice(0, 10);
  const tehranStart = getTehranDayStartSecFromIso(s) ?? (utcStart - TEHRAN_OFFSET_S);
  const tehranEnd = getTehranDayStartSecFromIso(nextIso) ?? (tehranStart + 86400);
  return { iso: s, utcStart, utcEnd, tehranStart, tehranEnd };
}

export function getIsoDateFromTs(tsSec, offsetSec = null) {
  const sec = Number(tsSec);
  if (!Number.isFinite(sec)) return '';
  if (offsetSec === null || offsetSec === TEHRAN_OFFSET_S) {
    if (tehranDateFmt) {
      try {
        return tehranDateFmt.format(new Date(sec * 1000));
      } catch {}
    }
  }
  const effOffset = offsetSec === null ? getTehranOffsetSecAt(sec) : Number(offsetSec);
  const d = new Date((sec + effOffset) * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function computeOhlcAverage(row) {
  if (!row || typeof row !== 'object') return null;
  const vals = [row.open_price, row.high_price, row.low_price, row.close_price]
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > 0);
  if (vals.length > 0) {
    const sum = vals.reduce((acc, v) => acc + v, 0);
    return sum / vals.length;
  }
  const closeVal = Number(row.close_price ?? row.price);
  if (Number.isFinite(closeVal) && closeVal > 0) return closeVal;
  return null;
}

export function computePointsDayAverage(points, dayStart, dayEnd) {
  if (!Array.isArray(points) || !points.length) return null;
  let sum = 0;
  let count = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const pt of points) {
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const ts = Number(pt[0]);
    const price = Number(pt[1]);
    if (!Number.isFinite(ts) || !Number.isFinite(price) || price <= 0) continue;
    if (ts >= dayStart && ts < dayEnd) {
      sum += price;
      count += 1;
      if (price < min) min = price;
      if (price > max) max = price;
    }
  }
  if (count === 0) return null;
  return {
    avgPrice: sum / count,
    sampleCount: count,
    minPrice: min,
    maxPrice: max
  };
}

function normalizePrecision(val, currency) {
  if (!Number.isFinite(val) || val <= 0) return 0;
  if (currency === 'IRT') {
    return val >= 1000 ? Math.round(val) : Number(val.toPrecision(8));
  }
  return Number(val.toPrecision(8));
}

/**
 * @param {{
 *   db?: any,
 *   assetId?: string,
 *   dateIso?: string,
 *   nowSec?: number,
 *   defaultCurrency?: string,
 *   archiveFetcher?: ((assetId: string, range: string) => Promise<{ points: Array<[number, number]>, currency?: string, source?: string } | null>) | null
 * }} params
 * @returns {Promise<Record<string, any>>}
 */
export async function resolveAssetDayAverage({
  db = null,
  assetId = '',
  dateIso = '',
  nowSec = Math.floor(Date.now() / 1000),
  defaultCurrency = 'IRT',
  archiveFetcher = null
}) {
  const id = String(assetId || '').trim();
  const bounds = parseIsoDateToDayBounds(dateIso);
  if (!id || !bounds) {
    return { ok: false, error: 'invalid_params', found: false };
  }

  const todayTehran = getIsoDateFromTs(nowSec, TEHRAN_OFFSET_S);
  if (bounds.iso > todayTehran) {
    return { ok: true, found: false, id, date: bounds.iso, reason: 'future_date' };
  }

  const queryMin = Math.min(bounds.utcStart, bounds.tehranStart);
  const queryMax = Math.max(bounds.utcEnd, bounds.tehranEnd);

  if (db && typeof db.prepare === 'function') {
    // 1. Imported/source daily OHLC table (e.g. Tabloo history in D1/SQLite)
    try {
      const sRes = await db
        .prepare(
          'SELECT day_ts, open_price, high_price, low_price, close_price, source, currency FROM source_history_daily WHERE asset_id = ? AND day_ts >= ? AND day_ts < ? ORDER BY day_ts DESC LIMIT 10'
        )
        .bind(id, queryMin, queryMax)
        .all();
      const sRows = Array.isArray(sRes?.results) ? sRes.results : [];
      for (const rawRow of sRows) {
        const ts = Number(rawRow.day_ts);
        if (getIsoDateFromTs(ts, TEHRAN_OFFSET_S) !== bounds.iso && getIsoDateFromTs(ts, 0) !== bounds.iso) continue;
        const r = applyCanonicalOhlcScale(rawRow, { id });
        const avg = computeOhlcAverage(r);
        if (avg && avg > 0) {
          const canonCur = resolveCanonicalCurrency({ id, rawCurrency: rawRow.currency });
          const cur = (canonCur === 'USD' || canonCur === 'INR' || canonCur === 'CNY' || canonCur === 'GBP' || canonCur === 'USDT')
            ? canonCur
            : (canonCur || defaultCurrency);
          return {
            ok: true,
            found: true,
            id,
            date: bounds.iso,
            avgPrice: normalizePrecision(avg, cur),
            currency: cur,
            source: String(r.source || 'source_history_daily'),
            sampleCount: 1
          };
        }
      }
    } catch {}

    // 2. Aggregated daily summary table
    try {
      const dRes = await db
        .prepare(
          'SELECT day_ts, price, open_price, high_price, low_price, samples, src FROM price_history_daily WHERE asset_id = ? AND day_ts >= ? AND day_ts < ? ORDER BY day_ts DESC LIMIT 10'
        )
        .bind(id, queryMin, queryMax)
        .all();
      const dRows = Array.isArray(dRes?.results) ? dRes.results : [];
      for (const r of dRows) {
        const ts = Number(r.day_ts);
        if (getIsoDateFromTs(ts, TEHRAN_OFFSET_S) !== bounds.iso && getIsoDateFromTs(ts, 0) !== bounds.iso) continue;
        const avg = computeOhlcAverage({
          open_price: r.open_price,
          high_price: r.high_price,
          low_price: r.low_price,
          close_price: r.price
        });
        if (avg && avg > 0) {
          return {
            ok: true,
            found: true,
            id,
            date: bounds.iso,
            avgPrice: normalizePrecision(avg, defaultCurrency),
            currency: defaultCurrency,
            source: String(r.src || 'price_history_daily'),
            sampleCount: Math.max(1, Number(r.samples) || 1)
          };
        }
      }
    } catch {}

    // 3. Raw intraday ticks inside Tehran day bounds
    try {
      const rRes = await db
        .prepare(
          'SELECT t, price FROM price_history_v2 WHERE asset_id = ? AND t >= ? AND t < ? ORDER BY t ASC LIMIT 2000'
        )
        .bind(id, bounds.tehranStart, bounds.tehranEnd)
        .all();
      const ticks = (Array.isArray(rRes?.results) ? rRes.results : [])
        .map((r) => [Number(r.t), Number(r.price)])
        .filter(([t, p]) => Number.isFinite(t) && p > 0);
      const stat = computePointsDayAverage(ticks, bounds.tehranStart, bounds.tehranEnd);
      if (stat && stat.avgPrice > 0) {
        return {
          ok: true,
          found: true,
          id,
          date: bounds.iso,
          avgPrice: normalizePrecision(stat.avgPrice, defaultCurrency),
          currency: defaultCurrency,
          source: 'price_history_v2',
          sampleCount: stat.sampleCount
        };
      }
    } catch {}
  }

  // 4. Optional real historical archive / exchange klines fallback (never synthetic)
  if (typeof archiveFetcher === 'function') {
    try {
      const ageDays = Math.max(0, Math.floor((nowSec - bounds.tehranStart) / 86400));
      const targetRange = ageDays <= 28 ? '1M' : ageDays <= 360 ? '1Y' : ageDays <= 1095 ? '3Y' : null;
      if (targetRange) {
        const fetched = await archiveFetcher(id, targetRange);
        const pts = Array.isArray(fetched?.points) ? fetched.points : [];
        if (pts.length) {
          let stat = computePointsDayAverage(pts, bounds.tehranStart, bounds.tehranEnd);
          if (!stat) stat = computePointsDayAverage(pts, bounds.utcStart, bounds.utcEnd);
          if (stat && stat.avgPrice > 0) {
            const cur = fetched.currency || defaultCurrency;
            return {
              ok: true,
              found: true,
              id,
              date: bounds.iso,
              avgPrice: normalizePrecision(stat.avgPrice, cur),
              currency: cur,
              source: String(fetched.source || 'archive'),
              sampleCount: stat.sampleCount
            };
          }
        }
      }
    } catch {}
  }

  return { ok: true, found: false, id, date: bounds.iso };
}
