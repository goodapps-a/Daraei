// Cloudflare Workers-compatible Turso Hrana v2 HTTP Pipeline (/v2/pipeline) adapter
// Mirrors the Cloudflare D1 binding interface (prepare, bind, all, first, run, batch, exec)
// Zero external dependencies; uses standard Web fetch, URL, AbortController, btoa/atob.

export const TURSO_PIPELINE_PATH = '/v2/pipeline';
export const DEFAULT_TURSO_TIMEOUT_MS = 10000;

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_SQLITE_INT64 = 9223372036854775807n;
const MIN_SQLITE_INT64 = -9223372036854775808n;
const INTEGER_STR_RE = /^-?\d+$/;
const HEADER_CONTROL_RE = /[\r\n]/;

const PRE_CONNECT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
  'ERR_NAME_NOT_RESOLVED',
  'ERR_CONNECTION_REFUSED',
  'ERR_ADDRESS_UNREACHABLE',
  'ERR_INTERNET_DISCONNECTED'
]);

const AMBIGUOUS_ERROR_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ECONNABORTED',
  'UND_ERR_SOCKET',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_ABORTED'
]);

// Official Hrana v2 over HTTP does not formally guarantee that HTTP error status codes
// from arbitrary proxies, CDNs, or gateways rejected a request strictly before SQL execution.
// Only 400/422 are treated as deterministic remote client/protocol errors (never fallback).
// All other HTTP error statuses (401, 403, 404, 405, 408, 413, 415, 429, 5xx, etc.)
// are conservatively classified as 'ambiguous' so writes are never blindly retried on D1,
// while side-effect-free reads may still safely fall back.
const PRE_EXECUTION_HTTP_STATUSES = new Set();
const REMOTE_CLIENT_HTTP_STATUSES = new Set([400, 422]);

export function classifyHttpExecutionState(status) {
  const code = Number(status);
  if (PRE_EXECUTION_HTTP_STATUSES.has(code)) return 'not_executed';
  if (REMOTE_CLIENT_HTTP_STATUSES.has(code)) return 'failed_remote';
  return 'ambiguous';
}

export function isGuaranteedPreConnectError(err) {
  if (!err || typeof err !== 'object') return false;
  let current = err;
  let sawPreConnect = false;
  const seen = new Set();
  for (let depth = 0; depth < 4 && current && typeof current === 'object' && !seen.has(current); depth++) {
    seen.add(current);
    if (current.name === 'AbortError') return false;
    const code = typeof current.code === 'string' ? current.code.toUpperCase() : '';
    if (code && AMBIGUOUS_ERROR_CODES.has(code)) return false;
    if (code && PRE_CONNECT_ERROR_CODES.has(code)) sawPreConnect = true;
    if (current.executionState === 'ambiguous' || current.executionState === 'failed_remote') return false;
    if (current.executionState === 'not_executed') sawPreConnect = true;
    current = current.cause;
  }
  return sawPreConnect;
}

export class TursoDatabaseError extends Error {
  constructor(message, {
    code = 'TURSO_ERROR',
    status = null,
    retryable = false,
    stage = 'unknown',
    stepIndex = null,
    remoteCode = null,
    executionState = 'ambiguous',
    cause = undefined
  } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'TursoDatabaseError';
    this.code = code;
    this.status = status;
    this.retryable = Boolean(retryable);
    this.stage = stage;
    this.stepIndex = stepIndex;
    this.remoteCode = remoteCode;
    this.executionState = executionState;
  }
}

function isLoopbackHostname(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

export function normalizeTursoPipelineUrl(rawUrl, { allowInsecureHttp = false } = {}) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new TursoDatabaseError('آدرس دیتابیس Turso تنظیم نشده است.', {
      code: 'TURSO_CONFIG_ERROR',
      stage: 'config',
      executionState: 'not_executed'
    });
  }

  let candidate = trimmed;
  if (/^libsql:\/\//i.test(candidate)) {
    candidate = candidate.replace(/^libsql:\/\//i, 'https://');
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch (err) {
    throw new TursoDatabaseError('آدرس دیتابیس Turso نامعتبر است.', {
      code: 'TURSO_CONFIG_ERROR',
      stage: 'config',
      executionState: 'not_executed',
      cause: err
    });
  }

  if (parsed.username || parsed.password) {
    throw new TursoDatabaseError('اطلاعات احراز هویت نباید داخل URL دیتابیس Turso قرار گیرد.', {
      code: 'TURSO_CONFIG_ERROR',
      stage: 'config',
      executionState: 'not_executed'
    });
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol === 'http:') {
    if (!allowInsecureHttp && !isLoopbackHostname(parsed.hostname)) {
      throw new TursoDatabaseError('استفاده از پروتکل HTTP غیرامن برای Turso مجاز نیست.', {
        code: 'TURSO_CONFIG_ERROR',
        stage: 'config',
        executionState: 'not_executed'
      });
    }
  } else if (protocol !== 'https:') {
    throw new TursoDatabaseError(`پروتکل نامعتبر برای دیتابیس Turso: ${protocol}`, {
      code: 'TURSO_CONFIG_ERROR',
      stage: 'config',
      executionState: 'not_executed'
    });
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '').replace(/\/v2\/pipeline$/i, '');
  parsed.pathname = `${cleanPath}${TURSO_PIPELINE_PATH}`;
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToBytes(base64) {
  if (typeof base64 !== 'string') {
    throw new TursoDatabaseError('مقدار blob دریافتی از Turso نامعتبر است.', {
      code: 'TURSO_INVALID_RESPONSE',
      stage: 'decode'
    });
  }
  let binary;
  try {
    binary = atob(base64);
  } catch (err) {
    throw new TursoDatabaseError('رمزگشایی base64 فیلد blob ناموفق بود.', {
      code: 'TURSO_INVALID_RESPONSE',
      stage: 'decode',
      cause: err
    });
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function encodeHranaValue(value) {
  if (value === null || value === undefined) {
    return { type: 'null' };
  }
  if (typeof value === 'boolean') {
    return { type: 'integer', value: value ? '1' : '0' };
  }
  if (typeof value === 'bigint') {
    if (value < MIN_SQLITE_INT64 || value > MAX_SQLITE_INT64) {
      throw new TursoDatabaseError('مقدار عدد صحیح خارج از محدوده 64-bit SQLite است.', {
        code: 'TURSO_BIND_ERROR',
        stage: 'bind',
        executionState: 'not_executed'
      });
    }
    return { type: 'integer', value: value.toString(10) };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TursoDatabaseError('مقدار عددی غیرمتناهی (NaN/Infinity) قابل ارسال به Turso نیست.', {
        code: 'TURSO_BIND_ERROR',
        stage: 'bind',
        executionState: 'not_executed'
      });
    }
    if (Object.is(value, -0)) {
      return { type: 'float', value: -0 };
    }
    if (Number.isInteger(value)) {
      if (!Number.isSafeInteger(value)) {
        throw new TursoDatabaseError(
          'مقدار عدد صحیح خارج از محدوده امن JavaScript است و برای جلوگیری از افت دقت نباید به float تبدیل شود؛ از BigInt استفاده کنید.',
          {
            code: 'TURSO_BIND_ERROR',
            stage: 'bind',
            executionState: 'not_executed'
          }
        );
      }
      return { type: 'integer', value: String(value) };
    }
    return { type: 'float', value };
  }
  if (typeof value === 'string') {
    return { type: 'text', value };
  }
  if (value instanceof ArrayBuffer) {
    return { type: 'blob', base64: bytesToBase64(new Uint8Array(value)) };
  }
  if (ArrayBuffer.isView(value)) {
    return {
      type: 'blob',
      base64: bytesToBase64(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
    };
  }
  throw new TursoDatabaseError(`نوع پارامتر پشتیبانی‌نشده برای bind: ${typeof value}`, {
    code: 'TURSO_BIND_ERROR',
    stage: 'bind',
    executionState: 'not_executed'
  });
}

export function decodeHranaValue(cell, { unsafeIntMode = 'string' } = {}) {
  if (!cell || typeof cell !== 'object' || typeof cell.type !== 'string') {
    throw new TursoDatabaseError('ساختار سلول دریافتی از Turso نامعتبر است.', {
      code: 'TURSO_INVALID_RESPONSE',
      stage: 'decode'
    });
  }
  switch (cell.type) {
    case 'null':
      return null;
    case 'integer': {
      const raw = cell.value;
      if (typeof raw !== 'string' || !INTEGER_STR_RE.test(raw)) {
        throw new TursoDatabaseError('مقدار integer دریافتی از Turso نامعتبر است.', {
          code: 'TURSO_INVALID_RESPONSE',
          stage: 'decode'
        });
      }
      const big = BigInt(raw);
      if (big < MIN_SQLITE_INT64 || big > MAX_SQLITE_INT64) {
        throw new TursoDatabaseError('مقدار integer دریافتی از Turso خارج از محدوده signed 64-bit SQLite است.', {
          code: 'TURSO_INVALID_RESPONSE',
          stage: 'decode'
        });
      }
      if (big >= MIN_SAFE_BIGINT && big <= MAX_SAFE_BIGINT) {
        return Number(big);
      }
      return unsafeIntMode === 'bigint' ? big : raw;
    }
    case 'float': {
      if (typeof cell.value !== 'number' || !Number.isFinite(cell.value)) {
        throw new TursoDatabaseError('مقدار float دریافتی از Turso نامعتبر است.', {
          code: 'TURSO_INVALID_RESPONSE',
          stage: 'decode'
        });
      }
      return cell.value;
    }
    case 'text': {
      if (typeof cell.value !== 'string') {
        throw new TursoDatabaseError('مقدار text دریافتی از Turso نامعتبر است.', {
          code: 'TURSO_INVALID_RESPONSE',
          stage: 'decode'
        });
      }
      return cell.value;
    }
    case 'blob':
      return base64ToBytes(cell.base64);
    default:
      throw new TursoDatabaseError(`نوع داده ناشناخته در پاسخ Turso: ${cell.type}`, {
        code: 'TURSO_INVALID_RESPONSE',
        stage: 'decode'
      });
  }
}

function parseNonNegativeCount(raw, fieldName) {
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || !Number.isInteger(raw) || !Number.isSafeInteger(raw) || raw < 0 || Object.is(raw, -0)) {
      throw new TursoDatabaseError(`متادیتای نامعتبر در پاسخ Turso (${fieldName}).`, {
        code: 'TURSO_INVALID_RESPONSE',
        stage: 'decode'
      });
    }
    return raw;
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    const big = BigInt(raw);
    if (big > MAX_SAFE_BIGINT) {
      throw new TursoDatabaseError(`شمارنده دریافتی از Turso (${fieldName}) خارج از محدوده امن است.`, {
        code: 'TURSO_INVALID_RESPONSE',
        stage: 'decode'
      });
    }
    return Number(big);
  }
  throw new TursoDatabaseError(`متادیتای نامعتبر در پاسخ Turso (${fieldName}).`, {
    code: 'TURSO_INVALID_RESPONSE',
    stage: 'decode'
  });
}

function parseLastInsertRowId(raw, unsafeIntMode = 'string') {
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || !Number.isInteger(raw) || !Number.isSafeInteger(raw) || Object.is(raw, -0)) {
      throw new TursoDatabaseError('مقدار last_insert_rowid دریافتی از Turso نامعتبر یا خارج از محدوده امن است.', {
        code: 'TURSO_INVALID_RESPONSE',
        stage: 'decode'
      });
    }
    return raw;
  }
  if (typeof raw === 'string' && INTEGER_STR_RE.test(raw)) {
    const big = BigInt(raw);
    if (big < MIN_SQLITE_INT64 || big > MAX_SQLITE_INT64) {
      throw new TursoDatabaseError('مقدار last_insert_rowid دریافتی از Turso خارج از محدوده signed 64-bit SQLite است.', {
        code: 'TURSO_INVALID_RESPONSE',
        stage: 'decode'
      });
    }
    if (big >= MIN_SAFE_BIGINT && big <= MAX_SAFE_BIGINT) {
      return Number(big);
    }
    return unsafeIntMode === 'bigint' ? big : raw;
  }
  throw new TursoDatabaseError('مقدار last_insert_rowid دریافتی از Turso نامعتبر است.', {
    code: 'TURSO_INVALID_RESPONSE',
    stage: 'decode'
  });
}

export function mapHranaStmtResultToD1(stmtResult, { wantRows = true, unsafeIntMode = 'string' } = {}) {
  if (!stmtResult || typeof stmtResult !== 'object') {
    throw new TursoDatabaseError('نتیجه اجرای دستور در پاسخ Turso ناقص یا نامعتبر است.', {
      code: 'TURSO_INVALID_RESPONSE',
      stage: 'decode'
    });
  }

  const hasCols = Array.isArray(stmtResult.cols);
  const hasRows = Array.isArray(stmtResult.rows);
  if (wantRows && (!hasCols || !hasRows)) {
    throw new TursoDatabaseError('ستون‌ها یا سطرهای پاسخ Turso ناقص است.', {
      code: 'TURSO_INVALID_RESPONSE',
      stage: 'decode'
    });
  }

  const cols = hasCols ? stmtResult.cols : [];
  const rawRows = hasRows ? stmtResult.rows : [];
  const colNames = cols.map((col, idx) => {
    if (!col || typeof col !== 'object' || typeof col.name !== 'string') {
      throw new TursoDatabaseError(`تعریف ستون ${idx} در پاسخ Turso نامعتبر است.`, {
        code: 'TURSO_INVALID_RESPONSE',
        stage: 'decode'
      });
    }
    return col.name;
  });

  const results = [];
  for (let r = 0; r < rawRows.length; r++) {
    const rawRow = rawRows[r];
    if (!Array.isArray(rawRow) || rawRow.length !== colNames.length) {
      throw new TursoDatabaseError(`تعداد ستون‌های سطر ${r} با هدر پاسخ Turso مطابقت ندارد.`, {
        code: 'TURSO_INVALID_RESPONSE',
        stage: 'decode'
      });
    }
    const obj = {};
    for (let c = 0; c < colNames.length; c++) {
      const colName = colNames[c];
      const cellValue = decodeHranaValue(rawRow[c], { unsafeIntMode });
      if (colName === '__proto__') {
        Object.defineProperty(obj, colName, {
          value: cellValue,
          writable: true,
          enumerable: true,
          configurable: true
        });
      } else {
        obj[colName] = cellValue;
      }
    }
    results.push(obj);
  }

  const changes = parseNonNegativeCount(stmtResult.affected_row_count, 'affected_row_count');
  const lastRowId = parseLastInsertRowId(stmtResult.last_insert_rowid, unsafeIntMode);
  const rowsRead = parseNonNegativeCount(stmtResult.rows_read, 'rows_read');
  const rowsWritten = parseNonNegativeCount(stmtResult.rows_written, 'rows_written');
  const duration =
    typeof stmtResult.query_duration_ms === 'number' && Number.isFinite(stmtResult.query_duration_ms)
      ? stmtResult.query_duration_ms
      : 0;

  return {
    results,
    success: true,
    meta: {
      changes,
      last_row_id: lastRowId,
      changed_db: changes > 0,
      rows_read: rowsRead,
      rows_written: rowsWritten,
      duration,
      served_by: 'turso-hrana-v2',
      ...(stmtResult.replication_index != null ? { replication_index: String(stmtResult.replication_index) } : {})
    }
  };
}

const READ_ONLY_NO_ARG_PRAGMAS = new Set([
  'table_info',
  'table_xinfo',
  'index_list',
  'index_info',
  'index_xinfo',
  'foreign_key_list',
  'foreign_key_check',
  'database_list',
  'compile_options',
  'collation_list',
  'function_list',
  'module_list',
  'pragma_list',
  'data_version',
  'schema_version',
  'user_version',
  'journal_mode',
  'foreign_keys',
  'synchronous',
  'cache_size',
  'page_size',
  'page_count',
  'freelist_count',
  'encoding',
  'temp_store',
  'busy_timeout',
  'auto_vacuum',
  'secure_delete',
  'wal_autocheckpoint',
  'locking_mode',
  'read_uncommitted',
  'recursive_triggers',
  'quick_check',
  'integrity_check'
]);

const READ_ONLY_ARG_PRAGMAS = new Set([
  'table_info',
  'table_xinfo',
  'index_list',
  'index_info',
  'index_xinfo',
  'foreign_key_list',
  'foreign_key_check',
  'quick_check',
  'integrity_check'
]);

const TX_CONTROL_KEYWORDS = new Set([
  'BEGIN',
  'COMMIT',
  'END',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE'
]);

const WRITE_DML_KEYWORDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'REPLACE']);

/**
 * Lightweight SQLite-compatible SQL tokenizer.
 * Properly separates:
 * - single-quoted string literals (real SQLite semantics: '' doubled quotes only; backslash is literal)
 * - double-quoted identifiers ("...")
 * - backtick identifiers (`...`)
 * - bracket identifiers ([...])
 * - single-line comments (--)
 * - multi-line block comments (/* ... *\/)
 * - unquoted SQL keyword words and key punctuation
 */
export function tokenizeSql(sql, { includeRaw = false } = {}) {
  const input = String(sql ?? '');
  const len = input.length;
  const tokens = [];
  let i = 0;
  let unterminated = false;

  while (i < len) {
    const ch = input[i];

    // Whitespace
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // Single-line comment: -- ... \n
    if (ch === '-' && input[i + 1] === '-') {
      i += 2;
      while (i < len && input[i] !== '\n' && input[i] !== '\r') {
        i += 1;
      }
      continue;
    }

    // Block comment: /* ... */
    if (ch === '/' && input[i + 1] === '*') {
      i += 2;
      let closed = false;
      while (i < len) {
        if (input[i] === '*' && input[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        unterminated = true;
        break;
      }
      continue;
    }

    // Single-quoted string literal (real SQLite semantics: '' doubled quotes only; backslash is literal)
    if (ch === "'") {
      i += 1;
      let rawVal = includeRaw ? '' : null;
      let closed = false;
      while (i < len) {
        if (input[i] === "'") {
          if (input[i + 1] === "'") {
            if (includeRaw) rawVal += "'";
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        if (includeRaw) rawVal += input[i];
        i += 1;
      }
      if (!closed) {
        unterminated = true;
        break;
      }
      tokens.push(includeRaw ? { type: 'string', value: rawVal } : { type: 'string' });
      continue;
    }

    // Double-quoted identifier ("...")
    if (ch === '"') {
      i += 1;
      let value = '';
      let closed = false;
      while (i < len) {
        if (input[i] === '"') {
          if (input[i + 1] === '"') {
            value += '"';
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        value += input[i];
        i += 1;
      }
      if (!closed) {
        unterminated = true;
        break;
      }
      tokens.push({ type: 'ident', quote: '"', value });
      continue;
    }

    // Backtick identifier (`...`)
    if (ch === '`') {
      i += 1;
      let value = '';
      let closed = false;
      while (i < len) {
        if (input[i] === '`') {
          if (input[i + 1] === '`') {
            value += '`';
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        value += input[i];
        i += 1;
      }
      if (!closed) {
        unterminated = true;
        break;
      }
      tokens.push({ type: 'ident', quote: '`', value });
      continue;
    }

    // Bracket identifier ([...])
    if (ch === '[') {
      i += 1;
      let value = '';
      let closed = false;
      while (i < len) {
        if (input[i] === ']') {
          i += 1;
          closed = true;
          break;
        }
        value += input[i];
        i += 1;
      }
      if (!closed) {
        unterminated = true;
        break;
      }
      tokens.push({ type: 'ident', quote: '[', value });
      continue;
    }

    // Key punctuation
    if (ch === ';') {
      tokens.push({ type: 'semi', value: ';' });
      i += 1;
      continue;
    }
    if (ch === '=') {
      tokens.push({ type: 'eq', value: '=' });
      i += 1;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen', value: '(' });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen', value: ')' });
      i += 1;
      continue;
    }
    if (ch === ',') {
      tokens.push({ type: 'comma', value: ',' });
      i += 1;
      continue;
    }
    if (ch === '.') {
      tokens.push({ type: 'dot', value: '.' });
      i += 1;
      continue;
    }

    // Unquoted SQL word/keyword
    if (/[A-Za-z_]/.test(ch)) {
      let start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/.test(input[i])) {
        i += 1;
      }
      tokens.push({ type: 'word', value: input.slice(start, i).toUpperCase() });
      continue;
    }

    // Numbers or other operators/symbols
    tokens.push({ type: 'other', value: ch });
    i += 1;
  }

  return { tokens, unterminated };
}

function skipBalancedParens(tokens, startIdx) {
  if (!tokens[startIdx] || tokens[startIdx].type !== 'lparen') return -1;
  let depth = 0;
  for (let i = startIdx; i < tokens.length; i++) {
    if (tokens[i].type === 'lparen') depth += 1;
    else if (tokens[i].type === 'rparen') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function hasTopLevelKeyword(tokens, keyword) {
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'lparen') depth += 1;
    else if (t.type === 'rparen') depth = Math.max(0, depth - 1);
    else if (depth === 0 && t.type === 'word' && t.value === keyword) return true;
  }
  return false;
}

function analyzePragmaTokens(tokens) {
  // Expected: PRAGMA [schema.]name [= value | (arg)]
  let idx = 1;
  if (!tokens[idx] || (tokens[idx].type !== 'word' && tokens[idx].type !== 'ident')) {
    return { isWrite: true, expectsRows: false, hasTransactionControl: false };
  }
  let nameToken = tokens[idx];
  idx += 1;
  if (tokens[idx] && tokens[idx].type === 'dot') {
    idx += 1;
    if (!tokens[idx] || (tokens[idx].type !== 'word' && tokens[idx].type !== 'ident')) {
      return { isWrite: true, expectsRows: false, hasTransactionControl: false };
    }
    nameToken = tokens[idx];
    idx += 1;
  }

  const pragmaName = String(nameToken.value || '').toLowerCase();
  const rest = tokens.slice(idx);
  if (rest.some((t) => t.type === 'eq')) {
    return { isWrite: true, expectsRows: false, hasTransactionControl: false };
  }

  if (rest.length > 0) {
    if (rest[0].type === 'lparen') {
      const afterParens = skipBalancedParens(rest, 0);
      if (afterParens === rest.length && READ_ONLY_ARG_PRAGMAS.has(pragmaName)) {
        return { isWrite: false, expectsRows: true, hasTransactionControl: false };
      }
      return { isWrite: true, expectsRows: false, hasTransactionControl: false };
    }
    // Any other trailing syntax on PRAGMA is treated conservatively as mutating
    return { isWrite: true, expectsRows: false, hasTransactionControl: false };
  }

  if (READ_ONLY_NO_ARG_PRAGMAS.has(pragmaName)) {
    return { isWrite: false, expectsRows: true, hasTransactionControl: false };
  }
  return { isWrite: true, expectsRows: false, hasTransactionControl: false };
}

function analyzeWithTokens(tokens) {
  // Grammar: WITH [RECURSIVE] name [(cols)] AS [[NOT] MATERIALIZED] ( body ) [, ...] <main stmt>
  let idx = 1;
  if (tokens[idx] && tokens[idx].type === 'word' && tokens[idx].value === 'RECURSIVE') {
    idx += 1;
  }

  let parsedAnyCte = false;
  while (idx < tokens.length) {
    const nameTok = tokens[idx];
    if (!nameTok || (nameTok.type !== 'word' && nameTok.type !== 'ident')) {
      return { isWrite: true, expectsRows: false, hasTransactionControl: false };
    }
    idx += 1;

    // Optional column list: (col1, col2, ...)
    if (tokens[idx] && tokens[idx].type === 'lparen') {
      const afterCols = skipBalancedParens(tokens, idx);
      if (afterCols === -1) {
        return { isWrite: true, expectsRows: false, hasTransactionControl: false };
      }
      idx = afterCols;
    }

    if (!tokens[idx] || tokens[idx].type !== 'word' || tokens[idx].value !== 'AS') {
      return { isWrite: true, expectsRows: false, hasTransactionControl: false };
    }
    idx += 1;

    // Optional [NOT] MATERIALIZED
    if (tokens[idx] && tokens[idx].type === 'word' && tokens[idx].value === 'NOT') {
      idx += 1;
    }
    if (tokens[idx] && tokens[idx].type === 'word' && tokens[idx].value === 'MATERIALIZED') {
      idx += 1;
    }

    if (!tokens[idx] || tokens[idx].type !== 'lparen') {
      return { isWrite: true, expectsRows: false, hasTransactionControl: false };
    }
    const afterBody = skipBalancedParens(tokens, idx);
    if (afterBody === -1) {
      return { isWrite: true, expectsRows: false, hasTransactionControl: false };
    }
    idx = afterBody;
    parsedAnyCte = true;

    if (tokens[idx] && tokens[idx].type === 'comma') {
      idx += 1;
      continue;
    }
    break;
  }

  if (!parsedAnyCte || !tokens[idx] || tokens[idx].type !== 'word') {
    return { isWrite: true, expectsRows: false, hasTransactionControl: false };
  }

  const mainTokens = tokens.slice(idx);
  const mainKw = mainTokens[0].value;
  if (mainKw === 'SELECT' || mainKw === 'VALUES') {
    return { isWrite: false, expectsRows: true, hasTransactionControl: false };
  }
  if (WRITE_DML_KEYWORDS.has(mainKw)) {
    return {
      isWrite: true,
      expectsRows: hasTopLevelKeyword(mainTokens, 'RETURNING'),
      hasTransactionControl: false
    };
  }
  return { isWrite: true, expectsRows: false, hasTransactionControl: false };
}

function analyzeSingleStatementTokens(tokens) {
  const first = tokens[0];
  if (!first || first.type !== 'word') {
    return { isWrite: true, expectsRows: false, hasTransactionControl: false };
  }
  const head = first.value;

  if (TX_CONTROL_KEYWORDS.has(head)) {
    return { isWrite: true, expectsRows: false, hasTransactionControl: true };
  }
  if (head === 'SELECT' || head === 'VALUES' || head === 'EXPLAIN') {
    return { isWrite: false, expectsRows: true, hasTransactionControl: false };
  }
  if (head === 'PRAGMA') {
    return analyzePragmaTokens(tokens);
  }
  if (head === 'WITH') {
    return analyzeWithTokens(tokens);
  }
  if (WRITE_DML_KEYWORDS.has(head)) {
    return {
      isWrite: true,
      expectsRows: hasTopLevelKeyword(tokens, 'RETURNING'),
      hasTransactionControl: false
    };
  }
  // CREATE, ALTER, DROP, ATTACH, DETACH, VACUUM, REINDEX, ANALYZE, or any unknown command
  return { isWrite: true, expectsRows: false, hasTransactionControl: false };
}

function isCreateTriggerHeader(tokens) {
  if (!tokens.length || tokens[0].type !== 'word' || tokens[0].value !== 'CREATE') return false;
  let idx = 1;
  if (tokens[idx]?.type === 'word' && (tokens[idx].value === 'TEMP' || tokens[idx].value === 'TEMPORARY')) {
    idx += 1;
  }
  return tokens[idx]?.type === 'word' && tokens[idx].value === 'TRIGGER';
}

function splitSqlStatementsFromTokens(tokens) {
  const statements = [];
  let current = [];
  let inTrigger = false;
  let triggerBodyStarted = false;
  let triggerBlockDepth = 0;
  let parenDepth = 0;
  let incompleteBlock = false;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type === 'lparen') parenDepth += 1;
    else if (tok.type === 'rparen') parenDepth = Math.max(0, parenDepth - 1);

    if (tok.type === 'semi' && parenDepth === 0 && !triggerBodyStarted) {
      if (current.length > 0) {
        statements.push(current);
        current = [];
        inTrigger = false;
      }
      continue;
    }

    current.push(tok);

    // Detect CREATE [TEMP|TEMPORARY] TRIGGER header before first top-level semicolon
    if (!inTrigger && current.length <= 3 && isCreateTriggerHeader(current)) {
      inTrigger = true;
    }

    if (inTrigger && parenDepth === 0 && tok.type === 'word') {
      if (!triggerBodyStarted && tok.value === 'BEGIN') {
        triggerBodyStarted = true;
        triggerBlockDepth = 1;
      } else if (triggerBodyStarted) {
        // Inside a SQLite trigger body, CASE ... END nests with trigger's closing END
        if (tok.value === 'CASE') {
          triggerBlockDepth += 1;
        } else if (tok.value === 'END') {
          triggerBlockDepth -= 1;
          if (triggerBlockDepth === 0) {
            triggerBodyStarted = false;
            inTrigger = false;
          }
        }
      }
    }
  }

  if (triggerBodyStarted || parenDepth > 0) {
    incompleteBlock = true;
  }
  if (current.length > 0) {
    statements.push(current);
  }
  return { statements, incompleteBlock };
}

/**
 * Extracts best-effort table names referenced by SQL write/read statements
 * (used for non-sensitive mirror failure auditing; never returns raw SQL).
 */
export function extractSqlTableNames(sql) {
  const { tokens } = tokenizeSql(sql);
  const found = new Set();
  const targetKeywords = new Set(['INTO', 'FROM', 'UPDATE', 'JOIN', 'TABLE']);
  for (let i = 0; i < tokens.length - 1; i++) {
    const t = tokens[i];
    if (t.type !== 'word' || !targetKeywords.has(t.value)) continue;
    let idx = i + 1;
    // Skip optional modifiers like OR IGNORE / IF NOT EXISTS / OR REPLACE
    while (
      idx < tokens.length &&
      tokens[idx].type === 'word' &&
      (tokens[idx].value === 'OR' ||
        tokens[idx].value === 'IGNORE' ||
        tokens[idx].value === 'REPLACE' ||
        tokens[idx].value === 'ABORT' ||
        tokens[idx].value === 'FAIL' ||
        tokens[idx].value === 'ROLLBACK' ||
        tokens[idx].value === 'IF' ||
        tokens[idx].value === 'NOT' ||
        tokens[idx].value === 'EXISTS')
    ) {
      idx += 1;
    }
    const nameTok = tokens[idx];
    if (!nameTok || (nameTok.type !== 'word' && nameTok.type !== 'ident')) continue;
    let tableName = nameTok.value;
    // Handle schema-qualified table names like main.price_history_v2
    if (tokens[idx + 1]?.type === 'dot' && (tokens[idx + 2]?.type === 'word' || tokens[idx + 2]?.type === 'ident')) {
      tableName = tokens[idx + 2].value;
    }
    const clean = String(tableName || '').trim().toLowerCase();
    if (clean && clean !== 'select' && clean !== 'values' && clean !== 'set') {
      found.add(clean);
    }
  }
  return [...found].slice(0, 12);
}

/**
 * Analyzes SQL text into independent operational properties:
 * - isWrite: true if ANY statement mutates state, controls transactions, or is ambiguous/unparseable
 * - expectsRows: true if ANY statement produces result rows (SELECT, VALUES, read PRAGMA, WITH...SELECT, DML RETURNING)
 * - hasTransactionControl: true if ANY statement is top-level BEGIN/COMMIT/END/ROLLBACK/SAVEPOINT/RELEASE
 *   (CREATE TRIGGER ... BEGIN ... END does NOT set hasTransactionControl)
 * - unterminated: true if a string, identifier, block comment, paren group, or trigger BEGIN...END block was not closed
 * - statementCount: accurate count of top-level SQL statements (handles strings with ';' and CREATE TRIGGER blocks)
 */
export function analyzeSqlStatement(sql) {
  const { tokens, unterminated } = tokenizeSql(sql);
  if (unterminated) {
    return {
      isWrite: true,
      expectsRows: false,
      hasTransactionControl: false,
      unterminated: true,
      statementCount: 0
    };
  }

  const { statements, incompleteBlock } = splitSqlStatementsFromTokens(tokens);
  if (incompleteBlock) {
    return {
      isWrite: true,
      expectsRows: false,
      hasTransactionControl: false,
      unterminated: true,
      statementCount: statements.length
    };
  }

  if (statements.length === 0) {
    return {
      isWrite: false,
      expectsRows: false,
      hasTransactionControl: false,
      unterminated: false,
      statementCount: 0
    };
  }

  let isWrite = false;
  let expectsRows = false;
  let hasTransactionControl = false;

  for (const stmtTokens of statements) {
    const info = analyzeSingleStatementTokens(stmtTokens);
    if (info.isWrite) isWrite = true;
    if (info.expectsRows) expectsRows = true;
    if (info.hasTransactionControl) hasTransactionControl = true;
  }

  return {
    isWrite,
    expectsRows,
    hasTransactionControl,
    unterminated: false,
    statementCount: statements.length
  };
}

export function isWriteSql(sql) {
  return analyzeSqlStatement(sql).isWrite;
}

export function sqlExpectsRows(sql) {
  return analyzeSqlStatement(sql).expectsRows;
}

export function sanitizeSensitiveText(raw, secretToken = '', maxLen = 240) {
  let text = String(raw ?? '');
  if (secretToken && secretToken.length >= 4 && text.includes(secretToken)) {
    text = text.split(secretToken).join('[REDACTED]');
  }
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/(authorization\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:auth_?token|token|api_?key|key|secret)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function extractRemoteError(errObj, fallbackMsg, secretToken = '') {
  const rawMsg =
    errObj && typeof errObj === 'object' && typeof errObj.message === 'string' && errObj.message.trim()
      ? errObj.message.trim()
      : fallbackMsg;
  const msg = sanitizeSensitiveText(rawMsg, secretToken, 240);
  const remoteCode =
    errObj && typeof errObj === 'object' && typeof errObj.code === 'string' ? errObj.code : null;
  return { msg, remoteCode };
}

function validatePipelineResponseEnvelope(data, expectedLength, secretToken = '') {
  if (!data || typeof data !== 'object' || !Array.isArray(data.results)) {
    throw new TursoDatabaseError('ساختار اصلی پاسخ Hrana v2 نامعتبر است (فیلد results موجود نیست).', {
      code: 'TURSO_INVALID_RESPONSE',
      stage: 'pipeline'
    });
  }
  if (data.results.length !== expectedLength) {
    throw new TursoDatabaseError(
      `تعداد نتایج Pipeline با درخواست هم‌خوان نیست (دریافت: ${data.results.length}، مورد انتظار: ${expectedLength}).`,
      {
        code: 'TURSO_INVALID_RESPONSE',
        stage: 'pipeline'
      }
    );
  }
  for (let i = 0; i < data.results.length; i++) {
    const entry = data.results[i];
    if (!entry || typeof entry !== 'object' || typeof entry.type !== 'string') {
      throw new TursoDatabaseError(`آیتم ${i} در پاسخ Pipeline نامعتبر است.`, {
        code: 'TURSO_INVALID_RESPONSE',
        stage: 'pipeline',
        stepIndex: i
      });
    }
    if (entry.type === 'error') {
      const { msg, remoteCode } = extractRemoteError(entry.error, `خطای اجرای مرحله ${i} در Pipeline.`, secretToken);
      throw new TursoDatabaseError(msg, {
        code: 'TURSO_PIPELINE_ERROR',
        stage: 'pipeline',
        stepIndex: i,
        remoteCode,
        executionState: 'failed_remote'
      });
    }
    if (entry.type !== 'ok' || !entry.response || typeof entry.response !== 'object') {
      throw new TursoDatabaseError(`پاسخ مرحله ${i} در Pipeline ناقص است.`, {
        code: 'TURSO_INVALID_RESPONSE',
        stage: 'pipeline',
        stepIndex: i
      });
    }
  }
}

function buildHranaBatchPayload(statements, { useTransaction = true } = {}) {
  const steps = [];
  if (useTransaction) {
    // Step 0: BEGIN
    steps.push({ stmt: { sql: 'BEGIN', args: [], want_rows: false } });
    for (let i = 0; i < statements.length; i++) {
      const st = statements[i];
      steps.push({
        condition: { type: 'ok', step: i },
        stmt: {
          sql: st.sql,
          args: st.encodedArgs,
          want_rows: st.wantRows
        }
      });
    }
    const commitStepIdx = statements.length + 1;
    // Commit only if the last user statement succeeded
    steps.push({
      condition: { type: 'ok', step: statements.length },
      stmt: { sql: 'COMMIT', args: [], want_rows: false }
    });
    // Roll back automatically if COMMIT did not succeed
    steps.push({
      condition: { type: 'not', cond: { type: 'ok', step: commitStepIdx } },
      stmt: { sql: 'ROLLBACK', args: [], want_rows: false }
    });
    return {
      steps,
      userStartIndex: 1,
      userCount: statements.length,
      commitStepIdx,
      rollbackStepIdx: commitStepIdx + 1
    };
  }

  for (let i = 0; i < statements.length; i++) {
    const st = statements[i];
    steps.push({
      ...(i > 0 ? { condition: { type: 'ok', step: i - 1 } } : {}),
      stmt: {
        sql: st.sql,
        args: st.encodedArgs,
        want_rows: st.wantRows
      }
    });
  }
  return {
    steps,
    userStartIndex: 0,
    userCount: statements.length,
    commitStepIdx: -1,
    rollbackStepIdx: -1
  };
}

export function createTursoMarketDb({
  url,
  authToken,
  timeoutMs = DEFAULT_TURSO_TIMEOUT_MS,
  fetchImpl = null,
  allowInsecureHttp = false,
  unsafeIntMode = 'string'
} = {}) {
  const pipelineUrl = normalizeTursoPipelineUrl(url, { allowInsecureHttp });
  const token = String(authToken || '').trim();
  if (!token) {
    throw new TursoDatabaseError('توکن احراز هویت Turso تنظیم نشده است.', {
      code: 'TURSO_CONFIG_ERROR',
      stage: 'config',
      executionState: 'not_executed'
    });
  }
  if (HEADER_CONTROL_RE.test(token)) {
    throw new TursoDatabaseError('فرمت توکن احراز هویت Turso نامعتبر است.', {
      code: 'TURSO_CONFIG_ERROR',
      stage: 'config',
      executionState: 'not_executed'
    });
  }

  const parsedTimeout = Number(timeoutMs);
  const effectiveTimeoutMs =
    Number.isFinite(parsedTimeout) && parsedTimeout > 0
      ? Math.min(120000, Math.floor(parsedTimeout))
      : DEFAULT_TURSO_TIMEOUT_MS;

  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw new TursoDatabaseError('تابع استاندارد fetch در این محیط اجرایی در دسترس نیست.', {
      code: 'TURSO_CONFIG_ERROR',
      stage: 'config',
      executionState: 'not_executed'
    });
  }

  function sanitizeSensitiveErrorText(raw, maxLen = 240) {
    return sanitizeSensitiveText(raw, token, maxLen);
  }

  async function sendPipeline(requests) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timedOut = false;
    let timeoutId = null;
    let onAbort = null;
    let activeResponse = null;

    function cancelResponseBodySafe(resp) {
      try {
        const cancelResult = resp?.body?.cancel?.();
        if (cancelResult && typeof cancelResult.catch === 'function') {
          cancelResult.catch(() => {});
        }
      } catch {}
    }

    const abortPromise = controller
      ? new Promise((_resolve, reject) => {
          onAbort = () => {
            reject(
              new TursoDatabaseError(`زمان انتظار پاسخ Turso تمام شد (${effectiveTimeoutMs}ms).`, {
                code: 'TURSO_TIMEOUT',
                retryable: true,
                stage: activeResponse ? 'http' : 'network',
                executionState: 'ambiguous'
              })
            );
          };
          if (controller.signal.aborted) {
            onAbort();
          } else {
            controller.signal.addEventListener('abort', onAbort, { once: true });
          }
        })
      : null;

    if (abortPromise) {
      abortPromise.catch(() => {});
    }

    function raceWithTimeout(promise) {
      if (!abortPromise) return promise;
      return Promise.race([promise, abortPromise]);
    }

    if (controller) {
      timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
        if (activeResponse) {
          cancelResponseBodySafe(activeResponse);
        }
      }, effectiveTimeoutMs);
    }

    try {
      let response;
      try {
        const fetchPromise = doFetch(pipelineUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
            accept: 'application/json'
          },
          body: JSON.stringify({ requests }),
          ...(controller ? { signal: controller.signal } : {})
        });
        if (fetchPromise && typeof fetchPromise.catch === 'function') {
          fetchPromise.catch(() => {});
        }
        response = await raceWithTimeout(fetchPromise);
      } catch (err) {
        if (err instanceof TursoDatabaseError && err.code === 'TURSO_TIMEOUT') {
          throw err;
        }
        if (timedOut || err?.name === 'AbortError') {
          throw new TursoDatabaseError(`زمان انتظار پاسخ Turso تمام شد (${effectiveTimeoutMs}ms).`, {
            code: 'TURSO_TIMEOUT',
            retryable: true,
            stage: 'network',
            executionState: 'ambiguous',
            cause: err
          });
        }
        const preConnect = isGuaranteedPreConnectError(err);
        throw new TursoDatabaseError(`خطای شبکه در اتصال به Turso: ${sanitizeSensitiveErrorText(err?.message || 'network_error', 200)}`, {
          code: 'TURSO_NETWORK_ERROR',
          retryable: preConnect,
          stage: 'network',
          executionState: preConnect ? 'not_executed' : 'ambiguous',
          cause: err
        });
      }

      activeResponse = response;

      if (timedOut || controller?.signal?.aborted) {
        cancelResponseBodySafe(response);
        throw new TursoDatabaseError(`زمان انتظار پاسخ Turso تمام شد (${effectiveTimeoutMs}ms).`, {
          code: 'TURSO_TIMEOUT',
          retryable: true,
          stage: 'http',
          executionState: 'ambiguous'
        });
      }

      if (!response || typeof response.status !== 'number') {
        cancelResponseBodySafe(response);
        throw new TursoDatabaseError('پاسخ HTTP نامعتبر از سرور Turso دریافت شد.', {
          code: 'TURSO_INVALID_RESPONSE',
          stage: 'http',
          executionState: 'ambiguous'
        });
      }

      let rawText = '';
      try {
        const textPromise = response.text();
        if (textPromise && typeof textPromise.catch === 'function') {
          textPromise.catch(() => {});
        }
        rawText = await raceWithTimeout(textPromise);
      } catch (err) {
        cancelResponseBodySafe(response);
        if (timedOut || err?.name === 'AbortError' || (err instanceof TursoDatabaseError && err.code === 'TURSO_TIMEOUT')) {
          throw new TursoDatabaseError(`زمان انتظار خواندن پاسخ Turso تمام شد (${effectiveTimeoutMs}ms).`, {
            code: 'TURSO_TIMEOUT',
            retryable: true,
            stage: 'http',
            executionState: 'ambiguous',
            cause: err
          });
        }
        throw new TursoDatabaseError('خواندن بدنه پاسخ Turso ناموفق بود.', {
          code: 'TURSO_INVALID_RESPONSE',
          stage: 'http',
          executionState: 'ambiguous',
          cause: err
        });
      }

      if (timedOut || controller?.signal?.aborted) {
        cancelResponseBodySafe(response);
        throw new TursoDatabaseError(`زمان انتظار خواندن پاسخ Turso تمام شد (${effectiveTimeoutMs}ms).`, {
          code: 'TURSO_TIMEOUT',
          retryable: true,
          stage: 'http',
          executionState: 'ambiguous'
        });
      }

      if (!response.ok) {
        const snippet = sanitizeSensitiveErrorText(rawText, 240);
        const executionState = classifyHttpExecutionState(response.status);
        throw new TursoDatabaseError(
          snippet ? `خطای HTTP ${response.status} از Turso: ${snippet}` : `خطای HTTP ${response.status} از Turso.`,
          {
            code: 'TURSO_HTTP_ERROR',
            status: response.status,
            retryable: response.status === 429 || response.status >= 500,
            stage: 'http',
            executionState
          }
        );
      }

      // Technical limit: JSON.parse() and envelope validation run synchronously on the JS thread
      // and cannot be preempted mid-execution by setTimeout/AbortController; checking timedOut
      // immediately before and after ensures an expired deadline is still enforced before returning.
      let data;
      try {
        data = JSON.parse(rawText);
      } catch (err) {
        throw new TursoDatabaseError('پاسخ دریافتی از Turso قالب JSON معتبر ندارد.', {
          code: 'TURSO_INVALID_JSON',
          stage: 'decode',
          executionState: 'ambiguous',
          cause: err
        });
      }

      if (timedOut || controller?.signal?.aborted) {
        throw new TursoDatabaseError(`زمان انتظار پردازش پاسخ Turso تمام شد (${effectiveTimeoutMs}ms).`, {
          code: 'TURSO_TIMEOUT',
          retryable: true,
          stage: 'decode',
          executionState: 'ambiguous'
        });
      }

      validatePipelineResponseEnvelope(data, requests.length, token);
      if (timedOut || controller?.signal?.aborted) {
        throw new TursoDatabaseError(`زمان انتظار اعتبارسنجی پاسخ Turso تمام شد (${effectiveTimeoutMs}ms).`, {
          code: 'TURSO_TIMEOUT',
          retryable: true,
          stage: 'decode',
          executionState: 'ambiguous'
        });
      }
      return data.results;
    } finally {
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      if (controller && onAbort) {
        controller.signal.removeEventListener('abort', onAbort);
        onAbort = null;
      }
    }
  }

  async function executeSingle(sql, params, wantRows) {
    const encodedArgs = params.map(encodeHranaValue);
    const results = await sendPipeline([
      {
        type: 'execute',
        stmt: {
          sql,
          args: encodedArgs,
          want_rows: Boolean(wantRows)
        }
      },
      { type: 'close' }
    ]);

    const execResp = results[0].response;
    if (execResp.type !== 'execute' || !execResp.result) {
      throw new TursoDatabaseError('پاسخ execute در Hrana v2 ناقص یا نامعتبر است.', {
        code: 'TURSO_INVALID_RESPONSE',
        stage: 'execute'
      });
    }
    return mapHranaStmtResultToD1(execResp.result, { wantRows: Boolean(wantRows), unsafeIntMode });
  }

  function createStatement(sql, rawParams = []) {
    if (typeof sql !== 'string' || !sql.trim()) {
      throw new TursoDatabaseError('متن دستور SQL نمی‌تواند خالی باشد.', {
        code: 'TURSO_INVALID_SQL',
        stage: 'prepare',
        executionState: 'not_executed'
      });
    }
    const paramsCopy = rawParams.slice();

    return {
      __tursoStatement: true,
      sql,
      params: paramsCopy,
      bind(...args) {
        return createStatement(sql, args);
      },
      async all() {
        return executeSingle(sql, paramsCopy, true);
      },
      async first(colName) {
        const res = await executeSingle(sql, paramsCopy, true);
        if (!res.results.length) return null;
        const row = res.results[0];
        if (typeof colName === 'string' && colName.length > 0) {
          return Object.prototype.hasOwnProperty.call(row, colName) ? row[colName] : null;
        }
        return row;
      },
      async run() {
        return executeSingle(sql, paramsCopy, false);
      }
    };
  }

  return {
    dialect: 'turso-hrana-v2',
    pipelineUrl,
    prepare(sql) {
      return createStatement(sql, []);
    },
    async batch(statements, { transaction = true } = {}) {
      if (!Array.isArray(statements)) {
        throw new TursoDatabaseError('ورودی batch باید آرایه‌ای از دستورات prepare‌شده باشد.', {
          code: 'TURSO_INVALID_BATCH',
          stage: 'batch',
          executionState: 'not_executed'
        });
      }
      if (statements.length === 0) {
        return [];
      }

      const normalized = statements.map((st, idx) => {
        if (!st || typeof st !== 'object' || typeof st.sql !== 'string' || !Array.isArray(st.params)) {
          throw new TursoDatabaseError(`دستور شماره ${idx} در batch نامعتبر است.`, {
            code: 'TURSO_INVALID_BATCH',
            stage: 'batch',
            stepIndex: idx,
            executionState: 'not_executed'
          });
        }
        const analysis = analyzeSqlStatement(st.sql);
        return {
          sql: st.sql,
          encodedArgs: st.params.map(encodeHranaValue),
          wantRows: analysis.expectsRows,
          hasTransactionControl: analysis.hasTransactionControl
        };
      });

      const hasExplicitTx = normalized.some((s) => s.hasTransactionControl);
      const useTransaction = Boolean(transaction) && !hasExplicitTx;
      const plan = buildHranaBatchPayload(normalized, { useTransaction });

      const results = await sendPipeline([
        {
          type: 'batch',
          batch: { steps: plan.steps }
        },
        { type: 'close' }
      ]);

      const batchResp = results[0].response;
      if (batchResp.type !== 'batch' || !batchResp.result || typeof batchResp.result !== 'object') {
        throw new TursoDatabaseError('پاسخ batch در Hrana v2 ناقص یا نامعتبر است.', {
          code: 'TURSO_INVALID_RESPONSE',
          stage: 'batch'
        });
      }

      const { step_results: stepResults, step_errors: stepErrors } = batchResp.result;
      if (
        !Array.isArray(stepResults) ||
        !Array.isArray(stepErrors) ||
        stepResults.length !== plan.steps.length ||
        stepErrors.length !== plan.steps.length
      ) {
        throw new TursoDatabaseError('ساختار step_results/step_errors در پاسخ batch نامعتبر یا ناقص است.', {
          code: 'TURSO_INVALID_RESPONSE',
          stage: 'batch'
        });
      }

      for (let i = 0; i < plan.steps.length; i++) {
        if (stepErrors[i] !== null && stepErrors[i] !== undefined) {
          const userIdx =
            i >= plan.userStartIndex && i < plan.userStartIndex + plan.userCount
              ? i - plan.userStartIndex
              : null;
          const { msg, remoteCode } = extractRemoteError(
            stepErrors[i],
            `اجرای batch در مرحله ${i} شکست خورد.`,
            token
          );
          throw new TursoDatabaseError(msg, {
            code: 'TURSO_BATCH_STEP_ERROR',
            stage: 'batch',
            stepIndex: userIdx !== null ? userIdx : i,
            remoteCode,
            executionState: 'failed_remote'
          });
        }
      }

      if (useTransaction) {
        if (!stepResults[0]) {
          throw new TursoDatabaseError('شروع تراکنش (BEGIN) در batch تأیید نشد.', {
            code: 'TURSO_BATCH_INCOMPLETE',
            stage: 'batch',
            stepIndex: 0
          });
        }
        if (!stepResults[plan.commitStepIdx]) {
          throw new TursoDatabaseError('تأیید نهایی تراکنش (COMMIT) در batch انجام نشد.', {
            code: 'TURSO_BATCH_INCOMPLETE',
            stage: 'batch',
            stepIndex: plan.commitStepIdx
          });
        }
      }

      const out = [];
      for (let i = 0; i < plan.userCount; i++) {
        const resIdx = plan.userStartIndex + i;
        const rawRes = stepResults[resIdx];
        if (!rawRes) {
          throw new TursoDatabaseError(`نتیجه دستور شماره ${i} در batch دریافت نشد.`, {
            code: 'TURSO_BATCH_INCOMPLETE',
            stage: 'batch',
            stepIndex: i
          });
        }
        out.push(
          mapHranaStmtResultToD1(rawRes, {
            wantRows: normalized[i].wantRows,
            unsafeIntMode
          })
        );
      }
      return out;
    },
    async exec(sql) {
      if (typeof sql !== 'string' || !sql.trim()) {
        throw new TursoDatabaseError('متن SQL برای exec نمی‌تواند خالی باشد.', {
          code: 'TURSO_INVALID_SQL',
          stage: 'exec',
          executionState: 'not_executed'
        });
      }
      const started = Date.now();
      const results = await sendPipeline([
        { type: 'sequence', sql },
        { type: 'close' }
      ]);
      const seqResp = results[0].response;
      if (seqResp.type !== 'sequence') {
        throw new TursoDatabaseError('پاسخ sequence در Hrana v2 نامعتبر است.', {
          code: 'TURSO_INVALID_RESPONSE',
          stage: 'exec'
        });
      }
      const analysis = analyzeSqlStatement(sql);
      return { count: analysis.statementCount, duration: Math.max(0, Date.now() - started) };
    }
  };
}

export function getTursoMarketConfigFromEnv(env) {
  const url = String(env?.TURSO_MARKET_DB_URL || env?.TURSO_DB_URL || '').trim();
  const authToken = String(env?.TURSO_MARKET_AUTH_TOKEN || env?.TURSO_AUTH_TOKEN || '').trim();
  const timeoutRaw = Number(env?.TURSO_MARKET_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(timeoutRaw) && timeoutRaw > 0
      ? Math.min(120000, Math.floor(timeoutRaw))
      : DEFAULT_TURSO_TIMEOUT_MS;
  return {
    configured: Boolean(url && authToken),
    hasUrl: Boolean(url),
    hasToken: Boolean(authToken),
    url,
    authToken,
    timeoutMs
  };
}

export function validateTursoMarketConfig(env, overrides = {}) {
  const cfg = getTursoMarketConfigFromEnv(env);
  const url = overrides.url !== undefined ? String(overrides.url || '').trim() : cfg.url;
  const authToken = overrides.authToken !== undefined ? String(overrides.authToken || '').trim() : cfg.authToken;
  const timeoutMs = overrides.timeoutMs ?? cfg.timeoutMs;
  const allowInsecureHttp = Boolean(overrides.allowInsecureHttp);

  if (!url && !authToken) {
    return { status: 'missing_config', configured: false, reason: 'missing_url_and_token', error: null, url: '', authToken: '', timeoutMs };
  }
  if (!url) {
    return { status: 'missing_config', configured: false, reason: 'missing_url', error: null, url: '', authToken, timeoutMs };
  }
  if (!authToken) {
    return { status: 'missing_config', configured: false, reason: 'missing_token', error: null, url, authToken: '', timeoutMs };
  }

  try {
    normalizeTursoPipelineUrl(url, { allowInsecureHttp });
    if (HEADER_CONTROL_RE.test(authToken)) {
      throw new TursoDatabaseError('فرمت توکن احراز هویت Turso نامعتبر است.', {
        code: 'TURSO_CONFIG_ERROR',
        stage: 'config',
        executionState: 'not_executed'
      });
    }
    return { status: 'valid_config', configured: true, reason: null, error: null, url, authToken, timeoutMs };
  } catch (err) {
    return {
      status: 'invalid_config',
      configured: false,
      reason: err?.code || 'TURSO_CONFIG_ERROR',
      error: err instanceof TursoDatabaseError
        ? err
        : new TursoDatabaseError('تنظیمات اتصال Turso نامعتبر است.', {
            code: 'TURSO_CONFIG_ERROR',
            stage: 'config',
            executionState: 'not_executed',
            cause: err
          }),
      url,
      authToken,
      timeoutMs
    };
  }
}

export function createTursoMarketDbFromEnv(env, overrides = {}) {
  const cfg = getTursoMarketConfigFromEnv(env);
  const url = overrides.url ?? cfg.url;
  const authToken = overrides.authToken ?? cfg.authToken;
  if (!url || !authToken) return null;
  return createTursoMarketDb({
    url,
    authToken,
    timeoutMs: overrides.timeoutMs ?? cfg.timeoutMs,
    fetchImpl: overrides.fetchImpl ?? null,
    allowInsecureHttp: Boolean(overrides.allowInsecureHttp),
    unsafeIntMode: overrides.unsafeIntMode ?? 'string'
  });
}
