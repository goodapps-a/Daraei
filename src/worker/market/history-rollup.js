// Stage 3/5 D1 multi-tier price history rollup & verified retention lifecycle:
// - Raw ticks (price_history_v2): 3d (env) / 7d default
// - Hourly OHLCV/close summaries (price_history_hourly): 14d (env) / 365d default
// - 4h OHLCV/close summaries (price_history_4h): 30d
// - 8h OHLCV/close summaries (price_history_8h): 90d
// - Daily OHLCV/close summaries (price_history_daily): permanent
// - 3d OHLCV/close summaries (price_history_3d): permanent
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
import { resolveHistoryAndOpsDbs } from '../db/market-history-store.js';

export const HOUR_SEC = 3600;
export const FOUR_HOUR_SEC = 14400;
export const EIGHT_HOUR_SEC = 28800;
export const DAY_SEC = 86400;
export const THREE_DAY_SEC = 259200;
export const DEFAULT_CLEANUP_BATCH_LIMIT = 2000;
export const DEFAULT_CLEANUP_MAX_BATCHES = 10;
const MIN_VALID_TS = 1500000000;
const DB_BATCH_CHUNK = 100;
const DELETE_IN_CHUNK = 80;
const CANONICAL_STEP_TABLES = new Set(['price_history_4h', 'price_history_8h', 'price_history_3d']);

let rollupCacheEpoch = 0;
let rollupDbStateMap = new WeakMap();

function getRollupDbState(db) {
  if (!db || typeof db !== 'object') {
    return { epoch: rollupCacheEpoch, lastIncrementalRollupHour: 0, timeframeBucketsBootstrapped: false };
  }
  let st = rollupDbStateMap.get(db);
  if (!st || st.epoch !== rollupCacheEpoch) {
    st = { epoch: rollupCacheEpoch, lastIncrementalRollupHour: 0, timeframeBucketsBootstrapped: false };
    rollupDbStateMap.set(db, st);
  }
  return st;
}

export function resetRollupState(db = null) {
  if (db && typeof db === 'object') {
    rollupDbStateMap.delete(db);
    return;
  }
  rollupCacheEpoch += 1;
  rollupDbStateMap = new WeakMap();
}

export function getHourBucketTs(ts) {
  return Math.floor(Number(ts) / HOUR_SEC) * HOUR_SEC;
}

export function get4hBucketTs(ts) {
  return Math.floor(Number(ts) / FOUR_HOUR_SEC) * FOUR_HOUR_SEC;
}

export function get8hBucketTs(ts) {
  return Math.floor(Number(ts) / EIGHT_HOUR_SEC) * EIGHT_HOUR_SEC;
}

export function getDayBucketTs(ts) {
  return Math.floor(Number(ts) / DAY_SEC) * DAY_SEC;
}

export function get3dBucketTs(ts) {
  return Math.floor(Number(ts) / THREE_DAY_SEC) * THREE_DAY_SEC;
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

function buildGroupedHourlyDeleteStmts(db, rows, tableName = 'price_history_hourly', includeSrc = true) {
  const byAssetSrc = new Map();
  for (const r of rows) {
    const key = includeSrc ? `${r.assetId}\u0000${r.rawSrc}` : r.assetId;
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
      if (includeSrc) {
        stmts.push(
          db
            .prepare(`DELETE FROM ${tableName} WHERE asset_id = ? AND src = ? AND bucket_ts IN (${placeholders})`)
            .bind(assetId, rawSrc, ...slice)
        );
      } else {
        stmts.push(
          db
            .prepare(`DELETE FROM ${tableName} WHERE asset_id = ? AND bucket_ts IN (${placeholders})`)
            .bind(assetId, ...slice)
        );
      }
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
    const closeVal = Number(hr?.closePrice);
    if (!hr?.assetId || !Number.isFinite(closeVal) || !(closeVal > 0)) continue;
    const dayTs = getDayBucketTs(hr.bucketTs);
    if (!Number.isFinite(dayTs) || dayTs <= MIN_VALID_TS) continue;
    const key = makeBucketKey(hr.assetId, dayTs, hr.src);
    const openRaw = Number(hr.openPrice);
    const highRaw = Number(hr.highPrice);
    const lowRaw = Number(hr.lowPrice);
    const openVal = Number.isFinite(openRaw) && openRaw > 0 ? openRaw : closeVal;
    const maxOC = Math.max(openVal, closeVal);
    const minOC = Math.min(openVal, closeVal);
    const highVal = Number.isFinite(highRaw) && highRaw > 0 ? Math.max(highRaw, maxOC) : maxOC;
    const lowVal = Number.isFinite(lowRaw) && lowRaw > 0 ? Math.min(lowRaw, minOC) : minOC;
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

function makeAssetBucketKey(assetId, bucketTs) {
  return `${assetId}\u0000${bucketTs}`;
}

export function aggregateRowsToCanonicalStepBuckets(rows, stepSec) {
  if (!Array.isArray(rows) || !rows.length || !(stepSec > 0)) return [];
  const normRows = [];
  for (const r of rows) {
    const assetId = String(r?.assetId || r?.asset_id || '').trim();
    const rawTs = Math.floor(Number(r?.bucketTs ?? r?.dayTs ?? r?.bucket_ts ?? r?.day_ts ?? r?.t ?? 0));
    const closePrice = preservePricePrecision(r?.closePrice ?? r?.price);
    if (!assetId || !(rawTs > MIN_VALID_TS) || !Number.isFinite(closePrice) || !(closePrice > 0)) continue;
    const bucketTs = Math.floor(rawTs / stepSec) * stepSec;
    const src = normalizeHistorySourceTag(r?.src);
    const openRaw = preservePricePrecision(r?.openPrice ?? r?.open_price);
    const highRaw = preservePricePrecision(r?.highPrice ?? r?.high_price);
    const lowRaw = preservePricePrecision(r?.lowPrice ?? r?.low_price);
    const openPrice = Number.isFinite(openRaw) && openRaw > 0 ? openRaw : closePrice;
    const maxOC = Math.max(openPrice, closePrice);
    const minOC = Math.min(openPrice, closePrice);
    const highPrice = Number.isFinite(highRaw) && highRaw > 0 ? Math.max(highRaw, maxOC) : maxOC;
    const lowPrice = Number.isFinite(lowRaw) && lowRaw > 0 ? Math.min(lowRaw, minOC) : minOC;
    const samples = Math.max(1, Math.floor(Number(r?.samples) || 1));
    const ot = Math.floor(Number(r?.openTs ?? r?.open_ts ?? 0));
    const ct = Math.floor(Number(r?.closeTs ?? r?.close_ts ?? 0));
    const openTs = ot > MIN_VALID_TS ? ot : rawTs;
    const closeTs = ct > MIN_VALID_TS ? ct : rawTs;
    normRows.push({
      assetId,
      rawTs,
      bucketTs,
      src,
      openPrice,
      highPrice,
      lowPrice,
      closePrice,
      openTs,
      closeTs,
      samples
    });
  }
  if (!normRows.length) return [];

  normRows.sort((a, b) => a.rawTs - b.rawTs || a.closeTs - b.closeTs || a.assetId.localeCompare(b.assetId));

  // گروه‌بندی نخست بر اساس (assetId, bucketTs, src) و سپس انتخاب منبع هم‌خوان و بدون پرت برای کلید یکتای (asset_id, bucket_ts)
  const byBucketSrc = new Map();
  const assetSrcStats = new Map();
  for (const row of normRows) {
    const srcKey = `${row.assetId}\u0000${row.src}`;
    const prevStats = assetSrcStats.get(srcKey) || { assetId: row.assetId, src: row.src, samples: 0, lastTs: 0 };
    prevStats.samples += row.samples;
    if (row.closeTs > prevStats.lastTs) prevStats.lastTs = row.closeTs;
    assetSrcStats.set(srcKey, prevStats);

    const k = makeBucketKey(row.assetId, row.bucketTs, row.src);
    let agg = byBucketSrc.get(k);
    if (!agg) {
      agg = {
        key: makeAssetBucketKey(row.assetId, row.bucketTs),
        assetId: row.assetId,
        bucketTs: row.bucketTs,
        src: row.src,
        openPrice: row.openPrice,
        highPrice: row.highPrice,
        lowPrice: row.lowPrice,
        closePrice: row.closePrice,
        openTs: row.openTs,
        closeTs: row.closeTs,
        samples: row.samples
      };
      byBucketSrc.set(k, agg);
    } else {
      if (row.openTs > MIN_VALID_TS && (agg.openTs <= MIN_VALID_TS || row.openTs < agg.openTs)) {
        agg.openTs = row.openTs;
        agg.openPrice = row.openPrice;
      }
      if (row.highPrice > agg.highPrice) agg.highPrice = row.highPrice;
      if (row.lowPrice < agg.lowPrice) agg.lowPrice = row.lowPrice;
      if (row.closeTs >= agg.closeTs) {
        agg.closeTs = row.closeTs;
        agg.closePrice = row.closePrice;
      }
      agg.samples += row.samples;
    }
  }

  const dominantSrcByAsset = new Map();
  for (const st of assetSrcStats.values()) {
    if (!st.src) continue;
    const cur = dominantSrcByAsset.get(st.assetId);
    if (!cur || st.samples > cur.samples || (st.samples === cur.samples && st.lastTs > cur.lastTs)) {
      dominantSrcByAsset.set(st.assetId, st);
    }
  }

  const candidatesByBucket = new Map();
  const refPricesByAsset = new Map();
  for (const agg of byBucketSrc.values()) {
    const abKey = makeAssetBucketKey(agg.assetId, agg.bucketTs);
    let list = candidatesByBucket.get(abKey);
    if (!list) {
      list = [];
      candidatesByBucket.set(abKey, list);
    }
    list.push(agg);
    const domSrc = dominantSrcByAsset.get(agg.assetId)?.src || '';
    if (!domSrc || agg.src === domSrc) {
      let rp = refPricesByAsset.get(agg.assetId);
      if (!rp) {
        rp = [];
        refPricesByAsset.set(agg.assetId, rp);
      }
      rp.push([agg.bucketTs, agg.closePrice]);
    }
  }
  for (const rp of refPricesByAsset.values()) {
    rp.sort((a, b) => a[0] - b[0]);
  }

  const findNearestRefPrice = (assetId, bucketTs) => {
    const rp = refPricesByAsset.get(assetId);
    if (!rp || !rp.length) return 0;
    let best = rp[0];
    let bestDist = Math.abs(best[0] - bucketTs);
    for (let i = 1; i < rp.length; i++) {
      const dist = Math.abs(rp[i][0] - bucketTs);
      if (dist <= bestDist) {
        best = rp[i];
        bestDist = dist;
      }
    }
    return best[1] || 0;
  };

  const out = [];
  for (const list of candidatesByBucket.values()) {
    if (list.length === 1) {
      const only = list[0];
      const domStat = dominantSrcByAsset.get(only.assetId);
      const domSrc = domStat?.src || '';
      if (!domSrc || !only.src || only.src === domSrc) {
        out.push(only);
      } else {
        const refP = findNearestRefPrice(only.assetId, only.bucketTs);
        const srcTotalSamples = assetSrcStats.get(`${only.assetId}\u0000${only.src}`)?.samples || only.samples;
        const maxDiff = srcTotalSamples >= 4 ? 0.25 : 0.08;
        if (!(refP > 0) || Math.abs(only.closePrice - refP) / refP <= maxDiff) {
          out.push(only);
        }
      }
      continue;
    }
    const assetId = list[0].assetId;
    const domSrc = dominantSrcByAsset.get(assetId)?.src || '';
    const domHit = domSrc ? list.find((a) => a.src === domSrc) : null;
    const refP = domHit?.closePrice || findNearestRefPrice(assetId, list[0].bucketTs);
    list.sort((a, b) => b.closeTs - a.closeTs || b.samples - a.samples);
    const newerValid = refP > 0
      ? list.find((a) => Math.abs(a.closePrice - refP) / refP <= 0.08)
      : list[0];
    if (newerValid) {
      out.push(newerValid);
    } else if (domHit) {
      out.push(domHit);
    }
  }

  out.sort((a, b) => a.bucketTs - b.bucketTs || a.assetId.localeCompare(b.assetId));
  return out;
}

async function fetchExistingCanonicalStepMap(db, tableName, bucketRanges) {
  const map = new Map();
  if (!CANONICAL_STEP_TABLES.has(tableName)) return map;
  for (const [startTs, endTs] of bucketRanges) {
    const res = await db
      .prepare(
        `SELECT asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, open_ts, close_ts
         FROM ${tableName} WHERE bucket_ts >= ? AND bucket_ts < ? ORDER BY bucket_ts ASC`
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
      map.set(makeAssetBucketKey(assetId, bucketTs), {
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

async function upsertCanonicalStepBuckets(db, tableName, aggregates, stepSec, updatedAt, opts = {}) {
  if (!CANONICAL_STEP_TABLES.has(tableName) || !aggregates.length) return 0;
  const uniqueBuckets = [...new Set(aggregates.map((a) => a.bucketTs))].sort((a, b) => a - b);
  const bucketRanges = buildContiguousRanges(uniqueBuckets, stepSec);
  const existingMap = await fetchExistingCanonicalStepMap(db, tableName, bucketRanges);
  const stmts = [];
  for (const agg of aggregates) {
    const prev = existingMap.get(makeAssetBucketKey(agg.assetId, agg.bucketTs));
    if (prev && prev.src && agg.src && prev.src !== agg.src && prev.closePrice > 0) {
      const diffRatio = Math.abs(agg.closePrice - prev.closePrice) / prev.closePrice;
      if (diffRatio > 0.12 && opts.verifiedFullRecompute !== true) {
        continue;
      }
    }
    const next = mergeWithExistingSummary(agg, prev, { verifiedFullRecompute: opts.verifiedFullRecompute === true });
    const srcChanged = Boolean(prev && agg.src && agg.src !== prev.src);
    if (!next.changed && !srcChanged) continue;
    stmts.push(
      db
        .prepare(
          `INSERT INTO ${tableName} (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, updated_at, open_ts, close_ts)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(asset_id, bucket_ts) DO UPDATE SET
             price = excluded.price,
             open_price = excluded.open_price,
             high_price = excluded.high_price,
             low_price = excluded.low_price,
             samples = excluded.samples,
             src = CASE WHEN excluded.src != '' THEN excluded.src ELSE ${tableName}.src END,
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
  }
  if (!stmts.length) return 0;
  await runStatementChunks(db, stmts);
  return stmts.length;
}

async function syncCanonicalStepBucketsFromSourceTables(
  db,
  {
    minTs = 0,
    maxTs = 0,
    minDayTs = 0,
    maxDayTs = 0,
    nowSec = nowS(),
    useTsCols = true,
    include4h = true,
    include8h = true,
    include3d = true,
    verifiedFullSubdaily = false
  } = {}
) {
  let rolled4h = 0;
  let rolled8h = 0;
  let rolled3d = 0;

  if ((include4h || include8h) && maxTs > minTs && minTs > MIN_VALID_TS) {
    const stepAlign = include8h ? EIGHT_HOUR_SEC : FOUR_HOUR_SEC;
    const hStart = Math.floor(minTs / stepAlign) * stepAlign;
    const hEnd = Math.ceil(maxTs / stepAlign) * stepAlign;
    const hourlyMap = await fetchExistingHourlyMap(db, [[hStart, hEnd]], useTsCols);
    const hourlyRows = [...hourlyMap.values()];
    if (hourlyRows.length) {
      if (include4h) {
        const b4hAggs = aggregateRowsToCanonicalStepBuckets(hourlyRows, FOUR_HOUR_SEC);
        rolled4h = await upsertCanonicalStepBuckets(db, 'price_history_4h', b4hAggs, FOUR_HOUR_SEC, nowSec, {
          verifiedFullRecompute: verifiedFullSubdaily
        });
      }
      if (include8h) {
        const b8hAggs = aggregateRowsToCanonicalStepBuckets(hourlyRows, EIGHT_HOUR_SEC);
        rolled8h = await upsertCanonicalStepBuckets(db, 'price_history_8h', b8hAggs, EIGHT_HOUR_SEC, nowSec, {
          verifiedFullRecompute: verifiedFullSubdaily
        });
      }
    }
  }

  if (include3d) {
    const dStartBase = minDayTs > MIN_VALID_TS ? minDayTs : minTs;
    const dEndBase = maxDayTs > MIN_VALID_TS ? maxDayTs : maxTs;
    if (dEndBase > dStartBase && dStartBase > MIN_VALID_TS) {
      const d3Start = get3dBucketTs(dStartBase);
      const d3End = get3dBucketTs(dEndBase) + THREE_DAY_SEC;
      const dailyMap = await fetchExistingDailyMap(db, [[d3Start, d3End]], useTsCols);
      const dailyRows = [...dailyMap.values()];
      if (dailyRows.length) {
        const b3dAggs = aggregateRowsToCanonicalStepBuckets(dailyRows, THREE_DAY_SEC);
        rolled3d = await upsertCanonicalStepBuckets(db, 'price_history_3d', b3dAggs, THREE_DAY_SEC, nowSec);
      }
    }
  }

  return { rolled4h, rolled8h, rolled3d };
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

  let rolled4h = 0;
  let rolled8h = 0;
  let rolled3d = 0;
  if (touchedDays.size > 0) {
    try {
      const minTouchedDay = Math.min(...touchedDays);
      const maxTouchedDay = Math.max(...touchedDays) + DAY_SEC;
      const synced = await syncCanonicalStepBucketsFromSourceTables(db, {
        minTs: initialCursorTs,
        maxTs: Math.max(endTs, scanReachedTs),
        minDayTs: minTouchedDay,
        maxDayTs: maxTouchedDay,
        nowSec: updatedAt,
        useTsCols,
        include4h: true,
        include8h: true,
        include3d: true
      });
      rolled4h = synced.rolled4h;
      rolled8h = synced.rolled8h;
      rolled3d = synced.rolled3d;
    } catch {}
  }

  return { rolledHourly, rolledDaily, rolled4h, rolled8h, rolled3d };
}

// تبدیل ایمن داده‌های خام منقضی به خلاصه ساعتی و روزانه و حذف فقط پس از راستی‌آزمایی در D1؛
// سپس پاک‌سازی ایمن ردیف‌های ساعتی، ۴ ساعته و ۸ ساعته منقضی پس از راستی‌آزمایی خلاصه روزانه دائمی.
export async function rollupAndPrunePriceHistory(env, opts = {}) {
  const result = {
    ok: true,
    rawCutoffTs: 0,
    hourlyCutoffTs: 0,
    b4hCutoffTs: 0,
    b8hCutoffTs: 0,
    rolledHourly: 0,
    rolled4h: 0,
    rolled8h: 0,
    rolledDaily: 0,
    rolled3d: 0,
    deletedRaw: 0,
    deletedInvalidRaw: 0,
    deletedHourly: 0,
    deleted4h: 0,
    deleted8h: 0,
    skippedUnverifiedRaw: 0,
    skippedUnverifiedHourly: 0,
    skippedUnverified4h: 0,
    skippedUnverified8h: 0,
    batches: 0,
    hasMoreRaw: false,
    hasMoreHourly: false,
    hasMore4h: false,
    hasMore8h: false,
    errors: []
  };
  const { historyDb } = resolveHistoryAndOpsDbs(env);
  if (!historyDb) {
    return { ...result, ok: false, reason: 'no_db' };
  }

  const isSameAsOps = Boolean(env?.DB && historyDb === env.DB);
  if (opts.skipEnsureSchema !== true && isSameAsOps && !isSchemaMigrationsEnsured(env, historyDb)) {
    let migRes = null;
    try {
      migRes = await ensureDatabaseMigrations(env, { db: historyDb });
    } catch (err) {
      migRes = { ok: false, errors: [String(err?.message || err)] };
    }
    if (!isSchemaMigrationsEnsured(env, historyDb) || !migRes?.ok) {
      return {
        ...result,
        ok: false,
        reason: 'migration_not_ready',
        errors: Array.isArray(migRes?.errors) && migRes.errors.length ? [...migRes.errors] : ['migration_not_ready']
      };
    }
  }

  const nowSec = Math.floor(Number(opts.nowSec) || nowS());
  const rawDaysInput = opts.keepRawDays ?? opts.keepDays ?? env.PRICE_HISTORY_DAYS;
  const keepRawDays =
    rawDaysInput != null && Number(rawDaysInput) > 0
      ? Math.max(1, Math.min(14, Math.floor(Number(rawDaysInput))))
      : 7;
  const hourlyDaysInput = opts.keepHourlyDays ?? env.PRICE_HISTORY_HOURLY_DAYS;
  const keepHourlyDays =
    hourlyDaysInput != null && Number(hourlyDaysInput) > 0
      ? Math.max(7, Math.min(3650, Math.floor(Number(hourlyDaysInput))))
      : 365;
  const b4hDaysInput = opts.keep4hDays ?? env.PRICE_HISTORY_4H_DAYS;
  const keep4hDays =
    b4hDaysInput != null && Number(b4hDaysInput) > 0
      ? Math.max(7, Math.min(365, Math.floor(Number(b4hDaysInput))))
      : 30;
  const b8hDaysInput = opts.keep8hDays ?? env.PRICE_HISTORY_8H_DAYS;
  const keep8hDays =
    b8hDaysInput != null && Number(b8hDaysInput) > 0
      ? Math.max(14, Math.min(730, Math.floor(Number(b8hDaysInput))))
      : 90;

  const batchLimit = Math.max(50, Math.min(2500, Math.floor(Number(opts.batchLimit) || DEFAULT_CLEANUP_BATCH_LIMIT)));
  const maxBatches = Math.max(1, Math.min(60, Math.floor(Number(opts.maxBatches) || DEFAULT_CLEANUP_MAX_BATCHES)));
  const recentHours = Math.max(1, Math.min(168, Math.floor(Number(opts.recentWindowHours) || 48)));

  const rawCutoffTs = nowSec - keepRawDays * DAY_SEC;
  const hourlyCutoffTs = getDayBucketTs(nowSec - keepHourlyDays * DAY_SEC);
  const b4hCutoffTs = getDayBucketTs(nowSec - keep4hDays * DAY_SEC);
  const b8hCutoffTs = getDayBucketTs(nowSec - keep8hDays * DAY_SEC);
  result.rawCutoffTs = rawCutoffTs;
  result.hourlyCutoffTs = hourlyCutoffTs;
  result.b4hCutoffTs = b4hCutoffTs;
  result.b8hCutoffTs = b8hCutoffTs;

  const useSrcCol = await hasPriceHistorySrcColumn(env, historyDb);
  const useTsCols = await hasRollupTimestampColumns(env, historyDb);
  const rawCols = useSrcCol ? 'asset_id, t, price, src' : 'asset_id, t, price';

  // ۱. تبدیل پنجره فعال اخیر (پیش از انقضا) تا خلاصه‌های ساعتی، ۴ ساعته، ۸ ساعته، روزانه و ۳ روزه همیشه به‌روز باشند
  try {
    const recentStartTs = Math.max(rawCutoffTs, nowSec - recentHours * HOUR_SEC);
    const recentRes = await rollupRecentRawWindow(historyDb, recentStartTs, nowSec + 60, useSrcCol, nowSec, useTsCols, rawCutoffTs);
    result.rolledHourly += recentRes.rolledHourly;
    result.rolledDaily += recentRes.rolledDaily;
    result.rolled4h += recentRes.rolled4h || 0;
    result.rolled8h += recentRes.rolled8h || 0;
    result.rolled3d += recentRes.rolled3d || 0;
  } catch (err) {
    result.errors.push(`recent_rollup: ${String(err?.message || err)}`);
  }

  // ۲. تبدیل دسته‌ای داده‌های خام منقضی، راستی‌آزمایی در جداول ساعتی و روزانه، و سپس حذف ایمن
  let rawLoopCompletedAllBatches = true;
  for (let b = 0; b < maxBatches; b++) {
    let expiredRaw = [];
    try {
      const q = await historyDb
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

    let processRows = expiredRaw;
    let singleHourOverride = false;
    if (expiredRaw.length === batchLimit) {
      const firstHourTs = getHourBucketTs(expiredRaw[0].t);
      const lastHourTs = getHourBucketTs(expiredRaw[expiredRaw.length - 1].t);
      if (lastHourTs > firstHourTs && Number.isFinite(firstHourTs)) {
        processRows = expiredRaw.filter((r) => Math.floor(Number(r.t)) < lastHourTs);
      } else if (Number.isFinite(firstHourTs)) {
        singleHourOverride = true;
        const singleQ = await historyDb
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
        const fullHourTicks = (await fetchRawTicksInRanges(historyDb, hourRanges, useSrcCol)).filter((r) =>
          touchedHourSet.has(getHourBucketTs(r.t))
        );
        const hourlyAggs = aggregateRawTicksToHourly(fullHourTicks);
        result.rolledHourly += await upsertHourlyAggregates(historyDb, hourlyAggs, nowSec, useTsCols);

        const touchedDays = new Set(hourlyAggs.map((a) => getDayBucketTs(a.bucketTs)));
        const dailyOut = await rebuildDailyFromHourlyForDays(historyDb, touchedDays, nowSec, useTsCols);
        result.rolledDaily += dailyOut.rolledDaily;

        if (touchedDays.size > 0 && uniqueHourBuckets.length > 0) {
          try {
            const minH = uniqueHourBuckets[0];
            const maxH = uniqueHourBuckets[uniqueHourBuckets.length - 1] + HOUR_SEC;
            const minD = Math.min(...touchedDays);
            const maxD = Math.max(...touchedDays) + DAY_SEC;
            const synced = await syncCanonicalStepBucketsFromSourceTables(historyDb, {
              minTs: minH,
              maxTs: maxH,
              minDayTs: minD,
              maxDayTs: maxD,
              nowSec,
              useTsCols,
              include4h: minH >= b4hCutoffTs,
              include8h: minH >= b8hCutoffTs,
              include3d: true
            });
            result.rolled4h += synced.rolled4h;
            result.rolled8h += synced.rolled8h;
            result.rolled3d += synced.rolled3d;
          } catch {}
        }

        // گیت راستی‌آزمایی مستقل از D1 پیش از هرگونه DELETE
        const verifiedHourly = await fetchExistingHourlyMap(historyDb, hourRanges, useTsCols);
        const dayRanges = buildContiguousRanges([...touchedDays].sort((a, b) => a - b), DAY_SEC);
        const verifiedDaily = await fetchExistingDailyMap(historyDb, dayRanges, useTsCols);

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
        await runStatementChunks(historyDb, buildGroupedRawDeleteStmts(historyDb, toDeleteRaw));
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
      const rem = await historyDb
        .prepare('SELECT 1 AS has_more FROM price_history_v2 WHERE t < ? LIMIT 1')
        .bind(rawCutoffTs)
        .first();
      result.hasMoreRaw = Boolean(rem);
    } catch {
      result.hasMoreRaw = rawLoopCompletedAllBatches;
    }
  }

  // ۳. پاک‌سازی ایمن ردیف‌های ساعتی منقضی پس از تبدیل به ۴ ساعته/۸ ساعته (در صورت نیاز) و خلاصه روزانه دائمی
  let hourlyLoopCompletedAllBatches = true;
  for (let b = 0; b < maxBatches; b++) {
    let expiredHourly = [];
    try {
      const q = await historyDb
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
        const singleDayQ = await historyDb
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
        const dailyOut = await rebuildDailyFromHourlyForDays(historyDb, touchedDays, nowSec, useTsCols);
        result.rolledDaily += dailyOut.rolledDaily;

        if (touchedDays.size > 0) {
          try {
            const minH = validHourly[0].bucketTs;
            const maxH = validHourly[validHourly.length - 1].bucketTs + HOUR_SEC;
            const minD = Math.min(...touchedDays);
            const maxD = Math.max(...touchedDays) + DAY_SEC;
            const synced = await syncCanonicalStepBucketsFromSourceTables(historyDb, {
              minTs: minH,
              maxTs: maxH,
              minDayTs: minD,
              maxDayTs: maxD,
              nowSec,
              useTsCols,
              include4h: minH >= b4hCutoffTs,
              include8h: minH >= b8hCutoffTs,
              include3d: true
            });
            result.rolled4h += synced.rolled4h;
            result.rolled8h += synced.rolled8h;
            result.rolled3d += synced.rolled3d;
          } catch {}
        }

        const dayRanges = buildContiguousRanges([...touchedDays].sort((a, b) => a - b), DAY_SEC);
        const verifiedDaily = await fetchExistingDailyMap(historyDb, dayRanges, useTsCols);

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
        await runStatementChunks(historyDb, buildGroupedHourlyDeleteStmts(historyDb, toDeleteHourly, 'price_history_hourly', true));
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
      const rem = await historyDb
        .prepare('SELECT 1 AS has_more FROM price_history_hourly WHERE bucket_ts < ? LIMIT 1')
        .bind(hourlyCutoffTs)
        .first();
      result.hasMoreHourly = Boolean(rem);
    } catch {
      result.hasMoreHourly = hourlyLoopCompletedAllBatches;
    }
  }

  // ۴ و ۵. پاک‌سازی ایمن ردیف‌های ۴ ساعته (>۳۰ روز) و ۸ ساعته (>۹۰ روز) فقط پس از راستی‌آزمایی در خلاصه روزانه دائمی (و همگام‌سازی ۳ روزه)
  const pruneStepTable = async (tableName, cutoffTs, stepSec) => {
    let deletedCount = 0;
    let unverifiedTotal = 0;
    let hasMore = false;
    let loopCompletedAll = true;

    for (let b = 0; b < maxBatches; b++) {
      let expiredRows = [];
      try {
        const q = await historyDb
          .prepare(
            `SELECT asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, open_ts, close_ts FROM ${tableName} WHERE bucket_ts < ? ORDER BY bucket_ts ASC LIMIT ?`
          )
          .bind(cutoffTs, batchLimit)
          .all();
        expiredRows = q?.results || [];
      } catch (err) {
        result.errors.push(`select_expired_${tableName}: ${String(err?.message || err)}`);
        loopCompletedAll = false;
        break;
      }
      if (!expiredRows.length) {
        loopCompletedAll = false;
        break;
      }
      result.batches += 1;

      const validRows = [];
      const invalidRows = [];
      for (const r of expiredRows) {
        const assetId = String(r?.asset_id || '').trim();
        const bucketTs = Math.floor(Number(r?.bucket_ts));
        const price = preservePricePrecision(r?.price);
        const src = normalizeHistorySourceTag(r?.src);
        const highPrice = preservePricePrecision(r?.high_price) || price;
        const lowPrice = preservePricePrecision(r?.low_price) || price;
        const openPrice = preservePricePrecision(r?.open_price) || price;
        const samples = Math.max(1, Math.floor(Number(r?.samples) || 1));
        const openTs = Math.floor(Number(r?.open_ts || 0));
        const closeTs = Math.floor(Number(r?.close_ts || 0));
        if (assetId && Number.isFinite(bucketTs) && bucketTs > MIN_VALID_TS && Number.isFinite(price) && price > 0) {
          validRows.push({
            assetId,
            bucketTs,
            price,
            closePrice: price,
            openPrice,
            highPrice: Math.max(highPrice, price),
            lowPrice: Math.min(lowPrice, price),
            openTs: openTs > MIN_VALID_TS ? openTs : bucketTs,
            closeTs: closeTs > MIN_VALID_TS ? closeTs : bucketTs,
            samples,
            src
          });
        } else if (r?.asset_id !== undefined && r?.bucket_ts !== undefined) {
          invalidRows.push({ assetId: String(r.asset_id), bucketTs: Number(r.bucket_ts) });
        }
      }

      let deletable = [];
      let unverified = 0;

      if (validRows.length) {
        const touchedDays = new Set(validRows.map((r) => getDayBucketTs(r.bucketTs)));
        const dayRanges = buildContiguousRanges([...touchedDays].sort((a, b) => a - b), DAY_SEC);
        try {
          let verifiedDaily = await fetchExistingDailyMap(historyDb, dayRanges, useTsCols);
          const missingRows = validRows.filter((r) => {
            const dRow = verifiedDaily.get(makeBucketKey(r.assetId, getDayBucketTs(r.bucketTs), r.src));
            return !(dRow && dRow.closePrice > 0 && dRow.samples >= 1 && dRow.highPrice >= r.highPrice && dRow.lowPrice <= r.lowPrice);
          });
          if (missingRows.length) {
            const dailyFallbackAggs = aggregateHourlyRowsToDaily(missingRows);
            const fallbackStmts = [];
            for (const agg of dailyFallbackAggs) {
              const prev = verifiedDaily.get(agg.key);
              const next = mergeWithExistingSummary(agg, prev, { verifiedFullRecompute: false });
              if (!next.changed) continue;
              fallbackStmts.push(
                historyDb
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
                    nowSec,
                    Number(next.openTs || 0),
                    Number(next.closeTs || 0)
                  )
              );
            }
            if (fallbackStmts.length) {
              await runStatementChunks(historyDb, fallbackStmts);
              result.rolledDaily += fallbackStmts.length;
              verifiedDaily = await fetchExistingDailyMap(historyDb, dayRanges, useTsCols);
            }
          }

          if (touchedDays.size > 0) {
            try {
              const synced3d = await syncCanonicalStepBucketsFromSourceTables(historyDb, {
                minDayTs: Math.min(...touchedDays),
                maxDayTs: Math.max(...touchedDays) + DAY_SEC,
                nowSec,
                useTsCols,
                include4h: false,
                include8h: false,
                include3d: true
              });
              result.rolled3d += synced3d.rolled3d;
            } catch {}
          }

          for (const r of validRows) {
            const dRow = verifiedDaily.get(makeBucketKey(r.assetId, getDayBucketTs(r.bucketTs), r.src));
            if (
              dRow &&
              dRow.closePrice > 0 &&
              dRow.samples >= 1 &&
              dRow.highPrice >= r.highPrice &&
              dRow.lowPrice <= r.lowPrice
            ) {
              deletable.push(r);
            } else {
              unverified += 1;
            }
          }
        } catch (err) {
          result.errors.push(`${tableName}_verify: ${String(err?.message || err)}`);
          unverified = validRows.length;
          deletable = [];
        }
      }

      unverifiedTotal += unverified;
      const toDelete = [...deletable, ...invalidRows];
      if (toDelete.length) {
        try {
          await runStatementChunks(historyDb, buildGroupedHourlyDeleteStmts(historyDb, toDelete, tableName, false));
          deletedCount += deletable.length;
        } catch (err) {
          result.errors.push(`delete_${tableName}: ${String(err?.message || err)}`);
          loopCompletedAll = false;
          break;
        }
      }

      if (unverified > 0 || expiredRows.length < batchLimit) {
        loopCompletedAll = false;
        break;
      }
    }

    if (loopCompletedAll || unverifiedTotal > 0) {
      try {
        const rem = await historyDb
          .prepare(`SELECT 1 AS has_more FROM ${tableName} WHERE bucket_ts < ? LIMIT 1`)
          .bind(cutoffTs)
          .first();
        hasMore = Boolean(rem);
      } catch {
        hasMore = loopCompletedAll;
      }
    }
    return { deletedCount, unverifiedTotal, hasMore, stepSec };
  };

  const b4hPrune = await pruneStepTable('price_history_4h', b4hCutoffTs, FOUR_HOUR_SEC);
  result.deleted4h = b4hPrune.deletedCount;
  result.skippedUnverified4h = b4hPrune.unverifiedTotal;
  result.hasMore4h = b4hPrune.hasMore;

  const b8hPrune = await pruneStepTable('price_history_8h', b8hCutoffTs, EIGHT_HOUR_SEC);
  result.deleted8h = b8hPrune.deletedCount;
  result.skippedUnverified8h = b8hPrune.unverifiedTotal;
  result.hasMore8h = b8hPrune.hasMore;

  result.ok =
    result.errors.length === 0 &&
    result.skippedUnverifiedRaw === 0 &&
    result.skippedUnverifiedHourly === 0 &&
    result.skippedUnverified4h === 0 &&
    result.skippedUnverified8h === 0;
  return result;
}

// تجمیع سبک و ساعتی کندل‌های 1h/4h/8h/1d/3d برای کاهش شدید خواندن و نوشتن در پلن رایگان Cloudflare D1
export async function runHourlyIncrementalRollup(env, opts = {}) {
  const { historyDb } = resolveHistoryAndOpsDbs(env);
  if (!historyDb) {
    return { ok: false, reason: 'no_db', bootstrapped: false };
  }
  const isSameAsOps = Boolean(env?.DB && historyDb === env.DB);
  if (opts.skipEnsureSchema !== true && isSameAsOps && !isSchemaMigrationsEnsured(env, historyDb)) {
    let migRes = null;
    try {
      migRes = await ensureDatabaseMigrations(env, { db: historyDb });
    } catch (err) {
      migRes = { ok: false, errors: [String(err?.message || err)] };
    }
    if (!isSchemaMigrationsEnsured(env, historyDb) || !migRes?.ok) {
      return { ok: false, reason: 'migration_not_ready', bootstrapped: false };
    }
  }

  const st = getRollupDbState(historyDb);
  const nowSec = Math.floor(Number(opts.nowSec) || nowS());
  const hourBucket = getHourBucketTs(nowSec);
  if (!opts.force && st.timeframeBucketsBootstrapped && st.lastIncrementalRollupHour === hourBucket) {
    return { ok: true, skipped: 'same_hour', bootstrapped: false, hourBucket };
  }

  const useSrcCol = await hasPriceHistorySrcColumn(env, historyDb);
  const useTsCols = await hasRollupTimestampColumns(env, historyDb);
  const keepRawDays = Math.max(1, Math.min(14, Number(opts.keepRawDays || env.PRICE_HISTORY_DAYS) || 7));
  const rawCutoffTs = getHourBucketTs(nowSec - keepRawDays * DAY_SEC);

  let didBootstrap = false;
  let rolledHourly = 0;
  let rolledDaily = 0;
  let rolled4h = 0;
  let rolled8h = 0;
  let rolled3d = 0;

  try {
    if (!st.timeframeBucketsBootstrapped) {
      const existing4h = await historyDb.prepare('SELECT 1 AS ok FROM price_history_4h LIMIT 1').first().catch(() => null);
      if (!existing4h) {
        const [hasRaw, hasHourly, hasDaily] = await Promise.all([
          historyDb.prepare('SELECT 1 AS ok FROM price_history_v2 LIMIT 1').first().catch(() => null),
          historyDb.prepare('SELECT 1 AS ok FROM price_history_hourly LIMIT 1').first().catch(() => null),
          historyDb.prepare('SELECT 1 AS ok FROM price_history_daily LIMIT 1').first().catch(() => null)
        ]);
        if (hasRaw || hasHourly || hasDaily) {
          didBootstrap = true;
          if (hasRaw) {
            const rawStartTs = Math.max(MIN_VALID_TS, nowSec - Math.max(3, keepRawDays) * DAY_SEC);
            const rawBootRes = await rollupRecentRawWindow(
              historyDb,
              rawStartTs,
              nowSec + 60,
              useSrcCol,
              nowSec,
              useTsCols,
              rawCutoffTs
            );
            rolledHourly += rawBootRes.rolledHourly;
            rolledDaily += rawBootRes.rolledDaily;
            rolled4h += rawBootRes.rolled4h || 0;
            rolled8h += rawBootRes.rolled8h || 0;
            rolled3d += rawBootRes.rolled3d || 0;
          }
          const b8hDays = Math.max(14, Math.min(730, Number(opts.keep8hDays || env.PRICE_HISTORY_8H_DAYS) || 90));
          const b4hDays = Math.max(7, Math.min(365, Number(opts.keep4hDays || env.PRICE_HISTORY_4H_DAYS) || 30));
          if (hasHourly) {
            const hourlyStart4h = nowSec - b4hDays * DAY_SEC;
            const hourlyStart8h = nowSec - b8hDays * DAY_SEC;
            const s4h = await syncCanonicalStepBucketsFromSourceTables(historyDb, {
              minTs: hourlyStart4h,
              maxTs: nowSec + 60,
              nowSec,
              useTsCols,
              include4h: true,
              include8h: false,
              include3d: false
            });
            const s8h = await syncCanonicalStepBucketsFromSourceTables(historyDb, {
              minTs: hourlyStart8h,
              maxTs: nowSec + 60,
              nowSec,
              useTsCols,
              include4h: false,
              include8h: true,
              include3d: false
            });
            rolled4h += s4h.rolled4h;
            rolled8h += s8h.rolled8h;
          }
          if (hasDaily) {
            const dailyStart3y = getDayBucketTs(nowSec - 1095 * DAY_SEC);
            const s3d = await syncCanonicalStepBucketsFromSourceTables(historyDb, {
              minDayTs: dailyStart3y,
              maxDayTs: nowSec + DAY_SEC,
              nowSec,
              useTsCols,
              include4h: false,
              include8h: false,
              include3d: true
            });
            rolled3d += s3d.rolled3d;
          }
        }
      }
      st.timeframeBucketsBootstrapped = true;
    }

    if (!didBootstrap || opts.force) {
      const windowHours = Math.max(2, Math.min(48, Math.floor(Number(opts.windowHours) || 12)));
      const windowStartTs = Math.max(MIN_VALID_TS, nowSec - windowHours * HOUR_SEC);
      const incRes = await rollupRecentRawWindow(
        historyDb,
        windowStartTs,
        nowSec + 60,
        useSrcCol,
        nowSec,
        useTsCols,
        rawCutoffTs
      );
      rolledHourly += incRes.rolledHourly;
      rolledDaily += incRes.rolledDaily;
      rolled4h += incRes.rolled4h || 0;
      rolled8h += incRes.rolled8h || 0;
      rolled3d += incRes.rolled3d || 0;
    }

    st.lastIncrementalRollupHour = hourBucket;
    return {
      ok: true,
      bootstrapped: didBootstrap,
      hourBucket,
      hourly: rolledHourly,
      b4h: rolled4h,
      b8h: rolled8h,
      daily: rolledDaily,
      b3d: rolled3d
    };
  } catch (err) {
    return {
      ok: false,
      bootstrapped: didBootstrap,
      hourBucket,
      hourly: rolledHourly,
      b4h: rolled4h,
      b8h: rolled8h,
      daily: rolledDaily,
      b3d: rolled3d,
      error: String(err?.message || err)
    };
  }
}
