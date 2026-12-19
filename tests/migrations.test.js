import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  REQUIRED_SCHEMA_COLUMNS,
  CURRENT_SCHEMA_FINGERPRINT,
  ensureDatabaseMigrations,
  getDatabaseMigrationStatus,
  resetMigrationState
} from '../src/worker/db/migrations.js';
import { __resetWorkerStateForTests } from '../src/worker.js';

const ROOT_DIR = process.cwd();
const MIGRATIONS_DIR = path.join(ROOT_DIR, 'migrations');
const WORKER_SRC_DIR = path.join(ROOT_DIR, 'src', 'worker');

function createSqliteD1Wrapper(db) {
  return {
    prepare(sql) {
      let params = [];
      const stmt = {
        bind(...args) {
          params = args;
          return stmt;
        },
        async first() {
          const row = db.prepare(sql).get(...params);
          return row === undefined ? null : row;
        },
        async all() {
          const results = db.prepare(sql).all(...params);
          return { results, success: true };
        },
        async run() {
          const info = db.prepare(sql).run(...params);
          return { success: true, meta: { changes: Number(info?.changes || 0) } };
        }
      };
      return stmt;
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.all());
      return out;
    }
  };
}

function collectJsFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectJsFiles(full));
    else if (entry.name.endsWith('.js')) files.push(full);
  }
  return files.sort();
}

test('migrations: all SQL files and schema.sql contain zero destructive DDL/DML statements', () => {
  const migrationFiles = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  assert.deepEqual(migrationFiles, [
    '001_fix.sql',
    '002_admin_roles.sql',
    '003_legacy_columns.sql',
    '004_schema_reconcile.sql',
    '005_android_app_auth.sql',
    '006_price_history_source.sql',
    '007_price_history_rollups.sql',
    '008_rollup_timestamps.sql',
    '009_timeframe_buckets.sql',
    '010_asset_catalog_and_sources.sql'
  ]);

  const targets = [
    path.join(ROOT_DIR, 'schema.sql'),
    ...migrationFiles.map((f) => path.join(MIGRATIONS_DIR, f))
  ];

  for (const filePath of targets) {
    const raw = fs.readFileSync(filePath, 'utf8');
    const nonComment = raw
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');
    const label = path.relative(ROOT_DIR, filePath);
    assert.equal(
      /\b(?:DROP\s+TABLE|DROP\s+COLUMN|DROP\s+INDEX|TRUNCATE|DELETE\s+FROM|REPLACE\s+INTO)\b/i.test(nonComment),
      false,
      `Destructive SQL statement detected in ${label}`
    );
  }
});

test('migrations: schema.sql, cumulative SQL migrations (001->002->004->005->006), REQUIRED_SCHEMA_COLUMNS, and Worker queries align cleanly', () => {
  // 1. Fresh DB from schema.sql
  const schemaDb = new DatabaseSync(':memory:');
  schemaDb.exec(fs.readFileSync(path.join(ROOT_DIR, 'schema.sql'), 'utf8'));

  // 2. Fresh DB from cumulative SQL migration chain (excluding legacy-only manual guide 003)
  const migDb = new DatabaseSync(':memory:');
  for (const file of [
    '001_fix.sql',
    '002_admin_roles.sql',
    '004_schema_reconcile.sql',
    '005_android_app_auth.sql',
    '006_price_history_source.sql',
    '007_price_history_rollups.sql',
    '008_rollup_timestamps.sql',
    '009_timeframe_buckets.sql',
    '010_asset_catalog_and_sources.sql'
  ]) {
    migDb.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
  }

  const getTables = (db) =>
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => r.name);

  const getIndexes = (db) =>
    db
      .prepare("SELECT name, tbl_name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => `${r.tbl_name}:${r.name}`);

  const schemaTables = getTables(schemaDb);
  const migTables = getTables(migDb);
  const requiredTables = Object.keys(REQUIRED_SCHEMA_COLUMNS).sort();

  assert.deepEqual(schemaTables, requiredTables, 'schema.sql tables must match REQUIRED_SCHEMA_COLUMNS');
  assert.deepEqual(migTables, requiredTables, 'Cumulative migrations must produce exact REQUIRED_SCHEMA_COLUMNS tables');
  assert.equal(schemaTables.length, 31, 'Expected 31 D1 tables matching fingerprint ' + CURRENT_SCHEMA_FINGERPRINT);

  let totalCols = 0;
  for (const tbl of requiredTables) {
    const schemaCols = schemaDb.prepare(`PRAGMA table_info(${tbl})`).all().map((c) => c.name);
    const migCols = migDb.prepare(`PRAGMA table_info(${tbl})`).all().map((c) => c.name);
    assert.deepEqual(schemaCols, REQUIRED_SCHEMA_COLUMNS[tbl], `schema.sql columns mismatch for ${tbl}`);
    assert.deepEqual(migCols, REQUIRED_SCHEMA_COLUMNS[tbl], `migrations columns mismatch for ${tbl}`);
    totalCols += schemaCols.length;
  }
  assert.equal(totalCols, 260, 'Expected 260 total columns across 31 tables');

  const schemaIndexes = getIndexes(schemaDb);
  const migIndexes = getIndexes(migDb);
  assert.deepEqual(migIndexes, schemaIndexes, 'Cumulative migrations indexes must match schema.sql');
  assert.equal(schemaIndexes.length, 27, 'Expected 27 explicit named indexes');

  // Verify every table queried by src/worker/ SQL statements is defined in schema.sql
  const knownTables = new Set([...schemaTables, 'sqlite_master']);
  const sqlTableMentions = new Set();
  const nonTableTokens = new Set(['if', 'not', 'exists', 'or', 'replace', 'ignore', 'set', 'values', 'select', 'where', 'and', 'excluded']);
  for (const file of collectJsFiles(WORKER_SRC_DIR)) {
    const src = fs.readFileSync(file, 'utf8');
    // Extract SQL string arguments passed to prepare()/exec() calls
    for (const stmtMatch of src.matchAll(/\.(?:prepare|exec)\(\s*(['"`])([\s\S]*?)\1/g)) {
      const sqlText = stmtMatch[2];
      for (const tblMatch of sqlText.matchAll(/\b(?:FROM|INTO|UPDATE|JOIN)\s+([a-z_][a-z0-9_]*)\b/gi)) {
        const tbl = tblMatch[1].toLowerCase();
        if (!nonTableTokens.has(tbl)) {
          sqlTableMentions.add(tbl);
        }
      }
    }
  }
  assert.ok(sqlTableMentions.size >= 10, `Expected >=10 Worker SQL tables discovered, found ${sqlTableMentions.size}`);
  for (const tbl of sqlTableMentions) {
    assert.ok(knownTables.has(tbl), `Worker queries table "${tbl}" which is missing from schema`);
  }
});

test('migrations: audits idempotency of SQL files and proves runtime ensureDatabaseMigrations handles both legacy and fresh DBs safely', async () => {
  // 1. Idempotent SQL files can be safely executed repeatedly on an empty or initialized DB
  for (const file of ['001_fix.sql', '002_admin_roles.sql', '004_schema_reconcile.sql', '005_android_app_auth.sql', '007_price_history_rollups.sql', '009_timeframe_buckets.sql', '010_asset_catalog_and_sources.sql']) {
    const db = new DatabaseSync(':memory:');
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    assert.doesNotThrow(() => db.exec(sql), `First run failed for ${file}`);
    assert.doesNotThrow(() => db.exec(sql), `Second run failed (non-idempotent) for ${file}`);
  }

  // 2. Documented non-idempotent ALTER TABLE ADD COLUMN boundaries (SQLite lacks ADD COLUMN IF NOT EXISTS)
  const post001Db = new DatabaseSync(':memory:');
  post001Db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, '001_fix.sql'), 'utf8'));
  assert.throws(
    () => post001Db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, '003_legacy_columns.sql'), 'utf8')),
    /duplicate column name/i,
    '003_legacy_columns.sql uses unconditional ALTER TABLE and fails if run after 001_fix.sql'
  );

  const post004Db = new DatabaseSync(':memory:');
  post004Db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, '004_schema_reconcile.sql'), 'utf8'));
  assert.throws(
    () => post004Db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, '006_price_history_source.sql'), 'utf8')),
    /duplicate column name: src/i,
    '006_price_history_source.sql uses unconditional ALTER TABLE ADD COLUMN src and fails if 004 already created price_history_v2 with src'
  );

  // 3. Runtime ensureDatabaseMigrations safely reconciles empty, post-001, post-004, and post-007 DBs idempotently
  for (const label of ['empty', 'post-001', 'post-004', 'post-007']) {
    __resetWorkerStateForTests();
    resetMigrationState();
    const db = new DatabaseSync(':memory:');
    if (label === 'post-001') {
      db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, '001_fix.sql'), 'utf8'));
    } else if (label === 'post-004') {
      db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, '004_schema_reconcile.sql'), 'utf8'));
    } else if (label === 'post-007') {
      db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, '004_schema_reconcile.sql'), 'utf8'));
      db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, '005_android_app_auth.sql'), 'utf8'));
      db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, '007_price_history_rollups.sql'), 'utf8'));
    }

    const DB = createSqliteD1Wrapper(db);
    const run1 = await ensureDatabaseMigrations({ DB }, { force: true });
    assert.equal(run1.ok, true, `ensureDatabaseMigrations failed on ${label} DB: ${JSON.stringify(run1.errors)}`);
    assert.equal(run1.healthy, true);

    const run2 = await ensureDatabaseMigrations({ DB }, { force: true });
    assert.equal(run2.ok, true);
    assert.deepEqual(run2.addedColumns, [], `Second run on ${label} DB must add 0 columns`);

    const status = await getDatabaseMigrationStatus({ DB });
    assert.equal(status.healthy, true);
    assert.deepEqual(status.missingTables, []);
    assert.deepEqual(status.missingColumns, []);
    assert.deepEqual(status.missingIndexes, []);
  }
});
