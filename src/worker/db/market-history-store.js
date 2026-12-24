// Market history database selection & isolation layer (opsDb vs historyDb).
//
// Supported MARKET_HISTORY_DB_MODE values:
// - 'd1' (DEFAULT): All market history reads and writes stay exclusively on D1 (env.DB).
//   No Turso credentials are read or required, and zero network requests are sent to Turso.
// - 'dual': Reads come from D1 (authoritative during migration); writes go to D1 first
//   and are best-effort mirrored to Turso (mirror errors are reported via callback without failing D1).
// - 'turso_primary_d1_fallback': Reads and writes try Turso first and fall back to D1 on failure.
// - 'turso': All market history reads and writes go exclusively to Turso (throws if unconfigured).
//
// Phase 1 Note: Default mode is always 'd1'. No existing Worker route, cron, spark, bundle,
// or importer code path is switched to Turso in this phase.

import {
  TursoDatabaseError,
  createTursoMarketDbFromEnv,
  getTursoMarketConfigFromEnv
} from './turso-market-db.js';

export const DEFAULT_MARKET_HISTORY_DB_MODE = 'd1';

export const MARKET_HISTORY_DB_MODES = Object.freeze([
  'd1',
  'dual',
  'turso_primary_d1_fallback',
  'turso'
]);

const VALID_MODE_SET = new Set(MARKET_HISTORY_DB_MODES);

// Seven active market history tables slated for Turso (malet-market-history)
export const MARKET_HISTORY_TABLES = Object.freeze([
  'price_history_v2',
  'price_history_hourly',
  'price_history_4h',
  'price_history_8h',
  'price_history_daily',
  'price_history_3d',
  'source_history_daily'
]);

// Legacy table retained in D1 schema reconciliation; no active Worker reads/writes
export const LEGACY_MARKET_HISTORY_TABLES = Object.freeze([
  'price_history'
]);

// Operational tables that MUST always remain on D1 (opsDb), including importer job metadata
export const OPS_D1_TABLES = Object.freeze([
  'users',
  'sessions',
  'otp_codes',
  'oauth_states',
  'user_data',
  'alerts',
  'alert_units',
  'alert_delivery',
  'alert_state',
  'kv',
  'api_keys',
  'rate_limits',
  'mail_deliveries',
  'admin_roles',
  'schema_migrations',
  'app_auth_codes',
  'asset_categories',
  'assets',
  'api_sources',
  'asset_api_mappings',
  'import_jobs',
  'import_progress',
  'sync_status'
]);

// Explicit table separation guide for future importer.js refactor (no behavior change in Phase 1)
export const IMPORTER_DB_BOUNDARY = Object.freeze({
  historyDbTables: Object.freeze(['source_history_daily', 'price_history_daily']),
  opsDbTables: Object.freeze(['assets', 'import_jobs', 'import_progress', 'sync_status'])
});

const HISTORY_TABLE_SET = new Set(MARKET_HISTORY_TABLES);
const LEGACY_HISTORY_TABLE_SET = new Set(LEGACY_MARKET_HISTORY_TABLES);
const OPS_TABLE_SET = new Set(OPS_D1_TABLES);

export function classifyTableDomain(tableName) {
  const clean = String(tableName || '').trim().toLowerCase();
  if (HISTORY_TABLE_SET.has(clean)) return 'history';
  if (LEGACY_HISTORY_TABLE_SET.has(clean)) return 'legacy_history';
  if (OPS_TABLE_SET.has(clean)) return 'ops';
  return 'unknown';
}

export function resolveMarketHistoryMode(env, explicitMode = undefined) {
  const raw = explicitMode !== undefined ? explicitMode : env?.MARKET_HISTORY_DB_MODE;
  const normalized = String(raw ?? '').trim().toLowerCase();
  if (!normalized) {
    return { mode: DEFAULT_MARKET_HISTORY_DB_MODE, configuredMode: '', invalidMode: false };
  }
  if (VALID_MODE_SET.has(normalized)) {
    return { mode: normalized, configuredMode: normalized, invalidMode: false };
  }
  // Fail-safe to D1 on unrecognized mode values so a typo never disrupts live history traffic.
  return { mode: DEFAULT_MARKET_HISTORY_DB_MODE, configuredMode: normalized, invalidMode: true };
}

export function getMarketHistoryDbMode(env) {
  return resolveMarketHistoryMode(env).mode;
}

export function isWriteSqlStatement(sql) {
  return !/^\s*(?:SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(String(sql || ''));
}

function bindRaw(db, sql, params) {
  const base = db.prepare(sql);
  return params.length > 0 ? base.bind(...params) : base;
}

function safeNotify(callback, payload) {
  if (typeof callback === 'function') {
    try {
      callback(payload);
    } catch {}
  }
}

function createDualWriteDb({ primaryDb, secondaryDb, onMirrorError = null }) {
  function makeStmt(sql, params = []) {
    return {
      __isCompositeStmt: true,
      sql,
      params: params.slice(),
      bind(...args) {
        return makeStmt(sql, args);
      },
      async all() {
        return bindRaw(primaryDb, sql, params).all();
      },
      async first(colName) {
        return bindRaw(primaryDb, sql, params).first(colName);
      },
      async run() {
        const primaryRes = await bindRaw(primaryDb, sql, params).run();
        if (secondaryDb) {
          try {
            await bindRaw(secondaryDb, sql, params).run();
          } catch (error) {
            safeNotify(onMirrorError, { op: 'run', sql, error });
          }
        }
        return primaryRes;
      }
    };
  }

  return {
    dialect: 'dual-d1-primary-turso-mirror',
    prepare(sql) {
      return makeStmt(sql, []);
    },
    async batch(statements) {
      if (!Array.isArray(statements) || statements.length === 0) return [];
      const primaryStmts = statements.map((st) => bindRaw(primaryDb, st.sql, st.params || []));
      const primaryRes = await primaryDb.batch(primaryStmts);
      const hasWrites = statements.some((st) => isWriteSqlStatement(st.sql));
      if (hasWrites && secondaryDb) {
        try {
          const secondaryStmts = statements.map((st) => bindRaw(secondaryDb, st.sql, st.params || []));
          await secondaryDb.batch(secondaryStmts);
        } catch (error) {
          safeNotify(onMirrorError, { op: 'batch', count: statements.length, error });
        }
      }
      return primaryRes;
    }
  };
}

function createPrimaryWithFallbackDb({ primaryDb, fallbackDb, onFallback = null }) {
  function makeStmt(sql, params = []) {
    return {
      __isCompositeStmt: true,
      sql,
      params: params.slice(),
      bind(...args) {
        return makeStmt(sql, args);
      },
      async all() {
        try {
          return await bindRaw(primaryDb, sql, params).all();
        } catch (error) {
          if (!fallbackDb) throw error;
          safeNotify(onFallback, { op: 'all', sql, error });
          return bindRaw(fallbackDb, sql, params).all();
        }
      },
      async first(colName) {
        try {
          return await bindRaw(primaryDb, sql, params).first(colName);
        } catch (error) {
          if (!fallbackDb) throw error;
          safeNotify(onFallback, { op: 'first', sql, error });
          return bindRaw(fallbackDb, sql, params).first(colName);
        }
      },
      async run() {
        try {
          return await bindRaw(primaryDb, sql, params).run();
        } catch (error) {
          if (!fallbackDb) throw error;
          safeNotify(onFallback, { op: 'run', sql, error });
          return bindRaw(fallbackDb, sql, params).run();
        }
      }
    };
  }

  return {
    dialect: 'turso-primary-d1-fallback',
    prepare(sql) {
      return makeStmt(sql, []);
    },
    async batch(statements) {
      if (!Array.isArray(statements) || statements.length === 0) return [];
      const primaryStmts = statements.map((st) => bindRaw(primaryDb, st.sql, st.params || []));
      try {
        return await primaryDb.batch(primaryStmts);
      } catch (error) {
        if (!fallbackDb) throw error;
        safeNotify(onFallback, { op: 'batch', count: statements.length, error });
        const fallbackStmts = statements.map((st) => bindRaw(fallbackDb, st.sql, st.params || []));
        return fallbackDb.batch(fallbackStmts);
      }
    }
  };
}

/**
 * Resolves separated operational (opsDb) and market history (historyDb) handles.
 * In default 'd1' mode, Turso config is never instantiated and zero network calls can happen.
 */
export function createMarketHistoryStore(env, opts = {}) {
  const { mode, configuredMode, invalidMode } = resolveMarketHistoryMode(env, opts.mode);
  const opsDb = opts.opsDb !== undefined ? opts.opsDb : (env?.DB || null);

  // Strict Phase 1 safeguard: in 'd1' mode never touch Turso credentials or construct a client.
  if (mode === 'd1') {
    return {
      mode,
      configuredMode,
      invalidMode,
      opsDb,
      historyDb: opsDb,
      tursoDb: null,
      tursoConfigured: false,
      usesTurso: false,
      resolveDbForTable(tableName) {
        return classifyTableDomain(tableName) === 'history' ? opsDb : opsDb;
      },
      getDbSplit() {
        return { opsDb, historyDb: opsDb };
      }
    };
  }

  let tursoDb = opts.tursoDb || null;
  let tursoConfigured = Boolean(tursoDb);
  if (!tursoDb) {
    const cfg = getTursoMarketConfigFromEnv(env);
    tursoConfigured = cfg.configured;
    if (cfg.configured) {
      tursoDb = createTursoMarketDbFromEnv(env, {
        fetchImpl: opts.fetchImpl ?? null,
        timeoutMs: opts.timeoutMs,
        allowInsecureHttp: opts.allowInsecureHttp,
        unsafeIntMode: opts.unsafeIntMode
      });
    }
  }

  let historyDb = null;
  if (mode === 'turso') {
    if (!tursoDb) {
      throw new TursoDatabaseError(
        'حالت دیتابیس تاریخچه روی "turso" تنظیم شده است اما اطلاعات اتصال Turso موجود نیست.',
        { code: 'TURSO_NOT_CONFIGURED', stage: 'store' }
      );
    }
    historyDb = tursoDb;
  } else if (mode === 'turso_primary_d1_fallback') {
    if (tursoDb) {
      historyDb = createPrimaryWithFallbackDb({
        primaryDb: tursoDb,
        fallbackDb: opsDb,
        onFallback: opts.onFallback || null
      });
    } else {
      historyDb = opsDb;
    }
  } else if (mode === 'dual') {
    if (opsDb && tursoDb) {
      historyDb = createDualWriteDb({
        primaryDb: opsDb,
        secondaryDb: tursoDb,
        onMirrorError: opts.onMirrorError || null
      });
    } else {
      historyDb = opsDb;
    }
  }

  return {
    mode,
    configuredMode,
    invalidMode,
    opsDb,
    historyDb,
    tursoDb,
    tursoConfigured,
    usesTurso: Boolean(tursoDb),
    resolveDbForTable(tableName) {
      return classifyTableDomain(tableName) === 'history' ? historyDb : opsDb;
    },
    getDbSplit() {
      return { opsDb, historyDb };
    }
  };
}

/**
 * Convenience helper for future split of opsDb (assets.history_status, import_jobs, import_progress)
 * and historyDb (source_history_daily, price_history_daily) in src/shared/catalog/importer.js.
 */
export function resolveHistoryAndOpsDbs(env, opts = {}) {
  const store = createMarketHistoryStore(env, opts);
  return {
    mode: store.mode,
    opsDb: store.opsDb,
    historyDb: store.historyDb,
    tursoConfigured: store.tursoConfigured,
    usesTurso: store.usesTurso,
    boundary: IMPORTER_DB_BOUNDARY
  };
}
