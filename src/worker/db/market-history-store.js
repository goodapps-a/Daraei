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
  getTursoMarketConfigFromEnv,
  validateTursoMarketConfig,
  isGuaranteedPreConnectError,
  isWriteSql
} from './turso-market-db.js';
import { createMirrorFailureLedger } from './market-history-sync.js';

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

const NON_FALLBACK_INPUT_CODES = new Set([
  'TURSO_BIND_ERROR',
  'TURSO_INVALID_SQL',
  'TURSO_INVALID_BATCH',
  'TURSO_UNSUPPORTED_OPERATION'
]);

const REMOTE_SQL_ERROR_CODES = new Set([
  'TURSO_PIPELINE_ERROR',
  'TURSO_BATCH_STEP_ERROR'
]);

const PRE_EXECUTION_CONFIG_CODES = new Set([
  'TURSO_CONFIG_ERROR',
  'TURSO_NOT_CONFIGURED'
]);

export function isWriteSqlStatement(sql) {
  return isWriteSql(sql);
}

/**
 * Determines whether a failed Turso operation may safely fall back to D1.
 *
 * Rules:
 * - Caller/SQL/input bugs and remote SQL/constraint errors (including HTTP 400/422)
 *   NEVER fall back (read or write).
 * - Verified pre-execution failures (config errors, verified pre-connect socket errors
 *   such as ECONNREFUSED/ENOTFOUND/EAI_AGAIN) may safely fall back.
 * - HTTP error status responses (401, 403, 404, 405, 408, 413, 415, 429, 5xx, etc.)
 *   are treated conservatively as ambiguous because Hrana v2 over HTTP does not guarantee
 *   pre-execution rejection across arbitrary proxies/gateways.
 * - `error.retryable` alone NEVER authorizes retrying a write operation on D1.
 * - Ambiguous failures (timeouts, response-body errors, invalid JSON/envelope,
 *   incomplete batch, HTTP error statuses, unverified network errors, unknown errors):
 *   ALLOWED for side-effect-free reads, BLOCKED for writes to prevent duplicate/divergent writes.
 */
export function classifyTursoFallbackEligibility(error, { isWrite = false } = {}) {
  const code = error && typeof error === 'object' && typeof error.code === 'string' ? error.code : '';
  const executionState =
    error && typeof error === 'object' && typeof error.executionState === 'string'
      ? error.executionState
      : null;

  if (NON_FALLBACK_INPUT_CODES.has(code)) {
    return { allow: false, reason: 'client_input_error', executionState: executionState || 'not_executed' };
  }

  if (REMOTE_SQL_ERROR_CODES.has(code) || executionState === 'failed_remote') {
    return { allow: false, reason: 'remote_sql_or_protocol_error', executionState: 'failed_remote' };
  }

  if (PRE_EXECUTION_CONFIG_CODES.has(code)) {
    return { allow: true, reason: 'pre_execution_config_error', executionState: 'not_executed' };
  }

  if (executionState === 'not_executed' || isGuaranteedPreConnectError(error)) {
    return { allow: true, reason: 'pre_execution_connection_or_http_error', executionState: 'not_executed' };
  }

  // Anything else is treated conservatively as ambiguous execution outcome.
  if (isWrite) {
    return { allow: false, reason: 'ambiguous_write_outcome', executionState: 'ambiguous' };
  }

  return { allow: true, reason: 'safe_read_fallback', executionState: 'ambiguous' };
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

function createDualWriteDb({ primaryDb, secondaryDb, onMirrorError = null, mirrorLedger = null }) {
  const ledgerState = {
    configured: Boolean(mirrorLedger && typeof mirrorLedger.recordFailure === 'function'),
    status: mirrorLedger && typeof mirrorLedger.recordFailure === 'function' ? 'configured' : 'disabled',
    usable: Boolean(mirrorLedger && typeof mirrorLedger.recordFailure === 'function'),
    lastRecordOkAt: null,
    lastRecordFailAt: null,
    lastRecordError: null,
    recordedCount: 0,
    failedCount: 0
  };

  function getLedgerHealth() {
    const inner = typeof mirrorLedger?.getHealth === 'function' ? mirrorLedger.getHealth() : null;
    return {
      configured: ledgerState.configured,
      usable: inner ? Boolean(inner.usable) : ledgerState.usable,
      status: inner?.status || ledgerState.status,
      recordedCount: inner ? Number(inner.totalRecorded || 0) : ledgerState.recordedCount,
      failedCount: inner ? Number(inner.totalFailed || 0) : ledgerState.failedCount,
      lastSuccessAt: inner?.lastSuccessAt ?? ledgerState.lastRecordOkAt,
      lastFailureAt: inner?.lastFailureAt ?? ledgerState.lastRecordFailAt,
      lastError: inner?.lastError ?? ledgerState.lastRecordError
    };
  }

  async function reportMirrorError(payload) {
    safeNotify(onMirrorError, payload);
    if (mirrorLedger && typeof mirrorLedger.recordFailure === 'function') {
      try {
        const res = await mirrorLedger.recordFailure(payload);
        if (res && res.recorded) {
          ledgerState.status = 'healthy';
          ledgerState.usable = true;
          ledgerState.lastRecordOkAt = Date.now();
          ledgerState.recordedCount += 1;
        } else {
          ledgerState.status = 'degraded';
          ledgerState.usable = false;
          ledgerState.lastRecordFailAt = Date.now();
          ledgerState.failedCount += 1;
          ledgerState.lastRecordError = String(res?.error || res?.reason || 'ledger_record_rejected').slice(0, 160);
        }
      } catch (err) {
        ledgerState.status = 'degraded';
        ledgerState.usable = false;
        ledgerState.lastRecordFailAt = Date.now();
        ledgerState.failedCount += 1;
        ledgerState.lastRecordError = String(err?.message || err || 'ledger_exception').slice(0, 160);
      }
    }
  }

  function makeStmt(sql, params = []) {
    return {
      __isCompositeStmt: true,
      sql,
      params: params.slice(),
      bind(...args) {
        return makeStmt(sql, args);
      },
      async all() {
        const primaryRes = await bindRaw(primaryDb, sql, params).all();
        if (isWriteSqlStatement(sql) && secondaryDb) {
          try {
            await bindRaw(secondaryDb, sql, params).run();
          } catch (error) {
            await reportMirrorError({ op: 'all', sql, params: params.slice(), error });
          }
        }
        return primaryRes;
      },
      async first(colName) {
        const primaryRes = await bindRaw(primaryDb, sql, params).first(colName);
        if (isWriteSqlStatement(sql) && secondaryDb) {
          try {
            await bindRaw(secondaryDb, sql, params).run();
          } catch (error) {
            await reportMirrorError({ op: 'first', sql, params: params.slice(), error });
          }
        }
        return primaryRes;
      },
      async run() {
        const primaryRes = await bindRaw(primaryDb, sql, params).run();
        if (isWriteSqlStatement(sql) && secondaryDb) {
          try {
            await bindRaw(secondaryDb, sql, params).run();
          } catch (error) {
            await reportMirrorError({ op: 'run', sql, params: params.slice(), error });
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
        if (typeof secondaryDb.batch !== 'function') {
          await reportMirrorError({
            op: 'batch',
            count: statements.length,
            sqls: statements.map((st) => st.sql),
            paramsList: statements.map((st) => (Array.isArray(st.params) ? st.params.slice() : [])),
            error: new TursoDatabaseError('متد batch روی دیتابیس مقصد (Turso) در دسترس نیست.', {
              code: 'TURSO_UNSUPPORTED_OPERATION',
              stage: 'batch',
              executionState: 'not_executed'
            })
          });
        } else {
          // Mirror the entire batch in original order so dependencies and transaction atomicity
          // between reads/writes inside the batch are preserved faithfully on Turso.
          try {
            const secondaryStmts = statements.map((st) => bindRaw(secondaryDb, st.sql, st.params || []));
            await secondaryDb.batch(secondaryStmts);
          } catch (error) {
            await reportMirrorError({
              op: 'batch',
              count: statements.length,
              sqls: statements.map((st) => st.sql),
              paramsList: statements.map((st) => (Array.isArray(st.params) ? st.params.slice() : [])),
              error
            });
          }
        }
      }
      return primaryRes;
    },
    async exec(sql) {
      if (typeof primaryDb.exec !== 'function') {
        throw new TursoDatabaseError('متد exec روی دیتابیس اصلی در دسترس نیست.', {
          code: 'TURSO_UNSUPPORTED_OPERATION',
          stage: 'exec',
          executionState: 'not_executed'
        });
      }
      const primaryRes = await primaryDb.exec(sql);
      if (isWriteSqlStatement(sql) && secondaryDb) {
        if (typeof secondaryDb.exec !== 'function') {
          await reportMirrorError({
            op: 'exec',
            sql,
            error: new TursoDatabaseError('متد exec روی دیتابیس مقصد (Turso) در دسترس نیست.', {
              code: 'TURSO_UNSUPPORTED_OPERATION',
              stage: 'exec',
              executionState: 'not_executed'
            })
          });
        } else {
          try {
            await secondaryDb.exec(sql);
          } catch (error) {
            await reportMirrorError({ op: 'exec', sql, error });
          }
        }
      }
      return primaryRes;
    },
    __getLedgerHealth: getLedgerHealth
  };
}

function createPrimaryWithFallbackDb({ primaryDb, fallbackDb, onFallback = null, onFallbackBlocked = null }) {
  async function runWithSafeFallback({ op, sql = undefined, count = undefined, isWrite, execPrimary, execFallback }) {
    try {
      return await execPrimary();
    } catch (error) {
      if (!fallbackDb) throw error;
      const decision = classifyTursoFallbackEligibility(error, { isWrite });
      if (!decision.allow) {
        safeNotify(onFallbackBlocked, {
          op,
          ...(sql !== undefined ? { sql } : {}),
          ...(count !== undefined ? { count } : {}),
          isWrite,
          reason: decision.reason,
          executionState: decision.executionState,
          error
        });
        throw error;
      }
      safeNotify(onFallback, {
        op,
        ...(sql !== undefined ? { sql } : {}),
        ...(count !== undefined ? { count } : {}),
        isWrite,
        reason: decision.reason,
        executionState: decision.executionState,
        error
      });
      return execFallback();
    }
  }

  function makeStmt(sql, params = []) {
    return {
      __isCompositeStmt: true,
      sql,
      params: params.slice(),
      bind(...args) {
        return makeStmt(sql, args);
      },
      async all() {
        return runWithSafeFallback({
          op: 'all',
          sql,
          isWrite: isWriteSqlStatement(sql),
          execPrimary: () => bindRaw(primaryDb, sql, params).all(),
          execFallback: () => bindRaw(fallbackDb, sql, params).all()
        });
      },
      async first(colName) {
        return runWithSafeFallback({
          op: 'first',
          sql,
          isWrite: isWriteSqlStatement(sql),
          execPrimary: () => bindRaw(primaryDb, sql, params).first(colName),
          execFallback: () => bindRaw(fallbackDb, sql, params).first(colName)
        });
      },
      async run() {
        return runWithSafeFallback({
          op: 'run',
          sql,
          isWrite: isWriteSqlStatement(sql),
          execPrimary: () => bindRaw(primaryDb, sql, params).run(),
          execFallback: () => bindRaw(fallbackDb, sql, params).run()
        });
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
      const hasWrites = statements.some((st) => isWriteSqlStatement(st.sql));
      const primaryStmts = statements.map((st) => bindRaw(primaryDb, st.sql, st.params || []));
      return runWithSafeFallback({
        op: 'batch',
        count: statements.length,
        isWrite: hasWrites,
        execPrimary: () => primaryDb.batch(primaryStmts),
        execFallback: () => {
          const fallbackStmts = statements.map((st) => bindRaw(fallbackDb, st.sql, st.params || []));
          return fallbackDb.batch(fallbackStmts);
        }
      });
    },
    async exec(sql) {
      return runWithSafeFallback({
        op: 'exec',
        sql,
        isWrite: isWriteSqlStatement(sql),
        execPrimary: () => {
          if (typeof primaryDb.exec !== 'function') {
            throw new TursoDatabaseError('متد exec روی دیتابیس اصلی در دسترس نیست.', {
              code: 'TURSO_UNSUPPORTED_OPERATION',
              stage: 'exec',
              executionState: 'not_executed'
            });
          }
          return primaryDb.exec(sql);
        },
        execFallback: () => {
          if (typeof fallbackDb.exec !== 'function') {
            throw new TursoDatabaseError('متد exec روی دیتابیس جایگزین در دسترس نیست.', {
              code: 'TURSO_UNSUPPORTED_OPERATION',
              stage: 'exec',
              executionState: 'not_executed'
            });
          }
          return fallbackDb.exec(sql);
        }
      });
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
      tursoStatus: 'disabled_d1_mode',
      tursoDisabledReason: invalidMode ? `invalid_mode:${configuredMode}` : 'mode_is_d1',
      configError: null,
      degradedToD1: false,
      connectionVerified: false,
      usesTurso: false,
      mirrorLedger: null,
      ledgerActive: false,
      ledgerStatus: 'disabled',
      getLedgerHealth() {
        return {
          configured: false,
          usable: false,
          status: 'disabled',
          recordedCount: 0,
          failedCount: 0,
          lastSuccessAt: null,
          lastFailureAt: null,
          lastError: null
        };
      },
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
  let tursoStatus = tursoDb ? 'injected' : 'missing_config';
  let tursoDisabledReason = null;
  let configError = null;

  if (!tursoDb) {
    const validation = validateTursoMarketConfig(env, {
      url: opts.url,
      authToken: opts.authToken,
      timeoutMs: opts.timeoutMs,
      allowInsecureHttp: opts.allowInsecureHttp
    });
    tursoConfigured = validation.configured;
    tursoStatus = validation.status;
    tursoDisabledReason = validation.reason;
    configError = validation.error;

    if (validation.configured) {
      try {
        tursoDb = createTursoMarketDbFromEnv(env, {
          url: opts.url,
          authToken: opts.authToken,
          fetchImpl: opts.fetchImpl ?? null,
          timeoutMs: opts.timeoutMs,
          allowInsecureHttp: opts.allowInsecureHttp,
          unsafeIntMode: opts.unsafeIntMode
        });
        tursoStatus = tursoDb ? 'ready' : 'missing_config';
        if (!tursoDb && !tursoDisabledReason) {
          tursoDisabledReason = 'client_not_created';
        }
      } catch (err) {
        tursoDb = null;
        tursoConfigured = false;
        tursoStatus = 'invalid_config';
        configError = err instanceof TursoDatabaseError
          ? err
          : new TursoDatabaseError('ساخت کلاینت Turso ناموفق بود.', {
              code: 'TURSO_CONFIG_ERROR',
              stage: 'config',
              executionState: 'not_executed',
              cause: err
            });
        tursoDisabledReason = configError.code || 'TURSO_CONFIG_ERROR';
      }
    }
  }

  const mirrorLedger =
    opts.mirrorLedger ||
    (mode === 'dual' && opts.persistMirrorFailures && opsDb
      ? createMirrorFailureLedger(opsDb)
      : null);

  let historyDb = null;
  let degradedToD1 = false;

  if (mode === 'turso') {
    if (!tursoDb) {
      if (configError) {
        throw configError;
      }
      throw new TursoDatabaseError(
        'حالت دیتابیس تاریخچه روی "turso" تنظیم شده است اما اطلاعات اتصال Turso موجود نیست.',
        {
          code: 'TURSO_NOT_CONFIGURED',
          stage: 'store',
          executionState: 'not_executed'
        }
      );
    }
    historyDb = tursoDb;
  } else if (mode === 'turso_primary_d1_fallback') {
    if (tursoDb) {
      historyDb = createPrimaryWithFallbackDb({
        primaryDb: tursoDb,
        fallbackDb: opsDb,
        onFallback: opts.onFallback || null,
        onFallbackBlocked: opts.onFallbackBlocked || null
      });
    } else {
      historyDb = opsDb;
      degradedToD1 = true;
      safeNotify(opts.onConfigError, {
        mode,
        tursoStatus,
        reason: tursoDisabledReason || 'missing_config',
        error: configError
      });
    }
  } else if (mode === 'dual') {
    if (opsDb && tursoDb) {
      historyDb = createDualWriteDb({
        primaryDb: opsDb,
        secondaryDb: tursoDb,
        onMirrorError: opts.onMirrorError || null,
        mirrorLedger
      });
    } else {
      historyDb = opsDb;
      degradedToD1 = true;
      safeNotify(opts.onConfigError, {
        mode,
        tursoStatus,
        reason: tursoDisabledReason || 'missing_config',
        error: configError
      });
    }
  }

  const defaultLedgerHealth = () => ({
    configured: Boolean(mirrorLedger && typeof mirrorLedger.recordFailure === 'function'),
    usable: Boolean(mirrorLedger && typeof mirrorLedger.recordFailure === 'function' && opsDb),
    status:
      mirrorLedger && typeof mirrorLedger.recordFailure === 'function'
        ? (opsDb ? 'configured' : 'unavailable')
        : 'disabled',
    recordedCount: 0,
    failedCount: 0,
    lastSuccessAt: null,
    lastFailureAt: null,
    lastError: null
  });
  const getLedgerHealthFn =
    historyDb && typeof historyDb.__getLedgerHealth === 'function'
      ? historyDb.__getLedgerHealth
      : (typeof mirrorLedger?.getHealth === 'function' ? mirrorLedger.getHealth : defaultLedgerHealth);
  const initialLedgerHealth = getLedgerHealthFn();

  return {
    mode,
    configuredMode,
    invalidMode,
    opsDb,
    historyDb,
    tursoDb,
    tursoConfigured,
    tursoStatus,
    tursoDisabledReason,
    configError,
    degradedToD1,
    connectionVerified: false,
    usesTurso: Boolean(tursoDb),
    mirrorLedger,
    ledgerActive: Boolean(mode === 'dual' && tursoDb && opsDb && mirrorLedger && typeof mirrorLedger.recordFailure === 'function' && initialLedgerHealth.usable),
    get ledgerStatus() {
      return getLedgerHealthFn().status;
    },
    getLedgerHealth: getLedgerHealthFn,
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
  const store = createMarketHistoryStore(env, {
    ...opts,
    persistMirrorFailures: opts.persistMirrorFailures ?? true
  });
  return {
    mode: store.mode,
    opsDb: store.opsDb,
    historyDb: store.historyDb,
    tursoConfigured: store.tursoConfigured,
    usesTurso: store.usesTurso,
    ledgerActive: store.ledgerActive,
    ledgerStatus: store.ledgerStatus,
    boundary: IMPORTER_DB_BOUNDARY
  };
}
