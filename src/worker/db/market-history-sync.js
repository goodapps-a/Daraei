// Stage 2: Market history Dual-Write Mirror Failure Ledger & D1 <-> Turso Reconciliation Engine.
//
// Design guarantees:
// - Zero schema changes required on D1 or Turso (mirror failure ledger reuses the existing
//   operational D1 `kv` table under the isolated prefix `turso_mirror_fail:`).
// - Never stores raw SQL text, raw auth tokens, or bulk parameters in the ledger; stores only
//   deterministic SHA-256 hashes, extracted table names, optional bounded logical keys, and
//   sanitized error metadata so secrets/sizes stay strictly bounded.
// - Duplicate failures for the same logical operation increment `attempts` in place instead of
//   creating duplicate queue records.
// - Reconciliation defaults to read-only inspection (`apply: false`, `dryRun: true`).
//   Repairs require explicit `apply: true` AND `confirmRepair: true` (and never auto-delete
//   extra rows on the target database).

import { extractSqlTableNames } from './turso-market-db.js';

export const MIRROR_FAILURE_KEY_PREFIX = 'turso_mirror_fail:';
export const MIRROR_FAILURE_STATUSES = Object.freeze(['pending', 'replayed', 'resolved', 'discarded']);

export const MARKET_HISTORY_TABLE_SPECS = Object.freeze({
  price_history_v2: Object.freeze({
    table: 'price_history_v2',
    pkCols: Object.freeze(['asset_id', 't']),
    tsCol: 't',
    cols: Object.freeze(['asset_id', 't', 'price', 'src']),
    ohlcCols: Object.freeze([]),
    sourceCol: 'src'
  }),
  price_history_hourly: Object.freeze({
    table: 'price_history_hourly',
    pkCols: Object.freeze(['asset_id', 'bucket_ts', 'src']),
    tsCol: 'bucket_ts',
    cols: Object.freeze(['asset_id', 'bucket_ts', 'price', 'open_price', 'high_price', 'low_price', 'samples', 'src', 'updated_at', 'open_ts', 'close_ts']),
    ohlcCols: Object.freeze(['open_price', 'high_price', 'low_price', 'price']),
    sourceCol: 'src'
  }),
  price_history_4h: Object.freeze({
    table: 'price_history_4h',
    pkCols: Object.freeze(['asset_id', 'bucket_ts']),
    tsCol: 'bucket_ts',
    cols: Object.freeze(['asset_id', 'bucket_ts', 'price', 'open_price', 'high_price', 'low_price', 'samples', 'src', 'updated_at', 'open_ts', 'close_ts']),
    ohlcCols: Object.freeze(['open_price', 'high_price', 'low_price', 'price']),
    sourceCol: 'src'
  }),
  price_history_8h: Object.freeze({
    table: 'price_history_8h',
    pkCols: Object.freeze(['asset_id', 'bucket_ts']),
    tsCol: 'bucket_ts',
    cols: Object.freeze(['asset_id', 'bucket_ts', 'price', 'open_price', 'high_price', 'low_price', 'samples', 'src', 'updated_at', 'open_ts', 'close_ts']),
    ohlcCols: Object.freeze(['open_price', 'high_price', 'low_price', 'price']),
    sourceCol: 'src'
  }),
  price_history_daily: Object.freeze({
    table: 'price_history_daily',
    pkCols: Object.freeze(['asset_id', 'day_ts', 'src']),
    tsCol: 'day_ts',
    cols: Object.freeze(['asset_id', 'day_ts', 'price', 'open_price', 'high_price', 'low_price', 'samples', 'src', 'updated_at', 'open_ts', 'close_ts']),
    ohlcCols: Object.freeze(['open_price', 'high_price', 'low_price', 'price']),
    sourceCol: 'src'
  }),
  price_history_3d: Object.freeze({
    table: 'price_history_3d',
    pkCols: Object.freeze(['asset_id', 'bucket_ts']),
    tsCol: 'bucket_ts',
    cols: Object.freeze(['asset_id', 'bucket_ts', 'price', 'open_price', 'high_price', 'low_price', 'samples', 'src', 'updated_at', 'open_ts', 'close_ts']),
    ohlcCols: Object.freeze(['open_price', 'high_price', 'low_price', 'price']),
    sourceCol: 'src'
  }),
  source_history_daily: Object.freeze({
    table: 'source_history_daily',
    pkCols: Object.freeze(['asset_id', 'day_ts', 'source']),
    tsCol: 'day_ts',
    cols: Object.freeze([
      'asset_id', 'day_ts', 'open_price', 'high_price', 'low_price', 'close_price',
      'volume', 'ticks', 'source', 'upstream_source', 'currency', 'unit',
      'quality', 'date_jalali', 'imported_at'
    ]),
    ohlcCols: Object.freeze(['open_price', 'high_price', 'low_price', 'close_price']),
    sourceCol: 'source'
  })
});

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export async function sha256Hex(text) {
  const input = String(text ?? '');
  if (globalThis.crypto?.subtle && typeof TextEncoder !== 'undefined') {
    const data = new TextEncoder().encode(input);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
    return bytesToHex(new Uint8Array(digest));
  }
  // Deterministic non-crypto fallback for minimal environments without SubtleCrypto
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function sanitizeErrorMessage(raw, maxLen = 200) {
  return String(raw || '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sanitizeLogicalKeys(rawKeys) {
  if (!rawKeys || typeof rawKeys !== 'object') return null;
  const allowed = ['table', 'asset_id', 'ts', 'ts_min', 'ts_max', 'day_ts', 'bucket_ts', 'src', 'source'];
  const out = {};
  for (const k of allowed) {
    if (Object.prototype.hasOwnProperty.call(rawKeys, k)) {
      const val = rawKeys[k];
      if (typeof val === 'string') out[k] = val.slice(0, 128);
      else if (typeof val === 'number' && Number.isFinite(val)) out[k] = val;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function safeJsonParse(raw, fallback = null) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * Durable, deduplicated Mirror Failure Ledger backed by the existing D1 `kv` table.
 * Never throws into the primary D1 write path and never persists raw SQL or auth tokens.
 */
export function createMirrorFailureLedger(opsDb, { nowFn = () => Date.now(), keyPrefix = MIRROR_FAILURE_KEY_PREFIX } = {}) {
  const prefix = String(keyPrefix || MIRROR_FAILURE_KEY_PREFIX);

  async function buildFingerprint({ op, sql = '', sqls = null, keys = null, tables = [] }) {
    const normalizedSqlRef = Array.isArray(sqls)
      ? sqls.map((s) => String(s || '').trim()).join('\n;\n')
      : String(sql || '').trim();
    const sqlHash = await sha256Hex(normalizedSqlRef);
    const keyPart = keys ? JSON.stringify(keys) : '';
    const tablePart = tables.slice().sort().join(',');
    const fpFull = await sha256Hex(`${op}|${tablePart}|${sqlHash}|${keyPart}`);
    return {
      id: `${prefix}${fpFull.slice(0, 32)}`,
      sqlHash: sqlHash.slice(0, 32)
    };
  }

  async function recordFailure(event = {}) {
    if (!opsDb || typeof opsDb.prepare !== 'function') {
      return { recorded: false, reason: 'ops_db_unavailable' };
    }
    try {
      const op = String(event.op || 'unknown');
      const tables = Array.isArray(event.tables) && event.tables.length > 0
        ? event.tables.slice(0, 12)
        : Array.isArray(event.sqls)
          ? [...new Set(event.sqls.flatMap((s) => extractSqlTableNames(s)))].slice(0, 12)
          : extractSqlTableNames(event.sql || '');
      const keys = sanitizeLogicalKeys(event.keys);
      const { id, sqlHash } = await buildFingerprint({
        op,
        sql: event.sql || '',
        sqls: Array.isArray(event.sqls) ? event.sqls : null,
        keys,
        tables
      });
      const now = Math.floor(Number(nowFn()) || Date.now());
      const err = event.error || null;
      const errMeta = {
        errorCode: typeof err?.code === 'string' ? err.code.slice(0, 64) : 'MIRROR_ERROR',
        errorStage: typeof err?.stage === 'string' ? err.stage.slice(0, 32) : op,
        executionState: typeof err?.executionState === 'string' ? err.executionState.slice(0, 32) : 'ambiguous',
        errorMessage: sanitizeErrorMessage(err?.message || String(err || 'mirror_failed'))
      };

      const existingRow = await opsDb.prepare('SELECT v FROM kv WHERE k = ?').bind(id).first();
      const existing = existingRow?.v ? safeJsonParse(existingRow.v, null) : null;
      const record = {
        id,
        op,
        status: 'pending',
        replayMode: 'reconcile_key_range',
        tables,
        ...(keys ? { keys } : {}),
        sqlHash,
        statementCount: Number.isInteger(event.count) && event.count > 0 ? event.count : (Array.isArray(event.sqls) ? event.sqls.length : 1),
        ...errMeta,
        attempts: (Number(existing?.attempts) || 0) + 1,
        firstFailedAt: Number(existing?.firstFailedAt) || now,
        lastFailedAt: now,
        resolvedAt: null
      };

      await opsDb
        .prepare(
          'INSERT INTO kv (k, v, updated_at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at'
        )
        .bind(id, JSON.stringify(record), now)
        .run();

      return { recorded: true, id, deduplicated: Boolean(existing), attempts: record.attempts, record };
    } catch (ledgerError) {
      return {
        recorded: false,
        reason: 'ledger_write_failed',
        error: sanitizeErrorMessage(ledgerError?.message || String(ledgerError))
      };
    }
  }

  async function listFailures({ status = null, limit = 100 } = {}) {
    if (!opsDb || typeof opsDb.prepare !== 'function') return [];
    const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
    const likePattern = `${prefix}%`;
    const res = await opsDb
      .prepare('SELECT k, v, updated_at FROM kv WHERE k LIKE ? ORDER BY updated_at DESC LIMIT ?')
      .bind(likePattern, safeLimit)
      .all();
    const out = [];
    for (const row of res?.results || []) {
      const parsed = safeJsonParse(row?.v, null);
      if (!parsed || typeof parsed !== 'object') continue;
      if (status && parsed.status !== status) continue;
      out.push(parsed);
    }
    return out;
  }

  async function markResolved(id, { status = 'resolved', note = '' } = {}) {
    if (!id || !String(id).startsWith(prefix)) {
      throw new Error('شناسه رکورد خطای Mirror نامعتبر است.');
    }
    if (!MIRROR_FAILURE_STATUSES.includes(status)) {
      throw new Error(`وضعیت نامعتبر برای رکورد Mirror: ${status}`);
    }
    const existingRow = await opsDb.prepare('SELECT v FROM kv WHERE k = ?').bind(id).first();
    const existing = existingRow?.v ? safeJsonParse(existingRow.v, null) : null;
    if (!existing) return null;
    const now = Math.floor(Number(nowFn()) || Date.now());
    const updated = {
      ...existing,
      status,
      resolvedAt: status === 'pending' ? null : now,
      ...(note ? { note: sanitizeErrorMessage(note, 200) } : {})
    };
    await opsDb
      .prepare('UPDATE kv SET v = ?, updated_at = ? WHERE k = ?')
      .bind(JSON.stringify(updated), now, id)
      .run();
    return updated;
  }

  async function pruneResolved({ olderThanMs = 7 * 24 * 60 * 60 * 1000, limit = 200 } = {}) {
    const cutoff = Math.floor((Number(nowFn()) || Date.now()) - Math.max(0, Number(olderThanMs) || 0));
    const items = await listFailures({ limit });
    let pruned = 0;
    for (const item of items) {
      if (item.status === 'pending') continue;
      const refTs = Number(item.resolvedAt || item.lastFailedAt || 0);
      if (refTs > 0 && refTs <= cutoff) {
        await opsDb.prepare('DELETE FROM kv WHERE k = ?').bind(item.id).run();
        pruned += 1;
      }
    }
    return { pruned, cutoff };
  }

  return {
    prefix,
    recordFailure,
    listFailures,
    markResolved,
    pruneResolved
  };
}

function getTableSpec(tableName) {
  const clean = String(tableName || '').trim().toLowerCase();
  const spec = MARKET_HISTORY_TABLE_SPECS[clean];
  if (!spec) {
    throw new Error(`جدول تاریخچه ناشناخته یا غیرمجاز برای Reconciliation: ${tableName}`);
  }
  return spec;
}

function buildWhereClause(spec, { assetId = null, fromTs = null, toTs = null } = {}) {
  const clauses = [];
  const params = [];
  if (assetId !== null && assetId !== undefined && String(assetId).trim() !== '') {
    clauses.push('asset_id = ?');
    params.push(String(assetId).trim());
  }
  if (fromTs !== null && fromTs !== undefined && Number.isFinite(Number(fromTs))) {
    clauses.push(`${spec.tsCol} >= ?`);
    params.push(Number(fromTs));
  }
  if (toTs !== null && toTs !== undefined && Number.isFinite(Number(toTs))) {
    clauses.push(`${spec.tsCol} <= ?`);
    params.push(Number(toTs));
  }
  return {
    whereSql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '',
    params
  };
}

function makePkKey(spec, row) {
  return JSON.stringify(spec.pkCols.map((col) => row[col] ?? null));
}

function valuesEqual(a, b, floatTolerance = 0) {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  if (typeof a === 'number' && typeof b === 'number') {
    if (Number.isNaN(a) && Number.isNaN(b)) return true;
    if (floatTolerance > 0) return Math.abs(a - b) <= floatTolerance;
    return a === b;
  }
  return a === b;
}

export async function summarizeTableForReconciliation(db, tableName, filters = {}) {
  const spec = getTableSpec(tableName);
  const { whereSql, params } = buildWhereClause(spec, filters);

  const overall = await db
    .prepare(`SELECT COUNT(*) AS row_count, MIN(${spec.tsCol}) AS min_ts, MAX(${spec.tsCol}) AS max_ts FROM ${spec.table} ${whereSql}`)
    .bind(...params)
    .first();

  const perAssetRes = await db
    .prepare(
      `SELECT asset_id, COUNT(*) AS row_count, MIN(${spec.tsCol}) AS min_ts, MAX(${spec.tsCol}) AS max_ts FROM ${spec.table} ${whereSql} GROUP BY asset_id ORDER BY asset_id ASC`
    )
    .bind(...params)
    .all();

  const dupGroupCols = spec.pkCols.join(', ');
  const dupRes = await db
    .prepare(
      `SELECT ${dupGroupCols}, COUNT(*) AS dup_count FROM ${spec.table} ${whereSql} GROUP BY ${dupGroupCols} HAVING COUNT(*) > 1 LIMIT 100`
    )
    .bind(...params)
    .all();

  const perAsset = {};
  for (const r of perAssetRes?.results || []) {
    perAsset[String(r.asset_id)] = {
      count: Number(r.row_count || 0),
      minTs: r.min_ts === null || r.min_ts === undefined ? null : Number(r.min_ts),
      maxTs: r.max_ts === null || r.max_ts === undefined ? null : Number(r.max_ts)
    };
  }

  return {
    table: spec.table,
    count: Number(overall?.row_count || 0),
    minTs: overall?.min_ts === null || overall?.min_ts === undefined ? null : Number(overall.min_ts),
    maxTs: overall?.max_ts === null || overall?.max_ts === undefined ? null : Number(overall.max_ts),
    perAsset,
    duplicateKeys: (dupRes?.results || []).map((r) => ({
      key: makePkKey(spec, r),
      count: Number(r.dup_count || 0)
    }))
  };
}

async function fetchRowsMap(db, spec, filters, { pageSize = 500, maxRows = 50000 } = {}) {
  const { whereSql, params } = buildWhereClause(spec, filters);
  const colList = spec.cols.join(', ');
  const orderBy = spec.pkCols.join(', ');
  const map = new Map();
  let offset = 0;
  let truncated = false;
  let duplicateKeyCount = 0;

  while (offset < maxRows) {
    const limit = Math.min(pageSize, maxRows - offset);
    const res = await db
      .prepare(`SELECT ${colList} FROM ${spec.table} ${whereSql} ORDER BY ${orderBy} ASC LIMIT ? OFFSET ?`)
      .bind(...params, limit, offset)
      .all();
    const rows = res?.results || [];
    for (const row of rows) {
      const k = makePkKey(spec, row);
      if (map.has(k)) {
        duplicateKeyCount += 1;
      }
      map.set(k, row);
    }
    if (rows.length < limit) break;
    offset += rows.length;
    if (offset >= maxRows) truncated = true;
  }

  return { map, truncated, duplicateKeyCount };
}

function buildUpsertStatement(targetDb, spec, row) {
  const colList = spec.cols.join(', ');
  const placeholders = spec.cols.map(() => '?').join(', ');
  const pkList = spec.pkCols.join(', ');
  const updateCols = spec.cols.filter((c) => !spec.pkCols.includes(c));
  const sql = updateCols.length > 0
    ? `INSERT INTO ${spec.table} (${colList}) VALUES (${placeholders}) ON CONFLICT(${pkList}) DO UPDATE SET ${updateCols.map((c) => `${c} = excluded.${c}`).join(', ')}`
    : `INSERT OR IGNORE INTO ${spec.table} (${colList}) VALUES (${placeholders})`;
  const values = spec.cols.map((c) => (row[c] === undefined ? null : row[c]));
  return targetDb.prepare(sql).bind(...values);
}

/**
 * Compares a single market history table between sourceDb (D1) and targetDb (Turso).
 * Strictly read-only by default (`apply: false`).
 * Repairs require BOTH `apply: true` AND `confirmRepair: true` (and optional `expectedDiffHash`).
 * Extra rows existing only in targetDb are reported and NEVER automatically deleted.
 */
export async function reconcileTableData({
  sourceDb,
  targetDb,
  tableName,
  assetId = null,
  fromTs = null,
  toTs = null,
  pageSize = 500,
  maxRows = 50000,
  floatTolerance = 0,
  maxSamples = 50,
  apply = false,
  confirmRepair = false,
  expectedDiffHash = null,
  repairBatchSize = 50
} = {}) {
  if (!sourceDb || !targetDb) {
    throw new Error('هر دو اتصال sourceDb و targetDb برای Reconciliation الزامی هستند.');
  }
  const spec = getTableSpec(tableName);
  const filters = { assetId, fromTs, toTs };

  const [sourceSummary, targetSummary] = await Promise.all([
    summarizeTableForReconciliation(sourceDb, spec.table, filters),
    summarizeTableForReconciliation(targetDb, spec.table, filters)
  ]);

  const [sourceData, targetData] = await Promise.all([
    fetchRowsMap(sourceDb, spec, filters, { pageSize, maxRows }),
    fetchRowsMap(targetDb, spec, filters, { pageSize, maxRows })
  ]);

  const perAssetDiffs = {};
  const allAssets = new Set([...Object.keys(sourceSummary.perAsset), ...Object.keys(targetSummary.perAsset)]);
  for (const id of [...allAssets].sort()) {
    const s = sourceSummary.perAsset[id] || { count: 0, minTs: null, maxTs: null };
    const t = targetSummary.perAsset[id] || { count: 0, minTs: null, maxTs: null };
    if (s.count !== t.count || s.minTs !== t.minTs || s.maxTs !== t.maxTs) {
      perAssetDiffs[id] = { source: s, target: t };
    }
  }

  const missingInTarget = [];
  const mismatchedRows = [];
  const extraInTarget = [];

  for (const [key, srcRow] of sourceData.map.entries()) {
    const tgtRow = targetData.map.get(key);
    if (!tgtRow) {
      missingInTarget.push({ key, row: srcRow });
      continue;
    }
    const diffCols = [];
    for (const col of spec.cols) {
      if (!valuesEqual(srcRow[col], tgtRow[col], floatTolerance)) {
        diffCols.push({
          col,
          source: srcRow[col] === undefined ? null : srcRow[col],
          target: tgtRow[col] === undefined ? null : tgtRow[col],
          isOhlc: spec.ohlcCols.includes(col),
          isSource: col === spec.sourceCol
        });
      }
    }
    if (diffCols.length > 0) {
      mismatchedRows.push({ key, diffCols, row: srcRow });
    }
  }

  for (const [key, tgtRow] of targetData.map.entries()) {
    if (!sourceData.map.has(key)) {
      extraInTarget.push({ key, row: tgtRow });
    }
  }

  const diffHashInput = JSON.stringify({
    table: spec.table,
    missing: missingInTarget.map((x) => x.key).sort(),
    mismatched: mismatchedRows.map((x) => ({ k: x.key, c: x.diffCols.map((d) => d.col) })),
    extra: extraInTarget.map((x) => x.key).sort()
  });
  const diffHash = (await sha256Hex(diffHashInput)).slice(0, 32);

  const inSync =
    sourceSummary.count === targetSummary.count &&
    sourceSummary.minTs === targetSummary.minTs &&
    sourceSummary.maxTs === targetSummary.maxTs &&
    Object.keys(perAssetDiffs).length === 0 &&
    missingInTarget.length === 0 &&
    mismatchedRows.length === 0 &&
    extraInTarget.length === 0 &&
    sourceSummary.duplicateKeys.length === 0 &&
    targetSummary.duplicateKeys.length === 0 &&
    !sourceData.truncated &&
    !targetData.truncated;

  const report = {
    table: spec.table,
    dryRun: !apply,
    inSync,
    diffHash,
    truncated: sourceData.truncated || targetData.truncated,
    counts: {
      source: sourceSummary.count,
      target: targetSummary.count,
      missingInTarget: missingInTarget.length,
      mismatchedRows: mismatchedRows.length,
      extraInTarget: extraInTarget.length,
      sourceDuplicates: sourceSummary.duplicateKeys.length,
      targetDuplicates: targetSummary.duplicateKeys.length
    },
    timestamps: {
      source: { minTs: sourceSummary.minTs, maxTs: sourceSummary.maxTs },
      target: { minTs: targetSummary.minTs, maxTs: targetSummary.maxTs }
    },
    perAssetDiffs,
    samples: {
      missingInTarget: missingInTarget.slice(0, maxSamples).map((x) => x.key),
      mismatchedRows: mismatchedRows.slice(0, maxSamples).map((x) => ({ key: x.key, diffCols: x.diffCols })),
      extraInTarget: extraInTarget.slice(0, maxSamples).map((x) => x.key)
    },
    repair: {
      attempted: false,
      repairedRows: 0,
      skippedExtraRows: extraInTarget.length,
      errors: []
    }
  };

  if (!apply) {
    return report;
  }

  if (!confirmRepair) {
    throw new Error('اصلاح داده‌ها بدون تأیید صریح (confirmRepair: true) مجاز نیست.');
  }
  if (expectedDiffHash && expectedDiffHash !== diffHash) {
    throw new Error('وضعیت اختلاف داده‌ها تغییر کرده است (عدم تطابق expectedDiffHash)؛ ابتدا گزارش جدید بگیرید.');
  }
  if (report.truncated) {
    throw new Error('به دلیل بزرگ‌بودن بازه (truncated)، اجرای اصلاح خودکار روی این بازه متوقف شد.');
  }

  const rowsToUpsert = [
    ...missingInTarget.map((x) => x.row),
    ...mismatchedRows.map((x) => x.row)
  ];

  report.repair.attempted = true;
  const safeBatchSize = Math.max(1, Math.min(200, Math.floor(Number(repairBatchSize) || 50)));
  for (let i = 0; i < rowsToUpsert.length; i += safeBatchSize) {
    const chunk = rowsToUpsert.slice(i, i + safeBatchSize);
    const stmts = chunk.map((row) => buildUpsertStatement(targetDb, spec, row));
    try {
      await targetDb.batch(stmts);
      report.repair.repairedRows += chunk.length;
    } catch (err) {
      report.repair.errors.push({
        offset: i,
        count: chunk.length,
        code: typeof err?.code === 'string' ? err.code : 'REPAIR_BATCH_ERROR',
        message: sanitizeErrorMessage(err?.message || String(err))
      });
    }
  }

  return report;
}

export async function reconcileAllMarketHistoryTables({ sourceDb, targetDb, ...opts } = {}) {
  const results = {};
  let allInSync = true;
  for (const tableName of Object.keys(MARKET_HISTORY_TABLE_SPECS)) {
    const res = await reconcileTableData({ sourceDb, targetDb, tableName, ...opts });
    results[tableName] = res;
    if (!res.inSync) allInSync = false;
  }
  return {
    allInSync,
    dryRun: !opts.apply,
    tables: results
  };
}
