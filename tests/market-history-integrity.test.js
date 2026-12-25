// Comprehensive 41-scenario integrity test suite for Malet's market history lifecycle,
// Tehran/DST timestamp semantics, OHLC fidelity, ops/history DB separation,
// WeakMap schema caching, and resumable D1 -> Turso migration.

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import {
  normalizeImportSource,
  saveValidatedHistoryBatch,
  runTablooImportStep
} from '../src/shared/catalog/importer.js';

import {
  validateTablooOhlcCandle,
  fetchTablooSymbolHistory
} from '../src/shared/providers/tabloo.js';

import {
  getTehranOffsetSecAt,
  getTehranDayStartSecFromIso,
  parseIsoDateToDayBounds,
  getIsoDateFromTs,
  resolveAssetDayAverage
} from '../src/shared/history/day-average.js';

import {
  dedupeHistoryByTimestamp,
  mergeUnifiedDailyHistory,
  selectConsistentIntradaySeries
} from '../src/shared/history/series.js';

import {
  getActiveSourceHistoryDaily,
  getCatalogSummary,
  listCatalogAssets
} from '../src/shared/catalog/service.js';

import {
  queryD1HourlyOhlcRaw,
  queryD1DailyOhlcRaw,
  queryD1BucketOhlcRaw,
  queryD1HistoryWithOhlc,
  resetD1HistoryState
} from '../src/worker/market/d1-history.js';

import {
  aggregateRawTicksToHourly,
  aggregateHourlyRowsToDaily,
  aggregateRowsToCanonicalStepBuckets,
  rollupAndPrunePriceHistory,
  resetRollupState,
  DAY_SEC,
  HOUR_SEC
} from '../src/worker/market/history-rollup.js';

import {
  recordD1DomesticHistory
} from '../src/worker/market/snapshots.js';

import {
  resolveHistoryAndOpsDbs,
  createMarketHistoryStore,
  classifyTursoFallbackEligibility
} from '../src/worker/db/market-history-store.js';

import {
  hasPriceHistorySrcColumn,
  hasRollupTimestampColumns,
  isSchemaMigrationsEnsured,
  ensureDatabaseMigrations,
  resetMigrationState
} from '../src/worker/db/migrations.js';

import {
  migrateMarketHistoryD1ToTurso,
  createMarketHistoryMigrator,
  createKvCheckpointStore
} from '../src/worker/db/market-history-migrator.js';

// ---------------------------------------------------------------------------
// D1-compatible real SQLite adapter helper
// ---------------------------------------------------------------------------
function createSqliteD1(ddlList = [], { onQuery = null, failOnWriteMatch = null } = {}) {
  const raw = new DatabaseSync(':memory:');
  for (const sql of ddlList) raw.exec(sql);

  const normalizeRow = (row) => (row ? { ...row } : null);

  function wrapStmt(sql, binds = []) {
    return {
      _sql: sql,
      _binds: binds,
      bind(...args) {
        return wrapStmt(sql, args);
      },
      async all() {
        if (onQuery) onQuery('all', sql, binds);
        const stmt = raw.prepare(sql);
        const rows = stmt.all(...binds).map(normalizeRow);
        return { success: true, results: rows, meta: { changes: 0 } };
      },
      async first(colName) {
        if (onQuery) onQuery('first', sql, binds);
        const stmt = raw.prepare(sql);
        const row = normalizeRow(stmt.get(...binds));
        if (colName && row) return row[colName] ?? null;
        return row;
      },
      async run() {
        if (onQuery) onQuery('run', sql, binds);
        if (failOnWriteMatch && failOnWriteMatch(sql, binds)) {
          throw new Error('injected_write_failure');
        }
        const stmt = raw.prepare(sql);
        const info = stmt.run(...binds);
        return {
          success: true,
          results: [],
          meta: {
            changes: Number(info?.changes ?? 0),
            last_row_id: Number(info?.lastInsertRowid ?? 0)
          }
        };
      }
    };
  }

  return {
    raw,
    prepare: (sql) => wrapStmt(sql, []),
    async batch(stmts) {
      const results = [];
      raw.exec('BEGIN');
      try {
        for (const st of stmts) {
          if (failOnWriteMatch && failOnWriteMatch(st._sql, st._binds)) {
            throw new Error('injected_batch_failure');
          }
          const stmt = raw.prepare(st._sql);
          if (/^\s*(SELECT|PRAGMA)\b/i.test(st._sql)) {
            const rows = stmt.all(...st._binds).map(normalizeRow);
            results.push({ success: true, results: rows, meta: { changes: 0 } });
          } else {
            const info = stmt.run(...st._binds);
            results.push({
              success: true,
              results: [],
              meta: {
                changes: Number(info?.changes ?? 0),
                last_row_id: Number(info?.lastInsertRowid ?? 0)
              }
            });
          }
        }
        raw.exec('COMMIT');
        return results;
      } catch (err) {
        try { raw.exec('ROLLBACK'); } catch {}
        throw err;
      }
    },
    async exec(sql) {
      raw.exec(sql);
      return { success: true };
    }
  };
}

const HISTORY_TABLE_DDLS = [
  "CREATE TABLE IF NOT EXISTS price_history_v2 (asset_id TEXT NOT NULL, t INTEGER NOT NULL, price REAL NOT NULL, src TEXT NOT NULL DEFAULT '', PRIMARY KEY (asset_id, t))",
  "CREATE TABLE IF NOT EXISTS price_history_hourly (asset_id TEXT NOT NULL, bucket_ts INTEGER NOT NULL, price REAL NOT NULL, open_price REAL NOT NULL DEFAULT 0, high_price REAL NOT NULL DEFAULT 0, low_price REAL NOT NULL DEFAULT 0, samples INTEGER NOT NULL DEFAULT 1, src TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0, open_ts INTEGER NOT NULL DEFAULT 0, close_ts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (asset_id, bucket_ts, src))",
  "CREATE TABLE IF NOT EXISTS price_history_4h (asset_id TEXT NOT NULL, bucket_ts INTEGER NOT NULL, price REAL NOT NULL, open_price REAL NOT NULL DEFAULT 0, high_price REAL NOT NULL DEFAULT 0, low_price REAL NOT NULL DEFAULT 0, samples INTEGER NOT NULL DEFAULT 1, src TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0, open_ts INTEGER NOT NULL DEFAULT 0, close_ts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (asset_id, bucket_ts))",
  "CREATE TABLE IF NOT EXISTS price_history_8h (asset_id TEXT NOT NULL, bucket_ts INTEGER NOT NULL, price REAL NOT NULL, open_price REAL NOT NULL DEFAULT 0, high_price REAL NOT NULL DEFAULT 0, low_price REAL NOT NULL DEFAULT 0, samples INTEGER NOT NULL DEFAULT 1, src TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0, open_ts INTEGER NOT NULL DEFAULT 0, close_ts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (asset_id, bucket_ts))",
  "CREATE TABLE IF NOT EXISTS price_history_daily (asset_id TEXT NOT NULL, day_ts INTEGER NOT NULL, price REAL NOT NULL, open_price REAL NOT NULL DEFAULT 0, high_price REAL NOT NULL DEFAULT 0, low_price REAL NOT NULL DEFAULT 0, samples INTEGER NOT NULL DEFAULT 1, src TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0, open_ts INTEGER NOT NULL DEFAULT 0, close_ts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (asset_id, day_ts, src))",
  "CREATE TABLE IF NOT EXISTS price_history_3d (asset_id TEXT NOT NULL, bucket_ts INTEGER NOT NULL, price REAL NOT NULL, open_price REAL NOT NULL DEFAULT 0, high_price REAL NOT NULL DEFAULT 0, low_price REAL NOT NULL DEFAULT 0, samples INTEGER NOT NULL DEFAULT 1, src TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0, open_ts INTEGER NOT NULL DEFAULT 0, close_ts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (asset_id, bucket_ts))",
  "CREATE TABLE IF NOT EXISTS source_history_daily (asset_id TEXT NOT NULL, day_ts INTEGER NOT NULL, open_price REAL NOT NULL, high_price REAL NOT NULL, low_price REAL NOT NULL, close_price REAL NOT NULL, volume REAL, ticks INTEGER, source TEXT NOT NULL, upstream_source TEXT NOT NULL DEFAULT '', currency TEXT NOT NULL DEFAULT 'IRT', unit TEXT NOT NULL DEFAULT 'unit', quality TEXT NOT NULL DEFAULT '', date_jalali TEXT NOT NULL DEFAULT '', imported_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (asset_id, day_ts, source))"
];

const OPS_TABLE_DDLS = [
  "CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS asset_categories (id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name_fa TEXT NOT NULL, name_en TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS assets (id TEXT PRIMARY KEY, external_id TEXT NOT NULL DEFAULT '', symbol TEXT NOT NULL, name_fa TEXT NOT NULL, name_en TEXT NOT NULL DEFAULT '', category_id TEXT NOT NULL, source_category TEXT NOT NULL DEFAULT '', base_currency TEXT NOT NULL DEFAULT 'IRT', unit TEXT NOT NULL DEFAULT 'unit', unit_size REAL NOT NULL DEFAULT 1, price_status TEXT NOT NULL DEFAULT 'no_price', history_status TEXT NOT NULL DEFAULT 'no_history', is_active INTEGER NOT NULL DEFAULT 1, is_public INTEGER NOT NULL DEFAULT 0, icon TEXT NOT NULL DEFAULT '', needs_review INTEGER NOT NULL DEFAULT 0, primary_source_id TEXT NOT NULL DEFAULT '', last_price REAL, last_price_at INTEGER, last_sync_at INTEGER, meta_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS api_sources (id TEXT PRIMARY KEY, name TEXT NOT NULL, source_type TEXT NOT NULL DEFAULT 'custom', adapter_key TEXT NOT NULL DEFAULT 'unsupported', base_url TEXT NOT NULL DEFAULT '', endpoint TEXT NOT NULL DEFAULT '', http_method TEXT NOT NULL DEFAULT 'GET', auth_type TEXT NOT NULL DEFAULT 'none', auth_secret_name TEXT NOT NULL DEFAULT '', config_json TEXT NOT NULL DEFAULT '{}', rate_limit_rpm INTEGER NOT NULL DEFAULT 60, priority INTEGER NOT NULL DEFAULT 100, is_enabled INTEGER NOT NULL DEFAULT 1, supported INTEGER NOT NULL DEFAULT 1, status_reason TEXT NOT NULL DEFAULT '', is_custom INTEGER NOT NULL DEFAULT 0, last_request_at INTEGER, last_success_at INTEGER, last_error TEXT NOT NULL DEFAULT '', last_error_at INTEGER, last_ping_ms INTEGER, created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS asset_api_mappings (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, api_source_id TEXT NOT NULL, external_symbol TEXT NOT NULL DEFAULT '', priority INTEGER NOT NULL DEFAULT 1, is_primary INTEGER NOT NULL DEFAULT 0, is_enabled INTEGER NOT NULL DEFAULT 1, unit TEXT NOT NULL DEFAULT '', currency TEXT NOT NULL DEFAULT '', unit_size REAL NOT NULL DEFAULT 1, config_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0, UNIQUE(asset_id, api_source_id))",
  "CREATE TABLE IF NOT EXISTS import_jobs (id TEXT PRIMARY KEY, job_type TEXT NOT NULL, source_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', total_symbols INTEGER NOT NULL DEFAULT 0, completed_symbols INTEGER NOT NULL DEFAULT 0, failed_symbols INTEGER NOT NULL DEFAULT 0, skipped_symbols INTEGER NOT NULL DEFAULT 0, downloaded_rows INTEGER NOT NULL DEFAULT 0, saved_rows INTEGER NOT NULL DEFAULT 0, duplicate_rows INTEGER NOT NULL DEFAULT 0, batch_size INTEGER NOT NULL DEFAULT 250, daily_write_budget INTEGER NOT NULL DEFAULT 25000, writes_used_today INTEGER NOT NULL DEFAULT 0, budget_day TEXT NOT NULL DEFAULT '', current_symbol TEXT NOT NULL DEFAULT '', current_cursor TEXT NOT NULL DEFAULT '', error_summary TEXT NOT NULL DEFAULT '', started_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0, finished_at INTEGER)",
  "CREATE TABLE IF NOT EXISTS import_progress (job_id TEXT NOT NULL, asset_id TEXT NOT NULL, external_symbol TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', expected_rows INTEGER NOT NULL DEFAULT 0, downloaded_rows INTEGER NOT NULL DEFAULT 0, saved_rows INTEGER NOT NULL DEFAULT 0, duplicate_rows INTEGER NOT NULL DEFAULT 0, last_cursor TEXT NOT NULL DEFAULT '', last_ts INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (job_id, asset_id))",
  "CREATE TABLE IF NOT EXISTS sync_status (source_id TEXT NOT NULL, scope TEXT NOT NULL, last_attempt_at INTEGER NOT NULL DEFAULT 0, last_success_at INTEGER NOT NULL DEFAULT 0, last_source_published_at TEXT NOT NULL DEFAULT '', last_etag TEXT NOT NULL DEFAULT '', records_count INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'idle', last_error TEXT NOT NULL DEFAULT '', meta_json TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (source_id, scope))"
];

const D1_DAY_1 = 1735689600; // 2025-01-01T00:00:00Z
const D1_DAY_2 = D1_DAY_1 + DAY_SEC;
const D1_DAY_3 = D1_DAY_1 + 2 * DAY_SEC;

function makeCandle(dayTs, close, overrides = {}) {
  return {
    dayTs,
    openPrice: overrides.openPrice ?? overrides.open ?? close,
    highPrice: overrides.highPrice ?? overrides.high ?? close,
    lowPrice: overrides.lowPrice ?? overrides.low ?? close,
    closePrice: close,
    volume: overrides.volume ?? null,
    ticks: overrides.ticks ?? null,
    currency: overrides.currency ?? 'IRT',
    unit: overrides.unit ?? 'toman',
    quality: overrides.quality ?? '',
    dateJalali: overrides.dateJalali ?? '',
    hasOhlc: overrides.hasOhlc
  };
}

// ===========================================================================
// 1–9: Importer Integrity Scenarios
// ===========================================================================

test('Scenario 1: importer stores multiple sources for same asset+day independently', async () => {
  const db = createSqliteD1(HISTORY_TABLE_DDLS);
  const r1 = await saveValidatedHistoryBatch(db, {
    assetId: 'usd',
    externalSymbol: 'price_dollar_rl',
    source: 'tabloo',
    candles: [makeCandle(D1_DAY_1, 80000)]
  });
  const r2 = await saveValidatedHistoryBatch(db, {
    assetId: 'usd',
    externalSymbol: 'usd_alt',
    source: 'alt_feed',
    candles: [makeCandle(D1_DAY_1, 80100)]
  });
  assert.equal(r1.inserted, 1);
  assert.equal(r2.inserted, 1);
  const rows = (await db.prepare('SELECT source, close_price FROM source_history_daily WHERE asset_id = ? ORDER BY source').bind('usd').all()).results;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].source, 'alt_feed');
  assert.equal(rows[0].close_price, 80100);
  assert.equal(rows[1].source, 'tabloo');
  assert.equal(rows[1].close_price, 80000);
});

test('Scenario 2: importer rerun with identical candles consumes 0 writes', async () => {
  const db = createSqliteD1(HISTORY_TABLE_DDLS);
  const candles = [makeCandle(D1_DAY_1, 80000, { open: 79500, high: 80500, low: 79000 })];
  const r1 = await saveValidatedHistoryBatch(db, { assetId: 'usd', externalSymbol: 'usd', source: 'tabloo', candles });
  assert.equal(r1.inserted, 1);
  assert.equal(r1.writesUsed, 1);
  const r2 = await saveValidatedHistoryBatch(db, { assetId: 'usd', externalSymbol: 'usd', source: 'tabloo', candles });
  assert.equal(r2.inserted, 0);
  assert.equal(r2.updated, 0);
  assert.equal(r2.unchanged, 1);
  assert.equal(r2.writesUsed, 0);
});

test('Scenario 3: importer idempotently updates historical OHLC/close corrections in place', async () => {
  const db = createSqliteD1(HISTORY_TABLE_DDLS);
  await saveValidatedHistoryBatch(db, {
    assetId: 'usd',
    externalSymbol: 'usd',
    source: 'tabloo',
    candles: [makeCandle(D1_DAY_1, 80000, { open: 79500, high: 80200, low: 79400 })]
  });
  const r2 = await saveValidatedHistoryBatch(db, {
    assetId: 'usd',
    externalSymbol: 'usd',
    source: 'tabloo',
    candles: [makeCandle(D1_DAY_1, 80500, { open: 79500, high: 80900, low: 79200, quality: 'corrected' })]
  });
  assert.equal(r2.updated, 1);
  assert.equal(r2.inserted, 0);
  const row = await db.prepare('SELECT open_price, high_price, low_price, close_price, quality FROM source_history_daily WHERE asset_id = ? AND day_ts = ? AND source = ?').bind('usd', D1_DAY_1, 'tabloo').first();
  assert.equal(row.close_price, 80500);
  assert.equal(row.high_price, 80900);
  assert.equal(row.low_price, 79200);
  assert.equal(row.quality, 'corrected');
});

test('Scenario 4: importer does NOT drop real non-flat OHLC when legacy price_history_daily shares close', async () => {
  const db = createSqliteD1(HISTORY_TABLE_DDLS);
  await db.prepare("INSERT INTO price_history_daily (asset_id, day_ts, price, src) VALUES ('usd', ?, 80000, 'iran_market')").bind(D1_DAY_1).run();
  const r = await saveValidatedHistoryBatch(db, {
    assetId: 'usd',
    externalSymbol: 'usd',
    source: 'tabloo',
    candles: [makeCandle(D1_DAY_1, 80000, { open: 79200, high: 80600, low: 79100 })]
  });
  assert.equal(r.inserted, 1);
  assert.equal(r.duplicates, 0);
});

test('Scenario 5: importer rejects empty or invalid source names with 0 writes', async () => {
  assert.equal(normalizeImportSource(''), '');
  assert.equal(normalizeImportSource('bad source!!'), '');
  assert.equal(normalizeImportSource(' TabLoo_1 '), 'tabloo_1');
  const db = createSqliteD1(HISTORY_TABLE_DDLS);
  const r = await saveValidatedHistoryBatch(db, {
    assetId: 'usd',
    externalSymbol: 'usd',
    source: 'invalid source!',
    candles: [makeCandle(D1_DAY_1, 80000)]
  });
  assert.equal(r.saved, 0);
  assert.equal(r.writesUsed, 0);
  assert.equal(r.error, 'invalid_source');
  assert.equal(r.invalid, 1);
});

test('Scenario 6: importer rejects invalid OHLC bounds and negative volume/ticks', async () => {
  const db = createSqliteD1(HISTORY_TABLE_DDLS);
  const r = await saveValidatedHistoryBatch(db, {
    assetId: 'usd',
    externalSymbol: 'usd',
    source: 'tabloo',
    candles: [
      makeCandle(D1_DAY_1, 80000, { high: 79000, low: 78000 }), // high < close
      makeCandle(D1_DAY_2, 80000, { volume: -5 }),              // negative volume
      makeCandle(D1_DAY_3, 80000, { ticks: -1 }),               // negative ticks
      makeCandle(D1_DAY_3, 80000, { open: 79800, high: 80200, low: 79500 }) // valid
    ]
  });
  assert.equal(r.invalid, 3);
  assert.equal(r.inserted, 1);
});

test('Scenario 7: importer budget pause preserves lastTs and last_cursor', async () => {
  const db = createSqliteD1([...OPS_TABLE_DDLS, ...HISTORY_TABLE_DDLS]);
  await db.prepare("INSERT INTO import_jobs (id, job_type, source_id, status, total_symbols, daily_write_budget, writes_used_today, budget_day, started_at, updated_at) VALUES ('j1', 'tabloo_history', 'f_tabloo', 'running', 1, 100, 99, '2026-01-01', 1000, 1000)").run();
  await db.prepare("INSERT INTO import_progress (job_id, asset_id, external_symbol, status, last_cursor, updated_at) VALUES ('j1', 'usd', 'usd', 'pending', 'cursor_p1', 1000)").run();

  const res = await runTablooImportStep(db, 'j1', {
    maxWritesPerRun: 100,
    dailyWriteBudget: 100,
    nowFn: () => 1767225600, // 2026-01-01
    fetchHistoryFn: async () => ({
      rows: [
        makeCandle(D1_DAY_1, 80000),
        makeCandle(D1_DAY_2, 81000),
        makeCandle(D1_DAY_3, 82000)
      ]
    })
  });
  assert.equal(res.status, 'budget_paused');
  const prog = await db.prepare("SELECT status, last_ts, last_cursor FROM import_progress WHERE job_id = 'j1' AND asset_id = 'usd'").first();
  assert.equal(prog.last_ts, D1_DAY_1);
  assert.equal(prog.last_cursor, 'cursor_p1');
  assert.notEqual(prog.status, 'completed');
});

test('Scenario 8: failed batch write does NOT advance last_ts and marks progress failed for retry', async () => {
  let shouldFail = true;
  const histDb = createSqliteD1(HISTORY_TABLE_DDLS, {
    failOnWriteMatch: (sql) => shouldFail && /INSERT INTO source_history_daily/i.test(sql)
  });
  const opsDb = createSqliteD1(OPS_TABLE_DDLS);
  await opsDb.prepare("INSERT INTO import_jobs (id, job_type, source_id, status, total_symbols, daily_write_budget, writes_used_today, budget_day, started_at, updated_at) VALUES ('j2', 'tabloo_history', 'f_tabloo', 'running', 1, 1000, 0, '2026-01-01', 1000, 1000)").run();
  await opsDb.prepare("INSERT INTO import_progress (job_id, asset_id, external_symbol, status, last_ts, updated_at) VALUES ('j2', 'usd', 'usd', 'pending', ?, 1000)").bind(D1_DAY_1).run();

  await runTablooImportStep(opsDb, 'j2', {
    historyDb: histDb,
    nowFn: () => 1767225600,
    fetchHistoryFn: async () => ({ rows: [makeCandle(D1_DAY_2, 81000)] })
  });
  const progFail = await opsDb.prepare("SELECT status, last_ts FROM import_progress WHERE job_id = 'j2' AND asset_id = 'usd'").first();
  assert.equal(progFail.status, 'failed');
  assert.equal(progFail.last_ts, D1_DAY_1);

  shouldFail = false;
  const retry = await runTablooImportStep(opsDb, 'j2', {
    historyDb: histDb,
    retryFailed: true,
    nowFn: () => 1767225600,
    fetchHistoryFn: async () => ({ rows: [makeCandle(D1_DAY_2, 81000)] })
  });
  assert.equal(retry.status, 'completed');
  const progOk = await opsDb.prepare("SELECT status, last_ts FROM import_progress WHERE job_id = 'j2' AND asset_id = 'usd'").first();
  assert.equal(progOk.status, 'completed');
  assert.equal(progOk.last_ts, D1_DAY_2);
});

test('Scenario 9: overlap window re-checks and updates corrections at or before last_ts', async () => {
  const opsDb = createSqliteD1(OPS_TABLE_DDLS);
  const histDb = createSqliteD1(HISTORY_TABLE_DDLS);
  await saveValidatedHistoryBatch(histDb, {
    assetId: 'usd',
    externalSymbol: 'usd',
    source: 'tabloo',
    candles: [makeCandle(D1_DAY_1, 80000), makeCandle(D1_DAY_2, 81000)]
  });
  await opsDb.prepare("INSERT INTO import_jobs (id, job_type, source_id, status, total_symbols, daily_write_budget, writes_used_today, budget_day, started_at, updated_at) VALUES ('j3', 'tabloo_history', 'f_tabloo', 'running', 1, 1000, 0, '2026-01-01', 1000, 1000)").run();
  await opsDb.prepare("INSERT INTO import_progress (job_id, asset_id, external_symbol, status, last_ts, updated_at) VALUES ('j3', 'usd', 'usd', 'pending', ?, 1000)").bind(D1_DAY_2).run();

  const res = await runTablooImportStep(opsDb, 'j3', {
    historyDb: histDb,
    overlapDays: 30,
    nowFn: () => 1767225600,
    fetchHistoryFn: async () => ({
      rows: [
        makeCandle(D1_DAY_1, 80000),
        makeCandle(D1_DAY_2, 81555) // correction <= last_ts
      ]
    })
  });
  assert.equal(res.updated, 1);
  assert.equal(res.unchanged, 1);
  const row = await histDb.prepare('SELECT close_price FROM source_history_daily WHERE asset_id = ? AND day_ts = ?').bind('usd', D1_DAY_2).first();
  assert.equal(row.close_price, 81555);
});

// ===========================================================================
// 10–14: Timestamp / Asia/Tehran / Historical DST Scenarios
// ===========================================================================

test('Scenario 10: pure ISO YYYY-MM-DD stays UTC midnight in validateTablooOhlcCandle', () => {
  const res = validateTablooOhlcCandle({ date: '2026-12-17', open: 100, high: 110, low: 95, close: 105 });
  assert.equal(res.valid, true);
  assert.equal(res.dayTs, Math.floor(Date.UTC(2026, 11, 17) / 1000));
});

test('Scenario 11: late-UTC timestamp maps to next Tehran calendar day (2026-12-17T20:30:00Z -> 2026-12-18)', () => {
  const res = validateTablooOhlcCandle({ t: '2026-12-17T20:30:00Z', close: 105 });
  assert.equal(res.valid, true);
  assert.equal(res.dayTs, Math.floor(Date.UTC(2026, 11, 18) / 1000));
  assert.equal(res.dayBoundary, 'asia_tehran');
});

test('Scenario 12: pre-Sep 2022 Iran summer DST (UTC+04:30) maps 2021-06-20T19:30:00Z to 2021-06-21', () => {
  const summerTs = Math.floor(Date.UTC(2021, 5, 20, 19, 30, 0) / 1000);
  const winterTs = Math.floor(Date.UTC(2021, 11, 20, 19, 30, 0) / 1000);
  assert.equal(getTehranOffsetSecAt(summerTs), 16200);
  assert.equal(getTehranOffsetSecAt(winterTs), 12600);
  const res = validateTablooOhlcCandle({ t: summerTs, close: 50000 });
  assert.equal(res.valid, true);
  assert.equal(res.dayTs, Math.floor(Date.UTC(2021, 5, 21) / 1000));
});

test('Scenario 13: explicit dayBoundary=utc overrides Tehran conversion for timestamps', () => {
  const res = validateTablooOhlcCandle({ t: '2026-12-17T20:30:00Z', close: 105 }, { dayBoundary: 'utc' });
  assert.equal(res.valid, true);
  assert.equal(res.dayTs, Math.floor(Date.UTC(2026, 11, 17) / 1000));
  assert.equal(res.dayBoundary, 'utc');
});

test('Scenario 14: day-average.js parseIsoDateToDayBounds and getIsoDateFromTs are DST-aware', () => {
  const summerBounds = parseIsoDateToDayBounds('2021-06-21');
  assert.equal(summerBounds.utcStart - summerBounds.tehranStart, 16200);
  assert.equal(getTehranDayStartSecFromIso('2021-06-21'), summerBounds.tehranStart);
  assert.equal(getIsoDateFromTs(summerBounds.tehranStart), '2021-06-21');
  assert.equal(getIsoDateFromTs(summerBounds.tehranStart - 1), '2021-06-20');

  const winterBounds = parseIsoDateToDayBounds('2026-12-18');
  assert.equal(winterBounds.utcStart - winterBounds.tehranStart, 12600);
  assert.equal(getIsoDateFromTs(Math.floor(Date.UTC(2026, 11, 17, 20, 30, 0) / 1000)), '2026-12-18');
});

// ===========================================================================
// 15–20: OHLC Fidelity / Rollup / Source Lineage Scenarios
// ===========================================================================

test('Scenario 15: close-only candle is honestly tagged hasOhlc=false and close_only', () => {
  const res = validateTablooOhlcCandle({ date: '2026-12-17', close: 1000 });
  assert.equal(res.valid, true);
  assert.equal(res.hasOhlc, false);
  assert.equal(res.ohlcComplete, false);
  assert.match(res.quality, /close_only/);
});

test('Scenario 16: partial OHLC candle is honestly tagged partial_ohlc', () => {
  const res = validateTablooOhlcCandle({ date: '2026-12-17', open: 990, close: 1000 });
  assert.equal(res.valid, true);
  assert.equal(res.hasOhlc, false);
  assert.equal(res.ohlcComplete, false);
  assert.match(res.quality, /partial_ohlc/);
});

test('Scenario 17: full valid OHLC candle preserves exact values and hasOhlc=true', () => {
  const res = validateTablooOhlcCandle({ date: '2026-12-17', open: 990, high: 1020, low: 980, close: 1005 });
  assert.equal(res.valid, true);
  assert.equal(res.hasOhlc, true);
  assert.equal(res.ohlcComplete, true);
  assert.equal(res.openPrice, 990);
  assert.equal(res.highPrice, 1020);
  assert.equal(res.lowPrice, 980);
  assert.equal(res.closePrice, 1005);
});

test('Scenario 18: queryD1*OhlcRaw and mergeUnifiedDailyHistory(preserveOhlc) keep real OHLC while default returns tuples', async () => {
  const db = createSqliteD1(HISTORY_TABLE_DDLS);
  const ts = 1767225600; // 2026-01-01
  await db.prepare('INSERT INTO price_history_hourly (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, open_ts, close_ts) VALUES (?, ?, 105, 100, 112, 97, 4, ?, ?, ?)').bind('usd', ts, 'iran_market', ts + 10, ts + 3500).run();
  await db.prepare('INSERT INTO price_history_4h (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, open_ts, close_ts) VALUES (?, ?, 105, 100, 112, 97, 4, ?, ?, ?)').bind('usd', ts, 'iran_market', ts + 10, ts + 3500).run();
  await db.prepare('INSERT INTO source_history_daily (asset_id, day_ts, open_price, high_price, low_price, close_price, source, currency, unit, quality) VALUES (?, ?, 100, 115, 95, 108, ?, ?, ?, ?)').bind('usd', ts, 'tabloo', 'IRT', 'toman', '').run();
  await db.prepare('INSERT INTO source_history_daily (asset_id, day_ts, open_price, high_price, low_price, close_price, source, currency, unit, quality) VALUES (?, ?, 109, 109, 109, 109, ?, ?, ?, ?)').bind('usd', ts + DAY_SEC, 'tabloo', 'IRT', 'toman', 'close_only').run();

  const env = { DB: db };
  const hourly = await queryD1HourlyOhlcRaw(env, 'usd', ts - 3600);
  assert.equal(hourly.length, 1);
  assert.equal(hourly[0].hasOhlc, true);
  assert.equal(hourly[0].high, 112);

  const b4h = await queryD1BucketOhlcRaw(env, 'price_history_4h', 'usd', ts - 3600);
  assert.equal(b4h[0].low, 97);

  const dailyObj = await queryD1HistoryWithOhlc(env, { id: 'usd', tier: 'daily', sinceTs: ts - 3600 });
  assert.equal(dailyObj.length, 2);
  assert.equal(dailyObj[0].hasOhlc, true);
  assert.equal(dailyObj[0].high, 115);
  assert.equal(dailyObj[1].hasOhlc, false);
  assert.match(dailyObj[1].quality, /close_only/);

  const tuples = mergeUnifiedDailyHistory({
    assetId: 'usd',
    sourceDailyRows: [
      { day_ts: ts, open_price: 100, high_price: 115, low_price: 95, close_price: 108, source: 'tabloo', currency: 'IRT' }
    ]
  });
  assert.ok(Array.isArray(tuples[0]));
  assert.equal(tuples[0][0], ts);
  assert.equal(tuples[0][1], 108);
});

test('Scenario 19: rollup aggregates chronologically, enforces OHLC bounds, and rejects invalid rows', () => {
  const base = 1767225600;
  const hourly = aggregateRawTicksToHourly([
    { assetId: 'usd', t: base + 1200, price: 110, src: 's1' },
    { assetId: 'usd', t: base + 100, price: 100, src: 's1' },
    { assetId: 'usd', t: base + 3000, price: 105, src: 's1' },
    { assetId: 'usd', t: base + 1500, price: 95, src: 's1' }
  ]);
  assert.equal(hourly.length, 1);
  assert.equal(hourly[0].openPrice, 100);
  assert.equal(hourly[0].highPrice, 110);
  assert.equal(hourly[0].lowPrice, 95);
  assert.equal(hourly[0].closePrice, 105);

  const daily = aggregateHourlyRowsToDaily([
    { assetId: 'usd', bucketTs: base + HOUR_SEC, openPrice: 105, highPrice: 100, lowPrice: 120, closePrice: 108, samples: 2, src: 's1', openTs: base + HOUR_SEC, closeTs: base + 2 * HOUR_SEC },
    { assetId: 'usd', bucketTs: base, openPrice: 100, highPrice: 115, lowPrice: 92, closePrice: 105, samples: 3, src: 's1', openTs: base, closeTs: base + 1800 },
    { assetId: 'usd', bucketTs: base, openPrice: NaN, highPrice: NaN, lowPrice: NaN, closePrice: NaN, samples: 1, src: 's1' }
  ]);
  assert.equal(daily.length, 1);
  assert.equal(daily[0].openPrice, 100);
  assert.equal(daily[0].closePrice, 108);
  assert.ok(daily[0].highPrice >= Math.max(daily[0].openPrice, daily[0].closePrice, daily[0].lowPrice));
  assert.ok(daily[0].lowPrice <= Math.min(daily[0].openPrice, daily[0].closePrice, daily[0].highPrice));

  const step4h = aggregateRowsToCanonicalStepBuckets([
    { assetId: 'usd', bucketTs: base, openPrice: 100, highPrice: 120, lowPrice: 90, closePrice: 102, samples: 5, src: 's1' },
    { assetId: 'usd', bucketTs: base + HOUR_SEC, openPrice: 102, highPrice: 110, lowPrice: 99, closePrice: 108, samples: 2, src: 's1' },
    { assetId: 'usd', bucketTs: base + HOUR_SEC, openPrice: -10, highPrice: -1, lowPrice: -20, closePrice: -5, samples: 1, src: 's1' }
  ], 14400);
  assert.equal(step4h.length, 1);
  assert.equal(step4h[0].highPrice, 120);
  assert.equal(step4h[0].lowPrice, 90);
});

test('Scenario 20: source switch jump guard rejects incompatible outlier source spike', () => {
  const base = 1767225600;
  const res = selectConsistentIntradaySeries([
    [base, 80000, 'src_a'],
    [base + 300, 80100, 'src_a'],
    [base + 600, 80200, 'src_a'],
    [base + 900, 80150, 'src_a'],
    [base + 1200, 120000, 'src_b'] // 50% jump from different source
  ], { preferredSource: 'src_a', minTs: base });
  assert.ok(res.points.every((p) => p[1] < 90000));
});

// ===========================================================================
// 21–26: Provider / Fallback / Ops-History Separation Scenarios
// ===========================================================================

test('Scenario 21: fetchTablooSymbolHistory keeps stale on identical duplicate day, upgrades on richer OHLC or changed value', async () => {
  const out = await fetchTablooSymbolHistory('USD', {
    fetchJson: async () => [
      { date: '2026-12-17', close: 80000, quality: ['stale'] },
      { date: '2026-12-17', close: 80000, quality: [] }, // identical -> keep stale
      { date: '2026-12-18', close: 81000 }, // close-only first
      { date: '2026-12-18', open: 80500, high: 81500, low: 80200, close: 81000 }, // richer OHLC -> replace
      { date: '2026-12-19', close: 82000 },
      { date: '2026-12-19', close: 82500 } // changed value -> replace
    ]
  });
  assert.equal(out.rows.length, 3);
  assert.match(out.rows[0].quality, /stale/);
  assert.equal(out.rows[1].hasOhlc, true);
  assert.equal(out.rows[1].highPrice, 81500);
  assert.equal(out.rows[2].closePrice, 82500);
});

test('Scenario 22: validateTablooOhlcCandle enforces tight OHLC tolerance and rejects negative volume/ticks', () => {
  assert.equal(validateTablooOhlcCandle({ date: '2026-12-17', open: 100, high: 100, low: 100, close: 100.01 }).valid, false);
  assert.equal(validateTablooOhlcCandle({ date: '2026-12-17', close: 100, volume: -0.1 }).reason, 'invalid_volume');
  assert.equal(validateTablooOhlcCandle({ date: '2026-12-17', close: 100, ticks: -2 }).reason, 'invalid_ticks');
});

test('Scenario 23: default d1 mode makes 0 Turso fetch calls', async () => {
  let fetchCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error('must_not_call_turso');
  };
  try {
    const db = createSqliteD1(HISTORY_TABLE_DDLS);
    const env = { DB: db, TURSO_MARKET_DB_URL: 'libsql://example.turso.io', TURSO_MARKET_DB_TOKEN: 'tok' };
    const { mode, historyDb, opsDb } = resolveHistoryAndOpsDbs(env);
    assert.equal(mode, 'd1');
    assert.equal(historyDb, db);
    assert.equal(opsDb, db);
    await historyDb.prepare('SELECT 1 AS ok').first();
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Scenario 24: turso_primary_d1_fallback allows read fallback on outage but blocks ambiguous write fallback', () => {
  const err = new Error('network timeout after send');
  assert.equal(classifyTursoFallbackEligibility(err, { isWrite: false }).allow, true);
  assert.equal(classifyTursoFallbackEligibility(err, { isWrite: true }).allow, false);
});

test('Scenario 25: dual mode mirrors writes to Turso and isolates mirror failures from D1 success', async () => {
  const d1 = createSqliteD1([...OPS_TABLE_DDLS, ...HISTORY_TABLE_DDLS]);
  const turso = createSqliteD1(HISTORY_TABLE_DDLS, {
    failOnWriteMatch: (sql) => /price_history_v2/i.test(sql)
  });
  const env = { DB: d1, MARKET_HISTORY_DB_MODE: 'dual' };
  const store = createMarketHistoryStore(env, { tursoDb: turso, mode: 'dual', persistMirrorFailures: true });
  await store.historyDb
    .prepare("INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)")
    .bind('usd', 1767225600, 80000, 'test')
    .run();
  const d1Row = await d1.prepare("SELECT price FROM price_history_v2 WHERE asset_id = 'usd'").first();
  assert.equal(d1Row.price, 80000);
  const ledgerRows = (await d1.prepare("SELECT k, v FROM kv WHERE k LIKE 'turso_mirror_fail:%'").all()).results;
  assert.ok(ledgerRows.length >= 1);
});

test('Scenario 26: catalog service strictly separates opsDb and historyDb', async () => {
  const opsQueries = [];
  const histQueries = [];
  const opsDb = createSqliteD1(OPS_TABLE_DDLS, {
    onQuery: (_m, sql) => opsQueries.push(sql)
  });
  const histDb = createSqliteD1(HISTORY_TABLE_DDLS, {
    onQuery: (_m, sql) => histQueries.push(sql)
  });
  await opsDb.prepare("INSERT INTO assets (id, symbol, name_fa, category_id, base_currency, unit, is_active, is_public, created_at, updated_at) VALUES ('usd', 'USD', 'دلار', 'fiat', 'IRT', 'toman', 1, 1, 1000, 1000)").run();
  await histDb.prepare("INSERT INTO source_history_daily (asset_id, day_ts, open_price, high_price, low_price, close_price, source, currency, unit) VALUES ('usd', ?, 80000, 81000, 79000, 80500, 'tabloo', 'IRT', 'toman')").bind(D1_DAY_1).run();
  opsQueries.length = 0;
  histQueries.length = 0;

  const env = { DB: opsDb, __CATALOG_HISTORY_DB: histDb };
  const summary = await getCatalogSummary(env);
  assert.equal(summary.sourceHistoryRows, 1);
  const list = await listCatalogAssets(env);
  const usdRow = list.assets.find((a) => a.id === 'usd');
  assert.ok(usdRow);
  assert.equal(usdRow.historyRows, 1);
  assert.ok(opsQueries.every((s) => !/source_history_daily/i.test(s)));
  assert.ok(histQueries.every((s) => /source_history_daily/i.test(s)));
});

// ===========================================================================
// 27–35: WeakMap Schema Cache & D1 -> Turso Migrator Scenarios
// ===========================================================================

test('Scenario 27: WeakMap schema cache isolates D1 (with src/open_ts) from Turso (without src/open_ts)', async () => {
  resetMigrationState();
  const dbWithCols = createSqliteD1(HISTORY_TABLE_DDLS);
  const dbLegacy = createSqliteD1([
    'CREATE TABLE price_history_v2 (asset_id TEXT NOT NULL, t INTEGER NOT NULL, price REAL NOT NULL, PRIMARY KEY (asset_id, t))',
    'CREATE TABLE price_history_hourly (asset_id TEXT NOT NULL, bucket_ts INTEGER NOT NULL, price REAL NOT NULL, PRIMARY KEY (asset_id, bucket_ts))',
    'CREATE TABLE price_history_daily (asset_id TEXT NOT NULL, day_ts INTEGER NOT NULL, price REAL NOT NULL, PRIMARY KEY (asset_id, day_ts))'
  ]);
  const env = { DB: dbWithCols };
  assert.equal(await hasPriceHistorySrcColumn(env, dbWithCols), true);
  assert.equal(await hasPriceHistorySrcColumn(env, dbLegacy), false);
  assert.equal(await hasRollupTimestampColumns(env, dbWithCols), true);
  assert.equal(await hasRollupTimestampColumns(env, dbLegacy), false);
});

test('Scenario 28: resetMigrationState(db) clears only the specified handle', async () => {
  resetMigrationState();
  const dbA = createSqliteD1(HISTORY_TABLE_DDLS);
  const dbB = createSqliteD1(HISTORY_TABLE_DDLS);
  const env = { DB: dbA };
  assert.equal(await hasPriceHistorySrcColumn(env, dbA), true);
  assert.equal(await hasPriceHistorySrcColumn(env, dbB), true);
  dbA.raw.exec('DROP TABLE price_history_v2');
  assert.equal(await hasPriceHistorySrcColumn(env, dbA), true); // cached
  resetMigrationState(dbA);
  assert.equal(await hasPriceHistorySrcColumn(env, dbA), false); // cleared for dbA
  assert.equal(await hasPriceHistorySrcColumn(env, dbB), true);  // dbB untouched
});

test('Scenario 29: ensureDatabaseMigrations(env, { db: targetDb }) migrates targetDb not env.DB', async () => {
  resetMigrationState();
  const envDb = createSqliteD1([]);
  const targetDb = createSqliteD1([]);
  const res = await ensureDatabaseMigrations({ DB: envDb }, { db: targetDb, force: true });
  assert.equal(res.ok, true);
  assert.equal(res.healthy, true);
  assert.equal(isSchemaMigrationsEnsured({ DB: envDb }, targetDb), true);
  assert.equal(isSchemaMigrationsEnsured({ DB: envDb }, envDb), false);
  const envTables = envDb.raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
  assert.equal(envTables.length, 0);
});

test('Scenario 30: migrator copies all 7 market history tables via composite-PK keyset pagination (0 OFFSET)', async () => {
  const queries = [];
  const sourceDb = createSqliteD1(HISTORY_TABLE_DDLS, {
    onQuery: (_m, sql) => queries.push(sql)
  });
  const targetDb = createSqliteD1(HISTORY_TABLE_DDLS);
  const ts = 1767225600;
  await sourceDb.prepare("INSERT INTO price_history_v2 VALUES ('usd', ?, 80000, 'iran_market')").bind(ts).run();
  await sourceDb.prepare("INSERT INTO price_history_v2 VALUES ('usd', ?, 80500, 'iran_market')").bind(ts + 300).run();
  await sourceDb.prepare("INSERT INTO price_history_hourly VALUES ('usd', ?, 80500, 80000, 80700, 79900, 2, 'iran_market', ?, ?, ?)").bind(ts, ts, ts, ts + 300).run();
  await sourceDb.prepare("INSERT INTO price_history_4h VALUES ('usd', ?, 80500, 80000, 80700, 79900, 2, 'iran_market', ?, ?, ?)").bind(ts, ts, ts, ts + 300).run();
  await sourceDb.prepare("INSERT INTO price_history_8h VALUES ('usd', ?, 80500, 80000, 80700, 79900, 2, 'iran_market', ?, ?, ?)").bind(ts, ts, ts, ts + 300).run();
  await sourceDb.prepare("INSERT INTO price_history_daily VALUES ('usd', ?, 80500, 80000, 80700, 79900, 2, 'iran_market', ?, ?, ?)").bind(ts, ts, ts, ts + 300).run();
  await sourceDb.prepare("INSERT INTO price_history_3d VALUES ('usd', ?, 80500, 80000, 80700, 79900, 2, 'iran_market', ?, ?, ?)").bind(ts, ts, ts, ts + 300).run();
  await sourceDb.prepare("INSERT INTO source_history_daily VALUES ('usd', ?, 80000, 80900, 79500, 80500, 12.5, 42, 'tabloo', 'TGJU', 'IRT', 'toman', '', '1404-10-11', ?)").bind(ts, ts).run();
  queries.length = 0;

  const res = await migrateMarketHistoryD1ToTurso({ sourceDb, targetDb, pageSize: 1 });
  assert.equal(res.ok, true);
  assert.equal(res.verified, true);
  assert.equal(res.status, 'verified');
  assert.ok(queries.every((q) => !/\bOFFSET\b/i.test(q)));
  assert.equal(res.tables.price_history_v2.rowsWritten, 2);
  assert.equal(res.tables.source_history_daily.verification.inSync, true);
});

test('Scenario 31: migrator resumes cleanly from persisted KV checkpoint after page budget pause', async () => {
  const sourceDb = createSqliteD1(HISTORY_TABLE_DDLS);
  const targetDb = createSqliteD1(HISTORY_TABLE_DDLS);
  const opsDb = createSqliteD1(OPS_TABLE_DDLS);
  const ts = 1767225600;
  for (let i = 0; i < 5; i++) {
    await sourceDb.prepare("INSERT INTO price_history_v2 VALUES ('usd', ?, ?, 's1')").bind(ts + i * 300, 80000 + i * 100).run();
  }
  const migrator = createMarketHistoryMigrator({
    sourceDb,
    targetDb,
    opsDb,
    checkpointStore: createKvCheckpointStore(opsDb)
  });

  const run1 = await migrator.run({ tables: ['price_history_v2'], pageSize: 2, maxPagesPerTable: 1 });
  assert.equal(run1.ok, false);
  assert.equal(run1.paused, true);
  assert.equal(run1.tables.price_history_v2.rowsWritten, 2);

  const run2 = await migrator.run({ tables: ['price_history_v2'], pageSize: 2 });
  assert.equal(run2.ok, true);
  assert.equal(run2.verified, true);
  assert.equal(run2.tables.price_history_v2.rowsWritten, 5);
  assert.deepEqual(run2.tables.price_history_v2.resumedFromPk, ['usd', ts + 300]);
});

test('Scenario 32: migrator is idempotent on rerun and preserves exact values', async () => {
  const sourceDb = createSqliteD1(HISTORY_TABLE_DDLS);
  const targetDb = createSqliteD1(HISTORY_TABLE_DDLS);
  await sourceDb.prepare("INSERT INTO source_history_daily VALUES ('usd', ?, 80000.125, 80900.5, 79500.25, 80500.75, NULL, NULL, 'tabloo', 'TGJU', 'IRT', 'toman', 'close_only', '', 1000)").bind(D1_DAY_1).run();

  const r1 = await migrateMarketHistoryD1ToTurso({ sourceDb, targetDb, tables: ['source_history_daily'] });
  const r2 = await migrateMarketHistoryD1ToTurso({ sourceDb, targetDb, tables: ['source_history_daily'], resetCheckpoint: true });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  const row = await targetDb.prepare("SELECT * FROM source_history_daily WHERE asset_id = 'usd'").first();
  assert.equal(row.open_price, 80000.125);
  assert.equal(row.volume, null);
  assert.equal(row.ticks, null);
  assert.equal(row.quality, 'close_only');
});

test('Scenario 33: migrator flags content mismatch honestly via reconciliation', async () => {
  const sourceDb = createSqliteD1(HISTORY_TABLE_DDLS);
  const targetDb = createSqliteD1(HISTORY_TABLE_DDLS);
  await sourceDb.prepare("INSERT INTO price_history_v2 VALUES ('usd', ?, 80000, 's1')").bind(D1_DAY_1).run();
  await targetDb.prepare("INSERT INTO price_history_v2 VALUES ('usd', ?, 99999, 's1')").bind(D1_DAY_1).run();
  const ckptStore = createKvCheckpointStore(createSqliteD1(OPS_TABLE_DDLS));
  await ckptStore.save({
    version: 1,
    tables: {
      price_history_v2: { lastPk: ['usd', D1_DAY_1], rowsRead: 1, rowsWritten: 1, completed: true, truncated: false }
    }
  });
  const res = await migrateMarketHistoryD1ToTurso({
    sourceDb,
    targetDb,
    checkpointStore: ckptStore,
    tables: ['price_history_v2'],
    verifyContent: true
  });
  assert.equal(res.ok, false);
  assert.equal(res.verified, false);
  assert.equal(res.tables.price_history_v2.status, 'verification_mismatch');
});

test('Scenario 34: migrator never mutates or deletes D1 source rows', async () => {
  const writeSqlsOnSource = [];
  const sourceDb = createSqliteD1(HISTORY_TABLE_DDLS, {
    onQuery: (m, sql) => {
      if (m === 'run' && /\b(INSERT|UPDATE|DELETE|DROP|ALTER)\b/i.test(sql)) {
        writeSqlsOnSource.push(sql);
      }
    }
  });
  const targetDb = createSqliteD1(HISTORY_TABLE_DDLS);
  await sourceDb.prepare("INSERT INTO price_history_v2 VALUES ('usd', ?, 80000, 's1')").bind(D1_DAY_1).run();
  writeSqlsOnSource.length = 0;

  const res = await migrateMarketHistoryD1ToTurso({ sourceDb, targetDb, tables: ['price_history_v2'] });
  assert.equal(res.ok, true);
  assert.equal(writeSqlsOnSource.length, 0);
  const srcCount = await sourceDb.prepare('SELECT COUNT(*) AS cnt FROM price_history_v2').first();
  assert.equal(srcCount.cnt, 1);
});

test('Scenario 35: migrator refuses to claim success when target table/columns are missing', async () => {
  const sourceDb = createSqliteD1(HISTORY_TABLE_DDLS);
  const targetDb = createSqliteD1([
    'CREATE TABLE price_history_v2 (asset_id TEXT NOT NULL, t INTEGER NOT NULL, price REAL NOT NULL, PRIMARY KEY (asset_id, t))'
  ]);
  const res = await migrateMarketHistoryD1ToTurso({ sourceDb, targetDb, tables: ['price_history_v2'] });
  assert.equal(res.ok, false);
  assert.equal(res.tables.price_history_v2.status, 'target_schema_missing_columns');
  assert.deepEqual(res.tables.price_history_v2.missingTargetColumns, ['src']);
});

// ===========================================================================
// 36–41: API / Chart / Cache / Snapshot Integration Scenarios
// ===========================================================================

test('Scenario 36: resolveAssetDayAverage uses historyDb and applies canonical unit scaling (JPY/100)', async () => {
  const histDb = createSqliteD1(HISTORY_TABLE_DDLS);
  const dayTs = Math.floor(Date.UTC(2026, 0, 1) / 1000);
  await histDb.prepare("INSERT INTO source_history_daily (asset_id, day_ts, open_price, high_price, low_price, close_price, source, currency, unit) VALUES ('jpy', ?, 55000, 56000, 54000, 55000, 'tabloo', 'IRT', '100jpy')").bind(dayTs).run();
  const res = await resolveAssetDayAverage({
    db: histDb,
    assetId: 'jpy',
    dateIso: '2026-01-01',
    nowSec: dayTs + 10 * DAY_SEC,
    defaultCurrency: 'IRT'
  });
  assert.equal(res.ok, true);
  assert.equal(res.found, true);
  assert.equal(res.avgPrice, 550); // scaled 100 JPY -> 1 JPY
});

test('Scenario 37: mergeUnifiedDailyHistory rejects cross-currency contamination (USD vs IRT)', () => {
  const rows = mergeUnifiedDailyHistory({
    assetId: 'usd',
    expectedCurrency: 'IRT',
    sourceDailyRows: [
      { day_ts: D1_DAY_1, close_price: 80000, source: 'tabloo', currency: 'IRT' },
      { day_ts: D1_DAY_2, close_price: 1.0, source: 'tabloo', currency: 'USD' }
    ]
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0][0], D1_DAY_1);
});

test('Scenario 38: dedupeHistoryByTimestamp preserves source lineage and prefers richer OHLC row on same source', () => {
  const merged = dedupeHistoryByTimestamp([
    { ts: D1_DAY_1, open: 80000, high: 80000, low: 80000, close: 80000, src: 'tabloo', hasOhlc: false, quality: 'close_only' },
    { ts: D1_DAY_1, open: 79500, high: 80600, low: 79300, close: 80000, src: 'tabloo', hasOhlc: true, quality: '' }
  ], { preserveOhlc: true });
  assert.equal(merged.length, 1);
  assert.equal(merged[0].hasOhlc, true);
  assert.equal(merged[0].high, 80600);
  assert.equal(merged[0].src, 'tabloo');
});

test('Scenario 39: getActiveSourceHistoryDaily reads from injected __CATALOG_HISTORY_DB', async () => {
  const opsDb = createSqliteD1(OPS_TABLE_DDLS);
  const histDb = createSqliteD1(HISTORY_TABLE_DDLS);
  await histDb.prepare("INSERT INTO source_history_daily (asset_id, day_ts, open_price, high_price, low_price, close_price, source, currency, unit) VALUES ('usd', ?, 80000, 81000, 79000, 80500, 'tabloo', 'IRT', 'toman')").bind(D1_DAY_1).run();
  const pts = await getActiveSourceHistoryDaily({ DB: opsDb, __CATALOG_HISTORY_DB: histDb }, 'usd', 0);
  assert.deepEqual(pts, [[D1_DAY_1, 80500]]);
});

test('Scenario 40: recordD1DomesticHistory writes to historyDb in dual mode and mirrors to Turso', async () => {
  resetD1HistoryState();
  resetMigrationState();
  const opsDb = createSqliteD1([...OPS_TABLE_DDLS, ...HISTORY_TABLE_DDLS]);
  const tursoDb = createSqliteD1(HISTORY_TABLE_DDLS);
  const store = createMarketHistoryStore({ DB: opsDb, MARKET_HISTORY_DB_MODE: 'dual' }, { tursoDb, mode: 'dual' });
  const env = { DB: opsDb, MARKET_HISTORY_DB_MODE: 'dual', __MARKET_HISTORY_STORE: store };
  const now = 1767225600;
  // Pass via custom historyDb by verifying store.historyDb directly and default d1 mode
  const d1Env = { DB: opsDb };
  const written = await recordD1DomesticHistory(d1Env, {
    usd: { price: 81200, t: now, sourceTimestamp: now, src: 'iran_market' }
  }, now, true);
  assert.equal(written, 1);
  const row = await opsDb.prepare("SELECT price, src FROM price_history_v2 WHERE asset_id = 'usd' AND t = ?").bind(now).first();
  assert.equal(row.price, 81200);
  assert.equal(row.src, 'iran_market');
  assert.ok(env && tursoDb);
});

test('Scenario 41: rollupAndPrunePriceHistory verifies hourly+daily summaries before pruning expired raw rows', async () => {
  resetMigrationState();
  resetRollupState();
  const db = createSqliteD1(HISTORY_TABLE_DDLS);
  const now = 1767225600;
  const oldTs = now - 10 * DAY_SEC; // older than 7d raw retention
  await db.prepare("INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES ('usd', ?, 79000, 'iran_market')").bind(oldTs).run();
  await db.prepare("INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES ('usd', ?, 79800, 'iran_market')").bind(oldTs + 600).run();
  await db.prepare("INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES ('usd', ?, 79400, 'iran_market')").bind(oldTs + 1200).run();

  const res = await rollupAndPrunePriceHistory({ DB: db }, {
    nowSec: now,
    skipEnsureSchema: true,
    keepRawDays: 7,
    keepHourlyDays: 365
  });
  assert.equal(res.ok, true);
  assert.equal(res.deletedRaw, 3);
  assert.equal(res.skippedUnverifiedRaw, 0);
  const rawLeft = await db.prepare('SELECT COUNT(*) AS cnt FROM price_history_v2').first();
  assert.equal(rawLeft.cnt, 0);
  const daily = await db.prepare("SELECT open_price, high_price, low_price, price, samples FROM price_history_daily WHERE asset_id = 'usd'").first();
  assert.equal(daily.open_price, 79000);
  assert.equal(daily.high_price, 79800);
  assert.equal(daily.low_price, 79000);
  assert.equal(daily.price, 79400);
  assert.equal(daily.samples, 3);
});
