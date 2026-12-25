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

import { sha256, sha256Hex, b64u, createSignedOAuthState, verifySignedOAuthState } from '../src/shared/security/index.js';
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

  // Seed permanent daily points from 450d and 250d ago (simulating post-3Y & post-1Y daily archive without raw/hourly)
  db.prepare(
    'INSERT INTO price_history_daily (asset_id, day_ts, price, open_price, high_price, low_price, samples, src, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('usd', baseDay - 450 * 86400, 74000, 73800, 74200, 73700, 8, 'nerkhara', now);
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
    assert.ok(body1M.points.length >= 6, `1M fallback must recover 8h-resampled hourly D1 summaries after raw >7d cleanup, got ${body1M.points.length}`);
    assert.equal(body1M.source, 'd1_hourly');
    assert.equal(body1M.resolution, '8h');
    assert.equal(body1M.dataStatus, 'archived');

    const res1Y = await history(histEnv, new URL('https://darayi.example/api/history?id=usd&range=1Y'));
    const body1Y = await res1Y.json();
    assert.ok(body1Y.points.length >= 4, `1Y fallback must recover daily permanent D1 summaries, got ${body1Y.points.length}`);
    assert.equal(body1Y.source, 'd1_daily');
    assert.equal(body1Y.resolution, '1d');
    assert.equal(body1Y.points[0][1], 79500, '250-day-old permanent daily point must appear in 1Y fallback');

    const res3Y = await history(histEnv, new URL('https://darayi.example/api/history?id=usd&range=3Y'));
    const body3Y = await res3Y.json();
    assert.ok(body3Y.points.length >= 2, `3Y fallback must recover 3d-resampled permanent daily D1 summaries, got ${body3Y.points.length}`);
    assert.equal(body3Y.source, 'd1_daily');
    assert.equal(body3Y.resolution, '3d');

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

  // Seed rich 3-tier USD history in D1 spanning >400d so all multi-day ranges (including 1M and 3Y) satisfy coverage with 0 external archive fetches
  for (let d = 450; d >= 2; d -= 5) {
    dbRaw.prepare(
      'INSERT INTO price_history_daily (asset_id, day_ts, price, open_price, high_price, low_price, samples, src, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run('usd', baseDay - d * 86400, 78000 + (450 - d) * 30, 77900, 78200, 77800, 6, 'nerkhara', now);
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
      const ptsT = [], ptsC = [];
      if (res === '1D') {
        for (let d = 450; d >= 40; d -= 20) {
          ptsT.push(now - d * 86400);
          ptsC.push(84000 + (450 - d) * 18);
        }
        for (let d = 30; d >= 2; d -= 2) {
          ptsT.push(now - d * 86400);
          ptsC.push(91200 + (30 - d) * 30);
        }
      } else {
        const step = res === '1' ? 120 : res === '15' ? 900 : 14400;
        const count = res === '60' ? 30 : 18;
        for (let i = count; i >= 1; i--) {
          ptsT.push(now - i * step);
          ptsC.push(91800 + (count - i) * 20);
        }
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
      for (const r of ['1H', '1D', '3D', '1W', '1M', '1Y', '3Y']) {
        assert.ok(storedBundle.assets[aid]?.[r]?.data?.points?.length >= 2, `Missing precomputed ${aid}:${r}`);
      }
    }
    assert.equal(storedBundle.assets.usd['3D'].data.resolution, '1h');
    assert.equal(storedBundle.assets.usd['3Y'].data.resolution, '3d');
    assert.equal(storedBundle.assets.usdt['3D'].data.resolution, '1h');
    assert.equal(storedBundle.assets.usdt['1W'].data.resolution, '4h');
    assert.equal(storedBundle.assets.usdt['1M'].data.resolution, '8h');
    assert.equal(storedBundle.assets.usdt['1Y'].data.resolution, '1d');
    assert.equal(storedBundle.assets.usdt['3Y'].data.resolution, '3d');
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
    Date.now = () => origDateNow() + 320 * 1000; // Past 300s storefront TTL for 1D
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
      Date.now = () => origDateNow() + 370 * 1000; // Past 30s failure cooldown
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

  // 1. Overview & Feeds list expose f_nobitex_ws as supported domestic USDT WebSocket
  const ovRes = await worker.fetch(new Request('https://darayi.example/api/admin/overview', { headers: authHeaders }), env, { waitUntil() {} });
  assert.equal(ovRes.status, 200);
  const ovJson = await ovRes.json();
  const ovWs = ovJson.feeds.find((f) => f.id === 'f_nobitex_ws');
  assert.ok(ovWs);
  assert.equal(ovWs.active, true);
  assert.equal(ovWs.status, 'active');
  assert.equal(ovWs.supported, true);
  assert.equal(ovWs.protocol, 'wss');

  const feedsRes = await worker.fetch(new Request('https://darayi.example/api/admin/feeds', { headers: authHeaders }), env, { waitUntil() {} });
  assert.equal(feedsRes.status, 200);
  const feedsJson = await feedsRes.json();
  const listWs = feedsJson.feeds.find((f) => f.id === 'f_nobitex_ws');
  assert.equal(listWs.active, true);
  assert.equal(listWs.supported, true);

  // 2. Toggle on f_nobitex_ws succeeds cleanly (OFF then back ON)
  const toggleWsOffRes = await worker.fetch(
    new Request('https://darayi.example/api/admin/feeds/f_nobitex_ws/toggle', {
      method: 'POST',
      headers: authHeaders,
      body: '{}'
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(toggleWsOffRes.status, 200);
  const offJson = await toggleWsOffRes.json();
  assert.equal(offJson.feeds.find((f) => f.id === 'f_nobitex_ws').active, false);

  const toggleWsOnRes = await worker.fetch(
    new Request('https://darayi.example/api/admin/feeds/f_nobitex_ws/toggle', {
      method: 'POST',
      headers: authHeaders,
      body: '{}'
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(toggleWsOnRes.status, 200);
  const onJson = await toggleWsOnRes.json();
  assert.equal(onJson.feeds.find((f) => f.id === 'f_nobitex_ws').active, true);

  // 3. Adding arbitrary unsupported WebSocket feed is still rejected honestly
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

test('worker-modules (Fix A): clear-cache stays strictly within Cache API/KV subrequest caps, invalidates old entries via cacheVersion, handles repeated clears, and reports partial failures honestly', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const { raw: db, DB } = createInstrumentedD1(schemaSql);
  const now = Math.floor(Date.now() / 1000);

  const kvMap = new Map();
  let kvDeleteCalls = 0;
  let kvPutCalls = 0;
  let kvListCalls = 0;
  let failKvDeleteKey = null;
  let failKvVersionPut = false;

  // Seed 60 per-asset history entries (> 50!) + canonical snapshots to test large invalidation list
  kvMap.set('prices:snapshot:v1', JSON.stringify({ version: 1, cacheVersion: 0, snapshotId: 'snap_old', updatedAt: now, checkedAt: now, items: { usd: { price: 90000, unit: 'IRT' } } }));
  kvMap.set('sparks:snapshot:v1', JSON.stringify({ version: 1, cacheVersion: 0, snapshotId: 'sp_old', updatedAt: now, checkedAt: now, sparks: { usd: { r: '1D', p: [[now - 60, 90000], [now, 90100]] } } }));
  kvMap.set('charts:bundle:v1', JSON.stringify({ version: 1, cacheVersion: 0, bundleId: 'hb_old', updatedAt: now, checkedAt: now, assets: { usd: { '1D': { cachedAt: now, data: { id: 'usd', range: '1D', points: [[now - 60, 90000], [now, 90100]] } } } } }));
  for (let i = 0; i < 60; i++) {
    kvMap.set(`hist_cache:v1:coin${i}:1D`, JSON.stringify({
      at: now,
      sig: `sig_${i}`,
      cacheVersion: 0,
      payload: { id: `coin${i}`, range: '1D', currency: 'USDT', points: [[now - 60, 100 + i], [now, 101 + i]] }
    }));
  }

  const doStorageMap = new Map();
  let failDoClear = false;
  let doInstance = null;
  const doState = {
    storage: {
      async get(k) { return doStorageMap.get(k); },
      async put(k, v) {
        if (failDoClear && k === 'cache:version:v1') throw new Error('do_storage_write_failed');
        doStorageMap.set(k, v);
      },
      async delete(k) {
        if (failDoClear && k === 'prices:snapshot:v1') throw new Error('do_delete_failed');
        return doStorageMap.delete(k);
      },
      async list({ prefix = '' } = {}) {
        const m = new Map();
        for (const [k, v] of doStorageMap.entries()) {
          if (k.startsWith(prefix)) m.set(k, v);
        }
        return m;
      }
    }
  };

  const env = {
    DB,
    ADMIN_EMAIL: 'admin@darayi.example',
    ADMIN_PASSWORD: 'StrongPassword123!',
    AUTH_SECRET: 'fix-a-clear-cache-secret-key-32-chars!',
    PRICES_KV: {
      async get(k, opts) {
        const raw = kvMap.get(k);
        if (raw === undefined) return null;
        return opts?.type === 'json' ? JSON.parse(raw) : raw;
      },
      async put(k, v) {
        kvPutCalls++;
        if (failKvVersionPut && k === 'cache:version:v1') throw new Error('kv_quota_exceeded');
        kvMap.set(k, v);
      },
      async delete(k) {
        kvDeleteCalls++;
        if (failKvDeleteKey && k === failKvDeleteKey) throw new Error(`kv_delete_failed:${k}`);
        kvMap.delete(k);
      },
      async list({ prefix = '', limit = 1000 } = {}) {
        kvListCalls++;
        const keys = [];
        for (const k of kvMap.keys()) {
          if (k.startsWith(prefix)) {
            keys.push({ name: k });
            if (keys.length >= limit) break;
          }
        }
        return { keys, list_complete: keys.length < limit };
      }
    },
    PRICE_COORDINATOR: {
      idFromName(name) { return name; },
      get() {
        if (!doInstance) doInstance = new PriceCoordinator(doState, env);
        return { fetch: (req) => doInstance.fetch(typeof req === 'string' ? new Request(req) : req) };
      }
    }
  };

  await ensureDatabaseMigrations(env, { force: true });

  const loginRes = await worker.fetch(new Request('https://darayi.example/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'admin@darayi.example', password: 'StrongPassword123!' })
  }), env, { waitUntil() {} });
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  const authHeaders = { cookie, origin: 'https://darayi.example', 'content-type': 'application/json' };

  // Mock caches.default with 100 old history entries + prices/sparks entries
  const edgeStore = new Map();
  let edgeDeleteCalls = 0;
  let failEdgeDelete = false;
  edgeStore.set('https://edge.darayi.local/api/prices', new Response(JSON.stringify({ ok: true, items: { usd: { price: 90000 } } }), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'x-darayi-cached-at': String(now),
      'x-darayi-cache-ver': '0',
      'x-darayi-snapshot-at': String(now),
      'x-darayi-snapshot-status': 'fresh'
    }
  }));
  edgeStore.set('https://edge.darayi.local/api/history?id=coin55&range=1D&v=0', new Response(JSON.stringify({
    id: 'coin55', range: '1D', points: [[now - 60, 155], [now, 156]]
  }), {
    status: 200,
    headers: { 'content-type': 'application/json', 'x-darayi-cached-at': String(now), 'x-darayi-cache-ver': '0' }
  }));

  const origCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      async match(k) {
        const hit = edgeStore.get(String(k));
        return hit ? hit.clone() : undefined;
      },
      async put(k, res) { edgeStore.set(String(k), res.clone()); },
      async delete(k) {
        edgeDeleteCalls++;
        if (failEdgeDelete && String(k).includes('/api/prices')) throw new Error('edge_cache_delete_failed');
        return edgeStore.delete(String(k));
      }
    }
  };

  try {
    // 1. Complete success on large cache list -> strictly <= 50 Cache API calls (in fact 2!) & bounded KV ops
    const res1 = await worker.fetch(new Request('https://darayi.example/api/admin/clear-cache', {
      method: 'POST', headers: authHeaders, body: '{}'
    }), env, { waitUntil() {} });
    assert.equal(res1.status, 200);
    const body1 = await res1.json();
    assert.equal(body1.ok, true);
    assert.equal(body1.partialFailure, false);
    assert.equal(body1.cacheVersion, 1);
    assert.equal(edgeDeleteCalls, 2, 'clear-cache must only issue 2 Edge Cache deletes (never 218!)');
    assert.ok(kvDeleteCalls <= 25, `Expected bounded KV deletes <= 25, got ${kvDeleteCalls}`);
    assert.equal(kvPutCalls, 1, 'Expected exactly 1 KV put for cache:version:v1');
    assert.equal(kvListCalls, 1);

    // 2. Old KV entry beyond physical delete cap (coin55 with cacheVersion: 0) AND old Edge Cache entry (v=0) must NOT be served as current, even after cold Isolate restart!
    assert.ok(kvMap.has('hist_cache:v1:coin55:1D'), 'coin55 remains physically in KV beyond cap=20');
    __resetWorkerStateForTests();
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('{}', { status: 503 });
    try {
      const coin55Res = await history(env, new URL('https://darayi.example/api/history?id=coin55&range=1D'), { waitUntil() {} });
      const coin55Body = await coin55Res.json();
      assert.equal(coin55Body.points.length, 0, 'Old version=0 KV & Edge entries must be rejected after cacheVersion bump to 1');
    } finally {
      globalThis.fetch = origFetch;
    }

    // 3. Repeated invalidation bumps cacheVersion monotonically (1 -> 2 -> 3)
    const res2 = await worker.fetch(new Request('https://darayi.example/api/admin/clear-cache', {
      method: 'POST', headers: authHeaders, body: '{}'
    }), env, { waitUntil() {} });
    assert.equal(res2.status, 200);
    assert.equal((await res2.json()).cacheVersion, 2);

    const res3 = await worker.fetch(new Request('https://darayi.example/api/admin/clear-cache', {
      method: 'POST', headers: authHeaders, body: '{}'
    }), env, { waitUntil() {} });
    assert.equal(res3.status, 200);
    assert.equal((await res3.json()).cacheVersion, 3);

    // 4. Partial deletion failure (Edge Cache delete failure) -> must NOT return ok:true!
    failEdgeDelete = true;
    const edgeFailRes = await worker.fetch(new Request('https://darayi.example/api/admin/clear-cache', {
      method: 'POST', headers: authHeaders, body: '{}'
    }), env, { waitUntil() {} });
    assert.equal(edgeFailRes.status, 500);
    const edgeFailBody = await edgeFailRes.json();
    assert.equal(edgeFailBody.ok, false);
    assert.equal(edgeFailBody.partialFailure, true);
    assert.equal(edgeFailBody.details.edgeCache.failed, 1);
    failEdgeDelete = false;

    // 5. Partial failure on KV delete / KV version put -> must NOT return ok:true!
    failKvDeleteKey = 'prices:snapshot:v1';
    const kvFailRes = await worker.fetch(new Request('https://darayi.example/api/admin/clear-cache', {
      method: 'POST', headers: authHeaders, body: '{}'
    }), env, { waitUntil() {} });
    assert.equal(kvFailRes.status, 500);
    const kvFailBody = await kvFailRes.json();
    assert.equal(kvFailBody.ok, false);
    assert.equal(kvFailBody.partialFailure, true);
    assert.ok(kvFailBody.details.kv.failed >= 1);
    failKvDeleteKey = null;

    // 6. Partial failure on DO /clear -> must NOT return ok:true!
    failDoClear = true;
    const doFailRes = await worker.fetch(new Request('https://darayi.example/api/admin/clear-cache', {
      method: 'POST', headers: authHeaders, body: '{}'
    }), env, { waitUntil() {} });
    assert.equal(doFailRes.status, 500);
    const doFailBody = await doFailRes.json();
    assert.equal(doFailBody.ok, false);
    assert.equal(doFailBody.partialFailure, true);
    assert.equal(doFailBody.details.coordinator.ok, false);
    failDoClear = false;
  } finally {
    globalThis.caches = origCaches;
  }
});

test('worker-modules (Fix B): KV write budget prevents redundant writes for unchanged snapshots, enforces DO-aware cadences across repeated Crons and cold starts, and records categorized metrics', async () => {
  __resetWorkerStateForTests();
  const { getKvMetrics, resetKvMetrics } = await import('../src/worker.js');
  const { writePricesKvSnapshot, writeSparksKvSnapshot } = await import('../src/worker/market/snapshots.js');
  const { writeSharedHistoryCacheKv } = await import('../src/worker/market/history.js');

  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const dbRaw = new DatabaseSync(':memory:');
  dbRaw.exec(schemaSql);
  const { env, counts, kvMap } = createStage4InstrumentedEnv(dbRaw);

  const origDateNow = Date.now;
  let fakeNowMs = Math.floor(Date.now() / 1000) * 1000;
  let sourceUpdatedMs = fakeNowMs;
  Date.now = () => fakeNowMs;

  let liveUsd = 91000;
  let liveUsdt = 91200;
  let liveBtc = 95000;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const u = String(input);
    const srcSec = Math.floor(sourceUpdatedMs / 1000);
    const iso = new Date(sourceUpdatedMs).toISOString();
    if (u.includes('nerkhara.com/api/v1/latest')) {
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
      return new Response(JSON.stringify({
        data: { time: sourceUpdatedMs, ticker: [{ symbol: 'BTC-USDT', last: String(liveBtc), changeRate: '0.01', volValue: '500000' }] }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://api.kucoin.com/api/v1/market/candles?')) {
      return new Response(JSON.stringify({
        data: [
          [String(srcSec - 7200), String(liveBtc - 50), String(liveBtc - 20)],
          [String(srcSec - 3600), String(liveBtc - 20), String(liveBtc)]
        ]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://api.wallex.ir/v1/udf/history?')) {
      return new Response(JSON.stringify({
        s: 'ok',
        t: [srcSec - 3600, srcSec - 1800, srcSec - 600],
        c: [liveUsdt - 40, liveUsdt - 20, liveUsdt]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    // 1. Initial Cron populates prices, sparks, and bundle in KV (3 puts)
    resetKvMetrics();
    counts.reset();
    await runCron(env);
    assert.equal(counts.kvPuts, 3, 'Initial cold Cron should write prices, sparks, and history bundle once each');
    const m1 = getKvMetrics();
    assert.equal(m1.scope, 'isolate_local');
    assert.equal(m1.persistent, false);
    assert.equal(m1.resetsOnColdStart, true);
    assert.equal(m1.globalDailyUsageTracked, false);
    assert.ok(m1.startedAt > 0);
    assert.equal(m1.puts.pricesSnapshot, 1);
    assert.equal(m1.puts.sparksSnapshot, 1);
    assert.equal(m1.puts.historyBundle, 1);

    // 2. Simulated COLD START + truly unchanged upstream prices/timestamps 5 minutes later -> 0 KV puts!
    fakeNowMs += 300 * 1000;
    __resetWorkerStateForTests();
    counts.reset();
    await runCron(env);
    assert.equal(counts.kvPuts, 0, 'Cold-start Cron with unchanged prices/sparks/bundle must write 0 times to KV');
    const m2 = getKvMetrics();
    assert.ok(m2.skipped.total >= 1, 'Expected skipped KV counter to increment');

    // 3. Simulated COLD START + CHANGED prices at +10m (+600s): historyBundle (600s) & sparks (280s) write, prices (900s) is throttled!
    fakeNowMs += 300 * 1000;
    sourceUpdatedMs = fakeNowMs;
    liveUsd = 91500;
    liveUsdt = 91650;
    liveBtc = 95500;
    __resetWorkerStateForTests();
    counts.reset();
    await runCron(env);
    assert.equal(counts.kvPuts, 2, 'At +10m with DO active, historyBundle (600s) and sparks (280s) write while prices (900s) stays throttled');
    const m3 = getKvMetrics();
    assert.equal(m3.puts.historyBundle, 1);
    assert.equal(m3.puts.sparksSnapshot, 1);
    assert.equal(m3.puts.pricesSnapshot, 0);
    assert.ok(m3.skipped.throttled >= 1, 'Prices should be throttled cleanly at +10m');

    // 4. Advance to +15m (+900s) with changed prices + cold start -> prices & sparks write, bundle throttled (only 5m since +10m write)
    fakeNowMs += 300 * 1000;
    sourceUpdatedMs = fakeNowMs;
    liveUsd = 91900;
    liveUsdt = 92050;
    liveBtc = 96000;
    __resetWorkerStateForTests();
    counts.reset();
    await runCron(env);
    assert.equal(counts.kvPuts, 2, 'At +15m with DO active, prices & sparks write while bundle is throttled until +20m');

    // 5. Simulate 12 consecutive 5-minute Crons (1 full hour) with changing prices AND cold start every single tick:
    // Max KV puts in 1 hour with DO: prices <= 4, bundle <= 6, sparks <= 12 => <= 22/hr (<= 528/day, well below 1000/day Free limit!)
    let hourlyKvPuts = 0;
    for (let step = 1; step <= 12; step++) {
      fakeNowMs += 300 * 1000;
      sourceUpdatedMs = fakeNowMs;
      liveUsd += 10;
      liveUsdt += 10;
      liveBtc += 25;
      __resetWorkerStateForTests();
      counts.reset();
      await runCron(env);
      hourlyKvPuts += counts.kvPuts;
    }
    assert.ok(
      hourlyKvPuts <= 22,
      `12 cold-start changing Crons (1 hour) must stay <= 22 KV puts (projected <= 528/day), got ${hourlyKvPuts}`
    );

    // 6. Per-asset shared history KV cache: cold start with unchanged/recent chart must NOT rewrite KV
    const nowSec = Math.floor(fakeNowMs / 1000);
    const chartPayload = { id: 'eth', range: '1D', currency: 'USDT', points: [[nowSec - 3600, 3100], [nowSec, 3150]] };
    __resetWorkerStateForTests();
    const firstWrite = await writeSharedHistoryCacheKv(env, 'eth', '1D', chartPayload, nowSec);
    assert.equal(firstWrite, true);
    assert.ok(kvMap.has('hist_cache:v1:eth:1D'));

    // Cold Isolate 5 minutes later with identical chart -> 0 KV puts
    __resetWorkerStateForTests();
    const secondWrite = await writeSharedHistoryCacheKv(env, 'eth', '1D', chartPayload, nowSec + 300);
    assert.equal(secondWrite, false, 'Cold Isolate must not rewrite unchanged hist_cache:v1:* entry');
    assert.equal(getKvMetrics().skipped.unchanged, 1);

    // Cold Isolate 5 minutes later with changed chart -> still throttled (< 900s with DO)
    const changedChart = { id: 'eth', range: '1D', currency: 'USDT', points: [[nowSec - 3600, 3100], [nowSec + 300, 3200]] };
    __resetWorkerStateForTests();
    const thirdWrite = await writeSharedHistoryCacheKv(env, 'eth', '1D', changedChart, nowSec + 300);
    assert.equal(thirdWrite, false, 'Cold Isolate must respect 900s per-chart KV write throttle');
    assert.equal(getKvMetrics().skipped.throttled, 1);

    // Unchanged direct writePricesKvSnapshot / writeSparksKvSnapshot after cold start must also skip
    __resetWorkerStateForTests();
    const existingPriceSnap = JSON.parse(kvMap.get('prices:snapshot:v1'));
    const skippedPrice = await writePricesKvSnapshot(env, existingPriceSnap, true);
    assert.equal(skippedPrice, false, 'Unchanged price snapshot must skip KV write even after cold start');
    const existingSparksSnap = JSON.parse(kvMap.get('sparks:snapshot:v1'));
    const skippedSparks = await writeSparksKvSnapshot(env, existingSparksSnap, true);
    assert.equal(skippedSparks, false, 'Unchanged sparks snapshot must skip KV write even after cold start');
  } finally {
    Date.now = origDateNow;
    globalThis.fetch = origFetch;
  }
});

test('worker-modules (Fix B follow-up): static unchanged data does not rewrite KV after 30 minutes when DO is active, refreshes bundle before 24h TTL, and exposes honest isolate-local metrics', async () => {
  __resetWorkerStateForTests();
  const { getKvMetrics, resetKvMetrics } = await import('../src/worker.js');
  const { writePricesKvSnapshot, writeSparksKvSnapshot } = await import('../src/worker/market/snapshots.js');
  const { writeHistoryBundleKv } = await import('../src/worker/market/history.js');

  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const dbRaw = new DatabaseSync(':memory:');
  dbRaw.exec(schemaSql);
  const { env, counts, kvMap } = createStage4InstrumentedEnv(dbRaw);

  const origDateNow = Date.now;
  let fakeNowMs = Date.parse('2026-12-09T09:00:00.000Z');
  let sourceUpdatedMs = fakeNowMs;
  Date.now = () => fakeNowMs;

  let liveUsd = 91000;
  let liveUsdt = 91200;
  let liveBtc = 95000;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const u = String(input);
    const srcSec = Math.floor(sourceUpdatedMs / 1000);
    const iso = new Date(sourceUpdatedMs).toISOString();
    if (u.includes('nerkhara.com/api/v1/latest')) {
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
      return new Response(JSON.stringify({
        data: { time: sourceUpdatedMs, ticker: [{ symbol: 'BTC-USDT', last: String(liveBtc), changeRate: '0.01', volValue: '500000' }] }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://api.kucoin.com/api/v1/market/candles?')) {
      return new Response(JSON.stringify({
        data: [
          [String(srcSec - 7200), String(liveBtc - 50), String(liveBtc - 20)],
          [String(srcSec - 3600), String(liveBtc - 20), String(liveBtc)]
        ]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://api.wallex.ir/v1/udf/history?')) {
      const res = new URL(u).searchParams.get('resolution') || '1';
      const step = res === '60' ? 3600 : res === '1D' ? 86400 : 300;
      return new Response(JSON.stringify({
        s: 'ok',
        t: [srcSec - 3 * step, srcSec - 2 * step, srcSec - step],
        c: [liveUsdt - 40, liveUsdt - 20, liveUsdt]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    // 1. Cold start initial Cron writes all 3 KV entries
    resetKvMetrics();
    counts.reset();
    await runCron(env);
    assert.equal(counts.kvPuts, 3);
    const mInit = getKvMetrics();
    assert.equal(mInit.scope, 'isolate_local');
    assert.equal(mInit.persistent, false);
    assert.equal(mInit.resetsOnColdStart, true);
    assert.equal(mInit.globalDailyUsageTracked, false);

    // 2. Advance +35 minutes (+2100s > old 1800s TTL) with completely unchanged upstream prices & cold start -> 0 KV puts!
    fakeNowMs += 2100 * 1000;
    __resetWorkerStateForTests();
    counts.reset();
    await runCron(env);
    assert.equal(counts.kvPuts, 0, 'Unchanged data after 35 minutes must NOT rewrite prices, sparks, or historyBundle to KV when DO is active');
    const m35 = getKvMetrics();
    assert.equal(m35.puts.total, 0, 'Isolate-local metrics must reflect 0 puts after cold start');
    assert.ok(m35.skipped.unchanged >= 2, 'Expected both pricesSnapshot and historyBundle unchanged skips');

    // Direct unchanged sparks snapshot write after 35 minutes must also be skipped when DO is active
    const savedSparks = JSON.parse(kvMap.get('sparks:snapshot:v1'));
    const sparksWrite35 = await writeSparksKvSnapshot(env, savedSparks, true);
    assert.equal(sparksWrite35, false, 'Unchanged sparks snapshot after 35 minutes must skip KV write when DO is active');

    // 3. Advance to +2 hours (+7200s total) with identical unchanged bundle/prices/sparks & cold start -> STILL 0 KV puts!
    fakeNowMs += 5100 * 1000;
    __resetWorkerStateForTests();
    counts.reset();
    const savedPrices = JSON.parse(kvMap.get('prices:snapshot:v1'));
    const savedBundle = JSON.parse(kvMap.get('charts:bundle:v1'));
    assert.equal(await writePricesKvSnapshot(env, savedPrices, true), false, 'Unchanged prices must skip KV at +2h with DO');
    assert.equal(await writeSparksKvSnapshot(env, savedSparks, true), false, 'Unchanged sparks must skip KV at +2h with DO');
    const bundleAt2h = await writeHistoryBundleKv(env, savedBundle, true);
    assert.equal(bundleAt2h.written, false, 'Unchanged historyBundle must skip KV at +2h with DO');
    assert.equal(bundleAt2h.skipped, 'unchanged');
    assert.equal(counts.kvPuts, 0);

    // 4. Advance to +6h + 5m (+21900s total) with identical unchanged data & cold start ->
    //    historyBundle refreshes (6h keepalive well before 24h KV expirationTtl), while non-expiring prices & sparks stay 0 puts!
    fakeNowMs += 14700 * 1000;
    __resetWorkerStateForTests();
    counts.reset();
    assert.equal(await writePricesKvSnapshot(env, savedPrices, true), false, 'Non-expiring unchanged prices still skip KV at +6h5m with DO');
    assert.equal(await writeSparksKvSnapshot(env, savedSparks, true), false, 'Non-expiring unchanged sparks still skip KV at +6h5m with DO');
    const bundleAt6h = await writeHistoryBundleKv(env, savedBundle, true);
    assert.equal(bundleAt6h.written, true, 'historyBundle must refresh at +6h5m so its 24h KV expirationTtl never lapses');
    assert.equal(counts.kvPuts, 1);
    assert.equal(getKvMetrics().puts.historyBundle, 1);
    assert.equal(getKvMetrics().puts.pricesSnapshot, 0);
    assert.equal(getKvMetrics().puts.sparksSnapshot, 0);

    // 5. Real price change right after static period -> immediately updates prices, sparks, and bundle in KV (no staleness!)
    fakeNowMs += 900 * 1000;
    sourceUpdatedMs = fakeNowMs;
    liveUsd = 92800;
    liveUsdt = 93000;
    liveBtc = 97500;
    __resetWorkerStateForTests();
    counts.reset();
    await runCron(env);
    assert.equal(counts.kvPuts, 3, 'Real price change after static period must update prices, sparks, and historyBundle in KV');
  } finally {
    Date.now = origDateNow;
    globalThis.fetch = origFetch;
  }
});

test('worker-modules (Fix C): dirtySince stays coordinated across sparks and prepared charts under changed/unchanged/failure/concurrent runs', async () => {
  __resetWorkerStateForTests();
  const { upsertD1HistoricalPoint, getDirtySparksSinceMap } = await import('../src/worker/market/d1-history.js');
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const dbRaw = new DatabaseSync(':memory:');
  dbRaw.exec(schemaSql);
  const { env, doStore } = createStage4InstrumentedEnv(dbRaw);

  const origDateNow = Date.now;
  const origFetch = globalThis.fetch;
  const baseSec = Math.floor(Date.now() / 1000);
  let fakeNowMs = baseSec * 1000;
  Date.now = () => fakeNowMs;

  let usdLive = 91000;
  let eurLive = 99000;
  let usdtLive = 91200;
  let sourceUpdatedMs = fakeNowMs;

  // Seed 5 days of USD and 1 day of EUR history so both 1D and 1W/3D charts exist cleanly
  const seedRaw = (id, t, price, src) => {
    dbRaw.exec(`INSERT OR REPLACE INTO price_history_v2 (asset_id, t, price, src) VALUES ('${id}', ${t}, ${price}, '${src}')`);
  };
  for (let d = 5; d >= 1; d--) {
    seedRaw('usd', baseSec - d * 86400, 88000 + (5 - d) * 400, 'nerkhara');
  }
  for (let h = 12; h >= 1; h--) {
    seedRaw('usd', baseSec - h * 3600, 90000 + (12 - h) * 80, 'nerkhara');
    seedRaw('eur', baseSec - h * 3600, 98000 + (12 - h) * 80, 'nerkhara');
    seedRaw('usdt', baseSec - h * 3600, 90200 + (12 - h) * 80, 'nerkhara');
  }

  let d1DeltaReads = 0;
  const origPrepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = (sql) => {
    const stmt = origPrepare(sql);
    const origAll = stmt.all.bind(stmt);
    stmt.all = async (...args) => {
      if (/FROM\s+price_history_v2\s+WHERE\s+asset_id\s+IN/i.test(sql)) {
        d1DeltaReads++;
      }
      return origAll(...args);
    };
    return stmt;
  };

  let failDoSparksPost = false;
  let failDoBundlePost = false;
  let midBundleEditHook = null;
  const origDoGet = env.PRICE_COORDINATOR.get.bind(env.PRICE_COORDINATOR);
  env.PRICE_COORDINATOR.get = (id) => {
    const stub = origDoGet(id);
    const origFetchFn = stub.fetch.bind(stub);
    return {
      async fetch(reqOrUrl, init) {
        const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl, init);
        const pathname = new URL(req.url).pathname;
        if (pathname === '/sparks' && req.method === 'POST' && failDoSparksPost) {
          return new Response(JSON.stringify({ ok: false, stored: false, error: 'injected_sparks_do_fail' }), {
            status: 500,
            headers: { 'content-type': 'application/json' }
          });
        }
        if (pathname === '/history-bundle' && req.method === 'POST') {
          if (typeof midBundleEditHook === 'function') {
            const hook = midBundleEditHook;
            midBundleEditHook = null;
            await hook();
          }
          if (failDoBundlePost) {
            return new Response(JSON.stringify({ ok: false, stored: false, error: 'injected_bundle_do_fail' }), {
              status: 500,
              headers: { 'content-type': 'application/json' }
            });
          }
        }
        return origFetchFn(req);
      }
    };
  };

  globalThis.fetch = async (url) => {
    const u = String(url);
    const iso = new Date(sourceUpdatedMs).toISOString();
    if (u.includes('nerkhara.com/api/v1/latest')) {
      return new Response(JSON.stringify({
        stale: false,
        generated_utc: iso,
        items: [
          { id: 'usd', price: usdLive, unit: 'IRT', updated_utc: iso },
          { id: 'eur', price: eurLive, unit: 'IRT', updated_utc: iso },
          { id: 'usdt', price: usdtLive, unit: 'IRT', updated_utc: iso }
        ]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('wallex.ir')) {
      const nowSec = Math.floor(fakeNowMs / 1000);
      const ts = [];
      const cs = [];
      for (let i = 7; i >= 0; i--) {
        ts.push(nowSec - i * 3600);
        cs.push(usdtLive - i * 10);
      }
      return new Response(JSON.stringify({ s: 'ok', t: ts, c: cs }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    // Initial warm-up Cron so snapshots, sparks, and history bundle exist cleanly
    await runCron(env);
    assert.deepEqual(doStore.get('sparks:dirty:v1') || {}, {});

    // 1. Sparks changed + chart bundle succeeded: historical USD correction inside 1D updates BOTH sparks & precomputed bundle and clears dirtySince
    fakeNowMs += 300 * 1000;
    sourceUpdatedMs = fakeNowMs;
    const corrected1dTs = baseSec - 3 * 3600;
    await upsertD1HistoricalPoint(env, { id: 'usd', t: corrected1dTs, price: 93456, src: 'nerkhara' });
    assert.equal(doStore.get('sparks:dirty:v1')?.usd, corrected1dTs);

    await runCron(env);
    const doSparks1 = doStore.get('sparks:snapshot:v1');
    const doBundle1 = doStore.get('charts:bundle:v1');
    assert.ok(
      doSparks1?.sparks?.usd?.p?.some((pt) => pt[0] === corrected1dTs && pt[1] === 93456),
      'Sparks must contain corrected historical USD point'
    );
    assert.ok(
      doBundle1?.assets?.usd?.['1D']?.data?.points?.some((pt) => pt[0] === corrected1dTs && pt[1] === 93456),
      'Prepared 1D chart bundle must ALSO contain corrected historical USD point'
    );
    assert.ok(
      doBundle1?.assets?.usd?.['3D']?.data?.points?.some((pt) => pt[0] === corrected1dTs && pt[1] === 93456),
      'Prepared 3D (1h) multi-day chart bundle must ALSO rebuild and contain corrected USD point'
    );
    assert.equal(doBundle1?.assets?.usd?.['1W']?.data?.resolution, '4h');
    assert.equal(doBundle1?.assets?.usd?.['1W']?.cachedAt, Math.floor(fakeNowMs / 1000));
    assert.equal(doStore.get('sparks:dirty:v1')?.usd, undefined, 'USD dirtySince must clear after BOTH sparks and bundle succeed');
    assert.equal(getDirtySparksSinceMap().has('usd'), false);

    // 2. Sparks unchanged (changed === false) + chart bundle succeeded (older 3-day-old USD correction & unchanged EUR correction):
    //    both must clear cleanly AND next Cron must run 0 D1 delta queries!
    fakeNowMs += 300 * 1000;
    const old3dTs = baseSec - 3 * 86400;
    await upsertD1HistoricalPoint(env, { id: 'usd', t: old3dTs, price: 89123, src: 'nerkhara' });
    // Also mark EUR with an old >24h point so EUR sparkline is unchanged too
    await upsertD1HistoricalPoint(env, { id: 'eur', t: old3dTs, price: 97777, src: 'nerkhara' });

    // Run sparks + bundle with identical live prices & timestamps so sparks.changed === false
    await runCron(env);
    const doBundle2 = doStore.get('charts:bundle:v1');
    assert.ok(
      doBundle2?.assets?.usd?.['1W']?.data?.points?.some((pt) => pt[0] === old3dTs && pt[1] === 89123),
      'Prepared 1W bundle must incorporate 3-day-old USD correction even when 1D sparkline is unchanged'
    );
    assert.equal(doStore.get('sparks:dirty:v1')?.usd, undefined, 'USD dirtySince must clear even when sparks snapshot was unchanged');
    assert.equal(doStore.get('sparks:dirty:v1')?.eur, undefined, 'Non-precomputed EUR dirtySince must clear when sparks snapshot was unchanged');
    assert.equal(getDirtySparksSinceMap().size, 0);

    // 7. Repeated Cron after successful consumption: 0 D1 delta reads!
    fakeNowMs += 180 * 1000;
    d1DeltaReads = 0;
    await runCron(env);
    assert.equal(d1DeltaReads, 0, 'Next Cron after dirty consumption must perform 0 D1 delta queries (no endless re-scanning)');

    // 3. Sparks succeeded + chart bundle FAILED -> dirtySince MUST be preserved for next Cron!
    fakeNowMs += 300 * 1000;
    sourceUpdatedMs = fakeNowMs;
    const failBundleTs = baseSec - 2 * 86400;
    await upsertD1HistoricalPoint(env, { id: 'usd', t: failBundleTs, price: 89555, src: 'nerkhara' });
    failDoBundlePost = true;
    await runCron(env);
    failDoBundlePost = false;
    assert.equal(
      doStore.get('sparks:dirty:v1')?.usd,
      failBundleTs,
      'USD dirtySince MUST remain preserved in DO when chart bundle persistence fails'
    );
    assert.equal(getDirtySparksSinceMap().get('usd'), failBundleTs, 'USD dirtySince MUST remain in local map when bundle fails');

    // Recovery Cron: now bundle succeeds -> updates 1W chart and clears dirtySince!
    fakeNowMs += 300 * 1000;
    sourceUpdatedMs = fakeNowMs;
    await runCron(env);
    assert.ok(
      doStore.get('charts:bundle:v1')?.assets?.usd?.['1W']?.data?.points?.some((pt) => pt[0] === failBundleTs && pt[1] === 89555),
      'Recovery Cron must rebuild and persist previously failed USD dirty correction into 1W chart'
    );
    assert.equal(doStore.get('sparks:dirty:v1')?.usd, undefined, 'Recovery Cron must clear USD dirtySince once bundle succeeds');

    // 4. Sparks FAILED -> dirtySince MUST be preserved!
    fakeNowMs += 300 * 1000;
    sourceUpdatedMs = fakeNowMs;
    usdLive += 50;
    const failSparksTs = baseSec - 2 * 3600;
    await upsertD1HistoricalPoint(env, { id: 'usd', t: failSparksTs, price: 93999, src: 'nerkhara' });
    failDoSparksPost = true;
    await runCron(env);
    failDoSparksPost = false;
    assert.equal(
      doStore.get('sparks:dirty:v1')?.usd,
      failSparksTs,
      'USD dirtySince MUST remain preserved when sparks DO save fails'
    );

    // Next Cron recovers sparks + bundle and clears dirtySince
    fakeNowMs += 300 * 1000;
    sourceUpdatedMs = fakeNowMs;
    await runCron(env);
    assert.equal(doStore.get('sparks:dirty:v1')?.usd, undefined, 'USD dirtySince clears once sparks recovery succeeds');

    // 5. New dirty marker arrives mid-processing (during Step 5 bundle persist) -> MUST NOT be erased!
    fakeNowMs += 300 * 1000;
    sourceUpdatedMs = fakeNowMs;
    const firstMidTs = baseSec - 4 * 3600;
    const secondMidTs = baseSec - 5 * 3600;
    await upsertD1HistoricalPoint(env, { id: 'usd', t: firstMidTs, price: 92111, src: 'nerkhara' });
    midBundleEditHook = async () => {
      await upsertD1HistoricalPoint(env, { id: 'usd', t: secondMidTs, price: 92222, src: 'nerkhara' });
    };
    await runCron(env);
    assert.equal(
      doStore.get('sparks:dirty:v1')?.usd,
      secondMidTs,
      'Newer dirtySince arriving mid-bundle-build MUST survive compare-and-clear'
    );
    assert.equal(getDirtySparksSinceMap().get('usd'), secondMidTs);

    // 6. Concurrent Cron processing: two overlapping Crons run while secondMidTs is dirty; neither loses a newer marker
    fakeNowMs += 300 * 1000;
    sourceUpdatedMs = fakeNowMs;
    usdLive += 25;
    await Promise.all([runCron(env), runCron(env)]);
    assert.equal(doStore.get('sparks:dirty:v1')?.usd, undefined, 'Overlapping Crons without newer edit settle cleanly with cleared dirtySince');
    assert.ok(
      doStore.get('charts:bundle:v1')?.assets?.usd?.['1D']?.data?.points?.some((pt) => pt[0] === secondMidTs && pt[1] === 92222),
      'Mid-flight historical edit must appear in prepared bundle after follow-up Cron'
    );
  } finally {
    Date.now = origDateNow;
    globalThis.fetch = origFetch;
  }
});

test('worker-modules (Fix D): hourly and daily rollups determine open/close strictly by timestamp and handle legacy summaries safely', async () => {
  __resetWorkerStateForTests();
  const {
    aggregateRawTicksToHourly,
    aggregateHourlyRowsToDaily,
    mergeWithExistingSummary
  } = await import('../src/worker/market/history-rollup.js');

  const dayTs = Math.floor(1775200000 / 86400) * 86400;
  const h10 = dayTs + 10 * 3600;
  const h14 = dayTs + 14 * 3600;
  const h22 = dayTs + 22 * 3600;

  // 1. Multiple out-of-order points in one hourly bucket -> sorted chronologically
  const multiAgg = aggregateRawTicksToHourly([
    { assetId: 'usd', t: h10 + 40 * 60, price: 91000, src: 'nerkhara' },
    { assetId: 'usd', t: h10 + 5 * 60, price: 89500, src: 'nerkhara' },
    { assetId: 'usd', t: h10 + 55 * 60, price: 92500, src: 'nerkhara' },
    { assetId: 'usd', t: h10 + 20 * 60, price: 94000, src: 'nerkhara' }
  ]);
  assert.equal(multiAgg.length, 1);
  assert.equal(multiAgg[0].openPrice, 89500);
  assert.equal(multiAgg[0].openTs, h10 + 5 * 60);
  assert.equal(multiAgg[0].highPrice, 94000);
  assert.equal(multiAgg[0].lowPrice, 89500);
  assert.equal(multiAgg[0].closePrice, 92500);
  assert.equal(multiAgg[0].closeTs, h10 + 55 * 60);
  assert.equal(multiAgg[0].samples, 4);

  // 2. Older delayed point arriving AFTER a newer summary -> MUST NOT overwrite newer closePrice!
  const existingSummary = {
    assetId: 'usd',
    bucketTs: h10,
    src: 'nerkhara',
    openPrice: 90000,
    highPrice: 92000,
    lowPrice: 90000,
    closePrice: 92000,
    openTs: h10 + 10 * 60,
    closeTs: h10 + 50 * 60,
    samples: 10
  };
  const olderEarly = mergeWithExistingSummary(
    {
      assetId: 'usd',
      bucketTs: h10,
      src: 'nerkhara',
      openPrice: 88000,
      highPrice: 88000,
      lowPrice: 88000,
      closePrice: 88000,
      openTs: h10 + 5 * 60,
      closeTs: h10 + 5 * 60,
      samples: 1
    },
    existingSummary
  );
  assert.equal(olderEarly.closePrice, 92000, 'Older delayed point must NEVER overwrite newer closePrice');
  assert.equal(olderEarly.closeTs, h10 + 50 * 60);
  assert.equal(olderEarly.openPrice, 88000, 'Earlier delayed point updates openPrice');
  assert.equal(olderEarly.openTs, h10 + 5 * 60);
  assert.equal(olderEarly.lowPrice, 88000);
  assert.equal(olderEarly.samples, 11);

  // Interior delayed point (between openTs and closeTs) also preserves closePrice & openPrice
  const olderMid = mergeWithExistingSummary(
    {
      assetId: 'usd',
      bucketTs: h10,
      src: 'nerkhara',
      openPrice: 95000,
      highPrice: 95000,
      lowPrice: 95000,
      closePrice: 95000,
      openTs: h10 + 30 * 60,
      closeTs: h10 + 30 * 60,
      samples: 1
    },
    existingSummary
  );
  assert.equal(olderMid.openPrice, 90000);
  assert.equal(olderMid.closePrice, 92000, 'Interior delayed point must NOT overwrite closePrice');
  assert.equal(olderMid.highPrice, 95000);

  // 3 & 4. Newer point arriving normally EVEN WHEN existing summary has more samples -> timestamp wins!
  const newerSingle = mergeWithExistingSummary(
    {
      assetId: 'usd',
      bucketTs: h10,
      src: 'nerkhara',
      openPrice: 93500,
      highPrice: 93500,
      lowPrice: 93500,
      closePrice: 93500,
      openTs: h10 + 55 * 60,
      closeTs: h10 + 55 * 60,
      samples: 1
    },
    existingSummary
  );
  assert.equal(newerSingle.closePrice, 93500, 'Newer timestamp must update closePrice even when samples=1 < prev.samples=10');
  assert.equal(newerSingle.closeTs, h10 + 55 * 60);
  assert.equal(newerSingle.openPrice, 90000);
  assert.equal(newerSingle.openTs, h10 + 10 * 60);
  assert.equal(newerSingle.highPrice, 93500);
  assert.equal(newerSingle.samples, 11);

  // 5. Equal timestamp handling is deterministic (incoming updated close wins and repeat is idempotent)
  const equalTs = mergeWithExistingSummary(
    {
      assetId: 'usd',
      bucketTs: h10,
      src: 'nerkhara',
      openPrice: 92444,
      highPrice: 92444,
      lowPrice: 92444,
      closePrice: 92444,
      openTs: h10 + 50 * 60,
      closeTs: h10 + 50 * 60,
      samples: 1
    },
    existingSummary
  );
  assert.equal(equalTs.closePrice, 92444);
  assert.equal(equalTs.closeTs, h10 + 50 * 60);
  assert.equal(equalTs.changed, true);
  const equalRepeat = mergeWithExistingSummary(
    {
      assetId: 'usd',
      bucketTs: h10,
      src: 'nerkhara',
      openPrice: 92444,
      highPrice: 92444,
      lowPrice: 92444,
      closePrice: 92444,
      openTs: h10 + 50 * 60,
      closeTs: h10 + 50 * 60,
      samples: 1
    },
    equalTs
  );
  assert.equal(equalRepeat.changed, false, 'Re-merging identical equal-timestamp update is idempotent');

  // 6. Legacy summary WITHOUT openTs/closeTs (openTs=0, closeTs=0):
  //    NEVER blindly overwrite closePrice on equal OR greater samples unless verifiedFullRecompute: true!
  const legacyPrev = {
    assetId: 'usd',
    bucketTs: h10,
    src: 'nerkhara',
    openPrice: 90000,
    highPrice: 92000,
    lowPrice: 89500,
    closePrice: 91800,
    openTs: 0,
    closeTs: 0,
    samples: 2
  };
  // 6a. Fewer samples partial delayed point -> preserve closePrice
  const partialOnLegacy = mergeWithExistingSummary(
    {
      assetId: 'usd',
      bucketTs: h10,
      src: 'nerkhara',
      openPrice: 88500,
      highPrice: 88500,
      lowPrice: 88500,
      closePrice: 88500,
      openTs: h10 + 3 * 60,
      closeTs: h10 + 3 * 60,
      samples: 1
    },
    legacyPrev
  );
  assert.equal(partialOnLegacy.closePrice, 91800, 'Partial batch on legacy summary without timestamps must preserve existing closePrice');
  assert.equal(partialOnLegacy.openPrice, 90000);
  assert.equal(partialOnLegacy.lowPrice, 88500);
  assert.equal(partialOnLegacy.closeTs, 0, 'Must not fabricate/attach partial closeTs to unknown legacy closePrice');

  // 6b. EQUAL samples delayed batch (e.g. 2 earlier delayed ticks vs 2 legacy ticks) -> MUST still preserve closePrice!
  const equalSamplesOnLegacy = mergeWithExistingSummary(
    {
      assetId: 'usd',
      bucketTs: h10,
      src: 'nerkhara',
      openPrice: 88200,
      highPrice: 88600,
      lowPrice: 88200,
      closePrice: 88600,
      openTs: h10 + 4 * 60,
      closeTs: h10 + 8 * 60,
      samples: 2
    },
    legacyPrev
  );
  assert.equal(equalSamplesOnLegacy.closePrice, 91800, 'Equal-samples unverified batch must NOT overwrite legacy closePrice');
  assert.equal(equalSamplesOnLegacy.openPrice, 90000);
  assert.equal(equalSamplesOnLegacy.lowPrice, 88200);
  assert.equal(equalSamplesOnLegacy.closeTs, 0);

  // 6c. GREATER samples incomplete delayed batch (e.g. 4 earlier delayed ticks vs 2 legacy ticks) -> MUST still preserve closePrice!
  const greaterSamplesOnLegacy = mergeWithExistingSummary(
    {
      assetId: 'usd',
      bucketTs: h10,
      src: 'nerkhara',
      openPrice: 87900,
      highPrice: 92600,
      lowPrice: 87900,
      closePrice: 88900,
      openTs: h10 + 2 * 60,
      closeTs: h10 + 15 * 60,
      samples: 4
    },
    legacyPrev
  );
  assert.equal(greaterSamplesOnLegacy.closePrice, 91800, 'Greater-samples unverified delayed batch must NOT overwrite legacy closePrice');
  assert.equal(greaterSamplesOnLegacy.openPrice, 90000);
  assert.equal(greaterSamplesOnLegacy.highPrice, 92600);
  assert.equal(greaterSamplesOnLegacy.lowPrice, 87900);
  assert.equal(greaterSamplesOnLegacy.closeTs, 0);
  assert.equal(greaterSamplesOnLegacy.samples, 4);

  // 6d. Timestamped prev + timestamp-less incoming agg (even with greater samples) -> MUST preserve prev closePrice & closeTs!
  const untimestampedOnTimestamped = mergeWithExistingSummary(
    {
      assetId: 'usd',
      bucketTs: h10,
      src: 'nerkhara',
      openPrice: 87000,
      highPrice: 93000,
      lowPrice: 87000,
      closePrice: 87500,
      openTs: 0,
      closeTs: 0,
      samples: 10
    },
    existingSummary
  );
  assert.equal(untimestampedOnTimestamped.closePrice, 92000, 'Timestamp-less batch must never overwrite timestamped closePrice');
  assert.equal(untimestampedOnTimestamped.closeTs, h10 + 50 * 60);
  assert.equal(untimestampedOnTimestamped.openPrice, 90000);
  assert.equal(untimestampedOnTimestamped.highPrice, 93000);
  assert.equal(untimestampedOnTimestamped.lowPrice, 87000);

  // 6e. Truly verified full recompute ({ verifiedFullRecompute: true } + valid timestamps + samples >= prev.samples) upgrades legacy summary cleanly
  const fullOnLegacy = mergeWithExistingSummary(
    {
      assetId: 'usd',
      bucketTs: h10,
      src: 'nerkhara',
      openPrice: 90000,
      highPrice: 92500,
      lowPrice: 89500,
      closePrice: 92100,
      openTs: h10 + 5 * 60,
      closeTs: h10 + 55 * 60,
      samples: 2
    },
    legacyPrev,
    { verifiedFullRecompute: true }
  );
  assert.equal(fullOnLegacy.closePrice, 92100);
  assert.equal(fullOnLegacy.openTs, h10 + 5 * 60);
  assert.equal(fullOnLegacy.closeTs, h10 + 55 * 60);

  // 7. End-to-end D1 hourly + daily rollup: delayed older point arriving after pruned/rolled bucket never corrupts hourly or daily closePrice
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const db = new DatabaseSync(':memory:');
  db.exec(schemaSql);
  const { env } = createStage4InstrumentedEnv(db);
  await ensureDatabaseMigrations(env, { force: true });

  const now = dayTs + 10 * 86400; // dayTs is 10 days old (>7d raw cutoff)
  // Step A: Roll up initial expired ticks in h10 (10:15 -> 90000, 10:50 -> 92000) and h22 (22:40 -> 94500)
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', h10 + 15 * 60, 90000, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', h10 + 50 * 60, 92000, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', h22 + 40 * 60, 94500, 'nerkhara');

  const r1 = await rollupAndPrunePriceHistory(env, { nowSec: now });
  assert.equal(r1.ok, true);
  assert.equal(r1.deletedRaw, 3);
  const h10Row1 = db.prepare("SELECT price, open_price, open_ts, close_ts, samples FROM price_history_hourly WHERE asset_id='usd' AND bucket_ts=?").get(h10);
  assert.equal(h10Row1.price, 92000);
  assert.equal(h10Row1.close_ts, h10 + 50 * 60);
  const dRow1 = db.prepare("SELECT price, open_price, high_price, low_price, open_ts, close_ts FROM price_history_daily WHERE asset_id='usd' AND day_ts=?").get(dayTs);
  assert.equal(dRow1.open_price, 90000);
  assert.equal(dRow1.price, 94500);
  assert.equal(dRow1.close_ts, h22 + 40 * 60);

  // Step B: Delayed older tick arrives at 10:05 (87000) AND delayed tick in h14 (14:20 -> 88500) AFTER h10 & h22 raw ticks were already pruned!
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', h10 + 5 * 60, 87000, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', h14 + 20 * 60, 88500, 'nerkhara');

  const r2 = await rollupAndPrunePriceHistory(env, { nowSec: now });
  assert.equal(r2.ok, true);
  assert.equal(r2.deletedRaw, 2);

  // Verify h10 closePrice is STILL 92000 (10:50), NOT overwritten by 87000 (10:05)!
  const h10Row2 = db.prepare("SELECT price, open_price, low_price, open_ts, close_ts, samples FROM price_history_hourly WHERE asset_id='usd' AND bucket_ts=?").get(h10);
  assert.equal(h10Row2.price, 92000, 'D1 hourly closePrice must remain 92000 after delayed 10:05 tick');
  assert.equal(h10Row2.close_ts, h10 + 50 * 60);
  assert.equal(h10Row2.open_price, 87000, 'D1 hourly openPrice must update to earlier 10:05 tick');
  assert.equal(h10Row2.open_ts, h10 + 5 * 60);
  assert.equal(h10Row2.low_price, 87000);
  assert.equal(h10Row2.samples, 3);

  // Verify daily summary inherited 10:05 open (87000) and preserved 22:40 close (94500)!
  const dRow2 = db.prepare("SELECT price, open_price, high_price, low_price, open_ts, close_ts FROM price_history_daily WHERE asset_id='usd' AND day_ts=?").get(dayTs);
  assert.equal(dRow2.open_price, 87000);
  assert.equal(dRow2.open_ts, h10 + 5 * 60);
  assert.equal(dRow2.low_price, 87000);
  assert.equal(dRow2.high_price, 94500);
  assert.equal(dRow2.price, 94500, 'D1 daily closePrice must remain 94500 (22:40), not overwritten by 14:20 or 10:05');
  assert.equal(dRow2.close_ts, h22 + 40 * 60);

  // Verify hourly-to-daily aggregation directly with mixed timestamps
  const directDaily = aggregateHourlyRowsToDaily([
    { assetId: 'usd', bucketTs: h22, src: 'nerkhara', openPrice: 93000, highPrice: 95000, lowPrice: 92500, closePrice: 94800, openTs: h22 + 10, closeTs: h22 + 3000, samples: 4 },
    { assetId: 'usd', bucketTs: h10, src: 'nerkhara', openPrice: 89000, highPrice: 91000, lowPrice: 88500, closePrice: 90500, openTs: h10 + 60, closeTs: h10 + 2500, samples: 6 }
  ]);
  assert.equal(directDaily.length, 1);
  assert.equal(directDaily[0].openPrice, 89000);
  assert.equal(directDaily[0].closePrice, 94800);
  assert.equal(directDaily[0].closeTs, h22 + 3000);

  // 8. End-to-end D1 legacy safety:
  //    8a. Expired legacy hourly row (open_ts=0, close_ts=0, samples=2, close=93500) + 3 delayed earlier raw ticks (>7d old)
  //        -> D1 expired rollup must NOT overwrite legacy closePrice (93500) even though delayed batch has samples=3 > 2!
  const hLegacyOld = dayTs + 8 * 3600;
  db.prepare(
    'INSERT INTO price_history_hourly (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, updated_at, open_ts, close_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)'
  ).run('eur', hLegacyOld, 93500, 92800, 93700, 92600, 2, 'nerkhara', now - 100);
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('eur', hLegacyOld + 2 * 60, 91000, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('eur', hLegacyOld + 6 * 60, 91200, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('eur', hLegacyOld + 10 * 60, 91400, 'nerkhara');

  const rLegacyOld = await rollupAndPrunePriceHistory(env, { nowSec: now });
  assert.equal(rLegacyOld.ok, true);
  assert.equal(rLegacyOld.deletedRaw, 3);
  const eurOldRow = db.prepare("SELECT price, open_price, low_price, high_price, open_ts, close_ts, samples FROM price_history_hourly WHERE asset_id='eur' AND bucket_ts=?").get(hLegacyOld);
  assert.equal(eurOldRow.price, 93500, 'Expired legacy hourly closePrice must be preserved when delayed batch has greater samples');
  assert.equal(eurOldRow.open_price, 92800);
  assert.equal(eurOldRow.low_price, 91000);
  assert.equal(eurOldRow.close_ts, 0);

  //    8b. Unpruned recent hour bucket (>= rawCutoffTs) with a legacy row (open_ts=0, close_ts=0, samples=2):
  //        rollupRecentRawWindow has 100% of raw ticks intact, so verifiedFullRecompute upgrades it with real timestamps!
  const recentHour = Math.floor((now - 2 * 3600) / 3600) * 3600;
  db.prepare(
    'INSERT INTO price_history_hourly (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, updated_at, open_ts, close_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)'
  ).run('eur', recentHour, 94000, 93800, 94100, 93700, 2, 'nerkhara', now - 100);
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('eur', recentHour + 5 * 60, 93800, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('eur', recentHour + 25 * 60, 94000, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('eur', recentHour + 50 * 60, 94600, 'nerkhara');

  const rRecentUpgrade = await rollupAndPrunePriceHistory(env, { nowSec: now });
  assert.equal(rRecentUpgrade.ok, true);
  const eurRecentRow = db.prepare("SELECT price, open_price, high_price, low_price, open_ts, close_ts, samples FROM price_history_hourly WHERE asset_id='eur' AND bucket_ts=?").get(recentHour);
  assert.equal(eurRecentRow.price, 94600, 'Unpruned recent bucket verified full recompute must upgrade legacy closePrice');
  assert.equal(eurRecentRow.open_ts, recentHour + 5 * 60);
  assert.equal(eurRecentRow.close_ts, recentHour + 50 * 60);
  assert.equal(eurRecentRow.samples, 3);
});

test('worker-modules (Fix D follow-up): never infers fullRecompute from boundaries/samples; preserves existing high/low/samples on incomplete batches and propagates to daily', async () => {
  __resetWorkerStateForTests();
  const { mergeWithExistingSummary } = await import('../src/worker/market/history-rollup.js');

  const dayTs = Math.floor(1775200000 / 86400) * 86400;
  const h10 = dayTs + 10 * 3600;
  const h18 = dayTs + 18 * 3600;

  // 1. Timestamped previous summary with 2 samples and extreme high (98500) & low (84500),
  //    plus incoming incomplete batch with 3 samples covering BOTH earlier openTs and later closeTs
  //    but missing both existing interior extremes (incoming range only 89000..91500).
  const prevTimestamped = {
    assetId: 'usd',
    bucketTs: h10,
    src: 'nerkhara',
    openPrice: 98500,
    highPrice: 98500,
    lowPrice: 84500,
    closePrice: 84500,
    openTs: h10 + 15 * 60,
    closeTs: h10 + 45 * 60,
    samples: 2
  };
  const widerIncompleteBatch = {
    assetId: 'usd',
    bucketTs: h10,
    src: 'nerkhara',
    openPrice: 89000,
    highPrice: 91500,
    lowPrice: 89000,
    closePrice: 91500,
    openTs: h10 + 5 * 60,
    closeTs: h10 + 55 * 60,
    samples: 3
  };
  const mergedUnverified = mergeWithExistingSummary(widerIncompleteBatch, prevTimestamped);
  assert.equal(mergedUnverified.openPrice, 89000, 'Earlier openTs updates openPrice chronologically');
  assert.equal(mergedUnverified.openTs, h10 + 5 * 60);
  assert.equal(mergedUnverified.closePrice, 91500, 'Later closeTs updates closePrice chronologically');
  assert.equal(mergedUnverified.closeTs, h10 + 55 * 60);
  assert.equal(mergedUnverified.highPrice, 98500, 'Existing higher highPrice MUST be preserved when not verifiedFullRecompute');
  assert.equal(mergedUnverified.lowPrice, 84500, 'Existing lower lowPrice MUST be preserved when not verifiedFullRecompute');
  assert.equal(mergedUnverified.samples, 3, 'Sample count must never be reduced below existing samples');

  // 2. Existing highPrice greater than incoming highPrice (with higher existing samples too -> never reduced)
  const prevHighSamples = {
    assetId: 'usd',
    bucketTs: h10,
    src: 'nerkhara',
    openPrice: 90000,
    highPrice: 99000,
    lowPrice: 88000,
    closePrice: 91000,
    openTs: h10 + 10 * 60,
    closeTs: h10 + 40 * 60,
    samples: 6
  };
  const lowerHighBatch = mergeWithExistingSummary(
    {
      assetId: 'usd',
      bucketTs: h10,
      src: 'nerkhara',
      openPrice: 89500,
      highPrice: 92000,
      lowPrice: 89000,
      closePrice: 92000,
      openTs: h10 + 5 * 60,
      closeTs: h10 + 50 * 60,
      samples: 4
    },
    prevHighSamples
  );
  assert.equal(lowerHighBatch.highPrice, 99000, 'Existing highPrice > incoming highPrice must be preserved');
  assert.equal(lowerHighBatch.lowPrice, 88000, 'Existing lowPrice < incoming lowPrice must be preserved');
  assert.equal(lowerHighBatch.samples, 6, 'Existing sample count must not be reduced');

  // 3. Delayed older point updates openPrice without corrupting closePrice or extremes
  const delayedEarlier = mergeWithExistingSummary(
    {
      assetId: 'usd',
      bucketTs: h10,
      src: 'nerkhara',
      openPrice: 87200,
      highPrice: 87200,
      lowPrice: 87200,
      closePrice: 87200,
      openTs: h10 + 2 * 60,
      closeTs: h10 + 2 * 60,
      samples: 1
    },
    prevTimestamped
  );
  assert.equal(delayedEarlier.openPrice, 87200, 'Delayed older point must update openPrice');
  assert.equal(delayedEarlier.openTs, h10 + 2 * 60);
  assert.equal(delayedEarlier.closePrice, 84500, 'Delayed older point must NOT corrupt existing newer closePrice');
  assert.equal(delayedEarlier.closeTs, h10 + 45 * 60);
  assert.equal(delayedEarlier.highPrice, 98500);
  assert.equal(delayedEarlier.lowPrice, 84500);

  // 4. Genuinely verified full recomputation ({ verifiedFullRecompute: true }) IS allowed to replace old high/low/samples
  const verifiedReplace = mergeWithExistingSummary(widerIncompleteBatch, prevTimestamped, {
    verifiedFullRecompute: true
  });
  assert.equal(verifiedReplace.openPrice, 89000);
  assert.equal(verifiedReplace.highPrice, 91500, 'Verified full recompute is allowed to replace stale/corrected highPrice');
  assert.equal(verifiedReplace.lowPrice, 89000, 'Verified full recompute is allowed to replace stale/corrected lowPrice');
  assert.equal(verifiedReplace.closePrice, 91500);
  assert.equal(verifiedReplace.samples, 3);

  // 5. End-to-end D1 expired-raw rollup + hourly-to-daily propagation:
  //    Step A: Expired hour h10 initially has 2 ticks with high=98500 (10:15) and low=84500 (10:45), plus h18 close=93000.
  //            Rollup builds hourly & daily summaries and prunes the 3 raw ticks.
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const db = new DatabaseSync(':memory:');
  db.exec(schemaSql);
  const { env } = createStage4InstrumentedEnv(db);
  await ensureDatabaseMigrations(env, { force: true });

  const now = dayTs + 10 * 86400; // dayTs is 10 days old (>7d raw cutoff)
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', h10 + 15 * 60, 98500, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', h10 + 45 * 60, 84500, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', h18 + 30 * 60, 93000, 'nerkhara');

  const r1 = await rollupAndPrunePriceHistory(env, { nowSec: now });
  assert.equal(r1.ok, true);
  assert.equal(r1.deletedRaw, 3);

  //    Step B: Delayed 3-tick batch arrives for expired h10 covering BOTH earlier (10:05) and later (10:55) boundaries
  //            with 3 samples (> prev 2 samples) and narrower prices (89000, 90500, 91500).
  //            Because the earlier ticks were already pruned, expired-raw rollup MUST preserve high=98500 & low=84500
  //            in BOTH price_history_hourly AND price_history_daily!
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', h10 + 5 * 60, 89000, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', h10 + 25 * 60, 90500, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', h10 + 55 * 60, 91500, 'nerkhara');

  const r2 = await rollupAndPrunePriceHistory(env, { nowSec: now });
  assert.equal(r2.ok, true);
  assert.equal(r2.deletedRaw, 3);

  const h10After = db
    .prepare("SELECT price, open_price, high_price, low_price, open_ts, close_ts, samples FROM price_history_hourly WHERE asset_id='usd' AND bucket_ts=?")
    .get(h10);
  assert.equal(h10After.open_price, 89000);
  assert.equal(h10After.open_ts, h10 + 5 * 60);
  assert.equal(h10After.price, 91500);
  assert.equal(h10After.close_ts, h10 + 55 * 60);
  assert.equal(h10After.high_price, 98500, 'D1 expired hourly rollup must preserve previous high_price=98500');
  assert.equal(h10After.low_price, 84500, 'D1 expired hourly rollup must preserve previous low_price=84500');
  assert.ok(h10After.samples >= 3);

  const dailyAfter = db
    .prepare("SELECT price, open_price, high_price, low_price, open_ts, close_ts FROM price_history_daily WHERE asset_id='usd' AND day_ts=?")
    .get(dayTs);
  assert.equal(dailyAfter.open_price, 89000, 'Daily open_price must reflect earlier h10 open (10:05)');
  assert.equal(dailyAfter.price, 93000, 'Daily close_price must preserve later h18 close (18:30)');
  assert.equal(dailyAfter.high_price, 98500, 'Preserved hourly high_price=98500 must propagate into price_history_daily');
  assert.equal(dailyAfter.low_price, 84500, 'Preserved hourly low_price=84500 must propagate into price_history_daily');

  // 6. End-to-end D1 unpruned recent bucket verified full recomputation:
  //    In the recent retained window (>= rawCutoffTs), correcting an erroneous raw spike replaces old high_price cleanly.
  const recentHour = Math.floor((now - 3 * 3600) / 3600) * 3600;
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', recentHour + 5 * 60, 91000, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', recentHour + 25 * 60, 199000, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', recentHour + 50 * 60, 91800, 'nerkhara');
  const rRecent1 = await rollupAndPrunePriceHistory(env, { nowSec: now });
  assert.equal(rRecent1.ok, true);
  assert.equal(
    db.prepare("SELECT high_price FROM price_history_hourly WHERE asset_id='usd' AND bucket_ts=?").get(recentHour).high_price,
    199000
  );

  // Correct the bad spike in retained raw table and re-run rollupRecentRawWindow
  db.prepare("UPDATE price_history_v2 SET price=91400 WHERE asset_id='usd' AND t=?").run(recentHour + 25 * 60);
  const rRecent2 = await rollupAndPrunePriceHistory(env, { nowSec: now });
  assert.equal(rRecent2.ok, true);
  const recentFixed = db
    .prepare("SELECT open_price, high_price, low_price, price, samples FROM price_history_hourly WHERE asset_id='usd' AND bucket_ts=?")
    .get(recentHour);
  assert.equal(recentFixed.high_price, 91800, 'Verified full recompute on unpruned recent bucket must replace corrected high_price');
  assert.equal(recentFixed.low_price, 91000);
  assert.equal(recentFixed.price, 91800);
  assert.equal(recentFixed.samples, 3);
});

test('worker-modules (Fix D audit): daily rebuild with incomplete hourly summaries in retained window preserves daily high/low/samples/open/close and expiredHourly protects daily before deleting', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const db = new DatabaseSync(':memory:');
  db.exec(schemaSql);
  const { env } = createStage4InstrumentedEnv(db);
  await ensureDatabaseMigrations(env, { force: true });

  // Scenario A (Section 2):
  // - dayTs is 2 days ago (completely inside 7-day raw retention: dayTs >= rawCutoffTs).
  // - A valid daily summary already exists with high=99500, low=84000, open=90000 (08:10), close=92000 (22:40), samples=10.
  // - Some hourly summaries for dayTs (08:00 and 10:00) do NOT exist in price_history_hourly.
  // - Raw data for dayTs is still inside the retained 7-day window.
  // - rollupRecentRawWindow (48h window) starts mid-day at dayTs + 16:00 and only processes 18:00 and 20:00.
  // - rebuildDailyFromHourlyForDays MUST NOT wipe out daily high/low/samples/open/close!
  const baseDay = Math.floor(1775200000 / 86400) * 86400;
  const now = baseDay + 2 * 86400 + 16 * 3600; // recentWindowHours=48 => recentStartTs = baseDay + 16:00 (mid-day of baseDay!)
  db.prepare(
    'INSERT INTO price_history_daily (asset_id, day_ts, price, open_price, high_price, low_price, samples, src, updated_at, open_ts, close_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
    'usd',
    baseDay,
    92000,
    90000,
    99500,
    84000,
    10,
    'nerkhara',
    now - 3600,
    baseDay + 8 * 3600 + 10 * 60,
    baseDay + 22 * 3600 + 40 * 60
  );
  // Raw ticks exist in price_history_v2 for early & late hours (all >= rawCutoffTs),
  // but hourly table is missing 08:00 & 10:00 and recentWindowHours=48 only scans >= 16:00 of baseDay.
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', baseDay + 8 * 3600 + 10 * 60, 99500, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', baseDay + 10 * 3600 + 20 * 60, 84000, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', baseDay + 18 * 3600 + 15 * 60, 91200, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', baseDay + 20 * 3600 + 30 * 60, 91600, 'nerkhara');

  const resRecent = await rollupAndPrunePriceHistory(env, { nowSec: now, recentWindowHours: 48 });
  assert.equal(resRecent.ok, true);
  assert.equal(resRecent.deletedRaw, 0, 'Retained raw ticks inside 7 days must never be deleted');

  const dailyAfterPartial = db
    .prepare("SELECT price, open_price, high_price, low_price, samples, open_ts, close_ts FROM price_history_daily WHERE asset_id='usd' AND day_ts=?")
    .get(baseDay);
  assert.equal(dailyAfterPartial.high_price, 99500, 'Daily rebuild with incomplete hourly rows must preserve existing high_price=99500');
  assert.equal(dailyAfterPartial.low_price, 84000, 'Daily rebuild with incomplete hourly rows must preserve existing low_price=84000');
  assert.equal(dailyAfterPartial.open_price, 90000, 'Daily rebuild with incomplete hourly rows must preserve earlier open_price=90000');
  assert.equal(dailyAfterPartial.open_ts, baseDay + 8 * 3600 + 10 * 60);
  assert.equal(dailyAfterPartial.price, 92000, 'Daily rebuild with incomplete hourly rows must preserve later close_price=92000');
  assert.equal(dailyAfterPartial.close_ts, baseDay + 22 * 3600 + 40 * 60);
  assert.ok(dailyAfterPartial.samples >= 10, 'Daily rebuild with incomplete hourly rows must never reduce existing samples');

  // Scenario B (Section 3 — expiredHourly > 365 days):
  // Delayed expired hourly rows covering earlier (04:00) and later (23:00) boundaries with greater total samples (10 > 8)
  // but narrower extremes (87500..91500) must NOT corrupt existing daily high=99000 or low=83000,
  // must update open/close chronologically, and must only delete expired hourly rows after verifying daily persistence.
  const oldDay = baseDay - 400 * 86400;
  db.prepare(
    'INSERT INTO price_history_daily (asset_id, day_ts, price, open_price, high_price, low_price, samples, src, updated_at, open_ts, close_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
    'usd',
    oldDay,
    94000,
    90000,
    99000,
    83000,
    8,
    'nerkhara',
    now - 1000,
    oldDay + 6 * 3600 + 10 * 60,
    oldDay + 22 * 3600 + 40 * 60
  );
  db.prepare(
    'INSERT INTO price_history_hourly (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, updated_at, open_ts, close_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('usd', oldDay + 4 * 3600, 88200, 88000, 88500, 87500, 5, 'nerkhara', now - 500, oldDay + 4 * 3600 + 5 * 60, oldDay + 4 * 3600 + 50 * 60);
  db.prepare(
    'INSERT INTO price_history_hourly (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, updated_at, open_ts, close_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('usd', oldDay + 23 * 3600, 91200, 91000, 91500, 90500, 5, 'nerkhara', now - 500, oldDay + 23 * 3600 + 5 * 60, oldDay + 23 * 3600 + 55 * 60);

  const resExpiredHourly = await rollupAndPrunePriceHistory(env, { nowSec: now });
  assert.equal(resExpiredHourly.ok, true);
  assert.equal(resExpiredHourly.deletedHourly, 2, 'Expired hourly rows must be deleted only after daily verification succeeds');

  const oldDailyAfter = db
    .prepare("SELECT price, open_price, high_price, low_price, samples, open_ts, close_ts FROM price_history_daily WHERE asset_id='usd' AND day_ts=?")
    .get(oldDay);
  assert.equal(oldDailyAfter.open_price, 88000, 'Earlier expired hourly row (04:05) updates daily open_price chronologically');
  assert.equal(oldDailyAfter.open_ts, oldDay + 4 * 3600 + 5 * 60);
  assert.equal(oldDailyAfter.price, 91200, 'Later expired hourly row (23:55) updates daily close_price chronologically');
  assert.equal(oldDailyAfter.close_ts, oldDay + 23 * 3600 + 55 * 60);
  assert.equal(oldDailyAfter.high_price, 99000, 'expiredHourly rollup must preserve existing daily high_price=99000');
  assert.equal(oldDailyAfter.low_price, 83000, 'expiredHourly rollup must preserve existing daily low_price=83000');
  assert.ok(oldDailyAfter.samples >= 10, 'expiredHourly rollup must never reduce daily samples');
  assert.equal(
    db.prepare("SELECT COUNT(*) AS c FROM price_history_hourly WHERE asset_id='usd' AND bucket_ts >= ? AND bucket_ts < ?").get(oldDay, oldDay + 86400).c,
    0,
    'Verified expired hourly rows should be removed after daily persistence confirmation'
  );
});

test('worker-modules (Fix F): history bundle persistence enforces DO-first consistency on 500, exception, 409 stale rejection, and recovery', async () => {
  __resetWorkerStateForTests();
  const { buildAndPersistServerHistoryBundle } = await import('../src/worker/market/history.js');
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const dbRaw = new DatabaseSync(':memory:');
  dbRaw.exec(schemaSql);
  const { env, kvMap, doStore, counts } = createStage4InstrumentedEnv(dbRaw);

  const origDateNow = Date.now;
  const origFetch = globalThis.fetch;
  const baseSec = Math.floor(Date.now() / 1000);
  let fakeNowMs = baseSec * 1000;
  Date.now = () => fakeNowMs;

  let usdLive = 91000;
  let usdtLive = 91200;
  for (let h = 10; h >= 1; h--) {
    dbRaw.exec(`INSERT OR REPLACE INTO price_history_v2 (asset_id, t, price, src) VALUES ('usd', ${baseSec - h * 3600}, ${90000 + (10 - h) * 80}, 'nerkhara')`);
  }

  let doMode = 'ok'; // 'ok' | 'http_500' | 'throw'
  const origDoGet = env.PRICE_COORDINATOR.get.bind(env.PRICE_COORDINATOR);
  env.PRICE_COORDINATOR.get = (id) => {
    const stub = origDoGet(id);
    const origFetchFn = stub.fetch.bind(stub);
    return {
      async fetch(reqOrUrl, init) {
        const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl, init);
        const pathname = new URL(req.url).pathname;
        if (pathname === '/history-bundle' && req.method === 'POST') {
          if (doMode === 'http_500') {
            return new Response(JSON.stringify({ ok: false, stored: false, error: 'do_storage_write_failed' }), {
              status: 500,
              headers: { 'content-type': 'application/json' }
            });
          }
          if (doMode === 'throw') {
            throw new Error('simulated_do_network_timeout');
          }
        }
        return origFetchFn(req);
      }
    };
  };

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('wallex.ir')) {
      const nowSec = Math.floor(fakeNowMs / 1000);
      return new Response(JSON.stringify({
        s: 'ok',
        t: [nowSec - 14400, nowSec - 7200, nowSec],
        c: [usdtLive - 40, usdtLive - 20, usdtLive]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  const makePricesSnap = (tsSec) => ({
    items: {
      usd: { price: usdLive, t: tsSec, sourceTimestamp: tsSec, unit: 'IRT', src: 'nerkhara', kind: 'domestic' },
      usdt: { price: usdtLive, t: tsSec, sourceTimestamp: tsSec, unit: 'IRT', src: 'wallex', kind: 'domestic' }
    }
  });

  try {
    // 1. Successful DO save + KV write
    let persistRes1 = null;
    const b1 = await buildAndPersistServerHistoryBundle(env, makePricesSnap(baseSec), baseSec, {
      force: true,
      onPersistResult: (r) => { persistRes1 = r; }
    });
    assert.equal(persistRes1?.ok, true);
    assert.equal(persistRes1?.persisted, true);
    assert.ok(b1.bundleId);
    assert.equal(doStore.get('charts:bundle:v1')?.bundleId, b1.bundleId);
    assert.equal(JSON.parse(kvMap.get('charts:bundle:v1')).bundleId, b1.bundleId);

    // 2. DO returns HTTP 500 failure -> MUST NOT write unverified bundle to KV and MUST return previous canonical bundle!
    fakeNowMs += 700 * 1000;
    const t2 = Math.floor(fakeNowMs / 1000);
    usdLive = 95500;
    usdtLive = 95700;
    dbRaw.exec(`INSERT OR REPLACE INTO price_history_v2 (asset_id, t, price, src) VALUES ('usd', ${t2}, ${usdLive}, 'nerkhara')`);
    counts.reset();
    doMode = 'http_500';
    let persistRes2 = null;
    const b2 = await buildAndPersistServerHistoryBundle(env, makePricesSnap(t2), t2, {
      force: true,
      onPersistResult: (r) => { persistRes2 = r; }
    });
    assert.equal(persistRes2?.ok, false, 'DO 500 failure must be reported as ok:false');
    assert.equal(persistRes2?.persisted, false);
    assert.equal(counts.kvPuts, 0, 'Unverified bundle MUST NOT be written to KV when DO returns 500');
    assert.equal(b2.bundleId, b1.bundleId, 'Must fall back to previous canonical bundle');
    assert.equal(JSON.parse(kvMap.get('charts:bundle:v1')).bundleId, b1.bundleId);

    // 3. DO throws exception -> MUST NOT write unverified bundle to KV!
    fakeNowMs += 300 * 1000;
    const t3 = Math.floor(fakeNowMs / 1000);
    counts.reset();
    doMode = 'throw';
    let persistRes3 = null;
    const b3 = await buildAndPersistServerHistoryBundle(env, makePricesSnap(t3), t3, {
      force: true,
      onPersistResult: (r) => { persistRes3 = r; }
    });
    assert.equal(persistRes3?.ok, false, 'DO thrown exception must be reported as ok:false');
    assert.equal(counts.kvPuts, 0, 'Unverified bundle MUST NOT be written to KV when DO throws');
    assert.equal(b3.bundleId, b1.bundleId);

    // 5. Recovery after temporary DO failure -> DO comes back online, persists cleanly to both DO & KV!
    doMode = 'ok';
    fakeNowMs += 300 * 1000;
    const t4 = Math.floor(fakeNowMs / 1000);
    counts.reset();
    let persistRes4 = null;
    const b4 = await buildAndPersistServerHistoryBundle(env, makePricesSnap(t4), t4, {
      force: true,
      onPersistResult: (r) => { persistRes4 = r; }
    });
    assert.equal(persistRes4?.ok, true, 'Recovery after temporary DO outage must succeed');
    assert.notEqual(b4.bundleId, b1.bundleId);
    assert.equal(doStore.get('charts:bundle:v1')?.bundleId, b4.bundleId);
    assert.equal(JSON.parse(kvMap.get('charts:bundle:v1')).bundleId, b4.bundleId);
    assert.equal(counts.kvPuts, 1);

    // 4. Older bundle arriving after newer bundle (DO 409 rejection) -> adopt canonical DO bundle and NEVER overwrite KV!
    counts.reset();
    let persistRes5 = null;
    const olderTs = t4 - 600;
    const b5 = await buildAndPersistServerHistoryBundle(env, makePricesSnap(olderTs), olderTs, {
      force: true,
      onPersistResult: (r) => { persistRes5 = r; }
    });
    assert.equal(persistRes5?.ok, false);
    assert.equal(persistRes5?.rejected, true, 'Older bundle must be rejected with 409 by DO');
    assert.equal(b5.bundleId, b4.bundleId, 'Must return canonical newer DO bundle');
    assert.equal(counts.kvPuts, 0, 'Older rejected bundle MUST NOT overwrite KV');
    assert.equal(JSON.parse(kvMap.get('charts:bundle:v1')).bundleId, b4.bundleId);
  } finally {
    Date.now = origDateNow;
    globalThis.fetch = origFetch;
  }
});

test('worker-modules (Fix G): Durable Object history-cache LRU persists across restarts, upgrades legacy storage, and stays bounded under concurrency', async () => {
  const { MAX_DO_HISTORY_CACHE_ENTRIES, HISTORY_CACHE_LRU_KEY } = await import('../src/worker/coordinator/price-coordinator.js');
  const doStore = new Map();
  let listCalls = 0;
  let lruPutCalls = 0;

  const makeState = () => ({
    storage: {
      async get(key) {
        return doStore.has(key) ? structuredClone(doStore.get(key)) : undefined;
      },
      async put(key, val) {
        if (key === HISTORY_CACHE_LRU_KEY) lruPutCalls++;
        doStore.set(key, structuredClone(val));
      },
      async delete(key) {
        return doStore.delete(key);
      },
      async list(opts = {}) {
        listCalls++;
        const prefix = opts?.prefix || '';
        const out = new Map();
        for (const [k, v] of doStore.entries()) {
          if (!prefix || k.startsWith(prefix)) {
            out.set(k, structuredClone(v));
          }
        }
        return out;
      }
    }
  });

  const makeEntry = (id, range, at) => ({
    at,
    sig: `${id}:${range}:${at}`,
    cacheVersion: 1,
    kvWrittenAt: 0,
    payload: { id, range, currency: 'USDT', points: [{ t: at - 60, v: 100 }, { t: at, v: 101 }] }
  });

  const countHistKeys = () => Array.from(doStore.keys()).filter((k) => k.startsWith('hist_cache:v1:')).length;

  // 1. Fill exactly MAX_DO_HISTORY_CACHE_ENTRIES (150) entries
  const do1 = new PriceCoordinator(makeState(), {});
  const baseTs = 1775600000;
  for (let i = 0; i < MAX_DO_HISTORY_CACHE_ENTRIES; i++) {
    const id = `asset_${String(i).padStart(3, '0')}`;
    await do1._putHistoryCacheEntry(id, '1D', makeEntry(id, '1D', baseTs + i));
  }
  assert.equal(countHistKeys(), MAX_DO_HISTORY_CACHE_ENTRIES);
  assert.equal(doStore.get(HISTORY_CACHE_LRU_KEY)?.length, MAX_DO_HISTORY_CACHE_ENTRIES);

  // 2. Touch the oldest entry (asset_000:1D) so it moves to tail; repeated read at tail does 0 extra LRU puts
  const hit1 = await do1._getHistoryCacheEntry('asset_000', '1D');
  assert.ok(hit1?.payload?.points?.length === 2);
  const lruAfterTouch = doStore.get(HISTORY_CACHE_LRU_KEY);
  assert.equal(lruAfterTouch[lruAfterTouch.length - 1], 'asset_000:1D');
  const putsBeforeSecondRead = lruPutCalls;
  await do1._getHistoryCacheEntry('asset_000', '1D');
  assert.equal(lruPutCalls, putsBeforeSecondRead, 'Reading tail key again must not incur extra LRU storage write');

  // 3. Simulate DO restart (fresh PriceCoordinator instance backed by same doStore)
  listCalls = 0;
  const do2 = new PriceCoordinator(makeState(), {});
  for (let i = 150; i < 155; i++) {
    const id = `asset_${String(i).padStart(3, '0')}`;
    await do2._putHistoryCacheEntry(id, '1D', makeEntry(id, '1D', baseTs + i));
  }
  assert.equal(listCalls, 0, 'Restart with persisted LRU index must NOT scan all storage keys via storage.list()');
  assert.equal(countHistKeys(), MAX_DO_HISTORY_CACHE_ENTRIES, 'Storage keys must remain strictly bounded after restart');
  assert.equal(doStore.has('hist_cache:v1:asset_000:1D'), true, 'Recently touched asset_000 must survive eviction across restart');
  for (let i = 1; i <= 5; i++) {
    const id = `asset_${String(i).padStart(3, '0')}`;
    assert.equal(doStore.has(`hist_cache:v1:${id}:1D`), false, `Oldest untouched key ${id} must be evicted from persistent storage`);
  }
  for (let i = 150; i < 155; i++) {
    const id = `asset_${String(i).padStart(3, '0')}`;
    assert.equal(doStore.has(`hist_cache:v1:${id}:1D`), true, `Newly written key ${id} must remain in storage`);
  }

  // 4. Legacy upgrade: DO restarts with > cap hist_cache:v1:* keys and NO persisted hist_cache:lru:v1
  doStore.clear();
  for (let i = 0; i < MAX_DO_HISTORY_CACHE_ENTRIES + 5; i++) {
    const id = `legacy_${String(i).padStart(3, '0')}`;
    doStore.set(`hist_cache:v1:${id}:1D`, makeEntry(id, '1D', baseTs + i * 10));
  }
  listCalls = 0;
  const doLegacy = new PriceCoordinator(makeState(), {});
  await doLegacy._putHistoryCacheEntry('legacy_new', '1D', makeEntry('legacy_new', '1D', baseTs + 99999));
  assert.equal(listCalls, 1, 'Legacy upgrade reconstructs LRU index once via storage.list()');
  assert.equal(countHistKeys(), MAX_DO_HISTORY_CACHE_ENTRIES, 'Legacy excess entries must be evicted down to cap');
  assert.equal(doStore.has('hist_cache:v1:legacy_000:1D'), false, 'Oldest legacy entry must be evicted');
  assert.equal(doStore.has('hist_cache:v1:legacy_005:1D'), false, '6th oldest legacy entry must be evicted');
  assert.equal(doStore.has('hist_cache:v1:legacy_006:1D'), true, 'Newer legacy entry must remain');
  assert.equal(doStore.has('hist_cache:v1:legacy_new:1D'), true, 'Freshly written entry must remain');
  assert.equal(doStore.get(HISTORY_CACHE_LRU_KEY)?.length, MAX_DO_HISTORY_CACHE_ENTRIES);

  // 5. Concurrent writes near cap must stay consistent and never delete freshly written keys
  const concurrentIds = Array.from({ length: 10 }, (_, idx) => `conc_${String(idx).padStart(2, '0')}`);
  await Promise.all(
    concurrentIds.map((id, idx) =>
      doLegacy._putHistoryCacheEntry(id, '1D', makeEntry(id, '1D', baseTs + 200000 + idx))
    )
  );
  assert.equal(countHistKeys(), MAX_DO_HISTORY_CACHE_ENTRIES, 'Concurrent writes must stay strictly at cap');
  assert.equal(doStore.get(HISTORY_CACHE_LRU_KEY)?.length, MAX_DO_HISTORY_CACHE_ENTRIES);
  for (const id of concurrentIds) {
    assert.equal(doStore.has(`hist_cache:v1:${id}:1D`), true, `Concurrent key ${id} must not be lost`);
  }

  // 6. /clear removes both hist_cache:v1:* entries and hist_cache:lru:v1
  const clearRes = await doLegacy.fetch(new Request('https://do.internal/clear', { method: 'POST', body: '{}' }));
  assert.equal(clearRes.status, 200);
  assert.equal(countHistKeys(), 0);
  assert.equal(doStore.has(HISTORY_CACHE_LRU_KEY), false);
});

test('worker-modules (Fix I): daily cleanup clears full 7,776-row peak day in one default run, resumes partial backlog cleanly, is idempotent, and preserves 7d/365d/permanent boundaries', async () => {
  __resetWorkerStateForTests();
  const dbRaw = new DatabaseSync(':memory:');
  dbRaw.exec(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'schema.sql'), 'utf8'));
  const { env } = createStage4InstrumentedEnv(dbRaw);
  await ensureDatabaseMigrations(env);

  const now = 1775606400; // exact UTC midnight
  const DAY = 86400;
  const dayMinus8Start = now - 8 * DAY; // expired raw (>7d)
  const dayMinus3Ts = now - 3 * DAY + 3600; // recent raw (<=7d, must stay)
  const dayMinus370Start = now - 370 * DAY; // expired hourly (>365d, must roll to daily & prune)
  const dayMinus30Start = now - 30 * DAY; // active hourly (<=365d, must stay)

  assert.equal(D1_HISTORY_ASSET_IDS.length, 27, 'Expected 27 D1 history assets (usdt + 26 domestic)');

  // 1. Seed a FULL peak day of 27 assets × 288 5-minute ticks = 7,776 expired raw rows + 27 recent raw rows
  dbRaw.exec('BEGIN');
  const insRaw = dbRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)');
  for (let aIdx = 0; aIdx < D1_HISTORY_ASSET_IDS.length; aIdx++) {
    const id = D1_HISTORY_ASSET_IDS[aIdx];
    const basePrice = 10000 + aIdx * 1000;
    for (let tick = 0; tick < 288; tick++) {
      const ts = dayMinus8Start + tick * 300;
      insRaw.run(id, ts, basePrice + tick, 'nerkhara');
    }
    insRaw.run(id, dayMinus3Ts, basePrice + 5000, 'nerkhara');
  }
  // Seed expired hourly (>365d) & active hourly (<=365d)
  const insHr = dbRaw.prepare(
    'INSERT INTO price_history_hourly (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, updated_at, open_ts, close_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  for (let aIdx = 0; aIdx < D1_HISTORY_ASSET_IDS.length; aIdx++) {
    const id = D1_HISTORY_ASSET_IDS[aIdx];
    const basePrice = 10000 + aIdx * 1000;
    insHr.run(id, dayMinus370Start + 3600, basePrice + 50, basePrice, basePrice + 80, basePrice - 10, 12, 'nerkhara', now - 370 * DAY, dayMinus370Start + 3600, dayMinus370Start + 6900);
    insHr.run(id, dayMinus30Start + 3600, basePrice + 150, basePrice + 100, basePrice + 180, basePrice + 90, 12, 'nerkhara', now - 30 * DAY, dayMinus30Start + 3600, dayMinus30Start + 6900);
  }
  dbRaw.exec('COMMIT');

  // 2. Run ONE default daily cleanup (must clear all 7,776 expired raw rows + 27 expired hourly rows!)
  const run1 = await rollupAndPrunePriceHistory(env, { nowSec: now });
  assert.equal(run1.ok, true, `Default daily cleanup must succeed: ${JSON.stringify(run1.errors)}`);
  assert.equal(run1.deletedRaw, 7776, 'Single default run must clear full 7,776-row peak day');
  assert.equal(run1.hasMoreRaw, false, 'No expired raw backlog should remain after single default peak-day run');
  assert.equal(run1.deletedHourly, 27, 'Expired hourly rows (>365d) must be pruned after daily verification');
  assert.equal(run1.hasMoreHourly, false);

  // Verify retention boundaries in SQLite
  const remExpiredRaw = dbRaw.prepare('SELECT COUNT(*) AS c FROM price_history_v2 WHERE t < ?').get(now - 7 * DAY).c;
  const remRecentRaw = dbRaw.prepare('SELECT COUNT(*) AS c FROM price_history_v2 WHERE t >= ?').get(now - 7 * DAY).c;
  const day8Hourly = dbRaw.prepare('SELECT COUNT(*) AS c FROM price_history_hourly WHERE bucket_ts >= ? AND bucket_ts < ?').get(dayMinus8Start, dayMinus8Start + DAY).c;
  const day8Daily = dbRaw.prepare('SELECT COUNT(*) AS c FROM price_history_daily WHERE day_ts = ?').get(dayMinus8Start).c;
  const day370Hourly = dbRaw.prepare('SELECT COUNT(*) AS c FROM price_history_hourly WHERE bucket_ts < ?').get(now - 365 * DAY).c;
  const day30Hourly = dbRaw.prepare('SELECT COUNT(*) AS c FROM price_history_hourly WHERE bucket_ts >= ? AND bucket_ts < ?').get(dayMinus30Start, dayMinus30Start + DAY).c;
  const day370Daily = dbRaw.prepare('SELECT COUNT(*) AS c FROM price_history_daily WHERE day_ts = ?').get(dayMinus370Start).c;
  assert.equal(remExpiredRaw, 0, 'All expired raw rows (>7d) must be deleted');
  assert.equal(remRecentRaw, 27, 'Recent raw rows (<=7d) must be preserved');
  assert.equal(day8Hourly, 27 * 24, 'All 648 hourly summaries for day -8 must exist');
  assert.equal(day8Daily, 27, 'All 27 daily summaries for day -8 must exist');
  assert.equal(day370Hourly, 0, 'Expired hourly rows (>365d) must be deleted');
  assert.equal(day30Hourly, 27, 'Active hourly rows (<=365d) must be preserved');
  assert.equal(day370Daily, 27, 'Permanent daily summaries for day -370 must be preserved');

  // Verify exact open/close for usd on day -8 (tick 0 = 11000, tick 287 = 11287)
  const usdIdx = D1_HISTORY_ASSET_IDS.indexOf('usd');
  const usdBase = 10000 + usdIdx * 1000;
  const usdDay8 = dbRaw.prepare("SELECT open_price, high_price, low_price, price, open_ts, close_ts, samples FROM price_history_daily WHERE asset_id = 'usd' AND day_ts = ?").get(dayMinus8Start);
  assert.equal(usdDay8.open_price, usdBase);
  assert.equal(usdDay8.price, usdBase + 287);
  assert.equal(usdDay8.high_price, usdBase + 287);
  assert.equal(usdDay8.low_price, usdBase);
  assert.equal(usdDay8.open_ts, dayMinus8Start);
  assert.equal(usdDay8.close_ts, dayMinus8Start + 287 * 300);
  assert.equal(usdDay8.samples, 288);

  // 3. Idempotent re-run performs zero redundant writes/deletes
  const runRepeat = await rollupAndPrunePriceHistory(env, { nowSec: now });
  assert.equal(runRepeat.ok, true);
  assert.equal(runRepeat.deletedRaw, 0);
  assert.equal(runRepeat.deletedHourly, 0);
  assert.equal(runRepeat.rolledHourly, 0);
  assert.equal(runRepeat.rolledDaily, 0);
  assert.equal(runRepeat.hasMoreRaw, false);
  assert.equal(runRepeat.hasMoreHourly, false);

  // 4. Partial / interrupted cleanup resumes cleanly without data loss
  const dayMinus9Start = now - 9 * DAY;
  dbRaw.exec('BEGIN');
  for (let aIdx = 0; aIdx < D1_HISTORY_ASSET_IDS.length; aIdx++) {
    const id = D1_HISTORY_ASSET_IDS[aIdx];
    const basePrice = 9000 + aIdx * 500;
    for (let tick = 0; tick < 120; tick++) {
      insRaw.run(id, dayMinus9Start + tick * 300, basePrice + tick, 'nerkhara');
    }
  }
  dbRaw.exec('COMMIT');
  // 27 * 120 = 3,240 expired rows; limit to 2 small batches to simulate partial run
  const partialRun = await rollupAndPrunePriceHistory(env, { nowSec: now, batchLimit: 500, maxBatches: 2 });
  assert.equal(partialRun.ok, true);
  assert.ok(partialRun.deletedRaw > 0 && partialRun.deletedRaw < 3240, `Expected partial cleanup, deleted ${partialRun.deletedRaw}`);
  assert.equal(partialRun.hasMoreRaw, true, 'Partial run must report hasMoreRaw=true when backlog remains');

  // Resume with default settings -> finishes remaining backlog cleanly
  const resumeRun = await rollupAndPrunePriceHistory(env, { nowSec: now });
  assert.equal(resumeRun.ok, true);
  assert.equal(partialRun.deletedRaw + resumeRun.deletedRaw, 3240, 'Resumed run must clear exact remaining rows');
  assert.equal(resumeRun.hasMoreRaw, false);
  const remDay9Raw = dbRaw.prepare('SELECT COUNT(*) AS c FROM price_history_v2 WHERE t < ?').get(now - 7 * DAY).c;
  const day9Daily = dbRaw.prepare('SELECT COUNT(*) AS c FROM price_history_daily WHERE day_ts = ?').get(dayMinus9Start).c;
  assert.equal(remDay9Raw, 0);
  assert.equal(day9Daily, 27, 'All 27 daily summaries for resumed day -9 must exist');
});

test('worker-modules (Fix D final audit): corrects daily high/low only on verified full-day retained data, protects incomplete/imported daily rows, blocks deletion on daily write/verify failures, and recovers cleanly', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const dbRaw = new DatabaseSync(':memory:');
  dbRaw.exec(schemaSql);
  const { env } = createStage4InstrumentedEnv(dbRaw);
  await ensureDatabaseMigrations(env, { force: true });

  const DAY = 86400;
  const baseDay = Math.floor(1775606400 / DAY) * DAY; // exact UTC midnight
  const now = baseDay + 18 * 3600; // 18:00 UTC on baseDay (recentWindowHours=48 starts at baseDay - 30h <= baseDay)

  // A. Incorrect daily high_price (199000) from erroneous raw spike inside 7d -> corrected to 91800 in BOTH hourly and daily!
  const h08 = baseDay + 8 * 3600;
  const h10 = baseDay + 10 * 3600;
  const h14 = baseDay + 14 * 3600;
  dbRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', h08 + 600, 91000, 'nerkhara');
  dbRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', h10 + 1200, 199000, 'nerkhara');
  dbRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', h14 + 1800, 91800, 'nerkhara');

  const rInit = await rollupAndPrunePriceHistory(env, { nowSec: now, recentWindowHours: 48 });
  assert.equal(rInit.ok, true);
  assert.equal(
    dbRaw.prepare("SELECT high_price FROM price_history_daily WHERE asset_id='usd' AND day_ts=?").get(baseDay).high_price,
    199000
  );

  // Correct erroneous raw spike (199000 -> 91400) and re-run rollup
  dbRaw.prepare("UPDATE price_history_v2 SET price=91400 WHERE asset_id='usd' AND t=?").run(h10 + 1200);
  const rFixedHigh = await rollupAndPrunePriceHistory(env, { nowSec: now, recentWindowHours: 48 });
  assert.equal(rFixedHigh.ok, true);
  const hourlyFixedHigh = dbRaw.prepare("SELECT high_price, low_price, price FROM price_history_hourly WHERE asset_id='usd' AND bucket_ts=?").get(h10);
  const dailyFixedHigh = dbRaw.prepare("SELECT open_price, high_price, low_price, price, samples, open_ts, close_ts FROM price_history_daily WHERE asset_id='usd' AND day_ts=?").get(baseDay);
  assert.equal(hourlyFixedHigh.high_price, 91400, 'Hourly high_price must update after raw spike correction');
  assert.equal(dailyFixedHigh.high_price, 91800, 'Daily high_price MUST be corrected from 199000 to 91800 on verified full-day retained data');
  assert.equal(dailyFixedHigh.low_price, 91000);
  assert.equal(dailyFixedHigh.open_price, 91000);
  assert.equal(dailyFixedHigh.price, 91800);
  assert.equal(dailyFixedHigh.samples, 3);

  // B. Incorrect daily low_price (1000) from erroneous raw drop inside 7d -> corrected to 91000 in BOTH hourly and daily!
  dbRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('eur', h08 + 600, 95000, 'nerkhara');
  dbRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('eur', h10 + 1200, 1000, 'nerkhara');
  dbRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('eur', h14 + 1800, 96200, 'nerkhara');
  const rLowInit = await rollupAndPrunePriceHistory(env, { nowSec: now, recentWindowHours: 48 });
  assert.equal(rLowInit.ok, true);
  assert.equal(
    dbRaw.prepare("SELECT low_price FROM price_history_daily WHERE asset_id='eur' AND day_ts=?").get(baseDay).low_price,
    1000
  );

  dbRaw.prepare("UPDATE price_history_v2 SET price=95400 WHERE asset_id='eur' AND t=?").run(h10 + 1200);
  const rFixedLow = await rollupAndPrunePriceHistory(env, { nowSec: now, recentWindowHours: 48 });
  assert.equal(rFixedLow.ok, true);
  const dailyFixedLow = dbRaw.prepare("SELECT open_price, high_price, low_price, price, samples FROM price_history_daily WHERE asset_id='eur' AND day_ts=?").get(baseDay);
  assert.equal(dailyFixedLow.low_price, 95000, 'Daily low_price MUST be corrected from 1000 to 95000 on verified full-day retained data');
  assert.equal(dailyFixedLow.high_price, 96200);
  assert.equal(dailyFixedLow.samples, 3);

  // C. Incomplete hourly / richer pre-existing daily summary (e.g., imported daily with samples=10 while raw/hourly only has 2 ticks)
  //    MUST NOT overwrite daily high/low/open/close/samples even when full day is scanned inside 7d!
  dbRaw.prepare(
    'INSERT INTO price_history_daily (asset_id, day_ts, price, open_price, high_price, low_price, samples, src, updated_at, open_ts, close_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('gbp', baseDay, 118000, 114000, 125000, 110000, 10, 'nerkhara', now - 100, h08 + 300, h14 + 3000);
  dbRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('gbp', h10 + 600, 116000, 'nerkhara');
  dbRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('gbp', baseDay + 12 * 3600 + 600, 117000, 'nerkhara');
  const rImportedSafe = await rollupAndPrunePriceHistory(env, { nowSec: now, recentWindowHours: 48 });
  assert.equal(rImportedSafe.ok, true);
  const gbpDaily = dbRaw.prepare("SELECT open_price, high_price, low_price, price, samples, open_ts, close_ts FROM price_history_daily WHERE asset_id='gbp' AND day_ts=?").get(baseDay);
  assert.equal(gbpDaily.high_price, 125000, 'Richer pre-existing daily high_price must be preserved');
  assert.equal(gbpDaily.low_price, 110000, 'Richer pre-existing daily low_price must be preserved');
  assert.equal(gbpDaily.open_price, 114000);
  assert.equal(gbpDaily.price, 118000);
  assert.equal(gbpDaily.samples, 10);

  // Also verify extra stale hourly row without matching raw ticks causes Condition 3 parity check to reject full overwrite
  dbRaw.prepare('INSERT INTO price_history_hourly (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, updated_at, open_ts, close_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'usd',
    baseDay + 2 * 3600,
    99900,
    99900,
    99900,
    99900,
    1,
    'nerkhara',
    now - 50,
    baseDay + 2 * 3600 + 60,
    baseDay + 2 * 3600 + 60
  );
  const rExtraHourly = await rollupAndPrunePriceHistory(env, { nowSec: now, recentWindowHours: 48 });
  assert.equal(rExtraHourly.ok, true);
  const usdDailyWithExtraHour = dbRaw.prepare("SELECT high_price, samples FROM price_history_daily WHERE asset_id='usd' AND day_ts=?").get(baseDay);
  assert.equal(usdDailyWithExtraHour.high_price, 99900, 'Extra hourly row not in raw must merge conservatively instead of dropping its extreme');
  assert.equal(usdDailyWithExtraHour.samples, 4);

  // J, K, L — Deterministic fault injection on D1 daily persistence & read-back verification + recovery:
  const expiredRawDay = baseDay - 10 * DAY; // > 7d old
  const expiredHourlyDay = baseDay - 380 * DAY; // > 365d old
  dbRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('aed', expiredRawDay + 3600 + 60, 24500, 'nerkhara');
  dbRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('aed', expiredRawDay + 3600 + 600, 25100, 'nerkhara');
  dbRaw.prepare(
    'INSERT INTO price_history_hourly (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, updated_at, open_ts, close_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('aed', expiredHourlyDay + 7200, 22300, 22000, 22600, 21900, 4, 'nerkhara', expiredHourlyDay + 7800, expiredHourlyDay + 7260, expiredHourlyDay + 7800);

  let faultMode = 'none'; // 'daily_write_throw' | 'daily_read_empty' | 'daily_silent_drop' | 'none'
  const baseDb = env.DB;
  const faultEnv = {
    ...env,
    DB: {
      prepare(sql) {
        const stmt = baseDb.prepare(sql);
        const wrap = {
          _sql: sql,
          _stmt: stmt,
          bind(...args) {
            this._stmt = stmt.bind(...args);
            return this;
          },
          async first() {
            return this._stmt.first();
          },
          async all() {
            if (faultMode === 'daily_read_empty' && /FROM\s+price_history_daily/i.test(sql)) {
              return { results: [] };
            }
            return this._stmt.all();
          },
          async run() {
            if (faultMode === 'daily_write_throw' && /INSERT\s+INTO\s+price_history_daily/i.test(sql)) {
              throw new Error('simulated_daily_insert_failure');
            }
            if (faultMode === 'daily_silent_drop' && /INSERT\s+INTO\s+price_history_daily/i.test(sql)) {
              return { success: true };
            }
            return this._stmt.run();
          }
        };
        return wrap;
      },
      async batch(stmts) {
        for (const s of stmts) {
          if (faultMode === 'daily_write_throw' && /INSERT\s+INTO\s+price_history_daily/i.test(s._sql || '')) {
            throw new Error('simulated_daily_batch_write_failure');
          }
        }
        const filtered =
          faultMode === 'daily_silent_drop'
            ? stmts.filter((s) => !/INSERT\s+INTO\s+price_history_daily/i.test(s._sql || ''))
            : stmts;
        if (!filtered.length) return [];
        return baseDb.batch(filtered.map((s) => s._stmt || s));
      }
    }
  };

  // J. Failed daily INSERT/UPDATE MUST block source deletion (both expired raw AND expired hourly)!
  faultMode = 'daily_write_throw';
  const rWriteFail = await rollupAndPrunePriceHistory(faultEnv, { nowSec: now, skipEnsureSchema: true });
  assert.equal(rWriteFail.ok, false, 'Rollup must report ok:false when daily write throws');
  assert.equal(rWriteFail.deletedRaw, 0, 'Expired raw rows MUST NOT be deleted when daily INSERT/UPDATE fails');
  assert.equal(rWriteFail.deletedHourly, 0, 'Expired hourly rows MUST NOT be deleted when daily INSERT/UPDATE fails');
  assert.equal(rWriteFail.skippedUnverifiedRaw, 2);
  assert.equal(rWriteFail.skippedUnverifiedHourly, 1);
  assert.equal(dbRaw.prepare("SELECT COUNT(*) AS c FROM price_history_v2 WHERE asset_id='aed' AND t < ?").get(now - 7 * DAY).c, 2);
  assert.equal(dbRaw.prepare("SELECT COUNT(*) AS c FROM price_history_hourly WHERE asset_id='aed' AND bucket_ts < ?").get(now - 365 * DAY).c, 1);

  // K1. Silent daily write drop (no exception thrown, but daily row never persisted) -> read-back verification blocks deletion!
  faultMode = 'daily_silent_drop';
  const rSilentDrop = await rollupAndPrunePriceHistory(faultEnv, { nowSec: now, skipEnsureSchema: true });
  assert.equal(rSilentDrop.ok, false, 'Rollup must report ok:false when daily read-back fails');
  assert.equal(rSilentDrop.deletedRaw, 0, 'Expired raw rows MUST NOT be deleted when daily row is missing on read-back');
  assert.equal(rSilentDrop.deletedHourly, 0, 'Expired hourly rows MUST NOT be deleted when daily row is missing on read-back');
  assert.equal(dbRaw.prepare("SELECT COUNT(*) AS c FROM price_history_v2 WHERE asset_id='aed' AND t < ?").get(now - 7 * DAY).c, 2);
  assert.equal(dbRaw.prepare("SELECT COUNT(*) AS c FROM price_history_hourly WHERE asset_id='aed' AND bucket_ts < ?").get(now - 365 * DAY).c, 1);

  // K2. Silent UPDATE drop against a PRE-EXISTING daily row (daily row exists with stale narrower high=24600,
  //     missing new expired raw tick 25100) -> tightened read-back verification catches stale high_price and blocks deletion!
  dbRaw.prepare(
    'INSERT INTO price_history_daily (asset_id, day_ts, price, open_price, high_price, low_price, samples, src, updated_at, open_ts, close_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('aed', expiredRawDay, 24500, 24500, 24600, 24400, 1, 'nerkhara', now - 200, expiredRawDay + 3600 + 60, expiredRawDay + 3600 + 60);
  faultMode = 'daily_silent_drop';
  const rStaleReadback = await rollupAndPrunePriceHistory(faultEnv, { nowSec: now, skipEnsureSchema: true });
  assert.equal(rStaleReadback.ok, false);
  assert.equal(rStaleReadback.skippedUnverifiedRaw, 1, 'Expired raw tick 25100 whose high was not persisted to daily must be blocked from deletion');
  assert.equal(
    dbRaw.prepare("SELECT COUNT(*) AS c FROM price_history_v2 WHERE asset_id='aed' AND t = ?").get(expiredRawDay + 3600 + 600).c,
    1,
    'Unpersisted expired raw tick 25100 must remain intact in price_history_v2'
  );

  // K3. Read-back query returning empty results MUST block source deletion!
  faultMode = 'daily_read_empty';
  const rEmptyReadback = await rollupAndPrunePriceHistory(faultEnv, { nowSec: now, skipEnsureSchema: true });
  assert.equal(rEmptyReadback.ok, false);
  assert.equal(rEmptyReadback.deletedRaw, 0);
  assert.equal(rEmptyReadback.deletedHourly, 0);

  // L. Recovery after simulated persistence failure -> clears faults, writes & verifies daily summaries, deletes expired rows cleanly!
  faultMode = 'none';
  const rRecover = await rollupAndPrunePriceHistory(faultEnv, { nowSec: now, skipEnsureSchema: true });
  assert.equal(rRecover.ok, true, `Recovery rollup must succeed: ${JSON.stringify(rRecover.errors)}`);
  assert.equal(rRecover.deletedRaw, 1, 'Remaining unverified expired raw tick (25100) must now be cleaned up');
  assert.equal(rRecover.deletedHourly, 1, 'Expired hourly row must now be cleaned up after daily verification');
  const recoveredRawDay = dbRaw.prepare("SELECT high_price, low_price, price FROM price_history_daily WHERE asset_id='aed' AND day_ts=?").get(expiredRawDay);
  const recoveredHourlyDay = dbRaw.prepare("SELECT open_price, high_price, low_price, price, samples FROM price_history_daily WHERE asset_id='aed' AND day_ts=?").get(expiredHourlyDay);
  assert.equal(recoveredRawDay.high_price, 25100);
  assert.equal(recoveredRawDay.price, 25100);
  assert.equal(recoveredHourlyDay.open_price, 22000);
  assert.equal(recoveredHourlyDay.high_price, 22600);
  assert.equal(recoveredHourlyDay.low_price, 21900);
  assert.equal(recoveredHourlyDay.price, 22300);
  assert.equal(recoveredHourlyDay.samples, 4);
  assert.equal(dbRaw.prepare("SELECT COUNT(*) AS c FROM price_history_v2 WHERE asset_id='aed' AND t < ?").get(now - 7 * DAY).c, 0);
  assert.equal(dbRaw.prepare("SELECT COUNT(*) AS c FROM price_history_hourly WHERE asset_id='aed' AND bucket_ts < ?").get(now - 365 * DAY).c, 0);
});

test('worker-modules (Fix B final audit): warm-isolate crypto updates persist to KV, KV write failures never increment metrics or poison unchanged-cache, and repeated runs stay bounded', async () => {
  __resetWorkerStateForTests();
  const { getKvMetrics, resetKvMetrics } = await import('../src/worker.js');
  const { writePricesKvSnapshot, writeSparksKvSnapshot } = await import('../src/worker/market/snapshots.js');
  const { writeHistoryBundleKv } = await import('../src/worker/market/history.js');

  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const dbRaw = new DatabaseSync(':memory:');
  dbRaw.exec(schemaSql);
  const { env, counts, kvMap } = createStage4InstrumentedEnv(dbRaw);

  const origDateNow = Date.now;
  const origFetch = globalThis.fetch;
  let fakeNowMs = Date.parse('2026-12-09T12:00:00.000Z');
  let sourceUpdatedMs = fakeNowMs;
  Date.now = () => fakeNowMs;

  let liveUsd = 91000;
  let liveUsdt = 91200;
  let liveBtc = 95000;

  let failKvPuts = false;
  const baseKvPut = env.PRICES_KV.put.bind(env.PRICES_KV);
  env.PRICES_KV.put = async (k, v, opts) => {
    if (failKvPuts) {
      throw new Error('simulated_kv_quota_or_network_error');
    }
    return baseKvPut(k, v, opts);
  };

  globalThis.fetch = async (input) => {
    const u = String(input);
    const srcSec = Math.floor(sourceUpdatedMs / 1000);
    const iso = new Date(sourceUpdatedMs).toISOString();
    if (u.includes('nerkhara.com/api/v1/latest')) {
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
      const extraTickers = Array.from({ length: 15 }, (_, idx) => ({
        symbol: `COIN${idx + 1}-USDT`,
        last: String(100 + idx),
        changeRate: '0.01',
        volValue: '200000'
      }));
      return new Response(JSON.stringify({
        data: {
          time: sourceUpdatedMs,
          ticker: [
            { symbol: 'BTC-USDT', last: String(liveBtc), changeRate: '0.01', volValue: '500000' },
            ...extraTickers
          ]
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://api.kucoin.com/api/v1/market/candles?')) {
      return new Response(JSON.stringify({
        data: [
          [String(srcSec - 7200), String(liveBtc - 50), String(liveBtc - 20)],
          [String(srcSec - 3600), String(liveBtc - 20), String(liveBtc)]
        ]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://api.wallex.ir/v1/udf/history?')) {
      return new Response(JSON.stringify({
        s: 'ok',
        t: [srcSec - 1200, srcSec - 900, srcSec - 300],
        c: [liveUsdt - 40, liveUsdt - 20, liveUsdt]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    // 1. Initial warm Cron writes 3 KV keys cleanly
    resetKvMetrics();
    counts.reset();
    await runCron(env);
    assert.equal(counts.kvPuts, 3);
    assert.equal(getKvMetrics().puts.total, 3);
    assert.equal(JSON.parse(kvMap.get('prices:snapshot:v1')).items.btc.price, 95000);

    // 2. Repeated executions with completely unchanged data in warm isolate -> 0 KV puts!
    counts.reset();
    resetKvMetrics();
    for (let i = 0; i < 4; i++) {
      fakeNowMs += 300 * 1000;
      await runCron(env);
    }
    assert.equal(counts.kvPuts, 0, 'Repeated unchanged Cron runs in warm isolate must perform 0 KV puts');
    assert.equal(getKvMetrics().puts.total, 0);

    // 3. Warm-isolate crypto-only price change (domestic unchanged so lastHistory unchanged!) after >= 15 min:
    //    syncIsolateSnapshot MUST NOT poison lastKvSnapshotSig and block writing updated BTC price to KV!
    fakeNowMs += 300 * 1000; // now >= 20 min after initial KV write (> 900s minInterval)
    sourceUpdatedMs = fakeNowMs;
    liveBtc = 98400;
    counts.reset();
    resetKvMetrics();
    await runCron(env);
    assert.equal(JSON.parse(kvMap.get('prices:snapshot:v1')).items.btc.price, 98400, 'Warm-isolate crypto-only price change MUST be written to KV');
    assert.equal(getKvMetrics().puts.pricesSnapshot, 1);

    // 4. Failed KV puts MUST NOT report written:true, MUST NOT increment recordKvPut, and MUST NOT poison lastKvSnapshotSig!
    fakeNowMs += 1000 * 1000;
    const nowSec = Math.floor(fakeNowMs / 1000);
    const nextPrices = JSON.parse(kvMap.get('prices:snapshot:v1'));
    nextPrices.checkedAt = nowSec;
    nextPrices.updatedAt = nowSec;
    nextPrices.items.btc.price = 99100;
    const nextSparks = JSON.parse(kvMap.get('sparks:snapshot:v1'));
    nextSparks.checkedAt = nowSec;
    nextSparks.updatedAt = nowSec;
    nextSparks.sparks.btc.p = [...nextSparks.sparks.btc.p, [nowSec, 99100]];
    const nextBundle = JSON.parse(kvMap.get('charts:bundle:v1'));
    nextBundle.checkedAt = nowSec;
    nextBundle.updatedAt = nowSec;
    nextBundle.sig = 'changed_sig_after_fail';
    nextBundle.bundleId = `hbundle_${nowSec}_99`;

    failKvPuts = true;
    counts.reset();
    resetKvMetrics();
    const pFail = await writePricesKvSnapshot(env, nextPrices, true);
    const sFail = await writeSparksKvSnapshot(env, nextSparks, true);
    const bFail = await writeHistoryBundleKv(env, nextBundle, true);
    assert.equal(pFail, false, 'Failed prices KV write must return false');
    assert.equal(sFail, false, 'Failed sparks KV write must return false');
    assert.equal(bFail.ok, false, 'Failed bundle KV write must return ok:false');
    assert.equal(bFail.written, false);
    assert.equal(counts.kvPuts, 0, 'Failed KV writes must not succeed');
    assert.equal(getKvMetrics().puts.total, 0, 'Failed KV writes must NEVER increment isolate KV put metrics');

    // 5. Recovery immediately after KV write failure -> same changed payloads now write cleanly (not falsely marked unchanged!)
    failKvPuts = false;
    const pRetry = await writePricesKvSnapshot(env, nextPrices, true);
    const sRetry = await writeSparksKvSnapshot(env, nextSparks, true);
    const bRetry = await writeHistoryBundleKv(env, nextBundle, true);
    assert.equal(pRetry, true, 'Retry after failed prices KV write must persist');
    assert.equal(sRetry, true, 'Retry after failed sparks KV write must persist');
    assert.equal(bRetry.written, true, 'Retry after failed bundle KV write must persist');
    assert.equal(counts.kvPuts, 3);
    assert.equal(getKvMetrics().puts.total, 3);
    assert.equal(JSON.parse(kvMap.get('prices:snapshot:v1')).items.btc.price, 99100);
  } finally {
    Date.now = origDateNow;
    globalThis.fetch = origFetch;
  }
});

test('worker-modules (Storefront Parity): canonical 1D history matches sparks with 0 external fetches, Cron respects Free Tier subrequest budget, and DO shards large bundles safely', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const dbRaw = new DatabaseSync(':memory:');
  dbRaw.exec(schemaSql);

  const now = Math.floor(Date.now() / 1000);
  for (let h = 24; h >= 1; h--) {
    dbRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', now - h * 3600, 91000 + (24 - h) * 30, 'nerkhara');
    dbRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('gold18', now - h * 3600, 6200000 + (24 - h) * 5000, 'nerkhara');
  }

  const { env, doStore, kvMap } = createStage4InstrumentedEnv(dbRaw);
  let klineFetchCount = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const u = typeof input === 'string' ? input : input?.url || '';
    if (u === 'https://nerkhara.com/api/v1/latest.json') {
      const iso = new Date().toISOString();
      return new Response(JSON.stringify({
        stale: false,
        generated_utc: iso,
        items: [
          { id: 'usd', price: 91800, unit: 'IRT', updated_utc: iso },
          { id: 'usdt', price: 92000, unit: 'IRT', updated_utc: iso },
          { id: 'gold-18k', price: 6330000, unit: 'IRT', updated_utc: iso }
        ]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'https://api.kucoin.com/api/v1/market/allTickers') {
      const ticker = [
        { symbol: 'BTC-USDT', last: '96000', changeRate: '0.02', volValue: '9999999' },
        { symbol: 'ETH-USDT', last: '3400', changeRate: '0.01', volValue: '8888888' },
        { symbol: 'SOL-USDT', last: '210', changeRate: '0.03', volValue: '7777777' },
        { symbol: 'BNB-USDT', last: '650', changeRate: '0.01', volValue: '6666666' },
        { symbol: 'XRP-USDT', last: '2.4', changeRate: '0.02', volValue: '5555555' },
        { symbol: 'TON-USDT', last: '5.5', changeRate: '0.01', volValue: '4444444' },
        { symbol: 'DOGE-USDT', last: '0.35', changeRate: '0.04', volValue: '3333333' },
        ...Array.from({ length: 15 }, (_, idx) => ({
          symbol: `TOK${idx + 1}-USDT`,
          last: String(10 + idx),
          changeRate: '0.01',
          volValue: String(200000 - idx * 5000)
        }))
      ];
      return new Response(JSON.stringify({ data: { time: Date.now(), ticker } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://api.kucoin.com/api/v1/market/candles?')) {
      klineFetchCount++;
      const parsed = new URL(u);
      const sym = parsed.searchParams.get('symbol') || 'BTC-USDT';
      const type = parsed.searchParams.get('type') || '30min';
      const step = type === '30min' ? 1800 : type === '1day' ? 86400 : type === '4hour' ? 14400 : 300;
      const base = sym.startsWith('BTC') ? 95000 : sym.startsWith('ETH') ? 3300 : sym.startsWith('DOGE') ? 0.32 : 100;
      const candles = [];
      for (let i = 20; i >= 1; i--) {
        candles.push([String(now - i * step), String(base), String(+(base * (1 + (20 - i) * 0.002)).toFixed(4))]);
      }
      return new Response(JSON.stringify({ data: candles }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://api.wallex.ir/v1/udf/history?')) {
      const parsed = new URL(u);
      const res = parsed.searchParams.get('resolution') || '15';
      const step = res === '1' ? 120 : res === '15' ? 900 : res === '60' ? 14400 : 5 * 86400;
      const ptsT = [], ptsC = [];
      for (let i = 18; i >= 1; i--) {
        ptsT.push(now - i * step);
        ptsC.push(91600 + (18 - i) * 20);
      }
      return new Response(JSON.stringify({ s: 'ok', t: ptsT, c: ptsC }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    // 1. Run Cron with strict Free-Tier extra external fetch cap (maxExtraExternalFetches: 6)
    await runCron(env, { maxExtraExternalFetches: 6 });
    const sparksBody = await (await worker.fetch(new Request('https://darayi.example/api/sparks'), env, { waitUntil() {} })).json();
    assert.ok(sparksBody.sparks.doge?.p?.length >= 2, 'Non-precomputed DOGE must have canonical 1D sparkline');
    assert.ok(sparksBody.sparks.btc?.p?.length >= 2, 'Priority BTC must have canonical 1D sparkline');
    assert.ok(sparksBody.sparks.gold18?.p?.length >= 2, 'Priority gold18 must have canonical 1D sparkline');

    // 2. Cold Isolate /api/history?range=1D for BTC, gold18, and non-precomputed DOGE -> 0 external fetches and 100% identical points to sparks!
    __resetWorkerStateForTests();
    const klinesBeforeUsers = klineFetchCount;
    const [btcHist, dogeHist, goldHist] = await Promise.all([
      history(env, new URL('https://darayi.example/api/history?id=btc&range=1D'), { waitUntil() {} }).then((r) => r.json()),
      history(env, new URL('https://darayi.example/api/history?id=doge&range=1D'), { waitUntil() {} }).then((r) => r.json()),
      history(env, new URL('https://darayi.example/api/history?id=gold18&range=1D'), { waitUntil() {} }).then((r) => r.json())
    ]);
    assert.equal(klineFetchCount, klinesBeforeUsers, 'Opening 1D history for precomputed AND non-precomputed assets must make 0 external exchange calls');
    assert.deepEqual(btcHist.points, sparksBody.sparks.btc.p, 'BTC 1D history points must match mini sparkline 100%');
    assert.deepEqual(dogeHist.points, sparksBody.sparks.doge.p, 'DOGE 1D history points must match mini sparkline 100%');
    assert.deepEqual(goldHist.points, sparksBody.sparks.gold18.p, 'gold18 1D history points must match mini sparkline 100%');

    // 3. Verify DO bundle chunking (>92KB) persists and reloads seamlessly across DO restarts without exceeding DO 128KiB per-key limit
    const bigAssets = {};
    const bigPts = Array.from({ length: 240 }, (_, i) => [now - (240 - i) * 3600, 90000 + i]);
    for (const aid of ['usd', 'usdt', 'btc', 'eth', 'sol', 'bnb', 'xrp', 'ton', 'gold18', 'coin']) {
      bigAssets[aid] = {};
      for (const r of ['1H', '1D', '3D', '1W', '1M', '1Y']) {
        bigAssets[aid][r] = { cachedAt: now, data: { id: aid, range: r, currency: 'USDT', points: bigPts } };
      }
    }
    const bigBundle = {
      version: 1,
      bundleId: `hbundle_${now + 500}_99`,
      bundleSeq: 99,
      updatedAt: now + 500,
      checkedAt: now + 500,
      sig: 'sig_big_chunked',
      assets: bigAssets
    };
    const stub = env.PRICE_COORDINATOR.get(env.PRICE_COORDINATOR.idFromName('global-price-coordinator'));
    const saveRes = await stub.fetch(new Request('https://price-coordinator.internal/history-bundle', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fromCron: true, bundle: bigBundle })
    }));
    assert.equal(saveRes.status, 200);
    assert.ok(Array.isArray(doStore.get('charts:bundle:v1')?._chunkedAssetIds), 'Oversized bundle must transparently shard extra assets in DO storage');
    assert.ok(doStore.has('charts:bundle:asset:v1:btc'), 'Chunked asset key must exist in DO storage');
    assert.ok(JSON.stringify(doStore.get('charts:bundle:v1')).length < 120 * 1024, 'Root charts:bundle:v1 key must stay safely under DO 128KiB limit');

    // Simulate fresh PriceCoordinator instance reloading from DO storage
    const freshDo = new PriceCoordinator({ storage: {
      async get(k) { return doStore.get(k); },
      async put(k, v) { doStore.set(k, v); },
      async delete(k) { doStore.delete(k); },
      async list(opts = {}) {
        const out = new Map();
        const p = opts?.prefix || '';
        for (const [k, v] of doStore.entries()) if (!p || k.startsWith(p)) out.set(k, v);
        return out;
      }
    } }, env);
    const reloadedRes = await freshDo.fetch(new Request('https://price-coordinator.internal/history-bundle', { method: 'GET' }));
    const reloadedBody = await reloadedRes.json();
    assert.equal(reloadedBody.bundle.assets.btc['1Y'].data.points.length, 240, 'Reloaded DO must transparently reassemble chunked extra assets');
    assert.equal(reloadedBody.bundle.assets.usd['1D'].data.points.length, 240, 'Core USD asset must remain intact');
    assert.ok(kvMap.size >= 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('worker-modules (Android Google OAuth): success, cancel, callback errors, expired state, prefetch bypass, and duplicate callback coalescing', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8'));
  const DB = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        bind(...args) {
          return {
            async run() {
              const r = stmt.run(...args);
              return { success: true, meta: { changes: Number(r.changes || 0) } };
            },
            async first() {
              return stmt.get(...args) ?? null;
            },
            async all() {
              return { results: stmt.all(...args) };
            }
          };
        },
        async run() {
          const r = stmt.run();
          return { success: true, meta: { changes: Number(r.changes || 0) } };
        },
        async first() {
          return stmt.get() ?? null;
        },
        async all() {
          return { results: stmt.all() };
        }
      };
    },
    async batch(list) {
      const out = [];
      for (const item of list) out.push(await item.run());
      return out;
    }
  };

  const makeJwt = (payload) => {
    const h = b64u(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
    const p = b64u(new TextEncoder().encode(JSON.stringify(payload)));
    return `${h}.${p}.fakesig`;
  };
  const getSetCookies = (res) => (typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie') || '']);
  const readCookieVal = (res, name) => {
    for (const raw of getSetCookies(res)) {
      const m = new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(raw);
      if (m) return decodeURIComponent(m[1]);
    }
    return null;
  };

  const pkg = 'com.aistudio.daraei.k7m2px';
  const env = {
    DB,
    APP_URL: 'https://darayi.example/', // trailing slash must be normalized cleanly
    AUTH_SECRET: 'test-auth-secret-key-minimum-32-chars!!',
    GOOGLE_CLIENT_ID: 'google-client-android-oauth.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'google-secret-oauth-test',
    ANDROID_PACKAGE_NAME: pkg,
    ANDROID_SHA256_CERT_FINGERPRINTS: 'AF:2E:89:BB:1A:42:43:58:E1:76:90:85:0D:32:34:C2:E9:4B:0B:79:D8:6A:CE:4E:BD:A2:81:EE:9D:60:F0:41'
  };

  let tokenCalls = 0;
  let tokenDelayMs = 0;
  let tokenShouldFail = false;
  let lastTokenRedirectUri = '';
  let userSeq = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const u = typeof input === 'string' ? input : input?.url || '';
    if (u === 'https://oauth2.googleapis.com/token') {
      tokenCalls++;
      const bodyStr = init?.body ? String(init.body) : '';
      lastTokenRedirectUri = new URLSearchParams(bodyStr).get('redirect_uri') || '';
      if (tokenDelayMs > 0) await new Promise((r) => setTimeout(r, tokenDelayMs));
      if (tokenShouldFail) return new Response('{"error":"invalid_grant"}', { status: 400 });
      userSeq++;
      return new Response(JSON.stringify({
        id_token: makeJwt({
          iss: 'https://accounts.google.com',
          aud: env.GOOGLE_CLIENT_ID,
          exp: Math.floor(Date.now() / 1000) + 3600,
          email_verified: true,
          sub: `g-sub-${userSeq}`,
          email: `android-oauth-${userSeq}@example.com`,
          name: `کاربر ${userSeq}`
        })
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error('Unexpected fetch: ' + u);
  };

  try {
    // 1. Success flow + cookie attributes preserved (SameSite=Lax; Secure; HttpOnly) + APP_URL trailing slash normalization + 60s TTL
    const start1 = await worker.fetch(
      new Request('https://darayi.example/api/auth/google/start?app=android', {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.1' }
      }),
      env
    );
    assert.equal(start1.status, 302);
    const startCookieRaw = getSetCookies(start1).find((c) => c.startsWith('oauth_state=')) || '';
    assert.match(startCookieRaw, /HttpOnly/i);
    assert.match(startCookieRaw, /SameSite=Lax/i);
    assert.match(startCookieRaw, /Secure/i);
    const authUrl1 = new URL(start1.headers.get('location'));
    assert.equal(authUrl1.searchParams.get('redirect_uri'), 'https://darayi.example/api/auth/google/callback');
    const state1 = authUrl1.searchParams.get('state');
    assert.equal(readCookieVal(start1, 'oauth_state'), state1);

    // 1b. Prefetch request to callback MUST NOT consume oauth_state or call Google /token
    const prefetchRes = await worker.fetch(
      new Request(`https://darayi.example/api/auth/google/callback?code=g_ok_1&state=${encodeURIComponent(state1)}`, {
        method: 'GET',
        headers: {
          'cf-connecting-ip': '198.51.100.1',
          cookie: `oauth_state=${state1}`,
          'sec-purpose': 'prefetch'
        }
      }),
      env
    );
    assert.equal(prefetchRes.status, 204);
    assert.equal(tokenCalls, 0, 'Prefetch must not call Google token endpoint');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM oauth_states').get().c, 1, 'Prefetch must not consume oauth_states');

    // 1c. Real callback succeeds, issues 60s code, and returns direct 302 intent:// Location with S.browser_fallback_url
    const cb1 = await worker.fetch(
      new Request(`https://darayi.example/api/auth/google/callback?code=g_ok_1&state=${encodeURIComponent(state1)}`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.1', cookie: `oauth_state=${state1}` }
      }),
      env
    );
    assert.equal(cb1.status, 302);
    assert.equal(lastTokenRedirectUri, 'https://darayi.example/api/auth/google/callback');
    const cb1RawLoc = cb1.headers.get('location') || '';
    const cb1Loc = new URL(cb1RawLoc);
    assert.equal(cb1Loc.protocol, 'intent:');
    assert.equal(cb1Loc.host, 'darayi.example');
    assert.equal(cb1Loc.pathname, '/auth/app-callback');
    const code1 = cb1Loc.searchParams.get('code');
    assert.ok(code1 && code1.length >= 43);
    const expectedFallbackUrl1 = `https://darayi.example/auth/app-callback?code=${encodeURIComponent(code1)}`;
    assert.equal(
      cb1RawLoc,
      `intent://darayi.example/auth/app-callback?code=${encodeURIComponent(code1)}#Intent;scheme=https;package=${pkg};S.browser_fallback_url=${encodeURIComponent(expectedFallbackUrl1)};end`
    );
    const row1 = db.prepare('SELECT created_at, expires_at, consumed_at FROM app_auth_codes WHERE code_hash=?').get(await sha256Hex(code1));
    assert.equal(row1.expires_at - row1.created_at, 60, 'One-time exchange code TTL must stay strictly 60 seconds');

    // 1d. Fallback URL /auth/app-callback?code=... renders package-pinned HTTPS App Link intent button (no unverified custom scheme)
    const appCbOk = await worker.fetch(
      new Request(expectedFallbackUrl1, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.1' }
      }),
      env
    );
    assert.equal(appCbOk.status, 200);
    const appCbOkHtml = await appCbOk.text();
    assert.ok(appCbOkHtml.includes(`intent://darayi.example/auth/app-callback?code=${encodeURIComponent(code1)}#Intent;scheme=https;package=${pkg};end`));
    assert.equal(appCbOkHtml.includes('daraei://'), false);

    // 1e. Exchange succeeds once and authenticates /api/me
    const ex1 = await worker.fetch(
      new Request('https://darayi.example/api/auth/app/exchange', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.1' },
        body: JSON.stringify({ code: code1 })
      }),
      env
    );
    assert.equal(ex1.status, 200);
    const ex1Json = await ex1.json();
    assert.equal(ex1Json.ok, true);
    const me1 = await worker.fetch(
      new Request('https://darayi.example/api/me', {
        method: 'GET',
        headers: { authorization: `Bearer ${ex1Json.token}` }
      }),
      env
    );
    assert.equal(me1.status, 200);
    assert.equal((await me1.json()).user.email, 'android-oauth-1@example.com');

    // 2. Login cancellation (error=access_denied) -> redirects to /auth/app-callback?error=denied -> page HAS return-to-app button
    const startCancel = await worker.fetch(
      new Request('https://darayi.example/api/auth/google/start?app=android', {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.2' }
      }),
      env
    );
    const stateCancel = new URL(startCancel.headers.get('location')).searchParams.get('state');
    const cbCancel = await worker.fetch(
      new Request(`https://darayi.example/api/auth/google/callback?error=access_denied&state=${encodeURIComponent(stateCancel)}`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.2', cookie: `oauth_state=${stateCancel}` }
      }),
      env
    );
    assert.equal(cbCancel.status, 302);
    assert.equal(cbCancel.headers.get('location'), 'https://darayi.example/auth/app-callback?error=denied');
    assert.equal(readCookieVal(cbCancel, 'oauth_state'), '');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM oauth_states WHERE state_hash=?').get(await sha256(stateCancel)).c, 0);

    const appCbDenied = await worker.fetch(
      new Request('https://darayi.example/auth/app-callback?error=denied', {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.2' }
      }),
      env
    );
    assert.equal(appCbDenied.status, 200);
    assert.match(appCbDenied.headers.get('content-security-policy') || '', /default-src 'none'/);
    const appCbDeniedHtml = await appCbDenied.text();
    assert.ok(appCbDeniedHtml.includes('ورود با حساب گوگل لغو شد'));
    assert.ok(
      appCbDeniedHtml.includes(`intent://darayi.example/auth/app-callback?error=denied#Intent;scheme=https;package=${pkg};end`),
      'Error callback page must render older-Android-compatible Return to App intent button'
    );
    assert.ok(appCbDeniedHtml.includes('بازگشت به اپلیکیشن مالت'));

    // 3. Callback errors: expired Android state routes to /auth/app-callback?error=state (NOT Web /?auth_error=invalid), token failure, invalid 400 & XSS all render safe Return to App button
    const expiredAndroidState = await createSignedOAuthState(env.AUTH_SECRET, 'android', 60, Math.floor(Date.now() / 1000) - 120);
    const cbExpired = await worker.fetch(
      new Request(`https://darayi.example/api/auth/google/callback?code=g_exp&state=${encodeURIComponent(expiredAndroidState)}`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.3', cookie: `oauth_state=${expiredAndroidState}` }
      }),
      env
    );
    assert.equal(cbExpired.status, 302);
    assert.equal(cbExpired.headers.get('location'), 'https://darayi.example/auth/app-callback?error=state');

    const startTokFail = await worker.fetch(
      new Request('https://darayi.example/api/auth/google/start?app=android', {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.3' }
      }),
      env
    );
    const stateTokFail = new URL(startTokFail.headers.get('location')).searchParams.get('state');
    tokenShouldFail = true;
    const cbTokFail = await worker.fetch(
      new Request(`https://darayi.example/api/auth/google/callback?code=g_fail&state=${encodeURIComponent(stateTokFail)}`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.3', cookie: `oauth_state=${stateTokFail}` }
      }),
      env
    );
    tokenShouldFail = false;
    assert.equal(cbTokFail.status, 302);
    assert.equal(cbTokFail.headers.get('location'), 'https://darayi.example/auth/app-callback?error=token');

    const appCbInvalid = await worker.fetch(
      new Request('https://darayi.example/auth/app-callback?code=bad', {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.3' }
      }),
      env
    );
    assert.equal(appCbInvalid.status, 400);
    const appCbInvalidHtml = await appCbInvalid.text();
    assert.ok(appCbInvalidHtml.includes(`intent://darayi.example/auth/app-callback?error=invalid#Intent;scheme=https;package=${pkg};end`));

    const appCbXss = await worker.fetch(
      new Request('https://darayi.example/auth/app-callback?error=%3Cscript%3Ealert(1)%3C/script%3E', {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.3' }
      }),
      env
    );
    assert.equal(appCbXss.status, 200);
    const appCbXssHtml = await appCbXss.text();
    assert.equal(appCbXssHtml.includes('<script>'), false);
    assert.ok(appCbXssHtml.includes(`intent://darayi.example/auth/app-callback?error=invalid#Intent;scheme=https;package=${pkg};end`));

    // 4. Duplicate callbacks: concurrent race coalesces cleanly without double oauth_state consumption; sequential duplicate while unconsumed returns same code; after consumption or without cookie -> rejected!
    const startDup = await worker.fetch(
      new Request('https://darayi.example/api/auth/google/start?app=android', {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.4' }
      }),
      env
    );
    const stateDup = new URL(startDup.headers.get('location')).searchParams.get('state');
    const tokenCallsBeforeDup = tokenCalls;
    const codesBeforeDup = db.prepare('SELECT COUNT(*) AS c FROM app_auth_codes').get().c;
    tokenDelayMs = 60;
    const [dupA, dupB] = await Promise.all([
      worker.fetch(
        new Request(`https://darayi.example/api/auth/google/callback?code=g_dup_same&state=${encodeURIComponent(stateDup)}`, {
          method: 'GET',
          headers: { 'cf-connecting-ip': '198.51.100.4', cookie: `oauth_state=${stateDup}` }
        }),
        env
      ),
      worker.fetch(
        new Request(`https://darayi.example/api/auth/google/callback?code=g_dup_same&state=${encodeURIComponent(stateDup)}`, {
          method: 'GET',
          headers: { 'cf-connecting-ip': '198.51.100.4', cookie: `oauth_state=${stateDup}` }
        }),
        env
      )
    ]);
    tokenDelayMs = 0;

    assert.equal(tokenCalls - tokenCallsBeforeDup, 1, 'Concurrent duplicate callbacks must call Google /token strictly ONCE');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM app_auth_codes').get().c - codesBeforeDup, 1, 'Concurrent duplicate callbacks must mint strictly ONE exchange code');
    assert.equal(dupA.status, 302);
    assert.equal(dupB.status, 302);
    assert.equal(dupA.headers.get('location'), dupB.headers.get('location'), 'Both concurrent callbacks must receive the exact same app-callback redirect');
    const dupCode = new URL(dupA.headers.get('location')).searchParams.get('code');
    assert.ok(dupCode && dupCode.length >= 43);

    // Sequential duplicate immediately after completion (same cookie + same code + still unconsumed) -> returns same code with 0 extra Google calls
    const dupSeq = await worker.fetch(
      new Request(`https://darayi.example/api/auth/google/callback?code=g_dup_same&state=${encodeURIComponent(stateDup)}`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.4', cookie: `oauth_state=${stateDup}` }
      }),
      env
    );
    assert.equal(tokenCalls - tokenCallsBeforeDup, 1, 'Sequential duplicate while unconsumed must NOT call Google /token again');
    assert.equal(dupSeq.headers.get('location'), dupA.headers.get('location'));

    // Duplicate callback WITHOUT oauth_state cookie MUST still be rejected with error=invalid (CSRF protection intact)
    const dupNoCookie = await worker.fetch(
      new Request(`https://darayi.example/api/auth/google/callback?code=g_dup_same&state=${encodeURIComponent(stateDup)}`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.4' }
      }),
      env
    );
    assert.equal(dupNoCookie.status, 302);
    assert.equal(dupNoCookie.headers.get('location'), 'https://darayi.example/auth/app-callback?error=invalid');

    // Exchange dupCode strictly ONCE -> 2nd exchange rejected with 401
    const exDup1 = await worker.fetch(
      new Request('https://darayi.example/api/auth/app/exchange', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.4' },
        body: JSON.stringify({ code: dupCode })
      }),
      env
    );
    assert.equal(exDup1.status, 200);
    const exDup2 = await worker.fetch(
      new Request('https://darayi.example/api/auth/app/exchange', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.4' },
        body: JSON.stringify({ code: dupCode })
      }),
      env
    );
    assert.equal(exDup2.status, 401);

    // Duplicate callback AFTER code was consumed MUST be rejected with error=state (no replay!)
    const dupAfterConsume = await worker.fetch(
      new Request(`https://darayi.example/api/auth/google/callback?code=g_dup_same&state=${encodeURIComponent(stateDup)}`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.4', cookie: `oauth_state=${stateDup}` }
      }),
      env
    );
    assert.equal(dupAfterConsume.status, 302);
    assert.equal(dupAfterConsume.headers.get('location'), 'https://darayi.example/auth/app-callback?error=state');

    // 5. Security audit of verifySignedOAuthState(allowExpired): invalid signature / wrong secret / tampered flow MUST ALWAYS return null, and expired state without cookie MUST NOT delete DB state or mint tokens
    const nowAud = Math.floor(Date.now() / 1000);
    const expiredSigned = await createSignedOAuthState(env.AUTH_SECRET, 'android', 60, nowAud - 120);
    assert.equal(await verifySignedOAuthState(env.AUTH_SECRET, expiredSigned, nowAud), null, 'Default verifySignedOAuthState must reject expired state');
    const expiredParsed = await verifySignedOAuthState(env.AUTH_SECRET, expiredSigned, nowAud, { allowExpired: true });
    assert.equal(expiredParsed?.flow, 'android');
    assert.equal(expiredParsed?.expired, true);

    const [expPayload, expSig] = expiredSigned.split('.');
    const tamperedSig = `${expPayload}.${expSig.slice(0, -2)}AA`;
    assert.equal(await verifySignedOAuthState(env.AUTH_SECRET, tamperedSig, nowAud, { allowExpired: true }), null, 'allowExpired must NEVER accept invalid HMAC signature');
    assert.equal(await verifySignedOAuthState('wrong-secret-key-minimum-32-chars!!', expiredSigned, nowAud, { allowExpired: true }), null, 'allowExpired must NEVER accept wrong secret');
    const forgedAndroidPayload = b64u(new TextEncoder().encode(JSON.stringify({ v: 1, n: 'forged-nonce-1234567890', f: 'android', iat: nowAud - 120, exp: nowAud - 60 })));
    assert.equal(await verifySignedOAuthState(env.AUTH_SECRET, `${forgedAndroidPayload}.${expSig}`, nowAud, { allowExpired: true }), null, 'allowExpired must NEVER accept forged payload');

    const expStateHash = await sha256(expiredSigned);
    db.prepare('INSERT INTO oauth_states(state_hash,verifier,expires_at) VALUES(?,?,?)').run(expStateHash, 'v_exp_guard', nowAud - 10);
    const tokenCallsBeforeExpNoCookie = tokenCalls;
    const cbExpNoCookie = await worker.fetch(
      new Request(`https://darayi.example/api/auth/google/callback?code=g_exp_nocookie&state=${encodeURIComponent(expiredSigned)}`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.5' }
      }),
      env
    );
    assert.equal(cbExpNoCookie.status, 302);
    assert.equal(cbExpNoCookie.headers.get('location'), 'https://darayi.example/auth/app-callback?error=state');
    assert.equal(tokenCalls, tokenCallsBeforeExpNoCookie, 'Expired state must never call Google /token');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM oauth_states WHERE state_hash=?').get(expStateHash).c, 1, 'Expired callback without matching cookie must not delete DB state');

    // 6. Cross-isolate concurrent & sequential Android OAuth callbacks (simulating separate Worker isolates sharing only D1)
    const startCross = await worker.fetch(
      new Request('https://darayi.example/api/auth/google/start?app=android', {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.6' }
      }),
      env
    );
    const stateCross = new URL(startCross.headers.get('location')).searchParams.get('state');
    const stateCrossHash = await sha256(stateCross);
    const tokenCallsBeforeCross = tokenCalls;
    const codesBeforeCross = db.prepare('SELECT COUNT(*) AS c FROM app_auth_codes').get().c;

    // Leader (Isolate A) starts and pauses inside Google /token while Isolate B (fresh memory via __resetWorkerStateForTests) arrives concurrently
    tokenDelayMs = 140;
    const isolateAPromise = worker.fetch(
      new Request(`https://darayi.example/api/auth/google/callback?code=g_cross_1&state=${encodeURIComponent(stateCross)}`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.6', cookie: `oauth_state=${stateCross}` }
      }),
      env
    );
    await new Promise((r) => setTimeout(r, 30));
    __resetWorkerStateForTests(); // Wipe isolate-local Maps to simulate a completely separate Cloudflare Worker isolate (Isolate B)
    const isolateBPromise = worker.fetch(
      new Request(`https://darayi.example/api/auth/google/callback?code=g_cross_1&state=${encodeURIComponent(stateCross)}`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.6', cookie: `oauth_state=${stateCross}` }
      }),
      env
    );
    const [crossA, crossB] = await Promise.all([isolateAPromise, isolateBPromise]);
    tokenDelayMs = 0;

    assert.equal(tokenCalls - tokenCallsBeforeCross, 1, 'Cross-isolate concurrent callbacks must call Google /token strictly ONCE');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM app_auth_codes').get().c - codesBeforeCross, 1, 'Cross-isolate concurrent callbacks must mint strictly ONE exchange code');
    assert.equal(crossA.status, 302);
    assert.equal(crossB.status, 302);
    assert.equal(crossA.headers.get('location'), crossB.headers.get('location'), 'Both isolates must return the exact same unconsumed code redirect');
    const crossCode = new URL(crossA.headers.get('location')).searchParams.get('code');
    assert.ok(crossCode && crossCode.length >= 43);

    // Plaintext exchange code MUST NEVER appear in oauth_states or app_auth_codes in D1
    const oauthStateRow = db.prepare('SELECT * FROM oauth_states WHERE state_hash=?').get(stateCrossHash);
    assert.ok(oauthStateRow && String(oauthStateRow.verifier).startsWith('cb:android:'));
    assert.equal(JSON.stringify(oauthStateRow).includes(crossCode), false, 'Plaintext exchange code must NEVER be stored in oauth_states');

    // Cross-isolate request with a DIFFERENT Google code for the same state MUST be rejected with error=invalid
    __resetWorkerStateForTests();
    const crossWrongCode = await worker.fetch(
      new Request(`https://darayi.example/api/auth/google/callback?code=g_cross_WRONG&state=${encodeURIComponent(stateCross)}`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.6', cookie: `oauth_state=${stateCross}` }
      }),
      env
    );
    assert.equal(crossWrongCode.status, 302);
    assert.equal(crossWrongCode.headers.get('location'), 'https://darayi.example/auth/app-callback?error=invalid');

    // Sequential cross-isolate duplicate (Isolate C) while unconsumed returns same code with 0 extra Google calls
    __resetWorkerStateForTests();
    const crossSeqC = await worker.fetch(
      new Request(`https://darayi.example/api/auth/google/callback?code=g_cross_1&state=${encodeURIComponent(stateCross)}`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.6', cookie: `oauth_state=${stateCross}` }
      }),
      env
    );
    assert.equal(tokenCalls - tokenCallsBeforeCross, 1);
    assert.equal(crossSeqC.headers.get('location'), crossA.headers.get('location'));

    // Consume crossCode once -> replay on Isolate D MUST fail with error=state and delete oauth_states row
    const exCross = await worker.fetch(
      new Request('https://darayi.example/api/auth/app/exchange', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.6' },
        body: JSON.stringify({ code: crossCode })
      }),
      env
    );
    assert.equal(exCross.status, 200);
    __resetWorkerStateForTests();
    const crossAfterConsumeD = await worker.fetch(
      new Request(`https://darayi.example/api/auth/google/callback?code=g_cross_1&state=${encodeURIComponent(stateCross)}`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.6', cookie: `oauth_state=${stateCross}` }
      }),
      env
    );
    assert.equal(crossAfterConsumeD.status, 302);
    assert.equal(crossAfterConsumeD.headers.get('location'), 'https://darayi.example/auth/app-callback?error=state');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM oauth_states WHERE state_hash=?').get(stateCrossHash).c, 0);

    // 7. Cross-isolate concurrent error propagation (Google /token failure returns error=token on BOTH isolates, never misleading error=state)
    const startCrossErr = await worker.fetch(
      new Request('https://darayi.example/api/auth/google/start?app=android', {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.7' }
      }),
      env
    );
    const stateCrossErr = new URL(startCrossErr.headers.get('location')).searchParams.get('state');
    const tokenCallsBeforeCrossErr = tokenCalls;
    tokenDelayMs = 120;
    tokenShouldFail = true;
    const errIsoAPromise = worker.fetch(
      new Request(`https://darayi.example/api/auth/google/callback?code=g_cross_err&state=${encodeURIComponent(stateCrossErr)}`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.7', cookie: `oauth_state=${stateCrossErr}` }
      }),
      env
    );
    await new Promise((r) => setTimeout(r, 25));
    __resetWorkerStateForTests();
    const errIsoBPromise = worker.fetch(
      new Request(`https://darayi.example/api/auth/google/callback?code=g_cross_err&state=${encodeURIComponent(stateCrossErr)}`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.7', cookie: `oauth_state=${stateCrossErr}` }
      }),
      env
    );
    const [errIsoA, errIsoB] = await Promise.all([errIsoAPromise, errIsoBPromise]);
    tokenDelayMs = 0;
    tokenShouldFail = false;
    assert.equal(tokenCalls - tokenCallsBeforeCrossErr, 1);
    assert.equal(errIsoA.headers.get('location'), 'https://darayi.example/auth/app-callback?error=token');
    assert.equal(errIsoB.headers.get('location'), 'https://darayi.example/auth/app-callback?error=token');

    // 8. Cross-isolate concurrent Web OAuth callback coalesces cleanly using browser-bound one-time login_code (never bearer login_token in URL)
    const startWebCross = await worker.fetch(
      new Request('https://darayi.example/api/auth/google/start', {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.8' }
      }),
      env
    );
    const stateWebCross = new URL(startWebCross.headers.get('location')).searchParams.get('state');
    const webBindCross = readCookieVal(startWebCross, 'oauth_web_bind');
    assert.ok(webBindCross && webBindCross.length >= 32, 'Web OAuth start must set HttpOnly oauth_web_bind cookie');
    const stateWebCrossHash = await sha256(stateWebCross);
    const tokenCallsBeforeWebCross = tokenCalls;
    tokenDelayMs = 120;
    const webIsoAPromise = worker.fetch(
      new Request(`https://darayi.example/api/auth/google/callback?code=g_web_cross&state=${encodeURIComponent(stateWebCross)}`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.8', cookie: `oauth_state=${stateWebCross}; oauth_web_bind=${webBindCross}` }
      }),
      env
    );
    await new Promise((r) => setTimeout(r, 25));
    __resetWorkerStateForTests();
    const webIsoBPromise = worker.fetch(
      new Request(`https://darayi.example/api/auth/google/callback?code=g_web_cross&state=${encodeURIComponent(stateWebCross)}`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.8', cookie: `oauth_state=${stateWebCross}; oauth_web_bind=${webBindCross}` }
      }),
      env
    );
    const [webIsoA, webIsoB] = await Promise.all([webIsoAPromise, webIsoBPromise]);
    tokenDelayMs = 0;
    assert.equal(tokenCalls - tokenCallsBeforeWebCross, 1);
    assert.equal(webIsoA.status, 302);
    assert.equal(webIsoB.status, 302);
    assert.equal(webIsoA.headers.get('location'), webIsoB.headers.get('location'));
    const locA = webIsoA.headers.get('location') || '';
    assert.ok(locA.startsWith('/#login_code='), 'Web callback must redirect with one-time #login_code=, never bearer #login_token=');
    const webCode = decodeURIComponent(locA.slice('/#login_code='.length));
    assert.ok(webCode && webCode.length >= 32);

    // 8b. Cross-browser attack: opening attacker's #login_code= without matching oauth_web_bind cookie MUST fail and MUST NOT consume code
    const crossBrowserReject = await worker.fetch(
      new Request('https://darayi.example/api/auth/web/exchange', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '198.51.100.9', 'content-type': 'application/json', origin: 'https://darayi.example' },
        body: JSON.stringify({ code: webCode })
      }),
      env
    );
    assert.equal(crossBrowserReject.status, 401);

    // 8c. Android /api/auth/app/exchange MUST reject web-scoped codes without consuming them
    const wrongFlowReject = await worker.fetch(
      new Request('https://darayi.example/api/auth/app/exchange', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '198.51.100.9', 'content-type': 'application/json' },
        body: JSON.stringify({ code: webCode })
      }),
      env
    );
    assert.equal(wrongFlowReject.status, 401);

    // 8d. Originating browser with matching oauth_web_bind exchanges code exactly once
    const webExchangeOk = await worker.fetch(
      new Request('https://darayi.example/api/auth/web/exchange', {
        method: 'POST',
        headers: {
          'cf-connecting-ip': '198.51.100.8',
          'content-type': 'application/json',
          origin: 'https://darayi.example',
          cookie: `oauth_web_bind=${webBindCross}`
        },
        body: JSON.stringify({ code: webCode })
      }),
      env
    );
    assert.equal(webExchangeOk.status, 200);
    const webExchangeJson = await webExchangeOk.json();
    assert.equal(webExchangeJson.ok, true);
    assert.ok(webExchangeJson.token && webExchangeJson.token.split('.').length === 3);
    assert.equal(readCookieVal(webExchangeOk, 'sid'), webExchangeJson.token);
    assert.equal(readCookieVal(webExchangeOk, 'oauth_web_bind'), '');

    const webStateRow = db.prepare('SELECT * FROM oauth_states WHERE state_hash=?').get(stateWebCrossHash);
    assert.equal(JSON.stringify(webStateRow).includes(webExchangeJson.token), false, 'Plaintext web session token must NEVER be stored in oauth_states');

    // 8e. Replaying the consumed login_code MUST fail
    const webExchangeReplay = await worker.fetch(
      new Request('https://darayi.example/api/auth/web/exchange', {
        method: 'POST',
        headers: {
          'cf-connecting-ip': '198.51.100.8',
          'content-type': 'application/json',
          origin: 'https://darayi.example',
          cookie: `oauth_web_bind=${webBindCross}`
        },
        body: JSON.stringify({ code: webCode })
      }),
      env
    );
    assert.equal(webExchangeReplay.status, 401);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('worker-modules: domestic D1 DESC-LIMIT tail retention and stale resolution cache bypass', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const dbRaw = new DatabaseSync(':memory:');
  dbRaw.exec(schemaSql);

  const now = Math.floor(Date.now() / 1000);
  // Seed 2600 intraday ticks (> old 1500 ASC cap) so oldest ticks would have starved newest ticks without DESC LIMIT
  const insRaw = dbRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)');
  for (let i = 2600; i >= 1; i--) {
    const t = now - i * 90;
    insRaw.run('usd', t, 90000 + (2600 - i), 'nerkhara');
  }
  const insHourly = dbRaw.prepare('INSERT INTO price_history_hourly (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (let h = 720; h >= 4; h -= 2) {
    insHourly.run('usd', now - h * 3600, 88000 + (720 - h) * 5, 88000, 88100, 87900, 4, 'nerkhara', now);
  }
  const insDaily = dbRaw.prepare('INSERT INTO price_history_daily (asset_id, day_ts, price, open_price, high_price, low_price, samples, src, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const baseDay = now - (now % 86400);
  for (let d = 400; d >= 2; d--) {
    insDaily.run('usd', baseDay - d * 86400, 75000 + (400 - d) * 40, 74900, 75100, 74800, 6, 'nerkhara', now);
  }

  const { env, kvMap } = createStage4InstrumentedEnv(dbRaw);
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const u = typeof input === 'string' ? input : input?.url || '';
    if (u === 'https://nerkhara.com/api/v1/latest.json') {
      const iso = new Date().toISOString();
      return new Response(JSON.stringify({
        stale: false,
        generated_utc: iso,
        items: [{ id: 'usd', price: 93000, unit: 'IRT', updated_utc: iso }]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    await runCron(env);

    // Inject a stale KV bundle entry with wrong 3D resolution ('1d' instead of '1h')
    const bundle = JSON.parse(kvMap.get('charts:bundle:v1'));
    bundle.assets.usd['3D'].data.resolution = '1d';
    kvMap.set('charts:bundle:v1', JSON.stringify(bundle));
    __resetWorkerStateForTests();

    const res3D = await history(env, new URL('https://darayi.example/api/history?id=usd&range=3D'), { waitUntil() {} });
    assert.equal(res3D.status, 200);
    const body3D = await res3D.json();
    assert.equal(body3D.resolution, '1h', 'Stale 3D payload with resolution 1d must be bypassed and rebuilt at 1h');
    assert.ok(body3D.points.at(-1)[1] >= 92500, 'Newest D1/live points must not be truncated');

    // Verify 1Y preserves latest D1 raw/live tail
    const res1Y = await history(env, new URL('https://darayi.example/api/history?id=usd&range=1Y'), { waitUntil() {} });
    const body1Y = await res1Y.json();
    assert.equal(body1Y.resolution, '1d');
    assert.ok(body1Y.points.at(-1)[1] >= 92500, '1Y must retain newest tail alongside daily bars');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('worker-modules: multi-tier D1 retains rawHead ticks preceding sparse hourly rows and USDT 1M builds 8h points from Wallex 60m candles', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const dbRaw = new DatabaseSync(':memory:');
  dbRaw.exec(schemaSql);

  const now = Math.floor(Date.now() / 1000);
  // Seed raw 30m ticks spanning the past 5 days for usd, while hourly rollup only exists for the latest 12 hours
  const insRaw = dbRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)');
  for (let h = 120; h >= 1; h -= 0.5) {
    insRaw.run('usd', Math.floor(now - h * 3600), 91000 + Math.round((120 - h) * 8), 'nerkhara');
  }
  const insHourly = dbRaw.prepare('INSERT INTO price_history_hourly (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (let h = 12; h >= 2; h--) {
    const bTs = Math.floor((now - h * 3600) / 3600) * 3600;
    insHourly.run('usd', bTs, 91900 + (12 - h) * 8, 91900, 91950, 91850, 2, 'nerkhara', now);
  }

  const { env, kvMap } = createStage4InstrumentedEnv(dbRaw);
  const wallexResolutions = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const u = typeof input === 'string' ? input : input?.url || '';
    if (u === 'https://nerkhara.com/api/v1/latest.json') {
      const iso = new Date().toISOString();
      return new Response(JSON.stringify({
        stale: false,
        generated_utc: iso,
        items: [
          { id: 'usd', price: 92000, unit: 'IRT', updated_utc: iso },
          { id: 'usdt', price: 92100, unit: 'IRT', updated_utc: iso }
        ]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://api.wallex.ir/v1/udf/history?')) {
      const parsed = new URL(u);
      const res = parsed.searchParams.get('resolution') || '60';
      const fromTs = Number(parsed.searchParams.get('from') || 0);
      const toTs = Number(parsed.searchParams.get('to') || now);
      wallexResolutions.push({ res, spanDays: Math.round((toTs - fromTs) / 86400) });
      const ptsT = [];
      const ptsC = [];
      if (res === '1D') {
        for (let d = 90; d >= 1; d--) {
          ptsT.push(now - d * 86400);
          ptsC.push(88000 + (90 - d) * 45);
        }
      } else if (res === '60') {
        const hours = Math.max(24, Math.min(720, Math.round((toTs - fromTs) / 3600)));
        for (let h = hours; h >= 1; h--) {
          ptsT.push(now - h * 3600);
          ptsC.push(90500 + ((hours - h) % 24) * 15);
        }
      } else {
        for (let m = 30; m >= 1; m--) {
          ptsT.push(now - m * 120);
          ptsC.push(92050 + (30 - m) * 2);
        }
      }
      return new Response(JSON.stringify({ s: 'ok', t: ptsT, c: ptsC }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    await runCron(env);

    const usdRes1W = await history(env, new URL('https://darayi.example/api/history?id=usd&range=1W'), { waitUntil() {} });
    assert.equal(usdRes1W.status, 200);
    const usd1W = await usdRes1W.json();
    assert.equal(usd1W.resolution, '4h');
    assert.ok(usd1W.points.length >= 25, `1W must retain rawHead ticks before sparse hourly rows (got ${usd1W.points.length})`);
    assert.ok(usd1W.points[0][0] < now - 72 * 3600, 'rawHead must preserve early multi-day ticks preceding sparse hourly rows');

    const bundle = JSON.parse(kvMap.get('charts:bundle:v1'));
    const usdt1M = bundle?.assets?.usdt?.['1M']?.data;
    assert.ok(usdt1M, 'Bundle must contain USDT 1M payload');
    assert.equal(usdt1M.resolution, '8h');
    assert.ok(usdt1M.points.length >= 60, `USDT 1M at 8h cadence should have ~90 pts from Wallex 60m candles, got ${usdt1M.points.length}`);
    assert.ok(wallexResolutions.some((x) => x.res === '60' && x.spanDays >= 28), 'Bundle must fetch Wallex 60m candles for USDT 1M');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('worker-modules: timeframe buckets (4h/8h/3d) bootstrap, 0-D1 same-hour skip, offline daily-backfill reads, and 3d/14d/30d/90d verified retention', async () => {
  __resetWorkerStateForTests();
  const { runHourlyIncrementalRollup, resetRollupState } = await import('../src/worker/market/history-rollup.js');
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const { raw: dbRaw, DB, metrics } = createInstrumentedD1(schemaSql);

  // Align strictly to an 8h UTC boundary so every bucket fits cleanly
  const now = Math.floor(Date.UTC(2026, 11, 16, 12, 0, 0) / 1000);
  const baseDay = Math.floor(now / 86400) * 86400;

  // 1. Seed D1 with:
  // - Permanent daily archive from days -450 (3Y), -25..-10 (partial 1M archive leaving -30..-26 unrecorded!)
  // - Hourly rows covering days -9..-2 (before and across 14d cutoff)
  // - Expired >30d 4h row, expired >90d 8h row, expired >14d hourly row, and >3d raw ticks + fresh recent raw ticks
  const insDaily = dbRaw.prepare(
    'INSERT INTO price_history_daily (asset_id, day_ts, price, open_price, high_price, low_price, samples, src, updated_at, open_ts, close_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  insDaily.run('usd', baseDay - 450 * 86400, 74000, 73800, 74200, 73700, 6, 'nerkhara', now, baseDay - 450 * 86400 + 3600, baseDay - 450 * 86400 + 72000);
  insDaily.run('usd', baseDay - 120 * 86400, 81000, 80800, 81200, 80700, 6, 'nerkhara', now, baseDay - 120 * 86400 + 3600, baseDay - 120 * 86400 + 72000);
  for (let d = 25; d >= 10; d--) {
    const dTs = baseDay - d * 86400;
    const p = 85000 + (25 - d) * 100;
    insDaily.run('usd', dTs, p, p - 50, p + 50, p - 50, 6, 'nerkhara', now, dTs + 3600, dTs + 72000);
  }

  const insHourly = dbRaw.prepare(
    'INSERT INTO price_history_hourly (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, updated_at, open_ts, close_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  // 8 days of hourly history (-9..-2) so 4h & 8h bootstrap covers last 9d
  for (let h = 9 * 24; h >= 48; h -= 2) {
    const bTs = baseDay + 12 * 3600 - h * 3600;
    const p = 87000 + Math.round((9 * 24 - h) * 15);
    insHourly.run('usd', bTs, p, p - 10, p + 15, p - 15, 2, 'nerkhara', now, bTs + 60, bTs + 1800);
  }
  // Old >14d hourly row that should be pruned by 14d retention while keeping daily intact
  insHourly.run('usd', baseDay - 20 * 86400 + 3600, 85500, 85400, 85550, 85400, 2, 'nerkhara', now, baseDay - 20 * 86400 + 3660, baseDay - 20 * 86400 + 4200);

  // Recent 2 days of raw ticks (within 3d window) + expired >3d raw ticks
  const insRaw = dbRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)');
  insRaw.run('usd', baseDay - 5 * 86400 + 3600, 86200, 'nerkhara'); // >3d expired
  for (let h = 47; h >= 1; h--) {
    const tTs = now - h * 3600;
    insRaw.run('usd', tTs, 89500 + (48 - h) * 10, 'nerkhara');
  }

  const env = {
    DB,
    PRICE_HISTORY_DAYS: '3',
    PRICE_HISTORY_HOURLY_DAYS: '14',
    PRICE_HISTORY_4H_DAYS: '30',
    PRICE_HISTORY_8H_DAYS: '90'
  };

  // 2. First call runs one-time bootstrap across raw, hourly, and daily -> populates 4h, 8h, and 3d tables
  const r1 = await runHourlyIncrementalRollup(env, { nowSec: now });
  assert.equal(r1.ok, true);
  assert.equal(r1.bootstrapped, true, 'First empty run must bootstrap timeframe bucket tables');
  assert.ok(dbRaw.prepare("SELECT COUNT(*) AS c FROM price_history_4h WHERE asset_id='usd'").get().c >= 20);
  assert.ok(dbRaw.prepare("SELECT COUNT(*) AS c FROM price_history_8h WHERE asset_id='usd'").get().c >= 15);
  assert.ok(dbRaw.prepare("SELECT COUNT(*) AS c FROM price_history_3d WHERE asset_id='usd'").get().c >= 5);

  // 3. Same-UTC-hour call performs 0 D1 queries!
  metrics.reset();
  const rSameHour = await runHourlyIncrementalRollup(env, { nowSec: now + 600 });
  assert.equal(rSameHour.ok, true);
  assert.equal(rSameHour.skipped, 'same_hour');
  assert.equal(metrics.historySelects.length, 0, 'Same-hour call must execute 0 D1 SELECT queries');

  // 4. Next UTC hour executes incremental rollup ONLY on changed buckets
  const nextHour = now + 3600;
  insRaw.run('usd', nextHour - 120, 90200, 'nerkhara');
  const rNextHour = await runHourlyIncrementalRollup(env, { nowSec: nextHour });
  assert.equal(rNextHour.ok, true);
  assert.equal(rNextHour.bootstrapped, false);
  assert.ok(rNextHour.hourly >= 1);
  assert.ok(rNextHour.b4h >= 1);
  assert.ok(rNextHour.b8h >= 1);

  // 5. Offline /api/history reads with 503 upstream failure verify 4h (1W), 8h + 3x/day backfill (1M), and 3d (3Y)
  const kvStore = new Map([[
    'prices:v1:snapshot',
    JSON.stringify({
      version: 1,
      snapshotId: 'snap-tf-1',
      snapshotSeq: 1,
      updatedAt: nextHour,
      checkedAt: nextHour,
      items: { usd: { price: 90200, change: 0.3, unit: 'IRT', kind: 'domestic', src: 'nerkhara', t: nextHour, receivedAt: nextHour, sourceTimestamp: nextHour } },
      feeds: {}
    })
  ]]);
  const histEnv = {
    ...env,
    PRICES_KV: {
      async get(k, o) { const v = kvStore.get(k); return v && o?.type === 'json' ? JSON.parse(v) : v; },
      async put(k, v) { kvStore.set(k, typeof v === 'string' ? v : JSON.stringify(v)); }
    }
  };

  const origFetch = globalThis.fetch;
  const origDateNow = Date.now;
  Date.now = () => nextHour * 1000;
  globalThis.fetch = async () => new Response('{}', { status: 503 });
  try {
    const body1W = await (await history(histEnv, new URL('https://darayi.example/api/history?id=usd&range=1W'))).json();
    assert.equal(body1W.resolution, '4h');
    assert.ok(body1W.points.length >= 25, `Offline 1W should return 4h buckets from price_history_4h, got ${body1W.points.length}`);

    const body1M = await (await history(histEnv, new URL('https://darayi.example/api/history?id=usd&range=1M'))).json();
    assert.equal(body1M.resolution, '8h');
    // Earliest recorded point is day -25 (NOT -30, keeping unrecorded left gap empty!), with 3x/day 8h expansion over daily-only days -25..-10
    assert.equal(body1M.points[0][0], baseDay - 25 * 86400, '1M must preserve left gap before oldest recorded daily point');
    assert.ok(body1M.points.length >= 55, `1M should expand daily-only days (3x/day) + 8h buckets, got ${body1M.points.length}`);

    const body3Y = await (await history(histEnv, new URL('https://darayi.example/api/history?id=usd&range=3Y'))).json();
    assert.equal(body3Y.resolution, '3d');
    assert.equal(body3Y.source, 'd1_daily');
    assert.ok(body3Y.points[0][1] === 74000, '3Y must preserve 450d permanent point from 3d/daily archive');
  } finally {
    globalThis.fetch = origFetch;
    Date.now = origDateNow;
  }

  // 6. Verify 3d/14d/30d/90d Free Tier pruning with permanent daily & 3d preservation
  // Seed expired 4h (>30d) and expired 8h (>90d) rows with daily backing rows + verify cleanup
  const exp4hTs = baseDay - 45 * 86400 + 14400;
  const exp8hTs = baseDay - 110 * 86400 + 28800;
  dbRaw.prepare(
    'INSERT INTO price_history_4h (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, updated_at, open_ts, close_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('usd', exp4hTs, 83500, 83400, 83600, 83300, 4, 'nerkhara', now, exp4hTs, exp4hTs + 3600);
  dbRaw.prepare(
    'INSERT INTO price_history_8h (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, updated_at, open_ts, close_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('usd', exp8hTs, 79500, 79400, 79600, 79300, 8, 'nerkhara', now, exp8hTs, exp8hTs + 7200);

  resetRollupState();
  const pruneRes = await rollupAndPrunePriceHistory(env, { nowSec: nextHour });
  assert.equal(pruneRes.ok, true, `Prune failed: ${JSON.stringify(pruneRes.errors)}`);
  assert.equal(pruneRes.deletedRaw, 1, 'Expired >3d raw row must be deleted after verification');
  assert.equal(pruneRes.deletedHourly, 1, 'Expired >14d hourly row must be deleted after verification');
  assert.equal(pruneRes.deleted4h, 1, 'Expired >30d 4h row must be deleted after daily verification');
  assert.equal(pruneRes.deleted8h, 1, 'Expired >90d 8h row must be deleted after daily verification');
  assert.ok(dbRaw.prepare("SELECT COUNT(*) AS c FROM price_history_daily WHERE asset_id='usd'").get().c >= 18, 'Daily archive remains permanent');
  assert.ok(dbRaw.prepare("SELECT COUNT(*) AS c FROM price_history_3d WHERE asset_id='usd'").get().c >= 6, '3d archive remains permanent');
});

test('worker-modules: WEB_APP_URL routes Web OAuth, CORS/CSRF, alerts email, and HTML SEO to https://malet.ir while keeping APP_URL intact for Android', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const DB = createSqliteD1(schemaSql);
  const db = DB.raw;

  const ANDROID_ORIGIN = 'https://darayi.clearworks.workers.dev';
  const WEB_ORIGIN = 'https://malet.ir';
  const PKG = 'ir.maallet.app';
  const env = {
    DB,
    WEB_APP_URL: WEB_ORIGIN,
    APP_URL: ANDROID_ORIGIN,
    AUTH_SECRET: 'test-web-vs-android-auth-secret-32-chars!!',
    GOOGLE_CLIENT_ID: 'gid-malet-test.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'gsec-malet-test',
    ANDROID_PACKAGE_NAME: PKG,
    ANDROID_SHA256_CERT_FINGERPRINTS: 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99',
    MAIL_WEBHOOK_URL: 'https://mail.example/hook',
    MAIL_WEBHOOK_SECRET: 'mail-secret-123'
  };

  let sentMailPayload = null;
  const tokenRedirects = [];
  const makeIdToken = (email) => {
    const h = b64u(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
    const p = b64u(new TextEncoder().encode(JSON.stringify({
      iss: 'https://accounts.google.com',
      aud: env.GOOGLE_CLIENT_ID,
      exp: Math.floor(Date.now() / 1000) + 3600,
      email_verified: true,
      sub: `sub_${email}`,
      email,
      name: 'Web User'
    })));
    return `${h}.${p}.sig`;
  };

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const u = typeof input === 'string' ? input : input?.url || '';
    if (u === 'https://oauth2.googleapis.com/token') {
      const params = new URLSearchParams(String(init.body || ''));
      tokenRedirects.push(params.get('redirect_uri'));
      return new Response(JSON.stringify({ id_token: makeIdToken('web-user@malet.ir') }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (u === 'https://mail.example/hook') {
      sentMailPayload = JSON.parse(String(init.body || '{}'));
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    // 1. Web Google OAuth uses WEB_APP_URL for redirect_uri and final Web redirects
    // Cross-host Web OAuth request (e.g. old workers.dev or www without ?app=android) redirects to WEB_APP_URL first so oauth_state cookie matches callback origin
    const offHostWebStart = await worker.fetch(
      new Request(`${ANDROID_ORIGIN}/api/auth/google/start`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '203.0.113.10' }
      }),
      env
    );
    assert.equal(offHostWebStart.status, 302);
    assert.equal(offHostWebStart.headers.get('location'), `${WEB_ORIGIN}/api/auth/google/start`);
    assert.equal(offHostWebStart.headers.get('set-cookie'), null, 'Off-host web OAuth redirect must not plant oauth_state cookie on wrong domain');

    const webStartRes = await worker.fetch(
      new Request(`${WEB_ORIGIN}/api/auth/google/start`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '203.0.113.10' }
      }),
      env
    );
    assert.equal(webStartRes.status, 302);
    const webGoogleUrl = new URL(webStartRes.headers.get('location'));
    assert.equal(webGoogleUrl.searchParams.get('redirect_uri'), `${WEB_ORIGIN}/api/auth/google/callback`);
    const webState = webGoogleUrl.searchParams.get('state');
    const webBindCookie = (webStartRes.headers.getSetCookie?.() || [webStartRes.headers.get('set-cookie') || ''])
      .map((raw) => /(?:^|;\s*)oauth_web_bind=([^;]*)/.exec(raw)?.[1])
      .find(Boolean);
    assert.ok(webBindCookie, 'Web OAuth start must set oauth_web_bind cookie');

    const webCbRes = await worker.fetch(
      new Request(`${WEB_ORIGIN}/api/auth/google/callback?code=g_web_ok&state=${encodeURIComponent(webState)}`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '203.0.113.10', cookie: `oauth_state=${webState}; oauth_web_bind=${webBindCookie}` }
      }),
      env
    );
    assert.equal(webCbRes.status, 302);
    assert.ok((webCbRes.headers.get('location') || '').startsWith(`${WEB_ORIGIN}/#login_code=`));
    assert.equal(tokenRedirects[0], `${WEB_ORIGIN}/api/auth/google/callback`);

    // Web OAuth cancellation redirects to WEB_APP_URL/?auth_error=denied (never APP_URL)
    const webErrStart = await worker.fetch(
      new Request(`${WEB_ORIGIN}/api/auth/google/start`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '203.0.113.11' }
      }),
      env
    );
    const webErrState = new URL(webErrStart.headers.get('location')).searchParams.get('state');
    const webErrCb = await worker.fetch(
      new Request(`${WEB_ORIGIN}/api/auth/google/callback?error=access_denied&state=${encodeURIComponent(webErrState)}`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '203.0.113.11', cookie: `oauth_state=${webErrState}` }
      }),
      env
    );
    assert.equal(webErrCb.status, 302);
    assert.equal(webErrCb.headers.get('location'), `${WEB_ORIGIN}/?auth_error=denied`);

    // 2. Android Google OAuth preserves APP_URL (darayi.clearworks.workers.dev) for redirect_uri, /auth/app-callback, intent://, and assetlinks.json
    const andStartRes = await worker.fetch(
      new Request(`${ANDROID_ORIGIN}/api/auth/google/start?app=android`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '203.0.113.12' }
      }),
      env
    );
    assert.equal(andStartRes.status, 302);
    const andGoogleUrl = new URL(andStartRes.headers.get('location'));
    assert.equal(andGoogleUrl.searchParams.get('redirect_uri'), `${ANDROID_ORIGIN}/api/auth/google/callback`);
    const andState = andGoogleUrl.searchParams.get('state');

    const andCbRes = await worker.fetch(
      new Request(`${ANDROID_ORIGIN}/api/auth/google/callback?code=g_and_ok&state=${encodeURIComponent(andState)}`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '203.0.113.12', cookie: `oauth_state=${andState}` }
      }),
      env
    );
    assert.equal(andCbRes.status, 302);
    const andIntent = andCbRes.headers.get('location') || '';
    assert.ok(andIntent.startsWith(`intent://darayi.clearworks.workers.dev/auth/app-callback?code=`));
    assert.ok(andIntent.includes(encodeURIComponent(`${ANDROID_ORIGIN}/auth/app-callback?code=`)));
    assert.equal(tokenRedirects[1], `${ANDROID_ORIGIN}/api/auth/google/callback`);

    // 3. CORS & CSRF verifyCsrf accept https://malet.ir cleanly
    const corsRes = await worker.fetch(
      new Request(`${ANDROID_ORIGIN}/api/prices`, {
        method: 'GET',
        headers: { origin: WEB_ORIGIN }
      }),
      env
    );
    assert.equal(corsRes.headers.get('access-control-allow-origin'), WEB_ORIGIN);
    assert.doesNotThrow(() => verifyCsrf(new Request(`${WEB_ORIGIN}/api/me/data`, {
      method: 'PUT',
      headers: { origin: WEB_ORIGIN, 'content-type': 'application/json' }
    }), env, new URL(`${ANDROID_ORIGIN}/api/me/data`)));

    // 4. Web alert email CTA links to WEB_APP_URL (https://malet.ir), never APP_URL
    const nowSec = Math.floor(Date.now() / 1000);
    db.prepare('INSERT INTO users(id, email, name, created_at) VALUES (?, ?, ?, ?)').run('u_alert_web', 'alert-web-user@malet.ir', 'Web User', nowSec);
    db.prepare('INSERT INTO alerts(id, user_id, asset_id, direction, price, created_at) VALUES (?, ?, ?, ?, ?, ?)').run('al_web_1', 'u_alert_web', 'usd', 'above', 90000, nowSec - 60);
    await checkAlerts(env, {
      usd: { price: 91500, unit: 'IRT', kind: 'domestic', src: 'bonbast', t: nowSec, sourceTimestamp: nowSec, receivedAt: nowSec }
    });
    assert.ok(sentMailPayload?.html?.includes(`href="${WEB_ORIGIN}"`), 'Alert email button must link to WEB_APP_URL https://malet.ir');
    assert.equal(sentMailPayload?.html?.includes('darayi.clearworks.workers.dev'), false, 'Alert email must never leak APP_URL');

    // 5. Worker static manifest & HTML shell never leak darayi.clearworks.workers.dev
    assert.equal(JSON.stringify(MANIFEST).includes('darayi.clearworks.workers.dev'), false);
    assert.ok(JSON.stringify(MANIFEST).includes('malet.ir'));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('worker-modules: domestic D1 history stays intact across API provider switches while preserving src tags in D1', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const DB = createSqliteD1(schemaSql);
  const dbRaw = DB.raw;

  const now = Math.floor(Date.UTC(2026, 11, 16, 12, 0, 0) / 1000);
  const baseDay = Math.floor(now / 86400) * 86400;

  // Older days & hours recorded under 'nerkhara'; recent 2 days & live recorded under 'bonbast'
  const insDaily = dbRaw.prepare(
    'INSERT INTO price_history_daily (asset_id, day_ts, price, open_price, high_price, low_price, samples, src, updated_at, open_ts, close_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  for (let d = 25; d >= 3; d--) {
    const dTs = baseDay - d * 86400;
    const p = 86000 + (25 - d) * 150;
    insDaily.run('usd', dTs, p, p - 40, p + 40, p - 40, 6, 'nerkhara', now, dTs + 3600, dTs + 72000);
  }
  const insHourly = dbRaw.prepare(
    'INSERT INTO price_history_hourly (asset_id, bucket_ts, price, open_price, high_price, low_price, samples, src, updated_at, open_ts, close_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  for (let h = 48; h >= 12; h--) {
    const bTs = now - h * 3600;
    const p = 89300 + (48 - h) * 8;
    insHourly.run('usd', bTs, p, p - 5, p + 10, p - 5, 2, 'nerkhara', now, bTs + 60, bTs + 1800);
  }
  for (let h = 11; h >= 2; h--) {
    const bTs = now - h * 3600;
    const p = 89600 + (11 - h) * 10;
    insHourly.run('usd', bTs, p, p - 5, p + 10, p - 5, 2, 'bonbast', now, bTs + 60, bTs + 1800);
  }
  const insRaw = dbRaw.prepare('INSERT INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)');
  insRaw.run('usd', now - 5400, 89680, 'nerkhara');
  insRaw.run('usd', now - 3600, 89700, 'bonbast');
  insRaw.run('usd', now - 1800, 89720, 'bonbast');

  const kvStore = new Map([[
    'prices:v1:snapshot',
    JSON.stringify({
      version: 1,
      snapshotId: 'snap-multi-src-1',
      snapshotSeq: 1,
      updatedAt: now,
      checkedAt: now,
      items: { usd: { price: 89750, change: 0.2, unit: 'IRT', kind: 'domestic', src: 'bonbast', t: now - 60, receivedAt: now, sourceTimestamp: now - 60 } },
      feeds: {}
    })
  ]]);
  const env = {
    DB,
    PRICES_KV: {
      async get(k, o) { const v = kvStore.get(k); return v && o?.type === 'json' ? JSON.parse(v) : v; },
      async put(k, v) { kvStore.set(k, typeof v === 'string' ? v : JSON.stringify(v)); }
    }
  };

  // Verify D1 retains explicit src names
  const srcCounts = dbRaw.prepare("SELECT src, COUNT(*) AS c FROM price_history_hourly WHERE asset_id='usd' GROUP BY src ORDER BY src").all();
  assert.deepEqual(srcCounts.map((r) => r.src), ['bonbast', 'nerkhara']);

  const origFetch = globalThis.fetch;
  const origDateNow = Date.now;
  Date.now = () => now * 1000;
  globalThis.fetch = async () => new Response('{}', { status: 503 });
  try {
    const body1D = await (await history(env, new URL('https://malet.ir/api/history?id=usd&range=1D'))).json();
    assert.ok(body1D.points.some((p) => p[1] === 89680), '1D must keep prior nerkhara intraday ticks');
    assert.ok(body1D.points.some((p) => p[1] >= 89720), '1D must keep newer bonbast ticks');

    const body3D = await (await history(env, new URL('https://malet.ir/api/history?id=usd&range=3D'))).json();
    assert.ok(body3D.points[0][1] <= 89400, '3D must preserve older nerkhara hourly points after API switches to bonbast');
    assert.ok(body3D.points.at(-1)[1] >= 89720);

    const body1M = await (await history(env, new URL('https://malet.ir/api/history?id=usd&range=1M'))).json();
    assert.equal(body1M.points[0][1], 86000, '1M must preserve 25-day-old nerkhara daily history when active API is bonbast');
    assert.ok(body1M.points.at(-1)[1] >= 89720);

    // Same-day dual-src row (e.g., an outage spike day under another provider) must not erase the continuous provider day in 1W/1M expansion
    const pivotDayTs = baseDay - 5 * 86400;
    insDaily.run('usd', pivotDayTs, 98500, 98000, 99000, 98000, 1, 'iran_market', now, pivotDayTs + 75600, pivotDayTs + 79200);
    __resetWorkerStateForTests();
    const body1MAfterDualDay = await (await history(env, new URL('https://malet.ir/api/history?id=usd&range=1M'))).json();
    assert.ok(
      body1MAfterDualDay.points.some((p) => p[0] >= pivotDayTs && p[0] < pivotDayTs + 86400 && p[1] === 89000),
      'Same-day dual-src daily entry must preserve continuous nerkhara bar rather than letting isolated iran_market entry overwrite it'
    );
  } finally {
    globalThis.fetch = origFetch;
    Date.now = origDateNow;
  }
});

test('worker-modules (showcase): TRY 1M serves from KV bundle with 0 D1 SELECT queries and 0 upstream fetches even when aged', async () => {
  __resetWorkerStateForTests();
  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const { DB, metrics } = createInstrumentedD1(schemaSql);
  const now = 1790000000;
  const baseDay = Math.floor(now / 86400) * 86400;
  const pts = [];
  for (let d = 29; d >= 0; d--) {
    pts.push([baseDay - d * 86400 + 8 * 3600, 5580 + (29 - d) * 2]);
    pts.push([baseDay - d * 86400 + 16 * 3600, 5582 + (29 - d) * 2]);
  }
  const agedTs = now - 20000; // older than 2h TTL to confirm showcase serves ready bundle without D1 hit
  const kvStore = new Map([
    [
      'charts:bundle:v1',
      JSON.stringify({
        version: 1,
        bundleId: 'hbundle_showcase_1',
        bundleSeq: 1,
        updatedAt: agedTs,
        checkedAt: agedTs,
        cacheVersion: 0,
        sig: 'sig-try-showcase',
        assets: {
          try: {
            '1M': {
              cachedAt: agedTs,
              data: {
                id: 'try',
                range: '1M',
                currency: 'IRT',
                source: 'iran_market',
                chartSource: 'iran_market',
                resolution: '8h',
                dataStatus: 'archived',
                isDomestic: true,
                lastDataAt: pts.at(-1)[0],
                points: pts
              }
            }
          }
        }
      })
    ]
  ]);
  const env = {
    DB,
    PRICES_KV: {
      async get(k, o) { const v = kvStore.get(k); return v && o?.type === 'json' ? JSON.parse(v) : v; },
      async put(k, v) { kvStore.set(k, typeof v === 'string' ? v : JSON.stringify(v)); }
    }
  };
  let fetchCalls = 0;
  const origFetch = globalThis.fetch;
  const origDateNow = Date.now;
  Date.now = () => now * 1000;
  globalThis.fetch = async () => {
    fetchCalls++;
    return new Response('{}', { status: 500 });
  };
  try {
    metrics.reset();
    const res = await history(env, new URL('https://malet.ir/api/history?id=try&range=1M'));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.id, 'try');
    assert.equal(body.range, '1M');
    assert.equal(body.points.length, pts.length);
    assert.equal(fetchCalls, 0, 'Showcase bundle hit must make 0 external fetch calls');
    assert.equal(metrics.historySelects.length, 0, 'Showcase bundle hit must execute 0 D1 price_history SELECT queries');
  } finally {
    globalThis.fetch = origFetch;
    Date.now = origDateNow;
  }
});

test('worker-modules: reserved email quota pools and alerts never silently set triggered_at on delivery failure', async () => {
  __resetWorkerStateForTests();
  const mailMod = await import('../src/worker/services/mail.js');
  const { resolveHistoryAndOpsDbs } = await import('../src/worker/db/market-history-store.js');
  const defaultPolicy = mailMod.getMailQuotaPolicy({});
  assert.ok(defaultPolicy.maxRegisterBudget > 50, 'Default register budget must exceed removed fixed 50/day ceiling');
  assert.ok(defaultPolicy.maxAuthCap < defaultPolicy.totalCap, 'Alert reserve must remain strictly protected');
  assert.equal(defaultPolicy.totalCap - defaultPolicy.maxAuthCap, mailMod.DAILY_ALERT_EMAIL_RESERVE);
  assert.equal(defaultPolicy.maxAuthCap - defaultPolicy.maxRegisterBudget, mailMod.DAILY_RESET_EMAIL_RESERVE);

  const schemaSql = fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8');
  const DB = createSqliteD1(schemaSql);
  const db = DB.raw;
  const nowSec = Math.floor(Date.now() / 1000);
  const dayKey = new Date().toISOString().slice(0, 10);

  // Exhaust registration daily budget completely -> reset and alert MUST still be allowed
  db.prepare('INSERT INTO rate_limits (k, count, reset_at) VALUES (?, ?, ?)').run(
    `email_register_daily:${dayKey}`,
    defaultPolicy.maxRegisterBudget,
    nowSec + 86400
  );
  const env = {
    DB,
    MAIL_WEBHOOK_URL: 'https://mail.example.com/hook',
    MAIL_WEBHOOK_SECRET: 'hook-secret-test',
    WEB_APP_URL: 'https://malet.ir'
  };
  await assert.rejects(
    () => mailMod.consumeDailyEmailQuota(env, false, 'register'),
    (err) => err && err.code === 'MAIL_QUOTA_EXCEEDED' && err.status === 429
  );
  // Password reset & alert categories still pass
  await mailMod.consumeDailyEmailQuota(env, false, 'reset');
  await mailMod.consumeDailyEmailQuota(env, true, 'alert');

  // Exhaust total daily email quota so alert hits quota failure -> must NOT set triggered_at and must NOT increment attempts
  db.prepare('INSERT OR REPLACE INTO rate_limits (k, count, reset_at) VALUES (?, ?, ?)').run(
    `email_total_daily:${dayKey}`,
    mailMod.DAILY_TOTAL_EMAIL_CAP,
    nowSec + 86400
  );
  db.prepare('INSERT INTO users(id, email, name, created_at) VALUES (?, ?, ?, ?)').run('u_q_1', 'demo-alert@example.test', 'Alert User', nowSec);
  db.prepare('INSERT INTO alerts(id, user_id, asset_id, direction, price, attempts, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'al_q_1',
    'u_q_1',
    'usd',
    'above',
    90000,
    4,
    nowSec - 60
  );
  await checkAlerts(env, {
    usd: { price: 92000, unit: 'IRT', kind: 'domestic', src: 'bonbast', t: nowSec, sourceTimestamp: nowSec, receivedAt: nowSec }
  });
  const afterQuota = db.prepare('SELECT triggered_at, attempts FROM alerts WHERE id=?').get('al_q_1');
  assert.equal(afterQuota.triggered_at, null, 'Quota failure must NEVER mark alert triggered_at');
  assert.equal(afterQuota.attempts, 4, 'Quota failure must NOT burn alert retry attempts');

  // Transient webhook 500 failure on 5th attempt -> still MUST NOT set triggered_at!
  db.prepare('DELETE FROM rate_limits WHERE k=?').run(`email_total_daily:${dayKey}`);
  db.prepare('UPDATE alert_delivery SET retry_at=0, lease_until=0 WHERE alert_id=?').run('al_q_1');
  __resetWorkerStateForTests();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error: 'temp' }), { status: 500 });
  try {
    await checkAlerts(env, {
      usd: { price: 92000, unit: 'IRT', kind: 'domestic', src: 'bonbast', t: nowSec, sourceTimestamp: nowSec, receivedAt: nowSec }
    });
  } finally {
    globalThis.fetch = origFetch;
  }
  const afterFail5 = db.prepare('SELECT triggered_at, attempts FROM alerts WHERE id=?').get('al_q_1');
  assert.equal(afterFail5.triggered_at, null, 'Transient failure on attempt 5 must NEVER silently mark alert as triggered');
  assert.equal(afterFail5.attempts, 5);

  // resolveHistoryAndOpsDbs enables durable mirror failure ledger by default in dual mode
  const dualResolved = resolveHistoryAndOpsDbs({
    DB,
    MARKET_HISTORY_DB_MODE: 'dual',
    TURSO_MARKET_DB_URL: 'libsql://example-market.turso.io',
    TURSO_MARKET_AUTH_TOKEN: 'dummy-token-for-unit-test'
  });
  assert.equal(dualResolved.mode, 'dual');
  assert.equal(dualResolved.usesTurso, true);
  assert.equal(dualResolved.ledgerActive, true);
});




