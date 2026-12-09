// Stage 3 D1 multi-tier price history rollup & verified retention lifecycle:
// - Raw ticks (price_history_v2): 7 days
// - Hourly OHLCV/close summaries (price_history_hourly): 365 days (1 year)
// - Daily OHLCV/close summaries (price_history_daily): permanent
// Every expiration deletion verifies D1 summary persistence beforehand and never fabricates data.
import { preservePricePrecision } from '../../shared/market/index.js';
import { normalizeHistorySourceTag } from '../../shared/history/index.js';
import { nowS } from '../http.js';
import {
  ensureDatabaseMigrations,
  hasPriceHistorySrcColumn,
  hasRollupTimestampColumns,
  isSchemaMigrationsEnsured
} from '../db/migrations.js';

export const HOUR_SEC = 3600;
export const DAY_SEC = 86400;
export const DEFAULT_CLEANUP_BATCH_LIMIT = 2000;
export const DEFAULT_CLEANUP_MAX_BATCHES = 10;
const MIN_VALID_TS = 1500000000;
const DB_BATCH_CHUNK = 100;
const DELETE_IN_CHUNK = 80;

export function getHourBucketTs(ts) {
  return Math.floor(Number(ts) / HOUR_SEC) * HOUR_SEC;
}

export function getDayBucketTs(ts) {
  return Math.floor(Number(ts) / DAY_SEC) * DAY_SEC;
}

function makeBucketKey(assetId, ts, src) {
  return `${assetId}\u0000${ts}\u0000${src}`;
}

function buildContiguousRanges(sortedStarts, stepSec, maxGapSteps = 6) {
  if (!sortedStarts.length) return [];
  const ranges = [];
  let start = sortedStarts[0];
  let end = sortedStarts[0] + stepSec;
  for (let i = 1; i < sortedStarts.length; i++) {
    const cur = sortedStarts[i];
    if (cur <= end + maxGapSteps * stepSec) {
      if (cur + stepSec > end) end = cur + stepSec;
    } else {
      ranges.push([start, end]);
      start = cur;
      end = cur + stepSec;
    }
  }
  ranges.push([start, end]);
  return ranges;
}

async function runStatementChunks(db, stmts) {
  let executed = 0;
  for (let i = 0; i < stmts.length; i += DB_BATCH_CHUNK) {
    const chunk = stmts.slice(i, i + DB_BATCH_CHUNK);
    await db.batch(chunk);
    executed += chunk.length;
  }
  return executed;
}

function buildGroupedRawDeleteStmts(db, rows) {
  const byAsset = new Map();
  for (const r of rows) {
    let tsSet = byAsset.get(r.assetId);
    if (!tsSet) {
      tsSet = new Set();
      byAsset.set(r.assetId, tsSet);
    }
    tsSet.add(r.t);
  }
  const stmts = [];
  for (const [assetId, tsSet] of byAsset.entries()) {
    const tsList = Array.from(tsSet);
    for (let i = 0; i < tsList.length; i += DELETE_IN_CHUNK) {
      const slice = tsList.slice(i, i + DELETE_IN_CHUNK);
      const placeholders = slice.map(() => '?').join(', ');
      stmts.push(
        db
          .prepare(`DELETE FROM price_history_v2 WHERE asset_id = ? AND t IN (${placeholders})`)
          .bind(assetId, ...slice)
      );
    }
  }
  return stmts;
}

function buildGroupedHourlyDeleteStmts(db, rows) {
  const byAssetSrc = new Map();
  for (const r of rows) {
    const key = `${r.assetId}\u0000${r.rawSrc}`;
    let entry = byAssetSrc.get(key);
    if (!entry) {
      entry = { assetId: r.assetId, rawSrc: r.rawSrc, tsSet: new Set() };
      byAssetSrc.set(key, entry);
    }
    entry.tsSet.add(r.bucketTs);
  }
  const stmts = [];
  for (const { assetId, rawSrc, tsSet } of byAssetSrc.values()) {
    const tsList = Array.from(tsSet);
    for (let i = 0; i < tsList.length; i += DELETE_IN_CHUNK) {
      const slice = tsList.slice(i, i + DELETE_IN_CHUNK);
      const placeholders = slice.map(() => '?').join(', ');
      stmts.push(
        db
          .prepare(`DELETE FROM price_history_hourly WHERE asset_id = ? AND src = ? AND bucket_ts IN (${placeholders})`)
          .bind(assetId, rawSrc, ...slice)
      );
    }
  }
  return stmts;
}

function parseRawTickRow(row) {
  const assetId = String(row?.asset_id || '').trim();
  const t = Math.floor(Number(row?.t));
  const price = preservePricePrecision(row?.price);
  const src = normalizeHistorySourceTag(row?.src);
  const valid =
    Boolean(assetId) &&
    Number.isFinite(t) &&
    t > MIN_VALID_TS &&
    Number.isFinite(price) &&
    price > 0;
  return { assetId, t, price, src, valid };
}

export function aggregateRawTicksToHourly(validTicks) {
  if (!validTicks.length) return [];
  const sorted = [...validTicks].sort((a, b) => a.t - b.t || a.assetId.localeCompare(b.assetId));
  const groups = new Map();
  for (const tick of sorted) {
    const bucketTs = getHourBucketTs(tick.t);
    const key = makeBucketKey(tick.assetId, bucketTs, tick.src);
    let agg = groups.get(key);
    if (!agg) {
      agg = {
        key,
        assetId: tick.assetId,
        bucketTs,
        src: tick.src,
        openPrice: tick.price,
        highPrice: tick.price,
        lowPrice: tick.price,
        closePrice: tick.price,
        openTs: tick.t,
        closeTs: tick.t,
        samples: 1
      };
      groups.set(key, agg);
    } else {
      if (tick.t < agg.openTs) {
        agg.openTs = tick.t;
        agg.openPrice = tick.price;
      }
      if (tick.price > agg.highPrice) agg.highPrice = tick.price;
      if (tick.price < agg.lowPrice) agg.lowPrice = tick.price;
      if (tick.t >= agg.closeTs) {
        agg.closeTs = tick.t;
        agg.closePrice = tick.price;
      }
      agg.samples += 1;
    }
  }
  return [...groups.values()];
}

export function aggregateHourlyRowsToDaily(hourlyRows) {
  if (!hourlyRows.length) return [];
  const rowCloseTs = (r) => {
    const ct = Math.floor(Number(r.closeTs || 0));
    return ct > MIN_VALID_TS ? ct : Math.floor(Number(r.bucketTs || 0));
  };
  const rowOpenTs = (r) => {
    const ot = Math.floor(Number(r.openTs || 0));
    return ot > MIN_VALID_TS ? ot : Math.floor(Number(r.bucketTs || 0));
  };
  const sorted = [...hourlyRows].sort(
    (a, b) => a.bucketTs - b.bucketTs || rowCloseTs(a) - rowCloseTs(b) || a.assetId.localeCompare(b.assetId)
  );
  const groups = new Map();
  for (const hr of sorted) {
    const dayTs = getDayBucketTs(hr.bucketTs);
    const key = makeBucketKey(hr.assetId, dayTs, hr.src);
    const openVal = hr.openPrice > 0 ? hr.openPrice : hr.closePrice;
    const highVal = hr.highPrice > 0 ? Math.max(hr.highPrice, hr.closePrice) : hr.closePrice;
    const lowVal = hr.lowPrice > 0 ? Math.min(hr.lowPrice, hr.closePrice) : hr.closePrice;
    const samples = Math.max(1, Math.floor(Number(hr.samples) || 1));
    const hrOpenTs = rowOpenTs(hr);
    const hrCloseTs = rowCloseTs(hr);
    let agg = groups.get(key);
    if (!agg) {
      agg = {
        key,
        assetId: hr.assetId,
        dayTs,
        src: hr.src,
        openPrice: openVal,
        highPrice: highVal,
        lowPrice: lowVal,
        closePrice: hr.closePrice,
        openTs: hrOpenTs,
        closeTs: hrCloseTs,
        samples
      };
      groups.set(key, agg);
    } else {
      if (hrOpenTs > MIN_VALID_TS && (agg.openTs <= MIN_VALID_TS || hrOpenTs < agg.openTs)) {
        agg.openTs = hrOpenTs;
        agg.openPrice = openVal;
      }
      if (highVal > agg.highPrice) agg.highPrice = highVal;
      if (lowVal < agg.lowPrice) agg.lowPrice = lowVal;
      if (hrCloseTs >= agg.closeTs) {
        agg.closeTs = hrCloseTs;
        agg.closePrice = hr.closePrice;
      }
      agg.samples += samples;
    }
  }
  return [...groups.values()];
}

async function fetchExistingHourlyMap(db, bucketRanges, useTsCols = true) {
  const map = new Map();
  const cols = useTsCols
    ? 'asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, open_ts, close_ts'
    : 'asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src';
  for (const [startTs, endTs] of bucketRanges) {
    const res = await db
      .prepare(
        `SELECT ${cols} FROM price_history_hourly WHERE bucket_ts >= ? AND bucket_ts < ? ORDER BY bucket_ts ASC`
      )
      .bind(startTs, endTs)
      .all();
    for (const r of res?.results || []) {
      const assetId = String(r.asset_id || '').trim();
      const bucketTs = Math.floor(Number(r.bucket_ts));
      const closePrice = preservePricePrecision(r.price);
      const src = normalizeHistorySourceTag(r.src);
      const samples = Math.max(0, Math.floor(Number(r.samples) || 0));
      const openTs = Math.floor(Number(r.open_ts || 0));
      const closeTs = Math.floor(Number(r.close_ts || 0));
      if (!assetId || !(bucketTs > MIN_VALID_TS) || !(closePrice > 0)) continue;
      map.set(makeBucketKey(assetId, bucketTs, src), {
        assetId,
        bucketTs,
        src,
        rawSrc: String(r.src ?? ''),
        closePrice,
        openPrice: preservePricePrecision(r.open_price) || closePrice,
        highPrice: preservePricePrecision(r.high_price) || closePrice,
        lowPrice: preservePricePrecision(r.low_price) || closePrice,
        openTs: openTs > MIN_VALID_TS ? openTs : 0,
        closeTs: closeTs > MIN_VALID_TS ? closeTs : 0,
        samples
      });
    }
  }
  return map;
}

async function fetchExistingDailyMap(db, dayRanges, useTsCols = true) {
  const map = new Map();
  const cols = useTsCols
    ? 'asset_id, day_ts, price, open_price, high_price, low_price, samples, src, open_ts, close_ts'
    : 'asset_id, day_ts, price, open_price, high_price, low_price, samples, src';
  for (const [startTs, endTs] of dayRanges) {
    const res = await db
      .prepare(
        `SELECT ${cols} FROM price_history_daily WHERE day_ts >= ? AND day_ts < ? ORDER BY day_ts ASC`
      )
      .bind(startTs, endTs)
      .all();
    for (const r of res?.results || []) {
      const assetId = String(r.asset_id || '').trim();
      const dayTs = Math.floor(Number(r.day_ts));
      const closePrice = preservePricePrecision(r.price);
      const src = normalizeHistorySourceTag(r.src);
      const samples = Math.max(0, Math.floor(Number(r.samples) || 0));
      const openTs = Math.floor(Number(r.open_ts || 0));
      const closeTs = Math.floor(Number(r.close_ts || 0));
      if (!assetId || !(dayTs > MIN_VALID_TS) || !(closePrice > 0)) continue;
      map.set(makeBucketKey(assetId, dayTs, src), {
        assetId,
        dayTs,
        src,
        closePrice,
        openPrice: preservePricePrecision(r.open_price) || closePrice,
        highPrice: preservePricePrecision(r.high_price) || closePrice,
        lowPrice: preservePricePrecision(r.low_price) || closePrice,
        openTs: openTs > MIN_VALID_TS ? openTs : 0,
        closeTs: closeTs > MIN_VALID_TS ? closeTs : 0,
        samples
      });
    }
  }
  return map;
}

export function mergeWithExistingSummary(agg, prev, opts = {}) {
  const aggOpenTs = Math.floor(Number(agg?.openTs || 0));
  const aggCloseTs = Math.floor(Number(agg?.closeTs || 0));
  const normAgg = {
    ...agg,
    openTs: aggOpenTs > MIN_VALID_TS ? aggOpenTs : 0,
    closeTs: aggCloseTs > MIN_VALID_TS ? aggCloseTs : 0
  };
  if (!prev) {
    return { ...normAgg, changed: true };
  }

  const prevOpenTs = Math.floor(Number(prev.openTs || 0));
  const prevCloseTs = Math.floor(Number(prev.closeTs || 0));
  const hasPrevTs = prevCloseTs > MIN_VALID_TS;
  const hasAggTs = normAgg.closeTs > MIN_VALID_TS;
  const verifiedFullRecompute = Boolean(opts && opts.verifiedFullRecompute === true);
  let merged;

  if (hasPrevTs && hasAggTs) {
    // مقایسه دقیق زمانی برای تعیین قیمت باز (open) و قیمت بسته (close):
    // نقطه قدیمی‌تر هرگز قیمت بسته جدیدتر را بازنویسی نمی‌کند و در زمان مساوی مقدار ورودی تازه به‌صورت قطعی اعمال می‌شود.
    let closePrice;
    let closeTs;
    if (normAgg.closeTs >= prevCloseTs) {
      closePrice = normAgg.closePrice;
      closeTs = normAgg.closeTs;
    } else {
      closePrice = prev.closePrice;
      closeTs = prevCloseTs;
    }

    let openPrice;
    let openTs;
    if (prevOpenTs > MIN_VALID_TS && normAgg.openTs > MIN_VALID_TS) {
      if (normAgg.openTs <= prevOpenTs) {
        openPrice = normAgg.openPrice;
        openTs = normAgg.openTs;
      } else {
        openPrice = prev.openPrice > 0 ? prev.openPrice : normAgg.openPrice;
        openTs = prevOpenTs;
      }
    } else if (normAgg.openTs > MIN_VALID_TS) {
      openPrice = prev.openPrice > 0 ? prev.openPrice : normAgg.openPrice;
      openTs = normAgg.openTs;
    } else {
      openPrice = prev.openPrice > 0 ? prev.openPrice : normAgg.openPrice;
      openTs = prevOpenTs > MIN_VALID_TS ? prevOpenTs : 0;
    }

    // هرگز صرفاً از روی تعداد نمونه و پوشش مرزهای زمانی، بازمحاسبه کامل استنتاج نکن:
    // یک دسته دیرهنگام/ناقص می‌تواند هر دو مرز زمانی را بپوشاند و نمونه برابر یا بیشتری داشته باشد اما اکسترمم میانی را نداشته باشد.
    // جایگزینی مستقیم highPrice/lowPrice/samples فقط با تأیید صریح بازمحاسبه کامل روی بازه حذف‌نشده (verifiedFullRecompute) مجاز است.
    if (verifiedFullRecompute && normAgg.openTs > MIN_VALID_TS && normAgg.openTs <= normAgg.closeTs) {
      merged = {
        ...normAgg,
        openPrice: normAgg.openPrice,
        openTs: normAgg.openTs,
        highPrice: normAgg.highPrice,
        lowPrice: normAgg.lowPrice,
        closePrice: normAgg.closePrice,
        closeTs: normAgg.closeTs,
        samples: normAgg.samples
      };
    } else {
      const disjoint =
        prevOpenTs > MIN_VALID_TS &&
        normAgg.openTs > MIN_VALID_TS &&
        (normAgg.closeTs < prevOpenTs || normAgg.openTs > prevCloseTs);
      merged = {
        ...normAgg,
        openPrice,
        openTs,
        highPrice: Math.max(prev.highPrice > 0 ? prev.highPrice : normAgg.highPrice, normAgg.highPrice),
        lowPrice: prev.lowPrice > 0 ? Math.min(prev.lowPrice, normAgg.lowPrice) : normAgg.lowPrice,
        closePrice,
        closeTs,
        samples: disjoint ? prev.samples + normAgg.samples : Math.max(prev.samples, normAgg.samples)
      };
    }
  } else if (hasPrevTs && !hasAggTs) {
    // خلاصه قبلی برچسب زمانی معتبر دارد ولی ورودی فاقد برچسب زمانی است:
    // هرگز قیمت باز/بسته یا زمان‌های معتبر قبلی را بازنویسی نکن؛ فقط سقف و کف را ایمن گسترش بده.
    merged = {
      ...normAgg,
      openPrice: prev.openPrice > 0 ? prev.openPrice : normAgg.openPrice,
      highPrice: Math.max(prev.highPrice > 0 ? prev.highPrice : normAgg.highPrice, normAgg.highPrice),
      lowPrice: prev.lowPrice > 0 ? Math.min(prev.lowPrice, normAgg.lowPrice) : normAgg.lowPrice,
      closePrice: prev.closePrice > 0 ? prev.closePrice : normAgg.closePrice,
      openTs: prevOpenTs > MIN_VALID_TS ? prevOpenTs : 0,
      closeTs: prevCloseTs,
      samples: Math.max(prev.samples, normAgg.samples)
    };
  } else {
    // خلاصه قدیمی بدون open_ts / close_ts (!hasPrevTs):
    // صرفاً بزرگ‌تر یا مساوی بودن تعداد samples نشانه بازمحاسبه کامل نیست (دسته دیرهنگام/ناقص هم می‌تواند samples >= prev.samples داشته باشد).
    // تنها زمانی قیمت بسته و برچسب زمانی را جایگزین می‌کنیم که فراخواننده صراحتاً بازمحاسبه کامل روی بازه حذف‌نشده (verifiedFullRecompute: true) را تأیید کرده باشد.
    if (
      verifiedFullRecompute &&
      hasAggTs &&
      normAgg.openTs > MIN_VALID_TS &&
      normAgg.openTs <= normAgg.closeTs &&
      normAgg.samples >= prev.samples
    ) {
      merged = {
        ...normAgg,
        openTs: normAgg.openTs,
        closeTs: normAgg.closeTs
      };
    } else {
      merged = {
        ...normAgg,
        openPrice: prev.openPrice > 0 ? prev.openPrice : normAgg.openPrice,
        highPrice: Math.max(prev.highPrice > 0 ? prev.highPrice : normAgg.highPrice, normAgg.highPrice),
        lowPrice: prev.lowPrice > 0 ? Math.min(prev.lowPrice, normAgg.lowPrice) : normAgg.lowPrice,
        closePrice: prev.closePrice > 0 ? prev.closePrice : normAgg.closePrice,
        openTs: prevOpenTs > MIN_VALID_TS ? prevOpenTs : 0,
        closeTs: 0,
        samples: Math.max(prev.samples, normAgg.samples)
      };
    }
  }

  const changed =
    merged.closePrice !== prev.closePrice ||
    merged.openPrice !== prev.openPrice ||
    merged.highPrice !== prev.highPrice ||
    merged.lowPrice !== prev.lowPrice ||
    merged.samples !== prev.samples ||
    Number(merged.openTs || 0) !== prevOpenTs ||
    Number(merged.closeTs || 0) !== prevCloseTs;
  return { ...merged, changed };
}

async function upsertHourlyAggregates(db, aggregates, updatedAt, useTsCols = true, opts = {}) {
  if (!aggregates.length) return 0;
  const uniqueBuckets = [...new Set(aggregates.map((a) => a.bucketTs))].sort((a, b) => a - b);
  const bucketRanges = buildContiguousRanges(uniqueBuckets, HOUR_SEC);
  const existingMap = await fetchExistingHourlyMap(db, bucketRanges, useTsCols);
  const isVerifiedFull = typeof opts.isBucketVerifiedFull === 'function' ? opts.isBucketVerifiedFull : null;
  const stmts = [];
  for (const agg of aggregates) {
    const prev = existingMap.get(agg.key);
    const verifiedFullRecompute = Boolean(opts.verifiedFullRecompute === true || (isVerifiedFull && isVerifiedFull(agg, prev)));
    const next = mergeWithExistingSummary(agg, prev, { verifiedFullRecompute });
    if (!next.changed) continue;
    if (useTsCols) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO price_history_hourly (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, updated_at, open_ts, close_ts)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(asset_id, bucket_ts, src) DO UPDATE SET
               price = excluded.price,
               open_price = excluded.open_price,
               high_price = excluded.high_price,
               low_price = excluded.low_price,
               samples = excluded.samples,
               updated_at = excluded.updated_at,
               open_ts = excluded.open_ts,
               close_ts = excluded.close_ts`
          )
          .bind(
            next.assetId,
            next.bucketTs,
            next.closePrice,
            next.openPrice,
            next.highPrice,
            next.lowPrice,
            next.samples,
            next.src,
            updatedAt,
            Number(next.openTs || 0),
            Number(next.closeTs || 0)
          )
      );
    } else {
      stmts.push(
        db
          .prepare(
            `INSERT INTO price_history_hourly (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(asset_id, bucket_ts, src) DO UPDATE SET
               price = excluded.price,
               open_price = excluded.open_price,
               high_price = excluded.high_price,
               low_price = excluded.low_price,
               samples = excluded.samples,
               updated_at = excluded.updated_at`
          )
          .bind(
            next.assetId,
            next.bucketTs,
            next.closePrice,
            next.openPrice,
            next.highPrice,
            next.lowPrice,
            next.samples,
            next.src,
            updatedAt
          )
      );
    }
  }
  if (!stmts.length) return 0;
  await runStatementChunks(db, stmts);
  return stmts.length;
}

async function rebuildDailyFromHourlyForDays(db, daySet, updatedAt, useTsCols = true, opts = {}) {
  const uniqueDays = [...daySet].filter((d) => Number.isFinite(d) && d > MIN_VALID_TS).sort((a, b) => a - b);
  if (!uniqueDays.length) return { rolledDaily: 0, dayRanges: [] };
  const dayRanges = buildContiguousRanges(uniqueDays, DAY_SEC);
  const touchedDayLookup = new Set(uniqueDays);
  const hourlyMap = await fetchExistingHourlyMap(db, dayRanges, useTsCols);
  const dayHourlyRows = [...hourlyMap.values()].filter((r) => touchedDayLookup.has(getDayBucketTs(r.bucketTs)));
  if (!dayHourlyRows.length) return { rolledDaily: 0, dayRanges };

  const hourlyRowsByDailyKey = new Map();
  for (const hr of dayHourlyRows) {
    const key = makeBucketKey(hr.assetId, getDayBucketTs(hr.bucketTs), hr.src);
    let list = hourlyRowsByDailyKey.get(key);
    if (!list) {
      list = [];
      hourlyRowsByDailyKey.set(key, list);
    }
    list.push(hr);
  }

  const dailyAggs = aggregateHourlyRowsToDaily(dayHourlyRows);
  const existingDailyMap = await fetchExistingDailyMap(db, dayRanges, useTsCols);
  const isVerifiedFull = typeof opts.isBucketVerifiedFull === 'function' ? opts.isBucketVerifiedFull : null;
  const stmts = [];
  for (const agg of dailyAggs) {
    const prev = existingDailyMap.get(agg.key);
    const aggHourlyRows = hourlyRowsByDailyKey.get(agg.key) || [];
    const verifiedFullRecompute = Boolean(
      opts.verifiedFullRecompute === true || (isVerifiedFull && isVerifiedFull(agg, prev, aggHourlyRows))
    );
    const next = mergeWithExistingSummary(agg, prev, { verifiedFullRecompute });
    if (!next.changed) continue;
    if (useTsCols) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO price_history_daily (asset_id, day_ts, price, open_price, high_price, low_price, samples, src, updated_at, open_ts, close_ts)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(asset_id, day_ts, src) DO UPDATE SET
               price = excluded.price,
               open_price = excluded.open_price,
               high_price = excluded.high_price,
               low_price = excluded.low_price,
               samples = excluded.samples,
               updated_at = excluded.updated_at,
               open_ts = excluded.open_ts,
               close_ts = excluded.close_ts`
          )
          .bind(
            next.assetId,
            next.dayTs,
            next.closePrice,
            next.openPrice,
            next.highPrice,
            next.lowPrice,
            next.samples,
            next.src,
            updatedAt,
            Number(next.openTs || 0),
            Number(next.closeTs || 0)
          )
      );
    } else {
      stmts.push(
        db
          .prepare(
            `INSERT INTO price_history_daily (asset_id, day_ts, price, open_price, high_price, low_price, samples, src, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(asset_id, day_ts, src) DO UPDATE SET
               price = excluded.price,
               open_price = excluded.open_price,
               high_price = excluded.high_price,
               low_price = excluded.low_price,
               samples = excluded.samples,
               updated_at = excluded.updated_at`
          )
          .bind(
            next.assetId,
            next.dayTs,
            next.closePrice,
            next.openPrice,
            next.highPrice,
            next.lowPrice,
            next.samples,
            next.src,
            updatedAt
          )
      );
    }
  }
  if (!stmts.length) return { rolledDaily: 0, dayRanges };
  await runStatementChunks(db, stmts);
  return { rolledDaily: stmts.length, dayRanges };
}

async function fetchRawTicksInRanges(db, hourRanges, useSrcCol) {
  const cols = useSrcCol ? 'asset_id, t, price, src' : 'asset_id, t, price';
  const rows = [];
  for (const [startTs, endTs] of hourRanges) {
    const res = await db
      .prepare(`SELECT ${cols} FROM price_history_v2 WHERE t >= ? AND t < ? ORDER BY t ASC`)
      .bind(startTs, endTs)
      .all();
    for (const r of res?.results || []) {
      const parsed = parseRawTickRow(r);
      if (parsed.valid) rows.push(parsed);
    }
  }
  return rows;
}

function accumulateRawDaySummary(rawDaySummaries, ticks) {
  for (const tick of ticks) {
    const dayTs = getDayBucketTs(tick.t);
    const hourTs = getHourBucketTs(tick.t);
    const key = makeBucketKey(tick.assetId, dayTs, tick.src);
    let s = rawDaySummaries.get(key);
    if (!s) {
      s = {
        openPrice: tick.price,
        highPrice: tick.price,
        lowPrice: tick.price,
        closePrice: tick.price,
        openTs: tick.t,
        closeTs: tick.t,
        samples: 1,
        hourBuckets: new Set([hourTs])
      };
      rawDaySummaries.set(key, s);
    } else {
      if (tick.t < s.openTs) {
        s.openTs = tick.t;
        s.openPrice = tick.price;
      }
      if (tick.price > s.highPrice) s.highPrice = tick.price;
      if (tick.price < s.lowPrice) s.lowPrice = tick.price;
      if (tick.t >= s.closeTs) {
        s.closeTs = tick.t;
        s.closePrice = tick.price;
      }
      s.samples += 1;
      s.hourBuckets.add(hourTs);
    }
  }
}

async function rollupRecentRawWindow(db, startTs, endTs, useSrcCol, updatedAt, useTsCols = true, rawCutoffTs = 0) {
  if (!(endTs > startTs)) return { rolledHourly: 0, rolledDaily: 0 };
  const cols = useSrcCol ? 'asset_id, t, price, src' : 'asset_id, t, price';
  const pageLimit = 2000;
  const initialCursorTs = getHourBucketTs(startTs);
  let cursorTs = initialCursorTs;
  let scanReachedTs = initialCursorTs;
  let rolledHourly = 0;
  const touchedDays = new Set();
  const rawDaySummaries = new Map();
  // فقط ساعت‌هایی که تمام تیک‌های آن‌ها در پنجره حذف‌نشده (>= rawCutoffTs) قرار دارند، بازمحاسبه کامل واقعی ساعتی محسوب می‌شوند.
  const hourlyMergeOpts =
    rawCutoffTs > MIN_VALID_TS
      ? {
          isBucketVerifiedFull: (agg, prev) => {
            if (!(Number(agg?.bucketTs || 0) >= rawCutoffTs)) return false;
            if (prev && Number(agg?.samples || 0) < Number(prev.samples || 0)) return false;
            return true;
          }
        }
      : {};

  for (let page = 0; page < 20 && cursorTs < endTs; page++) {
    const res = await db
      .prepare(`SELECT ${cols} FROM price_history_v2 WHERE t >= ? AND t < ? ORDER BY t ASC LIMIT ?`)
      .bind(cursorTs, endTs, pageLimit)
      .all();
    const rawPage = res?.results || [];
    if (!rawPage.length) {
      scanReachedTs = endTs;
      break;
    }

    let sliceEndTs = endTs;
    if (rawPage.length === pageLimit) {
      const firstHour = getHourBucketTs(rawPage[0].t);
      const lastHour = getHourBucketTs(rawPage[rawPage.length - 1].t);
      if (lastHour > firstHour) {
        sliceEndTs = lastHour;
      } else {
        // کل صفحه داخل یک ساعت است: کل همان ساعت را یکجا واکشی کن تا کندل ساعتی ناقص نشود
        const singleHourEnd = firstHour + HOUR_SEC;
        const fullHourRows = await fetchRawTicksInRanges(db, [[firstHour, singleHourEnd]], useSrcCol);
        accumulateRawDaySummary(rawDaySummaries, fullHourRows);
        const hourAggs = aggregateRawTicksToHourly(fullHourRows);
        rolledHourly += await upsertHourlyAggregates(db, hourAggs, updatedAt, useTsCols, hourlyMergeOpts);
        for (const a of hourAggs) touchedDays.add(getDayBucketTs(a.bucketTs));
        cursorTs = singleHourEnd;
        scanReachedTs = Math.min(endTs, singleHourEnd);
        continue;
      }
    }

    const validTicks = [];
    for (const r of rawPage) {
      const parsed = parseRawTickRow(r);
      if (parsed.valid && parsed.t < sliceEndTs) validTicks.push(parsed);
    }
    if (validTicks.length) {
      accumulateRawDaySummary(rawDaySummaries, validTicks);
      const hourAggs = aggregateRawTicksToHourly(validTicks);
      rolledHourly += await upsertHourlyAggregates(db, hourAggs, updatedAt, useTsCols, hourlyMergeOpts);
      for (const a of hourAggs) touchedDays.add(getDayBucketTs(a.bucketTs));
    }

    if (rawPage.length < pageLimit) {
      scanReachedTs = endTs;
      break;
    }
    cursorTs = sliceEndTs;
    scanReachedTs = sliceEndTs;
  }

  let rolledDaily = 0;
  if (touchedDays.size > 0) {
    // قاعده اثبات‌پذیر کامل‌بودن خلاصه روزانه (Evidence-Based Daily Completeness):
    // بازنویسی کامل daily (برای اصلاح high/low نادرست پس از تصحیح تیک خام) فقط وقتی مجاز است که هر ۴ شرط به‌طور هم‌زمان اثبات شوند:
    // ۱. کل روز داخل بازه حذف‌نشده خام (dayTs >= rawCutoffTs) باشد.
    // ۲. اسکن فعلی از ابتدای همان روز (00:00 UTC) شروع شده و بدون قطع صفحه‌بندی تا پایان روز یا پایان پنجره ادامه یافته باشد.
    // ۳. ردیف‌های ساعتی موجود در D1 دقیقاً و بدون شکاف یا ردیف اضافی با تمام تیک‌های خام همان روز تطابق داشته باشند.
    // ۴. در صورت وجود خلاصه روزانه قبلی، تعداد نمونه و بازه زمانی [openTs, closeTs] داده خام حداقل پوشش‌دهنده خلاصه قبلی باشد
    //    (تا خلاصه‌های وارداتی یا خلاصه‌هایی که بخشی از تیک‌های خام آن‌ها وجود ندارد هرگز بازنویسی نشوند).
    const dailyMergeOpts =
      rawCutoffTs > MIN_VALID_TS
        ? {
            isBucketVerifiedFull: (agg, prev, aggHourlyRows) => {
              const dayTs = Number(agg?.dayTs || 0);
              if (!(dayTs >= rawCutoffTs)) return false;
              const requiredEndTs = Math.min(endTs, dayTs + DAY_SEC);
              if (!(initialCursorTs <= dayTs && scanReachedTs >= requiredEndTs)) return false;
              const rawSummary = rawDaySummaries.get(agg.key);
              if (!rawSummary || !Array.isArray(aggHourlyRows) || !aggHourlyRows.length) return false;
              if (aggHourlyRows.length !== rawSummary.hourBuckets.size) return false;
              for (const hr of aggHourlyRows) {
                if (!rawSummary.hourBuckets.has(hr.bucketTs)) return false;
              }
              if (
                agg.samples !== rawSummary.samples ||
                agg.openTs !== rawSummary.openTs ||
                agg.closeTs !== rawSummary.closeTs ||
                agg.openPrice !== rawSummary.openPrice ||
                agg.highPrice !== rawSummary.highPrice ||
                agg.lowPrice !== rawSummary.lowPrice ||
                agg.closePrice !== rawSummary.closePrice
              ) {
                return false;
              }
              if (prev) {
                if (agg.samples < Number(prev.samples || 0)) return false;
                const prevOpenTs = Math.floor(Number(prev.openTs || 0));
                const prevCloseTs = Math.floor(Number(prev.closeTs || 0));
                if (prevOpenTs > MIN_VALID_TS && agg.openTs > prevOpenTs) return false;
                if (prevCloseTs > MIN_VALID_TS && agg.closeTs < prevCloseTs) return false;
              }
              return true;
            }
          }
        : {};
    const dailyRes = await rebuildDailyFromHourlyForDays(db, touchedDays, updatedAt, useTsCols, dailyMergeOpts);
    rolledDaily = dailyRes.rolledDaily;
  }
  return { rolledHourly, rolledDaily };
}

// تبدیل ایمن داده‌های خام (>۷ روز) به خلاصه ساعتی و روزانه و حذف فقط پس از راستی‌آزمایی در D1؛
// سپس تبدیل خلاصه‌های ساعتی (>۱ سال) به خلاصه روزانه دائمی و پاک‌سازی ایمن ردیف‌های ساعتی منقضی.
export async function rollupAndPrunePriceHistory(env, opts = {}) {
  const result = {
    ok: true,
    rawCutoffTs: 0,
    hourlyCutoffTs: 0,
    rolledHourly: 0,
    rolledDaily: 0,
    deletedRaw: 0,
    deletedInvalidRaw: 0,
    deletedHourly: 0,
    skippedUnverifiedRaw: 0,
    skippedUnverifiedHourly: 0,
    batches: 0,
    hasMoreRaw: false,
    hasMoreHourly: false,
    errors: []
  };
  if (!env || !env.DB) {
    return { ...result, ok: false, reason: 'no_db' };
  }

  if (opts.skipEnsureSchema !== true && !isSchemaMigrationsEnsured()) {
    let migRes = null;
    try {
      migRes = await ensureDatabaseMigrations(env);
    } catch (err) {
      migRes = { ok: false, errors: [String(err?.message || err)] };
    }
    if (!isSchemaMigrationsEnsured() || !migRes?.ok) {
      return {
        ...result,
        ok: false,
        reason: 'migration_not_ready',
        errors: Array.isArray(migRes?.errors) && migRes.errors.length ? [...migRes.errors] : ['migration_not_ready']
      };
    }
  }

  const nowSec = Math.floor(Number(opts.nowSec) || nowS());
  const keepRawDays = Math.max(7, Math.min(14, Number(opts.keepRawDays || env.PRICE_HISTORY_DAYS) || 7));
  const keepHourlyDays = Math.max(365, Math.min(3650, Number(opts.keepHourlyDays || env.PRICE_HISTORY_HOURLY_DAYS) || 365));
  // نرخ ورودی حداکثری روزانه: ۲۷ دارایی × ۲۸۸ اجرا = ۷٬۷۷۶ ردیف در روز (۳۲۴ ردیف در ساعت).
  // با batchLimit=2000 (۶ ساعت کامل = ۱٬۹۴۴ ردیف در هر دسته) و maxBatches=10، ظرفیت هر اجرای روزانه تا ۱۹٬۴۴۰ ردیف (۲.۵ برابر حداکثر ورودی روزانه) است.
  const batchLimit = Math.max(50, Math.min(2500, Math.floor(Number(opts.batchLimit) || DEFAULT_CLEANUP_BATCH_LIMIT)));
  const maxBatches = Math.max(1, Math.min(60, Math.floor(Number(opts.maxBatches) || DEFAULT_CLEANUP_MAX_BATCHES)));
  const recentHours = Math.max(1, Math.min(168, Math.floor(Number(opts.recentWindowHours) || 48)));

  const rawCutoffTs = nowSec - keepRawDays * DAY_SEC;
  const hourlyCutoffTs = getDayBucketTs(nowSec - keepHourlyDays * DAY_SEC);
  result.rawCutoffTs = rawCutoffTs;
  result.hourlyCutoffTs = hourlyCutoffTs;

  const useSrcCol = await hasPriceHistorySrcColumn(env);
  const useTsCols = await hasRollupTimestampColumns(env);
  const rawCols = useSrcCol ? 'asset_id, t, price, src' : 'asset_id, t, price';

  // ۱. تبدیل پنجره فعال اخیر (پیش از انقضا) تا خلاصه‌های ساعتی و روزانه همیشه به‌روز باشند
  try {
    const recentStartTs = Math.max(rawCutoffTs, nowSec - recentHours * HOUR_SEC);
    const recentRes = await rollupRecentRawWindow(env.DB, recentStartTs, nowSec + 60, useSrcCol, nowSec, useTsCols, rawCutoffTs);
    result.rolledHourly += recentRes.rolledHourly;
    result.rolledDaily += recentRes.rolledDaily;
  } catch (err) {
    result.errors.push(`recent_rollup: ${String(err?.message || err)}`);
  }

  // ۲. تبدیل دسته‌ای داده‌های خام منقضی (>۷ روز)، راستی‌آزمایی در جداول ساعتی و روزانه، و سپس حذف ایمن
  let rawLoopCompletedAllBatches = true;
  for (let b = 0; b < maxBatches; b++) {
    let expiredRaw = [];
    try {
      const q = await env.DB
        .prepare(`SELECT ${rawCols} FROM price_history_v2 WHERE t < ? ORDER BY t ASC LIMIT ?`)
        .bind(rawCutoffTs, batchLimit)
        .all();
      expiredRaw = q?.results || [];
    } catch (err) {
      result.errors.push(`select_expired_raw: ${String(err?.message || err)}`);
      rawLoopCompletedAllBatches = false;
      break;
    }
    if (!expiredRaw.length) {
      rawLoopCompletedAllBatches = false;
      break;
    }
    result.batches += 1;

    // برای جلوگیری از نصفه‌ماندن یک ساعت در مرز صفحه، مرز را روی ساعت کامل تنظیم کن
    let processRows = expiredRaw;
    let singleHourOverride = false;
    if (expiredRaw.length === batchLimit) {
      const firstHourTs = getHourBucketTs(expiredRaw[0].t);
      const lastHourTs = getHourBucketTs(expiredRaw[expiredRaw.length - 1].t);
      if (lastHourTs > firstHourTs && Number.isFinite(firstHourTs)) {
        processRows = expiredRaw.filter((r) => Math.floor(Number(r.t)) < lastHourTs);
      } else if (Number.isFinite(firstHourTs)) {
        singleHourOverride = true;
        const singleQ = await env.DB
          .prepare(`SELECT ${rawCols} FROM price_history_v2 WHERE t >= ? AND t < ? ORDER BY t ASC`)
          .bind(firstHourTs, Math.min(rawCutoffTs, firstHourTs + HOUR_SEC))
          .all();
        processRows = singleQ?.results || expiredRaw;
      }
    }

    const validExpired = [];
    const invalidExpired = [];
    for (const r of processRows) {
      const parsed = parseRawTickRow(r);
      if (parsed.valid) validExpired.push(parsed);
      else if (r?.asset_id !== undefined && r?.t !== undefined) {
        invalidExpired.push({ assetId: String(r.asset_id), t: Number(r.t) });
      }
    }

    let deletableValidRows = [];
    let unverifiedCount = 0;

    if (validExpired.length) {
      const uniqueHourBuckets = [...new Set(validExpired.map((r) => getHourBucketTs(r.t)))].sort((a, b) => a - b);
      const hourRanges = buildContiguousRanges(uniqueHourBuckets, HOUR_SEC);
      const touchedHourSet = new Set(uniqueHourBuckets);

      try {
        // شامل کردن تمام تیک‌های همان ساعت‌های لمس‌شده (حتی اگر برخی تیک‌های همان ساعت هنوز >= rawCutoffTs باشند)
        const fullHourTicks = (await fetchRawTicksInRanges(env.DB, hourRanges, useSrcCol)).filter((r) =>
          touchedHourSet.has(getHourBucketTs(r.t))
        );
        const hourlyAggs = aggregateRawTicksToHourly(fullHourTicks);
        result.rolledHourly += await upsertHourlyAggregates(env.DB, hourlyAggs, nowSec, useTsCols);

        const touchedDays = new Set(hourlyAggs.map((a) => getDayBucketTs(a.bucketTs)));
        const dailyOut = await rebuildDailyFromHourlyForDays(env.DB, touchedDays, nowSec, useTsCols);
        result.rolledDaily += dailyOut.rolledDaily;

        // گیت راستی‌آزمایی مستقل از D1 پیش از هرگونه DELETE
        const verifiedHourly = await fetchExistingHourlyMap(env.DB, hourRanges, useTsCols);
        const dayRanges = buildContiguousRanges([...touchedDays].sort((a, b) => a - b), DAY_SEC);
        const verifiedDaily = await fetchExistingDailyMap(env.DB, dayRanges, useTsCols);

        for (const r of validExpired) {
          const hKey = makeBucketKey(r.assetId, getHourBucketTs(r.t), r.src);
          const dKey = makeBucketKey(r.assetId, getDayBucketTs(r.t), r.src);
          const hRow = verifiedHourly.get(hKey);
          const dRow = verifiedDaily.get(dKey);
          const hOk = Boolean(
            hRow &&
              hRow.closePrice > 0 &&
              hRow.samples >= 1 &&
              hRow.highPrice >= r.price &&
              hRow.lowPrice <= r.price
          );
          const dOk = Boolean(
            dRow &&
              dRow.closePrice > 0 &&
              dRow.samples >= 1 &&
              dRow.highPrice >= r.price &&
              dRow.lowPrice <= r.price
          );
          if (hOk && dOk) {
            deletableValidRows.push(r);
          } else {
            unverifiedCount += 1;
          }
        }
      } catch (err) {
        result.errors.push(`raw_rollup_verify: ${String(err?.message || err)}`);
        unverifiedCount = validExpired.length;
        deletableValidRows = [];
      }
    }

    result.skippedUnverifiedRaw += unverifiedCount;

    const toDeleteRaw = [...deletableValidRows, ...invalidExpired];
    if (toDeleteRaw.length) {
      try {
        await runStatementChunks(env.DB, buildGroupedRawDeleteStmts(env.DB, toDeleteRaw));
        result.deletedRaw += deletableValidRows.length;
        result.deletedInvalidRaw += invalidExpired.length;
      } catch (err) {
        result.errors.push(`delete_raw: ${String(err?.message || err)}`);
        rawLoopCompletedAllBatches = false;
        break;
      }
    }

    if (unverifiedCount > 0 || (expiredRaw.length < batchLimit && !singleHourOverride)) {
      rawLoopCompletedAllBatches = false;
      break;
    }
  }
  if (rawLoopCompletedAllBatches || result.skippedUnverifiedRaw > 0) {
    try {
      const rem = await env.DB
        .prepare('SELECT 1 AS has_more FROM price_history_v2 WHERE t < ? LIMIT 1')
        .bind(rawCutoffTs)
        .first();
      result.hasMoreRaw = Boolean(rem);
    } catch {
      result.hasMoreRaw = rawLoopCompletedAllBatches;
    }
  }

  // ۳. نگهداری ۱ ساله تاریخچه ساعتی: تبدیل به خلاصه روزانه دائمی، راستی‌آزمایی، و حذف ساعتی‌های >۳۶۵ روز
  let hourlyLoopCompletedAllBatches = true;
  for (let b = 0; b < maxBatches; b++) {
    let expiredHourly = [];
    try {
      const q = await env.DB
        .prepare(
          'SELECT asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src FROM price_history_hourly WHERE bucket_ts < ? ORDER BY bucket_ts ASC LIMIT ?'
        )
        .bind(hourlyCutoffTs, batchLimit)
        .all();
      expiredHourly = q?.results || [];
    } catch (err) {
      result.errors.push(`select_expired_hourly: ${String(err?.message || err)}`);
      hourlyLoopCompletedAllBatches = false;
      break;
    }
    if (!expiredHourly.length) {
      hourlyLoopCompletedAllBatches = false;
      break;
    }
    result.batches += 1;

    let processHourly = expiredHourly;
    let singleDayOverride = false;
    if (expiredHourly.length === batchLimit) {
      const firstDayTs = getDayBucketTs(expiredHourly[0].bucket_ts);
      const lastDayTs = getDayBucketTs(expiredHourly[expiredHourly.length - 1].bucket_ts);
      if (lastDayTs > firstDayTs && Number.isFinite(firstDayTs)) {
        processHourly = expiredHourly.filter((r) => Math.floor(Number(r.bucket_ts)) < lastDayTs);
      } else if (Number.isFinite(firstDayTs)) {
        singleDayOverride = true;
        const singleDayQ = await env.DB
          .prepare(
            'SELECT asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src FROM price_history_hourly WHERE bucket_ts >= ? AND bucket_ts < ? ORDER BY bucket_ts ASC'
          )
          .bind(firstDayTs, Math.min(hourlyCutoffTs, firstDayTs + DAY_SEC))
          .all();
        processHourly = singleDayQ?.results || expiredHourly;
      }
    }

    const validHourly = [];
    const invalidHourly = [];
    for (const r of processHourly) {
      const assetId = String(r?.asset_id || '').trim();
      const bucketTs = Math.floor(Number(r?.bucket_ts));
      const price = preservePricePrecision(r?.price);
      const src = normalizeHistorySourceTag(r?.src);
      const rawSrc = String(r?.src ?? '');
      const highPrice = preservePricePrecision(r?.high_price) || price;
      const lowPrice = preservePricePrecision(r?.low_price) || price;
      if (assetId && Number.isFinite(bucketTs) && bucketTs > MIN_VALID_TS && Number.isFinite(price) && price > 0) {
        validHourly.push({
          assetId,
          bucketTs,
          price,
          highPrice: Math.max(highPrice, price),
          lowPrice: Math.min(lowPrice, price),
          src,
          rawSrc
        });
      } else if (r?.asset_id !== undefined && r?.bucket_ts !== undefined) {
        invalidHourly.push({ assetId: String(r.asset_id), bucketTs: Number(r.bucket_ts), rawSrc });
      }
    }

    let deletableHourly = [];
    let unverifiedHourlyCount = 0;

    if (validHourly.length) {
      const touchedDays = new Set(validHourly.map((r) => getDayBucketTs(r.bucketTs)));
      try {
        const dailyOut = await rebuildDailyFromHourlyForDays(env.DB, touchedDays, nowSec, useTsCols);
        result.rolledDaily += dailyOut.rolledDaily;

        const dayRanges = buildContiguousRanges([...touchedDays].sort((a, b) => a - b), DAY_SEC);
        const verifiedDaily = await fetchExistingDailyMap(env.DB, dayRanges, useTsCols);

        for (const r of validHourly) {
          const dKey = makeBucketKey(r.assetId, getDayBucketTs(r.bucketTs), r.src);
          const dRow = verifiedDaily.get(dKey);
          if (
            dRow &&
            dRow.closePrice > 0 &&
            dRow.samples >= 1 &&
            dRow.highPrice >= r.highPrice &&
            dRow.lowPrice <= r.lowPrice
          ) {
            deletableHourly.push(r);
          } else {
            unverifiedHourlyCount += 1;
          }
        }
      } catch (err) {
        result.errors.push(`hourly_rollup_verify: ${String(err?.message || err)}`);
        unverifiedHourlyCount = validHourly.length;
        deletableHourly = [];
      }
    }

    result.skippedUnverifiedHourly += unverifiedHourlyCount;

    const toDeleteHourly = [...deletableHourly, ...invalidHourly];
    if (toDeleteHourly.length) {
      try {
        await runStatementChunks(env.DB, buildGroupedHourlyDeleteStmts(env.DB, toDeleteHourly));
        result.deletedHourly += deletableHourly.length;
      } catch (err) {
        result.errors.push(`delete_hourly: ${String(err?.message || err)}`);
        hourlyLoopCompletedAllBatches = false;
        break;
      }
    }

    if (unverifiedHourlyCount > 0 || (expiredHourly.length < batchLimit && !singleDayOverride)) {
      hourlyLoopCompletedAllBatches = false;
      break;
    }
  }
  if (hourlyLoopCompletedAllBatches || result.skippedUnverifiedHourly > 0) {
    try {
      const rem = await env.DB
        .prepare('SELECT 1 AS has_more FROM price_history_hourly WHERE bucket_ts < ? LIMIT 1')
        .bind(hourlyCutoffTs)
        .first();
      result.hasMoreHourly = Boolean(rem);
    } catch {
      result.hasMoreHourly = hourlyLoopCompletedAllBatches;
    }
  }

  result.ok =
    result.errors.length === 0 &&
    result.skippedUnverifiedRaw === 0 &&
    result.skippedUnverifiedHourly === 0;
  return result;
}
