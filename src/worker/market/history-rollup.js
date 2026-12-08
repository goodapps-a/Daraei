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
  isSchemaMigrationsEnsured
} from '../db/migrations.js';

export const HOUR_SEC = 3600;
export const DAY_SEC = 86400;
const MIN_VALID_TS = 1500000000;
const DB_BATCH_CHUNK = 50;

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

function aggregateRawTicksToHourly(validTicks) {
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
        samples: 1
      };
      groups.set(key, agg);
    } else {
      if (tick.price > agg.highPrice) agg.highPrice = tick.price;
      if (tick.price < agg.lowPrice) agg.lowPrice = tick.price;
      agg.closePrice = tick.price;
      agg.samples += 1;
    }
  }
  return [...groups.values()];
}

function aggregateHourlyRowsToDaily(hourlyRows) {
  if (!hourlyRows.length) return [];
  const sorted = [...hourlyRows].sort((a, b) => a.bucketTs - b.bucketTs || a.assetId.localeCompare(b.assetId));
  const groups = new Map();
  for (const hr of sorted) {
    const dayTs = getDayBucketTs(hr.bucketTs);
    const key = makeBucketKey(hr.assetId, dayTs, hr.src);
    const openVal = hr.openPrice > 0 ? hr.openPrice : hr.closePrice;
    const highVal = hr.highPrice > 0 ? Math.max(hr.highPrice, hr.closePrice) : hr.closePrice;
    const lowVal = hr.lowPrice > 0 ? Math.min(hr.lowPrice, hr.closePrice) : hr.closePrice;
    const samples = Math.max(1, Math.floor(Number(hr.samples) || 1));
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
        samples
      };
      groups.set(key, agg);
    } else {
      if (highVal > agg.highPrice) agg.highPrice = highVal;
      if (lowVal < agg.lowPrice) agg.lowPrice = lowVal;
      agg.closePrice = hr.closePrice;
      agg.samples += samples;
    }
  }
  return [...groups.values()];
}

async function fetchExistingHourlyMap(db, bucketRanges) {
  const map = new Map();
  for (const [startTs, endTs] of bucketRanges) {
    const res = await db
      .prepare(
        'SELECT asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src FROM price_history_hourly WHERE bucket_ts >= ? AND bucket_ts < ? ORDER BY bucket_ts ASC'
      )
      .bind(startTs, endTs)
      .all();
    for (const r of res?.results || []) {
      const assetId = String(r.asset_id || '').trim();
      const bucketTs = Math.floor(Number(r.bucket_ts));
      const closePrice = preservePricePrecision(r.price);
      const src = normalizeHistorySourceTag(r.src);
      const samples = Math.max(0, Math.floor(Number(r.samples) || 0));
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
        samples
      });
    }
  }
  return map;
}

async function fetchExistingDailyMap(db, dayRanges) {
  const map = new Map();
  for (const [startTs, endTs] of dayRanges) {
    const res = await db
      .prepare(
        'SELECT asset_id, day_ts, price, open_price, high_price, low_price, samples, src FROM price_history_daily WHERE day_ts >= ? AND day_ts < ? ORDER BY day_ts ASC'
      )
      .bind(startTs, endTs)
      .all();
    for (const r of res?.results || []) {
      const assetId = String(r.asset_id || '').trim();
      const dayTs = Math.floor(Number(r.day_ts));
      const closePrice = preservePricePrecision(r.price);
      const src = normalizeHistorySourceTag(r.src);
      const samples = Math.max(0, Math.floor(Number(r.samples) || 0));
      if (!assetId || !(dayTs > MIN_VALID_TS) || !(closePrice > 0)) continue;
      map.set(makeBucketKey(assetId, dayTs, src), {
        assetId,
        dayTs,
        src,
        closePrice,
        openPrice: preservePricePrecision(r.open_price) || closePrice,
        highPrice: preservePricePrecision(r.high_price) || closePrice,
        lowPrice: preservePricePrecision(r.low_price) || closePrice,
        samples
      });
    }
  }
  return map;
}

function mergeWithExistingSummary(agg, prev) {
  if (!prev) {
    return { ...agg, changed: true };
  }
  let merged;
  if (agg.samples >= prev.samples) {
    merged = agg;
  } else {
    // بخش‌هایی از همین بازه قبلاً جمع‌بندی و پاک‌سازی شده است؛ بیشینه/کمینه و تعداد نمونه واقعی حفظ می‌شود
    merged = {
      ...agg,
      openPrice: prev.openPrice > 0 ? prev.openPrice : agg.openPrice,
      highPrice: Math.max(prev.highPrice, agg.highPrice),
      lowPrice: prev.lowPrice > 0 ? Math.min(prev.lowPrice, agg.lowPrice) : agg.lowPrice,
      closePrice: agg.closePrice,
      samples: prev.samples
    };
  }
  const changed =
    merged.closePrice !== prev.closePrice ||
    merged.openPrice !== prev.openPrice ||
    merged.highPrice !== prev.highPrice ||
    merged.lowPrice !== prev.lowPrice ||
    merged.samples !== prev.samples;
  return { ...merged, changed };
}

async function upsertHourlyAggregates(db, aggregates, updatedAt) {
  if (!aggregates.length) return 0;
  const uniqueBuckets = [...new Set(aggregates.map((a) => a.bucketTs))].sort((a, b) => a - b);
  const bucketRanges = buildContiguousRanges(uniqueBuckets, HOUR_SEC);
  const existingMap = await fetchExistingHourlyMap(db, bucketRanges);
  const stmts = [];
  for (const agg of aggregates) {
    const next = mergeWithExistingSummary(agg, existingMap.get(agg.key));
    if (!next.changed) continue;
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
  if (!stmts.length) return 0;
  await runStatementChunks(db, stmts);
  return stmts.length;
}

async function rebuildDailyFromHourlyForDays(db, daySet, updatedAt) {
  const uniqueDays = [...daySet].filter((d) => Number.isFinite(d) && d > MIN_VALID_TS).sort((a, b) => a - b);
  if (!uniqueDays.length) return { rolledDaily: 0, dayRanges: [] };
  const dayRanges = buildContiguousRanges(uniqueDays, DAY_SEC);
  const touchedDayLookup = new Set(uniqueDays);
  const hourlyMap = await fetchExistingHourlyMap(db, dayRanges);
  const dayHourlyRows = [...hourlyMap.values()].filter((r) => touchedDayLookup.has(getDayBucketTs(r.bucketTs)));
  if (!dayHourlyRows.length) return { rolledDaily: 0, dayRanges };

  const dailyAggs = aggregateHourlyRowsToDaily(dayHourlyRows);
  const existingDailyMap = await fetchExistingDailyMap(db, dayRanges);
  const stmts = [];
  for (const agg of dailyAggs) {
    const next = mergeWithExistingSummary(agg, existingDailyMap.get(agg.key));
    if (!next.changed) continue;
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

async function rollupRecentRawWindow(db, startTs, endTs, useSrcCol, updatedAt) {
  if (!(endTs > startTs)) return { rolledHourly: 0, rolledDaily: 0 };
  const cols = useSrcCol ? 'asset_id, t, price, src' : 'asset_id, t, price';
  const pageLimit = 1500;
  let cursorTs = getHourBucketTs(startTs);
  let rolledHourly = 0;
  const touchedDays = new Set();

  for (let page = 0; page < 20 && cursorTs < endTs; page++) {
    const res = await db
      .prepare(`SELECT ${cols} FROM price_history_v2 WHERE t >= ? AND t < ? ORDER BY t ASC LIMIT ?`)
      .bind(cursorTs, endTs, pageLimit)
      .all();
    const rawPage = res?.results || [];
    if (!rawPage.length) break;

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
        const hourAggs = aggregateRawTicksToHourly(fullHourRows);
        rolledHourly += await upsertHourlyAggregates(db, hourAggs, updatedAt);
        for (const a of hourAggs) touchedDays.add(getDayBucketTs(a.bucketTs));
        cursorTs = singleHourEnd;
        continue;
      }
    }

    const validTicks = [];
    for (const r of rawPage) {
      const parsed = parseRawTickRow(r);
      if (parsed.valid && parsed.t < sliceEndTs) validTicks.push(parsed);
    }
    if (validTicks.length) {
      const hourAggs = aggregateRawTicksToHourly(validTicks);
      rolledHourly += await upsertHourlyAggregates(db, hourAggs, updatedAt);
      for (const a of hourAggs) touchedDays.add(getDayBucketTs(a.bucketTs));
    }

    if (rawPage.length < pageLimit) break;
    cursorTs = sliceEndTs;
  }

  let rolledDaily = 0;
  if (touchedDays.size > 0) {
    const dailyRes = await rebuildDailyFromHourlyForDays(db, touchedDays, updatedAt);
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
  const batchLimit = Math.max(50, Math.min(2000, Math.floor(Number(opts.batchLimit) || 500)));
  const maxBatches = Math.max(1, Math.min(50, Math.floor(Number(opts.maxBatches) || 10)));
  const recentHours = Math.max(1, Math.min(168, Math.floor(Number(opts.recentWindowHours) || 48)));

  const rawCutoffTs = nowSec - keepRawDays * DAY_SEC;
  const hourlyCutoffTs = getDayBucketTs(nowSec - keepHourlyDays * DAY_SEC);
  result.rawCutoffTs = rawCutoffTs;
  result.hourlyCutoffTs = hourlyCutoffTs;

  const useSrcCol = await hasPriceHistorySrcColumn(env);
  const rawCols = useSrcCol ? 'asset_id, t, price, src' : 'asset_id, t, price';

  // ۱. تبدیل پنجره فعال اخیر (پیش از انقضا) تا خلاصه‌های ساعتی و روزانه همیشه به‌روز باشند
  try {
    const recentStartTs = Math.max(rawCutoffTs, nowSec - recentHours * HOUR_SEC);
    const recentRes = await rollupRecentRawWindow(env.DB, recentStartTs, nowSec + 60, useSrcCol, nowSec);
    result.rolledHourly += recentRes.rolledHourly;
    result.rolledDaily += recentRes.rolledDaily;
  } catch (err) {
    result.errors.push(`recent_rollup: ${String(err?.message || err)}`);
  }

  // ۲. تبدیل دسته‌ای داده‌های خام منقضی (>۷ روز)، راستی‌آزمایی در جداول ساعتی و روزانه، و سپس حذف ایمن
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
      break;
    }
    if (!expiredRaw.length) break;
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
        result.rolledHourly += await upsertHourlyAggregates(env.DB, hourlyAggs, nowSec);

        const touchedDays = new Set(hourlyAggs.map((a) => getDayBucketTs(a.bucketTs)));
        const dailyOut = await rebuildDailyFromHourlyForDays(env.DB, touchedDays, nowSec);
        result.rolledDaily += dailyOut.rolledDaily;

        // گیت راستی‌آزمایی مستقل از D1 پیش از هرگونه DELETE
        const verifiedHourly = await fetchExistingHourlyMap(env.DB, hourRanges);
        const dayRanges = buildContiguousRanges([...touchedDays].sort((a, b) => a - b), DAY_SEC);
        const verifiedDaily = await fetchExistingDailyMap(env.DB, dayRanges);

        for (const r of validExpired) {
          const hKey = makeBucketKey(r.assetId, getHourBucketTs(r.t), r.src);
          const dKey = makeBucketKey(r.assetId, getDayBucketTs(r.t), r.src);
          const hRow = verifiedHourly.get(hKey);
          const dRow = verifiedDaily.get(dKey);
          const hOk = Boolean(hRow && hRow.closePrice > 0 && hRow.samples >= 1);
          const dOk = Boolean(dRow && dRow.closePrice > 0 && dRow.samples >= 1);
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
        await runStatementChunks(
          env.DB,
          toDeleteRaw.map((r) =>
            env.DB.prepare('DELETE FROM price_history_v2 WHERE asset_id = ? AND t = ?').bind(r.assetId, r.t)
          )
        );
        result.deletedRaw += deletableValidRows.length;
        result.deletedInvalidRaw += invalidExpired.length;
      } catch (err) {
        result.errors.push(`delete_raw: ${String(err?.message || err)}`);
        break;
      }
    }

    if (unverifiedCount > 0 || (expiredRaw.length < batchLimit && !singleHourOverride)) {
      break;
    }
  }

  // ۳. نگهداری ۱ ساله تاریخچه ساعتی: تبدیل به خلاصه روزانه دائمی، راستی‌آزمایی، و حذف ساعتی‌های >۳۶۵ روز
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
      break;
    }
    if (!expiredHourly.length) break;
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
      if (assetId && Number.isFinite(bucketTs) && bucketTs > MIN_VALID_TS && Number.isFinite(price) && price > 0) {
        validHourly.push({ assetId, bucketTs, price, src, rawSrc });
      } else if (r?.asset_id !== undefined && r?.bucket_ts !== undefined) {
        invalidHourly.push({ assetId: String(r.asset_id), bucketTs: Number(r.bucket_ts), rawSrc });
      }
    }

    let deletableHourly = [];
    let unverifiedHourlyCount = 0;

    if (validHourly.length) {
      const touchedDays = new Set(validHourly.map((r) => getDayBucketTs(r.bucketTs)));
      try {
        const dailyOut = await rebuildDailyFromHourlyForDays(env.DB, touchedDays, nowSec);
        result.rolledDaily += dailyOut.rolledDaily;

        const dayRanges = buildContiguousRanges([...touchedDays].sort((a, b) => a - b), DAY_SEC);
        const verifiedDaily = await fetchExistingDailyMap(env.DB, dayRanges);

        for (const r of validHourly) {
          const dKey = makeBucketKey(r.assetId, getDayBucketTs(r.bucketTs), r.src);
          const dRow = verifiedDaily.get(dKey);
          if (dRow && dRow.closePrice > 0 && dRow.samples >= 1) {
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
        await runStatementChunks(
          env.DB,
          toDeleteHourly.map((r) =>
            env.DB
              .prepare('DELETE FROM price_history_hourly WHERE asset_id = ? AND bucket_ts = ? AND src = ?')
              .bind(r.assetId, r.bucketTs, r.rawSrc)
          )
        );
        result.deletedHourly += deletableHourly.length;
      } catch (err) {
        result.errors.push(`delete_hourly: ${String(err?.message || err)}`);
        break;
      }
    }

    if (unverifiedHourlyCount > 0 || (expiredHourly.length < batchLimit && !singleDayOverride)) {
      break;
    }
  }

  result.ok =
    result.errors.length === 0 &&
    result.skippedUnverifiedRaw === 0 &&
    result.skippedUnverifiedHourly === 0;
  return result;
}
