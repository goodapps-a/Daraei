// Market history Dual-Write Mirror Failure Ledger & D1 <-> Turso Reconciliation Engine.
//
// Design guarantees:
// - Zero schema changes required on D1 or Turso (mirror failure ledger reuses the existing
//   operational D1 `kv` table under the isolated prefix `turso_mirror_fail:`).
// - Never stores raw SQL text, raw auth tokens, or bulk parameters in the ledger; stores only
//   deterministic SHA-256 hashes, extracted table names, bounded logical keys, and sanitized
//   error metadata so secrets and ledger size stay strictly bounded.
// - Distinct records sharing the same parameterized SQL template NEVER collide during dedupe.
//   When exact logical keys cannot be extracted, the entry is marked `unknown_key` with
//   `replayable: false` so it is never blindly auto-replayed.
// - Reconciliation uses composite-PK keyset cursor pagination (NO `OFFSET`, NO full-table RAM
//   Map), value-sensitive canonical hashing (String/Number/NULL/Blob/BigInt safe), read-only
//   defaults (`apply: false`, `dryRun: true`), mandatory `confirmRepair: true` AND
//   `expectedDiffHash` on repairs, and NEVER auto-deletes extra rows on the target database.

import { extractSqlTableNames } from './turso-market-db.js';

export const MIRROR_FAILURE_KEY_PREFIX = 'turso_mirror_fail:';
export const MIRROR_FAILURE_STATUSES = Object.freeze([
  'pending',
  'unknown_key',
  'replayed',
  'resolved',
  'discarded'
]);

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
    cols: Object.freeze([
      'asset_id', 'bucket_ts', 'price', 'open_price', 'high_price', 'low_price',
      'samples', 'src', 'updated_at', 'open_ts', 'close_ts'
    ]),
    ohlcCols: Object.freeze(['open_price', 'high_price', 'low_price', 'price']),
    sourceCol: 'src'
  }),
  price_history_4h: Object.freeze({
    table: 'price_history_4h',
    pkCols: Object.freeze(['asset_id', 'bucket_ts']),
    tsCol: 'bucket_ts',
    cols: Object.freeze([
      'asset_id', 'bucket_ts', 'price', 'open_price', 'high_price', 'low_price',
      'samples', 'src', 'updated_at', 'open_ts', 'close_ts'
    ]),
    ohlcCols: Object.freeze(['open_price', 'high_price', 'low_price', 'price']),
    sourceCol: 'src'
  }),
  price_history_8h: Object.freeze({
    table: 'price_history_8h',
    pkCols: Object.freeze(['asset_id', 'bucket_ts']),
    tsCol: 'bucket_ts',
    cols: Object.freeze([
      'asset_id', 'bucket_ts', 'price', 'open_price', 'high_price', 'low_price',
      'samples', 'src', 'updated_at', 'open_ts', 'close_ts'
    ]),
    ohlcCols: Object.freeze(['open_price', 'high_price', 'low_price', 'price']),
    sourceCol: 'src'
  }),
  price_history_daily: Object.freeze({
    table: 'price_history_daily',
    pkCols: Object.freeze(['asset_id', 'day_ts', 'src']),
    tsCol: 'day_ts',
    cols: Object.freeze([
      'asset_id', 'day_ts', 'price', 'open_price', 'high_price', 'low_price',
      'samples', 'src', 'updated_at', 'open_ts', 'close_ts'
    ]),
    ohlcCols: Object.freeze(['open_price', 'high_price', 'low_price', 'price']),
    sourceCol: 'src'
  }),
  price_history_3d: Object.freeze({
    table: 'price_history_3d',
    pkCols: Object.freeze(['asset_id', 'bucket_ts']),
    tsCol: 'bucket_ts',
    cols: Object.freeze([
      'asset_id', 'bucket_ts', 'price', 'open_price', 'high_price', 'low_price',
      'samples', 'src', 'updated_at', 'open_ts', 'close_ts'
    ]),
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

function toByteView(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

/**
 * Type-tagged canonical string representation safe for:
 * null, undefined, boolean, number (incl. -0, NaN, Infinity), bigint, string, Blob/Uint8Array, arrays, objects.
 */
export function canonicalSerializeValue(value) {
  if (value === null) return 'N';
  if (value === undefined) return 'U';
  const t = typeof value;
  if (t === 'boolean') return value ? 'B:1' : 'B:0';
  if (t === 'bigint') return `I:${value.toString(10)}`;
  if (t === 'number') {
    if (Object.is(value, -0)) return 'F:-0';
    if (Number.isNaN(value)) return 'F:NaN';
    if (!Number.isFinite(value)) return value > 0 ? 'F:+Inf' : 'F:-Inf';
    return `F:${value.toString()}`;
  }
  if (t === 'string') return `S:${JSON.stringify(value)}`;
  const bytes = toByteView(value);
  if (bytes) return `X:${bytesToHex(bytes)}`;
  if (Array.isArray(value)) {
    return `A:[${value.map((v) => canonicalSerializeValue(v)).join(',')}]`;
  }
  if (t === 'object') {
    const keys = Object.keys(value).sort();
    return `O:{${keys.map((k) => `${JSON.stringify(k)}:${canonicalSerializeValue(value[k])}`).join(',')}}`;
  }
  return `?:${String(value)}`;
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
    .replace(/(authorization\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:auth_?token|token|api_?key|key|secret)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sanitizeScalarKey(val) {
  if (typeof val === 'string') return val.slice(0, 128);
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'bigint') return val.toString(10);
  return undefined;
}

function sanitizeLogicalKeys(rawKeys) {
  if (!rawKeys || typeof rawKeys !== 'object') return null;
  const allowed = ['table', 'asset_id', 't', 'ts', 'ts_min', 'ts_max', 'day_ts', 'bucket_ts', 'src', 'source'];
  const out = {};
  for (const k of allowed) {
    if (Object.prototype.hasOwnProperty.call(rawKeys, k)) {
      const clean = sanitizeScalarKey(rawKeys[k]);
      if (clean !== undefined) out[k] = clean;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Best-effort extraction of bounded logical keys (table, asset_id, t/bucket_ts/day_ts, src/source)
 * from parameterized INSERT/UPDATE/DELETE statements on known history tables.
 * Never returns raw SQL or arbitrary non-key columns. Returns null when key cannot be reliably extracted.
 */
export function extractLogicalKeysFromSql(sql, params = []) {
  if (typeof sql !== 'string' || !Array.isArray(params) || params.length === 0) {
    return null;
  }
  const tables = extractSqlTableNames(sql);
  const targetTable = tables.find((t) => MARKET_HISTORY_TABLE_SPECS[t]) || null;
  if (!targetTable) return null;
  const spec = MARKET_HISTORY_TABLE_SPECS[targetTable];

  // Try matching INSERT [OR ...] INTO <table> (<col1>, <col2>, ...) VALUES (?, ?, ...)
  const insertMatch = sql.match(
    /INSERT\s+(?:OR\s+\w+\s+)?INTO\s+(?:["`[\]]?\w+["`[\]]?\.)?["`[\]]?(\w+)["`[\]]?\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)/i
  );
  if (insertMatch && String(insertMatch[1]).toLowerCase() === targetTable) {
    const colNames = insertMatch[2].split(',').map((c) => c.trim().replace(/^["`[]|["`\]]$/g, '').toLowerCase());
    const valExprs = insertMatch[3].split(',').map((v) => v.trim());
    if (colNames.length === valExprs.length) {
      let pIdx = 0;
      const extracted = { table: targetTable };
      for (let i = 0; i < valExprs.length; i++) {
        if (valExprs[i] === '?') {
          const val = params[pIdx++];
          const col = colNames[i];
          if (col === 'asset_id' || col === spec.tsCol || col === spec.sourceCol) {
            const clean = sanitizeScalarKey(val);
            if (clean !== undefined) extracted[col] = clean;
          }
        }
      }
      if (spec.pkCols.every((pk) => extracted[pk] !== undefined)) {
        return extracted;
      }
    }
  }

  // Try matching WHERE clauses referencing positional '?' placeholders for known PK columns
  const whereMatch = sql.match(/\bWHERE\b([\s\S]+?)(?:\bRETURNING\b|\bORDER\b|\bLIMIT\b|;|$)/i);
  if (whereMatch) {
    const beforeWhere = sql.slice(0, whereMatch.index);
    const leadingPlaceholders = (beforeWhere.match(/\?/g) || []).length;
    const whereClause = whereMatch[1];
    let pIdx = leadingPlaceholders;
    const extracted = { table: targetTable };
    const eqRe = /["`[]?([a-zA-Z_][a-zA-Z0-9_]*)["`\]]?\s*=\s*\?/g;
    let m;
    const allPlaceholders = [];
    const tokenRe = /\?|["`[]?([a-zA-Z_][a-zA-Z0-9_]*)["`\]]?\s*=\s*\?/g;
    while ((m = tokenRe.exec(whereClause)) !== null) {
      if (m[0] === '?') {
        allPlaceholders.push({ col: null, idx: pIdx++ });
      } else {
        allPlaceholders.push({ col: m[1].toLowerCase(), idx: pIdx++ });
      }
    }
    void eqRe;
    for (const item of allPlaceholders) {
      if (item.col && (item.col === 'asset_id' || item.col === spec.tsCol || item.col === spec.sourceCol)) {
        const clean = sanitizeScalarKey(params[item.idx]);
        if (clean !== undefined) extracted[item.col] = clean;
      }
    }
    if (extracted.asset_id !== undefined && extracted[spec.tsCol] !== undefined) {
      return extracted;
    }
  }

  return null;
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

  async function buildFingerprint({ op, sql = '', sqls = null, keys = null, tables = [], paramsHash = '' }) {
    const normalizedSqlRef = Array.isArray(sqls)
      ? sqls.map((s) => String(s || '').trim()).join('\n;\n')
      : String(sql || '').trim();
    const sqlHash = await sha256Hex(normalizedSqlRef);
    const keyPart = keys ? canonicalSerializeValue(keys) : `NO_KEY:${paramsHash}`;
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

      let keys = sanitizeLogicalKeys(event.keys);
      if (!keys && typeof event.sql === 'string' && Array.isArray(event.params)) {
        keys = extractLogicalKeysFromSql(event.sql, event.params);
      }

      // Compute a bounded hash of bound params only to prevent merging distinct failed records
      // that share the same SQL template when structured key extraction isn't possible.
      // Raw parameter values are NEVER stored in the ledger.
      let paramsHash = '';
      if (!keys) {
        if (Array.isArray(event.params) && event.params.length > 0) {
          paramsHash = (await sha256Hex(canonicalSerializeValue(event.params))).slice(0, 16);
        } else if (Array.isArray(event.paramsList) && event.paramsList.length > 0) {
          paramsHash = (await sha256Hex(canonicalSerializeValue(event.paramsList))).slice(0, 16);
        }
      }

      const hasExactKey = Boolean(keys);
      const { id, sqlHash } = await buildFingerprint({
        op,
        sql: event.sql || '',
        sqls: Array.isArray(event.sqls) ? event.sqls : null,
        keys,
        tables,
        paramsHash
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
        status: hasExactKey ? 'pending' : 'unknown_key',
        replayable: hasExactKey,
        replayMode: hasExactKey ? 'reconcile_key_range' : 'manual_reconcile_only',
        tables,
        ...(keys ? { keys } : {}),
        ...(paramsHash ? { paramsHash } : {}),
        sqlHash,
        statementCount:
          Number.isInteger(event.count) && event.count > 0
            ? event.count
            : (Array.isArray(event.sqls) ? event.sqls.length : 1),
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
      resolvedAt: status === 'pending' || status === 'unknown_key' ? null : now,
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
      if (item.status === 'pending' || item.status === 'unknown_key') continue;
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

function buildWhereClause(spec, { assetId = null, fromTs = null, toTs = null } = {}, afterKeyTuple = null) {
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
  if (Array.isArray(afterKeyTuple) && afterKeyTuple.length === spec.pkCols.length) {
    const pkTupleSql = `(${spec.pkCols.join(', ')})`;
    const qTupleSql = `(${spec.pkCols.map(() => '?').join(', ')})`;
    clauses.push(`${pkTupleSql} > ${qTupleSql}`);
    params.push(...afterKeyTuple);
  }
  return {
    whereSql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '',
    params
  };
}

function extractPkTuple(spec, row) {
  return spec.pkCols.map((col) => (row[col] === undefined ? null : row[col]));
}

function makePkKey(spec, row) {
  return canonicalSerializeValue(extractPkTuple(spec, row));
}

function sqlTypeRank(v) {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'number' || typeof v === 'bigint') return 1;
  if (typeof v === 'string') return 2;
  if (toByteView(v)) return 3;
  return 4;
}

function compareSqlScalar(a, b) {
  const ra = sqlTypeRank(a);
  const rb = sqlTypeRank(b);
  if (ra !== rb) return ra < rb ? -1 : 1;
  if (ra === 0) return 0;
  if (ra === 1) {
    if (typeof a === 'bigint' || typeof b === 'bigint') {
      const ba = typeof a === 'bigint' ? a : BigInt(Math.trunc(a));
      const bb = typeof b === 'bigint' ? b : BigInt(Math.trunc(b));
      if (ba === bb) return 0;
      return ba < bb ? -1 : 1;
    }
    if (a === b) return 0;
    return a < b ? -1 : 1;
  }
  if (ra === 2) {
    if (a === b) return 0;
    return a < b ? -1 : 1;
  }
  if (ra === 3) {
    const ba = toByteView(a);
    const bb = toByteView(b);
    const minLen = Math.min(ba.length, bb.length);
    for (let i = 0; i < minLen; i++) {
      if (ba[i] !== bb[i]) return ba[i] < bb[i] ? -1 : 1;
    }
    if (ba.length === bb.length) return 0;
    return ba.length < bb.length ? -1 : 1;
  }
  const sa = canonicalSerializeValue(a);
  const sb = canonicalSerializeValue(b);
  if (sa === sb) return 0;
  return sa < sb ? -1 : 1;
}

function comparePkTuples(a, b) {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const c = compareSqlScalar(a[i], b[i]);
    if (c !== 0) return c;
  }
  return a.length - b.length;
}

export function valuesEqual(a, b, floatTolerance = 0) {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  const ba = toByteView(a);
  const bb = toByteView(b);
  if (ba || bb) {
    if (!ba || !bb || ba.length !== bb.length) return false;
    for (let i = 0; i < ba.length; i++) {
      if (ba[i] !== bb[i]) return false;
    }
    return true;
  }
  if (typeof a === 'bigint' || typeof b === 'bigint') {
    return typeof a === 'bigint' && typeof b === 'bigint' && a === b;
  }
  if (typeof a === 'number' && typeof b === 'number') {
    if (Number.isNaN(a) && Number.isNaN(b)) return true;
    if (Object.is(a, -0) && Object.is(b, -0)) return true;
    if (floatTolerance > 0) return Math.abs(a - b) <= floatTolerance;
    return a === b;
  }
  return typeof a === typeof b && a === b;
}

function buildRowCanonicalPayload(spec, row) {
  return spec.cols.map((col) => `${col}=${canonicalSerializeValue(row[col])}`).join('|');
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

function createKeysetPageReader(db, spec, filters, pageSize, startAfterKey = null) {
  const colList = spec.cols.join(', ');
  const orderBy = spec.pkCols.join(', ');
  let afterTuple = Array.isArray(startAfterKey) && startAfterKey.length === spec.pkCols.length
    ? startAfterKey.slice()
    : null;
  let buffer = [];
  let idx = 0;
  let exhausted = false;

  async function refill() {
    if (exhausted) return;
    const { whereSql, params } = buildWhereClause(spec, filters, afterTuple);
    const res = await db
      .prepare(`SELECT ${colList} FROM ${spec.table} ${whereSql} ORDER BY ${orderBy} ASC LIMIT ?`)
      .bind(...params, pageSize)
      .all();
    const rows = res?.results || [];
    buffer = rows;
    idx = 0;
    if (rows.length > 0) {
      afterTuple = extractPkTuple(spec, rows[rows.length - 1]);
    }
    if (rows.length < pageSize) {
      exhausted = true;
    }
  }

  return {
    async peek() {
      if (idx >= buffer.length) {
        await refill();
      }
      if (idx >= buffer.length) return null;
      return buffer[idx];
    },
    consume() {
      const row = buffer[idx++];
      return row;
    },
    hasMoreBufferedOrRemote() {
      return idx < buffer.length || !exhausted;
    }
  };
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
 * Compares a single market history table between sourceDb (D1) and targetDb (Turso)
 * using composite-PK keyset pagination (zero `OFFSET`, bounded memory).
 *
 * - Strictly read-only by default (`apply: false`).
 * - Repairs require ALL of:
 *     1. `apply: true`
 *     2. `confirmRepair: true`
 *     3. non-empty `expectedDiffHash` matching the freshly computed value-sensitive `diffHash`
 *     4. complete (non-truncated) scan with zero duplicate primary keys
 * - Extra rows existing only in targetDb are reported and NEVER automatically deleted.
 */
export async function reconcileTableData({
  sourceDb,
  targetDb,
  tableName,
  assetId = null,
  fromTs = null,
  toTs = null,
  resumeAfterKey = null,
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
  const safePageSize = Math.max(1, Math.min(2000, Math.floor(Number(pageSize) || 500)));
  const safeMaxRows = Math.max(1, Math.floor(Number(maxRows) || 50000));

  const [sourceSummary, targetSummary] = await Promise.all([
    summarizeTableForReconciliation(sourceDb, spec.table, filters),
    summarizeTableForReconciliation(targetDb, spec.table, filters)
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

  const srcReader = createKeysetPageReader(sourceDb, spec, filters, safePageSize, resumeAfterKey);
  const tgtReader = createKeysetPageReader(targetDb, spec, filters, safePageSize, resumeAfterKey);

  let processedRows = 0;
  let lastKeyTuple = null;
  let truncated = false;
  let missingCount = 0;
  let mismatchedCount = 0;
  let extraCount = 0;
  const sampleMissing = [];
  const sampleMismatched = [];
  const sampleExtra = [];
  const rowsToUpsert = [];
  let rollingDiffHash = await sha256Hex(`RECON_INIT|${spec.table}`);

  async function foldDiffEvent(tag, payload) {
    rollingDiffHash = await sha256Hex(`${rollingDiffHash}|${tag}:${payload}`);
  }

  while (true) {
    const [srcRow, tgtRow] = await Promise.all([srcReader.peek(), tgtReader.peek()]);
    if (!srcRow && !tgtRow) break;

    if (processedRows >= safeMaxRows) {
      truncated = true;
      break;
    }

    if (srcRow && !tgtRow) {
      srcReader.consume();
      const pkTuple = extractPkTuple(spec, srcRow);
      const key = canonicalSerializeValue(pkTuple);
      lastKeyTuple = pkTuple;
      processedRows += 1;
      missingCount += 1;
      if (sampleMissing.length < maxSamples) sampleMissing.push(key);
      await foldDiffEvent('MISS', `${key}|${buildRowCanonicalPayload(spec, srcRow)}`);
      if (apply) rowsToUpsert.push(srcRow);
      continue;
    }

    if (!srcRow && tgtRow) {
      tgtReader.consume();
      const pkTuple = extractPkTuple(spec, tgtRow);
      const key = canonicalSerializeValue(pkTuple);
      lastKeyTuple = pkTuple;
      processedRows += 1;
      extraCount += 1;
      if (sampleExtra.length < maxSamples) sampleExtra.push(key);
      await foldDiffEvent('EXTRA', `${key}|${buildRowCanonicalPayload(spec, tgtRow)}`);
      continue;
    }

    const srcPk = extractPkTuple(spec, srcRow);
    const tgtPk = extractPkTuple(spec, tgtRow);
    const cmp = comparePkTuples(srcPk, tgtPk);

    if (cmp < 0) {
      srcReader.consume();
      const key = canonicalSerializeValue(srcPk);
      lastKeyTuple = srcPk;
      processedRows += 1;
      missingCount += 1;
      if (sampleMissing.length < maxSamples) sampleMissing.push(key);
      await foldDiffEvent('MISS', `${key}|${buildRowCanonicalPayload(spec, srcRow)}`);
      if (apply) rowsToUpsert.push(srcRow);
    } else if (cmp > 0) {
      tgtReader.consume();
      const key = canonicalSerializeValue(tgtPk);
      lastKeyTuple = tgtPk;
      processedRows += 1;
      extraCount += 1;
      if (sampleExtra.length < maxSamples) sampleExtra.push(key);
      await foldDiffEvent('EXTRA', `${key}|${buildRowCanonicalPayload(spec, tgtRow)}`);
    } else {
      srcReader.consume();
      tgtReader.consume();
      const key = canonicalSerializeValue(srcPk);
      lastKeyTuple = srcPk;
      processedRows += 1;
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
        mismatchedCount += 1;
        if (sampleMismatched.length < maxSamples) {
          sampleMismatched.push({ key, diffCols });
        }
        const valsHash = diffCols
          .map((d) => `${d.col}:${canonicalSerializeValue(d.source)}=>${canonicalSerializeValue(d.target)}`)
          .join(',');
        await foldDiffEvent('MISM', `${key}|${valsHash}`);
        if (apply) rowsToUpsert.push(srcRow);
      }
    }
  }

  const diffHash = rollingDiffHash.slice(0, 32);
  const complete = !truncated;

  const inSync =
    complete &&
    !resumeAfterKey &&
    sourceSummary.count === targetSummary.count &&
    sourceSummary.minTs === targetSummary.minTs &&
    sourceSummary.maxTs === targetSummary.maxTs &&
    Object.keys(perAssetDiffs).length === 0 &&
    missingCount === 0 &&
    mismatchedCount === 0 &&
    extraCount === 0 &&
    sourceSummary.duplicateKeys.length === 0 &&
    targetSummary.duplicateKeys.length === 0;

  const report = {
    table: spec.table,
    pagination: 'keyset_pk',
    dryRun: !apply,
    inSync,
    diffHash,
    truncated,
    complete,
    cursor: {
      resumedFromKey: resumeAfterKey || null,
      lastKey: lastKeyTuple,
      nextKey: truncated ? lastKeyTuple : null,
      complete,
      truncated,
      processedRows
    },
    counts: {
      source: sourceSummary.count,
      target: targetSummary.count,
      missingInTarget: missingCount,
      mismatchedRows: mismatchedCount,
      extraInTarget: extraCount,
      sourceDuplicates: sourceSummary.duplicateKeys.length,
      targetDuplicates: targetSummary.duplicateKeys.length
    },
    timestamps: {
      source: { minTs: sourceSummary.minTs, maxTs: sourceSummary.maxTs },
      target: { minTs: targetSummary.minTs, maxTs: targetSummary.maxTs }
    },
    perAssetDiffs,
    samples: {
      missingInTarget: sampleMissing,
      mismatchedRows: sampleMismatched,
      extraInTarget: sampleExtra
    },
    repair: {
      attempted: false,
      repairedRows: 0,
      skippedExtraRows: extraCount,
      errors: []
    }
  };

  if (!apply) {
    return report;
  }

  if (!confirmRepair) {
    throw new Error('اصلاح داده‌ها بدون تأیید صریح (confirmRepair: true) مجاز نیست.');
  }
  if (typeof expectedDiffHash !== 'string' || !expectedDiffHash.trim()) {
    throw new Error('ارسال expectedDiffHash معتبر از گزارش قبلی برای اجرای اصلاح (apply: true) اجباری است.');
  }
  if (expectedDiffHash.trim() !== diffHash) {
    throw new Error('وضعیت اختلاف داده‌ها تغییر کرده است (عدم تطابق expectedDiffHash)؛ ابتدا گزارش جدید بگیرید.');
  }
  if (truncated) {
    throw new Error('به دلیل بزرگ‌بودن بازه (truncated)، اجرای اصلاح خودکار روی این بازه متوقف شد.');
  }
  if (sourceSummary.duplicateKeys.length > 0 || targetSummary.duplicateKeys.length > 0) {
    throw new Error('وجود کلید اصلی تکراری در مبدأ یا مقصد شناسایی شد؛ اجرای اصلاح خودکار متوقف شد.');
  }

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
  let allComplete = true;
  for (const tableName of Object.keys(MARKET_HISTORY_TABLE_SPECS)) {
    const res = await reconcileTableData({ sourceDb, targetDb, tableName, ...opts });
    results[tableName] = res;
    if (!res.inSync) allInSync = false;
    if (!res.complete) allComplete = false;
  }
  return {
    allInSync,
    complete: allComplete,
    dryRun: !opts.apply,
    tables: results
  };
}
