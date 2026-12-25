import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { build as esbuild } from 'esbuild';

import {
  TURSO_PIPELINE_PATH,
  DEFAULT_TURSO_TIMEOUT_MS,
  TursoDatabaseError,
  normalizeTursoPipelineUrl,
  encodeHranaValue,
  decodeHranaValue,
  mapHranaStmtResultToD1,
  createTursoMarketDb,
  getTursoMarketConfigFromEnv,
  validateTursoMarketConfig,
  createTursoMarketDbFromEnv,
  isGuaranteedPreConnectError,
  classifyHttpExecutionState,
  extractSqlTableNames,
  analyzeSqlStatement,
  isWriteSql,
  sqlExpectsRows,
  sanitizeSensitiveText
} from '../src/worker/db/turso-market-db.js';

import {
  DEFAULT_MARKET_HISTORY_DB_MODE,
  MARKET_HISTORY_DB_MODES,
  MARKET_HISTORY_TABLES,
  LEGACY_MARKET_HISTORY_TABLES,
  IMPORTER_DB_BOUNDARY,
  classifyTableDomain,
  classifyTursoFallbackEligibility,
  resolveMarketHistoryMode,
  getMarketHistoryDbMode,
  isWriteSqlStatement,
  createMarketHistoryStore,
  resolveHistoryAndOpsDbs
} from '../src/worker/db/market-history-store.js';

import {
  MIRROR_FAILURE_KEY_PREFIX,
  RECONCILIATION_SCHEMA_VERSION,
  HARD_MAX_RECONCILE_ROWS,
  HARD_MAX_PAGE_SIZE,
  MARKET_HISTORY_TABLE_SPECS,
  canonicalSerializeValue,
  compareSqlScalar,
  valuesEqual,
  sanitizeScalarKey,
  sanitizeLogicalKeys,
  analyzeLogicalWrite,
  extractLogicalKeysFromSql,
  createMirrorFailureLedger,
  summarizeTableForReconciliation,
  reconcileTableData,
  reconcileAllMarketHistoryTables
} from '../src/worker/db/market-history-sync.js';

const ROOT_DIR = process.cwd();
const TURSO_MIGRATION_PATH = path.join(ROOT_DIR, 'migrations', 'turso', '001_market_history.sql');
const D1_SCHEMA_PATH = path.join(ROOT_DIR, 'schema.sql');
const D1_MIGRATIONS_DIR = path.join(ROOT_DIR, 'migrations');

const EXPECTED_HISTORY_TABLES = [
  'price_history_v2',
  'price_history_hourly',
  'price_history_4h',
  'price_history_8h',
  'price_history_daily',
  'price_history_3d',
  'source_history_daily'
];

const EXPECTED_HISTORY_INDEXES = [
  'idx_ph2_t',
  'idx_phh_bucket',
  'idx_ph4h_bucket',
  'idx_ph8h_bucket',
  'idx_phd_day',
  'idx_ph3d_bucket',
  'idx_shd_day',
  'idx_shd_asset_src'
];

function makeJsonResponse(body, { status = 200, ok = status >= 200 && status < 300 } = {}) {
  return {
    ok,
    status,
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    }
  };
}

function makeExecutePipelineOk(stmtResult) {
  return {
    baton: null,
    base_url: null,
    results: [
      {
        type: 'ok',
        response: { type: 'execute', result: stmtResult }
      },
      {
        type: 'ok',
        response: { type: 'close' }
      }
    ]
  };
}

function makeFakeD1(label = 'd1') {
  const calls = [];
  function makeStmt(sql, params = []) {
    return {
      __label: label,
      sql,
      params: params.slice(),
      bind(...args) {
        return makeStmt(sql, args);
      },
      async all() {
        calls.push({ op: 'all', sql, params });
        return { results: [{ source: label, sql }], success: true, meta: { changes: 0 } };
      },
      async first(colName) {
        calls.push({ op: 'first', sql, params, colName });
        const row = { source: label, value: 42 };
        return colName ? row[colName] ?? null : row;
      },
      async run() {
        calls.push({ op: 'run', sql, params });
        return { results: [], success: true, meta: { changes: 1, changed_db: true } };
      }
    };
  }
  return {
    calls,
    prepare(sql) {
      return makeStmt(sql, []);
    },
    async batch(stmts) {
      calls.push({ op: 'batch', count: stmts.length, sqls: stmts.map((s) => s.sql) });
      return stmts.map((s) => ({
        results: [{ source: label, sql: s.sql }],
        success: true,
        meta: { changes: isWriteSqlStatement(s.sql) ? 1 : 0 }
      }));
    },
    async exec(sql) {
      calls.push({ op: 'exec', sql });
      const count = String(sql || '').split(';').map((s) => s.trim()).filter(Boolean).length;
      return { count, duration: 0, source: label };
    }
  };
}

// 1. Adapter construction, URL normalization, and config guards
test('turso adapter: normalizes libsql/https URLs and rejects unsafe or invalid configs', () => {
  assert.equal(
    normalizeTursoPipelineUrl('libsql://malet-market-history-org.turso.io'),
    `https://malet-market-history-org.turso.io${TURSO_PIPELINE_PATH}`
  );
  assert.equal(
    normalizeTursoPipelineUrl('https://malet-market-history-org.turso.io/'),
    `https://malet-market-history-org.turso.io${TURSO_PIPELINE_PATH}`
  );
  assert.equal(
    normalizeTursoPipelineUrl('https://malet-market-history-org.turso.io/v2/pipeline?foo=1#bar'),
    `https://malet-market-history-org.turso.io${TURSO_PIPELINE_PATH}`
  );
  assert.equal(
    normalizeTursoPipelineUrl('http://127.0.0.1:8080'),
    `http://127.0.0.1:8080${TURSO_PIPELINE_PATH}`
  );
  assert.equal(
    normalizeTursoPipelineUrl('http://turso.internal:8080', { allowInsecureHttp: true }),
    `http://turso.internal:8080${TURSO_PIPELINE_PATH}`
  );

  assert.throws(() => normalizeTursoPipelineUrl(''), (err) => err instanceof TursoDatabaseError && err.code === 'TURSO_CONFIG_ERROR');
  assert.throws(() => normalizeTursoPipelineUrl('http://example.com'), (err) => err.code === 'TURSO_CONFIG_ERROR');
  assert.throws(() => normalizeTursoPipelineUrl('ws://example.com'), (err) => err.code === 'TURSO_CONFIG_ERROR');
  assert.throws(() => normalizeTursoPipelineUrl('https://user:pass@example.com'), (err) => err.code === 'TURSO_CONFIG_ERROR');

  assert.throws(
    () => createTursoMarketDb({ url: 'libsql://db.turso.io', authToken: '' }),
    (err) => err.code === 'TURSO_CONFIG_ERROR'
  );
  assert.throws(
    () => createTursoMarketDb({ url: 'libsql://db.turso.io', authToken: 'bad\r\ntoken' }),
    (err) => err.code === 'TURSO_CONFIG_ERROR'
  );

  const db = createTursoMarketDb({
    url: 'libsql://malet-market-history-test.turso.io',
    authToken: 'test-token-value',
    fetchImpl: async () => makeJsonResponse(makeExecutePipelineOk({ cols: [], rows: [] }))
  });
  assert.equal(db.dialect, 'turso-hrana-v2');
  assert.equal(db.pipelineUrl, 'https://malet-market-history-test.turso.io/v2/pipeline');
  assert.equal(DEFAULT_TURSO_TIMEOUT_MS, 10000);
});

// 2. Hrana v2 request payload format
test('turso adapter: sends official Hrana v2 /v2/pipeline POST payload with Bearer auth', async () => {
  let captured = null;
  const db = createTursoMarketDb({
    url: 'libsql://malet-market-history-test.turso.io',
    authToken: 'unit-test-secret-token',
    fetchImpl: async (url, init) => {
      captured = { url, init, body: JSON.parse(init.body) };
      return makeJsonResponse(
        makeExecutePipelineOk({
          cols: [{ name: 'asset_id', decltype: 'TEXT' }, { name: 'price', decltype: 'REAL' }],
          rows: [[{ type: 'text', value: 'usd' }, { type: 'float', value: 89500.5 }]],
          affected_row_count: 0,
          rows_read: 1,
          rows_written: 0,
          query_duration_ms: 1.25
        })
      );
    }
  });

  const res = await db
    .prepare('SELECT asset_id, price FROM price_history_v2 WHERE asset_id = ? AND t >= ?')
    .bind('usd', 1735000000)
    .all();

  assert.equal(captured.url, 'https://malet-market-history-test.turso.io/v2/pipeline');
  assert.equal(captured.init.method, 'POST');
  assert.equal(captured.init.headers.authorization, 'Bearer unit-test-secret-token');
  assert.equal(captured.init.headers['content-type'], 'application/json');
  assert.equal(captured.init.headers.accept, 'application/json');
  assert.deepEqual(captured.body, {
    requests: [
      {
        type: 'execute',
        stmt: {
          sql: 'SELECT asset_id, price FROM price_history_v2 WHERE asset_id = ? AND t >= ?',
          args: [
            { type: 'text', value: 'usd' },
            { type: 'integer', value: '1735000000' }
          ],
          want_rows: true
        }
      },
      { type: 'close' }
    ]
  });
  assert.equal(res.success, true);
  assert.deepEqual(res.results, [{ asset_id: 'usd', price: 89500.5 }]);
});

// 3. bind() immutability & encoding/decoding of SQL parameters
test('turso adapter: bind() is immutable and encodes/decodes all Hrana v2 value types', async () => {
  const bytes = new Uint8Array([0, 1, 2, 255]);
  assert.deepEqual(encodeHranaValue(null), { type: 'null' });
  assert.deepEqual(encodeHranaValue(undefined), { type: 'null' });
  assert.deepEqual(encodeHranaValue(true), { type: 'integer', value: '1' });
  assert.deepEqual(encodeHranaValue(false), { type: 'integer', value: '0' });
  assert.deepEqual(encodeHranaValue(42), { type: 'integer', value: '42' });
  assert.deepEqual(encodeHranaValue(9007199254740993n), { type: 'integer', value: '9007199254740993' });
  assert.deepEqual(encodeHranaValue(12.345), { type: 'float', value: 12.345 });
  assert.deepEqual(encodeHranaValue('سلام'), { type: 'text', value: 'سلام' });
  assert.deepEqual(encodeHranaValue(bytes), { type: 'blob', base64: 'AAEC/w==' });
  assert.deepEqual(encodeHranaValue(bytes.buffer), { type: 'blob', base64: 'AAEC/w==' });

  assert.throws(() => encodeHranaValue(NaN), (err) => err.code === 'TURSO_BIND_ERROR');
  assert.throws(() => encodeHranaValue(Infinity), (err) => err.code === 'TURSO_BIND_ERROR');
  assert.throws(() => encodeHranaValue({ nested: 1 }), (err) => err.code === 'TURSO_BIND_ERROR');
  assert.throws(() => encodeHranaValue(9223372036854775808n), (err) => err.code === 'TURSO_BIND_ERROR');

  assert.equal(decodeHranaValue({ type: 'null' }), null);
  assert.equal(decodeHranaValue({ type: 'integer', value: '123' }), 123);
  assert.equal(decodeHranaValue({ type: 'integer', value: '9007199254740993' }), '9007199254740993');
  assert.equal(
    decodeHranaValue({ type: 'integer', value: '9007199254740993' }, { unsafeIntMode: 'bigint' }),
    9007199254740993n
  );
  assert.equal(decodeHranaValue({ type: 'float', value: 91234.5678 }), 91234.5678);
  assert.equal(decodeHranaValue({ type: 'text', value: 'IRT' }), 'IRT');
  assert.deepEqual(decodeHranaValue({ type: 'blob', base64: 'AAEC/w==' }), bytes);

  const seenArgs = [];
  const db = createTursoMarketDb({
    url: 'libsql://test.turso.io',
    authToken: 'tok',
    fetchImpl: async (_url, init) => {
      const payload = JSON.parse(init.body);
      seenArgs.push(payload.requests[0].stmt.args);
      return makeJsonResponse(makeExecutePipelineOk({ cols: [], rows: [], affected_row_count: 1 }));
    }
  });
  const base = db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)');
  const s1 = base.bind('usd', 100, 80000.25, 'a');
  const s2 = base.bind('eur', 200, 90000.75, 'b');
  await s1.run();
  await s2.run();

  assert.equal(base.params.length, 0);
  assert.equal(seenArgs[0][0].value, 'usd');
  assert.equal(seenArgs[1][0].value, 'eur');
  assert.throws(() => db.prepare('   '), (err) => err.code === 'TURSO_INVALID_SQL');
});

// 4. all(), first(), run(), batch(), exec()
test('turso adapter: supports all(), first(), run(), transactional batch(), and exec()', async () => {
  const requestsLog = [];
  const db = createTursoMarketDb({
    url: 'libsql://test.turso.io',
    authToken: 'tok',
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      requestsLog.push(body);
      const req = body.requests[0];
      if (req.type === 'execute') {
        if (req.stmt.want_rows) {
          if (req.stmt.sql.includes('EMPTY')) {
            return makeJsonResponse(
              makeExecutePipelineOk({ cols: [{ name: 'price' }], rows: [] })
            );
          }
          return makeJsonResponse(
            makeExecutePipelineOk({
              cols: [{ name: 'asset_id' }, { name: 'price' }],
              rows: [
                [{ type: 'text', value: 'gold18' }, { type: 'float', value: 5123456.78 }],
                [{ type: 'text', value: 'usd' }, { type: 'float', value: 89123.45 }]
              ],
              affected_row_count: 0,
              rows_read: 2
            })
          );
        }
        return makeJsonResponse(
          makeExecutePipelineOk({
            affected_row_count: 1,
            last_insert_rowid: '77',
            rows_written: 1
          })
        );
      }
      if (req.type === 'batch') {
        const steps = req.batch.steps;
        return makeJsonResponse({
          results: [
            {
              type: 'ok',
              response: {
                type: 'batch',
                result: {
                  step_results: steps.map((step, idx) => {
                    if (step.stmt.sql === 'BEGIN' || step.stmt.sql === 'COMMIT') {
                      return { cols: [], rows: [], affected_row_count: 0 };
                    }
                    if (step.stmt.sql === 'ROLLBACK') return null;
                    if (step.stmt.want_rows) {
                      return {
                        cols: [{ name: 'n' }],
                        rows: [[{ type: 'integer', value: String(idx) }]],
                        affected_row_count: 0
                      };
                    }
                    return { affected_row_count: 1, last_insert_rowid: String(idx) };
                  }),
                  step_errors: steps.map(() => null)
                }
              }
            },
            { type: 'ok', response: { type: 'close' } }
          ]
        });
      }
      if (req.type === 'sequence') {
        return makeJsonResponse({
          results: [
            { type: 'ok', response: { type: 'sequence' } },
            { type: 'ok', response: { type: 'close' } }
          ]
        });
      }
      throw new Error('Unexpected request');
    }
  });

  const allRes = await db.prepare('SELECT asset_id, price FROM price_history_v2').all();
  assert.equal(allRes.results.length, 2);
  assert.equal(allRes.results[0].asset_id, 'gold18');

  const firstRow = await db.prepare('SELECT asset_id, price FROM price_history_v2').first();
  assert.deepEqual(firstRow, { asset_id: 'gold18', price: 5123456.78 });

  const firstCol = await db.prepare('SELECT asset_id, price FROM price_history_v2').first('price');
  assert.equal(firstCol, 5123456.78);

  const missingCol = await db.prepare('SELECT asset_id, price FROM price_history_v2').first('nope');
  assert.equal(missingCol, null);

  const emptyFirst = await db.prepare('SELECT price FROM EMPTY').first();
  assert.equal(emptyFirst, null);

  const runRes = await db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').bind('usd', 1, 2, 's').run();
  assert.equal(requestsLog.at(-1).requests[0].stmt.want_rows, false);
  assert.equal(runRes.meta.changes, 1);
  assert.equal(runRes.meta.last_row_id, 77);
  assert.equal(runRes.meta.changed_db, true);

  // Empty batch does not make a network call
  const beforeEmptyBatch = requestsLog.length;
  assert.deepEqual(await db.batch([]), []);
  assert.equal(requestsLog.length, beforeEmptyBatch);

  // Transactional batch wraps with BEGIN / conditional user steps / COMMIT / conditional ROLLBACK
  const batchRes = await db.batch([
    db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').bind('usd', 10, 100, 's'),
    db.prepare('SELECT 1 AS n')
  ]);
  const batchSteps = requestsLog.at(-1).requests[0].batch.steps;
  assert.equal(batchSteps.length, 5);
  assert.equal(batchSteps[0].stmt.sql, 'BEGIN');
  assert.deepEqual(batchSteps[1].condition, { type: 'ok', step: 0 });
  assert.deepEqual(batchSteps[2].condition, { type: 'ok', step: 1 });
  assert.equal(batchSteps[3].stmt.sql, 'COMMIT');
  assert.deepEqual(batchSteps[3].condition, { type: 'ok', step: 2 });
  assert.equal(batchSteps[4].stmt.sql, 'ROLLBACK');
  assert.deepEqual(batchSteps[4].condition, { type: 'not', cond: { type: 'ok', step: 3 } });

  assert.equal(batchRes.length, 2);
  assert.equal(batchRes[0].meta.changes, 1);
  assert.deepEqual(batchRes[1].results, [{ n: 2 }]);

  const execRes = await db.exec('SELECT 1; SELECT 2;');
  assert.equal(execRes.count, 2);
  assert.equal(requestsLog.at(-1).requests[0].type, 'sequence');
});

// 5. meta.changes fidelity (critical for INSERT OR IGNORE semantics)
test('turso adapter: maps meta.changes accurately for duplicate INSERT OR IGNORE and normal writes', () => {
  const duplicate = mapHranaStmtResultToD1(
    {
      affected_row_count: 0,
      last_insert_rowid: '0',
      rows_read: 1,
      rows_written: 0,
      query_duration_ms: 0.42
    },
    { wantRows: false }
  );
  assert.equal(duplicate.success, true);
  assert.equal(duplicate.meta.changes, 0);
  assert.equal(duplicate.meta.changed_db, false);
  assert.equal(duplicate.meta.rows_read, 1);
  assert.equal(duplicate.meta.rows_written, 0);
  assert.equal(duplicate.meta.duration, 0.42);
  assert.equal(duplicate.meta.served_by, 'turso-hrana-v2');

  const inserted = mapHranaStmtResultToD1(
    {
      affected_row_count: 1,
      last_insert_rowid: '9007199254740995',
      rows_read: 0,
      rows_written: 2,
      replication_index: 12345
    },
    { wantRows: false }
  );
  assert.equal(inserted.meta.changes, 1);
  assert.equal(inserted.meta.changed_db, true);
  assert.equal(inserted.meta.last_row_id, '9007199254740995');
  assert.equal(inserted.meta.replication_index, '12345');
});

// 6. Network errors, HTTP 4xx/5xx, and Timeout handling (without leaking auth token)
test('turso adapter: handles network errors, HTTP errors, and timeouts without leaking token', async () => {
  const secretToken = 'super-secret-turso-token-xyz';

  const netDb = createTursoMarketDb({
    url: 'libsql://test.turso.io',
    authToken: secretToken,
    fetchImpl: async () => {
      throw new TypeError('fetch failed: DNS lookup error');
    }
  });
  await assert.rejects(
    () => netDb.prepare('SELECT 1').all(),
    (err) =>
      err instanceof TursoDatabaseError &&
      err.code === 'TURSO_NETWORK_ERROR' &&
      err.executionState === 'ambiguous' &&
      err.retryable === false &&
      !err.message.includes(secretToken)
  );

  const preConnectDb = createTursoMarketDb({
    url: 'libsql://test.turso.io',
    authToken: secretToken,
    fetchImpl: async () => {
      const cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      throw new TypeError('fetch failed', { cause });
    }
  });
  await assert.rejects(
    () => preConnectDb.prepare('SELECT 1').all(),
    (err) =>
      err instanceof TursoDatabaseError &&
      err.code === 'TURSO_NETWORK_ERROR' &&
      err.executionState === 'not_executed' &&
      err.retryable === true &&
      !err.message.includes(secretToken)
  );

  const http401Db = createTursoMarketDb({
    url: 'libsql://test.turso.io',
    authToken: secretToken,
    fetchImpl: async () => makeJsonResponse('Unauthorized', { status: 401, ok: false })
  });
  await assert.rejects(
    () => http401Db.prepare('SELECT 1').all(),
    (err) =>
      err.code === 'TURSO_HTTP_ERROR' &&
      err.status === 401 &&
      err.executionState === 'ambiguous' &&
      err.retryable === false &&
      !err.message.includes(secretToken)
  );

  const http503Db = createTursoMarketDb({
    url: 'libsql://test.turso.io',
    authToken: secretToken,
    fetchImpl: async () => makeJsonResponse('Service Unavailable', { status: 503, ok: false })
  });
  await assert.rejects(
    () => http503Db.prepare('SELECT 1').all(),
    (err) =>
      err.code === 'TURSO_HTTP_ERROR' &&
      err.status === 503 &&
      err.executionState === 'ambiguous' &&
      err.retryable === true
  );

  const timeoutDb = createTursoMarketDb({
    url: 'libsql://test.turso.io',
    authToken: secretToken,
    timeoutMs: 25,
    fetchImpl: async (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const abortErr = new Error('aborted');
          abortErr.name = 'AbortError';
          reject(abortErr);
        });
      })
  });
  await assert.rejects(
    () => timeoutDb.prepare('SELECT 1').all(),
    (err) => err.code === 'TURSO_TIMEOUT' && err.retryable === true
  );
});

// 7. Invalid / incomplete responses & partial pipeline / batch failure detection
test('turso adapter: rejects invalid JSON, incomplete envelopes, pipeline errors, and partial batch failures', async () => {
  const cases = [
    { name: 'invalid JSON', body: '{not-json', code: 'TURSO_INVALID_JSON' },
    { name: 'missing results array', body: { ok: true }, code: 'TURSO_INVALID_RESPONSE' },
    { name: 'mismatched result length', body: { results: [{ type: 'ok', response: { type: 'execute', result: { cols: [], rows: [] } } }] }, code: 'TURSO_INVALID_RESPONSE' },
    {
      name: 'error inside close step',
      body: {
        results: [
          { type: 'ok', response: { type: 'execute', result: { cols: [], rows: [] } } },
          { type: 'error', error: { message: 'close failed', code: 'STREAM_ERR' } }
        ]
      },
      code: 'TURSO_PIPELINE_ERROR'
    },
    {
      name: 'missing cols/rows on wantRows=true',
      body: makeExecutePipelineOk({ affected_row_count: 0 }),
      code: 'TURSO_INVALID_RESPONSE'
    },
    {
      name: 'row width mismatch',
      body: makeExecutePipelineOk({ cols: [{ name: 'a' }, { name: 'b' }], rows: [[{ type: 'text', value: 'only-one' }]] }),
      code: 'TURSO_INVALID_RESPONSE'
    },
    {
      name: 'unknown cell type',
      body: makeExecutePipelineOk({ cols: [{ name: 'a' }], rows: [[{ type: 'mystery', value: 1 }]] }),
      code: 'TURSO_INVALID_RESPONSE'
    }
  ];

  for (const tc of cases) {
    const db = createTursoMarketDb({
      url: 'libsql://test.turso.io',
      authToken: 'tok',
      fetchImpl: async () => makeJsonResponse(tc.body)
    });
    await assert.rejects(
      () => db.prepare('SELECT a FROM t').all(),
      (err) => err instanceof TursoDatabaseError && err.code === tc.code,
      `Failed case: ${tc.name}`
    );
  }

  // Partial batch failure (step 1 failed, ROLLBACK ran) must throw, never look successful
  const failingBatchDb = createTursoMarketDb({
    url: 'libsql://test.turso.io',
    authToken: 'tok',
    fetchImpl: async () =>
      makeJsonResponse({
        results: [
          {
            type: 'ok',
            response: {
              type: 'batch',
              result: {
                step_results: [{ cols: [], rows: [] }, null, null, null, { cols: [], rows: [] }],
                step_errors: [null, { message: 'UNIQUE constraint failed', code: 'SQLITE_CONSTRAINT' }, null, null, null]
              }
            }
          },
          { type: 'ok', response: { type: 'close' } }
        ]
      })
  });
  await assert.rejects(
    () => failingBatchDb.batch([failingBatchDb.prepare('INSERT INTO t VALUES (1)'), failingBatchDb.prepare('INSERT INTO t VALUES (2)')]),
    (err) => err.code === 'TURSO_BATCH_STEP_ERROR' && err.stepIndex === 0 && err.remoteCode === 'SQLITE_CONSTRAINT'
  );

  // Batch missing COMMIT result must throw TURSO_BATCH_INCOMPLETE
  const missingCommitDb = createTursoMarketDb({
    url: 'libsql://test.turso.io',
    authToken: 'tok',
    fetchImpl: async () =>
      makeJsonResponse({
        results: [
          {
            type: 'ok',
            response: {
              type: 'batch',
              result: {
                step_results: [{ cols: [], rows: [] }, { affected_row_count: 1 }, null, null],
                step_errors: [null, null, null, null]
              }
            }
          },
          { type: 'ok', response: { type: 'close' } }
        ]
      })
  });
  await assert.rejects(
    () => missingCommitDb.batch([missingCommitDb.prepare('INSERT INTO t VALUES (1)')]),
    (err) => err.code === 'TURSO_BATCH_INCOMPLETE'
  );
});

// 8. Cloudflare Workers compatibility (neutral/workerd bundle with zero node:* imports)
test('turso adapter & store: bundle cleanly for Cloudflare Workers with zero node:* dependencies', async () => {
  const result = await esbuild({
    entryPoints: [
      path.join(ROOT_DIR, 'src', 'worker', 'db', 'turso-market-db.js'),
      path.join(ROOT_DIR, 'src', 'worker', 'db', 'market-history-store.js')
    ],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    outdir: 'out',
    conditions: ['workerd', 'worker', 'browser', 'import'],
    target: ['es2022']
  });

  assert.equal(result.outputFiles.length, 2);
  for (const file of result.outputFiles) {
    assert.equal(
      /\bfrom\s+["']node:|import\(["']node:/i.test(file.text),
      false,
      `Unexpected Node.js built-in import in ${file.path}`
    );
  }
});

// 9. Decimal & numeric precision preservation
test('turso adapter: preserves decimal precision, negative zero, and unsafe 64-bit integers', async () => {
  const samples = [
    0.0000123456789,
    91234.56789012,
    5432100.25,
    123456789.012345
  ];
  for (const value of samples) {
    const encoded = encodeHranaValue(value);
    assert.deepEqual(encoded, { type: 'float', value });
    assert.equal(decodeHranaValue(encoded), value);
  }

  // -0 stays float so sign isn't silently converted to integer 0
  assert.deepEqual(encodeHranaValue(-0), { type: 'float', value: -0 });

  // Unsafe 64-bit integers are preserved losslessly as string or bigint
  const unsafe = '9223372036854775807';
  assert.equal(decodeHranaValue({ type: 'integer', value: unsafe }), unsafe);
  assert.equal(decodeHranaValue({ type: 'integer', value: unsafe }, { unsafeIntMode: 'bigint' }), 9223372036854775807n);
});

// 10. Turso schema exact 1:1 parity with active D1 schema & safety rules
test('turso schema: exact 1:1 parity with all 7 active D1 history tables, columns, PKs, defaults, and indexes', () => {
  const tursoSql = fs.readFileSync(TURSO_MIGRATION_PATH, 'utf8');
  const nonComment = tursoSql
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');

  assert.equal(
    /\b(?:DROP\s+TABLE|DROP\s+COLUMN|DROP\s+INDEX|TRUNCATE|DELETE\s+FROM|REPLACE\s+INTO|WITHOUT\s+ROWID)\b/i.test(nonComment),
    false,
    'Turso schema must be non-destructive and use standard rowid tables'
  );

  // Load Turso schema (twice to confirm idempotency)
  const tursoDb = new DatabaseSync(':memory:');
  tursoDb.exec(tursoSql);
  tursoDb.exec(tursoSql);

  // Load D1 schema.sql AND cumulative D1 migrations
  const d1SchemaDb = new DatabaseSync(':memory:');
  d1SchemaDb.exec(fs.readFileSync(D1_SCHEMA_PATH, 'utf8'));

  const d1MigDb = new DatabaseSync(':memory:');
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
    d1MigDb.exec(fs.readFileSync(path.join(D1_MIGRATIONS_DIR, file), 'utf8'));
  }

  const getTables = (db) =>
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => r.name);

  assert.deepEqual(getTables(tursoDb), [...EXPECTED_HISTORY_TABLES].sort());
  assert.equal(getTables(tursoDb).includes('price_history'), false);

  const getCols = (db, table) =>
    db.prepare(`PRAGMA table_info(${table})`).all().map((c) => ({
      cid: c.cid,
      name: c.name,
      type: c.type,
      notnull: c.notnull,
      dflt_value: c.dflt_value,
      pk: c.pk
    }));

  const getPkCols = (db, table) =>
    getCols(db, table)
      .filter((c) => c.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((c) => c.name);

  for (const table of EXPECTED_HISTORY_TABLES) {
    assert.deepEqual(getCols(tursoDb, table), getCols(d1SchemaDb, table), `Column parity mismatch vs schema.sql for ${table}`);
    assert.deepEqual(getCols(tursoDb, table), getCols(d1MigDb, table), `Column parity mismatch vs D1 migrations for ${table}`);
  }

  // Verify exact composite PK differences matching active D1 schema
  assert.deepEqual(getPkCols(tursoDb, 'price_history_v2'), ['asset_id', 't']);
  assert.deepEqual(getPkCols(tursoDb, 'price_history_hourly'), ['asset_id', 'bucket_ts', 'src']);
  assert.deepEqual(getPkCols(tursoDb, 'price_history_4h'), ['asset_id', 'bucket_ts']);
  assert.deepEqual(getPkCols(tursoDb, 'price_history_8h'), ['asset_id', 'bucket_ts']);
  assert.deepEqual(getPkCols(tursoDb, 'price_history_daily'), ['asset_id', 'day_ts', 'src']);
  assert.deepEqual(getPkCols(tursoDb, 'price_history_3d'), ['asset_id', 'bucket_ts']);
  assert.deepEqual(getPkCols(tursoDb, 'source_history_daily'), ['asset_id', 'day_ts', 'source']);

  // Verify all 8 explicit indexes exist with identical column lists
  const getExplicitIndexes = (db) =>
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex_%' ORDER BY name")
      .all()
      .map((r) => r.name);

  assert.deepEqual(getExplicitIndexes(tursoDb), [...EXPECTED_HISTORY_INDEXES].sort());
  for (const idxName of EXPECTED_HISTORY_INDEXES) {
    const tCols = tursoDb.prepare(`PRAGMA index_info(${idxName})`).all().map((r) => r.name);
    const dCols = d1SchemaDb.prepare(`PRAGMA index_info(${idxName})`).all().map((r) => r.name);
    assert.deepEqual(tCols, dCols, `Index column mismatch for ${idxName}`);
  }
});

// 11. Zero network requests to Turso in 'd1' mode + all 4 store modes tested
test('market history store: zero Turso network calls in d1 mode and proper dual/fallback/turso routing', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error('fetch must not be called in d1 mode');
  };

  try {
    const d1 = makeFakeD1('d1');
    const envWithTurso = {
      DB: d1,
      MARKET_HISTORY_DB_MODE: 'd1',
      TURSO_MARKET_DB_URL: 'libsql://should-not-be-called.turso.io',
      TURSO_MARKET_AUTH_TOKEN: 'unused-token'
    };
    const store = createMarketHistoryStore(envWithTurso);
    assert.equal(store.mode, 'd1');
    assert.equal(store.usesTurso, false);
    assert.equal(store.tursoDb, null);
    assert.equal(store.tursoConfigured, false);
    assert.equal(store.opsDb, d1);
    assert.equal(store.historyDb, d1);
    await store.historyDb.prepare('SELECT 1 FROM price_history_v2').all();
    assert.equal(fetchCalls, 0);
    assert.equal(d1.calls.length, 1);

    // Invalid mode fails safe to 'd1'
    const invalidStore = createMarketHistoryStore({ DB: d1, MARKET_HISTORY_DB_MODE: 'typo_mode' });
    assert.equal(invalidStore.mode, 'd1');
    assert.equal(invalidStore.invalidMode, true);
    assert.equal(invalidStore.usesTurso, false);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 'dual': reads from D1 only; writes go to D1 and best-effort mirror to Turso
  const d1 = makeFakeD1('d1');
  const turso = makeFakeD1('turso');
  const mirrorErrors = [];
  const dualStore = createMarketHistoryStore(
    { DB: d1, MARKET_HISTORY_DB_MODE: 'dual' },
    { tursoDb: turso, onMirrorError: (e) => mirrorErrors.push(e) }
  );
  assert.equal(dualStore.mode, 'dual');
  assert.equal(dualStore.usesTurso, true);
  assert.equal(dualStore.resolveDbForTable('assets'), d1);
  assert.equal(dualStore.resolveDbForTable('import_jobs'), d1);
  assert.equal(dualStore.resolveDbForTable('import_progress'), d1);
  assert.notEqual(dualStore.resolveDbForTable('source_history_daily'), d1);

  const readRes = await dualStore.historyDb.prepare('SELECT * FROM price_history_v2').all();
  assert.equal(readRes.results[0].source, 'd1');
  assert.equal(turso.calls.length, 0);

  await dualStore.historyDb.prepare('INSERT INTO price_history_v2 VALUES (1)').run();
  assert.equal(d1.calls.length, 2);
  assert.equal(turso.calls.length, 1);

  // Mirror failure must NOT fail primary D1 write
  const brokenTurso = {
    prepare() {
      return {
        bind() { return this; },
        async run() { throw new Error('turso mirror down'); }
      };
    },
    async batch() {
      throw new Error('turso batch mirror down');
    }
  };
  const dualResilient = createMarketHistoryStore(
    { DB: d1, MARKET_HISTORY_DB_MODE: 'dual' },
    { tursoDb: brokenTurso, onMirrorError: (e) => mirrorErrors.push(e) }
  );
  const okRun = await dualResilient.historyDb.prepare('INSERT INTO price_history_v2 VALUES (2)').run();
  assert.equal(okRun.success, true);
  assert.equal(mirrorErrors.length, 1);

  // 'turso_primary_d1_fallback': falls back to D1 on Turso failure
  const fallbacks = [];
  const fbStore = createMarketHistoryStore(
    { DB: d1, MARKET_HISTORY_DB_MODE: 'turso_primary_d1_fallback' },
    {
      tursoDb: {
        prepare() {
          return {
            bind() { return this; },
            async all() { throw new Error('turso unavailable'); },
            async first() { throw new Error('turso unavailable'); },
            async run() { throw new Error('turso unavailable'); }
          };
        },
        async batch() { throw new Error('turso batch unavailable'); }
      },
      onFallback: (e) => fallbacks.push(e)
    }
  );
  const fbRead = await fbStore.historyDb.prepare('SELECT * FROM price_history_daily').all();
  assert.equal(fbRead.results[0].source, 'd1');
  assert.equal(fallbacks.length, 1);

  // 'turso': throws TURSO_NOT_CONFIGURED when credentials are missing
  assert.throws(
    () => createMarketHistoryStore({ DB: d1, MARKET_HISTORY_DB_MODE: 'turso' }),
    (err) => err instanceof TursoDatabaseError && err.code === 'TURSO_NOT_CONFIGURED'
  );
  const tursoOnly = createMarketHistoryStore(
    { DB: d1, MARKET_HISTORY_DB_MODE: 'turso' },
    { tursoDb: turso }
  );
  assert.equal(tursoOnly.historyDb, turso);
  assert.equal(tursoOnly.opsDb, d1);
});

// 12. Default system behavior & importer opsDb/historyDb boundary unchanged
test('market history store: defaults to D1 with zero Turso env required and preserves table domain boundaries', () => {
  assert.equal(DEFAULT_MARKET_HISTORY_DB_MODE, 'd1');
  assert.deepEqual(MARKET_HISTORY_DB_MODES, ['d1', 'dual', 'turso_primary_d1_fallback', 'turso']);
  assert.deepEqual(MARKET_HISTORY_TABLES, EXPECTED_HISTORY_TABLES);
  assert.deepEqual(LEGACY_MARKET_HISTORY_TABLES, ['price_history']);

  const d1 = makeFakeD1('d1');
  assert.equal(getMarketHistoryDbMode({}), 'd1');
  assert.deepEqual(resolveMarketHistoryMode({}), { mode: 'd1', configuredMode: '', invalidMode: false });
  assert.equal(getTursoMarketConfigFromEnv({}).configured, false);
  assert.equal(createTursoMarketDbFromEnv({}), null);

  const split = resolveHistoryAndOpsDbs({ DB: d1 });
  assert.equal(split.mode, 'd1');
  assert.equal(split.opsDb, d1);
  assert.equal(split.historyDb, d1);
  assert.equal(split.tursoConfigured, false);
  assert.equal(split.usesTurso, false);
  assert.deepEqual(split.boundary, IMPORTER_DB_BOUNDARY);

  for (const t of EXPECTED_HISTORY_TABLES) {
    assert.equal(classifyTableDomain(t), 'history');
  }
  assert.equal(classifyTableDomain('price_history'), 'legacy_history');
  for (const t of ['assets', 'import_jobs', 'import_progress', 'sync_status', 'users', 'sessions']) {
    assert.equal(classifyTableDomain(t), 'ops');
  }
  assert.equal(classifyTableDomain('something_else'), 'unknown');
});

// 13. Timeout lifecycle: initial fetch, stalled response body reading, cancellation & resource cleanup
test('turso adapter: enforces timeout across initial fetch and response body reading with full abort/timer cleanup', async () => {
  // 13a. Timeout during initial HTTP response + verifies signal aborted
  let initialSignal = null;
  const initialTimeoutDb = createTursoMarketDb({
    url: 'libsql://test.turso.io',
    authToken: 'tok',
    timeoutMs: 30,
    fetchImpl: async (_url, init) => {
      initialSignal = init.signal;
      return new Promise(() => {}); // Never resolves (even without listening to abort)
    }
  });
  await assert.rejects(
    () => initialTimeoutDb.prepare('SELECT 1').all(),
    (err) =>
      err instanceof TursoDatabaseError &&
      err.code === 'TURSO_TIMEOUT' &&
      err.stage === 'network' &&
      err.executionState === 'ambiguous' &&
      err.retryable === true
  );
  assert.equal(initialSignal.aborted, true);

  // 13b. Timeout during response.text() when body stalls AND honors AbortSignal
  let bodySignal = null;
  let bodyCancelCount = 0;
  const abortAwareBodyTimeoutDb = createTursoMarketDb({
    url: 'libsql://test.turso.io',
    authToken: 'tok',
    timeoutMs: 30,
    fetchImpl: async (_url, init) => {
      bodySignal = init.signal;
      return {
        ok: true,
        status: 200,
        body: {
          cancel() {
            bodyCancelCount += 1;
            return Promise.resolve();
          }
        },
        text() {
          return new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              const e = new Error('body read aborted');
              e.name = 'AbortError';
              reject(e);
            }, { once: true });
          });
        }
      };
    }
  });
  await assert.rejects(
    () => abortAwareBodyTimeoutDb.prepare('SELECT 1').all(),
    (err) =>
      err instanceof TursoDatabaseError &&
      err.code === 'TURSO_TIMEOUT' &&
      err.stage === 'http' &&
      err.executionState === 'ambiguous' &&
      err.retryable === true
  );
  assert.equal(bodySignal.aborted, true);
  assert.ok(bodyCancelCount >= 1, 'Expected response.body.cancel() to be called on body timeout');

  // 13c. Timeout during response.text() when body IGNORES AbortSignal
  let ignoredBodySignal = null;
  let ignoredBodyCancelCount = 0;
  const stubbornBodyTimeoutDb = createTursoMarketDb({
    url: 'libsql://test.turso.io',
    authToken: 'tok',
    timeoutMs: 30,
    fetchImpl: async (_url, init) => {
      ignoredBodySignal = init.signal;
      return {
        ok: true,
        status: 200,
        body: {
          cancel() {
            ignoredBodyCancelCount += 1;
            return Promise.resolve();
          }
        },
        text() {
          return new Promise(() => {}); // Hangs indefinitely, ignores AbortSignal
        }
      };
    }
  });
  await assert.rejects(
    () => stubbornBodyTimeoutDb.prepare('INSERT INTO price_history_v2 VALUES (1, 2, 3, "x")').run(),
    (err) =>
      err instanceof TursoDatabaseError &&
      err.code === 'TURSO_TIMEOUT' &&
      err.stage === 'http' &&
      err.executionState === 'ambiguous'
  );
  assert.equal(ignoredBodySignal.aborted, true);
  assert.ok(ignoredBodyCancelCount >= 1, 'Expected response.body.cancel() to be called even when text() ignores AbortSignal');

  // 13d. Timer is cleared in both success and failure paths (no leaked timers)
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  let createdTimers = 0;
  let clearedTimers = 0;
  globalThis.setTimeout = (...args) => {
    createdTimers += 1;
    return origSetTimeout(...args);
  };
  globalThis.clearTimeout = (id) => {
    clearedTimers += 1;
    return origClearTimeout(id);
  };
  try {
    const okDb = createTursoMarketDb({
      url: 'libsql://test.turso.io',
      authToken: 'tok',
      timeoutMs: 5000,
      fetchImpl: async () => makeJsonResponse(makeExecutePipelineOk({ cols: [{ name: 'x' }], rows: [[{ type: 'integer', value: '1' }]] }))
    });
    const okRes = await okDb.prepare('SELECT 1 AS x').all();
    assert.deepEqual(okRes.results, [{ x: 1 }]);

    const badJsonDb = createTursoMarketDb({
      url: 'libsql://test.turso.io',
      authToken: 'tok',
      timeoutMs: 5000,
      fetchImpl: async () => makeJsonResponse('not-valid-json')
    });
    await assert.rejects(
      () => badJsonDb.prepare('SELECT 1 AS x').all(),
      (err) => err.code === 'TURSO_INVALID_JSON' && err.executionState === 'ambiguous'
    );
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
  assert.equal(createdTimers, 2);
  assert.equal(clearedTimers, 2);
});

// 14. Error executionState classification (pre-execution vs ambiguous vs remote SQL error)
test('turso adapter & store: classifies pre-execution, ambiguous, and remote SQL errors accurately', () => {
  assert.equal(isGuaranteedPreConnectError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })), true);
  assert.equal(isGuaranteedPreConnectError(new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } })), true);
  assert.equal(isGuaranteedPreConnectError(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })), false);
  assert.equal(isGuaranteedPreConnectError(Object.assign(new Error('aborted'), { name: 'AbortError' })), false);
  assert.equal(isGuaranteedPreConnectError(new TypeError('fetch failed')), false);

  assert.equal(classifyHttpExecutionState(401), 'ambiguous');
  assert.equal(classifyHttpExecutionState(403), 'ambiguous');
  assert.equal(classifyHttpExecutionState(404), 'ambiguous');
  assert.equal(classifyHttpExecutionState(405), 'ambiguous');
  assert.equal(classifyHttpExecutionState(413), 'ambiguous');
  assert.equal(classifyHttpExecutionState(415), 'ambiguous');
  assert.equal(classifyHttpExecutionState(429), 'ambiguous');
  assert.equal(classifyHttpExecutionState(400), 'failed_remote');
  assert.equal(classifyHttpExecutionState(422), 'failed_remote');
  assert.equal(classifyHttpExecutionState(408), 'ambiguous');
  assert.equal(classifyHttpExecutionState(500), 'ambiguous');
  assert.equal(classifyHttpExecutionState(502), 'ambiguous');
  assert.equal(classifyHttpExecutionState(503), 'ambiguous');
  assert.equal(classifyHttpExecutionState(504), 'ambiguous');

  // SQL/input errors never fall back on reads or writes
  for (const code of ['TURSO_PIPELINE_ERROR', 'TURSO_BATCH_STEP_ERROR', 'TURSO_BIND_ERROR', 'TURSO_INVALID_SQL', 'TURSO_INVALID_BATCH']) {
    const err = new TursoDatabaseError('bad', { code, executionState: code.includes('PIPELINE') || code.includes('STEP') ? 'failed_remote' : 'not_executed' });
    assert.equal(classifyTursoFallbackEligibility(err, { isWrite: false }).allow, false);
    assert.equal(classifyTursoFallbackEligibility(err, { isWrite: true }).allow, false);
  }

  // Verified pre-execution errors may safely fall back on both reads and writes
  const preExecErr = new TursoDatabaseError('refused', { code: 'TURSO_NETWORK_ERROR', executionState: 'not_executed' });
  assert.equal(classifyTursoFallbackEligibility(preExecErr, { isWrite: false }).allow, true);
  assert.equal(classifyTursoFallbackEligibility(preExecErr, { isWrite: true }).allow, true);

  // Ambiguous errors: allowed on reads, blocked on writes
  const ambiguousErr = new TursoDatabaseError('timeout', { code: 'TURSO_TIMEOUT', executionState: 'ambiguous' });
  assert.equal(classifyTursoFallbackEligibility(ambiguousErr, { isWrite: false }).allow, true);
  assert.equal(classifyTursoFallbackEligibility(ambiguousErr, { isWrite: true }).allow, false);

  // Hardened write detection including CTE writes and mutating PRAGMAs
  assert.equal(isWriteSqlStatement('SELECT * FROM price_history_v2 WHERE updated_at > 0'), false);
  assert.equal(isWriteSqlStatement('/* c */ WITH a AS (SELECT 1) SELECT * FROM a'), false);
  assert.equal(isWriteSqlStatement("SELECT 'INSERT INTO x' AS label"), false);
  assert.equal(isWriteSqlStatement('PRAGMA table_info(price_history_v2)'), false);
  assert.equal(isWriteSqlStatement('PRAGMA user_version = 2'), true);
  assert.equal(isWriteSqlStatement('WITH cte AS (SELECT 1) INSERT INTO price_history_v2 VALUES (1, 2, 3, "")'), true);
  assert.equal(isWriteSqlStatement('WITH cte AS (SELECT 1) UPDATE price_history_v2 SET price = 1'), true);
  assert.equal(isWriteSqlStatement('WITH cte AS (SELECT 1) DELETE FROM price_history_v2'), true);
});

// 15. Safe fallback enforcement in turso_primary_d1_fallback + unchanged d1/dual behavior
test('market history store: blocks unsafe write/SQL fallback to D1, allows safe read & pre-execution fallback, and preserves d1/dual', async () => {
  function makeFailingTurso(errFactory) {
    return {
      prepare() {
        return {
          bind() { return this; },
          async all() { throw errFactory(); },
          async first() { throw errFactory(); },
          async run() { throw errFactory(); }
        };
      },
      async batch() { throw errFactory(); }
    };
  }

  // 15a. Ambiguous timeout on write (run, batch, and CTE write via all) MUST NOT fall back to D1
  {
    const d1 = makeFakeD1('d1');
    const fallbacks = [];
    const blocked = [];
    const store = createMarketHistoryStore(
      { DB: d1, MARKET_HISTORY_DB_MODE: 'turso_primary_d1_fallback' },
      {
        tursoDb: makeFailingTurso(() => new TursoDatabaseError('body timeout', { code: 'TURSO_TIMEOUT', stage: 'http', executionState: 'ambiguous', retryable: true })),
        onFallback: (e) => fallbacks.push(e),
        onFallbackBlocked: (e) => blocked.push(e)
      }
    );

    await assert.rejects(
      () => store.historyDb.prepare('INSERT INTO price_history_v2 VALUES (1, 2, 3, "")').run(),
      (err) => err.code === 'TURSO_TIMEOUT'
    );
    await assert.rejects(
      () => store.historyDb.batch([
        store.historyDb.prepare('SELECT 1'),
        store.historyDb.prepare('UPDATE price_history_v2 SET price = 5 WHERE t = 1')
      ]),
      (err) => err.code === 'TURSO_TIMEOUT'
    );
    await assert.rejects(
      () => store.historyDb.prepare('WITH x AS (SELECT 1) INSERT INTO price_history_v2 VALUES (1, 2, 3, "")').all(),
      (err) => err.code === 'TURSO_TIMEOUT'
    );
    assert.equal(d1.calls.length, 0, 'D1 must NOT be called when write outcome is ambiguous');
    assert.equal(fallbacks.length, 0);
    assert.equal(blocked.length, 3);
    assert.ok(blocked.every((b) => b.reason === 'ambiguous_write_outcome'));

    // Safe read fallback (all, first, read-only batch) MUST still succeed on D1
    const rAll = await store.historyDb.prepare('SELECT * FROM price_history_v2').all();
    const rFirst = await store.historyDb.prepare('SELECT * FROM price_history_v2').first('source');
    const rBatch = await store.historyDb.batch([store.historyDb.prepare('SELECT 1'), store.historyDb.prepare('SELECT 2')]);
    assert.equal(rAll.results[0].source, 'd1');
    assert.equal(rFirst, 'd1');
    assert.equal(rBatch.length, 2);
    assert.equal(d1.calls.length, 3);
    assert.equal(fallbacks.length, 3);
  }

  // 15b. Verified pre-execution connection error (ECONNREFUSED) MAY fall back to D1 for writes & reads
  {
    const d1 = makeFakeD1('d1');
    const fallbacks = [];
    const blocked = [];
    const store = createMarketHistoryStore(
      { DB: d1, MARKET_HISTORY_DB_MODE: 'turso_primary_d1_fallback' },
      {
        tursoDb: makeFailingTurso(() => new TursoDatabaseError('refused', { code: 'TURSO_NETWORK_ERROR', executionState: 'not_executed', retryable: true })),
        onFallback: (e) => fallbacks.push(e),
        onFallbackBlocked: (e) => blocked.push(e)
      }
    );
    const writeRes = await store.historyDb.prepare('INSERT INTO price_history_v2 VALUES (1, 2, 3, "")').run();
    assert.equal(writeRes.success, true);
    assert.equal(d1.calls.length, 1);
    assert.equal(fallbacks.length, 1);
    assert.equal(blocked.length, 0);
  }

  // 15c. SQL / constraint errors MUST NOT fall back to D1 for reads OR writes
  {
    const d1 = makeFakeD1('d1');
    const fallbacks = [];
    const blocked = [];
    const store = createMarketHistoryStore(
      { DB: d1, MARKET_HISTORY_DB_MODE: 'turso_primary_d1_fallback' },
      {
        tursoDb: makeFailingTurso(() => new TursoDatabaseError('no such column', { code: 'TURSO_PIPELINE_ERROR', executionState: 'failed_remote' })),
        onFallback: (e) => fallbacks.push(e),
        onFallbackBlocked: (e) => blocked.push(e)
      }
    );
    await assert.rejects(() => store.historyDb.prepare('SELECT bad_col FROM price_history_v2').all(), (e) => e.code === 'TURSO_PIPELINE_ERROR');
    await assert.rejects(() => store.historyDb.prepare('INSERT INTO price_history_v2 VALUES (1)').run(), (e) => e.code === 'TURSO_PIPELINE_ERROR');
    assert.equal(d1.calls.length, 0);
    assert.equal(fallbacks.length, 0);
    assert.equal(blocked.length, 2);
  }

  // 15d. End-to-end integration: real Turso adapter body-read timeout blocks write fallback in store
  {
    const d1 = makeFakeD1('d1');
    const blocked = [];
    const tursoDb = createTursoMarketDb({
      url: 'libsql://test.turso.io',
      authToken: 'tok',
      timeoutMs: 25,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        body: { cancel: () => Promise.resolve() },
        text: () => new Promise(() => {})
      })
    });
    const store = createMarketHistoryStore(
      { DB: d1, MARKET_HISTORY_DB_MODE: 'turso_primary_d1_fallback' },
      { tursoDb, onFallbackBlocked: (e) => blocked.push(e) }
    );
    await assert.rejects(
      () => store.historyDb.prepare('INSERT INTO price_history_v2 VALUES (1, 2, 3, "")').run(),
      (e) => e.code === 'TURSO_TIMEOUT' && e.executionState === 'ambiguous'
    );
    assert.equal(d1.calls.length, 0);
    assert.equal(blocked.length, 1);

    const safeRead = await store.historyDb.prepare('SELECT * FROM price_history_v2').all();
    assert.equal(safeRead.results[0].source, 'd1');
    assert.equal(d1.calls.length, 1);
  }

  // 15e. 'd1' and 'dual' mode behaviors remain completely unchanged
  {
    const d1 = makeFakeD1('d1');
    const turso = makeFakeD1('turso');
    const d1Only = createMarketHistoryStore({ DB: d1, MARKET_HISTORY_DB_MODE: 'd1', TURSO_MARKET_DB_URL: 'libsql://x.turso.io', TURSO_MARKET_AUTH_TOKEN: 'tok' });
    assert.equal(d1Only.historyDb, d1);
    assert.equal(d1Only.usesTurso, false);

    const dualStore = createMarketHistoryStore(
      { DB: d1, MARKET_HISTORY_DB_MODE: 'dual' },
      { tursoDb: turso }
    );
    const dualRead = await dualStore.historyDb.prepare('SELECT * FROM price_history_v2').all();
    assert.equal(dualRead.results[0].source, 'd1');
    assert.equal(turso.calls.length, 0);
    await dualStore.historyDb.prepare('INSERT INTO price_history_v2 VALUES (1, 2, 3, "")').run();
    assert.equal(d1.calls.length, 2);
    assert.equal(turso.calls.length, 1);
  }
});

// 16. Lightweight SQL Tokenizer & independent write vs row-returning analysis
test('turso SQL tokenizer: handles strings with -- and /* */, escaped quotes, quoted identifiers, comments, CTEs, PRAGMAs, and DDL', () => {
  // 16a. String containing "--" before INSERT MUST be detected as write
  assert.equal(isWriteSqlStatement("SELECT '--' AS c; INSERT INTO price_history_v2 VALUES (1, 2, 3, 'x')"), true);
  assert.equal(isWriteSqlStatement("SELECT 'it''s -- still string'; INSERT INTO price_history_v2 VALUES (1, 2, 3, 'x')"), true);
  // Real SQLite semantics: backslash is a literal character, NOT an escape for single quote!
  assert.equal(isWriteSqlStatement("SELECT 'path\\' AS p"), false);
  assert.equal(sqlExpectsRows("SELECT 'path\\' AS p"), true);
  assert.equal(isWriteSqlStatement("SELECT 'path\\'; INSERT INTO price_history_v2 VALUES (1, 2, 3, 'x')"), true);
  assert.equal(isWriteSqlStatement("SELECT 'path\\' AS a, 'b' AS c"), false);

  // 16b. String containing "/* */" or "/*" before INSERT MUST be detected as write
  assert.equal(isWriteSqlStatement("SELECT '/*' AS c; INSERT INTO price_history_v2 VALUES (1, 2, 3, 'x')"), true);
  assert.equal(isWriteSqlStatement("SELECT '/* */' AS c; DELETE FROM price_history_v2"), true);
  assert.equal(isWriteSqlStatement("SELECT 'ok /*' AS c; /* real comment */ UPDATE price_history_v2 SET price = 2"), true);

  // 16c. Double-quoted, backtick, and bracket identifiers containing write keywords MUST stay reads
  assert.equal(isWriteSqlStatement('SELECT "insert", `update`, [delete], [replace] FROM "price_history_v2"'), false);
  assert.equal(sqlExpectsRows('SELECT "insert", `update`, [delete] FROM "price_history_v2"'), true);
  assert.equal(
    isWriteSqlStatement('WITH "insert" AS (SELECT 1 AS `delete`, \'UPDATE\' AS [replace]) SELECT * FROM "insert"'),
    false
  );
  assert.equal(
    sqlExpectsRows('WITH "insert" AS (SELECT 1 AS `delete`, \'UPDATE\' AS [replace]) SELECT * FROM "insert"'),
    true
  );

  // 16d. Real comments before and after SQL
  assert.equal(isWriteSqlStatement('/* lead */ -- line\nSELECT 1 /* tail */ -- end'), false);
  assert.equal(sqlExpectsRows('/* lead */ -- line\nSELECT 1 /* tail */'), true);
  assert.equal(isWriteSqlStatement('-- comment\n/* block */ VALUES (1, 2), (3, 4) -- end'), false);
  assert.equal(sqlExpectsRows('-- comment\n/* block */ VALUES (1, 2), (3, 4) -- end'), true);

  // 16e. Complex CTE writes (INSERT/UPDATE/DELETE/REPLACE) with strings, comments & quoted identifiers
  assert.equal(
    isWriteSqlStatement(
      `/* header */ WITH "select" ("--", [/*]) AS (SELECT 'it''s /* ok */', 'a\\') INSERT INTO price_history_v2 VALUES (1, 2, 3, 's')`
    ),
    true
  );
  assert.equal(
    sqlExpectsRows(
      `WITH "select" AS (SELECT 'RETURNING id') INSERT INTO price_history_v2 VALUES (1, 2, 3, 's')`
    ),
    false
  );
  assert.equal(
    isWriteSqlStatement('WITH cte AS (SELECT 1) UPDATE price_history_v2 SET price = 10 WHERE t = 1'),
    true
  );
  assert.equal(
    isWriteSqlStatement('WITH cte AS (SELECT 1) DELETE FROM price_history_v2 WHERE t = 1'),
    true
  );
  assert.equal(
    isWriteSqlStatement('WITH cte AS (SELECT 1) REPLACE INTO price_history_v2 VALUES (1, 2, 3, \'s\')'),
    true
  );
  // Independent concepts: INSERT/WITH..INSERT with RETURNING is BOTH isWrite=true AND expectsRows=true
  const returningInfo = analyzeSqlStatement('WITH cte AS (SELECT 1) INSERT INTO price_history_v2 VALUES (1, 2, 3, \'s\') RETURNING t');
  assert.equal(returningInfo.isWrite, true);
  assert.equal(returningInfo.expectsRows, true);

  // 16f. PRAGMA read-only vs mutating & DDL commands
  assert.equal(isWriteSqlStatement('PRAGMA table_info(price_history_v2)'), false);
  assert.equal(isWriteSqlStatement('PRAGMA main.table_info("price_history_v2")'), false);
  assert.equal(sqlExpectsRows('PRAGMA table_info(price_history_v2)'), true);
  assert.equal(isWriteSqlStatement('PRAGMA user_version'), false);
  assert.equal(isWriteSqlStatement('PRAGMA user_version = 3'), true);
  assert.equal(isWriteSqlStatement('PRAGMA busy_timeout(5000)'), true);
  assert.equal(isWriteSqlStatement('PRAGMA foreign_keys(1)'), true);
  assert.equal(isWriteSqlStatement('PRAGMA optimize'), true);
  assert.equal(isWriteSqlStatement('PRAGMA custom_unknown_flag'), true);
  assert.equal(isWriteSqlStatement("ATTACH DATABASE 'extra.db' AS extra"), true);
  assert.equal(isWriteSqlStatement('DETACH DATABASE extra'), true);
  assert.equal(isWriteSqlStatement('VACUUM'), true);
  assert.equal(isWriteSqlStatement('CREATE TABLE t (id INTEGER)'), true);
  assert.equal(isWriteSqlStatement('ALTER TABLE t ADD COLUMN x TEXT'), true);
  assert.equal(isWriteSqlStatement('DROP TABLE t'), true);

  // 16g. Fail-closed on unterminated tokens or unknown commands
  assert.equal(isWriteSqlStatement("SELECT 'unterminated"), true);
  assert.equal(isWriteSqlStatement('SELECT 1 /* unclosed comment'), true);
  assert.equal(isWriteSqlStatement('SELECT "unclosed ident'), true);
  assert.equal(isWriteSqlStatement('SELECT `unclosed ident'), true);
  assert.equal(isWriteSqlStatement('SELECT [unclosed ident'), true);
  assert.equal(isWriteSqlStatement('UNKNOWN_CMD 123'), true);
  assert.equal(isWriteSql('/* tx */ BEGIN').valueOf(), true);
  assert.equal(analyzeSqlStatement('/* tx */ BEGIN').hasTransactionControl, true);
  assert.equal(analyzeSqlStatement("INSERT INTO t VALUES ('BEGIN')").hasTransactionControl, false);
});

// 17. HTTP 429 & retryable=true must NEVER authorize automatic write fallback to D1
test('turso adapter & store: HTTP 429 is ambiguous and retryable flag alone never triggers write fallback', async () => {
  const d1 = makeFakeD1('d1');
  const fallbacks = [];
  const blocked = [];

  const http429Turso = createTursoMarketDb({
    url: 'libsql://test.turso.io',
    authToken: 'tok',
    fetchImpl: async () => makeJsonResponse('Too Many Requests', { status: 429, ok: false })
  });

  const store = createMarketHistoryStore(
    { DB: d1, MARKET_HISTORY_DB_MODE: 'turso_primary_d1_fallback' },
    {
      tursoDb: http429Turso,
      onFallback: (e) => fallbacks.push(e),
      onFallbackBlocked: (e) => blocked.push(e)
    }
  );

  // Write returning HTTP 429 (even though retryable: true) MUST NOT retry on D1
  await assert.rejects(
    () => store.historyDb.prepare('INSERT INTO price_history_v2 VALUES (1, 2, 3, "x")').run(),
    (err) => err.code === 'TURSO_HTTP_ERROR' && err.status === 429 && err.executionState === 'ambiguous' && err.retryable === true
  );
  assert.equal(d1.calls.length, 0);
  assert.equal(fallbacks.length, 0);
  assert.equal(blocked.length, 1);

  // Write batch returning HTTP 429 MUST NOT retry on D1
  await assert.rejects(
    () => store.historyDb.batch([
      store.historyDb.prepare('SELECT 1'),
      store.historyDb.prepare('INSERT INTO price_history_v2 VALUES (1, 2, 3, "x")')
    ]),
    (err) => err.status === 429 && err.executionState === 'ambiguous'
  );
  assert.equal(d1.calls.length, 0);
  assert.equal(blocked.length, 2);

  // Pure read returning HTTP 429 MAY safely fall back to D1
  const readRes = await store.historyDb.prepare('SELECT * FROM price_history_v2').all();
  assert.equal(readRes.results[0].source, 'd1');
  assert.equal(d1.calls.length, 1);
  assert.equal(fallbacks.length, 1);
});

// 18. Batch want_rows accuracy (commented SELECT, VALUES, CTE, RETURNING, explicit tx) & mixed batch fallback safety
test('turso adapter & store: sets want_rows accurately in batch() and prevents re-executing ambiguous write batches on D1', async () => {
  const capturedBatches = [];
  const db = createTursoMarketDb({
    url: 'libsql://test.turso.io',
    authToken: 'tok',
    fetchImpl: async (_url, init) => {
      const payload = JSON.parse(init.body);
      const steps = payload.requests[0].batch.steps;
      capturedBatches.push(steps);
      return makeJsonResponse({
        results: [
          {
            type: 'ok',
            response: {
              type: 'batch',
              result: {
                step_results: steps.map((step) => {
                  if (step.stmt.sql === 'ROLLBACK') return null;
                  if (step.stmt.want_rows) {
                    return { cols: [{ name: 'v' }], rows: [[{ type: 'integer', value: '7' }]], affected_row_count: 0 };
                  }
                  return { affected_row_count: 1, last_insert_rowid: '1' };
                }),
                step_errors: steps.map(() => null)
              }
            }
          },
          { type: 'ok', response: { type: 'close' } }
        ]
      });
    }
  });

  const res = await db.batch([
    db.prepare('/* leading comment */ SELECT 7 AS v'),
    db.prepare('-- lead\nVALUES (7)'),
    db.prepare('/* c */ WITH "insert" AS (SELECT 7 AS v) SELECT v FROM "insert"'),
    db.prepare("WITH c AS (SELECT 1) INSERT INTO price_history_v2 VALUES (1, 2, 3, 's')"),
    db.prepare("INSERT INTO price_history_v2 VALUES (2, 3, 4, 'BEGIN') RETURNING t")
  ]);

  const steps = capturedBatches[0];
  // Wrapped in BEGIN ... 5 user stmts ... COMMIT ... ROLLBACK
  assert.equal(steps.length, 8);
  assert.equal(steps[0].stmt.sql, 'BEGIN');
  assert.equal(steps[1].stmt.want_rows, true, 'commented SELECT must set want_rows=true');
  assert.equal(steps[2].stmt.want_rows, true, 'VALUES must set want_rows=true');
  assert.equal(steps[3].stmt.want_rows, true, 'WITH ... SELECT must set want_rows=true');
  assert.equal(steps[4].stmt.want_rows, false, 'WITH ... INSERT (no RETURNING) must set want_rows=false');
  assert.equal(steps[5].stmt.want_rows, true, 'INSERT ... RETURNING must set want_rows=true');
  assert.equal(res[0].results[0].v, 7);
  assert.equal(res[1].results[0].v, 7);
  assert.equal(res[2].results[0].v, 7);
  assert.equal(res[3].meta.changes, 1);
  assert.equal(res[4].results[0].v, 7);

  // Explicit transaction with leading comment must NOT double-wrap in BEGIN/COMMIT
  await db.batch([db.prepare('/* explicit */ BEGIN'), db.prepare('INSERT INTO t VALUES (1)'), db.prepare('-- end\nCOMMIT')]);
  const explicitSteps = capturedBatches[1];
  assert.equal(explicitSteps.length, 3);
  assert.equal(explicitSteps[0].stmt.sql, '/* explicit */ BEGIN');

  // Mixed batch with ambiguous error MUST NOT re-execute on D1
  const d1 = makeFakeD1('d1');
  const blocked = [];
  const mixedStore = createMarketHistoryStore(
    { DB: d1, MARKET_HISTORY_DB_MODE: 'turso_primary_d1_fallback' },
    {
      tursoDb: createTursoMarketDb({
        url: 'libsql://test.turso.io',
        authToken: 'tok',
        fetchImpl: async () => {
          throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
        }
      }),
      onFallbackBlocked: (e) => blocked.push(e)
    }
  );

  await assert.rejects(
    () => mixedStore.historyDb.batch([
      mixedStore.historyDb.prepare('/* c */ SELECT 1'),
      mixedStore.historyDb.prepare("SELECT '--'; INSERT INTO price_history_v2 VALUES (1, 2, 3, 'x')")
    ]),
    (err) => err.code === 'TURSO_NETWORK_ERROR' && err.executionState === 'ambiguous'
  );
  assert.equal(d1.calls.length, 0);
  assert.equal(blocked.length, 1);
});

// 19. Late Promise rejection after timeout + __proto__ column safety
test('turso adapter: suppresses unhandled rejection when fetch/body rejects after timeout and handles __proto__ columns safely', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const lateRejectDb = createTursoMarketDb({
      url: 'libsql://test.turso.io',
      authToken: 'tok',
      timeoutMs: 20,
      fetchImpl: async () =>
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error('late network rejection after timeout')), 50);
        })
    });
    await assert.rejects(
      () => lateRejectDb.prepare('SELECT 1').all(),
      (err) => err.code === 'TURSO_TIMEOUT' && err.executionState === 'ambiguous'
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(unhandled.length, 0, 'Late rejection after timeout must not emit unhandledRejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }

  const mapped = mapHranaStmtResultToD1({
    cols: [{ name: '__proto__' }, { name: 'price' }],
    rows: [[{ type: 'text', value: 'safe' }, { type: 'float', value: 12.5 }]]
  });
  assert.equal(Object.getPrototypeOf(mapped.results[0]), Object.prototype);
  assert.equal(Object.prototype.hasOwnProperty.call(mapped.results[0], '__proto__'), true);
  assert.equal(mapped.results[0].__proto__, 'safe');
  assert.equal(mapped.results[0].price, 12.5);
});

// 20. Dual mode mirrors INSERT/UPDATE/DELETE ... RETURNING executed via all() and first(), preserving D1 output
test('market history store (dual): mirrors INSERT/UPDATE/DELETE RETURNING via all() and first() without altering D1 output or mirroring pure reads', async () => {
  const d1 = makeFakeD1('d1');
  const turso = makeFakeD1('turso');
  const mirrorErrors = [];
  const store = createMarketHistoryStore(
    { DB: d1, MARKET_HISTORY_DB_MODE: 'dual' },
    { tursoDb: turso, onMirrorError: (e) => mirrorErrors.push(e) }
  );

  const insertSql = 'INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?) RETURNING t';
  const updateSql = 'UPDATE price_history_v2 SET price = ? WHERE asset_id = ? RETURNING price';
  const deleteSql = 'DELETE FROM price_history_v2 WHERE asset_id = ? RETURNING t';

  // INSERT ... RETURNING via all() and first()
  const insAll = await store.historyDb.prepare(insertSql).bind('usd', 100, 90000, 's').all();
  assert.equal(insAll.results[0].source, 'd1');
  assert.equal(turso.calls.length, 1);
  assert.equal(turso.calls[0].sql, insertSql);
  assert.deepEqual(turso.calls[0].params, ['usd', 100, 90000, 's']);

  const insFirst = await store.historyDb.prepare(insertSql).bind('usd', 101, 90001, 's').first('source');
  assert.equal(insFirst, 'd1');
  assert.equal(turso.calls.length, 2);
  assert.equal(turso.calls[1].op, 'run');

  // UPDATE ... RETURNING via all() and first()
  const updAll = await store.historyDb.prepare(updateSql).bind(91000, 'usd').all();
  assert.equal(updAll.results[0].source, 'd1');
  assert.equal(turso.calls.length, 3);
  assert.equal(turso.calls[2].sql, updateSql);

  const updFirst = await store.historyDb.prepare(updateSql).bind(92000, 'usd').first();
  assert.deepEqual(updFirst, { source: 'd1', value: 42 });
  assert.equal(turso.calls.length, 4);

  // DELETE ... RETURNING via all() and first()
  const delAll = await store.historyDb.prepare(deleteSql).bind('usd').all();
  assert.equal(delAll.results[0].source, 'd1');
  assert.equal(turso.calls.length, 5);
  assert.equal(turso.calls[4].sql, deleteSql);

  const delFirst = await store.historyDb.prepare(deleteSql).bind('usd').first('value');
  assert.equal(delFirst, 42);
  assert.equal(turso.calls.length, 6);

  // Pure reads MUST NOT mirror to Turso
  await store.historyDb.prepare('SELECT * FROM price_history_v2').all();
  await store.historyDb.prepare('SELECT * FROM price_history_v2').first('value');
  assert.equal(turso.calls.length, 6);
  assert.equal(mirrorErrors.length, 0);

  // Mirror error on RETURNING write MUST NOT fail primary D1 all() / first() result
  const failingMirror = {
    prepare() {
      return {
        bind() { return this; },
        async run() { throw new Error('turso mirror down'); }
      };
    },
    async batch() { throw new Error('turso mirror batch down'); },
    async exec() { throw new Error('turso mirror exec down'); }
  };
  const resilientDual = createMarketHistoryStore(
    { DB: d1, MARKET_HISTORY_DB_MODE: 'dual' },
    { tursoDb: failingMirror, onMirrorError: (e) => mirrorErrors.push(e) }
  );
  const okAll = await resilientDual.historyDb.prepare(insertSql).bind('eur', 200, 95000, 's').all();
  const okFirst = await resilientDual.historyDb.prepare(deleteSql).bind('eur').first('source');
  assert.equal(okAll.results[0].source, 'd1');
  assert.equal(okFirst, 'd1');
  assert.equal(mirrorErrors.length, 2);
  assert.equal(mirrorErrors[0].op, 'all');
  assert.equal(mirrorErrors[1].op, 'first');
});

// 21. exec() parity & safety on both Dual and Turso-primary/D1-fallback wrappers
test('market history store: supports exec() on dual and fallback wrappers while blocking unsafe write fallback', async () => {
  // Dual wrapper exec(): primary D1 wins, writes mirror to Turso, reads don't, mirror failure swallowed
  const d1 = makeFakeD1('d1');
  const turso = makeFakeD1('turso');
  const mirrorErrors = [];
  const dualStore = createMarketHistoryStore(
    { DB: d1, MARKET_HISTORY_DB_MODE: 'dual' },
    { tursoDb: turso, onMirrorError: (e) => mirrorErrors.push(e) }
  );

  const readExec = await dualStore.historyDb.exec('SELECT 1; SELECT 2;');
  assert.equal(readExec.source, 'd1');
  assert.equal(readExec.count, 2);
  assert.equal(turso.calls.length, 0, 'Read-only exec must not mirror to Turso');

  const writeExec = await dualStore.historyDb.exec('INSERT INTO price_history_v2 VALUES (1, 2, 3, "x");');
  assert.equal(writeExec.source, 'd1');
  assert.equal(turso.calls.length, 1);
  assert.equal(turso.calls[0].op, 'exec');

  const brokenDual = createMarketHistoryStore(
    { DB: d1, MARKET_HISTORY_DB_MODE: 'dual' },
    {
      tursoDb: {
        prepare() { return { bind() { return this; }, async run() {} }; },
        async batch() { return []; },
        async exec() { throw new Error('turso exec mirror failed'); }
      },
      onMirrorError: (e) => mirrorErrors.push(e)
    }
  );
  const okExec = await brokenDual.historyDb.exec('UPDATE price_history_v2 SET price = 5;');
  assert.equal(okExec.source, 'd1');
  assert.equal(mirrorErrors.length, 1);
  assert.equal(mirrorErrors[0].op, 'exec');

  // Fallback wrapper exec(): ambiguous error blocks write/invalid-SQL fallback, allows safe read fallback
  const fbD1 = makeFakeD1('d1');
  const fallbacks = [];
  const blocked = [];
  const fbStore = createMarketHistoryStore(
    { DB: fbD1, MARKET_HISTORY_DB_MODE: 'turso_primary_d1_fallback' },
    {
      tursoDb: {
        prepare() { return { bind() { return this; } }; },
        async batch() { return []; },
        async exec() {
          throw new TursoDatabaseError('timeout', { code: 'TURSO_TIMEOUT', executionState: 'ambiguous', retryable: true });
        }
      },
      onFallback: (e) => fallbacks.push(e),
      onFallbackBlocked: (e) => blocked.push(e)
    }
  );

  await assert.rejects(
    () => fbStore.historyDb.exec('INSERT INTO price_history_v2 VALUES (1, 2, 3, "x");'),
    (err) => err.code === 'TURSO_TIMEOUT'
  );
  await assert.rejects(
    () => fbStore.historyDb.exec("SELECT 'unterminated"),
    (err) => err.code === 'TURSO_TIMEOUT'
  );
  assert.equal(fbD1.calls.length, 0);
  assert.equal(fallbacks.length, 0);
  assert.equal(blocked.length, 2);
  assert.ok(blocked.every((b) => b.op === 'exec' && b.reason === 'ambiguous_write_outcome'));

  const fbReadExec = await fbStore.historyDb.exec('SELECT 1;');
  assert.equal(fbReadExec.source, 'd1');
  assert.equal(fbD1.calls.length, 1);
  assert.equal(fallbacks.length, 1);

  // Fallback wrapper exec() with verified pre-execution error allows fallback even for write
  const preExecD1 = makeFakeD1('d1');
  const preExecStore = createMarketHistoryStore(
    { DB: preExecD1, MARKET_HISTORY_DB_MODE: 'turso_primary_d1_fallback' },
    {
      tursoDb: {
        prepare() { return { bind() { return this; } }; },
        async batch() { return []; },
        async exec() {
          throw new TursoDatabaseError('refused', { code: 'TURSO_NETWORK_ERROR', executionState: 'not_executed', retryable: true });
        }
      }
    }
  );
  const preExecRes = await preExecStore.historyDb.exec('INSERT INTO price_history_v2 VALUES (1, 2, 3, "x");');
  assert.equal(preExecRes.source, 'd1');
  assert.equal(preExecD1.calls.length, 1);

  // Missing exec() throws TURSO_UNSUPPORTED_OPERATION and never silently falls back
  const noExecD1 = makeFakeD1('d1');
  const noExecStore = createMarketHistoryStore(
    { DB: noExecD1, MARKET_HISTORY_DB_MODE: 'turso_primary_d1_fallback' },
    { tursoDb: { prepare() { return { bind() { return this; } }; }, async batch() { return []; } } }
  );
  await assert.rejects(
    () => noExecStore.historyDb.exec('SELECT 1;'),
    (err) => err.code === 'TURSO_UNSUPPORTED_OPERATION'
  );
  assert.equal(noExecD1.calls.length, 0);
});

// 22. Exhaustive audit of every HTTP error status for write fallback safety
test('turso adapter & store: no HTTP error status allows write fallback, while reads safely fall back on ambiguous statuses', async () => {
  const ambiguousStatuses = [401, 403, 404, 405, 408, 413, 415, 429, 500, 502, 503, 504];
  const remoteClientStatuses = [400, 422];

  for (const status of ambiguousStatuses) {
    const d1 = makeFakeD1('d1');
    const fallbacks = [];
    const blocked = [];
    const tursoDb = createTursoMarketDb({
      url: 'libsql://test.turso.io',
      authToken: 'tok',
      fetchImpl: async () => makeJsonResponse(`HTTP ${status}`, { status, ok: false })
    });
    const store = createMarketHistoryStore(
      { DB: d1, MARKET_HISTORY_DB_MODE: 'turso_primary_d1_fallback' },
      { tursoDb, onFallback: (e) => fallbacks.push(e), onFallbackBlocked: (e) => blocked.push(e) }
    );

    await assert.rejects(
      () => store.historyDb.prepare('INSERT INTO price_history_v2 VALUES (1, 2, 3, "x")').run(),
      (err) => err.code === 'TURSO_HTTP_ERROR' && err.status === status && err.executionState === 'ambiguous',
      `Write must fail closed for HTTP ${status}`
    );
    assert.equal(d1.calls.length, 0, `D1 must not receive write retry on HTTP ${status}`);
    assert.equal(fallbacks.length, 0);
    assert.equal(blocked.length, 1);

    const readRes = await store.historyDb.prepare('SELECT * FROM price_history_v2').all();
    assert.equal(readRes.results[0].source, 'd1', `Read must safely fall back on HTTP ${status}`);
    assert.equal(d1.calls.length, 1);
    assert.equal(fallbacks.length, 1);
  }

  for (const status of remoteClientStatuses) {
    const d1 = makeFakeD1('d1');
    const tursoDb = createTursoMarketDb({
      url: 'libsql://test.turso.io',
      authToken: 'tok',
      fetchImpl: async () => makeJsonResponse(`HTTP ${status}`, { status, ok: false })
    });
    const store = createMarketHistoryStore(
      { DB: d1, MARKET_HISTORY_DB_MODE: 'turso_primary_d1_fallback' },
      { tursoDb }
    );

    await assert.rejects(
      () => store.historyDb.prepare('INSERT INTO price_history_v2 VALUES (1, 2, 3, "x")').run(),
      (err) => err.status === status && err.executionState === 'failed_remote'
    );
    await assert.rejects(
      () => store.historyDb.prepare('SELECT * FROM price_history_v2').all(),
      (err) => err.status === status && err.executionState === 'failed_remote'
    );
    assert.equal(d1.calls.length, 0, `D1 must not mask HTTP ${status} protocol/client error`);
  }
});

// Helper: minimal real D1-compatible wrapper around node:sqlite DatabaseSync
function createRealSqliteD1Adapter(db) {
  function makeStmt(sql, params = []) {
    return {
      bind(...nextParams) {
        return makeStmt(sql, nextParams);
      },
      async run() {
        const info = db.prepare(sql).run(...params);
        return {
          success: true,
          results: [],
          meta: {
            changes: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0)
          }
        };
      },
      async all() {
        const rows = db.prepare(sql).all(...params);
        return { success: true, results: rows, meta: {} };
      },
      async first(colName) {
        const row = db.prepare(sql).get(...params);
        if (!row) return null;
        if (colName !== undefined) return row[colName] ?? null;
        return row;
      }
    };
  }

  return {
    raw: db,
    prepare(sql) {
      return makeStmt(sql);
    },
    async batch(stmts) {
      const results = [];
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const s of stmts) {
          results.push(await s.run());
        }
        db.exec('COMMIT');
        return results;
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw err;
      }
    },
    async exec(sql) {
      db.exec(sql);
      const analysis = analyzeSqlStatement(sql);
      return { count: analysis.statementCount, duration: 0 };
    }
  };
}

// 23. Stage 1: createDualWriteDb.run() must NOT mirror read-only SQL, while mirroring writes & preserving D1 return
test('stage 1 dual write: run() never mirrors read-only SQL and preserves primary D1 result on mirror writes/errors', async () => {
  const d1 = makeFakeD1('d1');
  const turso = makeFakeD1('turso');
  const mirrorErrors = [];
  const store = createMarketHistoryStore(
    { DB: d1, MARKET_HISTORY_DB_MODE: 'dual' },
    { tursoDb: turso, onMirrorError: (e) => mirrorErrors.push(e) }
  );

  // Pure read via .run() must NOT touch Turso
  const readRes = await store.historyDb.prepare('SELECT 1 AS ok').run();
  assert.equal(readRes.success, true);
  assert.equal(d1.calls.length, 1);
  assert.equal(turso.calls.length, 0);

  // Read CTE via .run() must NOT touch Turso
  await store.historyDb.prepare('WITH x AS (SELECT 1 AS a) SELECT * FROM x').run();
  assert.equal(d1.calls.length, 2);
  assert.equal(turso.calls.length, 0);

  // Write via .run() MUST mirror to Turso
  const writeRes = await store.historyDb.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').bind('btc', 100, 10, 't').run();
  assert.equal(writeRes.success, true);
  assert.equal(writeRes.meta.changes, 1);
  assert.equal(d1.calls.length, 3);
  assert.equal(turso.calls.length, 1);
  assert.equal(mirrorErrors.length, 0);

  // Mirror failure on write must NOT fail primary D1 result
  const failingTurso = {
    prepare() {
      return {
        bind() { return this; },
        async run() { throw new Error('turso down'); },
        async all() { throw new Error('turso down'); },
        async first() { throw new Error('turso down'); }
      };
    }
  };
  const errEvents = [];
  const primaryD1 = makeFakeD1('d1');
  const resilientStore = createMarketHistoryStore(
    { DB: primaryD1, MARKET_HISTORY_DB_MODE: 'dual' },
    { tursoDb: failingTurso, onMirrorError: (e) => errEvents.push(e) }
  );
  const okPrimary = await resilientStore.historyDb.prepare('UPDATE price_history_v2 SET price = ? WHERE asset_id = ?').bind(20, 'btc').run();
  assert.equal(okPrimary.success, true);
  assert.equal(okPrimary.meta.changed_db, true);
  assert.equal(primaryD1.calls.length, 1);
  assert.equal(errEvents.length, 1);
});

// 24. Stage 1: createPrimaryWithFallbackDb.run() classifies SQL instead of hardcoding isWrite: true
test('stage 1 fallback: run() allows read fallback on ambiguous errors while blocking write fallback', async () => {
  const d1 = makeFakeD1('d1');
  const fallbacks = [];
  const blocked = [];
  const tursoDb = createTursoMarketDb({
    url: 'libsql://test.turso.io',
    authToken: 'tok',
    fetchImpl: async () => makeJsonResponse('Bad Gateway', { status: 502, ok: false })
  });
  const store = createMarketHistoryStore(
    { DB: d1, MARKET_HISTORY_DB_MODE: 'turso_primary_d1_fallback' },
    { tursoDb, onFallback: (e) => fallbacks.push(e), onFallbackBlocked: (e) => blocked.push(e) }
  );

  // Read via .run() safely falls back to D1 on ambiguous 502
  const readRes = await store.historyDb.prepare('SELECT 1 AS ok').run();
  assert.equal(readRes.success, true);
  assert.equal(d1.calls.length, 1);
  assert.equal(fallbacks.length, 1);
  assert.equal(blocked.length, 0);

  // Write via .run() fails closed on ambiguous 502
  await assert.rejects(
    () => store.historyDb.prepare('DELETE FROM price_history_v2 WHERE asset_id = ?').bind('btc').run(),
    (err) => err.code === 'TURSO_HTTP_ERROR' && err.executionState === 'ambiguous'
  );
  assert.equal(d1.calls.length, 1);
  assert.equal(blocked.length, 1);
});

// 25. Stage 1: SQLite string rules, CREATE TRIGGER ... BEGIN ... [CASE ... END] ... END, and exec() count accuracy
test('stage 1 sql analyzer & exec: handles SQLite quoting, semicolons in strings, triggers with CASE..END, and unclosed bodies', async () => {
  // Backslash is literal in SQLite, not an escape character; '' escapes single quote
  const backslashRead = analyzeSqlStatement("SELECT 'a\\'; INSERT INTO price_history_v2 VALUES (1,2,3,'x');");
  assert.equal(backslashRead.statementCount, 2);
  assert.equal(backslashRead.isWrite, true);

  const doubledQuoteRead = analyzeSqlStatement("SELECT 'it''s; INSERT INTO t VALUES (1)' AS msg");
  assert.equal(doubledQuoteRead.statementCount, 1);
  assert.equal(doubledQuoteRead.isWrite, false);

  // CREATE TRIGGER with internal semicolons and nested CASE ... END is 1 statement and NOT transaction control
  const triggerSql = `
    CREATE TRIGGER trg_ph2_check AFTER INSERT ON price_history_v2
    BEGIN
      UPDATE price_history_v2
        SET src = CASE WHEN NEW.src = '' THEN 'unknown' ELSE NEW.src END
        WHERE asset_id = NEW.asset_id AND t = NEW.t;
      SELECT 1;
    END;
    SELECT 'done;ok';
  `;
  const triggerAnalysis = analyzeSqlStatement(triggerSql);
  assert.equal(triggerAnalysis.statementCount, 2);
  assert.equal(triggerAnalysis.isWrite, true);
  assert.equal(triggerAnalysis.hasTransactionControl, false);
  assert.equal(triggerAnalysis.unterminated, false);

  // Unterminated trigger body fails closed
  const badTrigger = analyzeSqlStatement('CREATE TRIGGER trg_broken AFTER INSERT ON t BEGIN UPDATE t SET a = 1;');
  assert.equal(badTrigger.unterminated, true);
  assert.equal(badTrigger.isWrite, true);

  // Unclosed paren fails closed
  const badParen = analyzeSqlStatement('SELECT (1 + 2');
  assert.equal(badParen.unterminated, true);
  assert.equal(badParen.isWrite, true);

  // extractSqlTableNames extracts bounded lowercase names without exposing raw SQL
  const tables = extractSqlTableNames('INSERT INTO "Price_History_V2" (asset_id, t) SELECT asset_id, t FROM price_history_hourly WHERE src = \'DROP TABLE users\'');
  assert.deepEqual(tables.sort(), ['price_history_hourly', 'price_history_v2']);

  // Turso exec() returns accurate statement count (NOT sql.split(';').length)
  let sentRequests = null;
  const tursoDb = createTursoMarketDb({
    url: 'libsql://test.turso.io',
    authToken: 'tok',
    fetchImpl: async (_url, init) => {
      sentRequests = JSON.parse(init.body).requests;
      return makeJsonResponse({
        results: [
          { type: 'ok', response: { type: 'sequence', result: null } },
          { type: 'ok', response: { type: 'close' } }
        ]
      });
    }
  });
  const execRes = await tursoDb.exec(triggerSql);
  assert.equal(execRes.count, 2);
  assert.equal(sentRequests[0].type, 'sequence');
  assert.equal(sentRequests[1].type, 'close');
});

// 26. Stage 1: Boundary numeric/integer validation (int64, unsafe ints, floats, -0, NaN/Infinity, blobs, nulls, bools)
test('stage 1 hrana codec: enforces strict int64, count, and last_insert_rowid validation while preserving valid types', () => {
  // Valid signed 64-bit SQLite bounds
  assert.equal(decodeHranaValue({ type: 'integer', value: '9223372036854775807' }, { unsafeIntMode: 'string' }), '9223372036854775807');
  assert.equal(decodeHranaValue({ type: 'integer', value: '-9223372036854775808' }, { unsafeIntMode: 'string' }), '-9223372036854775808');
  assert.equal(decodeHranaValue({ type: 'integer', value: '9223372036854775807' }, { unsafeIntMode: 'bigint' }), 9223372036854775807n);
  assert.equal(decodeHranaValue({ type: 'integer', value: '-9223372036854775808' }, { unsafeIntMode: 'bigint' }), -9223372036854775808n);

  // Out-of-range int64 strings must fail
  assert.throws(() => decodeHranaValue({ type: 'integer', value: '9223372036854775808' }), (err) => err.code === 'TURSO_INVALID_RESPONSE');
  assert.throws(() => decodeHranaValue({ type: 'integer', value: '-9223372036854775809' }), (err) => err.code === 'TURSO_INVALID_RESPONSE');

  // Encode/decode null, boolean, float, empty & non-empty Uint8Array blobs
  assert.deepEqual(encodeHranaValue(null), { type: 'null' });
  assert.deepEqual(encodeHranaValue(true), { type: 'integer', value: '1' });
  assert.deepEqual(encodeHranaValue(false), { type: 'integer', value: '0' });
  assert.deepEqual(encodeHranaValue(new Uint8Array([])), { type: 'blob', base64: '' });
  const encodedBlob = encodeHranaValue(new Uint8Array([1, 2, 255]));
  assert.equal(encodedBlob.type, 'blob');
  assert.deepEqual(Array.from(decodeHranaValue(encodedBlob)), [1, 2, 255]);
  assert.deepEqual(Array.from(decodeHranaValue({ type: 'blob', base64: '' })), []);

  // parseNonNegativeCount rejections via mapHranaStmtResultToD1
  for (const badCount of [1.5, -1, -0, Number.MAX_SAFE_INTEGER + 1, '1.5', '-1', '9007199254740993']) {
    assert.throws(
      () => mapHranaStmtResultToD1({ cols: [], rows: [], affected_row_count: badCount, last_insert_rowid: null }, { wantRows: false }),
      (err) => err.code === 'TURSO_INVALID_RESPONSE',
      `affected_row_count=${String(badCount)} must be rejected`
    );
  }

  // parseLastInsertRowId rejections
  for (const badRowId of [1.5, Number.NaN, Number.POSITIVE_INFINITY, -0, 9007199254740992, '9223372036854775808', '-9223372036854775809', '12.3']) {
    assert.throws(
      () => mapHranaStmtResultToD1({ cols: [], rows: [], affected_row_count: 1, last_insert_rowid: badRowId }, { wantRows: false }),
      (err) => err.code === 'TURSO_INVALID_RESPONSE',
      `last_insert_rowid=${String(badRowId)} must be rejected`
    );
  }

  // Valid large last_insert_rowid preserves string / bigint mode
  const strRowId = mapHranaStmtResultToD1(
    { cols: [], rows: [], affected_row_count: 1, last_insert_rowid: '9223372036854775807' },
    { wantRows: false, unsafeIntMode: 'string' }
  );
  assert.equal(strRowId.meta.last_row_id, '9223372036854775807');

  const bigRowId = mapHranaStmtResultToD1(
    { cols: [], rows: [], affected_row_count: 1, last_insert_rowid: '-9223372036854775808' },
    { wantRows: false, unsafeIntMode: 'bigint' }
  );
  assert.equal(bigRowId.meta.last_row_id, -9223372036854775808n);
});

// 27. Stage 1: Config error isolation & observability across modes
test('stage 1 config isolation: invalid/missing Turso config never crashes D1 in dual/fallback and throws in turso mode', async () => {
  // Missing config in dual
  const d1MissingDual = makeFakeD1('d1');
  const missingDual = createMarketHistoryStore({
    DB: d1MissingDual,
    MARKET_HISTORY_DB_MODE: 'dual'
  });
  assert.equal(missingDual.tursoStatus, 'missing_config');
  assert.equal(missingDual.degradedToD1, true);
  assert.equal(missingDual.connectionVerified, false);
  assert.ok(missingDual.tursoDisabledReason);
  assert.equal((await missingDual.historyDb.prepare('SELECT 1').all()).results[0].source, 'd1');

  // Invalid URL in dual & fallback must NOT crash D1 and MUST invoke onConfigError
  for (const mode of ['dual', 'turso_primary_d1_fallback']) {
    const d1 = makeFakeD1('d1');
    const configErrors = [];
    const store = createMarketHistoryStore(
      {
        DB: d1,
        MARKET_HISTORY_DB_MODE: mode,
        TURSO_MARKET_DB_URL: 'ftp://invalid-scheme.example',
        TURSO_MARKET_AUTH_TOKEN: 'secret-token'
      },
      { onConfigError: (e) => configErrors.push(e) }
    );
    assert.equal(store.tursoStatus, 'invalid_config');
    assert.equal(store.degradedToD1, true);
    assert.equal(store.connectionVerified, false);
    assert.ok(store.configError instanceof Error);
    assert.equal(configErrors.length, 1);
    const res = await store.historyDb.prepare('SELECT 1').all();
    assert.equal(res.results[0].source, 'd1');
  }

  // validateTursoMarketConfig directly
  const partialCfg = validateTursoMarketConfig({ TURSO_MARKET_DB_URL: 'libsql://only-url.turso.io' });
  assert.equal(partialCfg.status, 'missing_config');
  assert.equal(partialCfg.configured, false);

  const okCfg = validateTursoMarketConfig({
    TURSO_MARKET_DB_URL: 'libsql://valid.turso.io',
    TURSO_MARKET_AUTH_TOKEN: 'tok-123'
  });
  assert.equal(okCfg.status, 'valid_config');
  assert.equal(okCfg.configured, true);

  // Strict turso mode MUST throw explicitly on missing and invalid config
  assert.throws(
    () => createMarketHistoryStore({ DB: makeFakeD1('d1'), MARKET_HISTORY_DB_MODE: 'turso' }),
    (err) => err.code === 'TURSO_NOT_CONFIGURED'
  );
  assert.throws(
    () => createMarketHistoryStore({
      DB: makeFakeD1('d1'),
      MARKET_HISTORY_DB_MODE: 'turso',
      TURSO_MARKET_DB_URL: 'not-a-valid-url',
      TURSO_MARKET_AUTH_TOKEN: 'tok'
    }),
    (err) => err.code === 'TURSO_CONFIG_ERROR'
  );
});

// 28. Stage 2: Cloudflare Workers bundling check for market-history-sync.js
test('stage 2 workers compatibility: market-history-sync.js bundles cleanly with zero node:* imports', async () => {
  const result = await esbuild({
    entryPoints: [path.join(ROOT_DIR, 'src/worker/db/market-history-sync.js')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    mainFields: ['module', 'main'],
    conditions: ['workerd', 'worker', 'browser', 'import']
  });
  const code = result.outputFiles[0].text;
  assert.ok(code.length > 0);
  assert.equal(/\bnode:/.test(code), false, 'Bundle must not reference node:* builtins');
});

// 29. Stage 2: Durable deduplicated Mirror Failure Ledger backed by real D1 kv table
test('stage 2 mirror ledger: deduplicates failures in real kv table, redacts secrets, omits raw SQL, and protects pending rows on prune', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(D1_SCHEMA_PATH, 'utf8'));
  const d1 = createRealSqliteD1Adapter(db);

  let fakeNow = 1_700_000_000_000;
  const ledger = createMirrorFailureLedger(d1, { nowFn: () => fakeNow });

  const failingTurso = {
    prepare() {
      return {
        bind() { return this; },
        async run() {
          throw new TursoDatabaseError('Upstream failed Bearer super-secret-jwt-token', {
            code: 'TURSO_HTTP_ERROR',
            executionState: 'ambiguous'
          });
        },
        async all() {
          throw new TursoDatabaseError('Upstream failed Bearer super-secret-jwt-token', {
            code: 'TURSO_HTTP_ERROR',
            executionState: 'ambiguous'
          });
        },
        async first() {
          throw new TursoDatabaseError('Upstream failed Bearer super-secret-jwt-token', {
            code: 'TURSO_HTTP_ERROR',
            executionState: 'ambiguous'
          });
        }
      };
    },
    async batch() {
      throw new TursoDatabaseError('Batch failed Bearer batch-secret', {
        code: 'TURSO_HTTP_ERROR',
        executionState: 'ambiguous'
      });
    },
    async exec() {
      throw new TursoDatabaseError('Exec failed Bearer exec-secret', {
        code: 'TURSO_HTTP_ERROR',
        executionState: 'ambiguous'
      });
    }
  };

  const store = createMarketHistoryStore(
    { DB: d1, MARKET_HISTORY_DB_MODE: 'dual' },
    { tursoDb: failingTurso, mirrorLedger: ledger }
  );

  // Trigger identical write failure twice -> primary D1 succeeds both times, ledger deduplicates to attempts=2
  const writeSql = 'INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?) ON CONFLICT(asset_id, t) DO UPDATE SET price = excluded.price';
  await store.historyDb.prepare(writeSql).bind('btc', 1000, 50000, 'live').run();
  fakeNow += 5000;
  await store.historyDb.prepare(writeSql).bind('btc', 1000, 51000, 'live').run();

  // Trigger all()/first() RETURNING, batch(), and exec() failures
  await store.historyDb.prepare('UPDATE price_history_v2 SET price = ? WHERE asset_id = ? AND t = ? RETURNING asset_id').bind(52000, 'btc', 1000).all();
  await store.historyDb.prepare('UPDATE price_history_v2 SET price = ? WHERE asset_id = ? AND t = ? RETURNING asset_id').bind(53000, 'btc', 1000).first();
  await store.historyDb.batch([
    store.historyDb.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').bind('eth', 1000, 3000, 'live')
  ]);
  await store.historyDb.exec("INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES ('sol', 1000, 150, 'live');");

  // Confirm primary D1 actually persisted all writes
  const rowsInD1 = db.prepare('SELECT asset_id, price FROM price_history_v2 ORDER BY asset_id').all().map((r) => ({ ...r }));
  assert.deepEqual(rowsInD1, [
    { asset_id: 'btc', price: 53000 },
    { asset_id: 'eth', price: 3000 },
    { asset_id: 'sol', price: 150 }
  ]);

  // Verify ledger entries in real kv table:
  // - run/all/first have exact extracted logical keys -> status 'pending', keyExact: true, replayEligible: true, replayable: false (no auto-replay executor in Phase 1)
  // - batch/exec cannot map to a single logical key -> status 'unknown_key', keyExact: false, replayEligible: false, replayable: false
  const allEntries = await ledger.listFailures();
  assert.equal(allEntries.length, 5);
  const pending = allEntries.filter((i) => i.status === 'pending');
  const unknownKey = allEntries.filter((i) => i.status === 'unknown_key');
  assert.equal(pending.length, 3);
  assert.equal(unknownKey.length, 2);
  assert.ok(unknownKey.every((u) => u.keyExact === false && u.replayEligible === false && u.replayable === false && u.replayMode === 'manual_reconcile_only'));
  for (const item of allEntries) {
    assert.ok(item.id.startsWith(MIRROR_FAILURE_KEY_PREFIX));
    assert.ok(item.sqlHash && item.sqlHash.length >= 16);
    assert.ok(item.tables.includes('price_history_v2'));
    assert.equal(item.replayable, false, 'Phase 1 has no auto-replay executor so replayable must honestly be false');
    assert.equal(JSON.stringify(item).includes('super-secret-jwt-token'), false);
    assert.equal(JSON.stringify(item).includes('batch-secret'), false);
    assert.equal(JSON.stringify(item).includes('exec-secret'), false);
    assert.equal(JSON.stringify(item).includes('INSERT INTO price_history_v2'), false, 'Raw SQL must not be stored');
  }

  const runItem = pending.find((i) => i.op === 'run');
  assert.equal(runItem.attempts, 2);
  assert.equal(runItem.keyExact, true);
  assert.equal(runItem.replayEligible, true);
  assert.equal(runItem.replayable, false);
  assert.equal(runItem.replayMode, 'manual_reconcile_key_range');
  assert.deepEqual(runItem.keys, { table: 'price_history_v2', asset_id: 'btc', t: 1000 });
  assert.equal(runItem.lastFailedAt - runItem.firstFailedAt, 5000);

  // Mark one resolved, advance time, and prune -> only resolved item removed; pending & unknown_key preserved
  const resolved = await ledger.markResolved(runItem.id, { status: 'resolved', note: 'reconciled' });
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.updated, true);
  assert.equal(resolved.conflict, false);

  fakeNow += 10 * 24 * 60 * 60 * 1000;
  const pruneRes = await ledger.pruneResolved({ olderThanMs: 7 * 24 * 60 * 60 * 1000 });
  assert.equal(pruneRes.pruned, 1);

  const remaining = await ledger.listFailures();
  assert.equal(remaining.length, 4);
  assert.ok(remaining.every((r) => r.status === 'pending' || r.status === 'unknown_key'));

  db.close();
});

// 30. Stage 2: D1 <-> Turso Reconciliation Engine & gated repair on REAL schema.sql + 001_market_history.sql
test('stage 2 reconciliation: detects diffs across real schemas, stays read-only by default, gates repairs, and never deletes extra target rows', async () => {
  const d1Raw = new DatabaseSync(':memory:');
  const tursoRaw = new DatabaseSync(':memory:');
  d1Raw.exec(fs.readFileSync(D1_SCHEMA_PATH, 'utf8'));
  tursoRaw.exec(fs.readFileSync(TURSO_MIGRATION_PATH, 'utf8'));

  const d1 = createRealSqliteD1Adapter(d1Raw);
  const turso = createRealSqliteD1Adapter(tursoRaw);

  // Seed price_history_hourly (all OHLC cols are NOT NULL DEFAULT 0 in real schema.sql):
  // - row 1 (btc, 1000, 'live'): identical
  // - row 2 (btc, 2000, 'live'): mismatched OHLC values
  // - row 3 (eth, 1000, 'live'): missing in target
  // - row 4 (sol, 3000, 'live'): extra in target (must NOT be auto-deleted!)
  const insHourly = `INSERT INTO price_history_hourly
    (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, updated_at, open_ts, close_ts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  d1Raw.prepare(insHourly).run('btc', 1000, 100, 99, 101, 98, 5, 'live', 1001, 1000, 1001);
  d1Raw.prepare(insHourly).run('btc', 2000, 110, 105, 112, 104, 6, 'live', 2001, 2000, 2001);
  d1Raw.prepare(insHourly).run('eth', 1000, 200, 198, 205, 195, 3, 'live', 1002, 1000, 1002);

  tursoRaw.prepare(insHourly).run('btc', 1000, 100, 99, 101, 98, 5, 'live', 1001, 1000, 1001);
  tursoRaw.prepare(insHourly).run('btc', 2000, 109, 105, 115, 101, 6, 'live', 2001, 2000, 2001);
  tursoRaw.prepare(insHourly).run('sol', 3000, 50, 49, 51, 48, 2, 'live', 3001, 3000, 3001);

  // Seed source_history_daily with differing close_price and NULL vs numeric volume
  const insSourceDaily = `INSERT INTO source_history_daily
    (asset_id, day_ts, open_price, high_price, low_price, close_price, volume, ticks, source, upstream_source, currency, unit, quality, date_jalali, imported_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  d1Raw.prepare(insSourceDaily).run('gold_18', 1700000000, 3000, 3050, 2980, 3020, 10, 4, 'tabloo', 'tgju', 'IRR', 'gram', 'ok', '1402-08-23', 1700000100);
  tursoRaw.prepare(insSourceDaily).run('gold_18', 1700000000, 3000, 3050, 2980, 2999, null, 4, 'tabloo', 'tgju', 'IRR', 'gram', 'ok', '1402-08-23', 1700000100);

  // Read-only report (default apply: false) must detect diffs without modifying target
  const dryReport = await reconcileTableData({
    sourceDb: d1,
    targetDb: turso,
    tableName: 'price_history_hourly'
  });
  assert.equal(dryReport.dryRun, true);
  assert.equal(dryReport.inSync, false);
  assert.equal(dryReport.counts.source, 3);
  assert.equal(dryReport.counts.target, 3);
  assert.equal(dryReport.counts.missingInTarget, 1);
  assert.equal(dryReport.counts.mismatchedRows, 1);
  assert.equal(dryReport.counts.extraInTarget, 1);
  assert.ok(dryReport.perAssetDiffs.eth);
  assert.ok(dryReport.perAssetDiffs.sol);
  assert.equal(dryReport.repair.attempted, false);
  const diffCols = dryReport.samples.mismatchedRows[0].diffCols.map((c) => c.col).sort();
  assert.deepEqual(diffCols, ['high_price', 'low_price', 'price']);
  // Confirm target untouched
  assert.equal(tursoRaw.prepare('SELECT COUNT(*) AS c FROM price_history_hourly WHERE asset_id = ?').get('eth').c, 0);

  // apply: true without confirmRepair: true MUST throw
  await assert.rejects(
    () => reconcileTableData({ sourceDb: d1, targetDb: turso, tableName: 'price_history_hourly', apply: true }),
    /confirmRepair/
  );

  // apply: true with wrong expectedDiffHash MUST throw
  await assert.rejects(
    () => reconcileTableData({
      sourceDb: d1,
      targetDb: turso,
      tableName: 'price_history_hourly',
      apply: true,
      confirmRepair: true,
      expectedDiffHash: 'wrong-hash'
    }),
    /expectedDiffHash/
  );

  // apply: true + confirmRepair: true + matching expectedDiffHash repairs missing & mismatched, preserves extra
  const repaired = await reconcileTableData({
    sourceDb: d1,
    targetDb: turso,
    tableName: 'price_history_hourly',
    apply: true,
    confirmRepair: true,
    expectedDiffHash: dryReport.diffHash
  });
  assert.equal(repaired.repair.attempted, true);
  assert.equal(repaired.repair.repairedRows, 2);
  assert.equal(repaired.repair.skippedExtraRows, 1);
  assert.equal(repaired.repair.errors.length, 0);

  // Re-run read-only report: 0 missing, 0 mismatched, 1 extra preserved!
  const afterReport = await reconcileTableData({
    sourceDb: d1,
    targetDb: turso,
    tableName: 'price_history_hourly'
  });
  assert.equal(afterReport.counts.missingInTarget, 0);
  assert.equal(afterReport.counts.mismatchedRows, 0);
  assert.equal(afterReport.counts.extraInTarget, 1);
  assert.equal(afterReport.inSync, false, 'Extra target row keeps inSync=false for manual review');
  assert.equal(tursoRaw.prepare('SELECT COUNT(*) AS c FROM price_history_hourly WHERE asset_id = ?').get('sol').c, 1);

  // Full 7-table check covers every table spec cleanly
  const allReport = await reconcileAllMarketHistoryTables({ sourceDb: d1, targetDb: turso });
  assert.equal(allReport.dryRun, true);
  assert.equal(allReport.allInSync, false);
  assert.deepEqual(Object.keys(allReport.tables).sort(), Object.keys(MARKET_HISTORY_TABLE_SPECS).sort());
  assert.equal(Object.keys(allReport.tables).length, 7);
  assert.equal(allReport.tables.source_history_daily.counts.mismatchedRows, 1);
  assert.equal(allReport.tables.price_history_v2.inSync, true);

  // summarizeTableForReconciliation respects filters
  const filtered = await summarizeTableForReconciliation(d1, 'price_history_hourly', { assetId: 'btc', fromTs: 1500 });
  assert.equal(filtered.count, 1);
  assert.equal(filtered.minTs, 2000);
  assert.equal(filtered.maxTs, 2000);

  d1Raw.close();
  tursoRaw.close();
});

// 31. Stage 2: createMarketHistoryStore({ persistMirrorFailures: true }) wires ledger automatically
test('stage 2 store integration: persistMirrorFailures automatically records into opsDb kv without throwing', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(D1_SCHEMA_PATH, 'utf8'));
  const d1 = createRealSqliteD1Adapter(db);
  const failingTurso = {
    prepare() {
      return {
        bind() { return this; },
        async run() { throw new Error('mirror boom'); }
      };
    }
  };

  const store = createMarketHistoryStore(
    { DB: d1, MARKET_HISTORY_DB_MODE: 'dual' },
    { tursoDb: failingTurso, persistMirrorFailures: true }
  );
  assert.ok(store.mirrorLedger);

  const res = await store.historyDb.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').bind('btc', 50, 99, 't').run();
  assert.equal(res.success, true);

  const failures = await store.mirrorLedger.listFailures({ status: 'pending' });
  assert.equal(failures.length, 1);
  assert.equal(failures[0].op, 'run');
  assert.equal(failures[0].attempts, 1);

  db.close();
});

// 32. Stage 1 audit fix: distinct records never collide in ledger dedupe, store exposes ledgerActive, and echoed tokens are redacted
test('stage 1 ledger & security audit: distinct records never merge, missing secondary exec() is logged, and echoed tokens are redacted', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(D1_SCHEMA_PATH, 'utf8'));
  const d1 = createRealSqliteD1Adapter(db);

  // Turso mock without exec() method to verify dual-write reports missing exec() instead of dropping silently
  const partialTurso = {
    prepare() {
      return {
        bind() { return this; },
        async run() { throw new Error('mirror fail'); }
      };
    }
  };

  const store = createMarketHistoryStore(
    { DB: d1, MARKET_HISTORY_DB_MODE: 'dual' },
    { tursoDb: partialTurso, persistMirrorFailures: true }
  );
  assert.equal(store.ledgerActive, true);

  const sql = 'INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?) ON CONFLICT(asset_id, t) DO UPDATE SET price = excluded.price';
  await store.historyDb.prepare(sql).bind('btc', 1000, 50000, 'live').run();
  await store.historyDb.prepare(sql).bind('eth', 2000, 3000, 'live').run();
  await store.historyDb.prepare(sql).bind('btc', 1000, 50500, 'live').run();
  await store.historyDb.exec("INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES ('sol', 3000, 150, 'live');");

  const entries = await store.mirrorLedger.listFailures();
  assert.equal(entries.length, 3, 'btc@1000, eth@2000, and missing-exec must be 3 distinct entries');
  const btcEntry = entries.find((e) => e.keys?.asset_id === 'btc');
  const ethEntry = entries.find((e) => e.keys?.asset_id === 'eth');
  const execEntry = entries.find((e) => e.op === 'exec');
  assert.equal(btcEntry.attempts, 2);
  assert.equal(btcEntry.keyExact, true);
  assert.equal(btcEntry.replayEligible, true);
  assert.equal(btcEntry.replayable, false);
  assert.equal(ethEntry.attempts, 1);
  assert.equal(execEntry.errorCode, 'TURSO_UNSUPPORTED_OPERATION');
  assert.equal(execEntry.status, 'unknown_key');
  assert.equal(execEntry.keyExact, false);
  assert.equal(execEntry.replayEligible, false);
  assert.equal(execEntry.replayable, false);

  // Verify extractLogicalKeysFromSql returns null for unparseable/bulk SQL
  assert.equal(extractLogicalKeysFromSql('DELETE FROM price_history_v2 WHERE t < ?', [999]), null);

  // Verify echoed auth token is redacted in TURSO_HTTP_ERROR and TURSO_NETWORK_ERROR
  const secretToken = 'eyJhbGciOiJIUzI1NiJ9.supersecret.signature';
  const httpLeakTurso = createTursoMarketDb({
    url: 'libsql://test.turso.io',
    authToken: secretToken,
    fetchImpl: async () => makeJsonResponse(`rejected token ${secretToken} Bearer abc.def.ghi`, { status: 500, ok: false })
  });
  await assert.rejects(
    () => httpLeakTurso.prepare('SELECT 1').all(),
    (err) => err.code === 'TURSO_HTTP_ERROR' && !err.message.includes(secretToken) && !err.message.includes('abc.def.ghi')
  );

  const netLeakTurso = createTursoMarketDb({
    url: 'libsql://test.turso.io',
    authToken: secretToken,
    fetchImpl: async () => { throw new Error(`connect failed ?authToken=${secretToken}`); }
  });
  await assert.rejects(
    () => netLeakTurso.prepare('SELECT 1').all(),
    (err) => err.code === 'TURSO_NETWORK_ERROR' && !err.message.includes(secretToken)
  );

  db.close();
});

// 33. Stage 1 reconciliation audit: keyset pagination (zero OFFSET), value-sensitive diffHash, mandatory expectedDiffHash, truncation/resume, Blob/BigInt equality
test('stage 1 reconciliation audit: uses keyset PK pagination (no OFFSET), hashes real values, requires expectedDiffHash, handles truncation/resume, and compares Blob/BigInt/NULL safely', async () => {
  // Canonical type-safe equality & serialization checks
  assert.equal(valuesEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3])), true);
  assert.equal(valuesEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4])), false);
  assert.equal(valuesEqual(9007199254740993n, 9007199254740993n), true);
  assert.equal(valuesEqual(9007199254740993n, 9007199254740994n), false);
  assert.equal(valuesEqual(10, '10'), false);
  assert.equal(valuesEqual(null, 0), false);
  assert.notEqual(canonicalSerializeValue(new Uint8Array([1])), canonicalSerializeValue({ 0: 1 }));
  assert.notEqual(canonicalSerializeValue(9007199254740993n), canonicalSerializeValue(9007199254740992));

  const d1Raw = new DatabaseSync(':memory:');
  const tursoRaw = new DatabaseSync(':memory:');
  d1Raw.exec(fs.readFileSync(D1_SCHEMA_PATH, 'utf8'));
  tursoRaw.exec(fs.readFileSync(TURSO_MIGRATION_PATH, 'utf8'));

  const seenSql = [];
  function wrapTrack(raw) {
    const adapter = createRealSqliteD1Adapter(raw);
    return {
      prepare(sql) {
        seenSql.push(sql);
        return adapter.prepare(sql);
      },
      batch: adapter.batch.bind(adapter),
      exec: adapter.exec.bind(adapter)
    };
  }
  const d1 = wrapTrack(d1Raw);
  const turso = wrapTrack(tursoRaw);

  const ins = d1Raw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)');
  const insT = tursoRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)');
  for (let i = 1; i <= 5; i++) {
    ins.run('btc', i * 100, i * 10, 'live');
    insT.run('btc', i * 100, i === 3 ? 999 : i * 10, 'live');
  }

  // Full dry run with tiny pageSize=2 exercises multi-page composite-PK keyset pagination
  const r1 = await reconcileTableData({
    sourceDb: d1,
    targetDb: turso,
    tableName: 'price_history_v2',
    pageSize: 2
  });
  assert.equal(r1.pagination, 'keyset_pk');
  assert.equal(r1.complete, true);
  assert.equal(r1.truncated, false);
  assert.equal(r1.counts.mismatchedRows, 1);
  assert.equal(seenSql.some((s) => /\bOFFSET\b/i.test(s)), false, 'Reconciliation must NEVER use OFFSET');

  // Changing mismatched VALUE (same column 'price'!) MUST change diffHash
  tursoRaw.prepare('UPDATE price_history_v2 SET price = 888 WHERE asset_id = ? AND t = ?').run('btc', 300);
  const r2 = await reconcileTableData({
    sourceDb: d1,
    targetDb: turso,
    tableName: 'price_history_v2',
    pageSize: 2
  });
  assert.notEqual(r1.diffHash, r2.diffHash, 'Value change in same mismatched column must change diffHash');

  // Mandatory expectedDiffHash check on apply: true
  await assert.rejects(
    () => reconcileTableData({
      sourceDb: d1,
      targetDb: turso,
      tableName: 'price_history_v2',
      apply: true,
      confirmRepair: true
    }),
    /expectedDiffHash/
  );

  // Stale hash from r1 MUST fail against current state r2
  await assert.rejects(
    () => reconcileTableData({
      sourceDb: d1,
      targetDb: turso,
      tableName: 'price_history_v2',
      apply: true,
      confirmRepair: true,
      expectedDiffHash: r1.diffHash
    }),
    /expectedDiffHash/
  );

  // Truncation safety: maxRows=2 must report complete=false, truncated=true, inSync=false, valid nextKey, and block repair
  const trunc = await reconcileTableData({
    sourceDb: d1,
    targetDb: turso,
    tableName: 'price_history_v2',
    pageSize: 2,
    maxRows: 2
  });
  assert.equal(trunc.complete, false);
  assert.equal(trunc.truncated, true);
  assert.equal(trunc.inSync, false);
  assert.deepEqual(trunc.cursor.nextKey, ['btc', 200]);

  await assert.rejects(
    () => reconcileTableData({
      sourceDb: d1,
      targetDb: turso,
      tableName: 'price_history_v2',
      pageSize: 2,
      maxRows: 2,
      apply: true,
      confirmRepair: true,
      expectedDiffHash: trunc.diffHash
    }),
    /truncated/
  );

  // Resume from cursor.nextKey finds remaining rows including mismatched btc@300
  const resumed = await reconcileTableData({
    sourceDb: d1,
    targetDb: turso,
    tableName: 'price_history_v2',
    pageSize: 2,
    resumeAfterKey: trunc.cursor.nextKey
  });
  assert.equal(resumed.complete, true);
  assert.equal(resumed.cursor.processedRows, 3);
  assert.equal(resumed.counts.mismatchedRows, 1);

  d1Raw.close();
  tursoRaw.close();
});

// 34. Final audit: strict tokenizer-based logical key extraction across all 7 tables
test('final audit sql logical keys: validates full composite PK across all 7 tables and fails closed on every ambiguous/invalid form', () => {
  // All 7 real tables: valid full composite PK extraction (including quoted idents, literals, comments, ? inside string, ON CONFLICT)
  assert.deepEqual(
    extractLogicalKeysFromSql('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)', ['btc', 100, 50, 'live']),
    { table: 'price_history_v2', asset_id: 'btc', t: 100 }
  );
  assert.deepEqual(
    extractLogicalKeysFromSql(
      'INSERT OR REPLACE INTO "price_history_hourly" (`asset_id`, [bucket_ts], src, price) VALUES (?, ?, ?, ?) ON CONFLICT(asset_id, bucket_ts, src) DO UPDATE SET price = excluded.price',
      ['btc', 3600, 'tgju', 120]
    ),
    { table: 'price_history_hourly', asset_id: 'btc', bucket_ts: 3600, src: 'tgju' }
  );
  assert.deepEqual(
    extractLogicalKeysFromSql('INSERT OR IGNORE INTO price_history_4h (asset_id, bucket_ts, price, src) VALUES (?, ?, ?, ?)', ['eth', 14400, 3000, 'live']),
    { table: 'price_history_4h', asset_id: 'eth', bucket_ts: 14400 }
  );
  assert.deepEqual(
    extractLogicalKeysFromSql('INSERT INTO price_history_8h (asset_id, bucket_ts, price, src) VALUES (?, ?, ?, ?)', ['sol', 28800, 150, 'live']),
    { table: 'price_history_8h', asset_id: 'sol', bucket_ts: 28800 }
  );
  assert.deepEqual(
    extractLogicalKeysFromSql("INSERT INTO price_history_daily (asset_id, day_ts, src, price) VALUES ('gold_18', 1700000000, 'tgju', 3000)", []),
    { table: 'price_history_daily', asset_id: 'gold_18', day_ts: 1700000000, src: 'tgju' }
  );
  assert.deepEqual(
    extractLogicalKeysFromSql('INSERT INTO price_history_3d (asset_id, bucket_ts, price, src) VALUES (?, ?, ?, ?)', ['btc', 259200, 50000, 'live']),
    { table: 'price_history_3d', asset_id: 'btc', bucket_ts: 259200 }
  );
  assert.deepEqual(
    extractLogicalKeysFromSql(
      "INSERT INTO source_history_daily (asset_id, day_ts, source, quality) VALUES (?, ?, ?, 'ok?still?text') /* ? comment */",
      ['usd', 1700000000, 'tabloo']
    ),
    { table: 'source_history_daily', asset_id: 'usd', day_ts: 1700000000, source: 'tabloo' }
  );

  // Placeholders in SET before WHERE + '?' inside string literal in SET/WHERE must NOT shift param index
  assert.deepEqual(
    extractLogicalKeysFromSql(
      "UPDATE price_history_hourly SET price = ?, updated_at = ? /* ? */ WHERE asset_id = 'a?b' AND bucket_ts = ? AND src = ?",
      [111, 222, 3600, 'live']
    ),
    { table: 'price_history_hourly', asset_id: 'a?b', bucket_ts: 3600, src: 'live' }
  );

  // Exact DELETE analyzes as opKind='delete' with exact key
  const delAnalysis = analyzeLogicalWrite(
    'DELETE FROM source_history_daily WHERE asset_id = ? AND day_ts = ? AND source = ?',
    ['gold_18', 1700000000, 'tabloo']
  );
  assert.equal(delAnalysis.opKind, 'delete');
  assert.deepEqual(delAnalysis.exactKey, { table: 'source_history_daily', asset_id: 'gold_18', day_ts: 1700000000, source: 'tabloo' });

  // Incomplete composite PKs MUST return null
  assert.equal(extractLogicalKeysFromSql('DELETE FROM price_history_hourly WHERE asset_id = ? AND bucket_ts = ?', ['btc', 3600]), null);
  assert.equal(extractLogicalKeysFromSql('DELETE FROM price_history_daily WHERE asset_id = ? AND day_ts = ?', ['btc', 86400]), null);
  assert.equal(extractLogicalKeysFromSql('DELETE FROM source_history_daily WHERE asset_id = ? AND day_ts = ?', ['usd', 86400]), null);
  assert.equal(extractLogicalKeysFromSql('INSERT INTO price_history_hourly (asset_id, bucket_ts, price) VALUES (?, ?, ?)', ['btc', 3600, 10]), null);

  // Ambiguous SQL forms MUST fail closed
  assert.equal(extractLogicalKeysFromSql('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?), (?, ?, ?, ?)', ['btc', 1, 10, 's', 'eth', 2, 20, 's']), null);
  assert.equal(extractLogicalKeysFromSql('INSERT INTO price_history_v2 (asset_id, t, price, src) SELECT asset_id, t, price, src FROM price_history_v2 WHERE asset_id = ?', ['btc']), null);
  assert.equal(extractLogicalKeysFromSql('UPDATE price_history_v2 SET price = ? WHERE asset_id = ? AND t = ? OR asset_id = ?', [10, 'btc', 1, 'eth']), null);
  assert.equal(extractLogicalKeysFromSql('UPDATE price_history_v2 SET price = ? WHERE asset_id IN (?, ?) AND t = ?', [10, 'btc', 'eth', 1]), null);
  assert.equal(extractLogicalKeysFromSql('UPDATE price_history_v2 SET price = ? WHERE asset_id = ? AND t = (SELECT MAX(t) FROM price_history_v2)', [10, 'btc']), null);
  assert.equal(extractLogicalKeysFromSql('UPDATE price_history_v2 SET t = ? WHERE asset_id = ? AND t = ?', [200, 'btc', 100]), null);
  assert.equal(extractLogicalKeysFromSql('UPDATE price_history_v2 SET price = ? WHERE asset_id = ? AND t >= ?', [10, 'btc', 100]), null);
  assert.equal(extractLogicalKeysFromSql('UPDATE price_history_v2 SET price = ? WHERE asset_id = ? AND t != ?', [10, 'btc', 100]), null);
  assert.equal(extractLogicalKeysFromSql('DELETE FROM price_history_v2 WHERE asset_id = ? AND t = ?; DELETE FROM price_history_v2', ['btc', 100]), null);
  assert.equal(extractLogicalKeysFromSql('DELETE FROM price_history_v2 WHERE asset_id = ?1 AND t = ?2', ['btc', 100]), null);
  assert.equal(extractLogicalKeysFromSql('DELETE FROM price_history_v2 WHERE asset_id = :a AND t = :t', ['btc', 100]), null);
  assert.equal(extractLogicalKeysFromSql('DELETE FROM price_history_v2 WHERE asset_id = ? AND t = ?', ['btc']), null);
  assert.equal(extractLogicalKeysFromSql('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, COALESCE(?, 1), ?, ?)', ['btc', 100, 10, 's']), null);
  assert.equal(extractLogicalKeysFromSql('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)', [null, 100, 10, 's']), null);

  // Strict scalar/key validation: NO silent truncation, NO floats/-0/unsafe ints, NO extra keys
  const longAsset = 'a'.repeat(129);
  assert.equal(sanitizeScalarKey(longAsset, 'text'), undefined);
  assert.equal(extractLogicalKeysFromSql('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)', [longAsset, 100, 10, 's']), null);
  assert.equal(sanitizeScalarKey('   ', 'text', { allowEmptyString: false }), undefined);
  assert.equal(sanitizeScalarKey(100.5, 'int'), undefined);
  assert.equal(sanitizeScalarKey(-0, 'int'), undefined);
  assert.equal(sanitizeScalarKey(9007199254740992, 'int'), undefined);
  assert.equal(sanitizeLogicalKeys({ table: 'price_history_v2', asset_id: 'btc', t: 100, src: 'extra' }), null);
  assert.equal(sanitizeLogicalKeys({ table: 'price_history_v2', asset_id: 'btc' }), null);
  assert.deepEqual(sanitizeLogicalKeys({ table: 'price_history_v2', asset_id: 'btc', t: 9007199254740993n }), {
    table: 'price_history_v2',
    asset_id: 'btc',
    t: '9007199254740993'
  });
});

// 35. Final audit: Mirror Failure Ledger CAS concurrency, LIKE escaping, corrupt record filtering, delete policy, and degraded health
test('final audit mirror ledger: atomic CAS prevents lost updates/prune races, escapes LIKE wildcards, filters corrupt rows, and tracks degraded health', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(D1_SCHEMA_PATH, 'utf8'));
  const d1 = createRealSqliteD1Adapter(db);

  // Inject an async yield into prepare/run to force real interleaving across concurrent calls
  function createYieldingD1(inner) {
    return {
      prepare(sql) {
        const stmt = inner.prepare(sql);
        const wrap = (s) => ({
          bind(...args) { return wrap(s.bind(...args)); },
          async first(col) {
            await Promise.resolve();
            return s.first(col);
          },
          async all() {
            await Promise.resolve();
            return s.all();
          },
          async run() {
            await Promise.resolve();
            return s.run();
          }
        });
        return wrap(stmt);
      },
      batch: inner.batch.bind(inner),
      exec: inner.exec.bind(inner)
    };
  }

  let now = 1_700_000_000_000;
  const ledger = createMirrorFailureLedger(createYieldingD1(d1), { nowFn: () => now });
  const sql = 'INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)';

  // 1) Concurrent recordFailure CAS -> ZERO lost attempts
  const results = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      ledger.recordFailure({ op: 'run', sql, params: ['btc', 100, 10 + i, 'live'], error: new Error(`fail-${i}`) })
    )
  );
  assert.ok(results.every((r) => r.recorded === true));
  const listedAfter = await ledger.listFailures();
  assert.equal(listedAfter.length, 1);
  assert.equal(listedAfter[0].attempts, 5, 'CAS retry loop must not lose concurrent increments');
  assert.equal(listedAfter[0].version, 5);

  // 2) Exact DELETE is marked pending/keyExact=true, replayEligible=false, replayMode='manual_delete_review'
  const delRec = await ledger.recordFailure({
    op: 'run',
    sql: 'DELETE FROM price_history_v2 WHERE asset_id = ? AND t = ?',
    params: ['eth', 200],
    error: new Error('del fail')
  });
  assert.equal(delRec.record.status, 'pending');
  assert.equal(delRec.record.keyExact, true);
  assert.equal(delRec.record.replayEligible, false);
  assert.equal(delRec.record.replayable, false);
  assert.equal(delRec.record.replayMode, 'manual_delete_review');

  // 3) LIKE wildcard '_' safety & corrupt JSON / mismatched id filtering
  db.prepare('INSERT INTO kv (k, v, updated_at) VALUES (?, ?, ?)').run('tursoXmirrorYfail:fake', JSON.stringify({ id: 'tursoXmirrorYfail:fake', status: 'pending' }), now);
  db.prepare('INSERT INTO kv (k, v, updated_at) VALUES (?, ?, ?)').run(`${MIRROR_FAILURE_KEY_PREFIX}corrupt`, '{not-json', now);
  db.prepare('INSERT INTO kv (k, v, updated_at) VALUES (?, ?, ?)').run(`${MIRROR_FAILURE_KEY_PREFIX}mismatch`, JSON.stringify({ id: `${MIRROR_FAILURE_KEY_PREFIX}other`, status: 'pending' }), now);
  const cleanList = await ledger.listFailures();
  assert.equal(cleanList.length, 2, 'LIKE wildcard fake key, corrupt JSON, and id-mismatched rows must be ignored');

  // 4) markResolved conflict protection with expectedVersion
  const staleRes = await ledger.markResolved(listedAfter[0].id, { status: 'resolved', expectedVersion: 1 });
  assert.equal(staleRes.updated, false);
  assert.equal(staleRes.conflict, true);
  assert.equal(staleRes.reason, 'version_mismatch');

  const okRes = await ledger.markResolved(listedAfter[0].id, { status: 'resolved', expectedVersion: 5 });
  assert.equal(okRes.updated, true);
  assert.equal(okRes.conflict, false);
  assert.equal(okRes.status, 'resolved');

  // 5) pruneResolved snapshot DELETE protects a row concurrently reverted to pending
  now += 10 * 24 * 60 * 60 * 1000;
  let intercepted = false;
  const racePruneDb = {
    prepare(q) {
      const s = d1.prepare(q);
      const wrap = (stmt) => ({
        bind(...args) { return wrap(stmt.bind(...args)); },
        async all() {
          const r = await stmt.all();
          if (!intercepted && q.includes('SELECT k, v FROM kv')) {
            intercepted = true;
            // Concurrent new failure reverts the resolved record back to pending right before DELETE!
            await ledger.recordFailure({ op: 'run', sql, params: ['btc', 100, 99, 'live'], error: new Error('new fail') });
          }
          return r;
        },
        async run() { return stmt.run(); },
        async first(col) { return stmt.first(col); }
      });
      return wrap(s);
    }
  };
  const raceLedger = createMirrorFailureLedger(racePruneDb, { nowFn: () => now });
  const racePruneRes = await raceLedger.pruneResolved({ olderThanMs: 7 * 24 * 60 * 60 * 1000 });
  assert.equal(racePruneRes.pruned, 0, 'Snapshot DELETE WHERE k=? AND v=? must NOT prune row reverted to pending');
  assert.equal(racePruneRes.skippedConflict, 1);
  const afterRace = await ledger.listFailures();
  const btcStillThere = afterRace.find((x) => x.keys?.asset_id === 'btc');
  assert.ok(btcStillThere && btcStillThere.status === 'pending' && btcStillThere.attempts === 6);

  // 6) Concurrent double prune counts total pruned accurately (never double-counts)
  await ledger.markResolved(btcStillThere.id, { status: 'resolved', expectedVersion: btcStillThere.version });
  now += 10 * 24 * 60 * 60 * 1000;
  const [p1, p2] = await Promise.all([
    ledger.pruneResolved({ olderThanMs: 7 * 24 * 60 * 60 * 1000 }),
    ledger.pruneResolved({ olderThanMs: 7 * 24 * 60 * 60 * 1000 })
  ]);
  assert.equal(p1.pruned + p2.pruned, 1, 'Double concurrent prune must remove the record once total');

  // 7) Degraded ledger health + missing secondaryDb.batch() logging WITHOUT failing primary D1 writes
  const failingOpsDb = {
    prepare(q) {
      if (q.includes('INTO kv') || q.includes('FROM kv') || q.includes('UPDATE kv')) {
        return {
          bind() { return this; },
          async first() { throw new Error('d1 kv down'); },
          async all() { throw new Error('d1 kv down'); },
          async run() { throw new Error('d1 kv down'); }
        };
      }
      return d1.prepare(q);
    },
    batch: d1.batch.bind(d1),
    exec: d1.exec.bind(d1)
  };
  const noBatchTurso = {
    prepare() {
      return {
        bind() { return this; },
        async run() { throw new Error('turso down'); }
      };
    }
  };
  const degradedStore = createMarketHistoryStore(
    { DB: failingOpsDb, MARKET_HISTORY_DB_MODE: 'dual' },
    { tursoDb: noBatchTurso, persistMirrorFailures: true }
  );
  // Primary D1 write succeeds even when both Turso and ledger fail
  const insOk = await degradedStore.historyDb.prepare(sql).bind('sol', 300, 150, 'live').run();
  assert.equal(insOk.success, true);
  assert.equal(degradedStore.ledgerStatus, 'degraded');
  assert.equal(degradedStore.getLedgerHealth().usable, false);
  assert.ok(degradedStore.getLedgerHealth().failedCount >= 1);

  // Missing secondaryDb.batch() is logged as TURSO_UNSUPPORTED_OPERATION on healthy ledger
  const healthyLedgerStore = createMarketHistoryStore(
    { DB: d1, MARKET_HISTORY_DB_MODE: 'dual' },
    { tursoDb: noBatchTurso, persistMirrorFailures: true }
  );
  await healthyLedgerStore.historyDb.batch([
    healthyLedgerStore.historyDb.prepare(sql).bind('xrp', 400, 2, 'live')
  ]);
  const batchEntries = await healthyLedgerStore.mirrorLedger.listFailures();
  const unsupportedBatch = batchEntries.find((e) => e.op === 'batch');
  assert.ok(unsupportedBatch);
  assert.equal(unsupportedBatch.errorCode, 'TURSO_UNSUPPORTED_OPERATION');
  assert.equal(unsupportedBatch.status, 'unknown_key');
  assert.equal(unsupportedBatch.replayEligible, false);
  assert.equal(unsupportedBatch.replayable, false);

  db.close();
});

// 36. Final audit: reconciliation bounds, UTF-8 BINARY collation, config-sensitive diffHash, scan drift & Phase-2 repair abort, multi-table hash guard
test('final audit reconciliation: enforces hard bounds, matches SQLite UTF-8 order, binds diffHash to config, aborts on drift, and rejects bare multi-table hash', async () => {
  // compareSqlScalar UTF-8 byte order vs REAL SQLite BINARY collation (non-BMP U+1F600 > U+F900 in UTF-8, opposite in UTF-16!)
  const sortDb = new DatabaseSync(':memory:');
  sortDb.exec('CREATE TABLE s (k TEXT PRIMARY KEY)');
  sortDb.prepare('INSERT INTO s (k) VALUES (?)').run('\u{1F600}');
  sortDb.prepare('INSERT INTO s (k) VALUES (?)').run('\uF900');
  const sqliteOrder = sortDb.prepare('SELECT k FROM s ORDER BY k ASC').all().map((r) => r.k);
  const jsOrder = ['\u{1F600}', '\uF900'].sort((a, b) => compareSqlScalar(a, b));
  assert.deepEqual(jsOrder, sqliteOrder, 'compareSqlScalar must match SQLite UTF-8 BINARY collation for non-BMP Unicode');
  sortDb.close();

  // Exact bigint vs fractional number comparison
  assert.equal(compareSqlScalar(1n, 1.5), -1);
  assert.equal(compareSqlScalar(2n, 1.5), 1);
  assert.equal(compareSqlScalar(1n, 1), 0);
  assert.equal(compareSqlScalar(9007199254740993n, 9007199254740992), 1);

  const d1Raw = new DatabaseSync(':memory:');
  const tursoRaw = new DatabaseSync(':memory:');
  d1Raw.exec(fs.readFileSync(D1_SCHEMA_PATH, 'utf8'));
  tursoRaw.exec(fs.readFileSync(TURSO_MIGRATION_PATH, 'utf8'));
  const d1 = createRealSqliteD1Adapter(d1Raw);
  const turso = createRealSqliteD1Adapter(tursoRaw);

  // Hard bounds validation
  for (const badMax of [Infinity, -1, 1.5, 0, HARD_MAX_RECONCILE_ROWS + 1]) {
    await assert.rejects(
      () => reconcileTableData({ sourceDb: d1, targetDb: turso, tableName: 'price_history_v2', maxRows: badMax }),
      /maxRows/
    );
  }
  for (const badPage of [0, -5, 2.2, HARD_MAX_PAGE_SIZE + 1]) {
    await assert.rejects(
      () => reconcileTableData({ sourceDb: d1, targetDb: turso, tableName: 'price_history_v2', pageSize: badPage }),
      /pageSize/
    );
  }
  for (const badTol of [-1, NaN, Infinity]) {
    await assert.rejects(
      () => reconcileTableData({ sourceDb: d1, targetDb: turso, tableName: 'price_history_v2', floatTolerance: badTol }),
      /floatTolerance/
    );
  }

  // Seed data & verify config-sensitive diffHash
  d1Raw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('btc', 100, 10, 'live');
  d1Raw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('eth', 100, 20, 'live');
  tursoRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('btc', 100, 10, 'live');
  tursoRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('eth', 100, 20, 'live');

  const hBtc = await reconcileTableData({ sourceDb: d1, targetDb: turso, tableName: 'price_history_v2', assetId: 'btc' });
  const hEth = await reconcileTableData({ sourceDb: d1, targetDb: turso, tableName: 'price_history_v2', assetId: 'eth' });
  const hTol = await reconcileTableData({ sourceDb: d1, targetDb: turso, tableName: 'price_history_v2', assetId: 'btc', floatTolerance: 0.5 });
  const hRange = await reconcileTableData({ sourceDb: d1, targetDb: turso, tableName: 'price_history_v2', assetId: 'btc', fromTs: 50, toTs: 150 });
  assert.equal(hBtc.schemaVersion, RECONCILIATION_SCHEMA_VERSION);
  assert.equal(hBtc.sharedAtomicSnapshot, false);
  assert.notEqual(hBtc.diffHash, hEth.diffHash, 'diffHash must vary with assetId filter');
  assert.notEqual(hBtc.diffHash, hTol.diffHash, 'diffHash must vary with floatTolerance');
  assert.notEqual(hBtc.diffHash, hRange.diffHash, 'diffHash must vary with fromTs/toTs filter');

  // Mid-scan insert/delete -> scanConsistent: false, inSync: false, blocks repair
  let mutatedMidScan = false;
  const mutatingSrc = {
    prepare(sql) {
      const s = d1.prepare(sql);
      const wrap = (stmt) => ({
        bind(...args) { return wrap(stmt.bind(...args)); },
        async first(col) { return stmt.first(col); },
        async run() { return stmt.run(); },
        async all() {
          const r = await stmt.all();
          if (!mutatedMidScan && sql.includes('ORDER BY asset_id, t ASC LIMIT ?')) {
            mutatedMidScan = true;
            d1Raw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('sol', 200, 99, 'live');
          }
          return r;
        }
      });
      return wrap(s);
    },
    batch: d1.batch.bind(d1),
    exec: d1.exec.bind(d1)
  };
  const driftReport = await reconcileTableData({ sourceDb: mutatingSrc, targetDb: turso, tableName: 'price_history_v2' });
  assert.equal(driftReport.scanConsistent, false);
  assert.equal(driftReport.inSync, false);

  // Create deterministic mismatch so dry-run succeeds cleanly, then inject drift right before Phase-2 per-PK re-read
  tursoRaw.prepare('UPDATE price_history_v2 SET price = 5 WHERE asset_id = ? AND t = ?').run('btc', 100);
  const stableDry = await reconcileTableData({ sourceDb: d1, targetDb: turso, tableName: 'price_history_v2' });
  assert.equal(stableDry.scanConsistent, true);
  assert.equal(stableDry.counts.mismatchedRows, 1);

  let injectedPhase2Drift = false;
  const phase2DriftTarget = {
    prepare(sql) {
      const s = turso.prepare(sql);
      const wrap = (stmt) => ({
        bind(...args) { return wrap(stmt.bind(...args)); },
        async all() { return stmt.all(); },
        async run() { return stmt.run(); },
        async first(col) {
          if (!injectedPhase2Drift && sql.includes('WHERE asset_id = ? AND t = ? LIMIT 1')) {
            injectedPhase2Drift = true;
            // Concurrent writer updates target row to newer value 777 right before repair write
            tursoRaw.prepare('UPDATE price_history_v2 SET price = 777 WHERE asset_id = ? AND t = ?').run('btc', 100);
          }
          return stmt.first(col);
        }
      });
      return wrap(s);
    },
    batch: turso.batch.bind(turso),
    exec: turso.exec.bind(turso)
  };
  const aborted = await reconcileTableData({
    sourceDb: d1,
    targetDb: phase2DriftTarget,
    tableName: 'price_history_v2',
    apply: true,
    confirmRepair: true,
    expectedDiffHash: stableDry.diffHash
  });
  assert.equal(aborted.repair.attempted, true);
  assert.equal(aborted.repair.abortedReason, 'concurrent_data_change');
  assert.equal(aborted.repair.repairedRows, 0);
  assert.equal(tursoRaw.prepare('SELECT price FROM price_history_v2 WHERE asset_id = ? AND t = ?').get('btc', 100).price, 777, 'Stale scan must NEVER overwrite newer row');

  // reconcileAllMarketHistoryTables rejects bare expectedDiffHash string on apply: true
  await assert.rejects(
    () => reconcileAllMarketHistoryTables({
      sourceDb: d1,
      targetDb: turso,
      apply: true,
      confirmRepair: true,
      expectedDiffHash: stableDry.diffHash
    }),
    /expectedDiffHashes/
  );

  // Supports per-table expectedDiffHashes map cleanly when all tables are in sync
  tursoRaw.prepare('UPDATE price_history_v2 SET price = 10 WHERE asset_id = ? AND t = ?').run('btc', 100);
  tursoRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('sol', 200, 99, 'live');
  const dryAll = await reconcileAllMarketHistoryTables({ sourceDb: d1, targetDb: turso });
  const hashMap = Object.fromEntries(Object.entries(dryAll.tables).map(([k, v]) => [k, v.diffHash]));
  const applyAll = await reconcileAllMarketHistoryTables({
    sourceDb: d1,
    targetDb: turso,
    apply: true,
    confirmRepair: true,
    expectedDiffHashes: hashMap
  });
  assert.equal(applyAll.allInSync, true);
  assert.equal(applyAll.complete, true);
  assert.equal(applyAll.scanConsistent, true);

  d1Raw.close();
  tursoRaw.close();
});

// 37. Final audit: adapter numeric precision (no unsafe int -> float downgrade) and pipeline/batch secret redaction
test('final audit adapter: rejects unsafe JS integers without float downgrade, preserves exact binary/int bounds, and redacts pipeline/batch secrets', async () => {
  // Unsafe JS integers MUST throw TURSO_BIND_ERROR (not_executed) instead of silent float downgrade
  for (const unsafeNum of [9007199254740992, -9007199254740992, 1e20]) {
    assert.throws(
      () => encodeHranaValue(unsafeNum),
      (err) => err.code === 'TURSO_BIND_ERROR' && err.executionState === 'not_executed'
    );
  }
  // Safe JS integer bounds, BigInt int64 bounds, -0, ArrayBuffer, DataView, non-zero-offset TypedArray
  assert.deepEqual(encodeHranaValue(Number.MAX_SAFE_INTEGER), { type: 'integer', value: '9007199254740991' });
  assert.deepEqual(encodeHranaValue(Number.MIN_SAFE_INTEGER), { type: 'integer', value: '-9007199254740991' });
  assert.deepEqual(encodeHranaValue(9223372036854775807n), { type: 'integer', value: '9223372036854775807' });
  assert.deepEqual(encodeHranaValue(-9223372036854775808n), { type: 'integer', value: '-9223372036854775808' });
  assert.throws(
    () => encodeHranaValue(9223372036854775808n),
    (err) => err.code === 'TURSO_BIND_ERROR' && err.executionState === 'not_executed'
  );
  const negZero = encodeHranaValue(-0);
  assert.equal(negZero.type, 'float');
  assert.equal(Object.is(negZero.value, -0), true);

  const ab = new Uint8Array([9, 10, 11, 12]).buffer;
  assert.deepEqual(encodeHranaValue(ab), { type: 'blob', base64: btoa(String.fromCharCode(9, 10, 11, 12)) });
  assert.deepEqual(encodeHranaValue(new DataView(ab, 1, 2)), { type: 'blob', base64: btoa(String.fromCharCode(10, 11)) });
  assert.deepEqual(encodeHranaValue(new Uint8Array(ab, 2, 2)), { type: 'blob', base64: btoa(String.fromCharCode(11, 12)) });

  // Secret redaction on TURSO_PIPELINE_ERROR and TURSO_BATCH_STEP_ERROR
  const secretToken = 'eyJhbGciOiJIUzI1NiJ9.pipeline_secret.sig';
  assert.equal(sanitizeSensitiveText(`leak ${secretToken} Bearer abc.def.ghi`, secretToken).includes(secretToken), false);
  assert.equal(sanitizeSensitiveText(`leak ${secretToken} Bearer abc.def.ghi`, secretToken).includes('abc.def.ghi'), false);

  const pipelineErrClient = createTursoMarketDb({
    url: 'libsql://test.turso.io',
    authToken: secretToken,
    fetchImpl: async () => makeJsonResponse({
      results: [
        { type: 'error', error: { message: `bad auth ${secretToken} ?authToken=xyz123`, code: 'AUTH' } },
        { type: 'ok', response: { type: 'close' } }
      ]
    })
  });
  await assert.rejects(
    () => pipelineErrClient.prepare('SELECT 1').all(),
    (err) => err.code === 'TURSO_PIPELINE_ERROR' && !err.message.includes(secretToken) && !err.message.includes('xyz123')
  );

  const batchErrClient = createTursoMarketDb({
    url: 'libsql://test.turso.io',
    authToken: secretToken,
    fetchImpl: async () => makeJsonResponse({
      results: [
        {
          type: 'ok',
          response: {
            type: 'batch',
            result: {
              step_results: [null, null],
              step_errors: [{ message: `step fail Bearer ${secretToken}`, code: 'ERR' }, null]
            }
          }
        },
        { type: 'ok', response: { type: 'close' } }
      ]
    })
  });
  await assert.rejects(
    () => batchErrClient.batch([batchErrClient.prepare('SELECT 1'), batchErrClient.prepare('SELECT 2')], { transaction: false }),
    (err) => err.code === 'TURSO_BATCH_STEP_ERROR' && !err.message.includes(secretToken)
  );
});

