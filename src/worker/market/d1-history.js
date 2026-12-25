// Domestic intraday tick buffer and D1 price_history_v2 query/hydration helpers
import { preservePricePrecision } from '../../shared/market/index.js';
import {
  normalizeHistorySourceTag,
  selectConsistentIntradaySeries,
  upsertDomesticIntradayTick,
  mergeUnifiedDailyHistory
} from '../../shared/history/index.js';
import { hasPriceHistorySrcColumn } from '../db/migrations.js';
import { resolveHistoryAndOpsDbs } from '../db/market-history-store.js';

function getHistoryDb(env) {
  return resolveHistoryAndOpsDbs(env).historyDb;
}

let lastD1HistoryWriteTime = 0;
const lastD1RecordedMap = new Map(); // asset_id -> { price, t, src }
const prevRecordedD1TsMap = new Map(); // asset_id -> previous recorded D1 timestamp before last write
const dirtySparksSinceMap = new Map(); // asset_id -> earliest delayed/corrected D1 timestamp not yet merged into sparks
const dirtySparksRevMap = new Map(); // asset_id -> monotonic revision bumped on every dirty mutation
let dirtySparksSeq = 0;
const domesticIntradayTicks = new Map();

export function getLastD1HistoryWriteTime() {
  return lastD1HistoryWriteTime;
}

export function setLastD1HistoryWriteTime(t) {
  lastD1HistoryWriteTime = Number(t) || 0;
}

export function getLastD1RecordedMap() {
  return lastD1RecordedMap;
}

export function getPrevRecordedD1TsMap() {
  return prevRecordedD1TsMap;
}

export function getDirtySparksSinceMap() {
  return dirtySparksSinceMap;
}

export function getDirtySparksRevMap() {
  return dirtySparksRevMap;
}

export function snapshotDirtySparksTokens() {
  const out = {};
  for (const [id, ts] of dirtySparksSinceMap.entries()) {
    const cleanTs = Math.floor(Number(ts));
    if (id && Number.isFinite(cleanTs) && cleanTs > 1500000000) {
      out[id] = {
        ts: cleanTs,
        rev: Number(dirtySparksRevMap.get(id) || 0)
      };
    }
  }
  return out;
}

export function markSparksDirtySince(assetId, ts) {
  const cleanTs = Math.floor(Number(ts));
  if (!assetId || !Number.isFinite(cleanTs) || cleanTs <= 1500000000) return false;
  const cur = dirtySparksSinceMap.get(assetId);
  dirtySparksSinceMap.set(assetId, !cur || cleanTs < cur ? cleanTs : cur);
  dirtySparksSeq += 1;
  dirtySparksRevMap.set(assetId, dirtySparksSeq);
  return true;
}

export function clearSparksDirtySince(assetIds = null) {
  if (!assetIds) {
    dirtySparksSinceMap.clear();
    dirtySparksRevMap.clear();
    return;
  }
  for (const id of assetIds) {
    dirtySparksSinceMap.delete(id);
    dirtySparksRevMap.delete(id);
  }
}

export function clearSparksDirtySinceIfUnchanged(expectedTokens = null) {
  if (!expectedTokens || typeof expectedTokens !== 'object') return [];
  const cleared = [];
  for (const [id, expected] of Object.entries(expectedTokens)) {
    const expectedTs = Math.floor(Number(expected?.ts || 0));
    const expectedRev = Number(expected?.rev || 0);
    const curTs = Number(dirtySparksSinceMap.get(id) || 0);
    const curRev = Number(dirtySparksRevMap.get(id) || 0);
    if (expectedTs > 0 && curTs === expectedTs && curRev === expectedRev) {
      dirtySparksSinceMap.delete(id);
      dirtySparksRevMap.delete(id);
      cleared.push(id);
    }
  }
  return cleared;
}

export function serializeDirtySparksSinceMap() {
  const out = {};
  for (const [id, ts] of dirtySparksSinceMap.entries()) {
    const cleanTs = Math.floor(Number(ts));
    if (id && Number.isFinite(cleanTs) && cleanTs > 1500000000) {
      out[id] = cleanTs;
    }
  }
  return out;
}

export function hydrateDirtySparksSince(rawDirty) {
  if (!rawDirty || typeof rawDirty !== 'object') return;
  for (const [id, ts] of Object.entries(rawDirty)) {
    const cleanTs = Math.floor(Number(ts));
    if (!id || !Number.isFinite(cleanTs) || cleanTs <= 1500000000) continue;
    const cur = dirtySparksSinceMap.get(id);
    if (!cur || cleanTs < cur) {
      dirtySparksSinceMap.set(id, cleanTs);
      if (!dirtySparksRevMap.has(id)) {
        dirtySparksSeq += 1;
        dirtySparksRevMap.set(id, dirtySparksSeq);
      }
    }
  }
}

export async function syncDirtySparksToCoordinator(env, dirtySinceObj) {
  if (
    !dirtySinceObj ||
    typeof dirtySinceObj !== 'object' ||
    !Object.keys(dirtySinceObj).length ||
    !env?.PRICE_COORDINATOR ||
    typeof env.PRICE_COORDINATOR.idFromName !== 'function' ||
    typeof env.PRICE_COORDINATOR.get !== 'function'
  ) {
    return null;
  }
  try {
    const doId = env.PRICE_COORDINATOR.idFromName('global-price-coordinator-v1');
    const stub = env.PRICE_COORDINATOR.get(doId);
    const res = await stub.fetch(
      new Request('https://price-coordinator.internal/sparks-dirty', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dirtySince: dirtySinceObj })
      })
    );
    if (res && res.ok) {
      try {
        return await res.json();
      } catch {}
    }
  } catch {}
  return null;
}

export async function clearDirtySparksInCoordinator(env, clearDirtyTokens, opts = {}) {
  if (
    !clearDirtyTokens ||
    typeof clearDirtyTokens !== 'object' ||
    !Object.keys(clearDirtyTokens).length ||
    !env?.PRICE_COORDINATOR ||
    typeof env.PRICE_COORDINATOR.idFromName !== 'function' ||
    typeof env.PRICE_COORDINATOR.get !== 'function'
  ) {
    return { ok: true, cleared: [], skipped: true };
  }
  try {
    const doId = env.PRICE_COORDINATOR.idFromName('global-price-coordinator-v1');
    const stub = env.PRICE_COORDINATOR.get(doId);
    const res = await stub.fetch(
      new Request('https://price-coordinator.internal/sparks-dirty-clear', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          fromCron: true,
          source: opts?.source || 'cron',
          clearDirtyTokens
        })
      })
    );
    if (res) {
      const body = await res.json().catch(() => null);
      if (res.ok && body && body.ok !== false) {
        return body;
      }
      return { ok: false, error: body?.error || `http_${res.status}`, status: res.status };
    }
  } catch (e) {
    return { ok: false, error: e?.message || 'clear_dirty_coordinator_error' };
  }
  return { ok: false, error: 'clear_dirty_no_response' };
}

export function getDomesticIntradayTicks(assetId) {
  return domesticIntradayTicks.get(assetId) || [];
}

export function recordDomesticTick(id, ts, price, src = '') {
  upsertDomesticIntradayTick(domesticIntradayTicks, id, ts, price, src, {
    minTs: 1600000000,
    retentionSec: 172800,
    maxLen: 420,
    trimTo: 360
  });
}

export function serializeLastHistoryMap(existing = {}) {
  const out = { ...(existing && typeof existing === 'object' ? existing : {}) };
  for (const [id, entry] of lastD1RecordedMap.entries()) {
    if (entry && Number(entry.price) > 0 && Number(entry.t) > 0) {
      const cleanSrc = normalizeHistorySourceTag(entry.src);
      out[id] = cleanSrc
        ? [preservePricePrecision(entry.price), Math.floor(Number(entry.t)), cleanSrc]
        : [preservePricePrecision(entry.price), Math.floor(Number(entry.t))];
    }
  }
  return out;
}

export function hydrateLastHistoryFromSnapshot(snap) {
  if (!snap || typeof snap !== 'object') return;
  const lh = snap.lastHistory;
  if (lh && typeof lh === 'object') {
    for (const [id, val] of Object.entries(lh)) {
      if (lastD1RecordedMap.has(id)) continue;
      if (Array.isArray(val) && Number(val[0]) > 0 && Number(val[1]) > 0) {
        lastD1RecordedMap.set(id, {
          price: preservePricePrecision(val[0]),
          t: Math.floor(Number(val[1])),
          src: normalizeHistorySourceTag(val[2])
        });
      } else if (val && typeof val === 'object' && Number(val.price) > 0 && Number(val.t) > 0) {
        lastD1RecordedMap.set(id, {
          price: preservePricePrecision(val.price),
          t: Math.floor(Number(val.t)),
          src: normalizeHistorySourceTag(val.src)
        });
      }
    }
  }
  if (snap.dirtySparksSince && typeof snap.dirtySparksSince === 'object') {
    hydrateDirtySparksSince(snap.dirtySparksSince);
  }
}

export async function queryD1DomesticHistoryRaw(env, id, sinceTs, limit = 2000) {
  const histDb = getHistoryDb(env);
  if (!histDb || !id) return [];
  const cap = Math.max(10, Math.min(5000, Math.floor(Number(limit) || 2000)));
  try {
    const useSrcCol = await hasPriceHistorySrcColumn(env, histDb);
    const sql = useSrcCol
      ? 'SELECT t, price, src FROM price_history_v2 WHERE asset_id = ? AND t >= ? ORDER BY t DESC LIMIT ?'
      : 'SELECT t, price FROM price_history_v2 WHERE asset_id = ? AND t >= ? ORDER BY t DESC LIMIT ?';
    const res = await histDb.prepare(sql).bind(id, Math.floor(sinceTs), cap).all();
    return (res?.results || [])
      .filter((r) => Number(r.t) > 1500000000 && Number(r.price) > 0)
      .map((r) => {
        const s = normalizeHistorySourceTag(r.src);
        return s
          ? [Math.floor(Number(r.t)), preservePricePrecision(r.price), s]
          : [Math.floor(Number(r.t)), preservePricePrecision(r.price)];
      })
      .reverse();
  } catch (e) {
    console.error('queryD1DomesticHistory error:', e?.message);
    return [];
  }
}

export async function queryD1HourlyHistoryRaw(env, id, sinceTs, limit = 2000) {
  const histDb = getHistoryDb(env);
  if (!histDb || !id) return [];
  const cap = Math.max(10, Math.min(5000, Math.floor(Number(limit) || 2000)));
  try {
    const res = await histDb
      .prepare('SELECT bucket_ts, price, src FROM price_history_hourly WHERE asset_id = ? AND bucket_ts >= ? ORDER BY bucket_ts DESC LIMIT ?')
      .bind(id, Math.floor(sinceTs), cap)
      .all();
    return (res?.results || [])
      .filter((r) => Number(r.bucket_ts) > 1500000000 && Number(r.price) > 0)
      .map((r) => {
        const s = normalizeHistorySourceTag(r.src);
        return s
          ? [Math.floor(Number(r.bucket_ts)), preservePricePrecision(r.price), s]
          : [Math.floor(Number(r.bucket_ts)), preservePricePrecision(r.price)];
      })
      .reverse();
  } catch {
    return [];
  }
}

function normalizeOhlcCandleRow(r, tsCol, defaultCloseOnly = false) {
  const ts = Math.floor(Number(r?.[tsCol]));
  const close = preservePricePrecision(r?.close_price ?? r?.price);
  if (!Number.isFinite(ts) || ts <= 1262304000 || !(close > 0)) return null;
  const openRaw = r?.open_price !== null && r?.open_price !== undefined ? preservePricePrecision(r.open_price) : 0;
  const highRaw = r?.high_price !== null && r?.high_price !== undefined ? preservePricePrecision(r.high_price) : 0;
  const lowRaw = r?.low_price !== null && r?.low_price !== undefined ? preservePricePrecision(r.low_price) : 0;
  const quality = String(r?.quality || '').trim();
  const hasCloseOnlyTag = /\bclose_only\b/i.test(quality);
  const hasPartialTag = /\bpartial_ohlc\b/i.test(quality);
  const validPositive = openRaw > 0 && highRaw > 0 && lowRaw > 0;
  const maxOC = Math.max(openRaw || close, close);
  const minOC = Math.min(openRaw || close, close);
  const validBounds = validPositive && highRaw + 1e-9 >= maxOC && lowRaw - 1e-9 <= minOC && highRaw + 1e-9 >= lowRaw;
  const hasOhlc = !defaultCloseOnly && !hasCloseOnlyTag && validBounds;
  const ohlcComplete = hasOhlc && !hasPartialTag;
  return {
    ts,
    open: hasOhlc ? openRaw : close,
    high: hasOhlc ? Math.max(highRaw, maxOC) : close,
    low: hasOhlc ? Math.min(lowRaw, minOC) : close,
    close,
    price: close,
    hasOhlc,
    ohlcComplete,
    samples: Math.max(1, Math.floor(Number(r?.samples) || 1)),
    openTs: Math.floor(Number(r?.open_ts || 0)) || ts,
    closeTs: Math.floor(Number(r?.close_ts || 0)) || ts,
    src: normalizeHistorySourceTag(r?.src ?? r?.source),
    quality: quality || (hasOhlc ? '' : 'close_only')
  };
}

export async function queryD1HourlyOhlcRaw(env, id, sinceTs, limit = 2000) {
  const histDb = getHistoryDb(env);
  if (!histDb || !id) return [];
  const cap = Math.max(10, Math.min(5000, Math.floor(Number(limit) || 2000)));
  try {
    const res = await histDb
      .prepare('SELECT bucket_ts, price, open_price, high_price, low_price, samples, src, open_ts, close_ts FROM price_history_hourly WHERE asset_id = ? AND bucket_ts >= ? ORDER BY bucket_ts DESC LIMIT ?')
      .bind(id, Math.floor(sinceTs), cap)
      .all();
    return (res?.results || [])
      .map((r) => normalizeOhlcCandleRow(r, 'bucket_ts', false))
      .filter((r) => r && r.ts > 1500000000)
      .reverse();
  } catch {
    return [];
  }
}

export async function queryD1DailyHistoryRaw(env, id, sinceTs, limit = 1500, expectedCurrency = 'IRT') {
  const histDb = getHistoryDb(env);
  if (!histDb || !id) return [];
  const cap = Math.max(10, Math.min(5000, Math.floor(Number(limit) || 1500)));
  const floorTs = Math.floor(sinceTs);
  let legacyRows = [];
  let sourceRows = [];

  try {
    const res = await histDb
      .prepare('SELECT day_ts, price, src FROM price_history_daily WHERE asset_id = ? AND day_ts >= ? ORDER BY day_ts DESC LIMIT ?')
      .bind(id, floorTs, cap)
      .all();
    legacyRows = (res?.results || [])
      .filter((r) => Number(r.day_ts) > 1500000000 && Number(r.price) > 0)
      .map((r) => {
        const s = normalizeHistorySourceTag(r.src);
        return s
          ? [Math.floor(Number(r.day_ts)), preservePricePrecision(r.price), s]
          : [Math.floor(Number(r.day_ts)), preservePricePrecision(r.price)];
      })
      .reverse();
  } catch {}

  try {
    const sRes = await histDb
      .prepare('SELECT day_ts, close_price, source, currency FROM source_history_daily WHERE asset_id = ? AND day_ts >= ? ORDER BY day_ts DESC LIMIT ?')
      .bind(id, floorTs, cap)
      .all();
    sourceRows = sRes?.results || [];
  } catch {}

  if (!sourceRows.length) return legacyRows;
  if (!legacyRows.length) {
    return mergeUnifiedDailyHistory({
      assetId: id,
      legacyDailyRows: [],
      sourceDailyRows: sourceRows,
      expectedCurrency,
      minTs: Math.max(1262304000, floorTs)
    }).slice(-cap);
  }
  return mergeUnifiedDailyHistory({
    assetId: id,
    legacyDailyRows: legacyRows,
    sourceDailyRows: sourceRows,
    expectedCurrency,
    minTs: Math.max(1262304000, floorTs)
  }).slice(-cap);
}

export async function queryD1DailyOhlcRaw(env, id, sinceTs, limit = 1500, expectedCurrency = 'IRT') {
  const histDb = getHistoryDb(env);
  if (!histDb || !id) return [];
  const cap = Math.max(10, Math.min(5000, Math.floor(Number(limit) || 1500)));
  const floorTs = Math.floor(sinceTs);
  let legacyRows = [];
  let sourceRows = [];

  try {
    const res = await histDb
      .prepare('SELECT day_ts, price, open_price, high_price, low_price, samples, src, open_ts, close_ts FROM price_history_daily WHERE asset_id = ? AND day_ts >= ? ORDER BY day_ts DESC LIMIT ?')
      .bind(id, floorTs, cap)
      .all();
    legacyRows = (res?.results || [])
      .map((r) => normalizeOhlcCandleRow(r, 'day_ts', false))
      .filter((r) => r && r.ts > 1500000000)
      .reverse();
  } catch {}

  try {
    const sRes = await histDb
      .prepare('SELECT day_ts, open_price, high_price, low_price, close_price, volume, ticks, source, upstream_source, currency, unit, quality, date_jalali FROM source_history_daily WHERE asset_id = ? AND day_ts >= ? ORDER BY day_ts DESC LIMIT ?')
      .bind(id, floorTs, cap)
      .all();
    sourceRows = sRes?.results || [];
  } catch {}

  return mergeUnifiedDailyHistory({
    assetId: id,
    legacyDailyRows: legacyRows,
    sourceDailyRows: sourceRows,
    expectedCurrency,
    minTs: Math.max(1262304000, floorTs),
    preserveOhlc: true
  }).slice(-cap);
}

const BUCKET_QUERY_TABLES = new Set(['price_history_4h', 'price_history_8h', 'price_history_3d']);

async function queryD1BucketTableRaw(env, tableName, id, sinceTs, limit) {
  const histDb = getHistoryDb(env);
  if (!histDb || !id || !BUCKET_QUERY_TABLES.has(tableName)) return [];
  const cap = Math.max(10, Math.min(2000, Math.floor(Number(limit) || 400)));
  try {
    const res = await histDb
      .prepare(`SELECT bucket_ts, price, src FROM ${tableName} WHERE asset_id = ? AND bucket_ts >= ? ORDER BY bucket_ts DESC LIMIT ?`)
      .bind(id, Math.floor(sinceTs), cap)
      .all();
    return (res?.results || [])
      .filter((r) => Number(r.bucket_ts) > 1500000000 && Number(r.price) > 0)
      .map((r) => {
        const s = normalizeHistorySourceTag(r.src);
        return s
          ? [Math.floor(Number(r.bucket_ts)), preservePricePrecision(r.price), s]
          : [Math.floor(Number(r.bucket_ts)), preservePricePrecision(r.price)];
      })
      .reverse();
  } catch {
    return [];
  }
}

export async function queryD1BucketOhlcRaw(env, tableName, id, sinceTs, limit = 400) {
  const histDb = getHistoryDb(env);
  if (!histDb || !id || !BUCKET_QUERY_TABLES.has(tableName)) return [];
  const cap = Math.max(10, Math.min(2000, Math.floor(Number(limit) || 400)));
  try {
    const res = await histDb
      .prepare(`SELECT bucket_ts, price, open_price, high_price, low_price, samples, src, open_ts, close_ts FROM ${tableName} WHERE asset_id = ? AND bucket_ts >= ? ORDER BY bucket_ts DESC LIMIT ?`)
      .bind(id, Math.floor(sinceTs), cap)
      .all();
    return (res?.results || [])
      .map((r) => normalizeOhlcCandleRow(r, 'bucket_ts', false))
      .filter((r) => r && r.ts > 1500000000)
      .reverse();
  } catch {
    return [];
  }
}

export async function queryD1HistoryWithOhlc(env, { id, tier = 'daily', sinceTs = 0, limit = 1500, expectedCurrency = 'IRT' } = {}) {
  if (!id) return [];
  switch (String(tier || 'daily').toLowerCase()) {
    case 'hourly':
    case '1h':
      return queryD1HourlyOhlcRaw(env, id, sinceTs, limit);
    case '4h':
      return queryD1BucketOhlcRaw(env, 'price_history_4h', id, sinceTs, limit);
    case '8h':
      return queryD1BucketOhlcRaw(env, 'price_history_8h', id, sinceTs, limit);
    case '3d':
      return queryD1BucketOhlcRaw(env, 'price_history_3d', id, sinceTs, limit);
    case 'daily':
    case '1d':
    default:
      return queryD1DailyOhlcRaw(env, id, sinceTs, limit, expectedCurrency);
  }
}

export async function queryD1_4hHistoryRaw(env, id, sinceTs, limit = 180) {
  return queryD1BucketTableRaw(env, 'price_history_4h', id, sinceTs, limit);
}

export async function queryD1_8hHistoryRaw(env, id, sinceTs, limit = 300) {
  return queryD1BucketTableRaw(env, 'price_history_8h', id, sinceTs, limit);
}

export async function queryD1_3dHistoryRaw(env, id, sinceTs, limit = 450) {
  return queryD1BucketTableRaw(env, 'price_history_3d', id, sinceTs, limit);
}

export async function queryD1DomesticHistory(env, id, sinceTs, preferredSource = '') {
  const raw = await queryD1DomesticHistoryRaw(env, id, sinceTs);
  return selectConsistentIntradaySeries(raw, { preferredSource, minTs: Math.floor(sinceTs) }).points;
}

// اصلاح یا ثبت کنترل‌شده یک نقطه تاریخی خاص در D1 و علامت‌گذاری همان نقطه برای به‌روزرسانی اسنپ‌شات بدون اسکن کامل جدول
export async function upsertD1HistoricalPoint(env, { id, t, price, src = '' } = {}) {
  const histDb = getHistoryDb(env);
  const cleanTs = Math.floor(Number(t));
  const cleanPrice = preservePricePrecision(price);
  if (!histDb || !id || !Number.isFinite(cleanTs) || cleanTs <= 1500000000 || !(cleanPrice > 0)) {
    return false;
  }
  const srcTag = normalizeHistorySourceTag(src);
  try {
    const useSrcCol = await hasPriceHistorySrcColumn(env, histDb);
    if (useSrcCol) {
      await histDb
        .prepare(
          `INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)
           ON CONFLICT(asset_id, t) DO UPDATE SET
             price = excluded.price,
             src = CASE WHEN excluded.src != '' THEN excluded.src ELSE price_history_v2.src END`
        )
        .bind(id, cleanTs, cleanPrice, srcTag)
        .run();
    } else {
      await histDb
        .prepare(
          `INSERT INTO price_history_v2 (asset_id, t, price) VALUES (?, ?, ?)
           ON CONFLICT(asset_id, t) DO UPDATE SET price = excluded.price`
        )
        .bind(id, cleanTs, cleanPrice)
        .run();
    }
    markSparksDirtySince(id, cleanTs);
    await syncDirtySparksToCoordinator(env, { [id]: cleanTs });
    return true;
  } catch (e) {
    console.error('upsertD1HistoricalPoint error:', e?.message);
    return false;
  }
}

export function resetD1HistoryState() {
  lastD1HistoryWriteTime = 0;
  lastD1RecordedMap.clear();
  prevRecordedD1TsMap.clear();
  dirtySparksSinceMap.clear();
  dirtySparksRevMap.clear();
  dirtySparksSeq = 0;
  domesticIntradayTicks.clear();
}
