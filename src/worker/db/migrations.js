// Cloudflare D1 schema reconciliation, non-destructive migrations, and schema readiness state
import { nowS, HttpError } from '../http.js';

export const REQUIRED_SCHEMA_COLUMNS = {
  users: ['id', 'email', 'name', 'google_sub', 'password_hash', 'created_at'],
  sessions: ['id_hash', 'user_id', 'expires_at', 'created_at'],
  otp_codes: ['email', 'purpose', 'code_hash', 'payload', 'expires_at', 'attempts', 'created_at'],
  oauth_states: ['state_hash', 'verifier', 'expires_at'],
  user_data: ['user_id', 'holdings', 'watch', 'featured', 'settings', 'updated_at'],
  alerts: ['id', 'user_id', 'asset_id', 'direction', 'price', 'triggered_at', 'attempts', 'created_at'],
  alert_units: ['alert_id', 'currency'],
  alert_delivery: ['alert_id', 'lease_until', 'retry_at'],
  alert_state: ['alert_id', 'version'],
  kv: ['k', 'v', 'updated_at'],
  price_history: ['asset_id', 't', 'price'],
  price_history_v2: ['asset_id', 't', 'price', 'src'],
  price_history_hourly: ['asset_id', 'bucket_ts', 'price', 'open_price', 'high_price', 'low_price', 'samples', 'src', 'updated_at', 'open_ts', 'close_ts'],
  price_history_4h: ['asset_id', 'bucket_ts', 'price', 'open_price', 'high_price', 'low_price', 'samples', 'src', 'updated_at', 'open_ts', 'close_ts'],
  price_history_8h: ['asset_id', 'bucket_ts', 'price', 'open_price', 'high_price', 'low_price', 'samples', 'src', 'updated_at', 'open_ts', 'close_ts'],
  price_history_daily: ['asset_id', 'day_ts', 'price', 'open_price', 'high_price', 'low_price', 'samples', 'src', 'updated_at', 'open_ts', 'close_ts'],
  price_history_3d: ['asset_id', 'bucket_ts', 'price', 'open_price', 'high_price', 'low_price', 'samples', 'src', 'updated_at', 'open_ts', 'close_ts'],
  api_keys: ['key_hash', 'label', 'active', 'created_at'],
  rate_limits: ['k', 'count', 'reset_at'],
  mail_deliveries: ['delivery_id', 'status', 'updated_at'],
  admin_roles: ['user_id', 'email', 'role', 'granted_by', 'created_at'],
  schema_migrations: ['version', 'name', 'applied_at', 'status', 'details'],
  app_auth_codes: ['code_hash', 'user_id', 'session_id_hash', 'token_enc', 'expires_at', 'created_at', 'consumed_at'],
  asset_categories: ['id', 'slug', 'name_fa', 'name_en', 'sort_order', 'is_active', 'created_at', 'updated_at'],
  assets: ['id', 'external_id', 'symbol', 'name_fa', 'name_en', 'category_id', 'source_category', 'base_currency', 'unit', 'unit_size', 'price_status', 'history_status', 'is_active', 'is_public', 'icon', 'needs_review', 'primary_source_id', 'last_price', 'last_price_at', 'last_sync_at', 'meta_json', 'created_at', 'updated_at'],
  api_sources: ['id', 'name', 'source_type', 'adapter_key', 'base_url', 'endpoint', 'http_method', 'auth_type', 'auth_secret_name', 'config_json', 'rate_limit_rpm', 'priority', 'is_enabled', 'supported', 'status_reason', 'is_custom', 'last_request_at', 'last_success_at', 'last_error', 'last_error_at', 'last_ping_ms', 'created_at', 'updated_at'],
  asset_api_mappings: ['id', 'asset_id', 'api_source_id', 'external_symbol', 'priority', 'is_primary', 'is_enabled', 'unit', 'currency', 'unit_size', 'config_json', 'created_at', 'updated_at'],
  source_history_daily: ['asset_id', 'day_ts', 'open_price', 'high_price', 'low_price', 'close_price', 'volume', 'ticks', 'source', 'upstream_source', 'currency', 'unit', 'quality', 'date_jalali', 'imported_at'],
  import_jobs: ['id', 'job_type', 'source_id', 'status', 'total_symbols', 'completed_symbols', 'failed_symbols', 'skipped_symbols', 'downloaded_rows', 'saved_rows', 'duplicate_rows', 'batch_size', 'daily_write_budget', 'writes_used_today', 'budget_day', 'current_symbol', 'current_cursor', 'error_summary', 'started_at', 'updated_at', 'finished_at'],
  import_progress: ['job_id', 'asset_id', 'external_symbol', 'status', 'expected_rows', 'downloaded_rows', 'saved_rows', 'duplicate_rows', 'last_cursor', 'last_ts', 'attempts', 'last_error', 'updated_at'],
  sync_status: ['source_id', 'scope', 'last_attempt_at', 'last_success_at', 'last_source_published_at', 'last_etag', 'records_count', 'status', 'last_error', 'meta_json', 'updated_at']
};

export const CURRENT_SCHEMA_FINGERPRINT = 'v10_31t_27i_260c';

const DEFAULT_DB_STATE = () => ({
  rateLimitSchemaMode: 'standard', // 'standard' | 'legacy_altered'
  adminRolesTableEnsured: false,
  appAuthCodesTableEnsured: false,
  priceHistorySrcColumnKnown: null, // null | boolean
  rollupTimestampColumnsKnown: null, // null | boolean
  schemaMigrationsEnsured: false
});

let migrationCacheEpoch = 0;
let dbStateCache = new WeakMap();
let lastActiveDbState = DEFAULT_DB_STATE();

function resolveDbHandle(env, dbOverride = null) {
  if (dbOverride && typeof dbOverride === 'object') return dbOverride;
  if (env && typeof env === 'object' && env.DB && typeof env.DB === 'object') return env.DB;
  return null;
}

function getDbSchemaState(dbHandle) {
  if (!dbHandle || typeof dbHandle !== 'object') return lastActiveDbState;
  let entry = dbStateCache.get(dbHandle);
  if (!entry || entry.epoch !== migrationCacheEpoch) {
    entry = { epoch: migrationCacheEpoch, state: DEFAULT_DB_STATE() };
    dbStateCache.set(dbHandle, entry);
  }
  return entry.state;
}

export function getRateLimitSchemaMode(env = null, dbOverride = null) {
  const db = resolveDbHandle(env, dbOverride);
  return db ? getDbSchemaState(db).rateLimitSchemaMode : lastActiveDbState.rateLimitSchemaMode;
}

export function setRateLimitSchemaMode(mode, env = null, dbOverride = null) {
  if (mode !== 'standard' && mode !== 'legacy_altered') return;
  const db = resolveDbHandle(env, dbOverride);
  if (db) {
    getDbSchemaState(db).rateLimitSchemaMode = mode;
  }
  lastActiveDbState.rateLimitSchemaMode = mode;
}

export function isSchemaMigrationsEnsured(env = null, dbOverride = null) {
  const db = resolveDbHandle(env, dbOverride);
  if (db) return getDbSchemaState(db).schemaMigrationsEnsured;
  return lastActiveDbState.schemaMigrationsEnsured;
}

export function resetMigrationState(dbOverride = null) {
  if (dbOverride && typeof dbOverride === 'object') {
    dbStateCache.delete(dbOverride);
    return;
  }
  migrationCacheEpoch += 1;
  dbStateCache = new WeakMap();
  lastActiveDbState = DEFAULT_DB_STATE();
}

export async function getTableColumnsSet(env, tableName, errors = null, dbOverride = null) {
  const db = resolveDbHandle(env, dbOverride);
  if (!db || !/^[a-zA-Z0-9_]+$/.test(tableName)) return new Set();
  try {
    const res = await db.prepare(`PRAGMA table_info(${tableName})`).all();
    return new Set((res?.results || []).map((c) => String(c.name || '').toLowerCase()).filter(Boolean));
  } catch (err) {
    if (Array.isArray(errors)) {
      errors.push(`pragma_${tableName}: ${String(err?.message || err)}`);
    }
    return new Set();
  }
}

export async function ensureTableColumns(env, tableName, columnSpecs, errors = null, dbOverride = null) {
  const added = [];
  const db = resolveDbHandle(env, dbOverride);
  if (!db || !Array.isArray(columnSpecs) || !columnSpecs.length) return added;
  const cols = await getTableColumnsSet(env, tableName, errors, db);
  for (const [colName, colDef] of columnSpecs) {
    const lower = String(colName).toLowerCase();
    if (cols.size > 0 && cols.has(lower)) continue;
    try {
      await db.prepare(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${colDef}`).run();
      added.push(`${tableName}.${colName}`);
      cols.add(lower);
    } catch (err) {
      const msg = String(err?.message || err);
      if (/duplicate column name/i.test(msg)) {
        cols.add(lower);
      } else if (Array.isArray(errors)) {
        errors.push(`alter_${tableName}_${colName}: ${msg}`);
      }
    }
  }
  return added;
}

export async function ensureAdminRolesTable(env) {
  if (!env || !env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  const st = getDbSchemaState(env.DB);
  if (st.adminRolesTableEnsured) return;
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS admin_roles (user_id TEXT PRIMARY KEY, email TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'secondary_admin', granted_by TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL DEFAULT 0)").run();
  await ensureTableColumns(env, 'admin_roles', [
    ['email', "TEXT NOT NULL DEFAULT ''"],
    ['role', "TEXT NOT NULL DEFAULT 'secondary_admin'"],
    ['granted_by', "TEXT NOT NULL DEFAULT ''"],
    ['created_at', 'INTEGER NOT NULL DEFAULT 0']
  ]);
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_admin_roles_email ON admin_roles(email)').run();
  st.adminRolesTableEnsured = true;
}

export async function ensureAppAuthCodesTable(env) {
  if (!env || !env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  const st = getDbSchemaState(env.DB);
  if (st.appAuthCodesTableEnsured) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS app_auth_codes (code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, session_id_hash TEXT NOT NULL, token_enc TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL DEFAULT 0, consumed_at INTEGER)').run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_app_auth_codes_expires ON app_auth_codes(expires_at)').run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_app_auth_codes_user ON app_auth_codes(user_id)').run();
  st.appAuthCodesTableEnsured = true;
}

export async function ensureLegacyOtpSchema(env) {
  if (!env || !env.DB) return;
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS otp_codes (email TEXT NOT NULL, purpose TEXT NOT NULL, code_hash TEXT NOT NULL, payload TEXT, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (email, purpose))').run();
  } catch {}
  await ensureTableColumns(env, 'otp_codes', [
    ['payload', 'TEXT'],
    ['attempts', 'INTEGER NOT NULL DEFAULT 0'],
    ['created_at', 'INTEGER NOT NULL DEFAULT 0']
  ]);
  try {
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_otp_expires ON otp_codes(expires_at)').run();
  } catch {}
}

export async function ensureLegacyAlertSchema(env) {
  if (!env || !env.DB) return;
  const createStmts = [
    "CREATE TABLE IF NOT EXISTS alert_units (alert_id TEXT PRIMARY KEY, currency TEXT NOT NULL DEFAULT 'IRT')",
    "CREATE TABLE IF NOT EXISTS alert_state (alert_id TEXT PRIMARY KEY, version TEXT NOT NULL DEFAULT 'legacy')",
    'CREATE TABLE IF NOT EXISTS alert_delivery (alert_id TEXT PRIMARY KEY, lease_until INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0)'
  ];
  for (const sql of createStmts) {
    try { await env.DB.prepare(sql).run(); } catch {}
  }
  await ensureTableColumns(env, 'alerts', [
    ['triggered_at', 'INTEGER'],
    ['attempts', 'INTEGER NOT NULL DEFAULT 0'],
    ['created_at', 'INTEGER NOT NULL DEFAULT 0']
  ]);
  await ensureTableColumns(env, 'alert_units', [['currency', "TEXT NOT NULL DEFAULT 'IRT'"]]);
  await ensureTableColumns(env, 'alert_state', [['version', "TEXT NOT NULL DEFAULT 'legacy'"]]);
  await ensureTableColumns(env, 'alert_delivery', [
    ['lease_until', 'INTEGER NOT NULL DEFAULT 0'],
    ['retry_at', 'INTEGER NOT NULL DEFAULT 0']
  ]);
  try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_alerts_user ON alerts(user_id)').run(); } catch {}
  try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_alerts_active ON alerts(triggered_at)').run(); } catch {}
}

export async function hasPriceHistorySrcColumn(env, dbOverride = null) {
  const db = resolveDbHandle(env, dbOverride);
  if (!db) return false;
  const st = getDbSchemaState(db);
  if (st.priceHistorySrcColumnKnown !== null) return st.priceHistorySrcColumnKnown;
  try {
    const cols = await getTableColumnsSet(env, 'price_history_v2', null, db);
    if (cols.size === 0) return false;
    st.priceHistorySrcColumnKnown = cols.has('src');
    return st.priceHistorySrcColumnKnown;
  } catch {
    return false;
  }
}

export async function hasRollupTimestampColumns(env, dbOverride = null) {
  const db = resolveDbHandle(env, dbOverride);
  if (!db) return false;
  const st = getDbSchemaState(db);
  if (st.rollupTimestampColumnsKnown !== null) return st.rollupTimestampColumnsKnown;
  try {
    const [hCols, dCols] = await Promise.all([
      getTableColumnsSet(env, 'price_history_hourly', null, db),
      getTableColumnsSet(env, 'price_history_daily', null, db)
    ]);
    if (hCols.size === 0 || dCols.size === 0) return false;
    st.rollupTimestampColumnsKnown =
      hCols.has('open_ts') && hCols.has('close_ts') && dCols.has('open_ts') && dCols.has('close_ts');
    return st.rollupTimestampColumnsKnown;
  } catch {
    return false;
  }
}

export async function ensureDatabaseMigrations(env, opts = {}) {
  const db = resolveDbHandle(env, opts?.db || null);
  if (!db) {
    return { ok: false, healthy: false, reason: 'no_db', errors: ['no_db'], addedColumns: [], appliedMigrations: [] };
  }
  const st = getDbSchemaState(db);
  const force = Boolean(opts && opts.force);
  if (!force && st.schemaMigrationsEnsured) {
    return {
      ok: true,
      healthy: true,
      cached: true,
      fastPath: false,
      errors: [],
      addedColumns: [],
      missingTables: [],
      missingColumns: [],
      missingIndexes: [],
      rateLimitSchemaMode: st.rateLimitSchemaMode,
      appliedMigrations: ['001_fix', '002_admin_roles', '003_legacy_columns', '004_schema_reconcile', '005_android_app_auth', '006_price_history_source', '007_price_history_rollups', '008_rollup_timestamps', '009_timeframe_buckets', '010_asset_catalog_and_sources']
    };
  }

  // مسیر سریع (Cold Start Fast-Path): در شروع مجدد محیط اجرایی جدید، فقط با ۱ کوئری PK وضعیت مهاجرت تاییدشده را بررسی کن
  if (!force) {
    try {
      const migRow = await db.prepare(
        "SELECT version, status, details FROM schema_migrations WHERE version = '010_asset_catalog_and_sources' LIMIT 1"
      ).first();
      if (migRow && migRow.status === 'applied' && migRow.details) {
        const parsed = JSON.parse(migRow.details);
        if (parsed && parsed.verified === true && parsed.fingerprint === CURRENT_SCHEMA_FINGERPRINT) {
          if (parsed.rateLimitSchemaMode === 'legacy_altered' || parsed.rateLimitSchemaMode === 'standard') {
            st.rateLimitSchemaMode = parsed.rateLimitSchemaMode;
            lastActiveDbState.rateLimitSchemaMode = parsed.rateLimitSchemaMode;
          }
          st.schemaMigrationsEnsured = true;
          st.priceHistorySrcColumnKnown = true;
          st.rollupTimestampColumnsKnown = true;
          st.adminRolesTableEnsured = true;
          st.appAuthCodesTableEnsured = true;
          lastActiveDbState = st;
          return {
            ok: true,
            healthy: true,
            cached: false,
            fastPath: true,
            errors: [],
            addedColumns: [],
            missingTables: [],
            missingColumns: [],
            missingIndexes: [],
            rateLimitSchemaMode: st.rateLimitSchemaMode,
            appliedMigrations: ['001_fix', '002_admin_roles', '003_legacy_columns', '004_schema_reconcile', '005_android_app_auth', '006_price_history_source', '007_price_history_rollups', '008_rollup_timestamps', '009_timeframe_buckets', '010_asset_catalog_and_sources']
          };
        }
      }
    } catch {
      // اگر جدول schema_migrations هنوز وجود ندارد یا نیاز به بررسی کامل است، ادامه بده
    }
  }

  const now = nowS();
  const errors = [];
  const tableDdls = [
    "CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'applied', details TEXT NOT NULL DEFAULT '{}')",
    'CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, google_sub TEXT UNIQUE, password_hash TEXT, created_at INTEGER NOT NULL DEFAULT 0)',
    'CREATE TABLE IF NOT EXISTS sessions (id_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL DEFAULT 0)',
    'CREATE TABLE IF NOT EXISTS otp_codes (email TEXT NOT NULL, purpose TEXT NOT NULL, code_hash TEXT NOT NULL, payload TEXT, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (email, purpose))',
    'CREATE TABLE IF NOT EXISTS oauth_states (state_hash TEXT PRIMARY KEY, verifier TEXT NOT NULL, expires_at INTEGER NOT NULL)',
    "CREATE TABLE IF NOT EXISTS user_data (user_id TEXT PRIMARY KEY, holdings TEXT NOT NULL DEFAULT '[]', watch TEXT NOT NULL DEFAULT '[]', featured TEXT NOT NULL DEFAULT '[]', settings TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL DEFAULT 0)",
    'CREATE TABLE IF NOT EXISTS alerts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, asset_id TEXT NOT NULL, direction TEXT NOT NULL, price REAL NOT NULL, triggered_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0)',
    "CREATE TABLE IF NOT EXISTS alert_units (alert_id TEXT PRIMARY KEY, currency TEXT NOT NULL DEFAULT 'IRT' CHECK(currency IN ('IRT','USD','USDT')))",
    'CREATE TABLE IF NOT EXISTS alert_delivery (alert_id TEXT PRIMARY KEY, lease_until INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0)',
    "CREATE TABLE IF NOT EXISTS alert_state (alert_id TEXT PRIMARY KEY, version TEXT NOT NULL DEFAULT 'legacy')",
    'CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0)',
    'CREATE TABLE IF NOT EXISTS price_history (asset_id TEXT NOT NULL, t INTEGER NOT NULL, price REAL NOT NULL, PRIMARY KEY (asset_id, t))',
    'CREATE TABLE IF NOT EXISTS price_history_v2 (asset_id TEXT NOT NULL, t INTEGER NOT NULL, price REAL NOT NULL, PRIMARY KEY (asset_id, t))',
    'CREATE TABLE IF NOT EXISTS api_keys (key_hash TEXT PRIMARY KEY, label TEXT, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL DEFAULT 0)',
    'CREATE TABLE IF NOT EXISTS rate_limits (k TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, reset_at INTEGER NOT NULL DEFAULT 0)',
    'CREATE TABLE IF NOT EXISTS mail_deliveries (delivery_id TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0)',
    'CREATE TABLE IF NOT EXISTS admin_roles (user_id TEXT PRIMARY KEY, email TEXT NOT NULL, role TEXT NOT NULL DEFAULT \'secondary_admin\', granted_by TEXT NOT NULL DEFAULT \'\', created_at INTEGER NOT NULL DEFAULT 0)',
    'CREATE TABLE IF NOT EXISTS app_auth_codes (code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, session_id_hash TEXT NOT NULL, token_enc TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL DEFAULT 0, consumed_at INTEGER)',
    "CREATE TABLE IF NOT EXISTS price_history_hourly (asset_id TEXT NOT NULL, bucket_ts INTEGER NOT NULL, price REAL NOT NULL, open_price REAL NOT NULL DEFAULT 0, high_price REAL NOT NULL DEFAULT 0, low_price REAL NOT NULL DEFAULT 0, samples INTEGER NOT NULL DEFAULT 1, src TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0, open_ts INTEGER NOT NULL DEFAULT 0, close_ts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (asset_id, bucket_ts, src))",
    "CREATE TABLE IF NOT EXISTS price_history_4h (asset_id TEXT NOT NULL, bucket_ts INTEGER NOT NULL, price REAL NOT NULL, open_price REAL NOT NULL DEFAULT 0, high_price REAL NOT NULL DEFAULT 0, low_price REAL NOT NULL DEFAULT 0, samples INTEGER NOT NULL DEFAULT 1, src TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0, open_ts INTEGER NOT NULL DEFAULT 0, close_ts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (asset_id, bucket_ts))",
    "CREATE TABLE IF NOT EXISTS price_history_8h (asset_id TEXT NOT NULL, bucket_ts INTEGER NOT NULL, price REAL NOT NULL, open_price REAL NOT NULL DEFAULT 0, high_price REAL NOT NULL DEFAULT 0, low_price REAL NOT NULL DEFAULT 0, samples INTEGER NOT NULL DEFAULT 1, src TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0, open_ts INTEGER NOT NULL DEFAULT 0, close_ts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (asset_id, bucket_ts))",
    "CREATE TABLE IF NOT EXISTS price_history_daily (asset_id TEXT NOT NULL, day_ts INTEGER NOT NULL, price REAL NOT NULL, open_price REAL NOT NULL DEFAULT 0, high_price REAL NOT NULL DEFAULT 0, low_price REAL NOT NULL DEFAULT 0, samples INTEGER NOT NULL DEFAULT 1, src TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0, open_ts INTEGER NOT NULL DEFAULT 0, close_ts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (asset_id, day_ts, src))",
    "CREATE TABLE IF NOT EXISTS price_history_3d (asset_id TEXT NOT NULL, bucket_ts INTEGER NOT NULL, price REAL NOT NULL, open_price REAL NOT NULL DEFAULT 0, high_price REAL NOT NULL DEFAULT 0, low_price REAL NOT NULL DEFAULT 0, samples INTEGER NOT NULL DEFAULT 1, src TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0, open_ts INTEGER NOT NULL DEFAULT 0, close_ts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (asset_id, bucket_ts))",
    'CREATE TABLE IF NOT EXISTS asset_categories (id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name_fa TEXT NOT NULL, name_en TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)',
    "CREATE TABLE IF NOT EXISTS assets (id TEXT PRIMARY KEY, external_id TEXT NOT NULL DEFAULT '', symbol TEXT NOT NULL, name_fa TEXT NOT NULL, name_en TEXT NOT NULL DEFAULT '', category_id TEXT NOT NULL, source_category TEXT NOT NULL DEFAULT '', base_currency TEXT NOT NULL DEFAULT 'IRT', unit TEXT NOT NULL DEFAULT 'unit', unit_size REAL NOT NULL DEFAULT 1, price_status TEXT NOT NULL DEFAULT 'no_price', history_status TEXT NOT NULL DEFAULT 'no_history', is_active INTEGER NOT NULL DEFAULT 1, is_public INTEGER NOT NULL DEFAULT 0, icon TEXT NOT NULL DEFAULT '', needs_review INTEGER NOT NULL DEFAULT 0, primary_source_id TEXT NOT NULL DEFAULT '', last_price REAL, last_price_at INTEGER, last_sync_at INTEGER, meta_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)",
    "CREATE TABLE IF NOT EXISTS api_sources (id TEXT PRIMARY KEY, name TEXT NOT NULL, source_type TEXT NOT NULL DEFAULT 'custom', adapter_key TEXT NOT NULL DEFAULT 'unsupported', base_url TEXT NOT NULL DEFAULT '', endpoint TEXT NOT NULL DEFAULT '', http_method TEXT NOT NULL DEFAULT 'GET', auth_type TEXT NOT NULL DEFAULT 'none', auth_secret_name TEXT NOT NULL DEFAULT '', config_json TEXT NOT NULL DEFAULT '{}', rate_limit_rpm INTEGER NOT NULL DEFAULT 60, priority INTEGER NOT NULL DEFAULT 100, is_enabled INTEGER NOT NULL DEFAULT 1, supported INTEGER NOT NULL DEFAULT 1, status_reason TEXT NOT NULL DEFAULT '', is_custom INTEGER NOT NULL DEFAULT 0, last_request_at INTEGER, last_success_at INTEGER, last_error TEXT NOT NULL DEFAULT '', last_error_at INTEGER, last_ping_ms INTEGER, created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)",
    "CREATE TABLE IF NOT EXISTS asset_api_mappings (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, api_source_id TEXT NOT NULL, external_symbol TEXT NOT NULL DEFAULT '', priority INTEGER NOT NULL DEFAULT 1, is_primary INTEGER NOT NULL DEFAULT 0, is_enabled INTEGER NOT NULL DEFAULT 1, unit TEXT NOT NULL DEFAULT '', currency TEXT NOT NULL DEFAULT '', unit_size REAL NOT NULL DEFAULT 1, config_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0, UNIQUE(asset_id, api_source_id))",
    "CREATE TABLE IF NOT EXISTS source_history_daily (asset_id TEXT NOT NULL, day_ts INTEGER NOT NULL, open_price REAL NOT NULL, high_price REAL NOT NULL, low_price REAL NOT NULL, close_price REAL NOT NULL, volume REAL, ticks INTEGER, source TEXT NOT NULL, upstream_source TEXT NOT NULL DEFAULT '', currency TEXT NOT NULL DEFAULT 'IRT', unit TEXT NOT NULL DEFAULT 'unit', quality TEXT NOT NULL DEFAULT '', date_jalali TEXT NOT NULL DEFAULT '', imported_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (asset_id, day_ts, source))",
    "CREATE TABLE IF NOT EXISTS import_jobs (id TEXT PRIMARY KEY, job_type TEXT NOT NULL, source_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', total_symbols INTEGER NOT NULL DEFAULT 0, completed_symbols INTEGER NOT NULL DEFAULT 0, failed_symbols INTEGER NOT NULL DEFAULT 0, skipped_symbols INTEGER NOT NULL DEFAULT 0, downloaded_rows INTEGER NOT NULL DEFAULT 0, saved_rows INTEGER NOT NULL DEFAULT 0, duplicate_rows INTEGER NOT NULL DEFAULT 0, batch_size INTEGER NOT NULL DEFAULT 250, daily_write_budget INTEGER NOT NULL DEFAULT 25000, writes_used_today INTEGER NOT NULL DEFAULT 0, budget_day TEXT NOT NULL DEFAULT '', current_symbol TEXT NOT NULL DEFAULT '', current_cursor TEXT NOT NULL DEFAULT '', error_summary TEXT NOT NULL DEFAULT '', started_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0, finished_at INTEGER)",
    "CREATE TABLE IF NOT EXISTS import_progress (job_id TEXT NOT NULL, asset_id TEXT NOT NULL, external_symbol TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', expected_rows INTEGER NOT NULL DEFAULT 0, downloaded_rows INTEGER NOT NULL DEFAULT 0, saved_rows INTEGER NOT NULL DEFAULT 0, duplicate_rows INTEGER NOT NULL DEFAULT 0, last_cursor TEXT NOT NULL DEFAULT '', last_ts INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (job_id, asset_id))",
    "CREATE TABLE IF NOT EXISTS sync_status (source_id TEXT NOT NULL, scope TEXT NOT NULL, last_attempt_at INTEGER NOT NULL DEFAULT 0, last_success_at INTEGER NOT NULL DEFAULT 0, last_source_published_at TEXT NOT NULL DEFAULT '', last_etag TEXT NOT NULL DEFAULT '', records_count INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'idle', last_error TEXT NOT NULL DEFAULT '', meta_json TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (source_id, scope))"
  ];

  for (const sql of tableDdls) {
    try {
      await db.prepare(sql).run();
    } catch (err) {
      errors.push(`table_ddl: ${String(err?.message || err)}`);
    }
  }

  const columnMatrix = [
    ['users', [['name', 'TEXT'], ['google_sub', 'TEXT'], ['password_hash', 'TEXT'], ['created_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['sessions', [['created_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['otp_codes', [['payload', 'TEXT'], ['attempts', 'INTEGER NOT NULL DEFAULT 0'], ['created_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['oauth_states', [['verifier', "TEXT NOT NULL DEFAULT ''"], ['expires_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['user_data', [['holdings', "TEXT NOT NULL DEFAULT '[]'"], ['watch', "TEXT NOT NULL DEFAULT '[]'"], ['featured', "TEXT NOT NULL DEFAULT '[]'"], ['settings', "TEXT NOT NULL DEFAULT '{}'"], ['updated_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['alerts', [['user_id', "TEXT NOT NULL DEFAULT ''"], ['asset_id', "TEXT NOT NULL DEFAULT ''"], ['direction', "TEXT NOT NULL DEFAULT 'above'"], ['price', 'REAL NOT NULL DEFAULT 0'], ['triggered_at', 'INTEGER'], ['attempts', 'INTEGER NOT NULL DEFAULT 0'], ['created_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['alert_units', [['currency', "TEXT NOT NULL DEFAULT 'IRT'"]]],
    ['alert_delivery', [['lease_until', 'INTEGER NOT NULL DEFAULT 0'], ['retry_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['alert_state', [['version', "TEXT NOT NULL DEFAULT 'legacy'"]]],
    ['kv', [['v', "TEXT NOT NULL DEFAULT ''"], ['updated_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['price_history', [['price', 'REAL NOT NULL DEFAULT 0']]],
    ['price_history_v2', [['price', 'REAL NOT NULL DEFAULT 0'], ['src', "TEXT NOT NULL DEFAULT ''"]]],
    ['price_history_hourly', [['open_price', 'REAL NOT NULL DEFAULT 0'], ['high_price', 'REAL NOT NULL DEFAULT 0'], ['low_price', 'REAL NOT NULL DEFAULT 0'], ['samples', 'INTEGER NOT NULL DEFAULT 1'], ['src', "TEXT NOT NULL DEFAULT ''"], ['updated_at', 'INTEGER NOT NULL DEFAULT 0'], ['open_ts', 'INTEGER NOT NULL DEFAULT 0'], ['close_ts', 'INTEGER NOT NULL DEFAULT 0']]],
    ['price_history_4h', [['open_price', 'REAL NOT NULL DEFAULT 0'], ['high_price', 'REAL NOT NULL DEFAULT 0'], ['low_price', 'REAL NOT NULL DEFAULT 0'], ['samples', 'INTEGER NOT NULL DEFAULT 1'], ['src', "TEXT NOT NULL DEFAULT ''"], ['updated_at', 'INTEGER NOT NULL DEFAULT 0'], ['open_ts', 'INTEGER NOT NULL DEFAULT 0'], ['close_ts', 'INTEGER NOT NULL DEFAULT 0']]],
    ['price_history_8h', [['open_price', 'REAL NOT NULL DEFAULT 0'], ['high_price', 'REAL NOT NULL DEFAULT 0'], ['low_price', 'REAL NOT NULL DEFAULT 0'], ['samples', 'INTEGER NOT NULL DEFAULT 1'], ['src', "TEXT NOT NULL DEFAULT ''"], ['updated_at', 'INTEGER NOT NULL DEFAULT 0'], ['open_ts', 'INTEGER NOT NULL DEFAULT 0'], ['close_ts', 'INTEGER NOT NULL DEFAULT 0']]],
    ['price_history_daily', [['open_price', 'REAL NOT NULL DEFAULT 0'], ['high_price', 'REAL NOT NULL DEFAULT 0'], ['low_price', 'REAL NOT NULL DEFAULT 0'], ['samples', 'INTEGER NOT NULL DEFAULT 1'], ['src', "TEXT NOT NULL DEFAULT ''"], ['updated_at', 'INTEGER NOT NULL DEFAULT 0'], ['open_ts', 'INTEGER NOT NULL DEFAULT 0'], ['close_ts', 'INTEGER NOT NULL DEFAULT 0']]],
    ['price_history_3d', [['open_price', 'REAL NOT NULL DEFAULT 0'], ['high_price', 'REAL NOT NULL DEFAULT 0'], ['low_price', 'REAL NOT NULL DEFAULT 0'], ['samples', 'INTEGER NOT NULL DEFAULT 1'], ['src', "TEXT NOT NULL DEFAULT ''"], ['updated_at', 'INTEGER NOT NULL DEFAULT 0'], ['open_ts', 'INTEGER NOT NULL DEFAULT 0'], ['close_ts', 'INTEGER NOT NULL DEFAULT 0']]],
    ['api_keys', [['label', 'TEXT'], ['active', 'INTEGER NOT NULL DEFAULT 1'], ['created_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['rate_limits', [['count', 'INTEGER NOT NULL DEFAULT 0'], ['reset_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['mail_deliveries', [['status', "TEXT NOT NULL DEFAULT ''"], ['updated_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['admin_roles', [['email', "TEXT NOT NULL DEFAULT ''"], ['role', "TEXT NOT NULL DEFAULT 'secondary_admin'"], ['granted_by', "TEXT NOT NULL DEFAULT ''"], ['created_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['schema_migrations', [['name', "TEXT NOT NULL DEFAULT ''"], ['applied_at', 'INTEGER NOT NULL DEFAULT 0'], ['status', "TEXT NOT NULL DEFAULT 'applied'"], ['details', "TEXT NOT NULL DEFAULT '{}'"]]],
    ['app_auth_codes', [['user_id', "TEXT NOT NULL DEFAULT ''"], ['session_id_hash', "TEXT NOT NULL DEFAULT ''"], ['token_enc', "TEXT NOT NULL DEFAULT ''"], ['expires_at', 'INTEGER NOT NULL DEFAULT 0'], ['created_at', 'INTEGER NOT NULL DEFAULT 0'], ['consumed_at', 'INTEGER']]],
    ['asset_categories', [['slug', "TEXT NOT NULL DEFAULT ''"], ['name_fa', "TEXT NOT NULL DEFAULT ''"], ['name_en', "TEXT NOT NULL DEFAULT ''"], ['sort_order', 'INTEGER NOT NULL DEFAULT 0'], ['is_active', 'INTEGER NOT NULL DEFAULT 1'], ['created_at', 'INTEGER NOT NULL DEFAULT 0'], ['updated_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['assets', [['external_id', "TEXT NOT NULL DEFAULT ''"], ['symbol', "TEXT NOT NULL DEFAULT ''"], ['name_fa', "TEXT NOT NULL DEFAULT ''"], ['name_en', "TEXT NOT NULL DEFAULT ''"], ['category_id', "TEXT NOT NULL DEFAULT 'other'"], ['source_category', "TEXT NOT NULL DEFAULT ''"], ['base_currency', "TEXT NOT NULL DEFAULT 'IRT'"], ['unit', "TEXT NOT NULL DEFAULT 'unit'"], ['unit_size', 'REAL NOT NULL DEFAULT 1'], ['price_status', "TEXT NOT NULL DEFAULT 'no_price'"], ['history_status', "TEXT NOT NULL DEFAULT 'no_history'"], ['is_active', 'INTEGER NOT NULL DEFAULT 1'], ['is_public', 'INTEGER NOT NULL DEFAULT 0'], ['icon', "TEXT NOT NULL DEFAULT ''"], ['needs_review', 'INTEGER NOT NULL DEFAULT 0'], ['primary_source_id', "TEXT NOT NULL DEFAULT ''"], ['last_price', 'REAL'], ['last_price_at', 'INTEGER'], ['last_sync_at', 'INTEGER'], ['meta_json', "TEXT NOT NULL DEFAULT '{}'"], ['created_at', 'INTEGER NOT NULL DEFAULT 0'], ['updated_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['api_sources', [['name', "TEXT NOT NULL DEFAULT ''"], ['source_type', "TEXT NOT NULL DEFAULT 'custom'"], ['adapter_key', "TEXT NOT NULL DEFAULT 'unsupported'"], ['base_url', "TEXT NOT NULL DEFAULT ''"], ['endpoint', "TEXT NOT NULL DEFAULT ''"], ['http_method', "TEXT NOT NULL DEFAULT 'GET'"], ['auth_type', "TEXT NOT NULL DEFAULT 'none'"], ['auth_secret_name', "TEXT NOT NULL DEFAULT ''"], ['config_json', "TEXT NOT NULL DEFAULT '{}'"], ['rate_limit_rpm', 'INTEGER NOT NULL DEFAULT 60'], ['priority', 'INTEGER NOT NULL DEFAULT 100'], ['is_enabled', 'INTEGER NOT NULL DEFAULT 1'], ['supported', 'INTEGER NOT NULL DEFAULT 1'], ['status_reason', "TEXT NOT NULL DEFAULT ''"], ['is_custom', 'INTEGER NOT NULL DEFAULT 0'], ['last_request_at', 'INTEGER'], ['last_success_at', 'INTEGER'], ['last_error', "TEXT NOT NULL DEFAULT ''"], ['last_error_at', 'INTEGER'], ['last_ping_ms', 'INTEGER'], ['created_at', 'INTEGER NOT NULL DEFAULT 0'], ['updated_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['asset_api_mappings', [['asset_id', "TEXT NOT NULL DEFAULT ''"], ['api_source_id', "TEXT NOT NULL DEFAULT ''"], ['external_symbol', "TEXT NOT NULL DEFAULT ''"], ['priority', 'INTEGER NOT NULL DEFAULT 1'], ['is_primary', 'INTEGER NOT NULL DEFAULT 0'], ['is_enabled', 'INTEGER NOT NULL DEFAULT 1'], ['unit', "TEXT NOT NULL DEFAULT ''"], ['currency', "TEXT NOT NULL DEFAULT ''"], ['unit_size', 'REAL NOT NULL DEFAULT 1'], ['config_json', "TEXT NOT NULL DEFAULT '{}'"], ['created_at', 'INTEGER NOT NULL DEFAULT 0'], ['updated_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['source_history_daily', [['open_price', 'REAL NOT NULL DEFAULT 0'], ['high_price', 'REAL NOT NULL DEFAULT 0'], ['low_price', 'REAL NOT NULL DEFAULT 0'], ['close_price', 'REAL NOT NULL DEFAULT 0'], ['volume', 'REAL'], ['ticks', 'INTEGER'], ['upstream_source', "TEXT NOT NULL DEFAULT ''"], ['currency', "TEXT NOT NULL DEFAULT 'IRT'"], ['unit', "TEXT NOT NULL DEFAULT 'unit'"], ['quality', "TEXT NOT NULL DEFAULT ''"], ['date_jalali', "TEXT NOT NULL DEFAULT ''"], ['imported_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['import_jobs', [['job_type', "TEXT NOT NULL DEFAULT ''"], ['source_id', "TEXT NOT NULL DEFAULT ''"], ['status', "TEXT NOT NULL DEFAULT 'pending'"], ['total_symbols', 'INTEGER NOT NULL DEFAULT 0'], ['completed_symbols', 'INTEGER NOT NULL DEFAULT 0'], ['failed_symbols', 'INTEGER NOT NULL DEFAULT 0'], ['skipped_symbols', 'INTEGER NOT NULL DEFAULT 0'], ['downloaded_rows', 'INTEGER NOT NULL DEFAULT 0'], ['saved_rows', 'INTEGER NOT NULL DEFAULT 0'], ['duplicate_rows', 'INTEGER NOT NULL DEFAULT 0'], ['batch_size', 'INTEGER NOT NULL DEFAULT 250'], ['daily_write_budget', 'INTEGER NOT NULL DEFAULT 25000'], ['writes_used_today', 'INTEGER NOT NULL DEFAULT 0'], ['budget_day', "TEXT NOT NULL DEFAULT ''"], ['current_symbol', "TEXT NOT NULL DEFAULT ''"], ['current_cursor', "TEXT NOT NULL DEFAULT ''"], ['error_summary', "TEXT NOT NULL DEFAULT ''"], ['started_at', 'INTEGER NOT NULL DEFAULT 0'], ['updated_at', 'INTEGER NOT NULL DEFAULT 0'], ['finished_at', 'INTEGER']]],
    ['import_progress', [['external_symbol', "TEXT NOT NULL DEFAULT ''"], ['status', "TEXT NOT NULL DEFAULT 'pending'"], ['expected_rows', 'INTEGER NOT NULL DEFAULT 0'], ['downloaded_rows', 'INTEGER NOT NULL DEFAULT 0'], ['saved_rows', 'INTEGER NOT NULL DEFAULT 0'], ['duplicate_rows', 'INTEGER NOT NULL DEFAULT 0'], ['last_cursor', "TEXT NOT NULL DEFAULT ''"], ['last_ts', 'INTEGER NOT NULL DEFAULT 0'], ['attempts', 'INTEGER NOT NULL DEFAULT 0'], ['last_error', "TEXT NOT NULL DEFAULT ''"], ['updated_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['sync_status', [['last_attempt_at', 'INTEGER NOT NULL DEFAULT 0'], ['last_success_at', 'INTEGER NOT NULL DEFAULT 0'], ['last_source_published_at', "TEXT NOT NULL DEFAULT ''"], ['last_etag', "TEXT NOT NULL DEFAULT ''"], ['records_count', 'INTEGER NOT NULL DEFAULT 0'], ['status', "TEXT NOT NULL DEFAULT 'idle'"], ['last_error', "TEXT NOT NULL DEFAULT ''"], ['meta_json', "TEXT NOT NULL DEFAULT '{}'"], ['updated_at', 'INTEGER NOT NULL DEFAULT 0']]]
  ];

  const addedColumns = [];
  for (const [tbl, specs] of columnMatrix) {
    const newlyAdded = await ensureTableColumns(env, tbl, specs, errors, db);
    addedColumns.push(...newlyAdded);
  }

  if (addedColumns.includes('users.google_sub')) {
    try {
      await db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub) WHERE google_sub IS NOT NULL').run();
    } catch (err) {
      errors.push(`idx_users_google_sub: ${String(err?.message || err)}`);
    }
  }

  const rlCols = await getTableColumnsSet(env, 'rate_limits', errors, db);
  if (rlCols.has('n') || rlCols.has('win')) {
    st.rateLimitSchemaMode = 'legacy_altered';
    lastActiveDbState.rateLimitSchemaMode = 'legacy_altered';
  }

  const indexDdls = [
    'CREATE INDEX IF NOT EXISTS idx_ph2_t ON price_history_v2(t)',
    'CREATE INDEX IF NOT EXISTS idx_phh_bucket ON price_history_hourly(bucket_ts)',
    'CREATE INDEX IF NOT EXISTS idx_ph4h_bucket ON price_history_4h(bucket_ts)',
    'CREATE INDEX IF NOT EXISTS idx_ph8h_bucket ON price_history_8h(bucket_ts)',
    'CREATE INDEX IF NOT EXISTS idx_phd_day ON price_history_daily(day_ts)',
    'CREATE INDEX IF NOT EXISTS idx_ph3d_bucket ON price_history_3d(bucket_ts)',
    'CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)',
    'CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at)',
    'CREATE INDEX IF NOT EXISTS idx_otp_expires ON otp_codes(expires_at)',
    'CREATE INDEX IF NOT EXISTS idx_oauth_expires ON oauth_states(expires_at)',
    'CREATE INDEX IF NOT EXISTS idx_alerts_user ON alerts(user_id)',
    'CREATE INDEX IF NOT EXISTS idx_alerts_active ON alerts(triggered_at)',
    'CREATE INDEX IF NOT EXISTS idx_rate_limits_reset ON rate_limits(reset_at)',
    'CREATE INDEX IF NOT EXISTS idx_admin_roles_email ON admin_roles(email)',
    'CREATE INDEX IF NOT EXISTS idx_app_auth_codes_expires ON app_auth_codes(expires_at)',
    'CREATE INDEX IF NOT EXISTS idx_app_auth_codes_user ON app_auth_codes(user_id)',
    'CREATE INDEX IF NOT EXISTS idx_assets_category ON assets(category_id)',
    'CREATE INDEX IF NOT EXISTS idx_assets_external ON assets(external_id)',
    'CREATE INDEX IF NOT EXISTS idx_assets_symbol ON assets(symbol)',
    'CREATE INDEX IF NOT EXISTS idx_assets_visibility ON assets(is_active, is_public)',
    'CREATE INDEX IF NOT EXISTS idx_api_sources_priority ON api_sources(priority)',
    'CREATE INDEX IF NOT EXISTS idx_aam_asset ON asset_api_mappings(asset_id, priority)',
    'CREATE INDEX IF NOT EXISTS idx_aam_source ON asset_api_mappings(api_source_id)',
    'CREATE INDEX IF NOT EXISTS idx_shd_day ON source_history_daily(day_ts)',
    'CREATE INDEX IF NOT EXISTS idx_shd_asset_src ON source_history_daily(asset_id, source, day_ts)',
    'CREATE INDEX IF NOT EXISTS idx_import_jobs_status ON import_jobs(status, updated_at)',
    'CREATE INDEX IF NOT EXISTS idx_import_progress_status ON import_progress(job_id, status)'
  ];
  for (const sql of indexDdls) {
    try {
      await db.prepare(sql).run();
    } catch (err) {
      errors.push(`index_ddl: ${String(err?.message || err)}`);
    }
  }

  const postStatus = await getDatabaseMigrationStatus(env, db);
  if (Array.isArray(postStatus.errors) && postStatus.errors.length) {
    errors.push(...postStatus.errors);
  }
  const isHealthy = errors.length === 0 && Boolean(postStatus.healthy);
  const migStatusLabel = isHealthy ? 'applied' : 'failed';

  const rateLimitSchemaMode = st.rateLimitSchemaMode;
  const migrationsToRecord = [
    ['001_fix', 'Base tables, alert auxiliary tables, and core indexes', JSON.stringify({ file: '001_fix.sql', verified: isHealthy })],
    ['002_admin_roles', 'Secondary and primary admin RBAC table and email index', JSON.stringify({ file: '002_admin_roles.sql', verified: isHealthy })],
    ['003_legacy_columns', 'Non-destructive legacy column additions for rate_limits, sessions, and alerts', JSON.stringify({ file: '003_legacy_columns.sql', addedColumns, verified: isHealthy })],
    ['004_schema_reconcile', 'Idempotent schema, index, and migration tracking reconciliation', JSON.stringify({
      file: '004_schema_reconcile.sql',
      verified: isHealthy,
      destructive: false
    })],
    ['005_android_app_auth', 'Android OAuth one-time SHA-256 exchange codes table and indexes', JSON.stringify({
      file: '005_android_app_auth.sql',
      verified: isHealthy,
      destructive: false
    })],
    ['006_price_history_source', 'Add source (src) column to price_history_v2 for domestic chart source continuity', JSON.stringify({
      file: '006_price_history_source.sql',
      verified: isHealthy,
      destructive: false
    })],
    ['007_price_history_rollups', 'Add price_history_hourly (1-year) and price_history_daily (permanent) rollup tables and indexes', JSON.stringify({
      file: '007_price_history_rollups.sql',
      verified: isHealthy,
      destructive: false
    })],
    ['008_rollup_timestamps', 'Add open_ts and close_ts columns to price_history_hourly and price_history_daily for chronological OHLC merge accuracy', JSON.stringify({
      file: '008_rollup_timestamps.sql',
      verified: isHealthy,
      destructive: false
    })],
    ['009_timeframe_buckets', 'Add price_history_4h, price_history_8h, and price_history_3d timeframe bucket tables aligned with chart intervals', JSON.stringify({
      file: '009_timeframe_buckets.sql',
      verified: isHealthy,
      destructive: false
    })],
    ['010_asset_catalog_and_sources', 'Add asset_categories, assets, api_sources, asset_api_mappings, source_history_daily, import_jobs, import_progress, and sync_status tables', JSON.stringify({
      file: '010_asset_catalog_and_sources.sql',
      fingerprint: CURRENT_SCHEMA_FINGERPRINT,
      verified: isHealthy,
      addedColumns,
      rateLimitSchemaMode,
      missingTables: postStatus.missingTables,
      missingColumns: postStatus.missingColumns,
      missingIndexes: postStatus.missingIndexes,
      errors,
      destructive: false
    })]
  ];
  for (const [ver, name, details] of migrationsToRecord) {
    try {
      await db.prepare(
        "INSERT INTO schema_migrations(version, name, applied_at, status, details) VALUES(?, ?, ?, ?, ?) ON CONFLICT(version) DO UPDATE SET name=excluded.name, status=excluded.status, details=excluded.details, applied_at=CASE WHEN schema_migrations.applied_at > 0 THEN schema_migrations.applied_at ELSE excluded.applied_at END"
      ).bind(ver, name, now, migStatusLabel, details).run();
    } catch (err) {
      errors.push(`record_migration_${ver}: ${String(err?.message || err)}`);
    }
  }

  const finalOk = errors.length === 0 && isHealthy;
  st.schemaMigrationsEnsured = finalOk;
  if (finalOk) {
    st.priceHistorySrcColumnKnown = true;
    st.rollupTimestampColumnsKnown = true;
    st.adminRolesTableEnsured = true;
    st.appAuthCodesTableEnsured = true;
    lastActiveDbState = st;
  }
  return {
    ok: finalOk,
    healthy: finalOk,
    cached: false,
    fastPath: false,
    errors,
    addedColumns,
    missingTables: postStatus.missingTables,
    missingColumns: postStatus.missingColumns,
    missingIndexes: postStatus.missingIndexes,
    rateLimitSchemaMode,
    appliedMigrations: finalOk ? migrationsToRecord.map((m) => m[0]) : []
  };
}

export async function getDatabaseMigrationStatus(env, dbOverride = null) {
  const db = resolveDbHandle(env, dbOverride);
  if (!db) {
    throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  }
  const requiredTables = Object.keys(REQUIRED_SCHEMA_COLUMNS);
  const requiredIndexes = [
    'idx_ph2_t', 'idx_phh_bucket', 'idx_ph4h_bucket', 'idx_ph8h_bucket', 'idx_phd_day', 'idx_ph3d_bucket',
    'idx_sessions_user', 'idx_sessions_expires', 'idx_otp_expires',
    'idx_oauth_expires', 'idx_alerts_user', 'idx_alerts_active', 'idx_rate_limits_reset',
    'idx_admin_roles_email', 'idx_app_auth_codes_expires', 'idx_app_auth_codes_user',
    'idx_assets_category', 'idx_assets_external', 'idx_assets_symbol', 'idx_assets_visibility',
    'idx_api_sources_priority', 'idx_aam_asset', 'idx_aam_source',
    'idx_shd_day', 'idx_shd_asset_src', 'idx_import_jobs_status', 'idx_import_progress_status'
  ];

  const errors = [];
  let masterRows = [];
  try {
    const res = await db.prepare("SELECT type, name, tbl_name FROM sqlite_master WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
    masterRows = res?.results || [];
  } catch (err) {
    errors.push(`sqlite_master: ${String(err?.message || err)}`);
  }

  const existingTables = new Set(masterRows.filter((r) => r.type === 'table').map((r) => r.name));
  const existingIndexes = new Set(masterRows.filter((r) => r.type === 'index').map((r) => r.name));
  const missingTables = requiredTables.filter((t) => !existingTables.has(t));
  const missingIndexes = requiredIndexes.filter((idx) => !existingIndexes.has(idx));

  const tableColumns = {};
  const missingColumns = [];
  for (const tbl of requiredTables) {
    const reqCols = REQUIRED_SCHEMA_COLUMNS[tbl] || [];
    if (!existingTables.has(tbl)) {
      tableColumns[tbl] = [];
      for (const rc of reqCols) {
        missingColumns.push(`${tbl}.${rc}`);
      }
      continue;
    }
    const colsSet = await getTableColumnsSet(env, tbl, errors, db);
    tableColumns[tbl] = [...colsSet];
    for (const rc of reqCols) {
      if (!colsSet.has(rc.toLowerCase())) {
        missingColumns.push(`${tbl}.${rc}`);
      }
    }
  }

  const rateLimitsColumns = tableColumns.rate_limits || [];
  const adminRolesColumns = tableColumns.admin_roles || [];
  const st = getDbSchemaState(db);
  if (rateLimitsColumns.includes('n') || rateLimitsColumns.includes('win')) {
    st.rateLimitSchemaMode = 'legacy_altered';
    lastActiveDbState.rateLimitSchemaMode = 'legacy_altered';
  }

  let migrations = [];
  if (existingTables.has('schema_migrations')) {
    try {
      const mRes = await db.prepare('SELECT version, name, applied_at, status, details FROM schema_migrations ORDER BY version ASC').all();
      migrations = mRes?.results || [];
    } catch (err) {
      errors.push(`schema_migrations_read: ${String(err?.message || err)}`);
    }
  }

  const healthy =
    errors.length === 0 &&
    missingTables.length === 0 &&
    missingColumns.length === 0 &&
    missingIndexes.length === 0 &&
    rateLimitsColumns.includes('count') &&
    rateLimitsColumns.includes('reset_at');

  return {
    ok: errors.length === 0,
    healthy,
    errors,
    missingTables,
    missingColumns,
    missingIndexes,
    tableColumns,
    rateLimitsColumns,
    adminRolesColumns,
    rateLimitSchemaMode: st.rateLimitSchemaMode,
    migrations
  };
}
