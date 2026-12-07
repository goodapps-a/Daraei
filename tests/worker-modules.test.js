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
} from '../src/worker.js';

import { sha256 } from '../src/shared/security/index.js';
import { HttpError, verifyCsrf, withIsolatedPrivateHeaders } from '../src/worker/http.js';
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
      for (const s of stmts) out.push(await s.run());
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
