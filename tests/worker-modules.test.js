import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import worker, {
  PriceCoordinator,
  ASSETS,
  CRYPTO_ICONS,
  getPriceFreshnessS,
  getSnapshotStaleS,
  writePricesKvSnapshot,
  writeSparksKvSnapshot,
  getPrices,
  publicPrices,
  getSparks,
  publicSparks,
  recordD1DomesticHistory,
  refreshPrices,
  domesticTime,
  history,
  buildAndPersistServerHistoryBundle,
  rollupAndPrunePriceHistory,
  upsertD1HistoricalPoint,
  buildAndPersistServerSparks,
  planD1SparkHydration,
  loadData,
  saveData,
  transferUserAssetsSafely,
  checkAlerts,
  rateLimit,
  sendMail,
  ensureDatabaseMigrations,
  getDatabaseMigrationStatus,
  runCron,
  refreshMeta,
  __resetWorkerStateForTests,
  __ageUserDataCacheForTests
} from '../src/worker.js';
import { D1_HISTORY_ASSET_IDS } from '../src/shared/market/index.js';
import { SPARK_WINDOW_SEC, SPARKS_SNAPSHOT_KEY } from '../src/shared/sparks/index.js';

import { sha256 } from '../src/shared/security/index.js';
import { HttpError, verifyCsrf, withIsolatedPrivateHeaders } from '../src/worker/http.js';
import { getLastD1RecordedMap, getDirtySparksSinceMap } from '../src/worker/market/d1-history.js';
import { createSignedToken, verifySignedToken, currentUser, requireAdmin, requirePrimaryAdmin } from '../src/worker/auth/session.js';
import { staticResponse, MANIFEST, SW_JS } from '../src/worker/routes/static.js';
import { handleFetch } from '../src/worker/routes/index.js';
import { handleScheduled } from '../src/worker/cron/scheduled.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const workerDir = path.join(rootDir, 'src', 'worker');
const sharedDir = path.join(rootDir, 'src', 'shared');

function listJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsFiles(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out.sort();
}

function parseRelativeImports(filePath) {
  const src = fs.readFileSync(filePath, 'utf8');
  const imports = [];
  const re = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    imports.push(path.resolve(path.dirname(filePath), m[1]));
  }
  return imports;
}

function createSqliteD1(schemaSql) {
  const db = new DatabaseSync(':memory:');
  if (schemaSql) db.exec(schemaSql);
  const makeStmt = (sql, params = []) => ({
    _isSelect: /^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(sql),
    bind(...args) {
      return makeStmt(sql, args);
    },
    async first() {
      const row = db.prepare(sql).get(...params);
      return row ?? null;
    },
    async all() {
      const results = db.prepare(sql).all(...params);
      return { results };
    },
    async run() {
      const info = db.prepare(sql).run(...params);
      return { success: true, meta: { changes: Number(info?.changes ?? 0) } };
    }
  });
  return {
    raw: db,
    prepare(sql) {
      return makeStmt(sql);
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(s._isSelect ? await s.all() : await s.run());
      return out;
    }
  };
}

function createMemoryDoState() {
  const map = new Map();
  return {
    storage: {
      async get(key) {
        return map.has(key) ? structuredClone(map.get(key)) : undefined;
      },
      async put(key, val) {
        map.set(key, structuredClone(val));
      },
      async delete(key) {
        map.delete(key);
      }
    }
  };
}

test('worker-modules: src/worker.js is a thin entrypoint with an acyclic module graph under src/worker/', () => {
  const entryPath = path.join(rootDir, 'src', 'worker.js');
  const entryLines = fs.readFileSync(entryPath, 'utf8').split('\n').length;
  assert.ok(entryLines < 150, `src/worker.js should be a thin entrypoint (<150 lines), got ${entryLines}`);

  const workerFiles = [entryPath, ...listJsFiles(workerDir)];
  assert.ok(workerFiles.length >= 20, `Expected modular files under src/worker/, got ${workerFiles.length}`);

  // 1. Cycle detection via DFS
  const graph = new Map();
  for (const f of workerFiles) {
    graph.set(f, parseRelativeImports(f));
  }

  const state = new Map(); // 0=unvisited, 1=visiting, 2=visited
  const stack = [];
  const visit = (node) => {
    state.set(node, 1);
    stack.push(node);
    for (const dep of graph.get(node) || []) {
      assert.ok(fs.existsSync(dep), `Broken relative import ${dep} from ${node}`);
      const depState = state.get(dep) || 0;
      if (depState === 1) {
        const cycle = stack.slice(stack.indexOf(dep)).concat(dep).map((p) => path.relative(rootDir, p));
        assert.fail(`Circular dependency detected: ${cycle.join(' -> ')}`);
      }
      if (depState === 0 && graph.has(dep)) visit(dep);
    }
    stack.pop();
    state.set(node, 2);
  };
  for (const f of workerFiles) {
    if (!state.get(f)) visit(f);
  }

  // 2. Clean boundary: src/shared/* must never import from src/worker/* or src/worker.js
  for (const sharedFile of listJsFiles(sharedDir)) {
    for (const dep of parseRelativeImports(sharedFile)) {
      const rel = path.relative(rootDir, dep);
      assert.equal(
        rel === 'src/worker.js' || rel.startsWith('src/worker/'),
        false,
        `Shared module ${path.relative(rootDir, sharedFile)} must not import Worker module ${rel}`
      );
    }
  }
});

test('worker-modules: preserves default { fetch, scheduled }, PriceCoordinator, and all backward-compatible named exports', () => {
  assert.equal(typeof worker?.fetch, 'function');
  assert.equal(typeof worker?.scheduled, 'function');
  assert.equal(typeof PriceCoordinator, 'function');
  assert.ok(ASSETS && typeof ASSETS === 'object' && 'usd' in ASSETS && 'btc' in ASSETS);
  assert.ok(CRYPTO_ICONS && typeof CRYPTO_ICONS === 'object');

  const fns = {
    getPriceFreshnessS,
    getSnapshotStaleS,
    writePricesKvSnapshot,
    writeSparksKvSnapshot,
    getPrices,
    publicPrices,
    getSparks,
    publicSparks,
    recordD1DomesticHistory,
    refreshPrices,
    domesticTime,
    history,
    buildAndPersistServerSparks,
    loadData,
    saveData,
    transferUserAssetsSafely,
    checkAlerts,
    rateLimit,
    sendMail,
    ensureDatabaseMigrations,
    getDatabaseMigrationStatus,
    runCron,
    refreshMeta,
    __resetWorkerStateForTests,
    __ageUserDataCacheForTests
  };
  for (const [name, fn] of Object.entries(fns)) {
    assert.equal(typeof fn, 'function', `Expected named export ${name} to be a function`);
  }
});

test('worker-modules: public, static, well-known, and CSRF-protected routes behave consistently', async () => {
  __resetWorkerStateForTests();
  const validFp = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0').toUpperCase()).join(':');
  const env = {
    ANDROID_PACKAGE_NAME: 'ir.darayi.app',
    ANDROID_SHA256_CERT_FINGERPRINTS: validFp
  };
  const ctx = { waitUntil() {} };

  const healthRes = await worker.fetch(new Request('https://darayi.example/api/health'), env, ctx);
  assert.equal(healthRes.status, 200);
  const healthBody = await healthRes.json();
  assert.equal(healthBody.ok, true);
  assert.equal(typeof healthBody.time, 'number');

  const manifestRes = await worker.fetch(new Request('https://darayi.example/manifest.webmanifest'), env, ctx);
  assert.equal(manifestRes.status, 200);
  assert.match(manifestRes.headers.get('content-type') || '', /application\/manifest\+json/);
  const manifestJson = await manifestRes.json();
  assert.equal(manifestJson.id, MANIFEST.id);

  const swRes = await worker.fetch(new Request('https://darayi.example/sw.js'), env, ctx);
  assert.equal(swRes.status, 200);
  assert.equal(await swRes.text(), SW_JS);

  const assetLinksRes = await worker.fetch(
    new Request('https://darayi.example/.well-known/assetlinks.json'),
    env,
    ctx
  );
  assert.equal(assetLinksRes.status, 200);
  const assetLinks = await assetLinksRes.json();
  assert.equal(assetLinks[0].target.package_name, 'ir.darayi.app');
  assert.equal(assetLinks[0].target.sha256_cert_fingerprints[0], validFp);

  // Bundle-injected flag SVG served through handleFetch
  const flagRes = await handleFetch(
    new Request('https://darayi.example/logos/flags/us.svg'),
    env,
    ctx,
    { flagSvgs: { us: '<svg viewBox="0 0 1 1"></svg>' } }
  );
  assert.equal(flagRes.status, 200);
  assert.equal(flagRes.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
  assert.equal(await flagRes.text(), '<svg viewBox="0 0 1 1"></svg>');

  // staticResponse returns null for unknown paths
  assert.equal(staticResponse('/api/prices'), null);

  // Private route enforces isolated no-store headers
  const meRes = await worker.fetch(new Request('https://darayi.example/api/me'), env, ctx);
  assert.equal(meRes.status, 200);
  assert.match(meRes.headers.get('cache-control') || '', /no-store/);
  assert.equal(meRes.headers.get('cdn-cache-control'), 'no-store');

  // CSRF check rejects cross-origin POST without trusted header
  const csrfRes = await worker.fetch(
    new Request('https://darayi.example/api/auth/logout', {
      method: 'POST',
      headers: { origin: 'https://evil.example' }
    }),
    env,
    ctx
  );
  assert.equal(csrfRes.status, 403);
  assert.throws(
    () =>
      verifyCsrf(
        new Request('https://darayi.example/api/me/data', {
          method: 'PUT',
          headers: { origin: 'https://evil.example' }
        }),
        env,
        new URL('https://darayi.example/api/me/data')
      ),
    HttpError
  );

  // Isolated private header helper enforces no-store across browser, CDN, and Cloudflare cache layers
  const isolated = withIsolatedPrivateHeaders(new Response('ok', { headers: { 'cache-control': 'public, max-age=60' } }));
  assert.equal(isolated.headers.get('cache-control'), 'no-store, no-cache, private, must-revalidate');
  assert.equal(isolated.headers.get('cdn-cache-control'), 'no-store');
  assert.equal(isolated.headers.get('cloudflare-cdn-cache-control'), 'no-store');
  assert.equal(isolated.headers.get('pragma'), 'no-cache');
  assert.equal(isolated.headers.get('expires'), '0');
});

test('worker-modules: session token signing, fail-closed auth, and admin role guards work across modules', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const db = createSqliteD1(schemaSql);
  const env = {
    DB: db,
    AUTH_SECRET: 'unit-test-secret-0123456789abcdef',
    ADMIN_EMAILS: 'primary@example.com'
  };

  const now = Math.floor(Date.now() / 1000);
  await db
    .prepare('INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?)')
    .bind('u_primary', 'primary@example.com', 'Admin', 'h', now)
    .run();
  await db
    .prepare('INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?)')
    .bind('u_regular', 'user@example.com', 'Regular', 'h', now)
    .run();

  const created = await createSignedToken(env, 'u_primary', { email: 'primary@example.com', name: 'Admin' });
  const parsed = await verifySignedToken(env, created.token);
  assert.equal(parsed?.user?.email, 'primary@example.com');
  assert.equal(parsed?.sid, created.sid);

  // Tampered token fails verification
  assert.equal(await verifySignedToken(env, created.token + 'x'), null);

  // Fail-closed: token without matching DB session row is rejected and marked revoked
  const orphan = await createSignedToken(env, 'u_primary', { email: 'primary@example.com', name: 'Admin' });
  const reqOrphan = new Request('https://darayi.example/api/me', {
    headers: { cookie: `sid=${encodeURIComponent(orphan.token)}` }
  });
  assert.equal(await currentUser(reqOrphan, env, { fresh: true }), null);

  // Register a valid hashed session in D1 and verify authenticated primary admin
  const sidHash = await sha256(created.sid);
  await db
    .prepare('INSERT INTO sessions(id_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)')
    .bind(sidHash, 'u_primary', now + 3600, now)
    .run();

  const reqWithCookie = new Request('https://darayi.example/api/me', {
    headers: { cookie: `sid=${encodeURIComponent(created.token)}` }
  });
  const adminUser = await currentUser(reqWithCookie, env, { fresh: true });
  assert.equal(adminUser?.email, 'primary@example.com');
  assert.equal(adminUser?.isAdmin, true);
  assert.equal(adminUser?.isPrimaryAdmin, true);

  assert.doesNotThrow(() => requireAdmin(adminUser));
  assert.doesNotThrow(() => requirePrimaryAdmin(adminUser));
  assert.throws(() => requireAdmin(null), (err) => err instanceof HttpError && err.status === 401);
  assert.throws(
    () => requireAdmin({ email: 'user@example.com', isAdmin: false }),
    (err) => err instanceof HttpError && err.status === 403
  );
  assert.throws(
    () => requirePrimaryAdmin({ email: 'sec@example.com', isAdmin: true, isPrimaryAdmin: false }),
    (err) => err instanceof HttpError && err.status === 403
  );
});

test('worker-modules: D1 migrations and rateLimit enforce schema readiness and 429 caps', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const db = createSqliteD1(schemaSql);
  const env = { DB: db };

  const mig = await ensureDatabaseMigrations(env, { force: true });
  assert.equal(mig.ok, true);
  assert.equal(mig.healthy, true);

  const status = await getDatabaseMigrationStatus(env);
  assert.equal(status.ok, true);
  assert.equal(status.healthy, true);
  assert.deepEqual(status.missingTables, []);
  assert.deepEqual(status.missingColumns, []);

  await rateLimit(env, 'unit:key', 2, 60);
  await rateLimit(env, 'unit:key', 2, 60);
  await assert.rejects(
    () => rateLimit(env, 'unit:key', 2, 60),
    (err) => err instanceof HttpError && err.status === 429
  );
});

test('worker-modules: PriceCoordinator Durable Object enforces cron-only refresh and serves persisted snapshots', async () => {
  __resetWorkerStateForTests();
  const state = createMemoryDoState();
  const env = {};
  const coordinator = new PriceCoordinator(state, env);

  // Non-cron refresh request must be rejected with 403
  const blockedRes = await coordinator.fetch(
    new Request('https://price-coordinator/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fromCron: false })
    })
  );
  assert.equal(blockedRes.status, 403);

  // Non-cron sparks write must also be rejected with 403
  const blockedSparksRes = await coordinator.fetch(
    new Request('https://price-coordinator/sparks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fromCron: false, snapshot: {} })
    })
  );
  assert.equal(blockedSparksRes.status, 403);

  // Authorized cron write persists snapshot and /sparks GET returns it
  const sampleSparks = {
    schemaVersion: 2,
    snapshotId: 'sparks-100-1',
    snapshotSeq: 1,
    updatedAt: 1700000600,
    checkedAt: 1700000600,
    sparks: { usd: { r: '1D', p: [[1700000000, 90000], [1700000600, 90200]] } }
  };
  const putSparksRes = await coordinator.fetch(
    new Request('https://price-coordinator/sparks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fromCron: true, snapshot: sampleSparks })
    })
  );
  assert.equal(putSparksRes.status, 200);

  const getSparksRes = await coordinator.fetch(new Request('https://price-coordinator/sparks'));
  assert.equal(getSparksRes.status, 200);
  const gotSparks = await getSparksRes.json();
  assert.equal(gotSparks.snapshot.snapshotId, 'sparks-100-1');
  assert.deepEqual(gotSparks.snapshot.sparks.usd.p, [[1700000000, 90000], [1700000600, 90200]]);

  // /clear resets coordinator storage cleanly
  const clearRes = await coordinator.fetch(new Request('https://price-coordinator/clear', { method: 'POST' }));
  assert.equal(clearRes.status, 200);
  const afterClear = await (await coordinator.fetch(new Request('https://price-coordinator/sparks'))).json();
  assert.deepEqual(afterClear.snapshot.sparks, {});
});

test('worker-modules: handleScheduled dispatches daily cleanup cron to refreshMeta and preserves D1 retention', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const db = createSqliteD1(schemaSql);
  const env = { DB: db };

  const now = Math.floor(Date.now() / 1000);
  await db
    .prepare('INSERT INTO sessions(id_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)')
    .bind('expired-hash', 'u_old', now - 100, now - 200)
    .run();
  await db
    .prepare('INSERT INTO sessions(id_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)')
    .bind('active-hash', 'u_new', now + 3600, now)
    .run();

  const tasks = [];
  handleScheduled({ cron: '17 3 * * *' }, env, { waitUntil: (p) => tasks.push(p) });
  assert.equal(tasks.length, 1);
  await Promise.all(tasks);

  const remaining = await db.prepare('SELECT id_hash FROM sessions ORDER BY id_hash').all();
  assert.deepEqual(
    remaining.results.map((r) => r.id_hash),
    ['active-hash']
  );
});

function createInstrumentedD1(schemaSql) {
  const db = new DatabaseSync(':memory:');
  if (schemaSql) db.exec(schemaSql);
  const metrics = {
    queries: [],
    reset() {
      this.queries.length = 0;
    },
    get historySelects() {
      return this.queries.filter((q) => /SELECT\b[\s\S]*\bFROM\s+price_history_v2\b/i.test(q.sql));
    },
    get historyRowsRead() {
      return this.historySelects.reduce((sum, q) => sum + q.rowsReturned, 0);
    }
  };
  const makeStmt = (sql, params = []) => ({
    _isSelect: /^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(sql),
    bind(...args) {
      return makeStmt(sql, args);
    },
    async first() {
      const row = db.prepare(sql).get(...params);
      metrics.queries.push({ sql, params, rowsReturned: row ? 1 : 0, op: 'first' });
      return row ?? null;
    },
    async all() {
      const results = db.prepare(sql).all(...params);
      metrics.queries.push({ sql, params, rowsReturned: results.length, op: 'all' });
      return { results };
    },
    async run() {
      const info = db.prepare(sql).run(...params);
      metrics.queries.push({ sql, params, rowsReturned: 0, changes: Number(info?.changes ?? 0), op: 'run' });
      return { success: true, meta: { changes: Number(info?.changes ?? 0) } };
    }
  });
  return {
    raw: db,
    metrics,
    DB: {
      prepare(sql) {
        return makeStmt(sql);
      },
      async batch(stmts) {
        const out = [];
        for (const s of stmts) out.push(s._isSelect ? await s.all() : await s.run());
        return out;
      }
    }
  };
}

test('worker-modules (Stage 2): incremental sparklines eliminate steady-state D1 price_history_v2 reads and scope 1D/7D queries strictly by asset_id', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const { raw: db, metrics, DB } = createInstrumentedD1(schemaSql);
  const kvStore = new Map();
  const doStore = new Map();
  const doCtx = {
    storage: {
      async get(k) { return doStore.has(k) ? structuredClone(doStore.get(k)) : undefined; },
      async put(k, v) { doStore.set(k, structuredClone(v)); },
      async delete(k) { doStore.delete(k); }
    }
  };
  let doRef = null;
  const env = {
    DB,
    PRICES_KV: {
      async get(k, opts) {
        const v = kvStore.get(k);
        return v && opts?.type === 'json' ? JSON.parse(v) : v;
      },
      async put(k, v) { kvStore.set(k, typeof v === 'string' ? v : JSON.stringify(v)); }
    },
    PRICE_COORDINATOR: {
      idFromName(name) { return `do:${name}`; },
      get() { return doRef; }
    }
  };
  doRef = new PriceCoordinator(doCtx, env);

  const now = Math.floor(Date.now() / 1000);
  // Seed 24h intraday ticks for active domestic assets + usdt (40 rows per asset) and 7D sparse ticks ONLY for gold18 & silver999
  const activeDomestic = D1_HISTORY_ASSET_IDS.filter((id) => id !== 'usdt' && id !== 'gold18' && id !== 'silver999');
  const insert = db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)');
  for (const id of activeDomestic) {
    for (let i = 0; i < 40; i++) {
      const ts = now - (40 - i) * 1800; // spans ~20h (Wait: start at -82800 so < 7200s from 24h edge)
      const tSpread = now - 82800 + i * 2000;
      insert.run(id, tSpread, 90000 + i * 25, 'nerkhara');
      void ts;
    }
  }
  for (let i = 0; i < 30; i++) {
    insert.run('usdt', now - 82800 + i * 2700, 91500 + i * 20, 'wallex');
  }
  insert.run('gold18', now - 4 * 86400, 6450000, 'nerkhara');
  insert.run('gold18', now - 3 * 86400, 6480000, 'nerkhara');
  insert.run('silver999', now - 3 * 86400, 144000, 'nerkhara');
  insert.run('silver999', now - 2 * 86400, 145000, 'nerkhara');

  const buildItems = (t, delta = 0, src = 'nerkhara') => {
    const items = {
      usdt: { price: 92400 + delta, change: 0.3, unit: 'IRT', src: 'wallex', crypto: true, t, sourceTimestamp: t },
      gold18: { price: 6510000 + delta * 10, change: 0.4, unit: 'IRT', src: 'nerkhara', t: now - 3 * 86400, sourceTimestamp: now - 3 * 86400 },
      silver999: { price: 145500 + delta, change: 0.2, unit: 'IRT', src: 'nerkhara', t: now - 2 * 86400, sourceTimestamp: now - 2 * 86400 },
      btc: { price: 95200 + delta, change: 1.5, unit: 'USDT', crypto: 1, sym: 'BTC', pair: 'BTC-USDT', src: 'kucoin', t, sourceTimestamp: t }
    };
    for (const id of activeDomestic) {
      items[id] = { price: 91200 + delta, change: 0.5, unit: 'IRT', src, t, sourceTimestamp: t };
    }
    return items;
  };

  let wallexCalls = 0;
  let klineCalls = 0;
  let archiveCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const u = typeof input === 'string' ? input : input?.url || '';
    if (u.startsWith('https://api.wallex.ir/v1/udf/history?')) {
      wallexCalls++;
      return new Response(JSON.stringify({ s: 'ok', t: [now - 7200, now - 3600], c: [91800, 92000] }), { status: 200 });
    }
    if (u.startsWith('https://api.kucoin.com/api/v1/market/candles?')) {
      klineCalls++;
      return new Response(
        JSON.stringify({
          data: [
            [String(now - 7200), '94800', '94900'],
            [String(now - 3600), '94900', '95100'],
            [String(now - 1800), '95100', '95150'],
            [String(now - 900), '95150', '95200'],
            [String(now - 600), '95180', '95200']
          ]
        }),
        { status: 200 }
      );
    }
    if (u.includes('nerkhara.com') || u.includes('iran-market') || u.includes('jahankhahan')) {
      archiveCalls++;
      return new Response('{}', { status: 404 });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    // 1. Cold start: hydrates 1D via IN (...) and 7D ONLY for sparse assets (gold18, silver999)
    metrics.reset();
    const snap1 = await buildAndPersistServerSparks(env, { items: buildItems(now - 60, 0) }, now, { skipSparksBackfill: false });
    const coldSelects = metrics.historySelects;
    const coldRowsRead = metrics.historyRowsRead;
    assert.equal(coldSelects.length, 2, 'Cold start must run at most 2 targeted D1 queries (1D + 7D sparse fallback)');
    assert.ok(coldSelects[0].sql.includes('asset_id IN ('), '1D query must target explicit asset_id IN (...)');
    assert.ok(coldSelects[1].sql.includes('asset_id IN (?, ?)'), '7D fallback query must scan ONLY the 2 sparse domestic assets');
    assert.equal(snap1.sparks.gold18.r, '1W');
    assert.equal(snap1.sparks.silver999.r, '1W');
    assert.equal(snap1.sparks.usd.r, '1D');
    assert.equal(snap1.sparks.usd.u, 'nerkhara');
    assert.equal(snap1.sparks.usdt.u, 'wallex');
    assert.ok(snap1.sparks.btc.p.length >= 6);
    assert.equal(coldRowsRead, activeDomestic.length * 40 + 30 + 4);

    // 2. Five consecutive 5-minute steady-state incremental updates -> 0 D1 reads & 0 rows read!
    wallexCalls = 0;
    klineCalls = 0;
    archiveCalls = 0;
    let latestSnap = snap1;
    for (let step = 1; step <= 5; step++) {
      metrics.reset();
      const stepNow = now + step * 300;
      const delta = step * 50;
      latestSnap = await buildAndPersistServerSparks(env, { items: buildItems(stepNow - 15, delta) }, stepNow);
      assert.equal(metrics.historySelects.length, 0, `Steady-state step ${step} must run 0 D1 price_history_v2 SELECTs`);
      assert.equal(metrics.historyRowsRead, 0, `Steady-state step ${step} must read 0 D1 price_history_v2 rows`);
      assert.equal(latestSnap.sparks.usd.p.at(-1)[1], 91200 + delta, 'Live domestic tick must append incrementally');
      assert.equal(latestSnap.sparks.usdt.p.at(-1)[1], 92400 + delta, 'Live USDT tick must append incrementally');
      assert.equal(latestSnap.sparks.btc.p.at(-1)[1], 95200 + delta, 'Live crypto tick must append incrementally');
      assert.equal(latestSnap.sparks.gold18.r, '1W', 'Quiet 1W asset must keep 1W series without re-scanning 7D D1');
    }
    assert.equal(wallexCalls, 0, 'Steady-state updates must trigger 0 Wallex external calls');
    assert.equal(klineCalls, 0, 'Steady-state updates must trigger 0 exchange kline calls');
    assert.equal(archiveCalls, 0, 'Backfill cooldown must prevent archive spam across 5-minute crons');

    // Verify /api/sparks serves updated incremental snapshot with 0 external calls & valid metadata
    const apiRes = await worker.fetch(new Request('https://darayi.example/api/sparks'), env, { waitUntil() {} });
    assert.equal(apiRes.status, 200);
    const apiJson = await apiRes.json();
    assert.equal(apiJson.snapshotId, latestSnap.snapshotId);
    assert.equal(apiJson.sparks.usd.p.at(-1)[1], 91450);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('worker-modules (Stage 2): edge cases — source switches, 1W->1D recovery, expiry pruning, duplicates/out-of-order, stale gap, and invalid ticks', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const { raw: db, metrics, DB } = createInstrumentedD1(schemaSql);
  const kvStore = new Map();
  const env = {
    DB,
    PRICES_KV: {
      async get(k, opts) {
        const v = kvStore.get(k);
        return v && opts?.type === 'json' ? JSON.parse(v) : v;
      },
      async put(k, v) { kvStore.set(k, typeof v === 'string' ? v : JSON.stringify(v)); }
    }
  };

  const now = Math.floor(Date.now() / 1000);
  const baseSparks = {
    version: 1,
    snapshotId: `spark_${now}_1`,
    snapshotSeq: 1,
    updatedAt: now,
    checkedAt: now,
    sparks: {
      usd: {
        r: '1D',
        s: 'd1_intraday',
        u: 'nerkhara',
        // Includes expired point (>24h), duplicate ts, and out-of-order point
        p: [
          [now - SPARK_WINDOW_SEC - 600, 88000],
          [now - 7200, 91000],
          [now - 3600, 91200],
          [now - 5400, 91100],
          [now - 3600, 91250]
        ]
      },
      eur: {
        r: '1D',
        s: 'd1_intraday',
        u: 'nerkhara',
        p: [[now - 7200, 99000], [now - 3600, 99100]]
      },
      gold18: {
        r: '1W',
        s: 'd1_intraday',
        u: 'nerkhara',
        p: [[now - 3 * 86400, 6400000], [now - 1200, 6500000]]
      },
      usdt: {
        r: '1D',
        s: 'wallex',
        u: 'wallex',
        p: Array.from({ length: 8 }, (_, i) => [now - (8 - i) * 3600, 91500 + i * 20])
      }
    }
  };
  await writeSparksKvSnapshot(env, baseSparks, true);

  // 1. Planner check on steady state: 0 D1 queries even when usd has expired/dup/out-of-order entries (>=2 remain valid)
  const steadyPlan = planD1SparkHydration(baseSparks, {
    usd: { price: 91300, src: 'nerkhara', t: now + 60, sourceTimestamp: now + 60 },
    eur: { price: 99200, src: 'nerkhara', t: now + 60, sourceTimestamp: now + 60 },
    gold18: { price: 6500000, src: 'nerkhara', t: now - 1200, sourceTimestamp: now - 1200 },
    usdt: { price: 91700, src: 'wallex', t: now + 60, sourceTimestamp: now + 60 }
  }, now + 300);
  assert.equal(steadyPlan.mode, 'incremental');
  assert.deepEqual(steadyPlan.hydrate1dIds, []);

  // Incremental build prunes >24h point (88000), sorts ascending, dedupes now-3600 (keeps 91250), appends live (91300)
  const incSnap = await buildAndPersistServerSparks(env, {
    items: {
      usd: { price: 91300, src: 'nerkhara', t: now + 60, sourceTimestamp: now + 60 },
      eur: { price: 99200, src: 'nerkhara', t: now + 60, sourceTimestamp: now + 60 },
      gold18: { price: 6500000, src: 'nerkhara', t: now - 1200, sourceTimestamp: now - 1200 },
      usdt: { price: 91700, src: 'wallex', t: now + 60, sourceTimestamp: now + 60 }
    }
  }, now + 300, { skipSparksBackfill: true });
  assert.equal(metrics.historySelects.length, 0);
  assert.deepEqual(incSnap.sparks.usd.p, [
    [now - 7200, 91000],
    [now - 5400, 91100],
    [now - 3600, 91250],
    [now + 60, 91300]
  ]);

  // 2. Invalid/negative & delayed (>24h old) live prices are safely rejected with 0 D1 reads and zero chart corruption
  metrics.reset();
  const safeSnap = await buildAndPersistServerSparks(env, {
    items: {
      usd: { price: -500, src: 'nerkhara', t: now + 300, sourceTimestamp: now + 300 },
      eur: { price: 85000, src: 'nerkhara', t: now - 90000, sourceTimestamp: now - 90000 }
    }
  }, now + 350, { skipSparksBackfill: true });
  assert.equal(metrics.historySelects.length, 0);
  assert.equal(safeSnap.sparks.usd.p.some((p) => p[1] <= 0), false);
  assert.equal(safeSnap.sparks.eur.p.some((p) => p[1] === 85000), false);

  // 3. Source outage (usd temporarily on bonbast) targets ONLY 'usd', rejects cross-source spike; sustained 4+ ticks switches cleanly
  db.prepare('INSERT INTO price_history_v2(asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', now - 7200, 91000, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2(asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', now - 3600, 91250, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2(asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', now + 60, 91300, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2(asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', now + 400, 94500, 'bonbast');

  metrics.reset();
  const outagePlan = planD1SparkHydration(incSnap, {
    usd: { price: 94500, src: 'bonbast', t: now + 400, sourceTimestamp: now + 400 },
    eur: { price: 99200, src: 'nerkhara', t: now + 400, sourceTimestamp: now + 400 }
  }, now + 450);
  assert.deepEqual(outagePlan.hydrate1dIds, ['usd'], 'Source switch must hydrate ONLY the affected asset');
  const outageSnap = await buildAndPersistServerSparks(env, {
    items: {
      usd: { price: 94500, src: 'bonbast', t: now + 400, sourceTimestamp: now + 400 },
      eur: { price: 99200, src: 'nerkhara', t: now + 400, sourceTimestamp: now + 400 }
    }
  }, now + 450, { skipSparksBackfill: true });
  assert.equal(metrics.historySelects.length, 1);
  assert.deepEqual(metrics.historySelects[0].params, ['usd', now + 450 - SPARK_WINDOW_SEC]);
  assert.equal(outageSnap.sparks.usd.u, 'nerkhara', 'Transient 1-tick outage must NOT pollute chart with Bonbast');
  assert.equal(outageSnap.sparks.usd.p.some((p) => p[1] === 94500), false);

  // Sustained 4-tick switch transitions canonical source to 'bonbast', then stops querying D1
  db.prepare('INSERT INTO price_history_v2(asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', now + 700, 94600, 'bonbast');
  db.prepare('INSERT INTO price_history_v2(asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', now + 1000, 94700, 'bonbast');
  db.prepare('INSERT INTO price_history_v2(asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', now + 1300, 94800, 'bonbast');
  const switchedSnap = await buildAndPersistServerSparks(env, {
    items: {
      usd: { price: 94800, src: 'bonbast', t: now + 1300, sourceTimestamp: now + 1300 },
      eur: { price: 99200, src: 'nerkhara', t: now + 1300, sourceTimestamp: now + 1300 }
    }
  }, now + 1350, { skipSparksBackfill: true });
  assert.equal(switchedSnap.sparks.usd.u, 'bonbast');
  metrics.reset();
  await buildAndPersistServerSparks(env, {
    items: {
      usd: { price: 94900, src: 'bonbast', t: now + 1600, sourceTimestamp: now + 1600 },
      eur: { price: 99200, src: 'nerkhara', t: now + 1600, sourceTimestamp: now + 1600 }
    }
  }, now + 1650, { skipSparksBackfill: true });
  assert.equal(metrics.historySelects.length, 0, 'After source stabilizes, D1 queries drop back to 0');

  // 4. 1W -> 1D recovery when a quiet asset receives its 2nd intraday tick inside 24h
  db.prepare('INSERT INTO price_history_v2(asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('gold18', now - 1200, 6500000, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2(asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('gold18', now + 1600, 6540000, 'nerkhara');
  metrics.reset();
  const recoveredSnap = await buildAndPersistServerSparks(env, {
    items: {
      usd: { price: 94900, src: 'bonbast', t: now + 1700, sourceTimestamp: now + 1700 },
      gold18: { price: 6540000, src: 'nerkhara', t: now + 1600, sourceTimestamp: now + 1600 }
    }
  }, now + 1750, { skipSparksBackfill: true });
  assert.equal(metrics.historySelects.length, 1);
  assert.deepEqual(metrics.historySelects[0].params, ['gold18', now + 1750 - SPARK_WINDOW_SEC]);
  assert.equal(recoveredSnap.sparks.gold18.r, '1D', '1W asset must upgrade cleanly back to 1D once 24h ticks arrive');
  assert.equal(recoveredSnap.sparks.gold18.p.at(-1)[1], 6540000);

  // 5. Stale gap (>6h missed crons) triggers full active asset reconciliation
  const gapPlan = planD1SparkHydration(
    recoveredSnap,
    { usd: { price: 95000, src: 'bonbast', t: now + 26000 }, eur: { price: 99500, src: 'nerkhara', t: now + 26000 } },
    now + 26000
  );
  assert.equal(gapPlan.mode, 'reconcile');
  assert.deepEqual(gapPlan.hydrate1dIds.sort(), ['eur', 'usd']);
});

test('worker-modules (Stage 2): DO _persistSparksSnapshot and POST /sparks reject stale/equal snapshots even after DO restart', async () => {
  __resetWorkerStateForTests();
  const doStore = new Map();
  const kvStore = new Map();
  const doCtx = {
    storage: {
      async get(k) { return doStore.has(k) ? structuredClone(doStore.get(k)) : undefined; },
      async put(k, v) { doStore.set(k, structuredClone(v)); },
      async delete(k) { doStore.delete(k); }
    }
  };
  const makeSparksSnap = (checkedAt, seq, price) => ({
    version: 1,
    snapshotId: `spark_${checkedAt}_${seq}`,
    snapshotSeq: seq,
    updatedAt: checkedAt,
    checkedAt,
    sparks: {
      usd: { r: '1D', s: 'd1_intraday', u: 'nerkhara', p: [[checkedAt - 600, price - 50], [checkedAt, price]] }
    }
  });

  let doRef = null;
  const env = {
    PRICES_KV: {
      async get(k, opts) {
        const v = kvStore.get(k);
        return v && opts?.type === 'json' ? JSON.parse(v) : v;
      },
      async put(k, v) { kvStore.set(k, typeof v === 'string' ? v : JSON.stringify(v)); }
    },
    PRICE_COORDINATOR: {
      idFromName(name) { return `do:${name}`; },
      get() { return doRef; }
    }
  };
  doRef = new PriceCoordinator(doCtx, env);

  const now = Math.floor(Date.now() / 1000);
  const resInit = await doRef._persistSparksSnapshot(makeSparksSnap(now + 300, 2, 92000));
  assert.equal(resInit.stored, true);
  assert.equal(resInit.rejected, false);

  // Recreate a brand-new PriceCoordinator from persisted doStore only (simulates DO hibernation/eviction)
  __resetWorkerStateForTests();
  const restartedDo = new PriceCoordinator(doCtx, env);

  // Older checkedAt (even with larger seq) must be rejected at storage level
  const olderTimeRes = await restartedDo._persistSparksSnapshot(makeSparksSnap(now, 99, 90000));
  assert.equal(olderTimeRes.stored, false);
  assert.equal(olderTimeRes.rejected, true);
  assert.equal(olderTimeRes.snapshot.snapshotSeq, 2);
  assert.equal(olderTimeRes.snapshot.sparks.usd.p.at(-1)[1], 92000);

  // Equal checkedAt with <= snapshotSeq must be rejected via POST /sparks with HTTP 409
  const postEqualSeq = await restartedDo.fetch(
    new Request('https://price-coordinator.internal/sparks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fromCron: true, source: 'cron', snapshot: makeSparksSnap(now + 300, 2, 91500) })
    })
  );
  assert.equal(postEqualSeq.status, 409);
  const postEqualBody = await postEqualSeq.json();
  assert.equal(postEqualBody.rejected, true);
  assert.equal(postEqualBody.snapshot.sparks.usd.p.at(-1)[1], 92000);

  // Equal checkedAt with strictly higher snapshotSeq must be accepted
  const postNextSeq = await restartedDo.fetch(
    new Request('https://price-coordinator.internal/sparks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fromCron: true, source: 'cron', snapshot: makeSparksSnap(now + 300, 3, 92100) })
    })
  );
  assert.equal(postNextSeq.status, 200);
  const postNextBody = await postNextSeq.json();
  assert.equal(postNextBody.snapshot.snapshotSeq, 3);

  // Concurrent older buildAndPersistServerSparks run encountering HTTP 409 must NOT overwrite KV with stale snapshot
  doRef = restartedDo;
  await writeSparksKvSnapshot(env, makeSparksSnap(now + 600, 10, 93000), true);
  await restartedDo._persistSparksSnapshot(makeSparksSnap(now + 600, 10, 93000));
  const raceResult = await buildAndPersistServerSparks(
    env,
    { items: { usd: { price: 89000, src: 'nerkhara', t: now - 30, sourceTimestamp: now - 30 } } },
    now,
    { skipSparksBackfill: true }
  );
  assert.equal(raceResult.snapshotSeq, 10);
  const kvAfterRace = JSON.parse(kvStore.get('sparks:snapshot:v1'));
  assert.equal(kvAfterRace.snapshotSeq, 10);
  assert.equal(kvAfterRace.sparks.usd.p.at(-1)[1], 93000);
});

test('worker-modules (Stage 2): Isolate eviction + DO restart vs KV-only fallback vs true cold start D1 reads', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const { raw: db, metrics, DB } = createInstrumentedD1(schemaSql);
  const kvStore = new Map();
  const doStore = new Map();
  const doCtx = {
    storage: {
      async get(k) { return doStore.has(k) ? structuredClone(doStore.get(k)) : undefined; },
      async put(k, v) { doStore.set(k, structuredClone(v)); },
      async delete(k) { doStore.delete(k); }
    }
  };
  let doRef = null;
  const env = {
    DB,
    PRICES_KV: {
      async get(k, opts) {
        const v = kvStore.get(k);
        return v && opts?.type === 'json' ? JSON.parse(v) : v;
      },
      async put(k, v) { kvStore.set(k, typeof v === 'string' ? v : JSON.stringify(v)); }
    },
    PRICE_COORDINATOR: {
      idFromName(name) { return `do:${name}`; },
      get() { return doRef; }
    }
  };
  doRef = new PriceCoordinator(doCtx, env);

  const now = Math.floor(Date.now() / 1000);
  const activeDomestic = D1_HISTORY_ASSET_IDS.filter((id) => id !== 'usdt' && id !== 'gold18' && id !== 'silver999');
  const insert = db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)');
  for (const id of activeDomestic) {
    for (let i = 0; i < 40; i++) {
      insert.run(id, now - 82800 + i * 2000, 90000 + i * 25, 'nerkhara');
    }
  }
  for (let i = 0; i < 30; i++) {
    insert.run('usdt', now - 82800 + i * 2700, 91500 + i * 20, 'wallex');
  }
  insert.run('gold18', now - 4 * 86400, 6450000, 'nerkhara');
  insert.run('gold18', now - 3 * 86400, 6480000, 'nerkhara');
  insert.run('silver999', now - 3 * 86400, 144000, 'nerkhara');
  insert.run('silver999', now - 2 * 86400, 145000, 'nerkhara');

  const buildItems = (t, delta = 0) => {
    const items = {
      usdt: { price: 92400 + delta, change: 0.3, unit: 'IRT', src: 'wallex', crypto: true, t, sourceTimestamp: t },
      gold18: { price: 6510000 + delta * 10, change: 0.4, unit: 'IRT', src: 'nerkhara', t: now - 3 * 86400, sourceTimestamp: now - 3 * 86400 },
      silver999: { price: 145500 + delta, change: 0.2, unit: 'IRT', src: 'nerkhara', t: now - 2 * 86400, sourceTimestamp: now - 2 * 86400 }
    };
    for (const id of activeDomestic) {
      items[id] = { price: 91200 + delta, change: 0.5, unit: 'IRT', src: 'nerkhara', t, sourceTimestamp: t };
    }
    return items;
  };

  // A. True cold start (empty DO, empty KV, empty Isolate) -> reads exactly 994 rows across 2 queries (24*40 + 30 + 2*2)
  metrics.reset();
  const coldSnap = await buildAndPersistServerSparks(env, { items: buildItems(now - 60, 0) }, now, { skipSparksBackfill: true });
  assert.equal(metrics.historySelects.length, 2);
  assert.equal(metrics.historyRowsRead, activeDomestic.length * 40 + 30 + 4);
  assert.equal(coldSnap.sparks.usd.p.at(-1)[1], 91200);

  // B. Evict Isolate RAM + restart brand-new PriceCoordinator from doStore (simulate next 5-min Cron on fresh Isolate + hibernated DO)
  __resetWorkerStateForTests();
  doRef = new PriceCoordinator(doCtx, env);
  metrics.reset();
  const afterDoRestartSnap = await buildAndPersistServerSparks(
    env,
    { items: buildItems(now + 280, 111) },
    now + 300,
    { skipSparksBackfill: true }
  );
  assert.equal(metrics.historySelects.length, 0, 'Fresh Isolate + restarted DO must make 0 D1 price_history_v2 SELECTs');
  assert.equal(metrics.historyRowsRead, 0, 'Fresh Isolate + restarted DO must read 0 D1 rows');
  assert.equal(afterDoRestartSnap.sparks.usd.p.at(-1)[1], 91311);
  assert.ok(afterDoRestartSnap.sparks.usd.p.some((p) => p[1] === 91200));

  // C. Evict Isolate RAM + omit DO completely -> recover purely from KV with 0 D1 reads
  __resetWorkerStateForTests();
  const kvOnlyEnv = { DB, PRICES_KV: env.PRICES_KV };
  metrics.reset();
  const afterKvRecoverySnap = await buildAndPersistServerSparks(
    kvOnlyEnv,
    { items: buildItems(now + 580, 222) },
    now + 600,
    { skipSparksBackfill: true }
  );
  assert.equal(metrics.historySelects.length, 0, 'KV-only Isolate recovery must make 0 D1 SELECTs');
  assert.equal(metrics.historyRowsRead, 0, 'KV-only Isolate recovery must read 0 D1 rows');
  assert.equal(afterKvRecoverySnap.sparks.usd.p.at(-1)[1], 91422);
  assert.ok(afterKvRecoverySnap.sparks.usd.p.some((p) => p[1] === 91311));
});

test('worker-modules (Stage 2): recovers missed D1 tick after sparks persistence failure with delta query instead of full scan', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const { raw: db, metrics, DB } = createInstrumentedD1(schemaSql);
  const kvStore = new Map();
  const doStore = new Map();
  const doCtx = {
    storage: {
      async get(k) { return doStore.has(k) ? structuredClone(doStore.get(k)) : undefined; },
      async put(k, v) { doStore.set(k, structuredClone(v)); },
      async delete(k) { doStore.delete(k); }
    }
  };
  let doRef = null;
  const env = {
    DB,
    PRICES_KV: {
      async get(k, opts) {
        const v = kvStore.get(k);
        return v && opts?.type === 'json' ? JSON.parse(v) : v;
      },
      async put(k, v) { kvStore.set(k, typeof v === 'string' ? v : JSON.stringify(v)); }
    },
    PRICE_COORDINATOR: {
      idFromName(name) { return `do:${name}`; },
      get() { return doRef; }
    }
  };
  doRef = new PriceCoordinator(doCtx, env);

  const now = Math.floor(Date.now() / 1000);
  const insert = db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)');
  for (let i = 0; i < 40; i++) {
    insert.run('usd', now - 82800 + i * 2000, 90000 + i * 20, 'nerkhara');
    insert.run('eur', now - 82800 + i * 2000, 98000 + i * 20, 'nerkhara');
  }

  // Tick 1: initial healthy snapshot saved at `now`
  const items1 = {
    usd: { price: 91000, src: 'nerkhara', t: now - 30, sourceTimestamp: now - 30 },
    eur: { price: 99000, src: 'nerkhara', t: now - 30, sourceTimestamp: now - 30 }
  };
  await recordD1DomesticHistory(env, items1, now, true);
  await buildAndPersistServerSparks(env, { items: items1 }, now, { skipSparksBackfill: true });

  // Tick 2 (<420s crash): D1 writes `usd` missed point (91333 at now + 180), but sparks persistence fails!
  const items2 = {
    usd: { price: 91333, src: 'nerkhara', t: now + 180, sourceTimestamp: now + 180 },
    eur: { price: 99000, src: 'nerkhara', t: now + 180, sourceTimestamp: now + 180 }
  };
  await recordD1DomesticHistory(env, items2, now + 180, true);
  // (Sparks intentionally NOT saved for Tick 2)

  // Tick 3 fast recovery (<420s gap via prevRecordedD1TsMap): recovers ONLY `usd` missed tick with 1 row read!
  const items3 = {
    usd: { price: 91444, src: 'nerkhara', t: now + 330, sourceTimestamp: now + 330 },
    eur: { price: 99111, src: 'nerkhara', t: now + 330, sourceTimestamp: now + 330 }
  };
  await recordD1DomesticHistory(env, items3, now + 330, true);
  metrics.reset();
  const snapAfterFastCrash = await buildAndPersistServerSparks(env, { items: items3 }, now + 350, { skipSparksBackfill: true });
  assert.equal(metrics.historySelects.length, 1, 'Missed D1 tick recovery runs 1 targeted delta query');
  assert.ok(metrics.historySelects[0].sql.includes('t > ?'), 'Delta query must filter by t > ? instead of scanning full 24h window');
  assert.equal(metrics.historyRowsRead, 2, 'Delta query must read ONLY the 2 ticks newer than lastSparkTs (missed + current, not 80+ full-window rows)');
  assert.ok(snapAfterFastCrash.sparks.usd.p.some((p) => p[0] === now + 180 && p[1] === 91333), 'Missed tick 91333 must be recovered cleanly');
  assert.equal(snapAfterFastCrash.sparks.usd.p.at(-1)[1], 91444);

  // Cross-Isolate missed-cron crash (>420s gap): Tick 4 writes D1 (usd=91555 at now+650), crashes sparks, Isolate resets, Tick 5 runs at now+950
  const items4 = {
    usd: { price: 91555, src: 'nerkhara', t: now + 650, sourceTimestamp: now + 650 },
    eur: { price: 99222, src: 'nerkhara', t: now + 650, sourceTimestamp: now + 650 }
  };
  await recordD1DomesticHistory(env, items4, now + 650, true);
  // Isolate evicted AND DO restarted on next 5-minute Cron at now + 950 (>420s since now + 350)
  __resetWorkerStateForTests();
  doRef = new PriceCoordinator(doCtx, env);

  const items5 = {
    usd: { price: 91666, src: 'nerkhara', t: now + 940, sourceTimestamp: now + 940 },
    eur: { price: 99333, src: 'nerkhara', t: now + 940, sourceTimestamp: now + 940 }
  };
  await recordD1DomesticHistory(env, items5, now + 950, true);
  metrics.reset();
  const snapAfterIsolateCrash = await buildAndPersistServerSparks(env, { items: items5 }, now + 950, { skipSparksBackfill: true });
  assert.equal(metrics.historySelects.length, 1);
  assert.ok(metrics.historySelects[0].sql.includes('t > ?'));
  assert.ok(metrics.historyRowsRead <= 6, `Cross-Isolate delta recovery read only ${metrics.historyRowsRead} recent rows instead of full 24h (80+ rows)`);
  assert.ok(snapAfterIsolateCrash.sparks.usd.p.some((p) => p[0] === now + 650 && p[1] === 91555));
  assert.ok(snapAfterIsolateCrash.sparks.eur.p.some((p) => p[0] === now + 650 && p[1] === 99222));
  assert.equal(snapAfterIsolateCrash.sparks.usd.p.at(-1)[1], 91666);
});

test('worker-modules (Stage 2): failing backfill and empty 7D cooldowns persist across Isolate eviction and DO restart', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const { raw: db, metrics, DB } = createInstrumentedD1(schemaSql);
  const kvStore = new Map();
  const doStore = new Map();
  const doCtx = {
    storage: {
      async get(k) { return doStore.has(k) ? structuredClone(doStore.get(k)) : undefined; },
      async put(k, v) { doStore.set(k, structuredClone(v)); },
      async delete(k) { doStore.delete(k); }
    }
  };
  let doRef = null;
  const env = {
    DB,
    PRICES_KV: {
      async get(k, opts) {
        const v = kvStore.get(k);
        return v && opts?.type === 'json' ? JSON.parse(v) : v;
      },
      async put(k, v) { kvStore.set(k, typeof v === 'string' ? v : JSON.stringify(v)); }
    },
    PRICE_COORDINATOR: {
      idFromName(name) { return `do:${name}`; },
      get() { return doRef; }
    }
  };
  doRef = new PriceCoordinator(doCtx, env);

  const now = Math.floor(Date.now() / 1000);
  // Seed USD with healthy 24h points, leave silver999 completely empty in D1, and BTC as new crypto needing backfill
  for (let i = 0; i < 40; i++) {
    db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run(
      'usd',
      now - 82800 + i * 2000,
      90000 + i * 20,
      'nerkhara'
    );
  }

  let klineCalls = 0;
  let archiveCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const u = typeof input === 'string' ? input : input?.url || '';
    if (u.startsWith('https://api.kucoin.com/api/v1/market/candles?')) {
      klineCalls++;
      return new Response('{}', { status: 500 });
    }
    archiveCalls++;
    return new Response('{}', { status: 404 });
  };

  try {
    const items = (t) => ({
      usd: { price: 91200, src: 'nerkhara', t, sourceTimestamp: t },
      silver999: { price: 145000, src: 'nerkhara', t: now - 60, sourceTimestamp: now - 60 },
      btc: { price: 95000, unit: 'USDT', crypto: 1, sym: 'BTC', pair: 'BTC-USDT', src: 'kucoin', t, sourceTimestamp: t }
    });

    // Cold run: silver999 fails D1 (1D+7D empty) & archive; btc fails klines -> cooldowns saved into doStore
    await buildAndPersistServerSparks(env, { items: items(now - 60) }, now, { skipSparksBackfill: false });
    assert.ok(archiveCalls >= 1);
    assert.equal(klineCalls, 1);
    assert.ok(doStore.has('sparks:cooldowns:v1'), 'Cooldowns must be persisted to DO storage');

    // Now simulate full Isolate eviction + DO restart before the 30-minute cooldown expires
    __resetWorkerStateForTests();
    doRef = new PriceCoordinator(doCtx, env);
    klineCalls = 0;
    archiveCalls = 0;
    metrics.reset();

    await buildAndPersistServerSparks(env, { items: items(now + 240) }, now + 300, { skipSparksBackfill: false });
    assert.equal(metrics.historySelects.length, 0, 'Empty 7D cooldown from DO must suppress repeat D1 scans across Isolate restarts');
    assert.equal(archiveCalls, 0, 'Archive cooldown from DO must suppress repeat archive fetches across Isolate restarts');
    assert.equal(klineCalls, 0, 'Crypto backfill cooldown from DO must suppress repeat failing kline calls across Isolate restarts');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('worker-modules (Stage 2): handles delayed 10:12 after 10:15, prevents same-source regression, fixes historical prices, merges out-of-order ticks, and preserves 0 steady-state D1 reads', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const { raw: db, metrics, DB } = createInstrumentedD1(schemaSql);
  const kvStore = new Map();
  const doStore = new Map();
  const doCtx = {
    storage: {
      async get(k) { return doStore.has(k) ? structuredClone(doStore.get(k)) : undefined; },
      async put(k, v) { doStore.set(k, structuredClone(v)); },
      async delete(k) { doStore.delete(k); }
    }
  };
  let doRef = null;
  const env = {
    DB,
    PRICES_KV: {
      async get(k, opts) {
        const v = kvStore.get(k);
        return v && opts?.type === 'json' ? JSON.parse(v) : v;
      },
      async put(k, v) { kvStore.set(k, typeof v === 'string' ? v : JSON.stringify(v)); }
    },
    PRICE_COORDINATOR: {
      idFromName(name) { return `do:${name}`; },
      get() { return doRef; }
    }
  };
  doRef = new PriceCoordinator(doCtx, env);

  // Align base timestamps cleanly: t10 = 10:10, t11 = 10:11, t12 = 10:12, t13 = 10:13, t15 = 10:15, t20 = 10:20, t25 = 10:25
  const now = Math.floor(Date.now() / 1000);
  const t10 = now - 300; // 10:10
  const t11 = now - 240; // 10:11
  const t12 = now - 180; // 10:12
  const t13 = now - 120; // 10:13
  const t15 = now;       // 10:15
  const t20 = now + 300; // 10:20
  const t25 = now + 600; // 10:25

  // Seed 24h points up to t10 (10:10) for usd & eur (keep <= 20 points so downsample preserves exact timestamps without thinning)
  const insert = db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)');
  for (let i = 10; i >= 1; i--) {
    insert.run('usd', t10 - i * 3600, 90000 + (10 - i) * 50, 'nerkhara');
    insert.run('eur', t10 - i * 3600, 98000 + (10 - i) * 50, 'nerkhara');
  }
  insert.run('usd', t10, 91000, 'nerkhara');
  insert.run('eur', t10, 99000, 'nerkhara');

  // Step 1: 10:15 arrives and enters D1 + chart
  const items15 = {
    usd: { price: 91500, src: 'nerkhara', t: t15, sourceTimestamp: t15 },
    eur: { price: 99500, src: 'nerkhara', t: t15, sourceTimestamp: t15 }
  };
  await recordD1DomesticHistory(env, items15, t15, true);
  const snap15 = await buildAndPersistServerSparks(env, { items: items15 }, t15, { skipSparksBackfill: true });
  assert.equal(snap15.sparks.usd.p.at(-1)[0], t15);
  assert.equal(snap15.sparks.usd.p.at(-1)[1], 91500);
  assert.equal(getLastD1RecordedMap().get('usd').t, t15);
  assert.equal(getDirtySparksSinceMap().size, 0, 'Normal forward tick must NOT set dirtySince');

  // Step 2: Regression guard — stale 10:12 tick from the SAME source ('nerkhara') must NOT regress lastD1RecordedMap or trigger D1 writes/reads
  const staleWriteCount = await recordD1DomesticHistory(
    env,
    { usd: { price: 91200, src: 'nerkhara', t: t12, sourceTimestamp: t12 }, eur: items15.eur },
    t15 + 30,
    true
  );
  assert.equal(staleWriteCount, 0, 'Older same-source tick must not overwrite D1 or regress history cursor');
  assert.equal(getLastD1RecordedMap().get('usd').t, t15);
  assert.equal(getLastD1RecordedMap().get('usd').price, 91500);
  assert.equal(getDirtySparksSinceMap().size, 0);

  // Step 3: Delayed 10:12 enters D1 after 10:15 (e.g. out-of-band delayed insert or non-primary delayed feed) -> marks dirtySince for usd ONLY
  await upsertD1HistoricalPoint(env, { id: 'usd', t: t12, price: 91200, src: 'nerkhara' });
  assert.equal(getLastD1RecordedMap().get('usd').t, t15, 'Delayed insert must keep live/recorded D1 cursor at 10:15');
  assert.equal(getDirtySparksSinceMap().get('usd'), t12);

  // Next cron (10:20) reads ONLY >= 10:12 for usd (t12 + t15 = 2 rows, NOT all 22 rows across 24h) and inserts 10:12 cleanly between 10:10 and 10:15
  metrics.reset();
  const items20 = {
    usd: { price: 92000, src: 'nerkhara', t: t20, sourceTimestamp: t20 },
    eur: { price: 100000, src: 'nerkhara', t: t20, sourceTimestamp: t20 }
  };
  const snap20 = await buildAndPersistServerSparks(env, { items: items20 }, t20, { skipSparksBackfill: true });
  assert.equal(metrics.historySelects.length, 1);
  assert.ok(metrics.historySelects[0].sql.includes('asset_id IN (?)'), 'Must query ONLY the 1 dirty asset (usd)');
  assert.equal(metrics.historyRowsRead, 2, 'Must read ONLY rows >= 10:12 (2 rows: t12 & t15), not 22+ full-history rows');
  assert.equal(getDirtySparksSinceMap().size, 0, 'Consumed dirtySince must clear after persistence');
  const usdTailAfter12 = snap20.sparks.usd.p.slice(-4);
  assert.deepEqual(usdTailAfter12, [
    [t10, 91000],
    [t12, 91200],
    [t15, 91500],
    [t20, 92000]
  ]);

  // Step 4: Steady-state run right after clearing dirtySince -> 0 D1 reads!
  await recordD1DomesticHistory(env, items20, t20, true);
  metrics.reset();
  const snap25Steady = await buildAndPersistServerSparks(env, { items: items20 }, t25 - 60, { skipSparksBackfill: true });
  assert.equal(metrics.historySelects.length, 0, 'Steady-state run after dirty recovery must return to 0 D1 reads');
  assert.equal(metrics.historyRowsRead, 0);

  // Step 5: Historical price correction at 10:10 (91000 -> 91075) + multiple out-of-order points (10:13 then 10:11) across Isolate restart!
  await upsertD1HistoricalPoint(env, { id: 'usd', t: t10, price: 91075, src: 'nerkhara' });
  await upsertD1HistoricalPoint(env, { id: 'usd', t: t13, price: 91300, src: 'nerkhara' });
  await upsertD1HistoricalPoint(env, { id: 'usd', t: t11, price: 91100, src: 'nerkhara' });

  // Simulate Isolate eviction + DO restart before the next Cron processes those edits
  __resetWorkerStateForTests();
  doRef = new PriceCoordinator(doCtx, env);

  metrics.reset();
  const snapFixed = await buildAndPersistServerSparks(env, { items: items20 }, t25, { skipSparksBackfill: true });
  assert.equal(metrics.historySelects.length, 1);
  assert.ok(metrics.historySelects[0].sql.includes('asset_id IN (?)'));
  // Rows >= t10 for usd are strictly: t10(corrected), t11, t12, t13, t15, t20 = 6 rows (NOT full 24h history)
  assert.equal(metrics.historyRowsRead, 6, 'Must read only the 6 rows starting from earliest dirty timestamp t10 across Isolate restart');
  const usdTailFixed = snapFixed.sparks.usd.p.slice(-6);
  assert.deepEqual(usdTailFixed, [
    [t10, 91075],
    [t11, 91100],
    [t12, 91200],
    [t13, 91300],
    [t15, 91500],
    [t20, 92000]
  ]);

  // Step 6: Subsequent run after cross-Isolate correction -> 0 D1 reads & 0 rows read!
  metrics.reset();
  await buildAndPersistServerSparks(env, { items: items20 }, t25 + 120, { skipSparksBackfill: true });
  assert.equal(metrics.historySelects.length, 0, 'After cross-Isolate dirty clearing, subsequent crons must return to 0 D1 SELECTs');
  assert.equal(metrics.historyRowsRead, 0);

  // Step 7: recordD1DomesticHistory receiving a delayed tick from another source marks dirtySince ONLY if inserted, while keeping lastD1RecordedMap at t20
  const t14 = t15 - 60;
  const nonPrimaryDelayedWrites = await recordD1DomesticHistory(
    env,
    { usd: { price: 91450, src: 'bonbast', t: t14, sourceTimestamp: t14 }, eur: items20.eur },
    t25 + 300,
    true
  );
  assert.equal(nonPrimaryDelayedWrites, 1);
  assert.equal(getLastD1RecordedMap().get('usd').t, t20, 'lastD1RecordedMap must never regress backward even on cross-source delayed tick');
  assert.equal(getDirtySparksSinceMap().get('usd'), t14);
  void snap25Steady;
});

test('worker-modules (Stage 2 audit): dirtySince survives concurrent mid-rebuild edits, historical corrections, overlapping rebuilds, DO/KV failures, and Isolate eviction with 0 steady-state D1 reads', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const { raw: db, metrics, DB } = createInstrumentedD1(schemaSql);
  const kvStore = new Map();
  const doStore = new Map();
  let failDoSparksPut = false;
  let failKvSparksPut = false;
  let onDeltaSelect = null;

  const doCtx = {
    storage: {
      async get(k) {
        return doStore.has(k) ? structuredClone(doStore.get(k)) : undefined;
      },
      async put(k, v) {
        if (failDoSparksPut && k === SPARKS_SNAPSHOT_KEY) {
          throw new Error('Injected DO snapshot storage put failure');
        }
        doStore.set(k, structuredClone(v));
      },
      async delete(k) {
        doStore.delete(k);
      }
    }
  };

  let doRef = null;
  const wrappedDB = {
    prepare(sql) {
      const stmt = DB.prepare(sql);
      const wrapStmt = (target) => ({
        bind(...args) {
          return wrapStmt(target.bind(...args));
        },
        first() {
          return target.first();
        },
        async all() {
          const res = await target.all();
          if (/FROM\s+price_history_v2\b/i.test(sql) && /\bt\s*>\s*\?/i.test(sql) && typeof onDeltaSelect === 'function') {
            const cb = onDeltaSelect;
            onDeltaSelect = null;
            await cb(res);
          }
          return res;
        },
        run() {
          return target.run();
        }
      });
      return wrapStmt(stmt);
    },
    batch(stmts) {
      return DB.batch(stmts);
    }
  };

  const env = {
    DB: wrappedDB,
    PRICES_KV: {
      async get(k, opts) {
        const v = kvStore.get(k);
        return v && opts?.type === 'json' ? JSON.parse(v) : v;
      },
      async put(k, v) {
        if (failKvSparksPut && k === SPARKS_SNAPSHOT_KEY) {
          throw new Error('Injected KV sparks put failure');
        }
        kvStore.set(k, typeof v === 'string' ? v : JSON.stringify(v));
      }
    },
    PRICE_COORDINATOR: {
      idFromName(name) {
        return `do:${name}`;
      },
      get() {
        return doRef;
      }
    }
  };
  doRef = new PriceCoordinator(doCtx, env);

  const now = Math.floor(Date.now() / 1000);
  const t10 = now - 300;
  const t11 = now - 240;
  const t12 = now - 180;
  const t13 = now - 120;
  const t15 = now;
  const t20 = now + 300;
  const t25 = now + 600;
  const t30 = now + 900;
  const t35 = now + 1200;

  const insert = db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)');
  for (let i = 8; i >= 1; i--) {
    insert.run('usd', t10 - i * 3600, 90000 + (8 - i) * 50, 'nerkhara');
    insert.run('eur', t10 - i * 3600, 98000 + (8 - i) * 50, 'nerkhara');
  }
  insert.run('usd', t10, 91000, 'nerkhara');
  insert.run('eur', t10, 99000, 'nerkhara');

  const items15 = {
    usd: { price: 91500, src: 'nerkhara', t: t15, sourceTimestamp: t15 },
    eur: { price: 99500, src: 'nerkhara', t: t15, sourceTimestamp: t15 }
  };
  await recordD1DomesticHistory(env, items15, t15, true);
  await buildAndPersistServerSparks(env, { items: items15 }, t15, { skipSparksBackfill: true });

  const items20 = {
    usd: { price: 92000, src: 'nerkhara', t: t20, sourceTimestamp: t20 },
    eur: { price: 100000, src: 'nerkhara', t: t20, sourceTimestamp: t20 }
  };
  await recordD1DomesticHistory(env, items20, t20, true);

  // Case 1: Delayed 10:12 starts rebuilding; mid-rebuild (AFTER delta SELECT) delayed 10:11 enters D1.
  // Rebuild #1 commits 10:12, MUST preserve dirtySince=t11 in both local memory and DO; Rebuild #2 delivers 10:11.
  await upsertD1HistoricalPoint(env, { id: 'usd', t: t12, price: 91200, src: 'nerkhara' });
  onDeltaSelect = async () => {
    await upsertD1HistoricalPoint(env, { id: 'usd', t: t11, price: 91100, src: 'nerkhara' });
  };
  const snapAfterMidDelayed = await buildAndPersistServerSparks(env, { items: items20 }, t20, { skipSparksBackfill: true });
  assert.deepEqual(
    snapAfterMidDelayed.sparks.usd.p.slice(-4),
    [
      [t10, 91000],
      [t12, 91200],
      [t15, 91500],
      [t20, 92000]
    ],
    'Rebuild #1 already queried D1 before 10:11 arrived and finishes cleanly with 10:12'
  );
  assert.equal(getDirtySparksSinceMap().get('usd'), t11, 'Local dirtySince must retain mid-rebuild delayed point t11');
  assert.equal(doStore.get('sparks:dirty:v1')?.usd, t11, 'DO storage must retain mid-rebuild delayed point t11');

  const snapAfterSecondRun = await buildAndPersistServerSparks(env, { items: items20 }, t25, { skipSparksBackfill: true });
  assert.deepEqual(snapAfterSecondRun.sparks.usd.p.slice(-5), [
    [t10, 91000],
    [t11, 91100],
    [t12, 91200],
    [t15, 91500],
    [t20, 92000]
  ]);
  assert.equal(getDirtySparksSinceMap().size, 0, 'dirtySince clears only after t11 is persisted');
  assert.deepEqual(doStore.get('sparks:dirty:v1'), {});

  // Case 2: Historical price correction at 10:13 (> existing dirty t12) arriving mid-rebuild from a separate Admin Isolate (DO /sparks-dirty only),
  // followed by Isolate eviction + DO restart. Verify revision mismatch keeps dirtySince and KV signature updates!
  await upsertD1HistoricalPoint(env, { id: 'usd', t: t12, price: 91225, src: 'nerkhara' });
  onDeltaSelect = async () => {
    // Simulate separate Admin Isolate editing t13 (10:13 > t12) directly in D1 + notifying DO /sparks-dirty without touching this Isolate's map
    await env.DB
      .prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?) ON CONFLICT(asset_id, t) DO UPDATE SET price = excluded.price')
      .bind('usd', t13, 91377, 'nerkhara')
      .run();
    const doRes = await doRef.fetch(
      new Request('https://price-coordinator.internal/sparks-dirty', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dirtySince: { usd: t13 } })
      })
    );
    assert.equal(doRes.status, 200);
  };
  await buildAndPersistServerSparks(env, { items: items20 }, t25 + 60, { skipSparksBackfill: true });
  assert.equal(getDirtySparksSinceMap().get('usd'), t12, 'Cron Isolate must keep dirtySince after DO bumped dirtyRev for mid-rebuild t13 edit');
  assert.equal(doStore.get('sparks:dirty:v1')?.usd, t12, 'DO must NOT clear usd when dirtyRev changed mid-rebuild');

  // Evict Isolate + restart DO before next rebuild
  __resetWorkerStateForTests();
  doRef = new PriceCoordinator(doCtx, env);
  const snapAfterEditRecovery = await buildAndPersistServerSparks(env, { items: items20 }, t25 + 120, { skipSparksBackfill: true });
  assert.deepEqual(snapAfterEditRecovery.sparks.usd.p.slice(-6), [
    [t10, 91000],
    [t11, 91100],
    [t12, 91225],
    [t13, 91377],
    [t15, 91500],
    [t20, 92000]
  ]);
  // Verify KV backup also updated even though length & tail [t20, 92000] did not change (interior point price correction)!
  const kvSparksAfterEdit = JSON.parse(kvStore.get(SPARKS_SNAPSHOT_KEY));
  assert.deepEqual(kvSparksAfterEdit.sparks.usd.p.slice(-6), snapAfterEditRecovery.sparks.usd.p.slice(-6));
  assert.equal(getDirtySparksSinceMap().size, 0);

  // Case 3: Overlapping concurrent rebuilds (Cron + Admin) — BOTH staggered (A@t30 commits first, B@t30+10 finishes after)
  // AND 409 race (B wins at same checkedAt, stale A gets 409) with newer mid-flight edit preserved!
  await upsertD1HistoricalPoint(env, { id: 'usd', t: t12, price: 91250, src: 'nerkhara' });
  let releaseDeltaA = null;
  const deltaAPaused = new Promise((resolve) => {
    onDeltaSelect = async () => {
      resolve();
      await new Promise((res2) => {
        releaseDeltaA = res2;
      });
    };
  });
  const rebuildAPromise = buildAndPersistServerSparks(env, { items: items20 }, t30, { skipSparksBackfill: true, source: 'cron' });
  await deltaAPaused;

  // Mid-flight historical edit at t10 (91000 -> 91099) arrives while Rebuild A is paused
  await upsertD1HistoricalPoint(env, { id: 'usd', t: t10, price: 91099, src: 'nerkhara' });

  // Concurrent Rebuild B starts AFTER t10 edit with newer timestamp (t30 + 10)
  const snapB = await buildAndPersistServerSparks(env, { items: items20 }, t30 + 10, { skipSparksBackfill: true, source: 'admin' });
  assert.equal(snapB.sparks.usd.p.at(-6)[1], 91099, 'Concurrent Admin rebuild must pick up t10 edit');
  assert.equal(snapB.sparks.usd.p.at(-4)[1], 91250);
  assert.equal(getDirtySparksSinceMap().size, 0);

  // Now insert ANOTHER edit at t11 (91155) before stalled Rebuild A releases and receives 409 from DO!
  await upsertD1HistoricalPoint(env, { id: 'usd', t: t11, price: 91155, src: 'nerkhara' });
  releaseDeltaA();
  const resA = await rebuildAPromise;
  // Stale Rebuild A is rejected (409) and returns DO canonical snapshot (snapB), while preserving newer t11 dirtySince!
  assert.equal(resA.snapshotSeq, snapB.snapshotSeq);
  assert.equal(getDirtySparksSinceMap().get('usd'), t11, 'Stale concurrent 409 rebuild must NOT clear newer dirtySince t11');
  assert.equal(doStore.get('sparks:dirty:v1')?.usd, t11);

  const snapAfterRace = await buildAndPersistServerSparks(env, { items: items20 }, t30 + 20, { skipSparksBackfill: true });
  assert.equal(snapAfterRace.sparks.usd.p.at(-5)[1], 91155);
  assert.equal(getDirtySparksSinceMap().size, 0);

  // Case 4: Partial failure — DO storage.put throws during snapshot persistence -> dirtySince MUST NOT be cleared and survives Isolate restart!
  await upsertD1HistoricalPoint(env, { id: 'usd', t: t10, price: 91011, src: 'nerkhara' });
  failDoSparksPut = true;
  await buildAndPersistServerSparks(env, { items: items20 }, t35, { skipSparksBackfill: true });
  failDoSparksPut = false;
  assert.equal(getDirtySparksSinceMap().get('usd'), t10, 'Local dirtySince must remain set when DO storage.put fails');
  assert.equal(doStore.get('sparks:dirty:v1')?.usd, t10, 'DO dirtySince must remain set when DO snapshot put fails');

  __resetWorkerStateForTests();
  doRef = new PriceCoordinator(doCtx, env);
  const snapAfterDoRecovery = await buildAndPersistServerSparks(env, { items: items20 }, t35 + 10, { skipSparksBackfill: true });
  assert.equal(snapAfterDoRecovery.sparks.usd.p.at(-6)[1], 91011);
  assert.equal(getDirtySparksSinceMap().size, 0);

  // Case 5: KV-only fallback failure (no DO) — KV put fails -> dirtySince must remain intact until next successful KV write!
  const kvOnlyEnv = { DB: env.DB, PRICES_KV: env.PRICES_KV };
  await upsertD1HistoricalPoint(kvOnlyEnv, { id: 'usd', t: t11, price: 91188, src: 'nerkhara' });
  failKvSparksPut = true;
  await buildAndPersistServerSparks(kvOnlyEnv, { items: items20 }, t35 + 20, { skipSparksBackfill: true });
  failKvSparksPut = false;
  assert.equal(getDirtySparksSinceMap().get('usd'), t11, 'KV-only persistence failure must NOT clear dirtySince');
  const snapAfterKvRecovery = await buildAndPersistServerSparks(kvOnlyEnv, { items: items20 }, t35 + 30, { skipSparksBackfill: true });
  assert.equal(snapAfterKvRecovery.sparks.usd.p.at(-5)[1], 91188);
  assert.equal(getDirtySparksSinceMap().size, 0);

  // Case 6: recordD1DomesticHistory delayed cross-source tick followed immediately by Isolate eviction BEFORE rebuild runs -> DO recovers it!
  const items35 = {
    usd: { price: 92100, src: 'nerkhara', t: t35 + 35, sourceTimestamp: t35 + 35 },
    eur: { price: 100100, src: 'nerkhara', t: t35 + 35, sourceTimestamp: t35 + 35 }
  };
  await recordD1DomesticHistory(env, items35, t35 + 35, true);
  await buildAndPersistServerSparks(env, { items: items35 }, t35 + 35, { skipSparksBackfill: true });

  const tDelayed = t35 + 15;
  await recordD1DomesticHistory(
    env,
    { usd: { price: 92050, src: 'bonbast', t: tDelayed, sourceTimestamp: tDelayed }, eur: items35.eur },
    t35 + 40,
    true
  );
  assert.equal(doStore.get('sparks:dirty:v1')?.usd, tDelayed, 'Delayed cross-source write in recordD1DomesticHistory must persist dirtySince to DO');

  __resetWorkerStateForTests();
  doRef = new PriceCoordinator(doCtx, env);
  metrics.reset();
  const snapFromDelayedRecord = await buildAndPersistServerSparks(env, { items: items35 }, t35 + 50, { skipSparksBackfill: true });
  assert.equal(metrics.historySelects.length, 1, 'Fresh Isolate after delayed cross-source write must recover via DO dirtySince');
  assert.equal(snapFromDelayedRecord.sparks.usd.u, 'nerkhara', 'Single-source chart consistency must ignore cross-source tick');
  assert.equal(getDirtySparksSinceMap().size, 0);

  // Steady-state check: subsequent normal Cron produces strictly 0 D1 SELECTs and 0 Rows Read!
  metrics.reset();
  await buildAndPersistServerSparks(env, { items: items35 }, t35 + 80, { skipSparksBackfill: true });
  assert.equal(metrics.historySelects.length, 0, 'Steady state after dirty audit scenarios must execute 0 D1 SELECT queries');
  assert.equal(metrics.historyRowsRead, 0, 'Steady state after dirty audit scenarios must have 0 D1 Rows Read');
});

test('worker-modules: Stage 3 rolls up raw >7d to verified hourly/daily OHLC before deletion, enforces 1-year hourly retention, and keeps daily permanently', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const { raw: db, DB } = createInstrumentedD1(schemaSql);
  const env = { DB };

  // Align strictly to UTC day/hour boundaries to test multi-day, boundary-hour, multi-source, and partial buckets deterministically
  const baseDay = Math.floor(1790000000 / 86400) * 86400; // fixed UTC day 00:00
  const now = baseDay + 10 * 3600 + 1800; // 10:30 UTC
  const rawCutoffTs = now - 7 * 86400; // Day -7 at 10:30 UTC

  // 1. Expired Day -9: complete 3-tick hour (04:05, 04:20, 04:50) + single-tick incomplete hour (07:15) + bonbast separate source
  const dayM9 = baseDay - 9 * 86400;
  const hM9_04 = dayM9 + 4 * 3600;
  const hM9_07 = dayM9 + 7 * 3600;
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', hM9_04 + 300, 88000, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', hM9_04 + 1200, 89500, 'nerkhara'); // high
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', hM9_04 + 3000, 87200, 'nerkhara'); // low & close
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', hM9_07 + 900, 88400, 'nerkhara'); // later hour on same day
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', hM9_04 + 600, 91000, 'bonbast'); // distinct src must NOT mix

  // 2. Boundary hour exactly spanning rawCutoffTs (Day -7 10:00..11:00):
  // 10:05 and 10:20 are expired (< rawCutoffTs 10:30), 10:45 is unexpired (>= rawCutoffTs 10:30)
  const boundaryHour = getBoundaryHour(rawCutoffTs);
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', boundaryHour + 300, 89100, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', boundaryHour + 1200, 89900, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', boundaryHour + 2700, 89400, 'nerkhara');

  // 3. Unexpired recent ticks (<= 7d) + corrupt expired tick (price = 0)
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', now - 1800, 92000, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('gold18', dayM9 + 3600, 0, 'nerkhara');

  // 4. Pre-existing hourly rows > 365 days ago (Day -400) + permanent daily row from 800 days ago
  const dayM400 = baseDay - 400 * 86400;
  const dayM800 = baseDay - 800 * 86400;
  db.prepare(
    'INSERT INTO price_history_hourly (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('usd', dayM400 + 2 * 3600, 61000, 60500, 61200, 60400, 4, 'nerkhara', now - 400 * 86400);
  db.prepare(
    'INSERT INTO price_history_hourly (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('usd', dayM400 + 5 * 3600, 61500, 61100, 62000, 61000, 6, 'nerkhara', now - 400 * 86400);
  db.prepare(
    'INSERT INTO price_history_daily (asset_id, day_ts, price, open_price, high_price, low_price, samples, src, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('usd', dayM800, 50000, 49500, 50500, 49400, 12, 'nerkhara', now - 800 * 86400);

  const run1 = await rollupAndPrunePriceHistory(env, { nowSec: now });
  assert.equal(run1.ok, true, `Expected clean Stage 3 rollup: ${JSON.stringify(run1.errors)}`);
  assert.equal(run1.skippedUnverifiedRaw, 0);
  assert.equal(run1.skippedUnverifiedHourly, 0);
  assert.equal(run1.deletedRaw, 7, '6 valid expired raw ticks (< rawCutoffTs) + Wait: 5 in Day -9 + 2 in boundary hour = 7 valid deleted');
  assert.equal(run1.deletedInvalidRaw, 1, 'Corrupt expired row (price=0) cleaned without fake summary');
  assert.equal(run1.deletedHourly, 2, '2 expired hourly buckets (>365d) pruned after daily rollup verification');

  // Corrupt gold18 must NEVER generate a fake hourly/daily bar
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM price_history_hourly WHERE asset_id='gold18'").get().c, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM price_history_daily WHERE asset_id='gold18'").get().c, 0);

  // Verify raw retention: ONLY >= rawCutoffTs ticks remain (boundary 10:45 + recent 10:00)
  const remRaw = db.prepare('SELECT t, price FROM price_history_v2 WHERE asset_id=? ORDER BY t ASC').all('usd');
  assert.deepEqual(
    remRaw.map((r) => [r.t, r.price]),
    [
      [boundaryHour + 2700, 89400],
      [now - 1800, 92000]
    ]
  );

  // Verify hourly OHLC accuracy for Day -9 04:00 (nerkhara) vs Day -9 04:00 (bonbast) vs boundary hour (ALL 3 ticks included!)
  const h04Nerkhara = db
    .prepare("SELECT open_price, high_price, low_price, price, samples FROM price_history_hourly WHERE asset_id='usd' AND bucket_ts=? AND src='nerkhara'")
    .get(hM9_04);
  assert.deepEqual({ ...h04Nerkhara }, {
    open_price: 88000,
    high_price: 89500,
    low_price: 87200,
    price: 87200,
    samples: 3
  });

  const h04Bonbast = db
    .prepare("SELECT open_price, high_price, low_price, price, samples FROM price_history_hourly WHERE asset_id='usd' AND bucket_ts=? AND src='bonbast'")
    .get(hM9_04);
  assert.deepEqual({ ...h04Bonbast }, {
    open_price: 91000,
    high_price: 91000,
    low_price: 91000,
    price: 91000,
    samples: 1
  });

  const hBoundary = db
    .prepare("SELECT open_price, high_price, low_price, price, samples FROM price_history_hourly WHERE asset_id='usd' AND bucket_ts=? AND src='nerkhara'")
    .get(boundaryHour);
  assert.deepEqual({ ...hBoundary }, {
    open_price: 89100,
    high_price: 89900,
    low_price: 89100,
    price: 89400,
    samples: 3
  });

  // Verify daily rollup for Day -9 (combines 04:00 + 07:00 honest close/high/low/samples) AND Day -400 (rolled before hourly prune)
  const dM9Nerkhara = db
    .prepare("SELECT open_price, high_price, low_price, price, samples FROM price_history_daily WHERE asset_id='usd' AND day_ts=? AND src='nerkhara'")
    .get(dayM9);
  assert.deepEqual({ ...dM9Nerkhara }, {
    open_price: 88000,
    high_price: 89500,
    low_price: 87200,
    price: 88400,
    samples: 4
  });

  const dM400 = db
    .prepare("SELECT open_price, high_price, low_price, price, samples FROM price_history_daily WHERE asset_id='usd' AND day_ts=? AND src='nerkhara'")
    .get(dayM400);
  assert.deepEqual({ ...dM400 }, {
    open_price: 60500,
    high_price: 62000,
    low_price: 60400,
    price: 61500,
    samples: 10
  });

  // Verify Day -800 permanent daily row is NEVER deleted
  const dM800 = db
    .prepare("SELECT price, samples FROM price_history_daily WHERE asset_id='usd' AND day_ts=? AND src='nerkhara'")
    .get(dayM800);
  assert.deepEqual({ ...dM800 }, { price: 50000, samples: 12 });

  // Verify EXPLAIN QUERY PLAN for Stage 3 rollup & query SQL (zero table SCAN!)
  for (const sql of [
    'SELECT asset_id, t, price, src FROM price_history_v2 WHERE t < ? ORDER BY t ASC LIMIT ?',
    'SELECT asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src FROM price_history_hourly WHERE bucket_ts < ? ORDER BY bucket_ts ASC LIMIT ?',
    'SELECT bucket_ts, price, src FROM price_history_hourly WHERE asset_id = ? AND bucket_ts >= ? ORDER BY bucket_ts ASC LIMIT ?',
    'SELECT asset_id, day_ts, price, open_price, high_price, low_price, samples, src FROM price_history_daily WHERE day_ts >= ? AND day_ts < ?',
    'SELECT day_ts, price, src FROM price_history_daily WHERE asset_id = ? AND day_ts >= ? ORDER BY day_ts ASC LIMIT ?'
  ]) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join(' | ');
    assert.match(plan, /\bSEARCH\b/, `Expected indexed SEARCH for: ${sql} -> ${plan}`);
    assert.doesNotMatch(plan, /\bSCAN\b/, `Unexpected full SCAN for: ${sql} -> ${plan}`);
  }

  // Repeated Cron run is 100% idempotent with 0 duplicate rows or mutations
  const run2 = await rollupAndPrunePriceHistory(env, { nowSec: now });
  assert.equal(run2.ok, true);
  assert.equal(run2.rolledHourly, 0);
  assert.equal(run2.rolledDaily, 0);
  assert.equal(run2.deletedRaw, 0);
  assert.equal(run2.deletedHourly, 0);
});

function getBoundaryHour(ts) {
  return Math.floor(ts / 3600) * 3600;
}

test('worker-modules: Stage 3 verify-before-delete refuses to delete raw/hourly rows if hourly or daily summary persistence fails', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const { raw: db, DB: realDb } = createInstrumentedD1(schemaSql);

  const now = Math.floor(1790000000 / 86400) * 86400 + 12 * 3600;
  const expiredRawTs = now - 10 * 86400;
  const expiredHourTs = Math.floor((now - 400 * 86400) / 3600) * 3600;

  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', expiredRawTs, 85000, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', now - 1800, 92000, 'nerkhara');
  db.prepare(
    'INSERT INTO price_history_hourly (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('usd', expiredHourTs, 64000, 63800, 64200, 63700, 3, 'nerkhara', now - 400 * 86400);

  let mode = 'normal';
  const faultDb = {
    prepare(sql) {
      const inner = realDb.prepare(sql);
      return {
        _sql: sql,
        _isSelect: inner._isSelect,
        bind(...args) {
          const bound = inner.bind(...args);
          return {
            _sql: sql,
            _isSelect: inner._isSelect,
            first: () => bound.first(),
            all: () => bound.all(),
            async run() {
              if (mode === 'throw_hourly' && /INSERT\s+INTO\s+price_history_hourly/i.test(sql)) {
                throw new Error('simulated_hourly_write_failure');
              }
              if (mode === 'drop_daily_silently' && /INSERT\s+INTO\s+price_history_daily/i.test(sql)) {
                // Simulate broken/silent D1 write drop even when INSERT doesn't throw
                return { success: true, meta: { changes: 0 } };
              }
              return bound.run();
            }
          };
        },
        first: () => inner.first(),
        all: () => inner.all(),
        run: () => inner.run()
      };
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) {
        out.push(s._isSelect ? await s.all() : await s.run());
      }
      return out;
    }
  };

  // Case A: Hourly write failure -> 0 raw rows deleted, recent daily unaffected
  mode = 'throw_hourly';
  const resThrowHourly = await rollupAndPrunePriceHistory({ DB: faultDb }, { nowSec: now });
  assert.equal(resThrowHourly.ok, false);
  assert.equal(resThrowHourly.deletedRaw, 0);
  assert.ok(resThrowHourly.skippedUnverifiedRaw >= 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM price_history_v2').get().c, 2, 'Raw row MUST remain when hourly upsert fails');

  // Case B: Seed another expired hourly row (>365d), then daily summary silently fails to persist ->
  // hourly upsert succeeds, verification catches missing daily row, 0 raw & 0 expired hourly deleted!
  const expiredHourTsB = expiredHourTs - 86400;
  db.prepare(
    'INSERT INTO price_history_hourly (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('usd', expiredHourTsB, 63500, 63400, 63700, 63300, 2, 'nerkhara', now - 401 * 86400);
  mode = 'drop_daily_silently';
  const resDropDaily = await rollupAndPrunePriceHistory({ DB: faultDb }, { nowSec: now });
  assert.equal(resDropDaily.ok, false);
  assert.equal(resDropDaily.deletedRaw, 0);
  assert.equal(resDropDaily.deletedHourly, 0);
  assert.equal(resDropDaily.skippedUnverifiedRaw, 1);
  assert.equal(resDropDaily.skippedUnverifiedHourly, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM price_history_v2').get().c, 2, 'Raw row MUST remain when daily summary is missing in D1');
  assert.equal(
    db.prepare('SELECT COUNT(*) AS c FROM price_history_hourly WHERE bucket_ts = ?').get(expiredHourTsB).c,
    1,
    'Expired hourly row MUST remain when daily summary is missing in D1'
  );

  // Case C: Recovery when DB heals -> verifies BOTH hourly and daily, then prunes cleanly
  mode = 'normal';
  const resRecover = await rollupAndPrunePriceHistory({ DB: faultDb }, { nowSec: now });
  assert.equal(resRecover.ok, true);
  assert.equal(resRecover.deletedRaw, 1);
  assert.equal(resRecover.deletedHourly, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM price_history_v2').get().c, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM price_history_hourly WHERE bucket_ts = ?').get(expiredHourTsB).c, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM price_history_daily').get().c, 4, 'Expired raw day, -400d, -401d, and recent day all persisted in daily');
});

test('worker-modules: Stage 3 preserves legacy WITHOUT ROWID / pre-src raw data, slices batch boundaries cleanly, and recovers /api/history 1W/1M/1Y without hurting Stage 2 sparks', async () => {
  __resetWorkerStateForTests();

  // Part A: Legacy pre-006/pre-007 database (WITHOUT ROWID, no src column, no rollup tables yet) via refreshMeta
  const legacyDb = new DatabaseSync(':memory:');
  legacyDb.exec(`
    CREATE TABLE sessions (id_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE otp_codes (email TEXT NOT NULL, purpose TEXT NOT NULL, code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(email, purpose));
    CREATE TABLE oauth_states (state_hash TEXT PRIMARY KEY, verifier TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE rate_limits (k TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, reset_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE price_history_v2 (asset_id TEXT NOT NULL, t INTEGER NOT NULL, price REAL NOT NULL, PRIMARY KEY (asset_id, t)) WITHOUT ROWID;
    CREATE INDEX idx_ph2_t ON price_history_v2(t);
  `);
  const nowReal = Math.floor(Date.now() / 1000);
  const oldTickTs = nowReal - 12 * 86400;
  const recentTickTs = nowReal - 1800;
  legacyDb.prepare('INSERT INTO price_history_v2(asset_id, t, price) VALUES (?, ?, ?)').run('usd', oldTickTs, 74200);
  legacyDb.prepare('INSERT INTO price_history_v2(asset_id, t, price) VALUES (?, ?, ?)').run('usd', recentTickTs, 91200);

  const legacyD1 = {
    raw: legacyDb,
    prepare(sql) {
      let params = [];
      const stmt = {
        _isSelect: /^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(sql),
        bind(...args) { params = args; return stmt; },
        first: async () => (legacyDb.prepare(sql).get(...params) ?? null),
        all: async () => ({ results: legacyDb.prepare(sql).all(...params) }),
        run: async () => {
          const info = legacyDb.prepare(sql).run(...params);
          return { success: true, meta: { changes: Number(info?.changes ?? 0) } };
        }
      };
      return stmt;
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(s._isSelect ? await s.all() : await s.run());
      return out;
    }
  };

  await refreshMeta({ DB: legacyD1, PRICE_HISTORY_DAYS: 7 });
  assert.deepEqual(
    legacyDb.prepare('SELECT price FROM price_history_v2').all().map((r) => r.price),
    [91200]
  );
  assert.equal(
    legacyDb.prepare("SELECT price, samples FROM price_history_hourly WHERE asset_id='usd' AND bucket_ts=?").get(Math.floor(oldTickTs / 3600) * 3600).price,
    74200
  );
  assert.equal(
    legacyDb.prepare("SELECT price, samples FROM price_history_daily WHERE asset_id='usd' AND day_ts=?").get(Math.floor(oldTickTs / 86400) * 86400).price,
    74200
  );

  // Part B: Multi-batch pagination across >batchLimit ticks with complete hour-boundary slicing + multi-tier /api/history recovery (1W, 1M, 1Y) + 0 Stage 2 steady-state D1 reads
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const { raw: db, DB, metrics } = createInstrumentedD1(schemaSql);

  const now = Math.floor(Date.now() / 1000);
  const baseDay = Math.floor(now / 86400) * 86400;

  // Insert 60 expired ticks spread across hours on days -12..-8 so batchLimit=50 MUST split at a clean hour boundary and batch #2 finishes it
  for (let i = 0; i < 60; i++) {
    const hr = baseDay - 12 * 86400 + Math.floor(i / 4) * 3600;
    const t = hr + (i % 4) * 600;
    db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', t, 86000 + i * 25, 'nerkhara');
  }
  // Insert recent ticks across days -6..-1 and today for 1W/1D continuity + 1 conflicting bonbast point
  for (let d = 6; d >= 1; d--) {
    db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', baseDay - d * 86400 + 12 * 3600, 91000 + (7 - d) * 100, 'nerkhara');
  }
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', now - 1800, 91800, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', now - 1200, 91900, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', now - 900, 99999, 'bonbast');

  // Seed permanent daily point from 250 days ago (simulating post-1Y / long-term daily archive without raw/hourly)
  db.prepare(
    'INSERT INTO price_history_daily (asset_id, day_ts, price, open_price, high_price, low_price, samples, src, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('usd', baseDay - 250 * 86400, 79500, 79200, 79800, 79100, 8, 'nerkhara', now);

  // First ensure hourly coverage for days -6..-1 by running recentWindowHours=168
  const batchRes = await rollupAndPrunePriceHistory({ DB }, { nowSec: now, batchLimit: 50, maxBatches: 10, recentWindowHours: 168 });
  assert.equal(batchRes.ok, true);
  assert.equal(batchRes.deletedRaw, 60, 'All 60 expired raw rows rolled up & deleted cleanly across batched hour boundaries');
  assert.ok(batchRes.batches >= 2, `Expected multi-batch processing when batchLimit=50, ran ${batchRes.batches} batches`);
  // Every hour in days -12..-9 had 4 ticks (0..3) and MUST have exact samples=4 (never split 2+2 across batches!)
  const batchHours = db.prepare("SELECT samples FROM price_history_hourly WHERE asset_id='usd' AND bucket_ts < ?").all(baseDay - 7 * 86400);
  assert.equal(batchHours.length, 15);
  assert.ok(batchHours.every((r) => r.samples === 4), 'Hour boundary slicing must never produce partial sample counts across batches');

  // Test /api/history recovery when all external archive fetchers fail (503)
  const kvStore = new Map([[
    'prices:v1:snapshot',
    JSON.stringify({
      version: 1,
      snapshotId: 'snap-stage3-1',
      snapshotSeq: 1,
      updatedAt: now,
      checkedAt: now,
      items: { usd: { price: 92000, change: 0.4, unit: 'IRT', kind: 'domestic', src: 'nerkhara', t: now, receivedAt: now, sourceTimestamp: now } },
      feeds: {}
    })
  ]]);
  const kv = {
    async get(k, o) { const v = kvStore.get(k); return v && o?.type === 'json' ? JSON.parse(v) : v; },
    async put(k, v) { kvStore.set(k, typeof v === 'string' ? v : JSON.stringify(v)); }
  };
  const doStore = new Map();
  const doRef = new PriceCoordinator({
    storage: {
      get: async (k) => (doStore.has(k) ? structuredClone(doStore.get(k)) : undefined),
      put: async (k, v) => { doStore.set(k, structuredClone(v)); },
      delete: async (k) => { doStore.delete(k); }
    }
  }, { DB, PRICES_KV: kv });
  const histEnv = {
    DB,
    PRICES_KV: kv,
    PRICE_COORDINATOR: { idFromName: () => 'global', get: () => doRef }
  };

  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{}', { status: 503 });
  try {
    const res1W = await history(histEnv, new URL('https://darayi.example/api/history?id=usd&range=1W'));
    const body1W = await res1W.json();
    assert.ok(body1W.points.length >= 6, `1W fallback must recover hourly+raw points from D1, got ${body1W.points.length}`);
    assert.equal(body1W.chartSource, 'nerkhara');
    assert.equal(body1W.points.some((p) => p[1] === 99999), false, 'Incompatible bonbast outlier must remain excluded');

    const res1M = await history(histEnv, new URL('https://darayi.example/api/history?id=usd&range=1M'));
    const body1M = await res1M.json();
    assert.ok(body1M.points.length >= 15, `1M fallback must recover hourly D1 summaries after raw >7d cleanup, got ${body1M.points.length}`);
    assert.equal(body1M.source, 'd1_hourly');
    assert.equal(body1M.resolution, '1h');
    assert.equal(body1M.dataStatus, 'archived');

    const res1Y = await history(histEnv, new URL('https://darayi.example/api/history?id=usd&range=1Y'));
    const body1Y = await res1Y.json();
    assert.ok(body1Y.points.length >= 5, `1Y fallback must recover permanent daily D1 summaries, got ${body1Y.points.length}`);
    assert.equal(body1Y.source, 'd1_daily');
    assert.equal(body1Y.resolution, '1d');
    assert.equal(body1Y.points[0][1], 79500, '250-day-old permanent daily point must appear in 1Y fallback');

    // Stage 2 sparklines compatibility: build once then verify steady-state keeps 0 D1 SELECTs / 0 Rows Read
    const itemsLive = { usd: { price: 92000, src: 'nerkhara', t: now, sourceTimestamp: now } };
    await buildAndPersistServerSparks(histEnv, { items: itemsLive }, now, { skipSparksBackfill: true });
    metrics.reset();
    await buildAndPersistServerSparks(histEnv, { items: itemsLive }, now + 60, { skipSparksBackfill: true });
    assert.equal(metrics.historySelects.length, 0, 'Stage 2 steady-state sparklines must preserve 0 D1 SELECT queries');
    assert.equal(metrics.historyRowsRead, 0, 'Stage 2 steady-state sparklines must preserve 0 D1 Rows Read');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('worker-modules (Migration 007 audit): mid-failure recovery, post-006/pre-src WITHOUT ROWID upgrades, and Cron cleanup blocked until migration succeeds', async () => {
  __resetWorkerStateForTests();
  const { isSchemaMigrationsEnsured, resetMigrationState } = await import('../src/worker/db/migrations.js');

  // 1. Start from an authentic post-006 DB (WITHOUT 007 rollup tables, WITH existing expired + fresh raw rows + invalid row)
  const db = new DatabaseSync(':memory:');
  for (const migFile of [
    '001_fix.sql',
    '002_admin_roles.sql',
    '004_schema_reconcile.sql',
    '005_android_app_auth.sql',
    '006_price_history_source.sql'
  ]) {
    db.exec(fs.readFileSync(path.join(rootDir, 'migrations', migFile), 'utf8'));
  }

  const now = Math.floor(Date.now() / 1000);
  const expiredTs = now - 10 * 86400;
  const freshTs = now - 1800;
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', expiredTs, 84500, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('gold18', expiredTs, 0, 'nerkhara'); // corrupt row must NOT be deleted before migration completes
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', freshTs, 92100, 'nerkhara');

  let failDailyTable = true;
  let reads = 0;
  let writes = 0;
  const faultD1 = {
    prepare(sql) {
      let params = [];
      const isRead = /^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(sql);
      const stmt = {
        _isSelect: isRead,
        bind(...args) { params = args; return stmt; },
        async first() {
          reads++;
          const r = db.prepare(sql).get(...params);
          return r ?? null;
        },
        async all() {
          reads++;
          return { results: db.prepare(sql).all(...params) };
        },
        async run() {
          if (failDailyTable && /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+price_history_daily/i.test(sql)) {
            throw new Error('simulated_mid_migration_007_failure');
          }
          writes++;
          const info = db.prepare(sql).run(...params);
          return { success: true, meta: { changes: Number(info?.changes ?? 0) } };
        }
      };
      return stmt;
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(s._isSelect ? await s.all() : await s.run());
      return out;
    }
  };

  // Inject failure partway through Migration 007 -> refreshMeta & direct rollup MUST block history cleanup!
  await refreshMeta({ DB: faultD1, PRICE_HISTORY_DAYS: 7 });
  assert.equal(isSchemaMigrationsEnsured(), false, 'Partial failure must leave schemaMigrationsEnsured false');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM price_history_v2').get().c, 3, 'refreshMeta must delete 0 raw rows before Migration 007 completes');

  const directWhileBroken = await rollupAndPrunePriceHistory({ DB: faultD1 }, { nowSec: now });
  assert.equal(directWhileBroken.ok, false);
  assert.equal(directWhileBroken.reason, 'migration_not_ready');
  assert.equal(directWhileBroken.deletedRaw, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM price_history_v2').get().c, 3, 'Direct rollup MUST also delete 0 rows before Migration 007 completes');

  // Heal D1 and run normal (non-forced) ensureDatabaseMigrations -> recovers cleanly, preserves all 3 rows, marks 007 applied
  failDailyTable = false;
  const recovery = await ensureDatabaseMigrations({ DB: faultD1 });
  assert.equal(recovery.ok, true);
  assert.equal(recovery.healthy, true);
  assert.equal(recovery.fastPath, false);
  assert.equal(isSchemaMigrationsEnsured(), true);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM price_history_v2').get().c, 3, 'Completed Migration 007 must preserve all pre-existing raw rows');

  // Simulate brand-new Worker Isolate cold start -> must hit 1-read fastPath (0 writes)
  __resetWorkerStateForTests();
  resetMigrationState();
  reads = 0;
  writes = 0;
  const cold = await ensureDatabaseMigrations({ DB: faultD1 });
  assert.equal(cold.ok, true);
  assert.equal(cold.fastPath, true);
  assert.equal(reads, 1, 'Cold start after Migration 007 completion must use 1 PK query fast-path');
  assert.equal(writes, 0);

  // Now Cron refreshMeta completes safely after Migration 007 is verified
  await refreshMeta({ DB: faultD1, PRICE_HISTORY_DAYS: 7 });
  const remRaw = db.prepare('SELECT asset_id, t, price FROM price_history_v2').all();
  assert.deepEqual(remRaw.map((r) => ({ ...r })), [{ asset_id: 'usd', t: freshTs, price: 92100 }]);
  assert.equal(
    db.prepare("SELECT price, samples FROM price_history_hourly WHERE asset_id='usd' AND bucket_ts=? AND src='nerkhara'").get(Math.floor(expiredTs / 3600) * 3600).price,
    84500
  );
  assert.equal(
    db.prepare("SELECT price, samples FROM price_history_daily WHERE asset_id='usd' AND day_ts=? AND src='nerkhara'").get(Math.floor(expiredTs / 86400) * 86400).price,
    84500
  );

  // 2. Verify legacy WITHOUT ROWID DB without src column (missing 001..007 schema_migrations) completes via first admin/migration trigger cleanly
  __resetWorkerStateForTests();
  resetMigrationState();
  const legacyNoSrcDb = new DatabaseSync(':memory:');
  legacyNoSrcDb.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE sessions (id_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE otp_codes (email TEXT NOT NULL, purpose TEXT NOT NULL, code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(email, purpose));
    CREATE TABLE oauth_states (state_hash TEXT PRIMARY KEY, verifier TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE rate_limits (k TEXT PRIMARY KEY, n INTEGER NOT NULL, win INTEGER NOT NULL);
    CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE user_data (user_id TEXT PRIMARY KEY, holdings TEXT NOT NULL DEFAULT '[]', watch TEXT NOT NULL DEFAULT '[]', featured TEXT NOT NULL DEFAULT '[]', settings TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL);
    CREATE TABLE alerts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, asset_id TEXT NOT NULL, direction TEXT NOT NULL, price REAL NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE price_history (asset_id TEXT NOT NULL, t INTEGER NOT NULL, price REAL NOT NULL, PRIMARY KEY (asset_id, t));
    CREATE TABLE price_history_v2 (asset_id TEXT NOT NULL, t INTEGER NOT NULL, price REAL NOT NULL, PRIMARY KEY (asset_id, t)) WITHOUT ROWID;
  `);
  legacyNoSrcDb.prepare('INSERT INTO price_history_v2 (asset_id, t, price) VALUES (?, ?, ?)').run('usd', now - 9 * 86400, 77500);
  // Wrap legacyNoSrcDb directly
  const legEnv = {
    DB: {
      prepare(sql) {
        let p = [];
        const s = {
          _isSelect: /^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(sql),
          bind(...a) { p = a; return s; },
          first: async () => (legacyNoSrcDb.prepare(sql).get(...p) ?? null),
          all: async () => ({ results: legacyNoSrcDb.prepare(sql).all(...p) }),
          run: async () => ({ success: true, meta: { changes: Number(legacyNoSrcDb.prepare(sql).run(...p)?.changes ?? 0) } })
        };
        return s;
      },
      async batch(stmts) {
        const out = [];
        for (const s of stmts) out.push(s._isSelect ? await s.all() : await s.run());
        return out;
      }
    }
  };
  const legMig = await ensureDatabaseMigrations(legEnv);
  assert.equal(legMig.ok, true);
  assert.ok(legMig.addedColumns.includes('price_history_v2.src'));
  const legStatus = await getDatabaseMigrationStatus(legEnv);
  assert.equal(legStatus.healthy, true);
  assert.equal(legNoSrcRowPrice(legacyNoSrcDb), 77500);
});

function legNoSrcRowPrice(legacyNoSrcDb) {
  return legacyNoSrcDb.prepare("SELECT price, src FROM price_history_v2 WHERE asset_id='usd'").get().price;
}

function createStage4InstrumentedEnv(dbRaw, opts = {}) {
  const kvMap = new Map();
  const doStore = new Map();
  const counts = {
    d1Queries: 0,
    d1HistorySelects: 0,
    d1HistoryRowsRead: 0,
    d1HistoryRowsWritten: 0,
    d1KvRowsRead: 0,
    kvGets: 0,
    kvPuts: 0,
    kvDeletes: 0,
    kvKeysWritten: [],
    doCalls: 0,
    doPaths: [],
    reset() {
      this.d1Queries = 0;
      this.d1HistorySelects = 0;
      this.d1HistoryRowsRead = 0;
      this.d1HistoryRowsWritten = 0;
      this.d1KvRowsRead = 0;
      this.kvGets = 0;
      this.kvPuts = 0;
      this.kvDeletes = 0;
      this.kvKeysWritten.length = 0;
      this.doCalls = 0;
      this.doPaths.length = 0;
    }
  };
  let failKv = false;
  let failDo = false;

  const isHistoryTableSql = (sql) => /\bprice_history_(?:v2|hourly|daily)\b/i.test(sql);
  const DB = {
    prepare(sql) {
      let params = [];
      const isSelect = /^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(sql);
      const isHist = isHistoryTableSql(sql);
      const isKvRead = isSelect && /\bFROM\s+kv\b/i.test(sql);
      const stmt = {
        _isSelect: isSelect,
        bind(...args) {
          params = args;
          return stmt;
        },
        async first() {
          const row = dbRaw.prepare(sql).get(...params);
          counts.d1Queries++;
          if (isSelect && isHist) {
            counts.d1HistorySelects++;
            counts.d1HistoryRowsRead += row ? 1 : 0;
          }
          if (isKvRead) counts.d1KvRowsRead += row ? 1 : 0;
          return row ?? null;
        },
        async all() {
          const results = dbRaw.prepare(sql).all(...params);
          counts.d1Queries++;
          if (isSelect && isHist) {
            counts.d1HistorySelects++;
            counts.d1HistoryRowsRead += results.length;
          }
          if (isKvRead) counts.d1KvRowsRead += results.length;
          return { results };
        },
        async run() {
          const info = dbRaw.prepare(sql).run(...params);
          const changes = Number(info?.changes ?? 0);
          counts.d1Queries++;
          if (isHist && changes > 0) {
            counts.d1HistoryRowsWritten += changes;
          }
          return { success: true, meta: { changes } };
        }
      };
      return stmt;
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(s._isSelect ? await s.all() : await s.run());
      return out;
    }
  };

  const PRICES_KV = {
    async get(k, o) {
      counts.kvGets++;
      if (failKv) throw new Error('simulated_kv_get_outage');
      const v = kvMap.get(k);
      if (v === undefined) return null;
      return o?.type === 'json' ? JSON.parse(v) : v;
    },
    async put(k, v) {
      counts.kvPuts++;
      counts.kvKeysWritten.push(k);
      if (failKv) throw new Error('simulated_kv_put_outage');
      kvMap.set(k, typeof v === 'string' ? v : JSON.stringify(v));
    },
    async delete(k) {
      counts.kvDeletes++;
      if (failKv) throw new Error('simulated_kv_delete_outage');
      kvMap.delete(k);
    }
  };

  const envObj = { DB, PRICES_KV, ...(opts.envOverrides || {}) };
  const doInstance = new PriceCoordinator({
    storage: {
      async get(key) {
        return doStore.has(key) ? structuredClone(doStore.get(key)) : undefined;
      },
      async put(key, val) {
        doStore.set(key, structuredClone(val));
      },
      async delete(key) {
        doStore.delete(key);
      },
      async list({ prefix = '' } = {}) {
        const res = new Map();
        for (const [k, v] of doStore.entries()) {
          if (!prefix || k.startsWith(prefix)) res.set(k, structuredClone(v));
        }
        return res;
      }
    }
  }, envObj);

  envObj.PRICE_COORDINATOR = {
    idFromName: () => 'global',
    get: () => ({
      async fetch(reqOrUrl, init) {
        counts.doCalls++;
        const urlStr = typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url;
        counts.doPaths.push(new URL(urlStr).pathname);
        if (failDo) throw new Error('simulated_do_outage');
        const reqObj = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl, init);
        return doInstance.fetch(reqObj);
      }
    })
  };

  return {
    env: envObj,
    counts,
    kvMap,
    doStore,
    doInstance,
    setFailKv(v) { failKv = Boolean(v); },
    setFailDo(v) { failDo = Boolean(v); }
  };
}

test('worker-modules (Stage 4 Part A): Cron precomputes USD (3-tier D1) & USDT bundle with deduplicated writes, 0-D1/0-fetch across Isolates, auth/monotonic guards, and updates on new data', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const dbRaw = new DatabaseSync(':memory:');
  dbRaw.exec(schemaSql);

  const now = Math.floor(Date.now() / 1000);
  const baseDay = Math.floor(now / 86400) * 86400;

  // Seed rich 3-tier USD history in D1 so multi-day ranges satisfy hasSufficientD1MultiDayCoverage with 0 external archive fetches
  for (let d = 90; d >= 2; d -= 4) {
    dbRaw.prepare(
      'INSERT INTO price_history_daily (asset_id, day_ts, price, open_price, high_price, low_price, samples, src, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run('usd', baseDay - d * 86400, 86000 + (90 - d) * 60, 85900, 86200, 85800, 6, 'nerkhara', now);
  }
  for (let h = 15 * 24; h >= 2; h -= 4) {
    dbRaw.prepare(
      'INSERT INTO price_history_hourly (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run('usd', now - h * 3600, 90500 + (15 * 24 - h) * 4, 90450, 90550, 90400, 4, 'nerkhara', now);
  }
  for (let m = 48; m >= 2; m -= 2) {
    dbRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run(
      'usd',
      now - m * 1800,
      91400 + (48 - m) * 10,
      'nerkhara'
    );
  }
  // Outlier from bonbast MUST remain excluded from canonical nerkhara bundle
  dbRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', now - 900, 99999, 'bonbast');

  const { env, counts, kvMap, doInstance } = createStage4InstrumentedEnv(dbRaw);
  let liveUsd = 92100;
  let liveUsdt = 92200;
  const fetchStats = { total: 0, wallex: 0, archives: 0, exchangeKlines: 0, latest: 0 };

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    fetchStats.total++;
    const u = typeof input === 'string' ? input : input?.url || '';
    if (u === 'https://nerkhara.com/api/v1/latest.json') {
      fetchStats.latest++;
      const iso = new Date().toISOString();
      return new Response(JSON.stringify({
        stale: false,
        generated_utc: iso,
        items: [
          { id: 'usd', price: liveUsd, unit: 'IRT', updated_utc: iso },
          { id: 'usdt', price: liveUsdt, unit: 'IRT', updated_utc: iso }
        ]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'https://api.kucoin.com/api/v1/market/allTickers') {
      fetchStats.latest++;
      return new Response(JSON.stringify({
        data: { time: Date.now(), ticker: [{ symbol: 'BTC-USDT', last: '96000', changeRate: '0.01', volValue: '999999' }] }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://api.kucoin.com/api/v1/market/candles?')) {
      fetchStats.exchangeKlines++;
      const c = [];
      for (let h = 12; h >= 1; h--) c.push([String(now - h * 3600), '95000', String(95500 + (12 - h) * 30)]);
      return new Response(JSON.stringify({ data: c }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://api.wallex.ir/v1/udf/history?')) {
      fetchStats.wallex++;
      const parsed = new URL(u);
      const res = parsed.searchParams.get('resolution') || '15';
      const step = res === '1' ? 120 : res === '15' ? 900 : res === '60' ? 14400 : 5 * 86400;
      const ptsT = [], ptsC = [];
      for (let i = 18; i >= 1; i--) {
        ptsT.push(now - i * step);
        ptsC.push(91800 + (18 - i) * 20);
      }
      return new Response(JSON.stringify({ s: 'ok', t: ptsT, c: ptsC }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('iran-market.github.io/data/history') || u.includes('nerkhara.com/api/v1/history')) {
      fetchStats.archives++;
      return new Response('{}', { status: 503 });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    // 1. Run Cron -> builds 6-range precomputed bundle for USD & USDT in 1 KV bundle write + DO
    const cron1 = await runCron(env);
    assert.ok(cron1.historyBundleId, 'Cron must produce precomputed historyBundleId');
    assert.equal(cron1.historyBundleSeq, 1);
    assert.equal(fetchStats.archives, 0, 'Sufficient 3-tier D1 coverage for USD must require 0 external archive fetches');
    assert.ok(fetchStats.wallex <= 4, `Deduplicated Wallex fetches for sparks+6 USDT ranges must stay <= 4, got ${fetchStats.wallex}`);
    assert.ok(kvMap.has('charts:bundle:v1'), 'Shared bundle must be written once to PRICES_KV');

    const storedBundle = JSON.parse(kvMap.get('charts:bundle:v1'));
    for (const aid of ['usd', 'usdt']) {
      for (const r of ['1H', '1D', '3D', '1W', '1M', '1Y']) {
        assert.ok(storedBundle.assets[aid]?.[r]?.data?.points?.length >= 2, `Missing precomputed ${aid}:${r}`);
      }
    }
    assert.equal(storedBundle.assets.usd['1Y'].data.source, 'd1_daily');
    assert.equal(storedBundle.assets.usd['1M'].data.source, 'd1_hourly');
    assert.equal(storedBundle.assets.usd['1D'].data.points.some((p) => p[1] === 99999), false);

    // 2. Second Cron with unchanged data must skip redundant KV bundle write (signature diffing)
    counts.reset();
    fetchStats.archives = 0;
    const cron2 = await runCron(env);
    assert.equal(cron2.historyBundleSeq, 1, 'Unchanged bundle should not churn bundleSeq unnecessarily');
    assert.equal(counts.kvKeysWritten.includes('charts:bundle:v1'), false, 'Unchanged bundle must NOT write charts:bundle:v1 again to KV');

    // 3. Guard checks on DO POST /history-bundle: blocks unauthenticated writes (403) & older stale bundle (409)
    const unauthBundlePost = await doInstance.fetch(new Request('https://price-coordinator.internal/history-bundle', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bundle: storedBundle })
    }));
    assert.equal(unauthBundlePost.status, 403);

    const staleBundlePost = await doInstance.fetch(new Request('https://price-coordinator.internal/history-bundle', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        fromCron: true,
        bundle: { ...storedBundle, checkedAt: storedBundle.checkedAt - 120, bundleSeq: 0 }
      })
    }));
    assert.equal(staleBundlePost.status, 409, 'Older history bundle must be rejected with 409');

    // 4. Scenario 1, 2, 4 & 8/9: 50 concurrent user requests across warm AND cold Isolates for USD & USDT -> 0 D1 history reads, 0 external fetches, 0 KV writes
    counts.reset();
    const fetchBeforeUsers = fetchStats.total;
    const allUserResponses = [];
    for (let round = 0; round < 2; round++) {
      if (round === 1) __resetWorkerStateForTests(); // Simulate cold Isolate start
      const batch = await Promise.all([
        ...['1H', '1D', '3D', '1W', '1M', '1Y'].flatMap((r) => [
          history(env, new URL(`https://darayi.example/api/history?id=usd&range=${r}`), { waitUntil() {} }),
          history(env, new URL(`https://darayi.example/api/history?id=usdt&range=${r}`), { waitUntil() {} }),
          history(env, new URL(`https://darayi.example/api/history?id=usd&range=${r}`), { waitUntil() {} }),
          history(env, new URL(`https://darayi.example/api/history?id=usdt&range=${r}`), { waitUntil() {} })
        ]),
        worker.fetch(new Request('https://darayi.example/api/prices'), env, { waitUntil() {} }),
        worker.fetch(new Request('https://darayi.example/api/sparks'), env, { waitUntil() {} })
      ]);
      allUserResponses.push(...batch);
    }
    assert.equal(allUserResponses.length, 52);
    for (const r of allUserResponses) assert.equal(r.status, 200);
    assert.equal(fetchStats.total, fetchBeforeUsers, '50+ user chart/price/spark requests must trigger 0 external fetches');
    assert.equal(counts.d1HistorySelects, 0, 'User chart requests must trigger 0 D1 history SELECTs');
    assert.equal(counts.d1HistoryRowsRead, 0, 'User chart requests must read 0 D1 history rows');
    assert.equal(counts.d1HistoryRowsWritten, 0, 'User chart requests must write 0 D1 history rows');
    assert.equal(counts.kvPuts, 0, 'Precomputed chart serving must perform 0 KV puts');
    const historyDoCalls = counts.doPaths.filter((p) => p.startsWith('/history'));
    assert.deepEqual(historyDoCalls, [], 'Cold Isolate precomputed chart reads should serve directly from global KV bundle without hitting DO history endpoints');

    // 5. Scenario 10: New live price + historical D1 point upsert -> bundleSeq increments and cold Isolate gets fresh point
    liveUsd = 93450;
    liveUsdt = 93600;
    await upsertD1HistoricalPoint(env, { id: 'usd', t: now - 300, price: 93300, src: 'nerkhara' });
    const cron3 = await runCron(env, { force: true });
    assert.ok(cron3.historyBundleSeq > cron2.historyBundleSeq, 'New data must increment historyBundleSeq');

    __resetWorkerStateForTests();
    const freshUsdRes = await history(env, new URL('https://darayi.example/api/history?id=usd&range=1D'), { waitUntil() {} });
    const freshUsdBody = await freshUsdRes.json();
    assert.ok(freshUsdBody.points.some((p) => p[1] === 93300 || p[1] === 93450), 'Cold Isolate must serve updated USD points after bundle update');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('worker-modules (Stage 4 Part B): Cross-Isolate single-flight crypto coalescing, cache clear/expiry recovery, outage preservation, DO/KV outage resilience, and Stages 1-3 compatibility', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const dbRaw = new DatabaseSync(':memory:');
  dbRaw.exec(schemaSql);

  const now = Math.floor(Date.now() / 1000);
  dbRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', now - 7200, 91000, 'nerkhara');
  dbRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', now - 3600, 91200, 'nerkhara');

  const { env, counts, kvMap, setFailDo, setFailKv } = createStage4InstrumentedEnv(dbRaw, {
    envOverrides: {
      ADMIN_EMAIL: 'admin@darayi.example',
      ADMIN_PASSWORD: 'StrongPassword123!',
      AUTH_SECRET: 'test-auth-secret-stage4-0001'
    }
  });

  // Seed live price snapshot via Cron
  let failUpstream = false;
  let kucoinKlineCalls = 0;
  let btcKlineGate = null;
  let btcKlineGateNotify = null;
  const origFetch = globalThis.fetch;

  globalThis.fetch = async (input) => {
    if (failUpstream) return new Response('{}', { status: 503 });
    const u = typeof input === 'string' ? input : input?.url || '';
    if (u === 'https://nerkhara.com/api/v1/latest.json') {
      const iso = new Date().toISOString();
      return new Response(JSON.stringify({
        stale: false,
        generated_utc: iso,
        items: [
          { id: 'usd', price: 91500, unit: 'IRT', updated_utc: iso },
          { id: 'usdt', price: 91700, unit: 'IRT', updated_utc: iso }
        ]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'https://api.kucoin.com/api/v1/market/allTickers') {
      return new Response(JSON.stringify({
        data: {
          time: Date.now(),
          ticker: [
            { symbol: 'BTC-USDT', last: '95500', changeRate: '0.02', volValue: '999999' },
            { symbol: 'ETH-USDT', last: '3250', changeRate: '0.01', volValue: '888888' }
          ]
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://api.kucoin.com/api/v1/market/candles?')) {
      kucoinKlineCalls++;
      const sym = new URL(u).searchParams.get('symbol') || 'BTC-USDT';
      if (sym === 'BTC-USDT' && btcKlineGate) {
        if (btcKlineGateNotify) btcKlineGateNotify();
        await btcKlineGate;
      }
      const base = sym === 'ETH-USDT' ? 3200 : 95000;
      const candles = [];
      for (let h = 14; h >= 1; h--) {
        candles.push([String(now - h * 3600), String(base), String(base + (14 - h) * 15)]);
      }
      return new Response(JSON.stringify({ data: candles }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://api.wallex.ir/v1/udf/history?')) {
      const res = new URL(u).searchParams.get('resolution') || '15';
      const step = res === '1' ? 120 : res === '15' ? 900 : res === '60' ? 14400 : 5 * 86400;
      const ptsT = [], ptsC = [];
      for (let h = 16; h >= 1; h--) {
        ptsT.push(now - h * step);
        ptsC.push(91400 + (16 - h) * 20);
      }
      return new Response(JSON.stringify({ s: 'ok', t: ptsT, c: ptsC }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    await runCron(env);
    kucoinKlineCalls = 0;

    // 1. Scenario 3: True concurrent multi-Isolate requests for btc:1D coalesce via DO into strictly 1 external fetch!
    __resetWorkerStateForTests();
    let releaseGate;
    btcKlineGate = new Promise((r) => { releaseGate = r; });
    const enteredFetch = new Promise((r) => { btcKlineGateNotify = r; });

    const isoAReq = history(env, new URL('https://darayi.example/api/history?id=btc&range=1D'), { waitUntil() {} });
    await enteredFetch;

    // Simulate a brand new Isolate B concurrently before Isolate A completes!
    __resetWorkerStateForTests();
    const isoBReqs = Promise.all(
      Array.from({ length: 15 }, () =>
        history(env, new URL('https://darayi.example/api/history?id=btc&range=1D'), { waitUntil() {} })
      )
    );
    await new Promise((r) => setTimeout(r, 15));
    btcKlineGate = null;
    btcKlineGateNotify = null;
    releaseGate();

    const [isoARes, isoBResList] = await Promise.all([isoAReq, isoBReqs]);
    assert.equal(isoARes.status, 200);
    const isoABody = await isoARes.json();
    assert.ok(isoABody.points.length >= 2);
    for (const res of isoBResList) {
      const b = await res.json();
      assert.deepEqual(b.points, isoABody.points, 'All users across concurrent Isolates must get identical coalesced chart');
    }
    assert.equal(kucoinKlineCalls, 1, '16 concurrent multi-Isolate users for btc:1D must trigger strictly 1 external exchange fetch');
    assert.ok(kvMap.has('hist_cache:v1:btc:1D'), 'Resolved crypto chart must populate shared KV cache');

    // Cold Isolate follow-up hits shared KV with 0 DO calls and 0 external fetches
    __resetWorkerStateForTests();
    counts.reset();
    const kvHitRes = await history(env, new URL('https://darayi.example/api/history?id=btc&range=1D'), { waitUntil() {} });
    assert.equal(kvHitRes.status, 200);
    assert.equal(kucoinKlineCalls, 1, 'Subsequent cold Isolate read must trigger 0 new external fetches');
    assert.equal(counts.doCalls, 0, 'Warm KV entry must serve cold Isolate with 0 DO calls');
    assert.equal(counts.d1HistorySelects, 0);

    // 2. Scenario 5 & 6: Expire cache + inject external upstream 503 -> preserves valid prior BTC points with stale metadata & cooldown!
    const origDateNow = Date.now;
    Date.now = () => origDateNow() + 90 * 1000; // Past 60s TTL for 1D
    try {
      failUpstream = true;
      __resetWorkerStateForTests();
      const staleBtcRes = await history(env, new URL('https://darayi.example/api/history?id=btc&range=1D'), { waitUntil() {} });
      const staleBtcBody = await staleBtcRes.json();
      assert.equal(staleBtcRes.status, 200);
      assert.equal(staleBtcBody.stale, true);
      assert.equal(staleBtcBody.cachedFallback, true);
      assert.ok(staleBtcBody.sourceError);
      assert.deepEqual(staleBtcBody.points, isoABody.points, 'Upstream failure MUST preserve prior valid chart points');

      // Also verify Cron bundle builder preserves previous valid USDT points on upstream outage!
      const failedCronBundle = await buildAndPersistServerHistoryBundle(env, {
        items: {
          usd: { price: 91500, unit: 'IRT', kind: 'domestic', src: 'nerkhara', t: now, sourceTimestamp: now },
          usdt: { price: 91700, unit: 'IRT', kind: 'crypto', src: 'wallex', t: now, sourceTimestamp: now }
        }
      }, now + 400, { force: true });
      assert.ok(failedCronBundle.assets.usdt['1D'].data.points.length >= 2, 'Outage during Cron must preserve previous valid USDT chart');
      assert.equal(failedCronBundle.assets.usdt['1D'].data.stale, true);
      assert.equal(failedCronBundle.assets.usdt['1D'].data.cachedFallback, true);

      // Heal upstream + verify expiry recovers cleanly
      failUpstream = false;
      Date.now = () => origDateNow() + 140 * 1000; // Past 30s failure cooldown
      __resetWorkerStateForTests();
      const recoveredBtcRes = await history(env, new URL('https://darayi.example/api/history?id=btc&range=1D'), { waitUntil() {} });
      const recoveredBtcBody = await recoveredBtcRes.json();
      assert.equal(recoveredBtcBody.stale || false, false, 'Expired chart should recover cleanly once upstream heals');
      assert.ok(recoveredBtcBody.points.length >= 2);
    } finally {
      Date.now = origDateNow;
      failUpstream = false;
    }

    // 3. Scenario 5b: Admin clear-cache removes bundle & per-chart shared caches, then clean rebuild
    const adminSess = await worker.fetch(new Request('https://darayi.example/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@darayi.example', password: 'StrongPassword123!' })
    }), env, { waitUntil() {} });
    const adminCookie = (adminSess.headers.get('set-cookie') || '').split(';')[0];
    const clearRes = await worker.fetch(new Request('https://darayi.example/api/admin/clear-cache', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        origin: 'https://darayi.example',
        'content-type': 'application/json'
      },
      body: '{}'
    }), env, { waitUntil() {} });
    assert.equal(clearRes.status, 200);
    assert.equal(kvMap.has('charts:bundle:v1'), false);
    assert.equal(kvMap.has('hist_cache:v1:btc:1D'), false);

    await runCron(env);
    assert.equal(kvMap.has('charts:bundle:v1'), true);

    // 4. Scenario 7: DO outage fallback + KV outage fallback + dual outage resilience (never 500!)
    __resetWorkerStateForTests();
    setFailDo(true);
    const kBeforeEth = kucoinKlineCalls;
    const [doOutUsd, doOutEthList] = await Promise.all([
      history(env, new URL('https://darayi.example/api/history?id=usd&range=1D'), { waitUntil() {} }),
      Promise.all([
        history(env, new URL('https://darayi.example/api/history?id=eth&range=1W'), { waitUntil() {} }),
        history(env, new URL('https://darayi.example/api/history?id=eth&range=1W'), { waitUntil() {} })
      ])
    ]);
    assert.equal(doOutUsd.status, 200);
    assert.ok((await doOutUsd.json()).points.length >= 2, 'DO outage must serve USD via KV bundle');
    assert.equal(doOutEthList[0].status, 200);
    assert.equal(doOutEthList[1].status, 200);
    assert.equal(kucoinKlineCalls - kBeforeEth, 1, 'DO outage must still coalesce concurrent requests locally inside Isolate');

    setFailDo(false);
    setFailKv(true);
    __resetWorkerStateForTests();
    const kvOutUsd = await history(env, new URL('https://darayi.example/api/history?id=usd&range=1D'), { waitUntil() {} });
    const kvOutUsdt = await history(env, new URL('https://darayi.example/api/history?id=usdt&range=1Y'), { waitUntil() {} });
    assert.equal(kvOutUsd.status, 200);
    assert.equal(kvOutUsdt.status, 200);
    assert.ok((await kvOutUsd.json()).points.length >= 2, 'KV outage must serve bundle via PriceCoordinator DO');
    assert.ok((await kvOutUsdt.json()).points.length >= 2);

    // Dual outage (DO & KV both fail) with warm Isolate L1 RAM -> still 200 OK
    setFailDo(true);
    const dualOutRes = await history(env, new URL('https://darayi.example/api/history?id=usd&range=1D'), { waitUntil() {} });
    assert.equal(dualOutRes.status, 200);
    assert.ok((await dualOutRes.json()).points.length >= 2);
    setFailDo(false);
    setFailKv(false);

    // 5. Scenario 11: Stage 2 sparks steady-state preserves 0 D1 history SELECTs alongside Stage 4
    counts.reset();
    await buildAndPersistServerSparks(env, {
      items: { usd: { price: 91500, unit: 'IRT', kind: 'domestic', src: 'nerkhara', t: now, sourceTimestamp: now } }
    }, now + 60, { skipSparksBackfill: true });
    assert.equal(counts.d1HistorySelects, 0, 'Stage 2 steady-state sparklines must preserve 0 D1 history SELECTs');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('worker-modules (Stage 5): admin overview/feeds honestly report f_nobitex_ws as unsupported/inactive and reject fake WS ping/toggle/add', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const { raw: db, DB } = createInstrumentedD1(schemaSql);
  const kvMap = new Map();
  const env = {
    DB,
    ADMIN_EMAIL: 'admin@darayi.example',
    ADMIN_PASSWORD: 'StrongPassword123!',
    AUTH_SECRET: 'stage5-worker-auth-secret',
    PRICES_KV: {
      async get(k, opts) {
        const v = kvMap.get(k);
        return v && opts?.type === 'json' ? JSON.parse(v) : v;
      },
      async put(k, v) { kvMap.set(k, typeof v === 'string' ? v : JSON.stringify(v)); },
      async delete(k) { kvMap.delete(k); }
    }
  };
  await ensureDatabaseMigrations(env, { force: true });

  // Seed legacy persisted D1 system_feeds with fake active Nobitex WS metadata
  const now = Math.floor(Date.now() / 1000);
  db.prepare('INSERT INTO kv (k, v, updated_at) VALUES (?, ?, ?)').run(
    'system_feeds',
    JSON.stringify([
      {
        id: 'f_nobitex_ws',
        name: 'Nobitex USDT/IRT WebSocket',
        url: 'wss://ws.nobitex.ir/connection/websocket',
        type: 'tether',
        status: 'active',
        pingMs: 24,
        reliability: '99.9%',
        priority: 9
      }
    ]),
    now
  );

  const loginRes = await worker.fetch(
    new Request('https://darayi.example/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@darayi.example', password: 'StrongPassword123!' })
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(loginRes.status, 200);
  const adminCookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  const authHeaders = {
    cookie: adminCookie,
    origin: 'https://darayi.example',
    'content-type': 'application/json'
  };

  // 1. Overview & Feeds list normalize persisted D1 f_nobitex_ws into honest inactive/unsupported state
  const ovRes = await worker.fetch(new Request('https://darayi.example/api/admin/overview', { headers: authHeaders }), env, { waitUntil() {} });
  assert.equal(ovRes.status, 200);
  const ovJson = await ovRes.json();
  const ovWs = ovJson.feeds.find((f) => f.id === 'f_nobitex_ws');
  assert.ok(ovWs);
  assert.equal(ovWs.active, false);
  assert.equal(ovWs.status, 'inactive');
  assert.equal(ovWs.supported, false);
  assert.equal(ovWs.pingMs, null);
  assert.equal(ovWs.reliability, 'غیرفعال');
  assert.equal(ovWs.protocol, 'websocket');

  const feedsRes = await worker.fetch(new Request('https://darayi.example/api/admin/feeds', { headers: authHeaders }), env, { waitUntil() {} });
  assert.equal(feedsRes.status, 200);
  const feedsJson = await feedsRes.json();
  const listWs = feedsJson.feeds.find((f) => f.id === 'f_nobitex_ws');
  assert.equal(listWs.active, false);
  assert.equal(listWs.supported, false);
  assert.equal(listWs.pingMs, null);

  // 2. /test on f_nobitex_ws must NOT fake-probe https://ws.nobitex.ir/
  let fetchCalled = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetchCalled++;
    return new Response('ok', { status: 200 });
  };
  try {
    const pingWsRes = await worker.fetch(
      new Request('https://darayi.example/api/admin/feeds/f_nobitex_ws/test', {
        method: 'POST',
        headers: authHeaders,
        body: '{}'
      }),
      env,
      { waitUntil() {} }
    );
    assert.equal(pingWsRes.status, 200);
    const pingWsJson = await pingWsRes.json();
    assert.equal(fetchCalled, 0, 'Testing unsupported WS feed must trigger zero external HTTP requests');
    assert.equal(pingWsJson.ok, false);
    assert.equal(pingWsJson.unsupported, true);
    assert.equal(pingWsJson.pingMs, null);
    assert.equal(pingWsJson.httpStatus, 0);
  } finally {
    globalThis.fetch = origFetch;
  }

  // 3. Toggle and adding new WebSocket feed are rejected honestly
  const toggleWsRes = await worker.fetch(
    new Request('https://darayi.example/api/admin/feeds/f_nobitex_ws/toggle', {
      method: 'POST',
      headers: authHeaders,
      body: '{}'
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(toggleWsRes.status, 400);

  const addWsRes = await worker.fetch(
    new Request('https://darayi.example/api/admin/feeds/add', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'Bitpin WS', url: 'wss://ws.bitpin.ir/connection/websocket', type: 'websocket' })
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(addWsRes.status, 400);
});

