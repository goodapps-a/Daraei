// Market history Dual-Write Mirror Failure Ledger & D1 <-> Turso Reconciliation Engine.
//
// Design guarantees:
// - Zero schema changes required on D1 or Turso (mirror failure ledger reuses the existing
//   operational D1 `kv` table under the isolated prefix `turso_mirror_fail:`).
// - SQL logical key extraction uses the real SQLite tokenizer (`tokenizeSql`) rather than regex
//   counting, requires ALL composite primary-key columns with valid non-truncated types, and
//   fails closed (`status: 'unknown_key'`, `keyExact: false`, `replayEligible: false`) for any
//   ambiguous, multi-row, OR/IN/subquery, PK-mutating, or placeholder-mismatched statement.
// - No automatic replay executor exists in Phase 1: `replayable` is honestly `false` everywhere;
//   exact-key INSERT/UPDATE are marked `replayEligible: true` (`manual_reconcile_key_range`),
//   while DELETE is marked `replayEligible: false` (`manual_delete_review`).
// - Ledger mutations (`recordFailure`, `markResolved`, `pruneResolved`) use atomic SQLite
//   Compare-and-Swap (`INSERT OR IGNORE` / `UPDATE ... WHERE k = ? AND v = ?` /
//   `DELETE ... WHERE k = ? AND v = ?`) to prevent lost attempts, overwriting newer failures,
//   or pruning records that concurrently reverted to pending.
// - `listFailures()` escapes LIKE wildcards (`\`, `%`, `_`) and verifies `row.k === parsed.id`.
// - Reconciliation uses composite-PK keyset pagination (zero `OFFSET`, bounded memory), UTF-8
//   byte comparison matching SQLite `BINARY` collation (including non-BMP Unicode),
//   config- & value-sensitive canonical `diffHash`, pre/post scan consistency checks, hard bounds
//   on `maxRows`/`pageSize`, mandatory `confirmRepair: true` AND `expectedDiffHash`, and
//   two-phase per-PK re-verification before repair writes (never auto-deleting extra rows).

import { extractSqlTableNames, tokenizeSql, sanitizeSensitiveText } from './turso-market-db.js';

export const MIRROR_FAILURE_KEY_PREFIX = 'turso_mirror_fail:';
export const RECONCILIATION_SCHEMA_VERSION = '001_market_history_v1';
export const HARD_MAX_RECONCILE_ROWS = 100000;
export const HARD_MAX_PAGE_SIZE = 2000;
export const HARD_MAX_REPAIR_BATCH_SIZE = 200;
const MAX_KEY_STRING_LEN = 128;
const MAX_CAS_RETRIES = 6;
const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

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
    pkTypes: Object.freeze({ asset_id: 'text', t: 'int' }),
    tsCol: 't',
    cols: Object.freeze(['asset_id', 't', 'price', 'src']),
    ohlcCols: Object.freeze([]),
    sourceCol: 'src'
  }),
  price_history_hourly: Object.freeze({
    table: 'price_history_hourly',
    pkCols: Object.freeze(['asset_id', 'bucket_ts', 'src']),
    pkTypes: Object.freeze({ asset_id: 'text', bucket_ts: 'int', src: 'text' }),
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
    pkTypes: Object.freeze({ asset_id: 'text', bucket_ts: 'int' }),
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
    pkTypes: Object.freeze({ asset_id: 'text', bucket_ts: 'int' }),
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
    pkTypes: Object.freeze({ asset_id: 'text', day_ts: 'int', src: 'text' }),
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
    pkTypes: Object.freeze({ asset_id: 'text', bucket_ts: 'int' }),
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
    pkTypes: Object.freeze({ asset_id: 'text', day_ts: 'int', source: 'text' }),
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

function encodeUtf8Bytes(str) {
  if (utf8Encoder) return utf8Encoder.encode(str);
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    let code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  }
  return new Uint8Array(bytes);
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
  if (globalThis.crypto?.subtle && utf8Encoder) {
    const data = utf8Encoder.encode(input);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
    return bytesToHex(new Uint8Array(digest));
  }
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
  return sanitizeSensitiveText(raw, '', maxLen);
}

function escapeSqlLikePrefix(prefix) {
  return String(prefix).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

const MIN_SQLITE_INT64 = -9223372036854775808n;
const MAX_SQLITE_INT64 = 9223372036854775807n;

/**
 * Strictly validates a scalar key value against its real SQLite column type.
 * Never silently truncates strings, never accepts unsafe JS integers or floats for integer PKs,
 * and rejects null/undefined/objects/empty asset_ids.
 */
export function sanitizeScalarKey(val, expectedType = 'any', { allowEmptyString = false } = {}) {
  if (val === null || val === undefined) return undefined;
  if (expectedType === 'int') {
    if (typeof val === 'bigint') {
      if (val < MIN_SQLITE_INT64 || val > MAX_SQLITE_INT64) return undefined;
      return val.toString(10);
    }
    if (typeof val === 'number') {
      if (!Number.isFinite(val) || !Number.isInteger(val) || !Number.isSafeInteger(val) || Object.is(val, -0)) {
        return undefined;
      }
      return val;
    }
    return undefined;
  }
  if (expectedType === 'text') {
    if (typeof val !== 'string') return undefined;
    if (val.length > MAX_KEY_STRING_LEN) return undefined;
    if (!allowEmptyString && val.trim().length === 0) return undefined;
    return val;
  }
  if (typeof val === 'string') {
    if (val.length > MAX_KEY_STRING_LEN) return undefined;
    return val;
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val) || !Number.isInteger(val) || !Number.isSafeInteger(val) || Object.is(val, -0)) {
      return undefined;
    }
    return val;
  }
  if (typeof val === 'bigint') {
    if (val < MIN_SQLITE_INT64 || val > MAX_SQLITE_INT64) return undefined;
    return val.toString(10);
  }
  return undefined;
}

/**
 * Strictly validates a logical primary key object.
 * Requires:
 * - `table` matching one of the 7 real MARKET_HISTORY_TABLE_SPECS
 * - ALL composite primary key columns for that table present and validly typed
 * - NO extra or unknown properties
 * Incomplete or malformed objects are rejected (return null).
 */
export function sanitizeLogicalKeys(rawKeys) {
  if (!rawKeys || typeof rawKeys !== 'object' || Array.isArray(rawKeys)) return null;
  const tableName = typeof rawKeys.table === 'string' ? rawKeys.table.trim().toLowerCase() : '';
  const spec = MARKET_HISTORY_TABLE_SPECS[tableName];
  if (!spec) return null;

  const allowedKeys = new Set(['table', ...spec.pkCols]);
  for (const k of Object.keys(rawKeys)) {
    if (!allowedKeys.has(k)) return null;
  }

  const out = { table: spec.table };
  for (const col of spec.pkCols) {
    if (!Object.prototype.hasOwnProperty.call(rawKeys, col)) return null;
    const expectedType = spec.pkTypes[col] || 'text';
    const allowEmpty = col !== 'asset_id';
    const clean = sanitizeScalarKey(rawKeys[col], expectedType, { allowEmptyString: allowEmpty });
    if (clean === undefined) return null;
    out[col] = clean;
  }
  return out;
}

function isIdentOrWord(tok) {
  return Boolean(tok && (tok.type === 'word' || tok.type === 'ident'));
}

function normalizeTokenName(tok) {
  return String(tok?.value || '').toLowerCase();
}

function isNamedOrNumberedPlaceholder(tokens, idx) {
  const tok = tokens[idx];
  if (!tok || tok.type !== 'other') return false;
  if (tok.value === '?' && tokens[idx + 1]?.type === 'other' && /^\d/.test(tokens[idx + 1].value)) {
    return true;
  }
  if (tok.value === ':' || tok.value === '$' || tok.value === '@') {
    const next = tokens[idx + 1];
    if (next && (next.type === 'word' || next.type === 'ident' || (next.type === 'other' && /^\w/.test(next.value)))) {
      return true;
    }
  }
  return false;
}

function countPositionalPlaceholders(tokens) {
  let count = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (isNamedOrNumberedPlaceholder(tokens, i)) {
      return { ok: false, count: 0 };
    }
    if (tokens[i].type === 'other' && tokens[i].value === '?') {
      count += 1;
    }
  }
  return { ok: true, count };
}

function readSingleValueExpr(exprTokens, params, paramIdxRef) {
  if (!exprTokens || exprTokens.length === 0) return { ok: false, value: undefined };

  // Single positional '?' placeholder
  if (exprTokens.length === 1 && exprTokens[0].type === 'other' && exprTokens[0].value === '?') {
    if (paramIdxRef.value >= params.length) return { ok: false, value: undefined };
    const v = params[paramIdxRef.value++];
    return { ok: true, value: v };
  }

  // Single-quoted string literal (populated via includeRaw: true)
  if (exprTokens.length === 1 && exprTokens[0].type === 'string' && typeof exprTokens[0].value === 'string') {
    return { ok: true, value: exprTokens[0].value };
  }

  // Unsigned or signed integer literal tokens (tokenizer emits single-char 'other' tokens for digits/sign)
  let start = 0;
  let neg = false;
  if (exprTokens[0].type === 'other' && (exprTokens[0].value === '-' || exprTokens[0].value === '+')) {
    neg = exprTokens[0].value === '-';
    start = 1;
  }
  if (start < exprTokens.length && exprTokens.slice(start).every((t) => t.type === 'other' && /^\d$/.test(t.value))) {
    const digits = exprTokens.slice(start).map((t) => t.value).join('');
    if (digits.length > 0) {
      const str = neg ? `-${digits}` : digits;
      try {
        const big = BigInt(str);
        if (big < MIN_SQLITE_INT64 || big > MAX_SQLITE_INT64) return { ok: false, value: undefined };
        if (big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER)) {
          return { ok: true, value: Number(big) };
        }
        return { ok: true, value: big };
      } catch {
        return { ok: false, value: undefined };
      }
    }
  }

  // Any other expression (function call, arithmetic, column ref, subquery, NULL, float) cannot establish an exact key
  return { ok: false, value: undefined };
}

function splitTopLevelByComma(tokens) {
  const parts = [];
  let current = [];
  let depth = 0;
  for (const tok of tokens) {
    if (tok.type === 'lparen') depth += 1;
    else if (tok.type === 'rparen') {
      depth -= 1;
      if (depth < 0) return null;
    } else if (tok.type === 'comma' && depth === 0) {
      parts.push(current);
      current = [];
      continue;
    }
    current.push(tok);
  }
  if (depth !== 0) return null;
  parts.push(current);
  return parts;
}

function findMatchingParen(tokens, lparenIdx) {
  let depth = 0;
  for (let i = lparenIdx; i < tokens.length; i++) {
    if (tokens[i].type === 'lparen') depth += 1;
    else if (tokens[i].type === 'rparen') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseTableRef(tokens, startIdx) {
  let idx = startIdx;
  if (!isIdentOrWord(tokens[idx])) return null;
  let tableName = normalizeTokenName(tokens[idx]);
  idx += 1;
  if (tokens[idx]?.type === 'dot') {
    if (!isIdentOrWord(tokens[idx + 1])) return null;
    tableName = normalizeTokenName(tokens[idx + 1]);
    idx += 2;
  }
  return { tableName, nextIdx: idx };
}

function parseStrictAndWherePk(whereTokens, spec, params, leadingParamCount) {
  if (!whereTokens || whereTokens.length === 0) return { ok: false, reason: 'empty_where' };

  // Unwrap harmless outer parentheses only if fully matching the entire WHERE clause
  let work = whereTokens.slice();
  while (work.length >= 2 && work[0].type === 'lparen' && findMatchingParen(work, 0) === work.length - 1) {
    work = work.slice(1, -1);
  }

  // Split strictly by top-level AND; reject OR, IN, subqueries, parens inside clauses, inequalities
  const conjuncts = [];
  let current = [];
  for (const tok of work) {
    if (tok.type === 'lparen' || tok.type === 'rparen') {
      return { ok: false, reason: 'complex_where_parens' };
    }
    if (tok.type === 'word' && tok.value === 'OR') {
      return { ok: false, reason: 'where_contains_or' };
    }
    if (tok.type === 'word' && (tok.value === 'IN' || tok.value === 'LIKE' || tok.value === 'GLOB' || tok.value === 'BETWEEN' || tok.value === 'IS' || tok.value === 'NOT' || tok.value === 'EXISTS' || tok.value === 'SELECT')) {
      return { ok: false, reason: 'unsupported_where_operator' };
    }
    if (tok.type === 'word' && tok.value === 'AND') {
      if (current.length === 0) return { ok: false, reason: 'malformed_where_and' };
      conjuncts.push(current);
      current = [];
      continue;
    }
    current.push(tok);
  }
  if (current.length === 0) return { ok: false, reason: 'malformed_where_trailing' };
  conjuncts.push(current);

  const paramIdxRef = { value: leadingParamCount };
  const extracted = { table: spec.table };
  const seenCols = new Set();

  for (const clause of conjuncts) {
    // Expect strictly: <col> = <single_value_or_?>  OR  <table.col> = <single_value_or_?>
    let eqIdx = -1;
    for (let i = 0; i < clause.length; i++) {
      if (clause[i].type === 'eq') {
        if (eqIdx !== -1) return { ok: false, reason: 'multiple_eq_in_clause' };
        eqIdx = i;
      }
    }
    if (eqIdx < 1 || eqIdx >= clause.length - 1) {
      return { ok: false, reason: 'non_equality_where_clause' };
    }
    const lhs = clause.slice(0, eqIdx);
    const rhs = clause.slice(eqIdx + 1);

    let colName = '';
    if (lhs.length === 1 && isIdentOrWord(lhs[0])) {
      colName = normalizeTokenName(lhs[0]);
    } else if (lhs.length === 3 && isIdentOrWord(lhs[0]) && lhs[1].type === 'dot' && isIdentOrWord(lhs[2])) {
      if (normalizeTokenName(lhs[0]) !== spec.table) {
        return { ok: false, reason: 'where_table_mismatch' };
      }
      colName = normalizeTokenName(lhs[2]);
    } else {
      return { ok: false, reason: 'unsupported_where_lhs' };
    }

    const valRes = readSingleValueExpr(rhs, params, paramIdxRef);
    if (!valRes.ok) {
      // Advance nothing and fail closed — any non-literal/function expr makes key uncertain
      return { ok: false, reason: 'unsupported_where_rhs' };
    }

    if (spec.pkCols.includes(colName)) {
      if (seenCols.has(colName)) return { ok: false, reason: 'duplicate_pk_predicate' };
      seenCols.add(colName);
      extracted[colName] = valRes.value;
    }
  }

  const sanitized = sanitizeLogicalKeys(extracted);
  if (!sanitized) return { ok: false, reason: 'incomplete_or_invalid_pk' };
  return { ok: true, key: sanitized };
}

/**
 * Strict, tokenizer-based single-row logical write analyzer for the 7 real market history tables.
 * NEVER uses regex '?' counting and NEVER guesses or fabricates a key.
 * Returns `{ opKind, exactKey, reason }`.
 */
export function analyzeLogicalWrite(sql, params = []) {
  if (typeof sql !== 'string' || !sql.trim()) {
    return { opKind: 'other', exactKey: null, reason: 'empty_sql' };
  }
  const { tokens, unterminated } = tokenizeSql(sql, { includeRaw: true });
  if (unterminated || tokens.length === 0) {
    return { opKind: 'other', exactKey: null, reason: 'unterminated_or_empty' };
  }

  // Strip a single trailing semicolon; reject multiple statements
  let stmt = tokens.slice();
  while (stmt.length > 0 && stmt[stmt.length - 1].type === 'semi') {
    stmt.pop();
  }
  if (stmt.length === 0 || stmt.some((t) => t.type === 'semi')) {
    return { opKind: 'other', exactKey: null, reason: 'multi_statement_sql' };
  }

  // Validate all placeholders are positional '?' and match params length exactly
  const phCheck = countPositionalPlaceholders(stmt);
  if (!phCheck.ok) {
    return { opKind: 'other', exactKey: null, reason: 'unsupported_named_or_numbered_placeholder' };
  }
  if (!Array.isArray(params)) {
    return { opKind: 'other', exactKey: null, reason: 'invalid_params' };
  }
  if (phCheck.count !== params.length) {
    return { opKind: 'other', exactKey: null, reason: 'placeholder_param_count_mismatch' };
  }

  const head = stmt[0]?.type === 'word' ? stmt[0].value : '';

  // 1. INSERT [OR ...] INTO [schema.]<table> (<cols>) VALUES (<single row>) [ON CONFLICT ...] [RETURNING ...]
  if (head === 'INSERT' || head === 'REPLACE') {
    const opKind = 'insert';
    let idx = 1;
    if (head === 'INSERT' && stmt[idx]?.type === 'word' && stmt[idx].value === 'OR') {
      if (stmt[idx + 1]?.type !== 'word') return { opKind, exactKey: null, reason: 'malformed_insert_or' };
      idx += 2;
    }
    if (stmt[idx]?.type === 'word' && stmt[idx].value === 'INTO') {
      idx += 1;
    } else {
      return { opKind, exactKey: null, reason: 'missing_insert_into' };
    }
    const tableRef = parseTableRef(stmt, idx);
    if (!tableRef) return { opKind, exactKey: null, reason: 'invalid_insert_table' };
    const spec = MARKET_HISTORY_TABLE_SPECS[tableRef.tableName];
    if (!spec) return { opKind, exactKey: null, reason: 'unknown_table' };
    idx = tableRef.nextIdx;

    // Require explicit column list so column-to-value mapping is unambiguous
    if (stmt[idx]?.type !== 'lparen') {
      return { opKind, exactKey: null, reason: 'missing_insert_column_list' };
    }
    const colsEnd = findMatchingParen(stmt, idx);
    if (colsEnd === -1) return { opKind, exactKey: null, reason: 'unclosed_insert_columns' };
    const colParts = splitTopLevelByComma(stmt.slice(idx + 1, colsEnd));
    if (!colParts || colParts.length === 0) return { opKind, exactKey: null, reason: 'invalid_insert_columns' };
    const colNames = [];
    for (const part of colParts) {
      if (part.length !== 1 || !isIdentOrWord(part[0])) {
        return { opKind, exactKey: null, reason: 'invalid_insert_column_name' };
      }
      colNames.push(normalizeTokenName(part[0]));
    }
    idx = colsEnd + 1;

    // Must be VALUES (not INSERT ... SELECT)
    if (stmt[idx]?.type !== 'word' || stmt[idx].value !== 'VALUES') {
      return { opKind, exactKey: null, reason: 'insert_not_values' };
    }
    idx += 1;
    if (stmt[idx]?.type !== 'lparen') {
      return { opKind, exactKey: null, reason: 'missing_insert_values_tuple' };
    }
    const valsEnd = findMatchingParen(stmt, idx);
    if (valsEnd === -1) return { opKind, exactKey: null, reason: 'unclosed_insert_values' };

    // Reject multi-row INSERT: VALUES (...), (...)
    const afterVals = stmt[valsEnd + 1];
    if (afterVals && afterVals.type === 'comma') {
      return { opKind, exactKey: null, reason: 'multi_row_insert' };
    }
    if (afterVals && afterVals.type === 'word' && !['ON', 'RETURNING'].includes(afterVals.value)) {
      return { opKind, exactKey: null, reason: 'unexpected_insert_trailing_clause' };
    }

    const valParts = splitTopLevelByComma(stmt.slice(idx + 1, valsEnd));
    if (!valParts || valParts.length !== colNames.length) {
      return { opKind, exactKey: null, reason: 'insert_col_val_count_mismatch' };
    }

    const extracted = { table: spec.table };
    const paramIdxRef = { value: 0 };
    for (let i = 0; i < colNames.length; i++) {
      const col = colNames[i];
      const expr = valParts[i];
      const isPkCol = spec.pkCols.includes(col);
      if (isPkCol) {
        const res = readSingleValueExpr(expr, params, paramIdxRef);
        if (!res.ok) return { opKind, exactKey: null, reason: 'non_literal_pk_in_insert' };
        extracted[col] = res.value;
      } else {
        // Advance placeholder pointer accurately across non-PK expressions (including function calls)
        const subPh = countPositionalPlaceholders(expr);
        if (!subPh.ok) return { opKind, exactKey: null, reason: 'unsupported_placeholder_in_insert' };
        paramIdxRef.value += subPh.count;
      }
    }

    const sanitized = sanitizeLogicalKeys(extracted);
    if (!sanitized) return { opKind, exactKey: null, reason: 'incomplete_or_invalid_pk' };
    return { opKind, exactKey: sanitized, reason: 'ok' };
  }

  // 2. UPDATE [OR ...] [schema.]<table> SET ... WHERE <strict AND-only PK = val> [RETURNING ...]
  if (head === 'UPDATE') {
    const opKind = 'update';
    let idx = 1;
    if (stmt[idx]?.type === 'word' && stmt[idx].value === 'OR') {
      if (stmt[idx + 1]?.type !== 'word') return { opKind, exactKey: null, reason: 'malformed_update_or' };
      idx += 2;
    }
    const tableRef = parseTableRef(stmt, idx);
    if (!tableRef) return { opKind, exactKey: null, reason: 'invalid_update_table' };
    const spec = MARKET_HISTORY_TABLE_SPECS[tableRef.tableName];
    if (!spec) return { opKind, exactKey: null, reason: 'unknown_table' };
    idx = tableRef.nextIdx;

    if (stmt[idx]?.type !== 'word' || stmt[idx].value !== 'SET') {
      return { opKind, exactKey: null, reason: 'missing_update_set' };
    }
    idx += 1;

    // Locate top-level WHERE and optional RETURNING
    let depth = 0;
    let whereIdx = -1;
    let returningIdx = -1;
    for (let i = idx; i < stmt.length; i++) {
      if (stmt[i].type === 'lparen') depth += 1;
      else if (stmt[i].type === 'rparen') depth = Math.max(0, depth - 1);
      else if (depth === 0 && stmt[i].type === 'word') {
        if (stmt[i].value === 'WHERE' && whereIdx === -1) whereIdx = i;
        else if (stmt[i].value === 'RETURNING' && returningIdx === -1) {
          returningIdx = i;
          break;
        }
      }
    }
    if (whereIdx === -1) return { opKind, exactKey: null, reason: 'update_missing_where' };

    const setTokens = stmt.slice(idx, whereIdx);
    const setParts = splitTopLevelByComma(setTokens);
    if (!setParts || setParts.length === 0) return { opKind, exactKey: null, reason: 'invalid_update_set' };
    // Reject UPDATE that mutates any primary key column
    for (const assign of setParts) {
      if (assign.length >= 3 && isIdentOrWord(assign[0]) && assign[1].type === 'eq') {
        const targetCol = normalizeTokenName(assign[0]);
        if (spec.pkCols.includes(targetCol)) {
          return { opKind, exactKey: null, reason: 'update_modifies_pk' };
        }
      } else {
        return { opKind, exactKey: null, reason: 'unsupported_update_assignment' };
      }
    }

    const beforeWherePh = countPositionalPlaceholders(setTokens);
    if (!beforeWherePh.ok) return { opKind, exactKey: null, reason: 'unsupported_placeholder_in_set' };

    const whereEnd = returningIdx !== -1 ? returningIdx : stmt.length;
    const whereTokens = stmt.slice(whereIdx + 1, whereEnd);
    const whereRes = parseStrictAndWherePk(whereTokens, spec, params, beforeWherePh.count);
    if (!whereRes.ok) return { opKind, exactKey: null, reason: whereRes.reason };
    return { opKind, exactKey: whereRes.key, reason: 'ok' };
  }

  // 3. DELETE FROM [schema.]<table> WHERE <strict AND-only PK = val> [RETURNING ...]
  if (head === 'DELETE') {
    const opKind = 'delete';
    if (stmt[1]?.type !== 'word' || stmt[1].value !== 'FROM') {
      return { opKind, exactKey: null, reason: 'missing_delete_from' };
    }
    const tableRef = parseTableRef(stmt, 2);
    if (!tableRef) return { opKind, exactKey: null, reason: 'invalid_delete_table' };
    const spec = MARKET_HISTORY_TABLE_SPECS[tableRef.tableName];
    if (!spec) return { opKind, exactKey: null, reason: 'unknown_table' };

    let depth = 0;
    let whereIdx = -1;
    let returningIdx = -1;
    for (let i = tableRef.nextIdx; i < stmt.length; i++) {
      if (stmt[i].type === 'lparen') depth += 1;
      else if (stmt[i].type === 'rparen') depth = Math.max(0, depth - 1);
      else if (depth === 0 && stmt[i].type === 'word') {
        if (stmt[i].value === 'WHERE' && whereIdx === -1) whereIdx = i;
        else if (stmt[i].value === 'RETURNING' && returningIdx === -1) {
          returningIdx = i;
          break;
        }
      }
    }
    if (whereIdx === -1) return { opKind, exactKey: null, reason: 'delete_missing_where' };

    const whereEnd = returningIdx !== -1 ? returningIdx : stmt.length;
    const whereTokens = stmt.slice(whereIdx + 1, whereEnd);
    const whereRes = parseStrictAndWherePk(whereTokens, spec, params, 0);
    if (!whereRes.ok) return { opKind, exactKey: null, reason: whereRes.reason };
    return { opKind, exactKey: whereRes.key, reason: 'ok' };
  }

  return { opKind: 'other', exactKey: null, reason: 'unsupported_statement_type' };
}

export function extractLogicalKeysFromSql(sql, params = []) {
  return analyzeLogicalWrite(sql, params).exactKey;
}

function safeJsonParse(raw, fallback = null) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function isValidLedgerRecordForKey(kvKey, parsed, prefix) {
  if (!kvKey || typeof kvKey !== 'string' || !kvKey.startsWith(prefix)) return false;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  if (parsed.id !== kvKey) return false;
  if (!MIRROR_FAILURE_STATUSES.includes(parsed.status)) return false;
  return true;
}

/**
 * Durable, deduplicated Mirror Failure Ledger backed by the existing D1 `kv` table.
 * - Uses atomic SQLite Compare-and-Swap (`INSERT OR IGNORE`, `UPDATE ... WHERE k = ? AND v = ?`,
 *   `DELETE ... WHERE k = ? AND v = ?`) to prevent race-condition data loss.
 * - Never stores raw SQL text, raw auth tokens, or bulk parameters.
 * - Tracks live health counters via `getHealth()`.
 */
export function createMirrorFailureLedger(opsDb, { nowFn = () => Date.now(), keyPrefix = MIRROR_FAILURE_KEY_PREFIX } = {}) {
  const prefix = String(keyPrefix || MIRROR_FAILURE_KEY_PREFIX);
  const likeEscaped = `${escapeSqlLikePrefix(prefix)}%`;
  const health = {
    configured: Boolean(opsDb && typeof opsDb.prepare === 'function'),
    usable: Boolean(opsDb && typeof opsDb.prepare === 'function'),
    status: opsDb && typeof opsDb.prepare === 'function' ? 'configured' : 'unavailable',
    totalRecorded: 0,
    totalFailed: 0,
    lastSuccessAt: null,
    lastFailureAt: null,
    lastError: null
  };

  function getHealth() {
    return { ...health };
  }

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

  function classifyReplayPolicy(opKind, hasExactKey) {
    if (!hasExactKey) {
      return {
        status: 'unknown_key',
        keyExact: false,
        replayEligible: false,
        replayable: false,
        replayMode: 'manual_reconcile_only'
      };
    }
    if (opKind === 'delete') {
      // Reconciliation never auto-deletes extra target rows; DELETE requires manual review.
      return {
        status: 'pending',
        keyExact: true,
        replayEligible: false,
        replayable: false,
        replayMode: 'manual_delete_review'
      };
    }
    if (opKind === 'insert' || opKind === 'update') {
      // Honest status: no automatic replay executor exists in Phase 1.
      return {
        status: 'pending',
        keyExact: true,
        replayEligible: true,
        replayable: false,
        replayMode: 'manual_reconcile_key_range'
      };
    }
    return {
      status: 'unknown_key',
      keyExact: false,
      replayEligible: false,
      replayable: false,
      replayMode: 'manual_reconcile_only'
    };
  }

  async function recordFailure(event = {}) {
    if (!opsDb || typeof opsDb.prepare !== 'function') {
      health.usable = false;
      health.status = 'unavailable';
      health.totalFailed += 1;
      health.lastFailureAt = Math.floor(Number(nowFn()) || Date.now());
      health.lastError = 'ops_db_unavailable';
      return { recorded: false, reason: 'ops_db_unavailable' };
    }
    try {
      const op = String(event.op || 'unknown');
      const tables = Array.isArray(event.tables) && event.tables.length > 0
        ? event.tables.slice(0, 12)
        : Array.isArray(event.sqls)
          ? [...new Set(event.sqls.flatMap((s) => extractSqlTableNames(s)))].slice(0, 12)
          : extractSqlTableNames(event.sql || '');

      let opKind = op === 'exec' || op === 'batch' ? 'other' : 'other';
      let keys = sanitizeLogicalKeys(event.keys);
      let keyExtractReason = keys ? 'explicit' : 'missing_key';
      if (keys && typeof event.sql === 'string') {
        const analyzed = analyzeLogicalWrite(event.sql, Array.isArray(event.params) ? event.params : []);
        opKind = analyzed.opKind !== 'other' ? analyzed.opKind : 'insert';
      } else if (keys) {
        opKind = 'insert';
      } else if (typeof event.sql === 'string' && Array.isArray(event.params)) {
        const analyzed = analyzeLogicalWrite(event.sql, event.params);
        opKind = analyzed.opKind;
        keys = analyzed.exactKey;
        keyExtractReason = analyzed.reason;
      }

      // Bounded SHA-256 hash of params to prevent merging distinct unkeyed failures on the same SQL
      let paramsHash = '';
      if (!keys) {
        if (Array.isArray(event.params) && event.params.length > 0) {
          paramsHash = (await sha256Hex(canonicalSerializeValue(event.params))).slice(0, 24);
        } else if (Array.isArray(event.paramsList) && event.paramsList.length > 0) {
          paramsHash = (await sha256Hex(canonicalSerializeValue(event.paramsList))).slice(0, 24);
        }
      }

      const policy = classifyReplayPolicy(opKind, Boolean(keys));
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

      const statementCount =
        Number.isInteger(event.count) && event.count > 0
          ? event.count
          : (Array.isArray(event.sqls) ? event.sqls.length : 1);

      // Atomic CAS retry loop: guarantees zero lost increments under concurrent failures
      for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
        const existingRow = await opsDb.prepare('SELECT v FROM kv WHERE k = ?').bind(id).first();
        const prevRaw = existingRow?.v ?? null;
        const existing = prevRaw ? safeJsonParse(prevRaw, null) : null;
        const validExisting = existing && isValidLedgerRecordForKey(id, existing, prefix) ? existing : null;

        const record = {
          id,
          op,
          opKind,
          ...policy,
          keyExtractReason,
          tables,
          ...(keys ? { keys } : {}),
          ...(paramsHash ? { paramsHash } : {}),
          sqlHash,
          statementCount,
          ...errMeta,
          attempts: (Number(validExisting?.attempts) || 0) + 1,
          version: (Number(validExisting?.version) || 0) + 1,
          firstFailedAt: Number(validExisting?.firstFailedAt) || now,
          lastFailedAt: now,
          resolvedAt: null
        };
        const nextRaw = JSON.stringify(record);

        if (prevRaw === null) {
          const insRes = await opsDb
            .prepare('INSERT OR IGNORE INTO kv (k, v, updated_at) VALUES (?, ?, ?)')
            .bind(id, nextRaw, now)
            .run();
          if (Number(insRes?.meta?.changes || 0) > 0) {
            health.usable = true;
            health.status = 'healthy';
            health.totalRecorded += 1;
            health.lastSuccessAt = now;
            return { recorded: true, id, deduplicated: false, attempts: record.attempts, record };
          }
          // Concurrent insert won the race — retry read + CAS update
          continue;
        }

        const updRes = await opsDb
          .prepare('UPDATE kv SET v = ?, updated_at = ? WHERE k = ? AND v = ?')
          .bind(nextRaw, now, id, prevRaw)
          .run();
        if (Number(updRes?.meta?.changes || 0) > 0) {
          health.usable = true;
          health.status = 'healthy';
          health.totalRecorded += 1;
          health.lastSuccessAt = now;
          return { recorded: true, id, deduplicated: Boolean(validExisting), attempts: record.attempts, record };
        }
        // Concurrent update changed v — retry read + CAS update
      }

      health.usable = false;
      health.status = 'degraded';
      health.totalFailed += 1;
      health.lastFailureAt = now;
      health.lastError = 'cas_conflict_exhausted';
      return { recorded: false, reason: 'cas_conflict_exhausted' };
    } catch (ledgerError) {
      const msg = sanitizeErrorMessage(ledgerError?.message || String(ledgerError));
      health.usable = false;
      health.status = 'degraded';
      health.totalFailed += 1;
      health.lastFailureAt = Math.floor(Number(nowFn()) || Date.now());
      health.lastError = msg;
      return { recorded: false, reason: 'ledger_write_failed', error: msg };
    }
  }

  async function listFailures({ status = null, limit = 100 } = {}) {
    if (!opsDb || typeof opsDb.prepare !== 'function') return [];
    const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
    const res = await opsDb
      .prepare("SELECT k, v, updated_at FROM kv WHERE k LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT ?")
      .bind(likeEscaped, safeLimit)
      .all();
    const out = [];
    for (const row of res?.results || []) {
      const k = typeof row?.k === 'string' ? row.k : '';
      if (!k.startsWith(prefix)) continue;
      const parsed = safeJsonParse(row?.v, null);
      if (!isValidLedgerRecordForKey(k, parsed, prefix)) continue;
      if (status && parsed.status !== status) continue;
      out.push(parsed);
    }
    return out;
  }

  async function markResolved(id, { status = 'resolved', note = '', expectedVersion = null } = {}) {
    if (!id || typeof id !== 'string' || !id.startsWith(prefix)) {
      throw new Error('شناسه رکورد خطای Mirror نامعتبر است.');
    }
    if (!MIRROR_FAILURE_STATUSES.includes(status)) {
      throw new Error(`وضعیت نامعتبر برای رکورد Mirror: ${status}`);
    }
    const existingRow = await opsDb.prepare('SELECT v FROM kv WHERE k = ?').bind(id).first();
    const prevRaw = existingRow?.v ?? null;
    if (!prevRaw) return null;
    const existing = safeJsonParse(prevRaw, null);
    if (!isValidLedgerRecordForKey(id, existing, prefix)) {
      throw new Error('ساختار رکورد Mirror نامعتبر است و قابل تغییر نیست.');
    }
    if (expectedVersion !== null && Number(existing.version || 0) !== Number(expectedVersion)) {
      return { updated: false, conflict: true, reason: 'version_mismatch', record: existing };
    }
    const now = Math.floor(Number(nowFn()) || Date.now());
    const updated = {
      ...existing,
      status,
      version: (Number(existing.version) || 0) + 1,
      resolvedAt: status === 'pending' || status === 'unknown_key' ? null : now,
      ...(note ? { note: sanitizeErrorMessage(note, 200) } : {})
    };
    const updRes = await opsDb
      .prepare('UPDATE kv SET v = ?, updated_at = ? WHERE k = ? AND v = ?')
      .bind(JSON.stringify(updated), now, id, prevRaw)
      .run();
    if (Number(updRes?.meta?.changes || 0) === 0) {
      return { updated: false, conflict: true, reason: 'concurrent_update' };
    }
    return { ...updated, updated: true, conflict: false };
  }

  async function pruneResolved({ olderThanMs = 7 * 24 * 60 * 60 * 1000, limit = 200 } = {}) {
    const cutoff = Math.floor((Number(nowFn()) || Date.now()) - Math.max(0, Number(olderThanMs) || 0));
    const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 200)));
    const res = await opsDb
      .prepare("SELECT k, v FROM kv WHERE k LIKE ? ESCAPE '\\' ORDER BY updated_at ASC LIMIT ?")
      .bind(likeEscaped, safeLimit)
      .all();
    let pruned = 0;
    let skippedConflict = 0;
    for (const row of res?.results || []) {
      const k = typeof row?.k === 'string' ? row.k : '';
      const rawV = row?.v;
      if (!k.startsWith(prefix) || typeof rawV !== 'string') continue;
      const item = safeJsonParse(rawV, null);
      if (!isValidLedgerRecordForKey(k, item, prefix)) continue;
      if (item.status === 'pending' || item.status === 'unknown_key') continue;
      const refTs = Number(item.resolvedAt || item.lastFailedAt || 0);
      if (refTs > 0 && refTs <= cutoff) {
        // Atomic snapshot delete: if record concurrently became pending again, v no longer matches
        const delRes = await opsDb
          .prepare('DELETE FROM kv WHERE k = ? AND v = ?')
          .bind(k, rawV)
          .run();
        if (Number(delRes?.meta?.changes || 0) > 0) {
          pruned += 1;
        } else {
          skippedConflict += 1;
        }
      }
    }
    return { pruned, skippedConflict, cutoff };
  }

  return {
    prefix,
    recordFailure,
    listFailures,
    markResolved,
    pruneResolved,
    getHealth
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

function validateBoundedPositiveInt(value, name, min, max, defaultValue) {
  if (value === undefined) return defaultValue;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`مقدار ${name} نامعتبر است (باید عدد صحیح بین ${min} تا ${max} باشد).`);
  }
  return value;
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

function buildExactPkWhere(spec, pkTuple) {
  const clauses = spec.pkCols.map((c) => `${c} = ?`);
  return { whereSql: `WHERE ${clauses.join(' AND ')}`, params: pkTuple };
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

function compareBigIntAndNumber(big, num) {
  if (!Number.isFinite(num)) return num > 0 ? -1 : 1;
  // Every finite integer-valued IEEE-754 double (including |num| >= 2^53) maps to an exact BigInt.
  if (Number.isInteger(num)) {
    const nb = BigInt(num);
    if (big === nb) return 0;
    return big < nb ? -1 : 1;
  }
  // Every finite non-integer IEEE-754 double has |num| < 2^52, so Math.floor(num) is always exact.
  const fl = Math.floor(num);
  const fb = BigInt(fl);
  if (big < fb) return -1;
  if (big > fb) return 1;
  return -1; // big === floor(num) < num since num is strictly non-integer
}

/**
 * Matches SQLite `BINARY` collation ordering identically:
 * NULL < INTEGER/REAL < TEXT (UTF-8 byte order, NOT UTF-16!) < BLOB (byte order).
 */
export function compareSqlScalar(a, b) {
  const ra = sqlTypeRank(a);
  const rb = sqlTypeRank(b);
  if (ra !== rb) return ra < rb ? -1 : 1;
  if (ra === 0) return 0;
  if (ra === 1) {
    if (typeof a === 'bigint' && typeof b === 'bigint') {
      if (a === b) return 0;
      return a < b ? -1 : 1;
    }
    if (typeof a === 'bigint' && typeof b === 'number') {
      return compareBigIntAndNumber(a, b);
    }
    if (typeof a === 'number' && typeof b === 'bigint') {
      return -compareBigIntAndNumber(b, a);
    }
    if (a === b) return 0;
    return a < b ? -1 : 1;
  }
  if (ra === 2) {
    const ba = encodeUtf8Bytes(a);
    const bb = encodeUtf8Bytes(b);
    const minLen = Math.min(ba.length, bb.length);
    for (let i = 0; i < minLen; i++) {
      if (ba[i] !== bb[i]) return ba[i] < bb[i] ? -1 : 1;
    }
    if (ba.length === bb.length) return 0;
    return ba.length < bb.length ? -1 : 1;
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

function summariesMatch(a, b) {
  return (
    a.count === b.count &&
    a.minTs === b.minTs &&
    a.maxTs === b.maxTs &&
    a.duplicateKeys.length === b.duplicateKeys.length
  );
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
      if (idx >= buffer.length) await refill();
      if (idx >= buffer.length) return null;
      return buffer[idx];
    },
    consume() {
      return buffer[idx++];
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

async function readExactRowByPk(db, spec, pkTuple) {
  const colList = spec.cols.join(', ');
  const { whereSql, params } = buildExactPkWhere(spec, pkTuple);
  return db.prepare(`SELECT ${colList} FROM ${spec.table} ${whereSql} LIMIT 1`).bind(...params).first();
}

async function streamScanDiffs({ sourceDb, targetDb, spec, filters, safePageSize, safeMaxRows, floatTolerance, maxSamples, resumeAfterKey }) {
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

  const hashSeed = canonicalSerializeValue({
    schemaVersion: RECONCILIATION_SCHEMA_VERSION,
    table: spec.table,
    pkCols: spec.pkCols,
    cols: spec.cols,
    assetId: filters.assetId ?? null,
    fromTs: filters.fromTs ?? null,
    toTs: filters.toTs ?? null,
    resumeAfterKey: resumeAfterKey ?? null,
    floatTolerance,
    pageSize: safePageSize,
    maxRows: safeMaxRows
  });
  let rollingDiffHash = await sha256Hex(`RECON_INIT|${hashSeed}`);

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
      }
    }
  }

  return {
    diffHash: rollingDiffHash.slice(0, 32),
    processedRows,
    lastKeyTuple,
    truncated,
    complete: !truncated,
    missingCount,
    mismatchedCount,
    extraCount,
    sampleMissing,
    sampleMismatched,
    sampleExtra
  };
}

/**
 * Compares a single market history table between sourceDb (D1) and targetDb (Turso)
 * using composite-PK keyset pagination (zero `OFFSET`, bounded memory).
 *
 * Cross-DB limit (honest): D1 and Turso cannot share a single atomic snapshot transaction.
 * We mitigate drift with:
 *   1. Pre-scan + post-scan summary consistency verification (`scanConsistent`).
 *   2. Config- & value-sensitive `diffHash` mandatory on repair (`expectedDiffHash`).
 *   3. Two-phase streaming repair: re-reads each differing PK from BOTH sourceDb and targetDb
 *      immediately before writing, aborting fail-closed if any row drifted concurrently.
 * Extra rows existing only in targetDb are reported and NEVER automatically deleted.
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
  const safePageSize = validateBoundedPositiveInt(pageSize, 'pageSize', 1, HARD_MAX_PAGE_SIZE, 500);
  const safeMaxRows = validateBoundedPositiveInt(maxRows, 'maxRows', 1, HARD_MAX_RECONCILE_ROWS, 50000);
  const safeRepairBatchSize = validateBoundedPositiveInt(repairBatchSize, 'repairBatchSize', 1, HARD_MAX_REPAIR_BATCH_SIZE, 50);
  if (typeof floatTolerance !== 'number' || !Number.isFinite(floatTolerance) || floatTolerance < 0) {
    throw new Error('مقدار floatTolerance باید عددی غیرمنفی و متناهی باشد.');
  }
  const filters = { assetId, fromTs, toTs };

  // Pre-scan summaries
  const [sourceSummary, targetSummary] = await Promise.all([
    summarizeTableForReconciliation(sourceDb, spec.table, filters),
    summarizeTableForReconciliation(targetDb, spec.table, filters)
  ]);

  // Phase 1: Bounded-memory streaming scan (does NOT buffer rowsToUpsert!)
  const scan = await streamScanDiffs({
    sourceDb,
    targetDb,
    spec,
    filters,
    safePageSize,
    safeMaxRows,
    floatTolerance,
    maxSamples,
    resumeAfterKey
  });

  // Post-scan consistency verification: detect concurrent inserts/deletes/timestamp shifts during scan
  const [postSourceSummary, postTargetSummary] = await Promise.all([
    summarizeTableForReconciliation(sourceDb, spec.table, filters),
    summarizeTableForReconciliation(targetDb, spec.table, filters)
  ]);
  const scanConsistent = summariesMatch(sourceSummary, postSourceSummary) && summariesMatch(targetSummary, postTargetSummary);

  const perAssetDiffs = {};
  const allAssets = new Set([...Object.keys(sourceSummary.perAsset), ...Object.keys(targetSummary.perAsset)]);
  for (const id of [...allAssets].sort()) {
    const s = sourceSummary.perAsset[id] || { count: 0, minTs: null, maxTs: null };
    const t = targetSummary.perAsset[id] || { count: 0, minTs: null, maxTs: null };
    if (s.count !== t.count || s.minTs !== t.minTs || s.maxTs !== t.maxTs) {
      perAssetDiffs[id] = { source: s, target: t };
    }
  }

  const inSync =
    scan.complete &&
    scanConsistent &&
    !resumeAfterKey &&
    sourceSummary.count === targetSummary.count &&
    sourceSummary.minTs === targetSummary.minTs &&
    sourceSummary.maxTs === targetSummary.maxTs &&
    Object.keys(perAssetDiffs).length === 0 &&
    scan.missingCount === 0 &&
    scan.mismatchedCount === 0 &&
    scan.extraCount === 0 &&
    sourceSummary.duplicateKeys.length === 0 &&
    targetSummary.duplicateKeys.length === 0;

  const report = {
    table: spec.table,
    schemaVersion: RECONCILIATION_SCHEMA_VERSION,
    pagination: 'keyset_pk',
    dryRun: !apply,
    inSync,
    scanConsistent,
    sharedAtomicSnapshot: false,
    diffHash: scan.diffHash,
    truncated: scan.truncated,
    complete: scan.complete,
    cursor: {
      resumedFromKey: resumeAfterKey || null,
      lastKey: scan.lastKeyTuple,
      nextKey: scan.truncated ? scan.lastKeyTuple : null,
      complete: scan.complete,
      truncated: scan.truncated,
      processedRows: scan.processedRows
    },
    counts: {
      source: sourceSummary.count,
      target: targetSummary.count,
      missingInTarget: scan.missingCount,
      mismatchedRows: scan.mismatchedCount,
      extraInTarget: scan.extraCount,
      sourceDuplicates: sourceSummary.duplicateKeys.length,
      targetDuplicates: targetSummary.duplicateKeys.length
    },
    timestamps: {
      source: { minTs: sourceSummary.minTs, maxTs: sourceSummary.maxTs },
      target: { minTs: targetSummary.minTs, maxTs: targetSummary.maxTs }
    },
    perAssetDiffs,
    samples: {
      missingInTarget: scan.sampleMissing,
      mismatchedRows: scan.sampleMismatched,
      extraInTarget: scan.sampleExtra
    },
    repair: {
      attempted: false,
      repairedRows: 0,
      skippedExtraRows: scan.extraCount,
      abortedReason: null,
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
  if (expectedDiffHash.trim() !== scan.diffHash) {
    throw new Error('وضعیت اختلاف داده‌ها یا تنظیمات اسکن تغییر کرده است (عدم تطابق expectedDiffHash)؛ ابتدا گزارش جدید بگیرید.');
  }
  if (scan.truncated) {
    throw new Error('به دلیل بزرگ‌بودن بازه (truncated)، اجرای اصلاح خودکار روی این بازه متوقف شد.');
  }
  if (!scanConsistent) {
    throw new Error('داده مبدأ یا مقصد در حین اسکن تغییر کرد (scanConsistent=false)؛ اجرای اصلاح متوقف شد.');
  }
  if (sourceSummary.duplicateKeys.length > 0 || targetSummary.duplicateKeys.length > 0) {
    throw new Error('وجود کلید اصلی تکراری در مبدأ یا مقصد شناسایی شد؛ اجرای اصلاح خودکار متوقف شد.');
  }

  // Phase 2: Bounded-memory streaming repair with per-PK fresh re-verification before upsert
  report.repair.attempted = true;
  const srcRepair = createKeysetPageReader(sourceDb, spec, filters, safePageSize, resumeAfterKey);
  const tgtRepair = createKeysetPageReader(targetDb, spec, filters, safePageSize, resumeAfterKey);
  let batchStmts = [];
  let batchOffset = 0;

  async function flushRepairBatch() {
    if (batchStmts.length === 0) return;
    const toRun = batchStmts;
    batchStmts = [];
    try {
      await targetDb.batch(toRun);
      report.repair.repairedRows += toRun.length;
    } catch (err) {
      report.repair.errors.push({
        offset: batchOffset,
        count: toRun.length,
        code: typeof err?.code === 'string' ? err.code : 'REPAIR_BATCH_ERROR',
        message: sanitizeErrorMessage(err?.message || String(err))
      });
    }
    batchOffset += toRun.length;
  }

  let repairProcessed = 0;
  while (repairProcessed < safeMaxRows) {
    const [srcRow, tgtRow] = await Promise.all([srcRepair.peek(), tgtRepair.peek()]);
    if (!srcRow && !tgtRow) break;

    let candidateSrc = null;
    let candidateTgt = null;
    let pkTuple = null;

    if (srcRow && !tgtRow) {
      candidateSrc = srcRepair.consume();
      pkTuple = extractPkTuple(spec, candidateSrc);
    } else if (!srcRow && tgtRow) {
      tgtRepair.consume();
      repairProcessed += 1;
      continue; // extra in target — never auto-deleted
    } else {
      const srcPk = extractPkTuple(spec, srcRow);
      const tgtPk = extractPkTuple(spec, tgtRow);
      const cmp = comparePkTuples(srcPk, tgtPk);
      if (cmp < 0) {
        candidateSrc = srcRepair.consume();
        pkTuple = srcPk;
      } else if (cmp > 0) {
        tgtRepair.consume();
        repairProcessed += 1;
        continue; // extra in target — never auto-deleted
      } else {
        candidateSrc = srcRepair.consume();
        candidateTgt = tgtRepair.consume();
        pkTuple = srcPk;
        const differs = spec.cols.some((col) => !valuesEqual(candidateSrc[col], candidateTgt[col], floatTolerance));
        if (!differs) {
          repairProcessed += 1;
          continue;
        }
      }
    }

    repairProcessed += 1;
    // Fresh re-read right before writing to prevent overwriting newer data with stale scan values
    const [freshSrc, freshTgt] = await Promise.all([
      readExactRowByPk(sourceDb, spec, pkTuple),
      readExactRowByPk(targetDb, spec, pkTuple)
    ]);
    const expectedSrcPayload = buildRowCanonicalPayload(spec, candidateSrc);
    const freshSrcMatches = freshSrc && buildRowCanonicalPayload(spec, freshSrc) === expectedSrcPayload;
    const freshTgtMatches = candidateTgt
      ? Boolean(freshTgt && buildRowCanonicalPayload(spec, freshTgt) === buildRowCanonicalPayload(spec, candidateTgt))
      : !freshTgt;

    if (!freshSrcMatches || !freshTgtMatches) {
      report.repair.abortedReason = 'concurrent_data_change';
      report.inSync = false;
      batchStmts = [];
      return report;
    }

    batchStmts.push(buildUpsertStatement(targetDb, spec, freshSrc));
    if (batchStmts.length >= safeRepairBatchSize) {
      await flushRepairBatch();
    }
  }

  await flushRepairBatch();
  return report;
}

export async function reconcileAllMarketHistoryTables({
  sourceDb,
  targetDb,
  expectedDiffHashes = null,
  expectedDiffHash = null,
  ...opts
} = {}) {
  if (opts.apply && expectedDiffHash) {
    throw new Error('در reconcileAllMarketHistoryTables ارسال یک expectedDiffHash واحد مجاز نیست؛ از expectedDiffHashes به‌ازای هر جدول استفاده کنید.');
  }
  const results = {};
  let allInSync = true;
  let allComplete = true;
  let allConsistent = true;
  for (const tableName of Object.keys(MARKET_HISTORY_TABLE_SPECS)) {
    const tableExpectedHash =
      expectedDiffHashes && typeof expectedDiffHashes === 'object'
        ? expectedDiffHashes[tableName] ?? null
        : null;
    const res = await reconcileTableData({
      sourceDb,
      targetDb,
      tableName,
      ...opts,
      expectedDiffHash: tableExpectedHash
    });
    results[tableName] = res;
    if (!res.inSync) allInSync = false;
    if (!res.complete) allComplete = false;
    if (!res.scanConsistent) allConsistent = false;
  }
  return {
    allInSync,
    complete: allComplete,
    scanConsistent: allConsistent,
    dryRun: !opts.apply,
    tables: results
  };
}
