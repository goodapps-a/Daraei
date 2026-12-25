import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { assembleFrontendHtml } from './src/client/assemble.js';
import {
  cleanData,
  validateTransactions,
  isSafePublicUrl,
  hashPassword,
  verifyPassword,
  parsePbkdf2Hash,
  iterOf,
  PBKDF2_DEFAULT,
  normCode,
  getAdminEmails,
  getPrimaryAdminEmail,
  isEmailAdmin,
  getConfiguredAdminPassword,
  getAdminSecret,
  extractInlineScriptBodies,
  buildHtmlCsp,
  PROD_CSP,
  sha256Hex,
  hmacHex,
  createMemoryRateLimiter
} from './src/modules/security.js';
import crypto from 'node:crypto';
import {
  D1_HISTORY_ASSET_IDS,
  KV_SNAPSHOT_KEY,
  CHART_RANGES,
  getStaleThresholdSec,
  isPriceItemStale,
  parseBonbastPayload,
  preservePricePrecision,
  normalizeCandleOpenTimeSec,
  parseBinanceKlineEntry,
  filterPointsStrictlyInRange,
  computeRangeChangePct,
  buildHistoryMetadata,
  resolveCryptoIconByAssetId,
  SPARKS_SNAPSHOT_KEY,
  SPARK_MAX_POINTS,
  SPARK_WINDOW_SEC,
  downsampleSparkPoints,
  mergeRollingSparkPoints,
  normalizeSparksSnapshotMeta,
  normalizeHistorySourceTag,
  selectConsistentIntradaySeries,
  isArchiveAnchorCompatible,
  isLivePointCompatibleWithChart
} from './src/modules/market-core.js';
import worker, {
  PriceCoordinator,
  getPriceFreshnessS,
  loadData,
  saveData,
  transferUserAssetsSafely,
  runCron,
  rateLimit,
  writePricesKvSnapshot,
  getPrices,
  getSparks,
  publicSparks,
  buildAndPersistServerSparks,
  refreshPrices,
  recordD1DomesticHistory,
  checkAlerts,
  refreshMeta,
  ensureDatabaseMigrations,
  getDatabaseMigrationStatus,
  history,
  __resetWorkerStateForTests,
  __ageUserDataCacheForTests
} from './src/worker.js';

test('normCode converts Persian and Arabic digits to ASCII digits and strips non-digits', () => {
  assert.equal(normCode('۱۲۳۴۵۶'), '123456');
  assert.equal(normCode('١٢٣٤٥٦'), '123456');
  assert.equal(normCode(' ۱ ۲ - ۳ ۴ ۵ ۶ '), '123456');
  assert.equal(normCode('abc۹۰def'), '90');
});

test('cleanData sanitizes holdings, watch, featured, alerts, and settings', () => {
  const raw = {
    holdings: [
      { id: 'tx_1', assetId: 'btc', qty: '0.5', buyPrice: '65000', fee: '2', side: 'buy', wallet: 'کیف اصلی', date: '1403/08/01' },
      { id: 'bad_id_$$$', assetId: 'btc', qty: 1, buyPrice: 100 },
      { id: 'tx_neg', assetId: 'usd', qty: -5, buyPrice: 50000 }
    ],
    watch: ['usd', 'gold18', 'usd', 'INVALID_ID_$$$'],
    featured: ['btc', 'eth', 'btc'],
    alerts: [
      { id: 'al_1', assetId: 'usd', direction: 'above', price: '70000', currency: 'IRT' },
      { id: 'al_bad', assetId: 'usd', direction: 'sideways', price: 70000 }
    ],
    settings: { theme: 'dark', unit: 'rial', privacy: 1, filter: 'gold' }
  };

  const cleaned = cleanData(raw);
  assert.equal(cleaned.holdings.length, 1);
  assert.equal(cleaned.holdings[0].id, 'tx_1');
  assert.equal(cleaned.holdings[0].qty, 0.5);
  assert.deepEqual(cleaned.watch, ['usd', 'gold18']);
  assert.deepEqual(cleaned.featured, ['btc', 'eth']);
  assert.equal(cleaned.alerts.length, 1);
  assert.equal(cleaned.alerts[0].id, 'al_1');
  assert.deepEqual(cleaned.settings, { theme: 'dark', unit: 'rial', privacy: true, filter: 'gold' });
});

test('validateTransactions enforces wallet balances and valid transfer destinations', () => {
  // Valid buy -> sell -> transfer sequence
  assert.doesNotThrow(() => {
    validateTransactions([
      { id: '1', assetId: 'usd', side: 'buy', qty: 100, buyPrice: 60000, wallet: 'اصلی', date: '1403/01/01', createdAt: 1 },
      { id: '2', assetId: 'usd', side: 'sell', qty: 40, buyPrice: 62000, wallet: 'اصلی', date: '1403/01/02', createdAt: 2 },
      { id: '3', assetId: 'usd', side: 'transfer', qty: 60, buyPrice: 60000, wallet: 'اصلی', toWallet: 'صندوق', date: '1403/01/03', createdAt: 3 },
      { id: '4', assetId: 'usd', side: 'sell', qty: 60, buyPrice: 63000, wallet: 'صندوق', date: '1403/01/04', createdAt: 4 }
    ]);
  });

  // Insufficient balance throws
  assert.throws(
    () => {
      validateTransactions([
        { id: '1', assetId: 'usd', side: 'buy', qty: 50, buyPrice: 60000, wallet: 'اصلی', date: '1403/01/01', createdAt: 1 },
        { id: '2', assetId: 'usd', side: 'sell', qty: 80, buyPrice: 62000, wallet: 'اصلی', date: '1403/01/02', createdAt: 2 }
      ]);
    },
    /موجودی کیف پول/
  );

  // Transfer to same wallet throws
  assert.throws(
    () => {
      validateTransactions([
        { id: '1', assetId: 'usd', side: 'buy', qty: 50, buyPrice: 60000, wallet: 'اصلی', date: '1403/01/01', createdAt: 1 },
        { id: '2', assetId: 'usd', side: 'transfer', qty: 20, buyPrice: 60000, wallet: 'اصلی', toWallet: 'اصلی', date: '1403/01/02', createdAt: 2 }
      ]);
    },
    /کیف پول مقصد/
  );
});

test('isSafePublicUrl blocks SSRF vectors (numeric IPs, IPv6, octal/hex, nip.io, sslip.io, localhost)', () => {
  // Allowed public HTTPS / WSS endpoints
  assert.equal(isSafePublicUrl('https://api.kucoin.com/api/v1/market/allTickers'), true);
  assert.equal(isSafePublicUrl('https://nerkhara.com/api/v1/latest.json'), true);
  assert.equal(isSafePublicUrl('wss://stream.binance.com:443/ws/!miniTicker@arr'), true);

  // Blocked schemes, ports, credentials
  assert.equal(isSafePublicUrl('http://api.kucoin.com/api/v1/market/allTickers'), false);
  assert.equal(isSafePublicUrl('https://api.kucoin.com:8443/api'), false);
  assert.equal(isSafePublicUrl('https://user:pass@api.kucoin.com/'), false);

  // Blocked localhost & internal hostnames
  assert.equal(isSafePublicUrl('https://localhost/api'), false);
  assert.equal(isSafePublicUrl('https://sub.localhost/api'), false);
  assert.equal(isSafePublicUrl('https://service.internal/api'), false);
  assert.equal(isSafePublicUrl('https://metadata.google.internal/computeMetadata/v1/'), false);

  // Blocked all numeric IPs (dotted decimal, public IP, private IP, decimal int, hex, octal, IPv6)
  assert.equal(isSafePublicUrl('https://127.0.0.1/'), false);
  assert.equal(isSafePublicUrl('https://169.254.169.254/latest/meta-data/'), false);
  assert.equal(isSafePublicUrl('https://1.1.1.1/dns-query'), false);
  assert.equal(isSafePublicUrl('https://2130706433/'), false);
  assert.equal(isSafePublicUrl('https://0x7f000001/'), false);
  assert.equal(isSafePublicUrl('https://0177.0.0.1/'), false);
  assert.equal(isSafePublicUrl('https://[::1]/'), false);
  assert.equal(isSafePublicUrl('https://[2606:4700:4700::1111]/'), false);

  // Blocked wildcard DNS rebinding domains
  assert.equal(isSafePublicUrl('https://127.0.0.1.nip.io/'), false);
  assert.equal(isSafePublicUrl('https://169-254-169-254.sslip.io/'), false);
  assert.equal(isSafePublicUrl('https://10.0.0.1.xip.io/'), false);
  assert.equal(isSafePublicUrl('https://app.localtest.me/'), false);
  assert.equal(isSafePublicUrl('https://lvh.me/'), false);
});

test('hashPassword, verifyPassword, and PBKDF2_ITER clamping work and detect older iterations', async () => {
  assert.equal(PBKDF2_DEFAULT, 25000);
  assert.equal(iterOf({}), 25000);
  assert.equal(iterOf({ PBKDF2_ITER: '500' }), 1000);
  assert.equal(iterOf({ PBKDF2_ITER: '250000' }), 100000);
  assert.equal(iterOf({ PBKDF2_ITER: '15000' }), 15000);

  const legacyEnv = { PBKDF2_ITER: '10000' };
  const hashLegacy = await hashPassword('MyStrongPass!99', legacyEnv);
  const parsed = parsePbkdf2Hash(hashLegacy);
  assert.ok(parsed);
  assert.equal(parsed.iter, 10000);

  // Legacy 10k hash still verifies cleanly under the 25k default and is flagged for lazy re-hash on login
  assert.equal(await verifyPassword('MyStrongPass!99', hashLegacy, {}), true);
  assert.equal(await verifyPassword('WrongPass!99', hashLegacy, {}), false);
  assert.equal(parsed.iter < iterOf({}), true);
});

test('saveData throws 409 Conflict with latest data when baseRevision does not match D1 updated_at', async () => {
  const storedRow = {
    holdings: JSON.stringify([{ id: 'tx_server', assetId: 'usd', qty: 10, buyPrice: 60000, fee: 0, side: 'buy', wallet: 'اصلی', toWallet: '', createdAt: 100, date: '1403/01/01', note: '' }]),
    watch: JSON.stringify(['usd', 'gold18']),
    featured: JSON.stringify(['usd']),
    settings: JSON.stringify({ theme: 'dark', unit: 'toman', privacy: false, filter: 'all' }),
    updated_at: 5000
  };

  const mockEnv = {
    DB: {
      prepare(sql) {
        return {
          bind(..._args) {
            return {
              async first() {
                if (sql.includes('SELECT updated_at FROM user_data')) {
                  return { updated_at: storedRow.updated_at };
                }
                if (sql.includes('SELECT holdings,watch,featured,settings,updated_at FROM user_data')) {
                  return storedRow;
                }
                return null;
              },
              async all() {
                return { results: [] };
              }
            };
          }
        };
      }
    }
  };

  await assert.rejects(
    async () => {
      await saveData(mockEnv, 'u_test_1', {
        baseRevision: 4999, // Stale revision! Server is at 5000
        holdings: [],
        watch: ['btc'],
        featured: ['btc'],
        alerts: [],
        settings: { theme: 'light', unit: 'toman', privacy: false, filter: 'all' }
      });
    },
    (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.extra.updatedAt, 5000);
      assert.equal(err.extra.data.holdings.length, 1);
      assert.equal(err.extra.data.holdings[0].id, 'tx_server');
      return true;
    }
  );
});

function createSqliteD1Wrapper(db) {
  const stats = { reads: 0, writes: 0, queries: [] };
  const makeBound = (sql, args = []) => ({
    sql,
    args,
    async first() {
      stats.queries.push(sql);
      if (/^\s*SELECT/i.test(sql)) stats.reads++;
      else stats.writes++;
      const stmt = db.prepare(sql);
      return stmt.get(...args) || null;
    },
    async all() {
      stats.queries.push(sql);
      if (/^\s*SELECT/i.test(sql)) stats.reads++;
      else stats.writes++;
      const stmt = db.prepare(sql);
      return { results: stmt.all(...args) };
    },
    async run() {
      stats.queries.push(sql);
      stats.writes++;
      const stmt = db.prepare(sql);
      const res = stmt.run(...args);
      return { meta: { changes: Number(res.changes || 0) } };
    }
  });

  return {
    stats,
    DB: {
      prepare(sql) {
        return {
          bind(...args) {
            return makeBound(sql, args);
          },
          first() {
            return makeBound(sql, []).first();
          },
          all() {
            return makeBound(sql, []).all();
          },
          run() {
            return makeBound(sql, []).run();
          }
        };
      },
      async batch(stmts) {
        const out = [];
        for (const s of stmts) {
          if (/^\s*SELECT/i.test(s.sql)) {
            out.push(await s.all());
          } else {
            out.push(await s.run());
          }
        }
        return out;
      }
    }
  };
}

test('rateLimit persists to standard rate_limits(k, count, reset_at) and non-destructively upgrades legacy rate_limits(k, n, win)', async () => {
  __resetWorkerStateForTests();

  // Part A: Standard schema from schema.sql
  const dbStd = new DatabaseSync(':memory:');
  dbStd.exec('CREATE TABLE rate_limits (k TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, reset_at INTEGER NOT NULL DEFAULT 0);');
  const { DB: d1Std } = createSqliteD1Wrapper(dbStd);

  await rateLimit({ DB: d1Std }, 'login:test@example.com', 2, 900, true);
  await rateLimit({ DB: d1Std }, 'login:test@example.com', 2, 900, true);
  await assert.rejects(
    () => rateLimit({ DB: d1Std }, 'login:test@example.com', 2, 900, true),
    (err) => err.status === 429
  );

  // Part B: Legacy production schema rate_limits(k, n, win) with pre-existing rows
  __resetWorkerStateForTests();
  const dbLeg = new DatabaseSync(':memory:');
  dbLeg.exec('CREATE TABLE rate_limits (k TEXT PRIMARY KEY, n INTEGER NOT NULL, win INTEGER NOT NULL);');
  dbLeg.prepare('INSERT INTO rate_limits(k, n, win) VALUES (?, ?, ?)').run('legacy_row_preserved', 7, 123456);
  const { DB: d1Leg } = createSqliteD1Wrapper(dbLeg);

  await rateLimit({ DB: d1Leg }, 'otp:user@example.com', 2, 900, true);
  await rateLimit({ DB: d1Leg }, 'otp:user@example.com', 2, 900, true);
  // Simulate a second isolate hitting D1 when in-memory map is empty
  __resetWorkerStateForTests();
  await assert.rejects(
    () => rateLimit({ DB: d1Leg }, 'otp:user@example.com', 2, 900, true),
    (err) => err.status === 429
  );

  // Verify legacy row was preserved intact and its n/win were never overwritten or deleted
  const preserved = dbLeg.prepare('SELECT k, n, win, count, reset_at FROM rate_limits WHERE k = ?').get('legacy_row_preserved');
  assert.equal(preserved.k, 'legacy_row_preserved');
  assert.equal(preserved.n, 7);
  assert.equal(preserved.win, 123456);
  assert.equal(preserved.count, 0);
  assert.equal(preserved.reset_at, 0);
});

test('KV snapshot reads, writes, unchanged-snapshot write suppression, and D1 fallback work accurately', async () => {
  __resetWorkerStateForTests();

  const kvStore = new Map();
  let kvWriteCount = 0;
  let kvReadCount = 0;
  const mockKv = {
    async get(k, opts) {
      kvReadCount++;
      const raw = kvStore.get(k);
      if (!raw) return null;
      return opts?.type === 'json' ? JSON.parse(raw) : raw;
    },
    async put(k, v) {
      kvWriteCount++;
      kvStore.set(k, v);
    }
  };

  const now = Math.floor(Date.now() / 1000);
  const sampleData = {
    updatedAt: now,
    checkedAt: now,
    items: {
      usd: { price: 85000, change: 1.2, unit: 'IRT', t: now },
      btc: { price: 92000, change: 2.5, unit: 'USDT', crypto: 1, t: now }
    },
    feeds: { domestic: { ok: true, checkedAt: now } }
  };

  // First write succeeds
  const w1 = await writePricesKvSnapshot({ PRICES_KV: mockKv }, sampleData, true);
  assert.equal(w1, true);
  assert.equal(kvWriteCount, 1);

  // Immediate repeat cron write with identical prices is suppressed (prevents redundant 5m KV writes)
  const w2 = await writePricesKvSnapshot({ PRICES_KV: mockKv }, sampleData, true);
  assert.equal(w2, false);
  assert.equal(kvWriteCount, 1);

  // Changing a price triggers a new KV write immediately when forceWrite=true
  sampleData.items.usd = { ...sampleData.items.usd, price: 85200 };
  const w3 = await writePricesKvSnapshot({ PRICES_KV: mockKv }, sampleData, true);
  assert.equal(w3, true);
  assert.equal(kvWriteCount, 2);

  // Cold start loads from PRICES_KV without touching D1
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB, stats } = createSqliteD1Wrapper(db);

  const loaded = await getPrices({ PRICES_KV: mockKv, DB });
  assert.equal(loaded.items.usd.price, 85200);
  assert.equal(kvReadCount, 1);
  assert.equal(stats.reads, 0);

  // Fallback to D1 kv table when PRICES_KV is unbound
  __resetWorkerStateForTests();
  db.prepare('INSERT INTO kv(k, v, updated_at) VALUES (?, ?, ?)').run(
    KV_SNAPSHOT_KEY,
    JSON.stringify({ updatedAt: now, checkedAt: now, items: { usd: { price: 84900, unit: 'IRT' } }, feeds: {} }),
    now
  );
  const loadedFromD1 = await getPrices({ DB });
  assert.equal(loadedFromD1.items.usd.price, 84900);
  assert.equal(stats.reads, 1);
});

test('Cold-start recordD1DomesticHistory hydrates from KV snapshot with 0 D1 reads and deduplicates unchanged prices', async () => {
  __resetWorkerStateForTests();

  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB, stats } = createSqliteD1Wrapper(db);

  const now = Math.floor(Date.now() / 1000);
  const items = {};
  const lastHistory = {};
  for (const id of D1_HISTORY_ASSET_IDS) {
    items[id] = { price: 80000, change: 0.5, unit: 'IRT', t: now, receivedAt: now, sourceTimestamp: now - 30 };
    lastHistory[id] = [80000, now - 120]; // recorded 2 minutes ago with same price
  }

  const kvStore = new Map([
    [KV_SNAPSHOT_KEY, JSON.stringify({ version: 1, updatedAt: now - 120, checkedAt: now - 120, items, feeds: {}, lastHistory })]
  ]);
  const mockKv = {
    async get(k, opts) {
      const raw = kvStore.get(k);
      return raw && opts?.type === 'json' ? JSON.parse(raw) : raw;
    },
    async put(k, v) {
      kvStore.set(k, v);
    }
  };

  // Cold start: recordD1DomesticHistory hydrates lastHistory from KV snapshot -> 0 D1 reads AND 0 D1 writes when prices are unchanged!
  const writtenUnchanged = await recordD1DomesticHistory({ DB, PRICES_KV: mockKv }, items, now, true);
  assert.equal(writtenUnchanged, 0);
  assert.equal(stats.reads, 0, 'Expected 0 D1 reads on cold start when KV snapshot contains lastHistory');
  assert.equal(stats.writes, 0, 'Expected 0 D1 writes when prices have not changed within 15 minutes');

  // Now change usd and gold18 prices -> only those 2 rows are inserted into price_history_v2, still 0 D1 reads!
  items.usd = { ...items.usd, price: 81500 };
  items.gold18 = { ...items.gold18, price: 4650000 };
  const writtenChanged = await recordD1DomesticHistory({ DB, PRICES_KV: mockKv }, items, now + 300, true);
  assert.equal(writtenChanged, 2);
  assert.equal(stats.reads, 0);
  const countInDb = db.prepare('SELECT COUNT(*) AS c FROM price_history_v2').get().c;
  assert.equal(countInDb, 2);
});

test('refreshMeta performs bounded batch retention cleanup and preserves legacy rate_limits rows with reset_at = 0', async () => {
  __resetWorkerStateForTests();

  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);

  const now = Math.floor(Date.now() / 1000);
  db.prepare('INSERT INTO price_history_v2(asset_id, t, price) VALUES (?, ?, ?)').run('usd', now - 10 * 86400, 75000);
  db.prepare('INSERT INTO price_history_v2(asset_id, t, price) VALUES (?, ?, ?)').run('usd', now - 3600, 85000);
  db.prepare('INSERT INTO rate_limits(k, count, reset_at) VALUES (?, ?, ?)').run('legacy_zero', 0, 0);
  db.prepare('INSERT INTO rate_limits(k, count, reset_at) VALUES (?, ?, ?)').run('expired_row', 3, now - 600);
  db.prepare('INSERT INTO rate_limits(k, count, reset_at) VALUES (?, ?, ?)').run('active_row', 1, now + 600);

  await refreshMeta({ DB, PRICE_HISTORY_DAYS: 7 });

  const remainingPh = db.prepare('SELECT t, price FROM price_history_v2').all();
  assert.equal(remainingPh.length, 1);
  assert.equal(remainingPh[0].price, 85000);

  const remainingRl = db.prepare('SELECT k FROM rate_limits ORDER BY k').all().map((r) => r.k);
  assert.deepEqual(remainingRl, ['active_row', 'legacy_zero']);
});

test('history endpoint coalesces concurrent in-flight requests and serves subsequent requests from cache with 0 extra D1 reads', async () => {
  __resetWorkerStateForTests();

  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB, stats } = createSqliteD1Wrapper(db);

  const now = Math.floor(Date.now() / 1000);
  for (let i = 10; i >= 1; i--) {
    db.prepare('INSERT INTO price_history_v2(asset_id, t, price) VALUES (?, ?, ?)').run('usd', now - i * 300, 84000 + i * 50);
  }

  const kvStore = new Map([
    [
      KV_SNAPSHOT_KEY,
      JSON.stringify({
        version: 1,
        updatedAt: now,
        checkedAt: now,
        items: { usd: { price: 84600, change: 0.8, unit: 'IRT', kind: 'domestic', t: now, receivedAt: now } },
        feeds: {}
      })
    ]
  ]);
  const mockKv = {
    async get(k, opts) {
      const raw = kvStore.get(k);
      return raw && opts?.type === 'json' ? JSON.parse(raw) : raw;
    },
    async put(k, v) {
      kvStore.set(k, v);
    }
  };

  const url = new URL('https://darayi.example/api/history?id=usd&range=1H');
  const [res1, res2, res3] = await Promise.all([
    history({ DB, PRICES_KV: mockKv }, url),
    history({ DB, PRICES_KV: mockKv }, url),
    history({ DB, PRICES_KV: mockKv }, url)
  ]);

  const j1 = await res1.json();
  const j2 = await res2.json();
  const j3 = await res3.json();
  assert.ok(j1.points.length >= 2);
  assert.equal(j1.points.length, j2.points.length);
  assert.equal(j2.points.length, j3.points.length);
  assert.equal(stats.reads, 1, 'Expected 3 concurrent 1H history requests to coalesce into 1 D1 read');

  // Subsequent warm cache call performs 0 additional D1 reads
  const res4 = await history({ DB, PRICES_KV: mockKv }, url);
  const j4 = await res4.json();
  assert.equal(j4.points.length, j1.points.length);
  assert.equal(stats.reads, 1);
});

test('SQLite EXPLAIN QUERY PLAN verifies all critical queries use PK or secondary indexes without full table scans', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));

  const explain = (sql) =>
    db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all()
      .map((r) => r.detail)
      .join(' | ');

  const planPhLatest = explain('SELECT asset_id,t,price FROM price_history_v2 WHERE asset_id=? ORDER BY t DESC LIMIT 1');
  assert.match(planPhLatest, /SEARCH price_history_v2 USING INDEX sqlite_autoindex_price_history_v2_1/);
  assert.doesNotMatch(planPhLatest, /\bSCAN\b/);

  const planPhRange = explain('SELECT t, price FROM price_history_v2 WHERE asset_id = ? AND t >= ? ORDER BY t ASC LIMIT 600');
  assert.match(planPhRange, /SEARCH price_history_v2 USING INDEX sqlite_autoindex_price_history_v2_1/);
  assert.doesNotMatch(planPhRange, /\bSCAN\b/);

  const planPhCleanup = explain('SELECT rowid FROM price_history_v2 WHERE t < ? LIMIT 5000');
  assert.match(planPhCleanup, /SEARCH price_history_v2 USING COVERING INDEX idx_ph2_t/);
  assert.doesNotMatch(planPhCleanup, /\bSCAN\b/);

  const planSessionsUser = explain('DELETE FROM sessions WHERE user_id=?');
  assert.match(planSessionsUser, /SEARCH sessions USING INDEX idx_sessions_user/);
  assert.doesNotMatch(planSessionsUser, /\bSCAN\b/);

  const planAlertsActive = explain('SELECT 1 FROM alerts WHERE triggered_at IS NULL LIMIT 1');
  assert.match(planAlertsActive, /SEARCH alerts USING COVERING INDEX idx_alerts_active/);
  assert.doesNotMatch(planAlertsActive, /\bSCAN\b/);

  const planAlertsUser = explain('SELECT id FROM alerts WHERE user_id=?');
  assert.match(planAlertsUser, /SEARCH alerts USING INDEX idx_alerts_user/);
  assert.doesNotMatch(planAlertsUser, /\bSCAN\b/);
});

test('migrations/001_fix.sql aligns alert_units, alert_delivery, and alert_state schema with Worker queries', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, password_hash TEXT, google_sub TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE sessions (id_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE user_data (user_id TEXT PRIMARY KEY, holdings TEXT NOT NULL DEFAULT '[]', watch TEXT NOT NULL DEFAULT '[]', featured TEXT NOT NULL DEFAULT '[]', settings TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL);
    CREATE TABLE alerts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, asset_id TEXT NOT NULL, direction TEXT NOT NULL, price REAL NOT NULL, triggered_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
    CREATE TABLE price_history_v2 (asset_id TEXT NOT NULL, t INTEGER NOT NULL, price REAL NOT NULL, PRIMARY KEY (asset_id, t)) WITHOUT ROWID;
    CREATE TABLE rate_limits (k TEXT PRIMARY KEY, n INTEGER NOT NULL, win INTEGER NOT NULL);
  `);
  const migSql = fs.readFileSync(new URL('./migrations/001_fix.sql', import.meta.url), 'utf8');
  db.exec(migSql);

  const colsOf = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  assert.deepEqual(colsOf('alert_units'), ['alert_id', 'currency']);
  assert.deepEqual(colsOf('alert_delivery'), ['alert_id', 'lease_until', 'retry_at']);
  assert.deepEqual(colsOf('alert_state'), ['alert_id', 'version']);

  // Verify alert retry SQL works against migrated schema
  db.prepare(`INSERT INTO alerts(id,user_id,asset_id,direction,price,triggered_at,attempts,created_at) VALUES('u1:a1','u1','usd','above',90000,1000,3,1000)`).run();
  db.prepare(`INSERT INTO alert_units(alert_id) VALUES('u1:a1')`).run();
  assert.equal(db.prepare(`SELECT currency FROM alert_units WHERE alert_id='u1:a1'`).get().currency, 'IRT');
  db.prepare(`INSERT INTO alert_delivery(alert_id,lease_until,retry_at) VALUES('u1:a1',10,20)`).run();
  db.prepare(`INSERT INTO alert_state(alert_id,version) VALUES('u1:a1','v1') ON CONFLICT(alert_id) DO UPDATE SET version=excluded.version`).run();
});

test('admin user inheriting admin_root user_data can save without hitting a 409 conflict loop', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);

  const adminEmail = 'boss@example.com';
  const adminUid = 'AdMiN_RaNdOm_99';
  const env = { DB, ADMIN_EMAIL: adminEmail, AUTH_SECRET: 'test-auth-secret-key-minimum-32-chars!!' };

  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(adminUid, adminEmail, 'Boss', 1000);
  db.prepare(`INSERT INTO user_data(user_id,holdings,watch,featured,settings,updated_at) VALUES('admin_root','[]','["usd"]','["usd"]','{}',5000)`).run();
  db.prepare(`INSERT INTO alerts(id,user_id,asset_id,direction,price,created_at) VALUES('admin_root:al1','admin_root','usd','above',95000,1000)`).run();

  const initial = await loadData(env, adminUid);
  assert.equal(initial.exists, true);
  assert.equal(initial.updatedAt, 5000);
  assert.deepEqual(initial.data.watch, ['usd']);
  assert.equal(initial.data.alerts.length, 1);
  assert.equal(initial.data.alerts[0].id, 'al1');

  const saved = await saveData(env, adminUid, {
    baseRevision: initial.updatedAt,
    holdings: [],
    watch: ['usd', 'btc'],
    featured: ['usd'],
    alerts: initial.data.alerts,
    settings: { theme: 'dark', unit: 'toman', privacy: false, filter: 'all' }
  });
  assert.equal(saved.exists, true);
  assert.ok(saved.updatedAt > 5000);
  assert.deepEqual(saved.data.watch, ['usd', 'btc']);
});

test('recordD1DomesticHistory rolls back timestamp and avoids cache poisoning when DB.batch fails', async () => {
  __resetWorkerStateForTests();
  const now = Math.floor(Date.now() / 1000);
  let failBatch = true;
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB: baseDB } = createSqliteD1Wrapper(db);

  const flakyDB = {
    prepare: (sql) => baseDB.prepare(sql),
    async batch(stmts) {
      if (failBatch && stmts.some((s) => /INSERT/i.test(s.sql))) {
        throw new Error('simulated_d1_transient_failure');
      }
      return baseDB.batch(stmts);
    }
  };

  const items = {
    usd: { price: 82000, change: 0.5, unit: 'IRT', kind: 'domestic', t: now, receivedAt: now }
  };

  // First attempt fails during batch write -> must return 0 and NOT suppress immediate retry or write to DB
  const res1 = await recordD1DomesticHistory({ DB: flakyDB }, items, now, false);
  assert.equal(res1, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM price_history_v2').get().c, 0);

  // Immediate retry (+5s, within 260s window) succeeds because lastD1HistoryWriteTime and lastD1RecordedMap were rolled back
  failBatch = false;
  const res2 = await recordD1DomesticHistory({ DB: flakyDB }, items, now + 5, false);
  assert.equal(res2, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM price_history_v2').get().c, 1);
});

test('history endpoint immediately rejects unknown asset IDs without triggering external API calls', async () => {
  __resetWorkerStateForTests();
  const now = Math.floor(Date.now() / 1000);
  const kvStore = new Map();
  const mockKv = {
    async get(k, opts) {
      const raw = kvStore.get(k);
      return raw && opts?.type === 'json' ? JSON.parse(raw) : raw || null;
    },
    async put(k, v) {
      kvStore.set(k, v);
    }
  };
  const okWrite = await writePricesKvSnapshot(
    { PRICES_KV: mockKv, DB: null },
    {
      updatedAt: now,
      checkedAt: now,
      items: { usd: { price: 84000, change: 0.5, unit: 'IRT', kind: 'domestic', t: now, receivedAt: now } },
      feeds: {}
    },
    true
  );
  assert.equal(okWrite, true);

  let fetchCalled = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetchCalled++;
    throw new Error('should_not_fetch_unknown_asset');
  };
  try {
    const res = await history({ PRICES_KV: mockKv }, new URL('https://darayi.example/api/history?id=totallyunknown999&range=1D'));
    const body = await res.json();
    assert.equal(body.unavailable, true);
    assert.equal(body.reason, 'unknown_asset');
    assert.equal(fetchCalled, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('admin user toggle blocks suspending admin accounts, revokes mixed-case D1 sessions, and DELETE /api/me handles missing optional tables', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, password_hash TEXT, google_sub TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE sessions (id_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE user_data (user_id TEXT PRIMARY KEY, holdings TEXT NOT NULL DEFAULT '[]', watch TEXT NOT NULL DEFAULT '[]', featured TEXT NOT NULL DEFAULT '[]', settings TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL);
    CREATE TABLE alerts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, asset_id TEXT NOT NULL, direction TEXT NOT NULL, price REAL NOT NULL, triggered_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
    CREATE TABLE otp_codes (email TEXT NOT NULL, purpose TEXT NOT NULL, code_hash TEXT NOT NULL, payload TEXT, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, PRIMARY KEY (email, purpose));
    CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE rate_limits (k TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, reset_at INTEGER NOT NULL DEFAULT 0);
  `);
  const { DB } = createSqliteD1Wrapper(db);

  const secret = 'test-auth-secret-key-minimum-32-chars!!';
  const adminEmail = 'boss@example.com';
  const env = { DB, ADMIN_EMAIL: adminEmail, AUTH_SECRET: secret };
  const passHash = await hashPassword('SecretPass123!', env);

  const adminId = 'Adm_Mixed_1';
  const userId = 'Usr_MixedCase_99';
  const userEmail = 'member@example.com';
  db.prepare('INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?)').run(adminId, adminEmail, 'Admin', passHash, 1000);
  db.prepare('INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?)').run(userId, userEmail, 'Member', passHash, 1000);

  const post = (url, body, bearer) =>
    worker.fetch(
      new Request(url, {
        method: 'POST',
        headers: {
          origin: 'https://darayi.example',
          'content-type': 'application/json',
          'x-requested-with': 'XMLHttpRequest',
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {})
        },
        body: JSON.stringify(body || {})
      }),
      env
    );

  // Sign in both admin and member
  const adminLogin = await (await post('https://darayi.example/api/auth/login', { email: adminEmail, password: 'SecretPass123!' })).json();
  const userLogin = await (await post('https://darayi.example/api/auth/login', { email: userEmail, password: 'SecretPass123!' })).json();
  assert.ok(adminLogin.token);
  assert.ok(userLogin.token);

  // Admin cannot be suspended even via mixed-case ID
  const selfToggle = await post(`https://darayi.example/api/admin/users/${adminId}/toggle`, {}, adminLogin.token);
  assert.equal(selfToggle.status, 400);

  // Suspending normal member revokes their D1 session (exact mixed-case user_id match)
  const toggleRes = await post(`https://darayi.example/api/admin/users/${userId}/toggle`, {}, adminLogin.token);
  assert.equal(toggleRes.status, 200);
  const toggleBody = await toggleRes.json();
  assert.equal(toggleBody.status, 'suspended');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE user_id=?').get(userId).c, 0);

  // Unsuspend member, sign back in, test maintenance mode, then delete account cleanly without alert_units/alert_state/alert_delivery tables
  await post(`https://darayi.example/api/admin/users/${userId}/toggle`, {}, adminLogin.token);
  const userLogin2 = await (await post('https://darayi.example/api/auth/login', { email: userEmail, password: 'SecretPass123!' })).json();

  const maintRes = await post('https://darayi.example/api/admin/settings', { maintenance: true }, adminLogin.token);
  assert.equal(maintRes.status, 200);

  const blockedSave = await worker.fetch(
    new Request('https://darayi.example/api/me/data', {
      method: 'PUT',
      headers: {
        origin: 'https://darayi.example',
        'content-type': 'application/json',
        'x-requested-with': 'XMLHttpRequest',
        authorization: `Bearer ${userLogin2.token}`
      },
      body: JSON.stringify({ holdings: [], watch: ['usd'], featured: ['usd'], alerts: [], settings: {} })
    }),
    env
  );
  assert.equal(blockedSave.status, 503);

  // Disable maintenance mode, then verify DELETE /api/me works even when optional alert tables are absent
  await post('https://darayi.example/api/admin/settings', { maintenance: false }, adminLogin.token);
  const delRes = await worker.fetch(
    new Request('https://darayi.example/api/me', {
      method: 'DELETE',
      headers: {
        origin: 'https://darayi.example',
        'content-type': 'application/json',
        'x-requested-with': 'XMLHttpRequest',
        authorization: `Bearer ${userLogin2.token}`
      }
    }),
    env
  );
  assert.equal(delRes.status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM users WHERE id=?').get(userId).c, 0);
});

test('loadData throws 503 on missing DB or D1 read failure instead of returning exists: false', async () => {
  __resetWorkerStateForTests();

  // Missing DB must fail closed (503) rather than falsely impersonating an empty account
  await assert.rejects(
    () => loadData({}, 'u_no_db'),
    (err) => err.status === 503
  );

  // Failing D1 query must also fail closed (503)
  const brokenDB = {
    prepare() {
      return {
        bind() {
          return {
            async first() { throw new Error('d1_io_timeout'); },
            async all() { throw new Error('d1_io_timeout'); }
          };
        }
      };
    }
  };
  await assert.rejects(
    () => loadData({ DB: brokenDB }, 'u_db_err'),
    (err) => err.status === 503
  );

  // Clean empty DB account returns explicit ok: true, status: 'empty', exists: false
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);
  const emptyRes = await loadData({ DB }, 'u_truly_empty');
  assert.equal(emptyRes.ok, true);
  assert.equal(emptyRes.status, 'empty');
  assert.equal(emptyRes.exists, false);
  assert.equal(emptyRes.updatedAt, 0);
});

test('currentUser fails closed on missing/revoked D1 sessions or D1 failure without falling back to signed token payload', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);

  const env = { DB, AUTH_SECRET: 'test-auth-secret-key-minimum-32-chars!!' };
  const passHash = await hashPassword('StrongPass!123', env);
  db.prepare('INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?)')
    .run('u_rev_1', 'rev@example.com', 'RevTest', passHash, 1000);

  const loginRes = await worker.fetch(
    new Request('https://darayi.example/api/auth/login', {
      method: 'POST',
      headers: {
        origin: 'https://darayi.example',
        'content-type': 'application/json',
        'x-requested-with': 'XMLHttpRequest'
      },
      body: JSON.stringify({ email: 'rev@example.com', password: 'StrongPass!123' })
    }),
    env
  );
  const loginJson = await loginRes.json();
  assert.ok(loginJson.token);

  const getMe = (bearer, customEnv = env) =>
    worker.fetch(
      new Request('https://darayi.example/api/me', {
        headers: { authorization: `Bearer ${bearer}` }
      }),
      customEnv
    );
  const getData = (bearer, customEnv = env) =>
    worker.fetch(
      new Request('https://darayi.example/api/me/data', {
        headers: { authorization: `Bearer ${bearer}` }
      }),
      customEnv
    );

  // Active session succeeds
  assert.equal((await (await getMe(loginJson.token)).json()).user?.email, 'rev@example.com');
  assert.equal((await getData(loginJson.token)).status, 200);

  // D1 throws error on fresh isolate -> fail closed (null user on /api/me, 401 on /api/me/data)
  __resetWorkerStateForTests();
  const failingEnv = {
    AUTH_SECRET: env.AUTH_SECRET,
    DB: {
      prepare() {
        return {
          bind() {
            return {
              async first() { throw new Error('d1_unavailable'); },
              async all() { throw new Error('d1_unavailable'); }
            };
          }
        };
      }
    }
  };
  assert.equal((await (await getMe(loginJson.token, failingEnv)).json()).user, null);
  assert.equal((await getData(loginJson.token, failingEnv)).status, 401);

  // Session deleted in D1 (revoked on another device/isolate) -> rejected even with valid HMAC signature
  __resetWorkerStateForTests();
  db.prepare('DELETE FROM sessions WHERE user_id=?').run('u_rev_1');
  assert.equal((await (await getMe(loginJson.token)).json()).user, null);
  assert.equal((await getData(loginJson.token)).status, 401);
});

test('loadData invalidates stale userDataCache across isolates via single PK revision check and checkAlerts bumps updated_at', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB, stats } = createSqliteD1Wrapper(db);
  const env = { DB, AUTH_SECRET: 'test-auth-secret-key-minimum-32-chars!!' };
  const now = Math.floor(Date.now() / 1000);

  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run('u_sync_1', 'sync1@example.com', 'Sync1', now);
  db.prepare(`INSERT INTO user_data(user_id,holdings,watch,featured,settings,updated_at) VALUES('u_sync_1','[]','["usd"]','["usd"]','{}',10000)`).run();

  // Warm cache on Isolate B
  const firstLoad = await loadData(env, 'u_sync_1');
  assert.deepEqual(firstLoad.data.watch, ['usd']);
  assert.equal(firstLoad.updatedAt, 10000);

  // After >5s, unchanged DB row only executes 1 PK read (SELECT updated_at) and skips alerts/blob reload
  stats.reads = 0;
  __ageUserDataCacheForTests(10);
  const unchangedLoad = await loadData(env, 'u_sync_1');
  assert.equal(unchangedLoad.updatedAt, 10000);
  assert.equal(stats.reads, 1, 'Expected 1 PK updated_at read when DB revision is unchanged');

  // Device A writes directly in D1 (simulating another Worker isolate updating user_data)
  db.prepare(`UPDATE user_data SET watch='["usd","btc"]', updated_at=20000 WHERE user_id='u_sync_1'`).run();
  __ageUserDataCacheForTests(10);
  const freshLoad = await loadData(env, 'u_sync_1');
  assert.equal(freshLoad.updatedAt, 20000);
  assert.deepEqual(freshLoad.data.watch, ['usd', 'btc']);

  // Triggering an alert in checkAlerts bumps user_data.updated_at so polling clients detect triggered alerts across isolates
  db.prepare(`INSERT INTO alerts(id,user_id,asset_id,direction,price,created_at) VALUES('u_sync_1:al_trig','u_sync_1','usd','above',80000,?)`).run(now);
  const sent = await checkAlerts(env, {
    usd: { price: 85000, unit: 'IRT', kind: 'domestic', t: now, receivedAt: now, sourceTimestamp: now }
  });
  assert.equal(sent, 1);
  const bumpedRow = db.prepare('SELECT updated_at FROM user_data WHERE user_id=?').get('u_sync_1');
  assert.ok(Number(bumpedRow.updated_at) > 20000);
});

test('migrations/001_fix.sql succeeds cleanly on a completely empty DB and refreshMeta cleans up legacy WITHOUT ROWID price_history_v2', async () => {
  // Part A: Empty DB executes migrations/001_fix.sql cleanly without index-before-table errors
  const emptyDb = new DatabaseSync(':memory:');
  const migSql = fs.readFileSync(new URL('./migrations/001_fix.sql', import.meta.url), 'utf8');
  assert.doesNotThrow(() => emptyDb.exec(migSql));
  const phPlan = emptyDb
    .prepare('EXPLAIN QUERY PLAN SELECT rowid FROM price_history_v2 WHERE t < ? LIMIT 5000')
    .all()
    .map((r) => r.detail)
    .join(' | ');
  assert.match(phPlan, /USING COVERING INDEX idx_ph2_t/);

  // Part B: Legacy production table created WITH WITHOUT ROWID still cleans up expired rows in refreshMeta without throwing
  __resetWorkerStateForTests();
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
  const now = Math.floor(Date.now() / 1000);
  legacyDb.prepare('INSERT INTO price_history_v2(asset_id, t, price) VALUES (?, ?, ?)').run('usd', now - 10 * 86400, 70000);
  legacyDb.prepare('INSERT INTO price_history_v2(asset_id, t, price) VALUES (?, ?, ?)').run('usd', now - 1800, 86000);
  const { DB } = createSqliteD1Wrapper(legacyDb);

  await refreshMeta({ DB, PRICE_HISTORY_DAYS: 7 });
  const rows = legacyDb.prepare('SELECT price FROM price_history_v2').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].price, 86000);
});

test('getStaleThresholdSec and isPriceItemStale distinguish 24/7 crypto/USDT from Tehran weekend & overnight domestic hours', () => {
  // Active Tehran Tuesday midday: 2026-11-10 10:30 UTC == 14:00 Tehran Time (Tue)
  const tueMidday = Math.floor(Date.parse('2026-11-10T10:30:00Z') / 1000);
  assert.equal(getStaleThresholdSec('btc', true, tueMidday), 900);
  assert.equal(getStaleThresholdSec('usdt', false, tueMidday), 1800);
  assert.equal(getStaleThresholdSec('usd', false, tueMidday), 14400);
  assert.equal(getStaleThresholdSec('try', false, tueMidday), 21600);

  // 20-minute-old BTC quote is stale; 10-minute-old BTC quote is fresh
  assert.equal(isPriceItemStale({ price: 90000, crypto: 1, unit: 'USDT', t: tueMidday - 1200 }, 'btc', tueMidday), true);
  assert.equal(isPriceItemStale({ price: 90000, crypto: 1, unit: 'USDT', t: tueMidday - 600 }, 'btc', tueMidday), false);

  // 5-hour-old major domestic USD quote during active Tuesday market hours is stale; 5-hour-old secondary TRY is still within 6h threshold
  assert.equal(isPriceItemStale({ price: 85000, unit: 'IRT', kind: 'domestic', t: tueMidday - 5 * 3600 }, 'usd', tueMidday), true);
  assert.equal(isPriceItemStale({ price: 2400, unit: 'IRT', kind: 'domestic', t: tueMidday - 5 * 3600 }, 'try', tueMidday), false);

  // Friday Tehran afternoon: 2026-11-13 12:00 UTC == 15:30 Tehran Time (Fri closed)
  // Valid Thursday 15:00 Tehran quote (~24.5h old) MUST remain fresh on Friday!
  const friAfternoon = Math.floor(Date.parse('2026-11-13T12:00:00Z') / 1000);
  const thuClose = friAfternoon - Math.floor(24.5 * 3600);
  assert.ok(getStaleThresholdSec('gold18', false, friAfternoon) >= 52 * 3600);
  assert.equal(isPriceItemStale({ price: 4500000, unit: 'IRT', kind: 'domestic', sourceTimestamp: thuClose }, 'gold18', friAfternoon), false);

  // Overnight Tuesday 04:00 Tehran (00:30 UTC): Monday 19:00 Tehran close (~9h old) remains fresh
  const tueNight = Math.floor(Date.parse('2026-11-10T00:30:00Z') / 1000);
  const monClose = tueNight - 9 * 3600;
  assert.equal(isPriceItemStale({ price: 85000, unit: 'IRT', kind: 'domestic', sourceTimestamp: monClose }, 'usd', tueNight), false);
});

test('primary admin email secret parser resolves only the single primary admin from ADMIN_EMAIL or ADMIN_SECRET', () => {
  const env1 = { ADMIN_EMAIL: ' Primary@Example.com ' };
  assert.equal(getPrimaryAdminEmail(env1), 'primary@example.com');
  assert.deepEqual(getAdminEmails(env1), ['primary@example.com']);
  assert.equal(isEmailAdmin(env1, ' PRIMARY@EXAMPLE.COM '), true);
  assert.equal(isEmailAdmin(env1, 'second@example.com'), false);

  // If primary admin email is provided via ADMIN_SECRET, it resolves as the primary admin email
  const envSecretEmail = { ADMIN_SECRET: 'OwnerSecretEmail@Example.com' };
  assert.equal(getPrimaryAdminEmail(envSecretEmail), 'ownersecretemail@example.com');
  assert.deepEqual(getAdminEmails(envSecretEmail), ['ownersecretemail@example.com']);
  assert.equal(isEmailAdmin(envSecretEmail, 'ownersecretemail@example.com'), true);

  // Even if legacy ADMIN_EMAILS has multiple emails, only the first/primary admin comes from env; secondary admins are strictly DB-managed in the dashboard
  const env2 = { ADMIN_EMAIL: 'Primary@Example.com', ADMIN_EMAILS: 'Secondary@Example.com, primary@example.com' };
  assert.equal(getPrimaryAdminEmail(env2), 'primary@example.com');
  assert.deepEqual(getAdminEmails(env2), ['primary@example.com']);
  assert.equal(isEmailAdmin(env2, 'primary@example.com'), true);
  assert.equal(isEmailAdmin(env2, 'secondary@example.com'), false);
});

test('multi-admin isolation, live admin revocation, /api/admin/password isolation, IDOR & privilege escalation protection', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB, stats } = createSqliteD1Wrapper(db);

  const secret = 'test-auth-secret-key-minimum-32-chars!!';
  const admin1 = 'boss1@example.com';
  const admin2 = 'boss2@example.com';
  const normalEmail = 'member@example.com';
  const env = {
    DB,
    ADMIN_EMAIL: admin1,
    ADMIN_PASSWORD: 'InitAdminPassword!1',
    AUTH_SECRET: secret
  };

  // Seed legacy admin_root data belonging to legacy/primary admin
  db.prepare(`INSERT INTO user_data(user_id,holdings,watch,featured,settings,updated_at) VALUES('admin_root','[]','["usd","gold18"]','["usd"]','{}',5000)`).run();
  db.prepare(`INSERT INTO alerts(id,user_id,asset_id,direction,price,triggered_at,attempts,created_at) VALUES('admin_root:legacy_al','admin_root','usd','above',90000,1000,1,1000)`).run();

  const callApi = (path, { method = 'GET', body, token } = {}, customEnv = env) =>
    worker.fetch(
      new Request(`https://darayi.example${path}`, {
        method,
        headers: {
          origin: 'https://darayi.example',
          ...(body ? { 'content-type': 'application/json' } : {}),
          'x-requested-with': 'XMLHttpRequest',
          ...(token ? { authorization: `Bearer ${token}` } : {})
        },
        ...(body ? { body: JSON.stringify(body) } : {})
      }),
      customEnv
    );

  // Primary admin logs in using configured ADMIN_EMAIL + ADMIN_PASSWORD
  const r1 = await callApi('/api/auth/login', { method: 'POST', body: { email: admin1, password: 'InitAdminPassword!1' } });
  const j1 = await r1.json();
  assert.equal(r1.status, 200);
  assert.equal(j1.user.isAdmin, true);
  assert.equal(j1.user.isPrimaryAdmin, true);

  // Primary admin selects/adds admin2 from the dashboard (no secret needed for secondary admin)
  const addAdm2Res = await callApi('/api/admin/users/add', {
    method: 'POST',
    token: j1.token,
    body: { email: admin2, name: 'Second Boss', password: 'InitAdmin2Password!1', role: 'admin' }
  });
  assert.equal(addAdm2Res.status, 200);
  const adm2Created = (await addAdm2Res.json()).user;
  assert.equal(adm2Created.role, 'admin');
  assert.equal(adm2Created.envPinned, false);

  const r2 = await callApi('/api/auth/login', { method: 'POST', body: { email: admin2, password: 'InitAdmin2Password!1' } });
  const j2 = await r2.json();
  assert.equal(r2.status, 200);
  assert.equal(j2.user.isAdmin, true);
  assert.equal(j2.user.isPrimaryAdmin, false);
  assert.notEqual(j1.user.id, j2.user.id);

  // Primary admin sees inherited admin_root data, while secondary admin MUST NOT inherit admin_root!
  const d1 = await (await callApi('/api/me/data?fresh=1', { token: j1.token })).json();
  assert.equal(d1.exists, true);
  assert.deepEqual(d1.data.watch, ['usd', 'gold18']);

  const d2 = await (await callApi('/api/me/data?fresh=1', { token: j2.token })).json();
  assert.equal(d2.exists, false);
  assert.deepEqual(d2.data.watch, []);

  // Secondary admin cannot retry primary admin's alert (IDOR -> 404)
  const crossRetry = await callApi('/api/me/alerts/legacy_al/retry', { method: 'POST', token: j2.token });
  assert.equal(crossRetry.status, 404);

  // Primary admin CAN retry their inherited legacy alert cleanly
  const ownRetry = await callApi('/api/me/alerts/legacy_al/retry', { method: 'POST', token: j1.token });
  assert.equal(ownRetry.status, 200);

  // Secondary admin changes their own password via /api/admin/password -> MUST NOT overwrite primary admin's password or revoke primary admin's session
  const pwRes = await callApi('/api/admin/password', {
    method: 'POST',
    token: j2.token,
    body: { password: 'NewAdmin2Pass!99' }
  });
  assert.equal(pwRes.status, 200);
  const pwJson = await pwRes.json();
  assert.ok(pwJson.token);

  // Primary admin's existing session MUST still be valid and able to hit /api/admin/overview
  const ov1 = await callApi('/api/admin/overview', { token: j1.token });
  assert.equal(ov1.status, 200);
  const ovBody = await ov1.json();
  assert.equal(ovBody.ok, true);
  assert.ok(ovBody.stats.totalUsers >= 2);

  // Secondary admin's old password MUST NO LONGER work
  const oldPwLogin2 = await callApi('/api/auth/login', { method: 'POST', body: { email: admin2, password: 'InitAdmin2Password!1' } });
  assert.equal(oldPwLogin2.status, 401);
  const newPwLogin2 = await callApi('/api/auth/login', { method: 'POST', body: { email: admin2, password: 'NewAdmin2Pass!99' } });
  assert.equal(newPwLogin2.status, 200);
  const freshTok2 = (await newPwLogin2.json()).token;

  // Privilege escalation protection: secondary admin cannot create an admin (403); primary creating regular user stays role:'user'
  const secEscalateRes = await callApi('/api/admin/users/add', {
    method: 'POST',
    token: freshTok2,
    body: { email: 'escalate@example.com', name: 'Blocked Admin', password: 'MemberPass!123', role: 'admin' }
  });
  assert.equal(secEscalateRes.status, 403);

  const addUserRes = await callApi('/api/admin/users/add', {
    method: 'POST',
    token: j1.token,
    body: { email: normalEmail, name: 'Regular Member', password: 'MemberPass!123', role: 'user' }
  });
  assert.equal(addUserRes.status, 200);
  const addUserJson = await addUserRes.json();
  assert.equal(addUserJson.user.role, 'user');

  const memberLogin = await (await callApi('/api/auth/login', { method: 'POST', body: { email: normalEmail, password: 'MemberPass!123' } })).json();
  assert.equal(memberLogin.user.isAdmin, false);
  const memberAdminHit = await callApi('/api/admin/users', { token: memberLogin.token });
  assert.equal(memberAdminHit.status, 403);

  // Live admin revocation from dashboard: primary admin revokes admin2 via /api/admin/users/:id/role -> immediately blocks active session from /api/admin/* -> 403!
  const revokeRes = await callApi(`/api/admin/users/${adm2Created.id}/role`, {
    method: 'POST',
    token: j1.token,
    body: { role: 'user' }
  });
  assert.equal(revokeRes.status, 200);
  const afterRevokeHit = await callApi('/api/admin/overview', { token: freshTok2 });
  assert.equal(afterRevokeHit.status, 403);
  const afterRevokeMe = await (await callApi('/api/me', { token: freshTok2 })).json();
  assert.equal(afterRevokeMe.user.isAdmin, false);
  assert.equal(afterRevokeMe.user.role, 'user');

  // Verify /api/admin/overview and /api/admin/users succeed cleanly
  const usersRes = await callApi('/api/admin/users', { token: j1.token });
  assert.equal(usersRes.status, 200);
  const usersJson = await usersRes.json();
  assert.ok(usersJson.users.some((u) => u.email === admin1 && u.role === 'admin'));
  assert.ok(usersJson.users.some((u) => u.email === normalEmail && u.role === 'user'));

  // Verify cleanData preserves transfer transactions with buyPrice = 0
  stats.reads = 0;
  const txSave = await saveData(env, memberLogin.user.id, {
    holdings: [
      { id: 't1', assetId: 'usd', side: 'buy', qty: 100, buyPrice: 80000, wallet: 'اصلی', date: '1403/01/01', createdAt: 1 },
      { id: 't2', assetId: 'usd', side: 'transfer', qty: 40, buyPrice: 0, wallet: 'اصلی', toWallet: 'صندوق', date: '1403/01/02', createdAt: 2 }
    ],
    watch: ['usd'],
    featured: ['usd'],
    alerts: [],
    settings: { theme: 'light', unit: 'toman', privacy: false, filter: 'all' }
  });
  assert.equal(txSave.data.holdings.length, 2);
});

test('suspended user lookup, /api/auth/check-email, and /api/admin/users fail closed (503) on D1 error', async () => {
  __resetWorkerStateForTests();
  const brokenDB = {
    prepare() {
      return {
        bind() {
          return {
            async first() { throw new Error('d1_down'); },
            async all() { throw new Error('d1_down'); },
            async run() { throw new Error('d1_down'); }
          };
        },
        async first() { throw new Error('d1_down'); },
        async all() { throw new Error('d1_down'); }
      };
    },
    async batch() {
      throw new Error('d1_down');
    }
  };
  const secret = 'test-auth-secret-key-minimum-32-chars!!';
  const adminEmail = 'boss@example.com';
  const env = { DB: brokenDB, ADMIN_EMAIL: adminEmail, AUTH_SECRET: secret };

  // check-email must fail closed with 503 instead of returning { exists: false }
  const chkRes = await worker.fetch(
    new Request('https://darayi.example/api/auth/check-email', {
      method: 'POST',
      headers: { origin: 'https://darayi.example', 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' },
      body: JSON.stringify({ email: 'user@example.com' })
    }),
    env
  );
  assert.equal(chkRes.status, 503);

  // Malformed JSON in suspended_users KV row must fail closed with 503 on login
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const passHash = await hashPassword('Pass12345!', { AUTH_SECRET: secret });
  db.prepare('INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?)').run('u1', 'user@example.com', 'U', passHash, 1000);
  db.prepare("INSERT INTO kv(k,v,updated_at) VALUES('suspended_users','{corrupt_json',1000)").run();
  const { DB } = createSqliteD1Wrapper(db);
  const badSuspEnv = { DB, ADMIN_EMAIL: adminEmail, AUTH_SECRET: secret };
  const loginRes = await worker.fetch(
    new Request('https://darayi.example/api/auth/login', {
      method: 'POST',
      headers: { origin: 'https://darayi.example', 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' },
      body: JSON.stringify({ email: 'user@example.com', password: 'Pass12345!' })
    }),
    badSuspEnv
  );
  assert.equal(loginRes.status, 503);
});

test('EXPLAIN QUERY PLAN verifies new expiration cleanup indexes avoid full table scans', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));

  const explain = (sql) =>
    db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all()
      .map((r) => r.detail)
      .join(' | ');

  assert.match(explain('SELECT id_hash FROM sessions WHERE expires_at < ?'), /USING (?:COVERING )?INDEX idx_sessions_expires/);
  assert.doesNotMatch(explain('SELECT id_hash FROM sessions WHERE expires_at < ?'), /\bSCAN\b/);

  assert.match(explain('SELECT email FROM otp_codes WHERE expires_at < ?'), /USING (?:COVERING )?INDEX idx_otp_expires/);
  assert.doesNotMatch(explain('SELECT email FROM otp_codes WHERE expires_at < ?'), /\bSCAN\b/);

  assert.match(explain('SELECT state_hash FROM oauth_states WHERE expires_at < ?'), /USING (?:COVERING )?INDEX idx_oauth_expires/);
  assert.doesNotMatch(explain('SELECT state_hash FROM oauth_states WHERE expires_at < ?'), /\bSCAN\b/);

  assert.match(explain('SELECT k FROM rate_limits WHERE reset_at > 0 AND reset_at < ?'), /USING (?:COVERING )?INDEX idx_rate_limits_reset/);
  assert.doesNotMatch(explain('SELECT k FROM rate_limits WHERE reset_at > 0 AND reset_at < ?'), /\bSCAN\b/);

  assert.match(explain('SELECT user_id FROM admin_roles WHERE email = ?'), /USING (?:COVERING )?INDEX idx_admin_roles_email/);
  assert.doesNotMatch(explain('SELECT user_id FROM admin_roles WHERE email = ?'), /\bSCAN\b/);
});

test('DB-backed secondary admin lifecycle: promotion, RBAC limits, live revocation, suspension, and personal data preservation', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);

  const secret = 'test-auth-secret-key-minimum-32-chars!!';
  const primaryEmail = 'owner@example.com';
  const secEmail = 'helper@example.com';
  const sec2Email = 'helper2@example.com';
  const env = {
    DB,
    ADMIN_EMAIL: primaryEmail,
    ADMIN_PASSWORD: 'OwnerMasterPassword!1',
    AUTH_SECRET: secret
  };

  const callApi = (path, { method = 'GET', body, token } = {}, customEnv = env) =>
    worker.fetch(
      new Request(`https://darayi.example${path}`, {
        method,
        headers: {
          origin: 'https://darayi.example',
          ...(body ? { 'content-type': 'application/json' } : {}),
          'x-requested-with': 'XMLHttpRequest',
          ...(token ? { authorization: `Bearer ${token}` } : {})
        },
        ...(body ? { body: JSON.stringify(body) } : {})
      }),
      customEnv
    );

  // 1. Primary Admin logs in and gets isPrimaryAdmin: true
  const pLogin = await (await callApi('/api/auth/login', { method: 'POST', body: { email: primaryEmail, password: 'OwnerMasterPassword!1' } })).json();
  assert.equal(pLogin.user.isAdmin, true);
  assert.equal(pLogin.user.isPrimaryAdmin, true);
  assert.equal(pLogin.user.adminTier, 'primary');

  // 2. Primary creates a normal user and a DB-backed secondary admin
  const createNormal = await callApi('/api/admin/users/add', {
    method: 'POST',
    token: pLogin.token,
    body: { email: secEmail, name: 'Helper User', password: 'HelperPass!123', role: 'user' }
  });
  assert.equal(createNormal.status, 200);
  const helperId = (await createNormal.json()).user.id;

  const createSec2 = await callApi('/api/admin/users/add', {
    method: 'POST',
    token: pLogin.token,
    body: { email: sec2Email, name: 'Second Helper', password: 'Helper2Pass!123', role: 'admin' }
  });
  assert.equal(createSec2.status, 200);
  const sec2Json = await createSec2.json();
  assert.equal(sec2Json.user.role, 'admin');
  assert.equal(sec2Json.user.adminTier, 'secondary');
  assert.equal(sec2Json.user.isPrimaryAdmin, false);

  // 3. Helper saves personal user_data + alert before promotion
  const helperLogin = await (await callApi('/api/auth/login', { method: 'POST', body: { email: secEmail, password: 'HelperPass!123' } })).json();
  assert.equal(helperLogin.user.isAdmin, false);
  const saveHelperData = await callApi('/api/me/data', {
    method: 'PUT',
    token: helperLogin.token,
    body: {
      holdings: [{ id: 'h1', assetId: 'usd', side: 'buy', qty: 50, buyPrice: 80000, wallet: 'اصلی', date: '1403/01/01', createdAt: 1 }],
      watch: ['usd', 'btc'],
      featured: ['usd'],
      alerts: [{ id: 'al_h1', assetId: 'usd', direction: 'above', price: 95000, currency: 'IRT' }],
      settings: { theme: 'light', unit: 'toman', privacy: false, filter: 'all' }
    }
  });
  assert.equal(saveHelperData.status, 200);

  // Regular user cannot promote anyone (403)
  const nonAdminPromote = await callApi(`/api/admin/users/${helperId}/role`, {
    method: 'POST',
    token: helperLogin.token,
    body: { role: 'admin' }
  });
  assert.equal(nonAdminPromote.status, 403);

  // 4. Primary promotes existing helper user to Secondary Admin without touching env vars
  const promoteRes = await callApi(`/api/admin/users/${helperId}/role`, {
    method: 'POST',
    token: pLogin.token,
    body: { role: 'admin' }
  });
  assert.equal(promoteRes.status, 200);
  const promoteJson = await promoteRes.json();
  assert.equal(promoteJson.user.role, 'admin');
  assert.equal(promoteJson.user.adminTier, 'secondary');

  // Helper's existing active token IMMEDIATELY reflects secondary admin role on /api/me and /api/admin/*
  const helperMeAfterPromote = await (await callApi('/api/me', { token: helperLogin.token })).json();
  assert.equal(helperMeAfterPromote.user.isAdmin, true);
  assert.equal(helperMeAfterPromote.user.isPrimaryAdmin, false);
  assert.equal(helperMeAfterPromote.user.adminTier, 'secondary');
  assert.equal((await callApi('/api/admin/overview', { token: helperLogin.token })).status, 200);

  // Secondary admin CANNOT login with Primary's ADMIN_PASSWORD
  const masterPwBypass = await callApi('/api/auth/login', {
    method: 'POST',
    body: { email: secEmail, password: 'OwnerMasterPassword!1' }
  });
  assert.equal(masterPwBypass.status, 401);

  // 5. Secondary admin RBAC protections: cannot promote/demote, cannot create admin, cannot suspend Primary or another secondary admin, cannot delete Primary account
  assert.equal((await callApi(`/api/admin/users/${sec2Json.user.id}/role`, { method: 'POST', token: helperLogin.token, body: { role: 'user' } })).status, 403);
  assert.equal((await callApi('/api/admin/users/add', { method: 'POST', token: helperLogin.token, body: { email: 'sneaky@example.com', name: 'Sneaky', password: 'Password!123', role: 'admin' } })).status, 403);
  assert.equal((await callApi(`/api/admin/users/${pLogin.user.id}/toggle`, { method: 'POST', token: helperLogin.token })).status, 400);
  assert.equal((await callApi(`/api/admin/users/${sec2Json.user.id}/toggle`, { method: 'POST', token: helperLogin.token })).status, 403);
  assert.equal((await callApi(`/api/admin/users/${pLogin.user.id}/role`, { method: 'POST', token: pLogin.token, body: { role: 'user' } })).status, 400);
  assert.equal((await callApi('/api/me', { method: 'DELETE', token: pLogin.token })).status, 403);

  // 6. Primary demotes Helper back to user -> active session IMMEDIATELY loses admin access & preserves personal data/alerts!
  const demoteRes = await callApi(`/api/admin/users/${helperId}/role`, {
    method: 'POST',
    token: pLogin.token,
    body: { role: 'user' }
  });
  assert.equal(demoteRes.status, 200);
  assert.equal((await callApi('/api/admin/overview', { token: helperLogin.token })).status, 403);
  const helperMeAfterDemote = await (await callApi('/api/me', { token: helperLogin.token })).json();
  assert.equal(helperMeAfterDemote.user.isAdmin, false);
  assert.equal(helperMeAfterDemote.user.role, 'user');

  const helperPersonalAfterDemote = await (await callApi('/api/me/data?fresh=1', { token: helperLogin.token })).json();
  assert.equal(helperPersonalAfterDemote.exists, true);
  assert.equal(helperPersonalAfterDemote.data.holdings.length, 1);
  assert.equal(helperPersonalAfterDemote.data.alerts.length, 1);

  // 7. Primary suspends sec2, verifies session rejected, unsuspends, and verifies sec2 keeps admin/user role & personal data intact
  await callApi('/api/me/data', {
    method: 'PUT',
    token: (await (await callApi('/api/auth/login', { method: 'POST', body: { email: sec2Email, password: 'Helper2Pass!123' } })).json()).token,
    body: { holdings: [{ id: 's2h', assetId: 'btc', side: 'buy', qty: 1, buyPrice: 90000, wallet: 'اصلی', date: '1403/01/01', createdAt: 1 }], watch: ['btc'], featured: ['btc'], alerts: [], settings: { theme: 'light', unit: 'toman', privacy: false, filter: 'all' } }
  });
  assert.equal((await callApi(`/api/admin/users/${sec2Json.user.id}/toggle`, { method: 'POST', token: pLogin.token })).status, 200);
  const sec2SuspendedLogin = await callApi('/api/auth/login', { method: 'POST', body: { email: sec2Email, password: 'Helper2Pass!123' } });
  assert.equal(sec2SuspendedLogin.status, 403);
  // Unsuspend
  assert.equal((await callApi(`/api/admin/users/${sec2Json.user.id}/toggle`, { method: 'POST', token: pLogin.token })).status, 200);
  const sec2BackLogin = await (await callApi('/api/auth/login', { method: 'POST', body: { email: sec2Email, password: 'Helper2Pass!123' } })).json();
  const sec2Data = await (await callApi('/api/me/data?fresh=1', { token: sec2BackLogin.token })).json();
  assert.equal(sec2Data.exists, true);
  assert.equal(sec2Data.data.holdings.length, 1);
});

test('fail-closed auth when DB binding is missing even with warm sessionUserCache', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);
  const env = { DB, AUTH_SECRET: 'test-auth-secret-key-minimum-32-chars!!' };
  const passHash = await hashPassword('FailClosed!123', env);
  db.prepare('INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?)').run('u_fc', 'fc@example.com', 'FC', passHash, 1000);

  const loginRes = await worker.fetch(
    new Request('https://darayi.example/api/auth/login', {
      method: 'POST',
      headers: { origin: 'https://darayi.example', 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' },
      body: JSON.stringify({ email: 'fc@example.com', password: 'FailClosed!123' })
    }),
    env
  );
  const token = (await loginRes.json()).token;
  assert.ok(token);

  // Even with warm sessionUserCache on same isolate, missing env.DB MUST fail closed (401 on /api/me/data, null on /api/me)
  const noDbData = await worker.fetch(
    new Request('https://darayi.example/api/me/data', { headers: { authorization: `Bearer ${token}` } }),
    { AUTH_SECRET: env.AUTH_SECRET }
  );
  assert.equal(noDbData.status, 401);

  const noDbMe = await (
    await worker.fetch(
      new Request('https://darayi.example/api/me', { headers: { authorization: `Bearer ${token}` } }),
      { AUTH_SECRET: env.AUTH_SECRET }
    )
  ).json();
  assert.equal(noDbMe.user, null);
});

test('migrations/002_admin_roles.sql is idempotent and 003_legacy_columns.sql + checkAlerts/refreshMeta handle legacy pre-migration schemas cleanly', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./migrations/001_fix.sql', import.meta.url), 'utf8'));
  const mig002 = fs.readFileSync(new URL('./migrations/002_admin_roles.sql', import.meta.url), 'utf8');
  assert.doesNotThrow(() => db.exec(mig002));
  assert.doesNotThrow(() => db.exec(mig002)); // Idempotent repeat execution

  // Legacy DB missing newer columns in rate_limits, sessions, alert_delivery, alert_state, alert_units
  const legacyDb = new DatabaseSync(':memory:');
  const now = Math.floor(Date.now() / 1000);
  legacyDb.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL DEFAULT '', password_hash TEXT, google_sub TEXT UNIQUE, created_at INTEGER NOT NULL);
    CREATE TABLE sessions (id_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE otp_codes (email TEXT NOT NULL, purpose TEXT NOT NULL, code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(email, purpose));
    CREATE TABLE oauth_states (state_hash TEXT PRIMARY KEY, verifier TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE rate_limits (k TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0, win INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE user_data (user_id TEXT PRIMARY KEY, holdings TEXT NOT NULL DEFAULT '[]', watch TEXT NOT NULL DEFAULT '[]', featured TEXT NOT NULL DEFAULT '[]', settings TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL);
    CREATE TABLE alerts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, asset_id TEXT NOT NULL, direction TEXT NOT NULL, price REAL NOT NULL, triggered_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
    CREATE TABLE alert_units (alert_id TEXT PRIMARY KEY);
    CREATE TABLE alert_state (alert_id TEXT PRIMARY KEY);
    CREATE TABLE alert_delivery (alert_id TEXT PRIMARY KEY);
    CREATE TABLE price_history_v2 (asset_id TEXT NOT NULL, t INTEGER NOT NULL, price REAL NOT NULL, PRIMARY KEY (asset_id, t));
  `);

  // Run 003_legacy_columns.sql to upgrade old columns without losing rows
  legacyDb.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run('u_leg', 'leg@example.com', 'Legacy', now);
  legacyDb.prepare('INSERT INTO rate_limits(k,n,win) VALUES(?,?,?)').run('old_k', 3, now - 100);
  const mig003 = fs.readFileSync(new URL('./migrations/003_legacy_columns.sql', import.meta.url), 'utf8');
  assert.doesNotThrow(() => legacyDb.exec(mig003));
  assert.equal(legacyDb.prepare("SELECT n FROM rate_limits WHERE k='old_k'").get().n, 3);

  // Also test runtime self-heal in checkAlerts & refreshMeta on an unmigrated legacy DB
  __resetWorkerStateForTests();
  const unmigratedDb = new DatabaseSync(':memory:');
  unmigratedDb.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
    CREATE TABLE sessions (id_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE otp_codes (email TEXT NOT NULL, purpose TEXT NOT NULL, code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(email, purpose));
    CREATE TABLE oauth_states (state_hash TEXT PRIMARY KEY, verifier TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE rate_limits (k TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0, win INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE user_data (user_id TEXT PRIMARY KEY, holdings TEXT NOT NULL DEFAULT '[]', watch TEXT NOT NULL DEFAULT '[]', featured TEXT NOT NULL DEFAULT '[]', settings TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL);
    CREATE TABLE alerts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, asset_id TEXT NOT NULL, direction TEXT NOT NULL, price REAL NOT NULL, triggered_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
    CREATE TABLE price_history_v2 (asset_id TEXT NOT NULL, t INTEGER NOT NULL, price REAL NOT NULL, PRIMARY KEY (asset_id, t));
  `);
  unmigratedDb.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run('u_unmig', 'unmig@example.com', 'Unmig', now);
  unmigratedDb.prepare("INSERT INTO alerts(id,user_id,asset_id,direction,price,created_at) VALUES('u_unmig:al1','u_unmig','usd','above',80000,?)").run(now);
  const { DB } = createSqliteD1Wrapper(unmigratedDb);

  const sentCount = await checkAlerts({ DB }, { usd: { price: 85000, unit: 'IRT', kind: 'domestic', t: now, receivedAt: now, sourceTimestamp: now } });
  assert.equal(sentCount, 1);
  await refreshMeta({ DB, PRICE_HISTORY_DAYS: 7 });
  const cols = unmigratedDb.prepare('PRAGMA table_info(rate_limits)').all().map((c) => c.name);
  assert.ok(cols.includes('reset_at'));
});

test('src/index.html has 6 inline scripts covered by hash-based CSP, narrow connect-src, single escapeHtml, and zero inline event handlers', () => {
  const html = assembleFrontendHtml();
  const bodies = extractInlineScriptBodies(html);
  assert.equal(bodies.length, 6, `Expected 6 inline <script> blocks in src/index.html, got ${bodies.length}`);

  const hashes = bodies.map((b) => `sha256-${crypto.createHash('sha256').update(b, 'utf8').digest('base64')}`);
  const csp = buildHtmlCsp(false, hashes);

  const scriptSrcMatch = /script-src\s+([^;]+)/.exec(csp);
  assert.ok(scriptSrcMatch);
  assert.doesNotMatch(scriptSrcMatch[1], /'unsafe-inline'/);
  for (const h of hashes) {
    assert.ok(scriptSrcMatch[1].includes(`'${h}'`), `Missing hash ${h} in script-src`);
  }

  const connectSrcMatch = /connect-src\s+([^;]+)/.exec(csp);
  assert.ok(connectSrcMatch);
  assert.equal(connectSrcMatch[1].trim(), "'self'");
  assert.match(PROD_CSP, /connect-src\s+'self';/);
  assert.equal(/stream\.binance\.com|data-stream\.binance\.vision|ws\.nobitex\.ir|ws\.bitpin\.ir/.test(html), false, 'src/index.html must not connect directly to external exchange WebSockets');

  // Exactly one escapeHtml definition (using ??'')
  const escapeMatches = html.match(/function\s+escapeHtml\s*\(/g) || [];
  assert.equal(escapeMatches.length, 1);
  assert.match(html, /function\s+escapeHtml\s*\(\s*s\s*\)\s*\{\s*return\s+String\s*\(\s*s\s*\?\?\s*''\s*\)/);

  // Zero inline onerror= / onsubmit= attributes in HTML/template strings
  assert.equal(/\bon(?:error|submit)\s*=\s*["']/.test(html), false);
});

test('shared security helpers: sha256Hex, hmacHex, createMemoryRateLimiter, getConfiguredAdminPassword', async () => {
  const h = await sha256Hex('darayi');
  assert.equal(h.length, 64);
  assert.equal(h, crypto.createHash('sha256').update('darayi').digest('hex'));

  const mac = await hmacHex('secret-key', 'payload');
  assert.equal(mac.length, 64);
  assert.equal(mac, crypto.createHmac('sha256', 'secret-key').update('payload').digest('hex'));

  const rl = createMemoryRateLimiter(10);
  const now = 1700000000;
  assert.equal(rl.check('k1', 2, 60, now).allowed, true);
  assert.equal(rl.check('k1', 2, 60, now + 1).allowed, true);
  assert.equal(rl.check('k1', 2, 60, now + 2).allowed, false);
  assert.equal(rl.check('k1', 2, 60, now + 61).allowed, true);

  assert.equal(getConfiguredAdminPassword({ ADMIN_EMAIL: 'admin@example.com', ADMIN_PASSWORD: 'StrongAdminPassword!' }), 'StrongAdminPassword!');
  assert.equal(getConfiguredAdminPassword({ ADMIN_EMAIL: 'admin@example.com', ADMIN_PASSWORD: 'admin@example.com' }), null);

  assert.equal(getAdminSecret({ ADMIN_SECRET: 'RootSecret!2025' }), 'RootSecret!2025');
  assert.equal(getAdminSecret({ ADMIN_PASSWORD: 'LegacySecret!2025' }), 'LegacySecret!2025');
  assert.equal(getAdminSecret({ ADMIN_SECRET: 'short' }), null);
  assert.equal(getAdminSecret({ ADMIN_EMAIL: 'root@example.com', ADMIN_SECRET: 'root@example.com' }), null);
});

test('first admin is claimed with ADMIN_SECRET while subsequent admins are managed in panel without secrets', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);

  const env = {
    DB,
    AUTH_SECRET: 'test-auth-secret-key-minimum-32-chars!!',
    ADMIN_SECRET: 'InitialRootSecret#2025'
  };

  const get = (url, bearer) =>
    worker.fetch(
      new Request(url, {
        method: 'GET',
        headers: bearer ? { authorization: `Bearer ${bearer}` } : {}
      }),
      env
    );
  const post = (url, body, bearer) =>
    worker.fetch(
      new Request(url, {
        method: 'POST',
        headers: {
          origin: 'https://darayi.example',
          'content-type': 'application/json',
          'x-requested-with': 'XMLHttpRequest',
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {})
        },
        body: JSON.stringify(body || {})
      }),
      env
    );

  // Before claim: canClaimPrimaryAdmin is true
  const cfgBefore = await (await get('https://darayi.example/api/auth/config')).json();
  assert.equal(cfgBefore.canClaimPrimaryAdmin, true);

  // Wrong secret is rejected with 401
  const badClaim = await post('https://darayi.example/api/auth/claim-admin', {
    email: 'owner@example.com',
    name: 'مدیر اول',
    secret: 'wrong-secret',
    password: 'OwnerPass!123'
  });
  assert.equal(badClaim.status, 401);

  // Valid claim succeeds and promotes first admin
  const okClaim = await post('https://darayi.example/api/auth/claim-admin', {
    email: 'owner@example.com',
    name: 'مدیر اول',
    secret: 'InitialRootSecret#2025',
    password: 'OwnerPass!123'
  });
  assert.equal(okClaim.status, 200);
  const claimBody = await okClaim.json();
  assert.equal(claimBody.user.isAdmin, true);
  assert.equal(claimBody.user.isPrimaryAdmin, true);
  assert.ok(claimBody.token);

  // Config now locks claim endpoint
  const cfgAfter = await (await get('https://darayi.example/api/auth/config')).json();
  assert.equal(cfgAfter.canClaimPrimaryAdmin, false);

  // Second claim attempt fails closed with 409 even with valid secret
  const secondClaim = await post('https://darayi.example/api/auth/claim-admin', {
    email: 'attacker@example.com',
    secret: 'InitialRootSecret#2025',
    password: 'AttackPass!123'
  });
  assert.equal(secondClaim.status, 409);

  // Primary admin creates a secondary admin directly in the panel (no secret needed)
  const addSecRes = await post('https://darayi.example/api/admin/users/add', {
    email: 'co-admin@example.com',
    name: 'ادمین دوم',
    password: 'SecondAdminPass!1',
    role: 'admin'
  }, claimBody.token);
  assert.equal(addSecRes.status, 200);
  const addSecBody = await addSecRes.json();
  assert.equal(addSecBody.user.role, 'admin');
  assert.equal(addSecBody.user.isPrimaryAdmin, false);

  // Secondary admin cannot log in with ADMIN_SECRET; must use personal password
  const secBadLogin = await post('https://darayi.example/api/auth/login', {
    email: 'co-admin@example.com',
    password: 'InitialRootSecret#2025'
  });
  assert.equal(secBadLogin.status, 401);

  const secOkLogin = await post('https://darayi.example/api/auth/login', {
    email: 'co-admin@example.com',
    password: 'SecondAdminPass!1'
  });
  assert.equal(secOkLogin.status, 200);
  const secLoginBody = await secOkLogin.json();
  assert.equal(secLoginBody.user.isAdmin, true);
  assert.equal(secLoginBody.user.isPrimaryAdmin, false);

  // Primary admin creates a normal user and promotes them via /role without any secret
  const addUserRes = await post('https://darayi.example/api/admin/users/add', {
    email: 'member2@example.com',
    name: 'کاربر عادی',
    password: 'MemberPass!123',
    role: 'user'
  }, claimBody.token);
  assert.equal(addUserRes.status, 200);
  const memberId = (await addUserRes.json()).user.id;

  const promoteRes = await post(`https://darayi.example/api/admin/users/${memberId}/role`, { role: 'admin' }, claimBody.token);
  assert.equal(promoteRes.status, 200);
  assert.equal((await promoteRes.json()).user.role, 'admin');
});

test('parseBonbastPayload & refreshPrices enforce NerkhAra -> Bonbast -> IranMarket domestic API priority', async () => {
  __resetWorkerStateForTests();
  const nowSec = Math.floor(Date.now() / 1000);

  // parseBonbastPayload validates reset, staleness, comma formatting, and iqd1 (/100)
  assert.deepEqual(parseBonbastPayload({ reset: 1, usd1: '85000' }, nowSec).dict, {});
  assert.deepEqual(parseBonbastPayload({ usd1: '85000', last_modified: '2020-01-01 00:00:00' }, nowSec).dict, {});

  const parsedBb = parseBonbastPayload({
    usd1: '85,200',
    eur1: '92,100',
    gbp1: '108,500',
    iqd1: '6,525',
    emami1: '68,000,000',
    gol18: '5,900,000',
    last_modified: new Date((nowSec - 60) * 1000).toISOString().replace('T', ' ').slice(0, 19)
  }, nowSec);
  assert.equal(parsedBb.dict.usd.price, 85200);
  assert.equal(parsedBb.dict.eur.price, 92100);
  assert.equal(parsedBb.dict.iqd.price, 65.25);
  assert.equal(parsedBb.dict.gold18.price, 5900000);
  assert.equal(parsedBb.dict.coin.price, 68000000);

  // refreshPrices FX currency override prefers Bonbast -> NerkhAra -> IranMarket for FX currencies, and NerkhAra first for non-FX domestic (e.g., gold18)
  const origFetch = globalThis.fetch;
  const origWs = globalThis.WebSocket;
  const isoNow = new Date(nowSec * 1000).toISOString();
  const bbLastMod = isoNow.replace('T', ' ').slice(0, 19);

  globalThis.WebSocket = class MockClosedWebSocket {
    constructor() { throw new Error('offline_ws'); }
  };
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input?.url || '';
    if (url === 'https://nerkhara.com/api/v1/latest.json') {
      // NerkhAra provides usd/eur/gold18, omits gbp; Bonbast still wins for FX (usd/eur/gbp) while NerkhAra wins for gold18
      return new Response(JSON.stringify({
        stale: false,
        generated_utc: isoNow,
        items: [
          { id: 'usd', price: 85100, unit: 'IRT', updated_utc: isoNow },
          { id: 'eur', price: 92000, unit: 'IRT', updated_utc: isoNow },
          { id: 'gold-18k', price: 5910000, unit: 'IRT', updated_utc: isoNow }
        ]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === 'https://www.bonbast.com/') {
      return new Response('<script>var param = "test_param_token_123";</script>', {
        status: 200,
        headers: { 'content-type': 'text/html', 'set-cookie': 'sessionid=bb_sess_1; Path=/' }
      });
    }
    if (url === 'https://www.bonbast.com/json') {
      return new Response(JSON.stringify({
        usd1: '86000',
        eur1: '93000',
        gbp1: '108900',
        sekkeh1: '68500000',
        emami1: '69500000',
        last_modified: bbLastMod
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === 'https://iran-market.github.io/data/latest-toman.json') {
      return new Response(JSON.stringify({
        data: {
          generated_at: isoNow,
          categories: {
            currency: [
              { symbol: 'GBP_IRR_FREE', price: 105000, timestamp: isoNow },
              { symbol: 'CHF_IRR_FREE', price: 96500, timestamp: isoNow }
            ]
          }
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({}), { status: 404 });
  };

  try {
    const res = await refreshPrices({}, true, true, null, { fromCron: true });
    assert.equal(res.items.usd.src, 'bonbast');
    assert.equal(res.items.usd.price, 86000);
    assert.equal(res.items.eur.src, 'bonbast');
    assert.equal(res.items.eur.price, 93000);
    // Gold18 (non-FX) follows default priority -> NerkhAra
    assert.equal(res.items.gold18.src, 'nerkhara');
    assert.equal(res.items.gold18.price, 5910000);
    // GBP was omitted by NerkhAra, so Bonbast wins over IranMarket
    assert.equal(res.items.gbp.src, 'bonbast');
    assert.equal(res.items.gbp.price, 108900);
    // CHF was omitted by both NerkhAra and Bonbast, so IranMarket provides it
    assert.equal(res.items.chf.src, 'iran_market');
    assert.equal(res.items.chf.price, 96500);
  } finally {
    globalThis.fetch = origFetch;
    globalThis.WebSocket = origWs;
  }
});

test('CoinSplash v3 supports white background in light mode and black background in dark mode', () => {
  const splashJs = fs.readFileSync(new URL('./public/coin-splash.js', import.meta.url), 'utf8');
  const html = assembleFrontendHtml();

  for (const source of [splashJs, html]) {
    assert.ok(source.includes("dark?'#000':'#fff'") || (source.includes('#000') && source.includes('#fff')), 'Dark mode black (#000) and light mode white (#fff) backgrounds should be present');
    assert.ok(source.includes('gl_FragColor=vec4(uCl,uA*exp(-2.6*dot(d,d)))'), 'Gold halo shader FH should be present');
  }
  assert.ok(html.includes("mode: document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'"));
});

test('004_schema_reconcile.sql, ensureDatabaseMigrations, and getDatabaseMigrationStatus are idempotent, non-destructive, and preserve all legacy data', async () => {
  __resetWorkerStateForTests();
  const migFiles = [
    './migrations/001_fix.sql',
    './migrations/002_admin_roles.sql',
    './migrations/003_legacy_columns.sql',
    './migrations/004_schema_reconcile.sql',
    './migrations/005_android_app_auth.sql',
    './migrations/006_price_history_source.sql',
    './migrations/007_price_history_rollups.sql',
    './migrations/008_rollup_timestamps.sql',
    './migrations/009_timeframe_buckets.sql',
    './migrations/010_asset_catalog_and_sources.sql'
  ];

  // 1. Verify no migration file contains destructive statements (DROP TABLE, DROP COLUMN, TRUNCATE, DELETE FROM)
  for (const relPath of migFiles) {
    const rawSql = fs.readFileSync(new URL(relPath, import.meta.url), 'utf8');
    const codeOnly = rawSql
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');
    assert.equal(/\b(?:DROP\s+TABLE|DROP\s+COLUMN|TRUNCATE|DELETE\s+FROM)\b/i.test(codeOnly), false, `Destructive SQL found in ${relPath}`);
  }

  // 2. Verify 004_schema_reconcile.sql is idempotent when executed multiple times on an empty DB
  const emptyDb = new DatabaseSync(':memory:');
  const mig004 = fs.readFileSync(new URL('./migrations/004_schema_reconcile.sql', import.meta.url), 'utf8');
  assert.doesNotThrow(() => emptyDb.exec(mig004));
  assert.doesNotThrow(() => emptyDb.exec(mig004));
  assert.doesNotThrow(() => emptyDb.exec(mig004));
  const trackedInEmpty = emptyDb.prepare('SELECT version, status FROM schema_migrations ORDER BY version').all();
  assert.ok(trackedInEmpty.some((r) => r.version === '004_schema_reconcile' && r.status === 'applied'));

  // 3. Verify legacy DB with pre-existing users, holdings, alerts, price_history, price_history_v2, kv, and legacy rate_limits(k, n, win)
  // is upgraded conditionally by ensureDatabaseMigrations without duplicate column errors or data loss
  const legacyDb = new DatabaseSync(':memory:');
  const now = Math.floor(Date.now() / 1000);
  legacyDb.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
    CREATE TABLE sessions (id_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE otp_codes (email TEXT NOT NULL, purpose TEXT NOT NULL, code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(email, purpose));
    CREATE TABLE oauth_states (state_hash TEXT PRIMARY KEY, verifier TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE rate_limits (k TEXT PRIMARY KEY, n INTEGER NOT NULL, win INTEGER NOT NULL);
    CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE user_data (user_id TEXT PRIMARY KEY, holdings TEXT NOT NULL DEFAULT '[]', watch TEXT NOT NULL DEFAULT '[]', featured TEXT NOT NULL DEFAULT '[]', settings TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL);
    CREATE TABLE alerts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, asset_id TEXT NOT NULL, direction TEXT NOT NULL, price REAL NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE alert_units (alert_id TEXT PRIMARY KEY);
    CREATE TABLE alert_state (alert_id TEXT PRIMARY KEY);
    CREATE TABLE alert_delivery (alert_id TEXT PRIMARY KEY);
    CREATE TABLE price_history (asset_id TEXT NOT NULL, t INTEGER NOT NULL, price REAL NOT NULL, PRIMARY KEY (asset_id, t));
    CREATE TABLE price_history_v2 (asset_id TEXT NOT NULL, t INTEGER NOT NULL, price REAL NOT NULL, PRIMARY KEY (asset_id, t)) WITHOUT ROWID;
  `);

  legacyDb.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run('u_keep', 'keep@example.com', 'نگهداری کاربر', now);
  legacyDb.prepare('INSERT INTO user_data(user_id,holdings,watch,featured,settings,updated_at) VALUES(?,?,?,?,?,?)').run(
    'u_keep',
    JSON.stringify([{ id: 'tx_keep', assetId: 'gold18', side: 'buy', qty: 10, buyPrice: 4500000, wallet: 'اصلی', date: '1403/09/01' }]),
    JSON.stringify(['gold18', 'usd']),
    JSON.stringify(['gold18']),
    JSON.stringify({ theme: 'dark', unit: 'toman' }),
    now
  );
  legacyDb.prepare('INSERT INTO alerts(id,user_id,asset_id,direction,price,created_at) VALUES(?,?,?,?,?,?)').run('u_keep:al1', 'u_keep', 'gold18', 'above', 5000000, now);
  legacyDb.prepare('INSERT INTO price_history(asset_id,t,price) VALUES(?,?,?)').run('usd', now - 7200, 81000);
  legacyDb.prepare('INSERT INTO price_history_v2(asset_id,t,price) VALUES(?,?,?)').run('usd', now - 3600, 82500);
  legacyDb.prepare('INSERT INTO rate_limits(k,n,win) VALUES(?,?,?)').run('legacy_rl_key', 4, now + 600);
  legacyDb.prepare('INSERT INTO kv(k,v,updated_at) VALUES(?,?,?)').run('admin_settings', JSON.stringify({ maintenance: false, baseCurrency: 'toman' }), now);

  const { DB } = createSqliteD1Wrapper(legacyDb);

  // First run of ensureDatabaseMigrations adds missing columns and creates missing tables/indexes
  const firstRun = await ensureDatabaseMigrations({ DB }, { force: true });
  assert.equal(firstRun.ok, true);
  assert.equal(firstRun.rateLimitSchemaMode, 'legacy_altered');
  assert.ok(firstRun.addedColumns.includes('rate_limits.count'));
  assert.ok(firstRun.addedColumns.includes('rate_limits.reset_at'));
  assert.ok(firstRun.addedColumns.includes('sessions.created_at'));
  assert.ok(firstRun.addedColumns.includes('otp_codes.payload'));
  assert.ok(firstRun.addedColumns.includes('otp_codes.attempts'));
  assert.ok(firstRun.addedColumns.includes('otp_codes.created_at'));
  assert.ok(firstRun.addedColumns.includes('alerts.triggered_at'));
  assert.ok(firstRun.addedColumns.includes('alerts.attempts'));
  assert.ok(firstRun.addedColumns.includes('alert_units.currency'));
  assert.ok(firstRun.addedColumns.includes('alert_delivery.lease_until'));
  assert.ok(firstRun.addedColumns.includes('alert_delivery.retry_at'));
  assert.ok(firstRun.addedColumns.includes('alert_state.version'));
  assert.ok(firstRun.addedColumns.includes('users.password_hash'));
  assert.ok(firstRun.addedColumns.includes('users.google_sub'));
  assert.ok(firstRun.addedColumns.includes('price_history_v2.src'));

  // Second forced run is 100% idempotent: 0 columns added, no duplicate column errors
  const secondRun = await ensureDatabaseMigrations({ DB }, { force: true });
  assert.equal(secondRun.ok, true);
  assert.deepEqual(secondRun.addedColumns, []);

  // Running 004_schema_reconcile.sql after ensureDatabaseMigrations is also 100% idempotent
  assert.doesNotThrow(() => legacyDb.exec(mig004));

  // Verify migration status report
  const status = await getDatabaseMigrationStatus({ DB });
  assert.equal(status.healthy, true);
  assert.deepEqual(status.missingTables, []);
  assert.deepEqual(status.missingIndexes, []);
  assert.equal(status.migrations.length, 10);

  // Verify 100% of pre-existing user, holdings, alert, price history, kv, and rate_limits data was preserved
  const keptUser = legacyDb.prepare("SELECT email, name FROM users WHERE id='u_keep'").get();
  assert.equal(keptUser.email, 'keep@example.com');
  assert.equal(keptUser.name, 'نگهداری کاربر');

  const keptData = legacyDb.prepare("SELECT holdings, watch, settings FROM user_data WHERE user_id='u_keep'").get();
  assert.equal(JSON.parse(keptData.holdings)[0].id, 'tx_keep');
  assert.deepEqual(JSON.parse(keptData.watch), ['gold18', 'usd']);
  assert.equal(JSON.parse(keptData.settings).theme, 'dark');

  const keptAlert = legacyDb.prepare("SELECT price, attempts FROM alerts WHERE id='u_keep:al1'").get();
  assert.equal(keptAlert.price, 5000000);
  assert.equal(keptAlert.attempts, 0);

  const keptPh1 = legacyDb.prepare("SELECT price FROM price_history WHERE asset_id='usd'").get();
  assert.equal(keptPh1.price, 81000);
  const keptPh2 = legacyDb.prepare("SELECT price FROM price_history_v2 WHERE asset_id='usd'").get();
  assert.equal(keptPh2.price, 82500);

  const keptRl = legacyDb.prepare("SELECT n, win, count, reset_at FROM rate_limits WHERE k='legacy_rl_key'").get();
  assert.equal(keptRl.n, 4);
  assert.equal(keptRl.win, now + 600);
  assert.equal(keptRl.count, 0);
  assert.equal(keptRl.reset_at, 0);
});

test('bun.lock is tracked with lockfileVersion 1 (no configVersion) and package.json pins packageManager for Cloudflare compatibility', () => {
  const gitignore = fs.readFileSync(new URL('./.gitignore', import.meta.url), 'utf8');
  assert.equal(/\bbun\.lock\b/.test(gitignore), false, 'bun.lock must NOT be in .gitignore so GitHub sync overwrites any old v2 lockfile');
  const pkg = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.packageManager, 'bun@1.4.4');
  const bunLockRaw = fs.readFileSync(new URL('./bun.lock', import.meta.url), 'utf8');
  assert.match(bunLockRaw, /"lockfileVersion"\s*:\s*1\b/);
  assert.doesNotMatch(bunLockRaw, /"lockfileVersion"\s*:\s*2\b/);
  assert.doesNotMatch(bunLockRaw, /"configVersion"/);
});

test('migration health check detects missing columns across all tables, reports D1 errors without false positives, and uses 1-query Cold Start fast-path', async () => {
  __resetWorkerStateForTests();

  // 1. Missing column on users table (e.g. password_hash) MUST report healthy: false and list users.password_hash in missingColumns
  const incompleteDb = new DatabaseSync(':memory:');
  incompleteDb.exec(fs.readFileSync(new URL('./migrations/004_schema_reconcile.sql', import.meta.url), 'utf8'));
  incompleteDb.exec(fs.readFileSync(new URL('./migrations/005_android_app_auth.sql', import.meta.url), 'utf8'));
  incompleteDb.exec(fs.readFileSync(new URL('./migrations/007_price_history_rollups.sql', import.meta.url), 'utf8'));
  incompleteDb.exec(fs.readFileSync(new URL('./migrations/008_rollup_timestamps.sql', import.meta.url), 'utf8'));
  incompleteDb.exec(fs.readFileSync(new URL('./migrations/009_timeframe_buckets.sql', import.meta.url), 'utf8'));
  incompleteDb.exec(fs.readFileSync(new URL('./migrations/010_asset_catalog_and_sources.sql', import.meta.url), 'utf8'));
  incompleteDb.exec(`
    DROP TABLE users;
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, created_at INTEGER NOT NULL DEFAULT 0);
  `);
  const { DB: incDB } = createSqliteD1Wrapper(incompleteDb);
  const incStatus = await getDatabaseMigrationStatus({ DB: incDB });
  assert.equal(incStatus.healthy, false, 'Health check must be false when users table is missing password_hash and google_sub');
  assert.deepEqual(incStatus.missingTables, []);
  assert.ok(incStatus.missingColumns.includes('users.password_hash'));
  assert.ok(incStatus.missingColumns.includes('users.google_sub'));

  // 2. False-positive prevention: if D1 throws an error during ensureDatabaseMigrations, ok MUST be false and schemaMigrationsEnsured MUST remain false
  __resetWorkerStateForTests();
  const brokenD1 = {
    prepare(sql) {
      return {
        bind() { return this; },
        async first() { throw new Error('d1_disk_io_error'); },
        async all() { throw new Error('d1_disk_io_error'); },
        async run() { throw new Error('d1_disk_io_error: ' + sql.slice(0, 24)); }
      };
    }
  };
  const failedRun = await ensureDatabaseMigrations({ DB: brokenD1 });
  assert.equal(failedRun.ok, false, 'ensureDatabaseMigrations must not report ok: true when D1 queries fail');
  assert.equal(failedRun.healthy, false);
  assert.ok(Array.isArray(failedRun.errors) && failedRun.errors.length > 0);

  // 3. Cold Start Fast-Path: after a verified migration, a new Worker Isolate (__resetWorkerStateForTests) executes only 1 PK read and 0 writes
  __resetWorkerStateForTests();
  const prodDb = new DatabaseSync(':memory:');
  const { DB: prodD1, stats } = createSqliteD1Wrapper(prodDb);
  const initialMig = await ensureDatabaseMigrations({ DB: prodD1 });
  assert.equal(initialMig.ok, true);
  assert.equal(initialMig.healthy, true);
  assert.equal(initialMig.fastPath, false);

  // Simulate new Worker Isolate cold start
  __resetWorkerStateForTests();
  stats.reads = 0;
  stats.writes = 0;
  const coldStartMig = await ensureDatabaseMigrations({ DB: prodD1 });
  assert.equal(coldStartMig.ok, true);
  assert.equal(coldStartMig.healthy, true);
  assert.equal(coldStartMig.fastPath, true, 'Cold start on already-migrated D1 should use 1-query fastPath');
  assert.equal(stats.reads, 1, 'Expected exactly 1 PK SELECT on schema_migrations during cold start');
  assert.equal(stats.writes, 0, 'Expected 0 D1 writes during cold start fast-path');
});

test('primary admin can select secondary admin by email in dashboard without password or secret, and promote existing user via /api/admin/users/add', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);

  const env = {
    DB,
    ADMIN_EMAIL: 'chief@example.com',
    ADMIN_PASSWORD: 'ChiefMasterPassword!1',
    AUTH_SECRET: 'test-auth-secret-key-minimum-32-chars!!'
  };

  const callApi = (path, { method = 'GET', body, token } = {}) =>
    worker.fetch(
      new Request(`https://darayi.example${path}`, {
        method,
        headers: {
          origin: 'https://darayi.example',
          ...(body ? { 'content-type': 'application/json' } : {}),
          'x-requested-with': 'XMLHttpRequest',
          ...(token ? { authorization: `Bearer ${token}` } : {})
        },
        ...(body ? { body: JSON.stringify(body) } : {})
      }),
      env
    );

  const chiefLogin = await (await callApi('/api/auth/login', { method: 'POST', body: { email: 'chief@example.com', password: 'ChiefMasterPassword!1' } })).json();
  assert.equal(chiefLogin.user.isPrimaryAdmin, true);

  // 1. Primary admin selects a secondary admin by email ONLY (no password, no secret)
  const addEmailOnly = await callApi('/api/admin/users/add', {
    method: 'POST',
    token: chiefLogin.token,
    body: { email: 'selected.admin@example.com', role: 'admin' }
  });
  assert.equal(addEmailOnly.status, 200);
  const addEmailBody = await addEmailOnly.json();
  assert.equal(addEmailBody.user.role, 'admin');
  assert.equal(addEmailBody.user.adminTier, 'secondary');
  assert.equal(addEmailBody.user.envPinned, false);

  // When selected.admin@example.com checks email on login screen, exists is false & allowRegister is true so they can set their password via OTP
  const chkSelected = await (await callApi('/api/auth/check-email', { method: 'POST', body: { email: 'selected.admin@example.com' } })).json();
  assert.equal(chkSelected.exists, false);
  assert.equal(chkSelected.allowRegister, true);

  // 2. If an existing regular user's email is submitted in /api/admin/users/add with role: 'admin', they are promoted cleanly instead of 409
  const addNormal = await callApi('/api/admin/users/add', {
    method: 'POST',
    token: chiefLogin.token,
    body: { email: 'existing.user@example.com', name: 'Existing User', password: 'ExistingUserPass!1', role: 'user' }
  });
  assert.equal(addNormal.status, 200);

  const promoteViaAdd = await callApi('/api/admin/users/add', {
    method: 'POST',
    token: chiefLogin.token,
    body: { email: 'existing.user@example.com', role: 'admin' }
  });
  assert.equal(promoteViaAdd.status, 200);
  const promotedUser = (await promoteViaAdd.json()).user;
  assert.equal(promotedUser.role, 'admin');
  assert.equal(promotedUser.adminTier, 'secondary');
});

test('wrangler.toml sets keep_vars = true and dark mode viewport styling + SW v12 are configured cleanly', () => {
  const wrangler = fs.readFileSync(new URL('./wrangler.toml', import.meta.url), 'utf8');
  assert.match(wrangler, /^\s*keep_vars\s*=\s*true\b/m);

  const html = assembleFrontendHtml();
  assert.ok(html.includes('<meta name="color-scheme" id="colorSchemeMeta" content="light dark">'));
  assert.ok(html.includes(':root[data-theme=dark],html[data-theme=dark]'));
  assert.ok(html.includes('document.body.style.backgroundColor'));
  assert.ok(html.includes('/sw.js?v=18'));

  const swFile = fs.readFileSync(new URL('./public/sw.js', import.meta.url), 'utf8');
  assert.ok(swFile.includes("darayi-shell-v18"));
  assert.ok(swFile.includes("url.pathname.startsWith('/auth/')"), 'public/sw.js must bypass /auth/ callbacks');
  assert.ok(swFile.includes("url.pathname.startsWith('/.well-known/')"), 'public/sw.js must bypass /.well-known/ App Links');
  assert.ok(swFile.includes('url.origin !== self.location.origin'), 'public/sw.js must never cache cross-origin responses');
  assert.ok(swFile.includes("status: 503"), 'public/sw.js must return clean 503 Response on offline cache miss instead of undefined');
  const workerStaticSrc = fs.readFileSync(new URL('./src/worker/routes/static.js', import.meta.url), 'utf8');
  assert.ok(workerStaticSrc.includes("darayi-shell-v18"));
  assert.ok(workerStaticSrc.includes("u.pathname.startsWith('/auth/')"), 'worker SW_JS must bypass /auth/ callbacks');
  assert.ok(workerStaticSrc.includes("u.pathname.startsWith('/.well-known/')"), 'worker SW_JS must bypass /.well-known/ App Links');
  assert.ok(workerStaticSrc.includes("status:503"), 'worker SW_JS must return clean 503 Response on offline cache miss');
});

test('shared Promises eliminated in worker.js while concurrent refreshPrices still coalesces without cross-request Promise sharing', async () => {
  __resetWorkerStateForTests();
  const collectWorkerSources = (dirUrl) => {
    let out = '';
    for (const entry of fs.readdirSync(dirUrl, { withFileTypes: true })) {
      const childUrl = new URL(`${entry.name}${entry.isDirectory() ? '/' : ''}`, dirUrl);
      if (entry.isDirectory()) out += collectWorkerSources(childUrl);
      else if (entry.name.endsWith('.js')) out += '\n' + fs.readFileSync(childUrl, 'utf8');
    }
    return out;
  };
  const workerSrc =
    fs.readFileSync(new URL('./src/worker.js', import.meta.url), 'utf8') +
    collectWorkerSources(new URL('./src/worker/', import.meta.url));
  assert.equal(/\binFlightRefreshJob\s*=\s*\(\s*async/.test(workerSrc), false);
  assert.equal(/\bhistoryInFlight\.set\([^,]+,\s*(?:p|run)\b/.test(workerSrc), false);

  const nowSec = Math.floor(Date.now() / 1000);
  const isoNow = new Date(nowSec * 1000).toISOString();
  let domesticFetchCount = 0;
  const origFetch = globalThis.fetch;

  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input?.url || '';
    if (url === 'https://nerkhara.com/api/v1/latest.json') {
      domesticFetchCount++;
      await new Promise((r) => setTimeout(r, 35));
      return new Response(JSON.stringify({
        stale: false,
        generated_utc: isoNow,
        items: [{ id: 'usd', price: 86400, unit: 'IRT', updated_utc: isoNow }]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({}), { status: 404 });
  };

  try {
    const [r1, r2, r3] = await Promise.all([
      refreshPrices({}, true, true, null, { fromCron: true }),
      refreshPrices({}, true, true, null, { fromCron: true }),
      refreshPrices({}, true, true, null, { fromCron: true })
    ]);
    assert.equal(domesticFetchCount, 1, 'Expected concurrent refreshPrices calls to coalesce onto one network fetch via coordination state');
    assert.equal(r1.items.usd.price, 86400);
    assert.equal(r2.items.usd.price, 86400);
    assert.equal(r3.items.usd.price, 86400);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('runCron automatically ensures D1 schema_migrations and missing indexes non-destructively', async () => {
  __resetWorkerStateForTests();
  const now = Math.floor(Date.now() / 1000);
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL DEFAULT '', password_hash TEXT, google_sub TEXT UNIQUE, created_at INTEGER NOT NULL);
    CREATE TABLE sessions (id_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE otp_codes (email TEXT NOT NULL, purpose TEXT NOT NULL, code_hash TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}', attempts INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(email, purpose));
    CREATE TABLE oauth_states (state_hash TEXT PRIMARY KEY, verifier TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE rate_limits (k TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, reset_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE user_data (user_id TEXT PRIMARY KEY, holdings TEXT NOT NULL DEFAULT '[]', watch TEXT NOT NULL DEFAULT '[]', featured TEXT NOT NULL DEFAULT '[]', settings TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL);
    CREATE TABLE alerts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, asset_id TEXT NOT NULL, direction TEXT NOT NULL, price REAL NOT NULL, triggered_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
    CREATE TABLE alert_units (alert_id TEXT PRIMARY KEY, currency TEXT NOT NULL DEFAULT 'IRT');
    CREATE TABLE alert_state (alert_id TEXT PRIMARY KEY, version TEXT NOT NULL DEFAULT '');
    CREATE TABLE alert_delivery (alert_id TEXT PRIMARY KEY, lease_until INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE price_history (asset_id TEXT NOT NULL, t INTEGER NOT NULL, price REAL NOT NULL, PRIMARY KEY (asset_id, t));
    CREATE TABLE price_history_v2 (asset_id TEXT NOT NULL, t INTEGER NOT NULL, price REAL NOT NULL, PRIMARY KEY (asset_id, t)) WITHOUT ROWID;
    CREATE TABLE admin_roles (user_id TEXT PRIMARY KEY, email TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'admin', granted_by TEXT NOT NULL DEFAULT '', granted_at INTEGER NOT NULL);
  `);
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run('u_cron', 'cron@example.com', 'Cron Keep', now);

  const { DB } = createSqliteD1Wrapper(db);
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{}', { status: 404 });
  try {
    await runCron({ DB });
  } finally {
    globalThis.fetch = origFetch;
  }

  const status = await getDatabaseMigrationStatus({ DB });
  assert.equal(status.healthy, true);
  assert.deepEqual(status.missingIndexes, []);
  const migRows = db.prepare('SELECT version, status FROM schema_migrations').all();
  assert.ok(migRows.some((r) => r.version === '004_schema_reconcile' && r.status === 'applied'));
  assert.equal(db.prepare("SELECT email FROM users WHERE id='u_cron'").get().email, 'cron@example.com');
});

test('transferUserAssetsSafely and /api/admin/users/transfer-assets enforce RBAC, backup before write, deduplicate, and preserve both accounts', async () => {
  __resetWorkerStateForTests();
  const now = Math.floor(Date.now() / 1000);
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);

  const kvStore = new Map();
  const mockKv = {
    async get(k, opts) {
      const raw = kvStore.get(k);
      return raw && opts?.type === 'json' ? JSON.parse(raw) : raw;
    },
    async put(k, v) {
      kvStore.set(k, v);
    }
  };

  const primaryEmail = 'owner@example.com';
  const secEmail = 'sec@example.com';
  const env = {
    DB,
    PRICES_KV: mockKv,
    ADMIN_EMAIL: primaryEmail,
    ADMIN_PASSWORD: 'OwnerMasterPassword!1',
    AUTH_SECRET: 'test-auth-secret-key-minimum-32-chars!!'
  };

  const callApi = (path, { method = 'GET', body, token } = {}) =>
    worker.fetch(
      new Request(`https://darayi.example${path}`, {
        method,
        headers: {
          origin: 'https://darayi.example',
          ...(body ? { 'content-type': 'application/json' } : {}),
          'x-requested-with': 'XMLHttpRequest',
          ...(token ? { authorization: `Bearer ${token}` } : {})
        },
        ...(body ? { body: JSON.stringify(body) } : {})
      }),
      env
    );

  // Pre-seed Primary Admin with their own user ID ('u_primary_1', separate from legacy 'admin_root')
  const ownerPassHash = await hashPassword('OwnerMasterPassword!1', env);
  db.prepare('INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?)').run('u_primary_1', primaryEmail, 'Primary Owner', ownerPassHash, now - 500);

  // Login Primary Admin & create Primary user_data with 1 existing holding (so admin_root is no longer auto-inherited)
  const pLogin = await (await callApi('/api/auth/login', { method: 'POST', body: { email: primaryEmail, password: 'OwnerMasterPassword!1' } })).json();
  assert.equal(pLogin.user.id, 'u_primary_1');
  const existingTargetHolding = { id: 'tgt_h1', assetId: 'btc', side: 'buy', qty: 0.1, buyPrice: 90000, wallet: 'اصلی', date: '1403/10/01', createdAt: now };
  await callApi('/api/me/data', {
    method: 'PUT',
    token: pLogin.token,
    body: {
      holdings: [existingTargetHolding],
      watch: ['btc'],
      featured: ['btc'],
      alerts: [],
      settings: { theme: 'dark', unit: 'toman', privacy: false, filter: 'all' }
    }
  });

  // Seed legacy source account ('admin_root') with 2 holdings, extra watch, alert, and setting
  const oldHoldings = [
    { id: 'old_h1', assetId: 'gold18', side: 'buy', qty: 5, buyPrice: 5200000, wallet: 'صندوق', date: '1403/05/10', createdAt: now - 500 },
    { id: 'old_h2', assetId: 'usd', side: 'buy', qty: 200, buyPrice: 72000, wallet: 'کیف', date: '1403/06/15', createdAt: now - 300 }
  ];
  db.prepare('INSERT INTO user_data(user_id,holdings,watch,featured,settings,updated_at) VALUES(?,?,?,?,?,?)').run(
    'admin_root',
    JSON.stringify(oldHoldings),
    JSON.stringify(['gold18', 'usd', 'btc']),
    JSON.stringify(['usd', 'gold18']),
    JSON.stringify({ theme: 'light', lang: 'fa' }),
    now - 100
  );
  db.prepare('INSERT INTO alerts(id,user_id,asset_id,direction,price,created_at) VALUES(?,?,?,?,?,?)').run(
    'admin_root:old_al1', 'admin_root', 'gold18', 'above', 6500000, now - 100
  );
  db.prepare('INSERT INTO alert_units(alert_id,currency) VALUES(?,?)').run('admin_root:old_al1', 'IRT');

  // Create secondary admin -> MUST be forbidden (403) from calling transfer-assets
  await callApi('/api/admin/users/add', {
    method: 'POST',
    token: pLogin.token,
    body: { email: secEmail, name: 'Sec Admin', password: 'SecAdminPass!1', role: 'admin' }
  });
  const secLogin = await (await callApi('/api/auth/login', { method: 'POST', body: { email: secEmail, password: 'SecAdminPass!1' } })).json();
  const forbiddenRes = await callApi('/api/admin/users/transfer-assets', {
    method: 'POST',
    token: secLogin.token,
    body: { source: 'admin_root', target: primaryEmail, dryRun: true }
  });
  assert.equal(forbiddenRes.status, 403);

  // 1. Dry-run preview returns exact diff without writing backup or mutating D1
  const dryRes = await callApi('/api/admin/users/transfer-assets', {
    method: 'POST',
    token: pLogin.token,
    body: { source: 'admin_root', target: primaryEmail, dryRun: true }
  });
  assert.equal(dryRes.status, 200);
  const dryBody = await dryRes.json();
  assert.equal(dryBody.dryRun, true);
  assert.equal(dryBody.backupKey, null);
  assert.equal(dryBody.summary.sourceHoldings, 2);
  assert.equal(dryBody.summary.targetHoldingsBefore, 1);
  assert.equal(dryBody.summary.targetHoldingsAfter, 3);
  assert.equal(dryBody.summary.addedHoldings, 2);
  assert.equal(dryBody.summary.addedWatch, 2);
  assert.equal(dryBody.summary.addedAlerts, 1);
  assert.equal(dryBody.summary.adoptedFeatured, false); // Target already had ['btc']
  assert.equal(dryBody.summary.mergedSettingsKeys, 1); // Only 'lang' was missing; 'theme' preserved as 'dark'

  // 2. Real transfer writes backup BEFORE updating target, preserves source & existing target records
  const execRes = await callApi('/api/admin/users/transfer-assets', {
    method: 'POST',
    token: pLogin.token,
    body: { source: 'admin_root', target: primaryEmail, dryRun: false }
  });
  assert.equal(execRes.status, 200);
  const execBody = await execRes.json();
  assert.equal(execBody.dryRun, false);
  assert.match(execBody.backupKey, /^backup:asset_transfer:/);
  assert.equal(execBody.summary.addedHoldings, 2);

  // Verify backup exists in BOTH D1 kv table and PRICES_KV
  const d1Backup = db.prepare('SELECT v FROM kv WHERE k=?').get(execBody.backupKey);
  assert.ok(d1Backup);
  assert.ok(kvStore.has(execBody.backupKey));
  const parsedBackup = JSON.parse(d1Backup.v);
  assert.equal(parsedBackup.source.userId, 'admin_root');
  assert.equal(JSON.parse(parsedBackup.targetSnapshotBefore.userData.holdings).length, 1);

  // Verify primary account now has all 3 holdings, merged watch, preserved dark theme, and imported alert
  const meAfter = await (await callApi('/api/me/data?fresh=1', { token: pLogin.token })).json();
  assert.equal(meAfter.data.holdings.length, 3);
  assert.deepEqual(meAfter.data.watch, ['btc', 'gold18', 'usd']);
  assert.deepEqual(meAfter.data.featured, ['btc']);
  assert.equal(meAfter.data.settings.theme, 'dark');
  assert.equal(meAfter.data.settings.lang, 'fa');
  assert.equal(meAfter.data.alerts.length, 1);
  assert.equal(meAfter.data.alerts[0].assetId, 'gold18');

  // Verify source ('admin_root') was NOT deleted
  const srcAfter = db.prepare("SELECT holdings FROM user_data WHERE user_id='admin_root'").get();
  assert.equal(JSON.parse(srcAfter.holdings).length, 2);

  // 3. Re-running transfer is idempotent (0 duplicates added)
  const repeatBody = await (await callApi('/api/admin/users/transfer-assets', {
    method: 'POST',
    token: pLogin.token,
    body: { source: 'admin_root', target: primaryEmail, dryRun: false }
  })).json();
  assert.equal(repeatBody.summary.addedHoldings, 0);
  assert.equal(repeatBody.summary.skippedDuplicateHoldings, 2);
  assert.equal(repeatBody.summary.addedAlerts, 0);
  assert.equal(repeatBody.summary.skippedDuplicateAlerts, 1);
  assert.equal(repeatBody.summary.wouldChange, false);

  // 4. Fail-closed if backup insert fails: target untouched
  const failingDb = {
    prepare(sql) {
      if (/INSERT INTO kv/i.test(sql)) {
        return {
          bind() { return this; },
          async run() { throw new Error('kv_write_failed'); }
        };
      }
      return DB.prepare(sql);
    },
    batch: (stmts) => DB.batch(stmts)
  };
  await assert.rejects(
    () => transferUserAssetsSafely({ DB: failingDb }, { source: 'admin_root', target: secEmail, dryRun: false }),
    (err) => err?.status === 500
  );
  assert.equal(db.prepare('SELECT user_id FROM user_data WHERE user_id=(SELECT id FROM users WHERE email=?)').get(secEmail), undefined);
});

test('history endpoint races fallback exchanges in parallel and UI prioritizes detail chart over background sparks', async () => {
  __resetWorkerStateForTests();
  const now = Math.floor(Date.now() / 1000);
  const kvStore = new Map([
    [
      KV_SNAPSHOT_KEY,
      JSON.stringify({
        version: 1,
        updatedAt: now,
        checkedAt: now,
        items: { btc: { price: 95000, change: 1.5, unit: 'USDT', crypto: true, src: 'kucoin', pair: 'BTC-USDT', sym: 'BTC', t: now, receivedAt: now } },
        feeds: {}
      })
    ]
  ]);
  const mockKv = {
    async get(k, opts) {
      const raw = kvStore.get(k);
      return raw && opts?.type === 'json' ? JSON.parse(raw) : raw;
    },
    async put(k, v) { kvStore.set(k, v); }
  };

  const origFetch = globalThis.fetch;
  const startedUrls = [];
  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input?.url || '';
    startedUrls.push(url);
    if (url.includes('api.kucoin.com')) {
      return new Response('{}', { status: 500 });
    }
    if (url.includes('okx.com')) {
      // Slow OKX should not block fast Gate response
      await new Promise((r) => setTimeout(r, 120));
      return new Response(JSON.stringify({ code: '1', data: [] }), { status: 200 });
    }
    if (url.includes('gateio.ws')) {
      return new Response(JSON.stringify([
        [String(now - 600), '0', '94800'],
        [String(now - 300), '0', '94950']
      ]), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('binance.vision')) {
      await new Promise((r) => setTimeout(r, 120));
      return new Response('[]', { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    const t0 = Date.now();
    const res = await history({ PRICES_KV: mockKv }, new URL('https://darayi.example/api/history?id=btc&range=1D'));
    const body = await res.json();
    const elapsed = Date.now() - t0;
    assert.equal(body.source, 'gate');
    assert.ok(body.points.length >= 2);
    assert.ok(elapsed < 110, `Expected parallel fallback race to resolve before slow 120ms upstreams, took ${elapsed}ms`);
  } finally {
    globalThis.fetch = origFetch;
  }

  const html = assembleFrontendHtml();
  assert.ok(html.includes('let detailChartInFlight = 0;'));
  assert.ok(html.includes('function hydrateLateCryptoIcons()'));
  assert.ok(html.includes('darayi-crypto-icons-v6'));
});

test('local bundled crypto logos & flags skip external icon CDN calls when covered and card sparklines match 1D modal chart', async () => {
  __resetWorkerStateForTests();
  const iconsManifest = JSON.parse(fs.readFileSync(new URL('./public/logos/icons.json', import.meta.url), 'utf8'));
  const manifestKeys = Object.keys(iconsManifest);
  assert.ok(manifestKeys.length >= 2000, `Expected >=2000 local crypto logos, got ${manifestKeys.length}`);
  assert.equal(iconsManifest.btc, '/logos/crypto/btc.png');
  assert.equal(iconsManifest.eth, '/logos/crypto/eth.png');
  assert.ok(fs.existsSync(new URL('./public/logos/flags/us.svg', import.meta.url)));

  const now = Math.floor(Date.now() / 1000);
  const kvStore = new Map([
    [
      KV_SNAPSHOT_KEY,
      JSON.stringify({
        version: 1,
        updatedAt: now,
        checkedAt: now,
        items: {
          btc: { price: 95000, change: 1.5, unit: 'USDT', crypto: true, src: 'kucoin', pair: 'BTC-USDT', sym: 'BTC', t: now, receivedAt: now },
          eth: { price: 3200, change: -0.8, unit: 'USDT', crypto: true, src: 'kucoin', pair: 'ETH-USDT', sym: 'ETH', t: now, receivedAt: now }
        },
        feeds: {}
      })
    ]
  ]);
  const mockKv = {
    async get(k, opts) {
      const raw = kvStore.get(k);
      return raw && opts?.type === 'json' ? JSON.parse(raw) : raw;
    },
    async put(k, v) { kvStore.set(k, v); }
  };

  const origFetch = globalThis.fetch;
  let externalFetchCalls = 0;
  globalThis.fetch = async () => {
    externalFetchCalls++;
    return new Response('{}', { status: 500 });
  };
  try {
    const res = await worker.fetch(new Request('https://darayi.example/api/crypto-icons'), { PRICES_KV: mockKv });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.icons.btc, '/logos/crypto/btc.png');
    assert.equal(body.icons.eth, '/logos/crypto/eth.png');
    assert.equal(externalFetchCalls, 0, 'Expected /api/crypto-icons to skip external APIs when active coins are covered locally');
  } finally {
    globalThis.fetch = origFetch;
  }

  const html = assembleFrontendHtml();
  assert.ok(html.includes('LOCAL_CRYPTO_PNG_LIST = "'), 'Expected populated LOCAL_CRYPTO_PNG_LIST in src/index.html');
  assert.ok(html.includes('LOCAL_FLAG_CODES = new Set(["'), 'Expected populated LOCAL_FLAG_CODES in src/index.html');
  assert.ok(html.includes('function renderSparkFromPoints(id, rawPts, usedRange'), 'Expected unified sparkline renderer');
  assert.ok(html.includes("usedRange = '1D'"), 'Expected card sparklines to default to 1D');
  const drawDetailStart = html.indexOf('function drawDetail(){');
  const drawDetailEnd = html.indexOf('const histories=new Map()', drawDetailStart);
  const drawDetailBody = html.slice(drawDetailStart, drawDetailEnd);
  assert.equal(drawDetailBody.includes('renderSparkFromPoints('), false, 'drawDetail must NEVER mutate sparkSvgCache via renderSparkFromPoints');
  assert.equal(drawDetailBody.includes('sparkSvgCache'), false, 'drawDetail must remain isolated from sparkSvgCache');
});

test('PriceCoordinator Durable Object coalesces concurrent refreshes onto one upstream fetch and respects 60s freshness', async () => {
  __resetWorkerStateForTests();
  const wrangler = fs.readFileSync(new URL('./wrangler.toml', import.meta.url), 'utf8');
  assert.match(wrangler, /class_name\s*=\s*"PriceCoordinator"/);
  assert.match(wrangler, /new_sqlite_classes\s*=\s*\["PriceCoordinator"\]/);
  assert.match(wrangler, /INLINE_REFRESH_S\s*=\s*"60"/);
  assert.match(wrangler, /crons\s*=\s*\["\*\/5 \* \* \* \*",\s*"17 3 \* \* \*"\]/);

  const doStorage = new Map();
  const state = {
    storage: {
      async get(k) { return doStorage.get(k); },
      async put(k, v) { doStorage.set(k, structuredClone(v)); },
      async delete(k) { doStorage.delete(k); }
    },
    waitUntil() {}
  };
  let coordInstance = null;
  const env = {
    INLINE_REFRESH_S: '60',
    PRICE_COORDINATOR: {
      idFromName(name) { return name; },
      get() {
        if (!coordInstance) coordInstance = new PriceCoordinator(state, env);
        return { fetch: (input, init) => coordInstance.fetch(new Request(input, init)) };
      }
    }
  };

  let domesticFetches = 0;
  let kucoinFetches = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const u = typeof input === 'string' ? input : input?.url || '';
    if (u === 'https://nerkhara.com/api/v1/latest.json') {
      domesticFetches++;
      await new Promise((r) => setTimeout(r, 30));
      const iso = new Date().toISOString();
      return new Response(JSON.stringify({
        stale: false,
        generated_utc: iso,
        items: [{ id: 'usd', price: 89500, unit: 'IRT', updated_utc: iso }]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'https://api.kucoin.com/api/v1/market/allTickers') {
      kucoinFetches++;
      await new Promise((r) => setTimeout(r, 30));
      const ticker = [];
      for (let i = 0; i < 16; i++) {
        const sym = i === 0 ? 'BTC-USDT' : `COIN${i}-USDT`;
        ticker.push({ symbol: sym, last: String(90000 + i), changeRate: '0.01', volValue: '500000' });
      }
      return new Response(JSON.stringify({ data: { time: Date.now(), ticker } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    // Unscheduled refresh without fromCron/source:'cron' must be blocked with 0 upstream calls
    const blocked = await refreshPrices(env, false, true);
    assert.equal(blocked.blocked, true);
    assert.equal(domesticFetches, 0);
    assert.equal(kucoinFetches, 0);

    const [a, b, c] = await Promise.all([
      refreshPrices(env, false, true, null, { fromCron: true }),
      refreshPrices(env, false, true, null, { fromCron: true }),
      refreshPrices(env, false, true, null, { fromCron: true })
    ]);
    assert.equal(domesticFetches, 1, 'Expected DO to trigger only one domestic fetch across concurrent refreshes');
    assert.equal(kucoinFetches, 1, 'Expected DO to trigger only one crypto fetch across concurrent refreshes');
    assert.equal(a.items.usd.price, 89500);
    assert.equal(b.items.btc.price, 90000);
    assert.equal(c.items.btc.price, 90000);
    assert.ok(a.snapshot?.snapshotId && a.snapshot.snapshotId === b.snapshot?.snapshotId);

    // Subsequent non-forced refresh within 60s must reuse DO snapshot without external fetches
    const cachedFollowup = await refreshPrices(env, false, true, null, { fromCron: true });
    assert.equal(cachedFollowup.cached, true);
    assert.equal(domesticFetches, 1);
    assert.equal(kucoinFetches, 1);
    assert.ok(doStorage.has(KV_SNAPSHOT_KEY), 'Expected DO SQLite storage to persist price snapshot');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('/api/prices uses per-PoP Workers Cache (caches.default, short TTL) for central snapshot isolated from auth/admin/user endpoints with 0 upstream calls', async () => {
  __resetWorkerStateForTests();
  const mockEdgeStore = new Map();
  const origCaches = globalThis.caches;
  const origFetch = globalThis.fetch;

  const mockDefaultCache = {
    async match(key) {
      const url = typeof key === 'string' ? key : key?.url;
      const entry = mockEdgeStore.get(url);
      return entry ? entry.clone() : undefined;
    },
    async put(key, response) {
      const url = typeof key === 'string' ? key : key?.url;
      mockEdgeStore.set(url, response.clone());
    },
    async delete(key) {
      const url = typeof key === 'string' ? key : key?.url;
      return mockEdgeStore.delete(url);
    }
  };
  Object.defineProperty(globalThis, 'caches', { configurable: true, writable: true, value: { default: mockDefaultCache } });

  const env = { INLINE_REFRESH_S: '60' };
  let kucoinCalls = 0;
  globalThis.fetch = async (input) => {
    const u = typeof input === 'string' ? input : input?.url || '';
    if (u === 'https://nerkhara.com/api/v1/latest.json') {
      const iso = new Date().toISOString();
      return new Response(JSON.stringify({
        stale: false,
        generated_utc: iso,
        items: [{ id: 'usd', price: 88200, unit: 'IRT', updated_utc: iso }]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'https://api.kucoin.com/api/v1/market/allTickers') {
      kucoinCalls++;
      const ticker = [];
      for (let i = 0; i < 16; i++) {
        const sym = i === 0 ? 'BTC-USDT' : `TK${i}-USDT`;
        ticker.push({ symbol: sym, last: String(91000 + i), changeRate: '0.02', volValue: '800000' });
      }
      return new Response(JSON.stringify({ data: { time: Date.now(), ticker } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  const pendingWaitUntils = [];
  const ctx = { waitUntil(p) { pendingWaitUntils.push(Promise.resolve(p)); } };

  try {
    assert.equal(getPriceFreshnessS(env), 60);
    // Seed central snapshot via independent scheduled server job (runCron)
    await runCron(env);
    assert.equal(kucoinCalls, 1, 'Expected scheduled runCron to populate central snapshot once');

    // Clear edge cache to verify GET /api/prices populates caches.default from central snapshot with 0 external calls
    mockEdgeStore.clear();
    const res1 = await worker.fetch(new Request('https://darayi.example/api/prices'), env, ctx);
    await Promise.all(pendingWaitUntils.splice(0));
    assert.equal(res1.status, 200);
    assert.equal(kucoinCalls, 1, 'GET /api/prices must make 0 external API calls');
    const cc1 = res1.headers.get('cache-control') || '';
    const cdnCc1 = res1.headers.get('cdn-cache-control') || '';
    const cfCdnCc1 = res1.headers.get('cloudflare-cdn-cache-control') || '';
    assert.match(cc1, /public,\s*max-age=\d+,\s*s-maxage=\d+/);
    assert.match(cdnCc1, /public,\s*max-age=\d+/);
    assert.match(cfCdnCc1, /public,\s*max-age=\d+/);
    assert.equal(res1.headers.get('set-cookie'), null);
    assert.ok(mockEdgeStore.has('https://edge.darayi.local/api/prices'), 'Expected /api/prices written to per-PoP Workers Cache');

    // Second request in same PoP hits caches.default with 0 upstream calls and bounded short TTL <= 15s
    const res2 = await worker.fetch(new Request('https://darayi.example/api/prices'), env, ctx);
    assert.equal(res2.status, 200);
    const maxAgeMatch = (res2.headers.get('cache-control') || '').match(/max-age=(\d+)/);
    assert.ok(maxAgeMatch && Number(maxAgeMatch[1]) >= 1 && Number(maxAgeMatch[1]) <= 15);
    const body2 = await res2.json();
    assert.equal(body2.items.btc.price, 91000);
    assert.equal(body2.snapshotStatus, 'fresh');
    assert.equal(body2.stale, false);
    assert.equal(kucoinCalls, 1);

    // Auth / user / admin endpoints must NEVER enter global cache and must return strict private no-store headers
    const authRes = await worker.fetch(new Request('https://darayi.example/api/auth/config'), env, ctx);
    assert.match(authRes.headers.get('cache-control') || '', /no-store/);
    assert.match(authRes.headers.get('cache-control') || '', /private/);
    assert.equal(authRes.headers.get('cdn-cache-control'), 'no-store');
    assert.equal(authRes.headers.get('cloudflare-cdn-cache-control'), 'no-store');

    const meRes = await worker.fetch(new Request('https://darayi.example/api/me/data'), env, ctx);
    assert.equal(meRes.status, 401);
    assert.match(meRes.headers.get('cache-control') || '', /private/);
    assert.match(meRes.headers.get('cache-control') || '', /no-store/);
    assert.equal(meRes.headers.get('cdn-cache-control'), 'no-store');

    const adminRes = await worker.fetch(new Request('https://darayi.example/api/admin/overview'), env, ctx);
    assert.equal(adminRes.status, 401);
    assert.match(adminRes.headers.get('cache-control') || '', /no-store/);
    assert.equal(adminRes.headers.get('cdn-cache-control'), 'no-store');

    assert.equal(mockEdgeStore.size, 1, 'Expected ONLY /api/prices in global edge cache');
  } finally {
    globalThis.fetch = origFetch;
    Object.defineProperty(globalThis, 'caches', { configurable: true, writable: true, value: origCaches });
  }
});

test('Worker isolate memory cache expires after 60s, ignores older KV snapshots, and preserves values on upstream failure', async () => {
  __resetWorkerStateForTests();
  const now = Math.floor(Date.now() / 1000);
  const oldKvSnap = {
    version: 1,
    updatedAt: now - 400,
    checkedAt: now - 400,
    items: {
      usd: { price: 80000, unit: 'IRT', sym: 'USD', name: 'دلار', kind: 'domestic', t: now - 400 }
    },
    feeds: {}
  };
  let kvPuts = 0;
  const mockKv = {
    async get() { return structuredClone(oldKvSnap); },
    async put() { kvPuts++; }
  };

  // Seed a newer snapshot via upstream refresh at t = now
  let failAll = false;
  const origFetch = globalThis.fetch;
  const origWs = globalThis.WebSocket;
  globalThis.WebSocket = class MockClosedWebSocket {
    constructor() { throw new Error('offline_ws'); }
  };
  globalThis.fetch = async (input) => {
    if (failAll) return new Response('{}', { status: 503 });
    const u = typeof input === 'string' ? input : input?.url || '';
    if (u === 'https://nerkhara.com/api/v1/latest.json') {
      const iso = new Date(now * 1000).toISOString();
      return new Response(JSON.stringify({
        stale: false,
        generated_utc: iso,
        items: [{ id: 'usd', price: 87000, unit: 'IRT', updated_utc: iso }]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 503 });
  };

  try {
    const res1 = await refreshPrices({ PRICES_KV: mockKv, INLINE_REFRESH_S: '60' }, true, true, null, { fromCron: true });
    assert.equal(res1.items.usd.price, 87000);

    // Even forcing getPrices against an older KV snapshot must NOT overwrite the fresher in-memory price (87000)
    const afterForceKvRead = await getPrices({ PRICES_KV: mockKv, INLINE_REFRESH_S: '60' }, { force: true });
    assert.equal(afterForceKvRead.items.usd.price, 87000, 'Older KV snapshot must never clobber fresher snapshot');

    // KV backup writes remain throttled (>=280s) for Cloudflare Free Plan 1000 writes/day limit
    await writePricesKvSnapshot({ PRICES_KV: mockKv }, afterForceKvRead, false);
    await writePricesKvSnapshot({ PRICES_KV: mockKv }, { ...afterForceKvRead, items: { usd: { price: 87100, unit: 'IRT' } } }, false);
    assert.equal(kvPuts, 1, 'Expected KV backup write throttle to suppress rapid non-forced KV writes');

    // If all upstreams fail now, existing price (87000) is preserved AND checkedAt does NOT falsely jump ahead
    failAll = true;
    const prevChecked = afterForceKvRead.checkedAt;
    const failedOutcome = await refreshPrices({ PRICES_KV: mockKv, INLINE_REFRESH_S: '60' }, true, true, null, { fromCron: true });
    assert.equal(failedOutcome.updated.length, 0);
    assert.equal(failedOutcome.items.usd.price, 87000);
    assert.equal(failedOutcome.snapshot.checkedAt, prevChecked, 'Total upstream failure must preserve previous checkedAt');
  } finally {
    globalThis.fetch = origFetch;
    globalThis.WebSocket = origWs;
  }
});

test('strict chart range filtering drops out-of-range points and excludes them from percentage change across domestic history', async () => {
  __resetWorkerStateForTests();
  const now = Math.floor(Date.now() / 1000);
  const span3D = CHART_RANGES['3D'];

  // Out-of-range point from 10 days ago with extreme low price (10000) must NOT distort 3D % change
  const rawPts = [
    [now - 10 * 86400, 10000],
    [now - span3D - 60, 20000], // 1 minute before 3D boundary -> must be dropped
    [now - span3D + 60, 80000], // inside 3D boundary -> first point
    [now - 3600, 84000],
    [now + 7200, 999999]        // too far in future -> dropped
  ];
  const filtered = filterPointsStrictlyInRange(rawPts, '3D', now, 3600);
  assert.equal(filtered.length, 2);
  assert.deepEqual(filtered, [[now - span3D + 60, 80000], [now - 3600, 84000]]);
  const pct = computeRangeChangePct(filtered);
  assert.ok(Math.abs(pct - 5) < 1e-6, `Expected +5% from in-range points only, got ${pct}`);

  // Also test /api/history domestic response for gold18 on 3D rejects points older than 3D
  const kvStore = new Map([[
    KV_SNAPSHOT_KEY,
    JSON.stringify({
      version: 1,
      updatedAt: now - 120,
      checkedAt: now - 10,
      items: {
        gold18: {
          price: 6500000,
          unit: 'IRT',
          kind: 'domestic',
          sym: 'Gold18',
          name: 'طلای ۱۸ عیار',
          src: 'nerkhara',
          t: now - 120,
          sourceTimestamp: now - 120,
          receivedAt: now - 10
        }
      },
      feeds: {}
    })
  ]]);
  const mockKv = {
    async get(k, opts) {
      const raw = kvStore.get(k);
      return raw && opts?.type === 'json' ? JSON.parse(raw) : raw;
    },
    async put(k, v) { kvStore.set(k, v); }
  };

  const d10 = new Date((now - 10 * 86400) * 1000).toISOString().slice(0, 10);
  const d2 = new Date((now - 2 * 86400) * 1000).toISOString().slice(0, 10);
  const d1 = new Date((now - 1 * 86400) * 1000).toISOString().slice(0, 10);
  const d0 = new Date(now * 1000).toISOString().slice(0, 10);
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const u = typeof input === 'string' ? input : input?.url || '';
    if (u.includes('iran-market.github.io')) {
      return new Response(JSON.stringify({
        meta: { unit: 'toman' },
        data: [
          { date: d10, close: 3000000 }, // 10 days ago — outside 3D!
          { date: d2, close: 6200000 },
          { date: d1, close: 6400000 },
          { date: d0, close: 6500000 }
        ]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    const res = await history({ PRICES_KV: mockKv }, new URL('https://darayi.example/api/history?id=gold18&range=3D'));
    const body = await res.json();
    assert.ok(body.points.length >= 2);
    for (const [ptTs, ptVal] of body.points) {
      assert.ok(ptTs >= now - span3D - 60, `Found point older than 3D span: ${ptTs}`);
      assert.notEqual(ptVal, 3000000, '10-day-old point must never leak into 3D domestic chart');
    }
    assert.ok(body.priceSource);
    assert.ok(body.lastDataAt > 1500000000);
    assert.ok(body.resolution);
    assert.ok(['live', 'archived', 'published'].includes(body.dataStatus));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('candle timestamps standardize on openTime across Binance and other exchanges', async () => {
  __resetWorkerStateForTests();
  const baseSec = Math.floor(Date.now() / 1000) - 3600;
  const openMs1 = baseSec * 1000;
  const closeMs1 = openMs1 + 299999; // closeTime is +5m later; must NOT be used!
  const parsed = parseBinanceKlineEntry([openMs1, '90000', '90500', '89900', '90200', '10', closeMs1]);
  assert.deepEqual(parsed, [baseSec, 90200]);
  assert.equal(normalizeCandleOpenTimeSec(String(openMs1)), baseSec);
  assert.equal(normalizeCandleOpenTimeSec(String(baseSec)), baseSec);

  const mockKv = {
    async get() { return null; },
    async put() {}
  };
  const openSecA = baseSec - 600;
  const openSecB = baseSec - 300;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const u = typeof input === 'string' ? input : input?.url || '';
    if (u.includes('kucoin.com/api/v1/market/candles')) {
      // Simulate Binance-only fallback test by letting binance answer when others return empty
      return new Response(JSON.stringify({ code: '200000', data: [] }), { status: 200 });
    }
    if (u.includes('okx.com') || u.includes('gateio.ws')) {
      return new Response('[]', { status: 200 });
    }
    if (u.includes('binance.vision/api/v3/klines')) {
      return new Response(JSON.stringify([
        [openSecA * 1000, '91000', '91100', '90900', '91050', '5', (openSecA + 299) * 1000],
        [openSecB * 1000, '91050', '91200', '91000', '91180', '8', (openSecB + 299) * 1000]
      ]), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    const res = await history({ PRICES_KV: mockKv }, new URL('https://darayi.example/api/history?id=eth&range=1D'));
    const body = await res.json();
    assert.equal(body.source, 'binance');
    assert.deepEqual(body.points, [[openSecA, 91050], [openSecB, 91180]]);
    assert.equal(body.resolution, '5m');
    assert.equal(body.dataStatus, 'live');
    assert.equal(body.lastDataAt, openSecB);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('recordD1DomesticHistory preserves real sourceTimestamp for old/unchanged prices without stamping now', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE price_history_v2 (asset_id TEXT NOT NULL, t INTEGER NOT NULL, price INTEGER NOT NULL, PRIMARY KEY (asset_id, t))');
  const mockD1 = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        bind(...args) {
          return {
            _stmt: stmt,
            _args: args,
            async first() { return stmt.get(...args) ?? null; },
            async all() { return { results: stmt.all(...args) }; },
            async run() { return stmt.run(...args); }
          };
        }
      };
    },
    async batch(boundList) {
      return boundList.map((b) => {
        if (/^\s*SELECT/i.test(b._stmt.sourceSQL || '')) {
          return { results: b._stmt.all(...b._args) };
        }
        b._stmt.run(...b._args);
        return { success: true };
      });
    }
  };

  const now = Math.floor(Date.now() / 1000);
  const realUpstreamTs = now - 600; // 10 minutes earlier, still fresh
  const items = {
    usd: {
      price: 89000,
      unit: 'IRT',
      kind: 'domestic',
      t: realUpstreamTs,
      sourceTimestamp: realUpstreamTs,
      receivedAt: now
    }
  };

  const inserted1 = await recordD1DomesticHistory({ DB: mockD1 }, items, now, true);
  assert.equal(inserted1, 1);
  const rows1 = db.prepare('SELECT asset_id, t, price FROM price_history_v2 WHERE asset_id = ?').all('usd');
  assert.equal(rows1.length, 1);
  assert.equal(rows1[0].t, realUpstreamTs, 'Must record real sourceTimestamp instead of synthetic now');
  assert.equal(rows1[0].price, 89000);

  // Calling again later with the SAME unchanged sourceTimestamp & price must NOT stamp a duplicate point with now
  const laterNow = now + 300;
  const inserted2 = await recordD1DomesticHistory({ DB: mockD1 }, items, laterNow, true);
  assert.equal(inserted2, 0);
  const rows2 = db.prepare('SELECT asset_id, t, price FROM price_history_v2 WHERE asset_id = ?').all('usd');
  assert.equal(rows2.length, 1);
  assert.equal(rows2[0].t, realUpstreamTs);

  // Also test buildHistoryMetadata keeps source/lastDataAt/resolution/dataStatus coherent
  const meta = buildHistoryMetadata({
    id: 'usd',
    range: '1D',
    source: 'd1_intraday',
    points: [[realUpstreamTs, 89000]],
    liveItem: { ...items.usd, src: 'nerkhara', priceType: 'published' },
    nowSec: laterNow,
    isDomestic: true
  });
  assert.equal(meta.priceSource, 'nerkhara');
  assert.equal(meta.lastDataAt, realUpstreamTs);
  assert.equal(meta.resolution, '1h');
  assert.equal(meta.dataStatus, 'published');
});

test('crypto icon mapping resolves by unique asset id/slug first and blocks wrong colliding-symbol fallbacks', async () => {
  __resetWorkerStateForTests();
  const maps = {
    localIcons: { btc: '/logos/crypto/btc.png' },
    idMap: { 'cat-coin': 'https://cdn.example/cat-coin.png', 'simon-cat': 'https://cdn.example/simon-cat.png' },
    nameMap: { catcoin: 'https://cdn.example/cat-coin.png' },
    symbolMap: { btc: 'https://wrong.example/btc.png', cat: 'https://cdn.example/wrong-cat.png', uniq: 'https://cdn.example/uniq.png' },
    symbolCounts: { btc: 1, cat: 2, uniq: 1 }
  };

  // 1. Exact ID match beats symbolMap
  assert.equal(resolveCryptoIconByAssetId({ id: 'btc', sym: 'BTC' }, maps), '/logos/crypto/btc.png');
  assert.equal(resolveCryptoIconByAssetId({ id: 'cat-coin', sym: 'CAT', name: 'Cat Coin' }, maps), 'https://cdn.example/cat-coin.png');
  assert.equal(resolveCryptoIconByAssetId({ id: 'simon-cat', sym: 'CAT', name: 'Simon Cat' }, maps), 'https://cdn.example/simon-cat.png');

  // 2. Unmapped asset sharing colliding symbol CAT must NOT inherit the wrong CAT logo
  assert.equal(resolveCryptoIconByAssetId({ id: 'unknown-cat', sym: 'CAT', name: 'Unknown Cat' }, maps), '');

  // 3. Unique non-colliding symbol can still resolve via symbolMap when ID/name absent
  assert.equal(resolveCryptoIconByAssetId({ id: 'unique-asset', sym: 'UNIQ', name: 'Unique Asset' }, maps), 'https://cdn.example/uniq.png');

  // 4. Verify src/index.html client getCryptoIcon & detail source metadata element are wired cleanly
  const html = assembleFrontendHtml();
  assert.ok(html.includes('function getClientCryptoSymbolCounts()'));
  assert.ok(html.includes('id="detailSourceMeta"'));
  assert.ok(html.includes('منبع قیمت'));
  assert.ok(html.includes('آخرین داده واقعی'));
  assert.ok(html.includes('دقت نمونه‌برداری'));
  assert.ok(html.includes('وضعیت داده'));
});

test('filterIsolatedHistorySpikes removes single-point glitch while preserving real drops/rallies, and splitHistoryGapSegments breaks genuine gaps', async () => {
  const { filterIsolatedHistorySpikes, splitHistoryGapSegments } = await import('./src/modules/market-core.js');
  const t0 = 1700000000;

  // Single-tick outlier glitch (100 -> 145 -> 101): neighbors within 1%, middle spikes +44% -> removed
  const withSpike = [
    [t0, 100],
    [t0 + 300, 101],
    [t0 + 600, 145],
    [t0 + 900, 101.5],
    [t0 + 1200, 102]
  ];
  const cleaned = filterIsolatedHistorySpikes(withSpike, true);
  assert.deepEqual(cleaned.map(p => p[1]), [100, 101, 101.5, 102]);

  // Genuine crash/trend (100 -> 70 -> 68): neighbors differ widely (32%), NOT removed
  const genuineCrash = [
    [t0, 100],
    [t0 + 300, 70],
    [t0 + 600, 68]
  ];
  assert.deepEqual(filterIsolatedHistorySpikes(genuineCrash, false).map(p => p[1]), [100, 70, 68]);

  // Gap segmentation breaks across real outage gap (>7200s for 1D crypto) while keeping domestic overnight closure connected
  const gapped = [
    [t0, 100],
    [t0 + 300, 101],
    [t0 + 10800, 105],
    [t0 + 11100, 106]
  ];
  const segs = splitHistoryGapSegments(gapped, '1D', false);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].length, 2);
  assert.equal(segs[1].length, 2);
  assert.equal(splitHistoryGapSegments(gapped, '1D', true).length, 1);
  assert.equal(splitHistoryGapSegments([[t0, 100], [t0 + 80000, 105]], '1D', true).length, 2);
});

test('pruneStaleCryptoItems drops delisted/stale crypto coins on healthy feed while preserving on failed/partial feed', async () => {
  const { pruneStaleCryptoItems } = await import('./src/modules/market-core.js');
  const sampleItems = {
    usd: { price: 89000, kind: 'domestic' },
    usdt: { price: 90000, kind: 'domestic' },
    btc: { price: 95000, kind: 'crypto' },
    eth: { price: 3200, kind: 'crypto' },
    deadcoin: { price: 0.4, kind: 'crypto' }
  };
  const smallFeed = new Set(['btc', 'eth']);
  assert.equal(pruneStaleCryptoItems(sampleItems, smallFeed), 0);
  assert.ok(sampleItems.deadcoin, 'Partial feed must not prune snapshot items');

  const fullFreshIds = new Set(Array.from({ length: 18 }, (_, idx) => idx === 0 ? 'btc' : idx === 1 ? 'eth' : `coin${idx}`));
  const pruned = pruneStaleCryptoItems(sampleItems, fullFreshIds);
  assert.equal(pruned, 1);
  assert.equal(sampleItems.deadcoin, undefined);
  assert.ok(sampleItems.btc && sampleItems.eth && sampleItems.usd && sampleItems.usdt);
});

test('POST /api/admin/clear-cache clears KV, D1 kv, edge cache, and isolate memory while preserving user accounts and price_history_v2', async () => {
  __resetWorkerStateForTests();
  const now = Math.floor(Date.now() / 1000);
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);

  const kvStore = new Map([
    [KV_SNAPSHOT_KEY, '{"ts":1,"items":{}}'],
    ['hist_cache:usdt:1D', '{"points":[]}'],
    ['backup:asset_transfer:keep', '{"keep":true}']
  ]);
  const deletedKvKeys = [];
  const mockKv = {
    async get(k, opts) {
      const raw = kvStore.get(k);
      return raw && opts?.type === 'json' ? JSON.parse(raw) : raw;
    },
    async put(k, v) { kvStore.set(k, v); },
    async delete(k) { deletedKvKeys.push(k); kvStore.delete(k); }
  };

  db.prepare('INSERT INTO kv(k,v,updated_at) VALUES(?,?,?)').run('prices', '{"items":{}}', now);
  db.prepare('INSERT INTO kv(k,v,updated_at) VALUES(?,?,?)').run('backup:keep_me', '{"ok":1}', now);
  db.prepare('INSERT INTO price_history_v2(asset_id,t,price) VALUES(?,?,?)').run('usd', now - 600, 89000);

  const ownerEmail = 'owner-clear@example.com';
  const env = {
    DB,
    PRICES_KV: mockKv,
    ADMIN_EMAIL: ownerEmail,
    ADMIN_PASSWORD: 'OwnerClearPass!123',
    AUTH_SECRET: 'test-auth-secret-key-minimum-32-chars!!'
  };
  const ownerPassHash = await hashPassword('OwnerClearPass!123', env);
  db.prepare('INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?)').run('u_clear', ownerEmail, 'Owner', ownerPassHash, now - 100);

  const callApi = (path, { method = 'GET', body, token } = {}) =>
    worker.fetch(
      new Request(`https://darayi.example${path}`, {
        method,
        headers: {
          origin: 'https://darayi.example',
          ...(body ? { 'content-type': 'application/json' } : {}),
          'x-requested-with': 'XMLHttpRequest',
          ...(token ? { authorization: `Bearer ${token}` } : {})
        },
        ...(body ? { body: JSON.stringify(body) } : {})
      }),
      env
    );

  const login = await (await callApi('/api/auth/login', { method: 'POST', body: { email: ownerEmail, password: 'OwnerClearPass!123' } })).json();
  const clearRes = await callApi('/api/admin/clear-cache', { method: 'POST', token: login.token });
  assert.equal(clearRes.status, 200);
  const clearBody = await clearRes.json();
  assert.equal(clearBody.ok, true);

  assert.equal(kvStore.has(KV_SNAPSHOT_KEY), false);
  assert.equal(kvStore.has('hist_cache:usdt:1D'), false);
  assert.equal(kvStore.has('backup:asset_transfer:keep'), true);
  assert.equal(db.prepare("SELECT k FROM kv WHERE k='prices'").get(), undefined);
  assert.equal(db.prepare("SELECT k FROM kv WHERE k='backup:keep_me'").get().k, 'backup:keep_me');
  assert.equal(db.prepare('SELECT price FROM price_history_v2 WHERE asset_id=?').get('usd').price, 89000);
});

test('All local crypto logos, 39 fiat SVG flags, and PWA manifest maskable paths exist cleanly without missing files', () => {
  const iconsIndex = JSON.parse(fs.readFileSync(new URL('./public/logos/icons.json', import.meta.url), 'utf8'));
  const iconKeys = Object.keys(iconsIndex);
  assert.ok(iconKeys.length >= 2000, `Expected >=2000 local crypto logos, found ${iconKeys.length}`);
  for (const sym of ['btc', 'eth', 'usdt', 'sol', 'xrp', 'doge', 'pepe', 'ton']) {
    const rel = iconsIndex[sym];
    assert.ok(rel && fs.existsSync(new URL(`./public${rel}`, import.meta.url)), `Missing critical local logo for ${sym}`);
  }

  const expectedFlags = ['ae','af','am','au','az','bh','br','ca','ch','cn','dk','eu','gb','ge','hk','in','iq','ir','jp','kg','kr','kw','kz','my','no','nz','om','pk','qa','ru','sa','se','sg','th','tj','tm','tr','us','uz'];
  assert.equal(expectedFlags.length, 39);
  for (const code of expectedFlags) {
    const p = new URL(`./public/logos/flags/${code}.svg`, import.meta.url);
    assert.ok(fs.existsSync(p) && fs.statSync(p).size > 80, `Missing or empty flag SVG: ${code}.svg`);
  }

  const pubManifest = JSON.parse(fs.readFileSync(new URL('./public/manifest.webmanifest', import.meta.url), 'utf8'));
  const pubMaskable = pubManifest.icons.find(ic => String(ic.purpose || '').includes('maskable'));
  const workerStaticSrc = fs.readFileSync(new URL('./src/worker/routes/static.js', import.meta.url), 'utf8');
  assert.equal(pubMaskable.src, '/icons/icon-maskable-512.png');
  assert.ok(workerStaticSrc.includes("src: '/icons/icon-maskable-512.png'"));
  assert.ok(fs.existsSync(new URL('./public/icons/icon-maskable-512.png', import.meta.url)));

  // Verify index.html keeps exact 6 inline executable <script> blocks (+1 JSON-LD schema block) and zero inline on*= handlers
  const html = assembleFrontendHtml();
  const inlineBodies = extractInlineScriptBodies(html);
  assert.equal(inlineBodies.length, 6, `Expected 6 executable inline <script> blocks in src/index.html for CSP parity, got ${inlineBodies.length}`);
  const scriptMatches = html.match(/<script\b[^>]*>/gi) || [];
  assert.equal(scriptMatches.length, 7, `Expected 7 total <script> tags (6 inline + 1 JSON-LD) in src/index.html, got ${scriptMatches.length}`);
  assert.equal(/\bon(?:error|submit|click|load|change|input)\s*=\s*["']/.test(html), false, 'Inline on*= attribute violates strict CSP');
});

test('Admin API feed priority changes persist across isolates, control upstream fetch order, and report timerLimited vs real pingMs', async () => {
  __resetWorkerStateForTests();
  const now = Math.floor(Date.now() / 1000);
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);

  const adminEmail = 'feed-admin@example.com';
  const env = {
    DB,
    ADMIN_EMAIL: adminEmail,
    ADMIN_PASSWORD: 'FeedAdminPass!123',
    AUTH_SECRET: 'test-auth-secret-key-minimum-32-chars!!'
  };
  const passHash = await hashPassword('FeedAdminPass!123', env);
  db.prepare('INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?)')
    .run('u_feed_adm', adminEmail, 'FeedAdmin', passHash, now - 100);

  const callApi = (path, { method = 'GET', body, token } = {}) =>
    worker.fetch(
      new Request(`https://darayi.example${path}`, {
        method,
        headers: {
          origin: 'https://darayi.example',
          ...(body ? { 'content-type': 'application/json' } : {}),
          'x-requested-with': 'XMLHttpRequest',
          ...(token ? { authorization: `Bearer ${token}` } : {})
        },
        ...(body ? { body: JSON.stringify(body) } : {})
      }),
      env
    );

  const login = await (await callApi('/api/auth/login', {
    method: 'POST',
    body: { email: adminEmail, password: 'FeedAdminPass!123' }
  })).json();
  assert.ok(login.token);

  // Move f_okx up twice so it sits ahead of f_kucoin in crypto priority
  let r1 = await (await callApi('/api/admin/feeds/f_okx/move-up', { method: 'POST', token: login.token })).json();
  assert.equal(r1.ok, true);
  r1 = await (await callApi('/api/admin/feeds/f_okx/move-up', { method: 'POST', token: login.token })).json();
  assert.equal(r1.ok, true);

  // Move f_bonbast above f_nerkhara in domestic priority
  const bonbastIdx = r1.feeds.findIndex(f => f.id === 'f_bonbast');
  const nerkharaIdx = r1.feeds.findIndex(f => f.id === 'f_nerkhara');
  assert.ok(bonbastIdx > nerkharaIdx);
  for (let s = bonbastIdx; s > nerkharaIdx; s--) {
    await callApi('/api/admin/feeds/f_bonbast/move-up', { method: 'POST', token: login.token });
  }

  // Simulate cold worker isolate reading persisted system_feeds from D1
  __resetWorkerStateForTests();
  const afterCold = await (await callApi('/api/admin/feeds', { token: login.token })).json();
  const okxRank = afterCold.feeds.findIndex(f => f.id === 'f_okx');
  const kucoinRank = afterCold.feeds.findIndex(f => f.id === 'f_kucoin');
  const bonRank = afterCold.feeds.findIndex(f => f.id === 'f_bonbast');
  const nerkhRank = afterCold.feeds.findIndex(f => f.id === 'f_nerkhara');
  assert.ok(okxRank < kucoinRank, `Expected OKX (${okxRank}) ahead of KuCoin (${kucoinRank}) after D1 reload`);
  assert.ok(bonRank < nerkhRank, `Expected Bonbast (${bonRank}) ahead of NerkhAra (${nerkhRank}) after D1 reload`);

  // Verify refreshPrices consults OKX first (succeeds without hitting KuCoin) and prefers Bonbast over NerkhAra for USD when Bonbast has higher admin priority
  const calledUrls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const u = typeof input === 'string' ? input : input?.url || '';
    calledUrls.push(u);
    if (u.includes('nerkhara.com')) {
      const iso = new Date(now * 1000).toISOString();
      return new Response(JSON.stringify({
        stale: false,
        generated_utc: iso,
        items: [
          { id: 'usd', price: 85000, unit: 'IRT', updated_utc: iso },
          { id: 'eur', price: 92000, unit: 'IRT', updated_utc: iso }
        ]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('bonbast.com/json')) {
      return new Response(JSON.stringify({ usd1: 89100, eur1: 96000, gbp1: 112000, try1: 2550 }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (u.includes('bonbast.com')) {
      return new Response('<script>var param = "mock_bonbast_param";</script>', {
        status: 200,
        headers: { 'content-type': 'text/html' }
      });
    }
    if (u.includes('okx.com/api/v5/market/tickers')) {
      const data = Array.from({ length: 16 }, (_, i) => ({
        instId: i === 0 ? 'BTC-USDT' : `OKX${i}-USDT`,
        last: String(93000 + i),
        open24h: String(92000 + i),
        volCcy24h: '1200000'
      }));
      return new Response(JSON.stringify({ code: '0', data }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    const refRes = await refreshPrices(env, true, true, null, { fromCron: true });
    assert.equal(refRes.items.btc.price, 93000);
    assert.equal(refRes.items.btc.src, 'okx');
    assert.ok(calledUrls.some(u => u.includes('okx.com')), 'Expected OKX to be fetched first');
    assert.equal(calledUrls.some(u => u.includes('kucoin.com')), false, 'KuCoin should not be called when higher-priority OKX succeeds');
    assert.ok(calledUrls.some(u => u.includes('bonbast.com')), 'Expected Bonbast to be queried');
    assert.equal(refRes.items.usd.src, 'bonbast', 'Expected USD to use Bonbast price when Bonbast is prioritized above NerkhAra');
    assert.equal(refRes.items.usd.price, 89100);

    // Ping test with simulated real delay (>0ms) reports accurate pingMs and saves it
    const origPerfNow = performance.now;
    let fakeNow = 1000;
    performance.now = () => fakeNow;
    globalThis.fetch = async () => {
      fakeNow += 42;
      return new Response('{"code":"0"}', { status: 200 });
    };
    const realPingRes = await (await callApi('/api/admin/feeds/f_okx/test', { method: 'POST', token: login.token })).json();
    assert.equal(realPingRes.ok, true);
    assert.equal(realPingRes.pingMs, 42);
    assert.equal(realPingRes.timerLimited, false);

    // Ping test when runtime freezes clock (0ms delta) returns pingMs: null & timerLimited: true (never fake 1 ms!)
    globalThis.fetch = async () => new Response('{"code":"0"}', { status: 200 });
    const zeroPingRes = await (await callApi('/api/admin/feeds/f_okx/test', { method: 'POST', token: login.token })).json();
    assert.equal(zeroPingRes.ok, true);
    assert.equal(zeroPingRes.pingMs, null);
    assert.equal(zeroPingRes.timerLimited, true);
    performance.now = origPerfNow;
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Portfolio gray pre-purchase chart split, clean converter naming, centered #editFeatured icon, and scroll preload are properly wired', () => {
  const html = assembleFrontendHtml();

  // 1. Centered 3-dot SVG icon for #editFeatured
  assert.match(html, /<button class="icon-btn" id="editFeatured"[^>]*><svg[^>]*viewBox="0 0 24 24"/);
  assert.doesNotMatch(html, /id="editFeatured"[^>]*>⋮<\/button>/);

  // 2. Converter uses clean displayName and does NOT append targetUnit twice inside #convValue
  assert.ok(html.includes('function convDisplayName('));
  assert.ok(html.includes('valEl.textContent = formatEnPrice(targetVal, isDomesticTarget ? 0 : undefined);'));
  assert.doesNotMatch(html, /valEl\.textContent\s*=\s*formatEnPrice\([^)]+\)\s*\+\s*' '\s*\+\s*targetUnit/);

  // 3. Portfolio chart defines positionsAtTimeStrict, splitTs pre/post separation, and renders gray + colored SVG phases
  assert.ok(html.includes('function positionsAtTimeStrict('));
  assert.ok(html.includes('data-chart-phase="pre"'));
  assert.ok(html.includes('data-chart-phase="post"'));
  assert.ok(html.includes('#94a3b8'));

  // 4. Preloaded central /api/sparks storefront + ahead-of-scroll icon preloading (zero scroll-time /api/history fetches)
  assert.ok(html.includes("api('/api/sparks'"), 'Expected frontend to load pre-computed server sparklines from /api/sparks');
  assert.ok(html.includes('r.top < vh + 950'), 'Expected ahead-of-scroll icon preloading range');
  assert.equal(html.includes('sparkObserver'), false, 'Scroll IntersectionObserver must NOT lazy-fetch sparklines');
  assert.equal(html.includes('drainSparks'), false, 'Incremental scroll spark queue drainSparks must be removed');
});

test('IQD fractional history precision, chartGeometry vertical scaling on 177-178 (0.56%), and dynamic isDomestic detection work accurately', async () => {
  __resetWorkerStateForTests();

  // 1. Decimal precision helper preserves fractional domestic rates without IEEE noise
  assert.equal(preservePricePrecision(177.25), 177.25);
  assert.equal(preservePricePrecision(1774 / 10), 177.4);
  assert.equal(preservePricePrecision(89500), 89500);

  // 2. recordD1DomesticHistory & /api/history preserve decimal prices in D1 without rewriting existing rows
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);
  const now = Math.floor(Date.now() / 1000);
  const legacyTs = now - 85000;
  const ts1 = now - 7200;
  const ts2 = now - 3600;

  // Seed legacy row — must never be altered or rewritten
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price) VALUES (?, ?, ?)').run('iqd', legacyTs, 177);

  const kvStore = new Map();
  const mockKv = {
    async get(k, opts) {
      const raw = kvStore.get(k);
      return raw && opts?.type === 'json' ? JSON.parse(raw) : raw;
    },
    async put(k, v) {
      kvStore.set(k, typeof v === 'string' ? v : JSON.stringify(v));
    }
  };

  const env = { DB, PRICES_KV: mockKv };
  await recordD1DomesticHistory(env, {
    iqd: { price: 177.25, unit: 'IRT', kind: 'domestic', t: ts1, sourceTimestamp: ts1, receivedAt: ts1 }
  }, ts1, true);
  await recordD1DomesticHistory(env, {
    iqd: { price: 177.8, unit: 'IRT', kind: 'domestic', t: ts2, sourceTimestamp: ts2, receivedAt: ts2 }
  }, ts2, true);

  const d1Rows = db.prepare('SELECT t, price FROM price_history_v2 WHERE asset_id = ? ORDER BY t ASC').all('iqd');
  assert.equal(d1Rows.length, 3);
  assert.deepEqual(d1Rows.map(r => [r.t, r.price]), [
    [legacyTs, 177],
    [ts1, 177.25],
    [ts2, 177.8]
  ]);

  kvStore.set(KV_SNAPSHOT_KEY, JSON.stringify({
    version: 1,
    updatedAt: ts2,
    checkedAt: now - 5,
    items: {
      iqd: { price: 177.8, unit: 'IRT', kind: 'domestic', sym: 'IQD', name: 'دینار عراق', src: 'bonbast', t: ts2, sourceTimestamp: ts2, receivedAt: now - 5 }
    },
    feeds: {}
  }));

  const histRes = await history(env, new URL('https://darayi.example/api/history?id=iqd&range=1D'), { waitUntil() {} });
  const histJson = await histRes.json();
  assert.equal(histRes.status, 200);
  assert.equal(histJson.isDomestic, true);
  assert.deepEqual(histJson.points, [
    [legacyTs, 177],
    [ts1, 177.25],
    [ts2, 177.8]
  ]);

  // 3. Evaluate actual chart functions from src/index.html for IQD 177 & 178 (0.56% move)
  const html = assembleFrontendHtml();
  assert.doesNotMatch(html, /paintChart\(box,\s*pts,\s*chartColor,\s*valFormatter,\s*\{\s*isDaily:\s*res\.isDaily,\s*range:\s*res\.apiRange \|\| range,\s*isDomestic:\s*false/);
  assert.ok(
    html.includes('paintChart(box,pts,chartColor,(n,dec)=>quote(a,n,dec),{') &&
    html.includes('isDaily:isDailyTooltip') &&
    html.includes('isDomestic') &&
    html.includes('rangeStartTs') &&
    html.includes('rangeEndTs:anchorEndTs')
  );

  const fnStart = html.indexOf('function isDomesticMarketAsset(');
  const fnEnd = html.indexOf('function paintChart(');
  assert.ok(fnStart > 0 && fnEnd > fnStart);
  const fmtStart = html.indexOf('function countDecimals(');
  const fmtEnd = html.indexOf('function quoteUnit(');
  assert.ok(fmtStart > 0 && fmtEnd > fmtStart);

  let seq = 0;
  const ctx = {
    Number, Math, Array, Boolean, Infinity,
    uid: () => String(++seq),
    histories: new Map(),
    asset: (id) => id === 'iqd' ? { id: 'iqd', cat: 'currency', currency: 'IRT' } : { id, cat: 'crypto', currency: 'USDT' },
    withCurrent: (p) => p,
    escapeHtml: (s) => String(s),
    document: { querySelectorAll: () => [] }
  };
  vm.createContext(ctx);
  vm.runInContext(html.slice(fmtStart, fmtEnd) + '\n' + html.slice(fnStart, fnEnd), ctx);

  // Flat price (0% move) stays strictly horizontal line
  const flatGeom = ctx.chartGeometry([[now - 3600, 177], [now - 1800, 177], [now, 177]]);
  assert.equal(Math.max(...flatGeom.map(p => p[1])) - Math.min(...flatGeom.map(p => p[1])), 0);

  // Restored original chartGeometry & sparkline scaling map [min..max] cleanly across active height without artificial flattening or extra grid/y-label overlays
  const iqdPts = [
    [now - 3600 * 4, 177],
    [now - 3600 * 3, 178],
    [now - 3600 * 2, 177],
    [now - 3600 * 1, 178]
  ];
  const geomIqd = ctx.chartGeometry(iqdPts);
  const ysIqd = geomIqd.map(pt => pt[1]);
  assert.equal(Math.max(...ysIqd) - Math.min(...ysIqd), 140);
  const rawPct = ((178 - 177) / 177) * 100;
  assert.ok(Math.abs(rawPct - 0.56497) < 0.001);

  const detailSvg = ctx.chartSVG(iqdPts, '#10b981', true, false, '1D', true);
  assert.equal(detailSvg.includes('class="chart-grid"'), false);
  assert.equal(detailSvg.includes('class="chart-baseline"'), false);

  const sparkSvg = ctx.chartSVG(iqdPts, '#10b981', true, true, '1D', true);
  const pathMatch = /<path d="M([^"]+)" fill="none"/.exec(sparkSvg);
  assert.ok(pathMatch, 'Expected sparkline stroke path in SVG');
  const sparkYs = Array.from(pathMatch[1].matchAll(/(?:^|[\sL])(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)(?=$|\s+[LC])/g), m => Number(m[2])).filter(Number.isFinite);
  assert.equal(Math.max(...sparkYs) - Math.min(...sparkYs), 34);

  // Unsorted / duplicate / invalid points are normalized deterministically
  const messyNorm = ctx.normalizeChartPoints([[now - 100, 178], [now - 200, 177], [now - 100, 177.6], [now - 50, -5], [now - 30, NaN]]);
  assert.deepEqual(Array.from(messyNorm, p => [p[0], p[1]]), [[now - 200, 177], [now - 100, 177.6]]);

  // Asset-type detection & gap thresholds
  assert.equal(ctx.isDomesticMarketAsset({ id: 'iqd', cat: 'currency', currency: 'IRT' }), true);
  assert.equal(ctx.isDomesticMarketAsset({ id: 'gold18', cat: 'gold', currency: 'IRT' }), true);
  assert.equal(ctx.isDomesticMarketAsset({ id: 'btc', cat: 'crypto', currency: 'USDT' }), false);
  assert.equal(ctx.isDomesticMarketAsset({ id: 'usdt', cat: 'crypto', currency: 'IRT' }, { isDomestic: true }), false);
  assert.equal(ctx.isDomesticMarketAsset({ id: 'custom', cat: 'crypto' }, { isDomestic: true }), true);
  // 14h overnight Tehran gap stays connected for domestic (18h threshold), splits for crypto (2h threshold)
  const overnightPts = [[now - 15 * 3600, 177], [now - 14 * 3600, 177.2], [now, 177.8]];
  assert.equal(ctx.splitClientChartGapSegments(overnightPts, '1D', true).length, 1);
  assert.equal(ctx.splitClientChartGapSegments(overnightPts, '1D', false).length, 2);

  // Format helper preserves exact decimals when dec is passed (Tooltip) while rounding when maxDec=0 (Card display)
  assert.equal(ctx.formatEnPrice(177.45, 2), '177.45');
  assert.equal(ctx.formatEnPrice(177, 2), '177');
  assert.equal(ctx.formatEnPrice(177.45, 0), '177');
});

test('Logo system: cached symbol counts, lazy-by-default 30x30 icons, progressive pickers, SWR cache headers, and <=50KB crypto logos', () => {
  const html = assembleFrontendHtml();
  const headersTxt = fs.readFileSync(new URL('./public/_headers', import.meta.url), 'utf8');
  const serverTxt = fs.readFileSync(new URL('./src/preview/routes/static.ts', import.meta.url), 'utf8');

  // 1. /logos/* headers use stale-while-revalidate (no immutable on mutable filenames)
  assert.match(headersTxt, /\/logos\/\*\r?\n\s+Cache-Control:\s*public,\s*max-age=86400,\s*stale-while-revalidate=604800/);
  assert.doesNotMatch(headersTxt, /\/logos\/\*\r?\n[^\n]*immutable/);
  assert.equal(serverTxt.includes("'/logos'") && serverTxt.includes('immutable: true'), false);
  assert.ok(serverTxt.includes('public, max-age=86400, stale-while-revalidate=604800'));

  // 2. All files in public/logos/crypto are <= 50KB and have valid magic bytes matching extension
  const cryptoDir = new URL('./public/logos/crypto/', import.meta.url);
  for (const name of fs.readdirSync(cryptoDir)) {
    const p = new URL(name, cryptoDir);
    const stat = fs.statSync(p);
    assert.ok(stat.size <= 50 * 1024, `Crypto logo exceeds 50KB budget: ${name} (${stat.size} bytes)`);
    const buf = fs.readFileSync(p);
    const ext = name.split('.').pop().toLowerCase();
    if (ext === 'png') {
      assert.ok(buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47, `Invalid PNG magic bytes: ${name}`);
    } else if (ext === 'jpg') {
      assert.ok(buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF, `Invalid JPG magic bytes: ${name}`);
    }
  }

  // 3. Extract icon helper + converter + picker code cleanly and verify via VM
  const iconSliceStart = html.indexOf('function normalizeClientCryptoIconName(');
  const iconSliceEnd = html.indexOf('const AUTH_TOKEN_KEY=');
  assert.ok(iconSliceStart > 0 && iconSliceEnd > iconSliceStart);

  const convStart = html.indexOf('function convDisplayName(');
  const convEnd = html.indexOf('function calculateConversion(');
  assert.ok(convStart > 0 && convEnd > convStart);

  const pickerStart = html.indexOf('function renderAssetPickerRow(');
  const pickerEnd = html.indexOf('function buyForm(');
  assert.ok(pickerStart > 0 && pickerEnd > pickerStart);

  const syntheticAssets = [
    { id: 'usd', name: 'دلار آمریکا', symbol: 'USD', cat: 'currency', price: 90000, currency: 'IRT' },
    { id: 'gold18', name: 'طلای ۱۸ عیار', symbol: 'GOLD18', cat: 'gold', price: 6500000, currency: 'IRT' },
    ...Array.from({ length: 140 }, (_, i) => ({
      id: i === 130 ? 'doge' : `coin${i}`,
      name: i === 130 ? 'دوج کوین' : `Coin ${i}`,
      en: i === 130 ? 'Dogecoin' : `Coin ${i}`,
      symbol: i === 130 ? 'DOGE' : `C${i}`,
      cat: 'crypto',
      price: 1 + i,
      currency: 'USDT',
      vol: 100000 - i
    }))
  ];

  const sandbox = {
    window: {},
    document: { querySelectorAll: () => [] },
    LOCAL_CRYPTO_ICONS: { btc: '/logos/crypto/btc.png', doge: '/logos/crypto/doge.png', coin0: '/logos/crypto/btc.png' },
    ARZ_DIGITAL_ICONS: {},
    cryptoIcons: { btc: '/logos/crypto/btc.png', doge: '/logos/crypto/doge.png', coin0: '/logos/crypto/btc.png' },
    LOCAL_FLAG_CODES: new Set(['us', 'ir', 'tr', 'gb']),
    REAL_X_CRYPTOS_CLIENT: new Set(['xrp']),
    PORTFOLIO_UNIT_NAMES: {},
    FA_COIN: {},
    assets: syntheticAssets,
    state: { featured: ['usd', 'gold18'] },
    fd: null,
    fmt: new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }),
    pct: new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
    escapeHtml: (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    safeImgUrl: (u) => (/^https:\/\//i.test(String(u || '')) || String(u || '').startsWith('/')) ? String(u) : '',
    safeColor: (c, def = '#7357ff') => String(c || def),
    getBadgeColors: () => ['#3b82f6', '#1d4ed8'],
    assetTitles: (a) => ({ title: a.symbol || a.name, sub: a.name, isCrypto: a.cat === 'crypto' }),
    getCryptoFullName: (a) => a.en || a.name || '',
    cleanDisplayName: (_s, n) => n,
    normFa: (s) => String(s || '').toLowerCase().replace(/\s+/g, ''),
    sortAssetsStandard: (arr) => arr.slice(),
    quote: () => '100',
    spark: () => '',
    isAdminUser: () => false,
    quality: () => 'live',
    $: () => null,
    $$: () => [],
    openModal: () => {},
    closeModal: () => {},
    toast: () => {},
    persist: () => {},
    Set, Map, Array, String, Number, Object, Boolean, Math
  };
  sandbox.window.cryptoIcons = sandbox.cryptoIcons;
  vm.createContext(sandbox);

  const prefix = html.slice(iconSliceStart, iconSliceEnd)
    + '\n' + html.slice(convStart, convEnd)
    + '\n' + html.slice(pickerStart, pickerEnd);
  vm.runInContext(prefix, sandbox);

  // A. Cached symbol counts memoize across calls and recompute when assets change
  const c1 = sandbox.getClientCryptoSymbolCounts();
  const c2 = sandbox.getClientCryptoSymbolCounts();
  assert.equal(c1, c2, 'Expected memoized object identity while assets array unchanged');
  assert.equal(c1.doge, 1);

  sandbox.assets.push({ id: 'doge2', name: 'Fake Doge', symbol: 'DOGE', cat: 'crypto', price: 0.1, currency: 'USDT' });
  const c3 = sandbox.getClientCryptoSymbolCounts();
  assert.notEqual(c3, c1, 'Expected recomputation when assets length changes');
  assert.equal(c3.doge, 2);

  // B. assetIcon defaults to loading="lazy" + width="30" height="30" + decoding="async", and supports eager override
  const lazyCryptoImg = sandbox.assetIcon({ id: 'doge', symbol: 'DOGE', name: 'Dogecoin', cat: 'crypto' });
  assert.ok(lazyCryptoImg.includes('loading="lazy"'));
  assert.ok(lazyCryptoImg.includes('width="30" height="30"'));
  assert.ok(lazyCryptoImg.includes('decoding="async"'));
  const eagerFlagImg = sandbox.assetIcon({ id: 'usd', symbol: 'USD', name: 'دلار', cat: 'currency' }, { loading: 'eager' });
  assert.ok(eagerFlagImg.includes('loading="eager"'));
  assert.ok(eagerFlagImg.includes('width="30" height="30"'));

  // C. Converter uses getCountryFlag cleanly for toman/rial with width/height/loading
  const tomanData = sandbox.convAssetData('toman');
  assert.ok(tomanData.iconHtml.includes('/logos/flags/ir.svg'));
  assert.ok(tomanData.iconHtml.includes('width="30" height="30"'));
  assert.ok(tomanData.iconHtml.includes('loading="lazy"'));

  // D. assetPicker renders only initial batch (<= 61 rows) while still including deep selected item beyond index 60
  const pickerHtml = sandbox.assetPicker('doge', 'alertAsset');
  const renderedButtons = (pickerHtml.match(/data-pick-asset=/g) || []).length;
  assert.equal(renderedButtons, 61, `Expected 60 batch items + 1 deep selected item, got ${renderedButtons}`);
  assert.ok(pickerHtml.includes('aria-checked="true" data-pick-asset="doge"'));
  assert.equal(pickerHtml.includes('loading="eager"'), false, 'Picker rows must never use eager image loading');
});

test('security audit regressions: suspended user cannot bypass lock via password reset, and pre-selected secondary admin can verify registration when registrations are closed', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);

  const env = {
    DB,
    ADMIN_EMAIL: 'chief@example.com',
    ADMIN_PASSWORD: 'ChiefMasterPassword!1',
    AUTH_SECRET: 'test-auth-secret-key-minimum-32-chars!!'
  };

  const callApi = (path, { method = 'GET', body, token } = {}) =>
    worker.fetch(
      new Request(`https://darayi.example${path}`, {
        method,
        headers: {
          origin: 'https://darayi.example',
          ...(body ? { 'content-type': 'application/json' } : {}),
          'x-requested-with': 'XMLHttpRequest',
          ...(token ? { authorization: `Bearer ${token}` } : {})
        },
        ...(body ? { body: JSON.stringify(body) } : {})
      }),
      env
    );

  const chiefLogin = await (await callApi('/api/auth/login', {
    method: 'POST',
    body: { email: 'chief@example.com', password: 'ChiefMasterPassword!1' }
  })).json();
  assert.equal(chiefLogin.user.isPrimaryAdmin, true);

  // 1. Create a normal user and then suspend them
  const addRes = await callApi('/api/admin/users/add', {
    method: 'POST',
    token: chiefLogin.token,
    body: { email: 'locked@example.com', name: 'Locked User', password: 'InitialPassword!1', role: 'user' }
  });
  assert.equal(addRes.status, 200);
  const lockedUser = (await addRes.json()).user;

  const suspRes = await callApi(`/api/admin/users/${encodeURIComponent(lockedUser.id)}/toggle`, {
    method: 'POST',
    token: chiefLogin.token,
    body: { status: 'suspended' }
  });
  assert.equal(suspRes.status, 200);

  // 1a. reset/start must silently return ok:true WITHOUT creating an OTP row for suspended user
  const rsRes = await callApi('/api/auth/reset/start', { method: 'POST', body: { email: 'locked@example.com' } });
  assert.equal(rsRes.status, 200);
  const otpCount = db.prepare("SELECT COUNT(*) AS c FROM otp_codes WHERE email='locked@example.com'").get().c;
  assert.equal(otpCount, 0, 'Suspended user must not receive reset OTP');

  const sha256B64u = async (val) => {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(val)));
    return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };

  // 1b. Even if a resetToken existed before suspension, reset/finish MUST reject with 403 and NOT issue a session
  const rawToken = 'preexisting_reset_token_123456';
  const tokenHash = await sha256B64u(rawToken);
  const nowSec = Math.floor(Date.now() / 1000);
  db.prepare("INSERT INTO otp_codes(email,purpose,code_hash,expires_at,created_at) VALUES('locked@example.com','reset_ok',?,?,?)").run(tokenHash, nowSec + 600, nowSec);

  const rfRes = await callApi('/api/auth/reset/finish', {
    method: 'POST',
    body: { email: 'locked@example.com', resetToken: rawToken, password: 'NewAttemptedPassword!2' }
  });
  assert.equal(rfRes.status, 403, 'Suspended user must be blocked at reset/finish');
  assert.equal(rfRes.headers.get('set-cookie'), null, 'Suspended user must never receive a session cookie');

  // 2. Disable public registrations, pre-select a secondary admin, and verify they can complete register/verify while regular users get 403
  const settingsRes = await callApi('/api/admin/settings', {
    method: 'POST',
    token: chiefLogin.token,
    body: { allowNewRegistrations: false }
  });
  assert.equal(settingsRes.status, 200);

  const preSelRes = await callApi('/api/admin/users/add', {
    method: 'POST',
    token: chiefLogin.token,
    body: { email: 'vip.admin@example.com', role: 'admin' }
  });
  assert.equal(preSelRes.status, 200);

  // Regular user must get 403 at register/verify when registrations are disabled
  const regUserRes = await callApi('/api/auth/register/verify', {
    method: 'POST',
    body: { email: 'random.user@example.com', code: '123456' }
  });
  assert.equal(regUserRes.status, 403);

  // Pre-selected secondary admin passes the registration policy gate and completes register/verify
  const regCode = '654321';
  const hmacKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.AUTH_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sigBuf = await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(`vip.admin@example.com:register:${regCode}`));
  const regCodeHash = Buffer.from(sigBuf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  db.prepare("INSERT INTO otp_codes(email,purpose,code_hash,payload,expires_at,created_at) VALUES('vip.admin@example.com','register',?,?,?,?)").run(
    regCodeHash,
    JSON.stringify({ name: 'VIP Admin', hash: 'pbkdf2$100000$abcd$ef01' }),
    nowSec + 600,
    nowSec
  );

  const regAdminRes = await callApi('/api/auth/register/verify', {
    method: 'POST',
    body: { email: 'vip.admin@example.com', code: regCode }
  });
  assert.equal(regAdminRes.status, 200, 'Pre-selected secondary admin must complete register/verify even when registrations are closed');
  const regAdminBody = await regAdminRes.json();
  assert.equal(regAdminBody.user.isAdmin, true);
  assert.equal(regAdminBody.user.adminTier, 'secondary');
});

test('chart & UI audit regressions: overnight gap bridges, domestic 1D cache-skew grace, BiDi isolation, portfolio empty CTA, and admin feeds search focus preservation', () => {
  const html = assembleFrontendHtml();

  // Extract chart functions and validateDomesticArchivePoints
  const chartStart = html.indexOf('function normalizeChartPoints(');
  const chartEnd = html.indexOf('function paintChart(');
  const valStart = html.indexOf('function validateDomesticArchivePoints(');
  const valEnd = html.indexOf('function validateClientHistory(');
  assert.ok(chartStart > 0 && chartEnd > chartStart && valStart > 0 && valEnd > valStart);

  const ctx = { Math, Number, Array, isFinite, uid: () => 't1' };
  vm.createContext(ctx);
  vm.runInContext(html.slice(chartStart, chartEnd) + '\n' + html.slice(valStart, valEnd), ctx);

  // 1. Domestic 1D overnight closures stay continuous (no broken floating stumps and no dashed diagonal bridges)
  const baseTs = 1775000000;
  const gbpOvernight = [
    [baseTs, 351000],
    [baseTs + 19 * 3600, 355000],
    [baseTs + 19 * 3600 + 300, 355700]
  ];
  assert.equal(ctx.splitClientChartGapSegments(gbpOvernight, '1D', true).length, 1);

  const sparkSvg = ctx.chartSVG(gbpOvernight, '#16865b', true, true, '1D', true);
  assert.equal(sparkSvg.includes('data-chart-gap="1"'), false, 'Sparkline must not render artificial dashed gap bridges');
  assert.equal(sparkSvg.includes('stroke-dasharray'), false, 'Sparkline must render one clean continuous line');

  const detailSvg = ctx.chartSVG(gbpOvernight, '#16865b', true, false, '1D', true);
  assert.equal(detailSvg.includes('data-chart-gap="1"'), false, 'Detail chart must not render artificial dashed gap bridges');

  // 2. validateDomesticArchivePoints keeps server-cached 1D anchor up to 120s old while rejecting points strictly outside range (>120s)
  const now = 1775086400;
  const domesticPts = [
    [now - 86400 - 300, 340000], // 5m outside window -> must be rejected
    [now - 86400 - 45, 351000],  // 45s cached windowStart anchor -> must be preserved
    [now - 600, 355000],
    [now - 30, 355700]
  ];
  const validated = ctx.validateDomesticArchivePoints(domesticPts, '1D', now, 86400, 355700);
  assert.equal(validated.length, 3, 'Should keep 45s-cached anchor and drop 300s-old out-of-range point');
  assert.equal(validated[0][0], now - 86400 - 45);

  // 3. Converter x=y formula removed, zero arrows in percentages, Grid/List toggle in Home 3-dot picker, live USDT WS, and PWA dark safe-area
  assert.equal(html.includes('id="convFormula"'), false, 'Converter x=y formula must be removed');
  assert.equal(/[↗↘]/.test(html), false, 'UI must not use ↗/↘ arrows anywhere in percentage displays');
  assert.ok(html.includes('function fmtPctSign(val)'), 'fmtPctSign helper must exist');
  assert.ok(html.includes('id="featViewToggle"'), 'Home 3-dot modal must contain Grid/List view toggle');
  assert.ok(html.includes('data-home-view="grid"') && html.includes('data-home-view="list"'));
  assert.equal(html.includes('function startUsdtWebSocket()'), false, 'Client must NOT open direct exchange WebSockets');
  assert.equal(/wss:\/\/ws\.nobitex\.ir|wss:\/\/ws\.bitpin\.ir/.test(html), false, 'Client HTML must contain zero external exchange WebSocket URLs');
  assert.equal(/\/api\/prices['"]\s*\+\s*\(manual\?['"]\?refresh=1/.test(html), false, 'Client loadPrices must not append ?refresh=1');
  assert.ok(html.includes('body::after{content:\'\';position:fixed;left:0;right:0;bottom:0;height:env(safe-area-inset-bottom,0px);background:var(--bg)'));
  assert.ok(html.includes('<div style="margin-top:12px"><button class="btn btn-lime" data-open-buy="1">＋ ثبت خرید</button></div>'));
  assert.ok(html.includes('<tbody id="adminFeedsTableBody"></tbody>'));
  assert.ok(html.includes("$('#feedSearchInput')?.addEventListener('input', () => renderFeedsResults())"));

  // 4. Worker admin ping must NOT pass cache: 'no-store' (unsupported in Cloudflare Workers runtime -> causes خطا (۰))
  const workerAdminSrc = fs.readFileSync(new URL('./src/worker/routes/admin.js', import.meta.url), 'utf8');
  const pingStart = workerAdminSrc.indexOf("if (p.startsWith('/api/admin/feeds/') && p.endsWith('/test') && m === 'POST')");
  const pingEnd = workerAdminSrc.indexOf("if (p.startsWith('/api/admin/feeds/') && p.endsWith('/toggle') && m === 'POST')", pingStart);
  assert.ok(pingStart >= 0 && pingEnd > pingStart, 'Worker admin feed ping route must exist in src/worker/routes/admin.js');
  const pingSection = workerAdminSrc.slice(pingStart, pingEnd);
  assert.equal(/cache\s*:\s*['"]no-store['"]/.test(pingSection), false, 'Cloudflare Worker ping fetch must not use unsupported cache: no-store');
  assert.ok(pingSection.includes("redirect: 'manual'"), 'Worker ping must handle safe redirects manually');

  // 5. Source fiat SVG flags and Worker FLAG_SVGS handler contract (dist/worker.js output is verified in tests/build-contract.test.js)
  for (const code of ['us', 'eu', 'gb', 'tr', 'ir', 'ae', 'ca', 'iq']) {
    const flagSvgPath = new URL(`./public/logos/flags/${code}.svg`, import.meta.url);
    assert.ok(fs.existsSync(flagSvgPath), `public/logos/flags/${code}.svg must exist`);
    const flagSvg = fs.readFileSync(flagSvgPath, 'utf8').trim();
    assert.ok(flagSvg.startsWith('<svg'), `public/logos/flags/${code}.svg must contain valid SVG markup`);
  }
  const workerStaticSrc = fs.readFileSync(new URL('./src/worker/routes/static.js', import.meta.url), 'utf8');
  assert.ok(workerStaticSrc.includes("if (path.startsWith('/logos/flags/') && path.endsWith('.svg') && typeof FLAG_SVGS === 'object' && FLAG_SVGS)"), 'src/worker/routes/static.js must serve FLAG_SVGS for /logos/flags/*.svg');
  assert.ok(workerStaticSrc.includes("'content-type': 'image/svg+xml; charset=utf-8'"), 'src/worker/routes/static.js must serve fiat flags with image/svg+xml');
});

test('all fiat currency flags resolve strictly from local public/logos/flags/*.svg with offline LOCAL_FLAG_SVGS recovery and clean unknown fallback', () => {
  const html = assembleFrontendHtml();
  const wrangler = fs.readFileSync(new URL('./wrangler.toml', import.meta.url), 'utf8');

  // 1. wrangler.toml intercepts /logos/flags/* in Worker first and client has zero external circle-flags CDN dependency
  assert.ok(wrangler.includes('/logos/flags/*'), 'wrangler.toml run_worker_first must route /logos/flags/* via Worker first');
  assert.equal(html.includes('circle-flags@gh-pages'), false, 'Client must never fall back to external circle-flags CDN');
  assert.ok(html.includes('const LOCAL_FLAG_SVGS = '), 'src/index.html must embed LOCAL_FLAG_SVGS from public/logos/flags/*.svg');

  // 2. Evaluate flag resolution & error recovery inside VM
  const errStart = html.indexOf('window.handleFlagImgError=function(');
  const errEnd = html.indexOf("document.addEventListener('error',", errStart);
  const localIconsStart = html.indexOf('/* @LOCAL_ICONS_START */');
  const localIconsEnd = html.indexOf('/* @LOCAL_ICONS_END */') + '/* @LOCAL_ICONS_END */'.length;
  const flagStart = html.indexOf('const COUNTRY_FLAGS = {');
  const flagEnd = html.indexOf('function ticker(', flagStart);
  const badgeStart = html.indexOf('function cryptoCoinBadge(');
  const badgeEnd = html.indexOf('function hydrateLateCryptoIcons(');
  assert.ok(errStart > 0 && errEnd > errStart && localIconsStart > 0 && flagStart > 0 && flagEnd > flagStart && badgeStart > 0 && badgeEnd > badgeStart);

  const ctx = {
    window: {},
    document: {},
    Set, Map, Object, Array, String, Number, Boolean, encodeURIComponent,
    escapeHtml: (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    safeImgUrl: (u) => (/^https:\/\//i.test(String(u || '')) || String(u || '').startsWith('/')) ? String(u) : '',
    safeColor: (c, def = '#7357ff') => String(c || def),
    getBadgeColors: () => ['#3b82f6', '#1d4ed8'],
    getCryptoIcon: (a) => `/logos/crypto/${String(a.id || a.symbol || '').toLowerCase()}.png`,
    cryptoCoinBadge: (sym) => `<span class="asset-icon asset-icon-badge">${String(sym || '?').slice(0, 3).toUpperCase()}</span>`
  };
  vm.createContext(ctx);
  vm.runInContext(
    html.slice(localIconsStart, localIconsEnd) + '\n' +
    html.slice(errStart, errEnd) + '\n' +
    html.slice(flagStart, flagEnd),
    ctx
  );

  // 3. Every fiat currency in app maps to a local /logos/flags/<code>.svg and never falls back to text when SVG exists
  const criticalChecks = [
    ['usd', 'USD', '/logos/flags/us.svg'],
    ['eur', 'EUR', '/logos/flags/eu.svg'],
    ['gbp', 'GBP', '/logos/flags/gb.svg'],
    ['try', 'TRY', '/logos/flags/tr.svg'],
    ['aed', 'AED', '/logos/flags/ae.svg'],
    ['cad', 'CAD', '/logos/flags/ca.svg'],
    ['aud', 'AUD', '/logos/flags/au.svg'],
    ['chf', 'CHF', '/logos/flags/ch.svg'],
    ['cny', 'CNY', '/logos/flags/cn.svg'],
    ['sar', 'SAR', '/logos/flags/sa.svg'],
    ['qar', 'QAR', '/logos/flags/qa.svg'],
    ['kwd', 'KWD', '/logos/flags/kw.svg'],
    ['omr', 'OMR', '/logos/flags/om.svg'],
    ['iqd', 'IQD', '/logos/flags/iq.svg'],
    ['afn', 'AFN', '/logos/flags/af.svg'],
    ['rub', 'RUB', '/logos/flags/ru.svg'],
    ['inr', 'INR', '/logos/flags/in.svg'],
    ['jpy', 'JPY', '/logos/flags/jp.svg'],
    ['irr', 'IRR', '/logos/flags/ir.svg'],
    ['toman', 'تومان', '/logos/flags/ir.svg'],
    ['rial', 'ریال', '/logos/flags/ir.svg'],
    ['bhd', 'BHD', '/logos/flags/bh.svg'],
    ['myr', 'MYR', '/logos/flags/my.svg'],
    ['sgd', 'SGD', '/logos/flags/sg.svg'],
    ['thb', 'THB', '/logos/flags/th.svg'],
    ['krw', 'KRW', '/logos/flags/kr.svg'],
    ['sek', 'SEK', '/logos/flags/se.svg'],
    ['nok', 'NOK', '/logos/flags/no.svg'],
    ['dkk', 'DKK', '/logos/flags/dk.svg'],
    ['nzd', 'NZD', '/logos/flags/nz.svg'],
    ['hkd', 'HKD', '/logos/flags/hk.svg'],
    ['brl', 'BRL', '/logos/flags/br.svg'],
    ['azn', 'AZN', '/logos/flags/az.svg'],
    ['amd', 'AMD', '/logos/flags/am.svg'],
    ['gel', 'GEL', '/logos/flags/ge.svg'],
    ['kzt', 'KZT', '/logos/flags/kz.svg'],
    ['uzs', 'UZS', '/logos/flags/uz.svg'],
    ['tmt', 'TMT', '/logos/flags/tm.svg'],
    ['tjs', 'TJS', '/logos/flags/tj.svg'],
    ['kgs', 'KGS', '/logos/flags/kg.svg']
  ];
  for (const [id, sym, expectedSrc] of criticalChecks) {
    const out = ctx.assetIcon({ id, symbol: sym, name: sym, cat: 'currency', icon: sym[0] });
    assert.ok(out.includes(`src="${expectedSrc}"`), `Expected ${id} (${sym}) to render ${expectedSrc}, got ${out}`);
    assert.ok(out.includes('class="country-flag-img"'));
  }

  // 4. Simulate failed HTTP image load for USD/GBP/TRY/EUR -> handleFlagImgError MUST recover with data:image/svg+xml (NOT text!)
  for (const code of ['us', 'gb', 'tr', 'eu', 'ir']) {
    const fakeParent = { className: 'asset-icon asset-icon-flag', style: {}, textContent: '' };
    const fakeImg = {
      src: `/logos/flags/${code}.svg`,
      getAttribute: (k) => (k === 'src' ? `/logos/flags/${code}.svg` : null),
      dataset: { flag: code, fb: code.toUpperCase() },
      parentElement: fakeParent,
      onerror: () => {}
    };
    ctx.window.handleFlagImgError(fakeImg);
    assert.ok(fakeImg.src.startsWith('data:image/svg+xml;charset=utf-8,'), `Expected local SVG data URI recovery for ${code}, got ${fakeImg.src}`);
    assert.equal(fakeParent.textContent, '', `Must NOT fall back to text symbol while local SVG exists for ${code}`);
  }

  // 5. Unknown fiat currency with no flag file cleanly falls back to badge instead of broken/empty <img>
  const unknownOut = ctx.assetIcon({ id: 'egp', symbol: 'EGP', name: 'پوند مصر', cat: 'currency' });
  assert.ok(unknownOut.includes('asset-icon-badge') && unknownOut.includes('EGP'));
  assert.equal(unknownOut.includes('<img'), false);
});

function makeFakeGoogleIdToken(claims) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  return `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(claims)}.fake-sig`;
}

function extractCookieValue(res, name) {
  const headers = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
  for (const h of headers) {
    const first = String(h).split(';')[0];
    if (first.startsWith(name + '=')) return first.slice(name.length + 1);
  }
  return null;
}

test('Google OAuth web login flow remains fully intact with HMAC-signed state, PKCE, session cookie, and no-store headers', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);

  const env = {
    DB,
    APP_URL: 'https://darayi.example',
    AUTH_SECRET: 'test-auth-secret-key-minimum-32-chars!!',
    GOOGLE_CLIENT_ID: 'google-client-id-web-test.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'google-client-secret-test'
  };

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input?.url || '';
    if (url === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({
        id_token: makeFakeGoogleIdToken({
          iss: 'https://accounts.google.com',
          aud: env.GOOGLE_CLIENT_ID,
          exp: Math.floor(Date.now() / 1000) + 3600,
          email_verified: true,
          sub: 'google-sub-web-1',
          email: 'webuser@example.com',
          name: 'کاربر وب'
        })
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error('Unexpected fetch: ' + url);
  };

  try {
    // 1. Start web OAuth
    const startRes = await worker.fetch(
      new Request('https://darayi.example/api/auth/google/start', {
        method: 'GET',
        headers: { 'cf-connecting-ip': '203.0.113.10' }
      }),
      env
    );
    assert.equal(startRes.status, 302);
    assert.match(startRes.headers.get('cache-control') || '', /no-store/i);
    const googleAuthUrl = new URL(startRes.headers.get('location'));
    assert.equal(googleAuthUrl.origin, 'https://accounts.google.com');
    const state = googleAuthUrl.searchParams.get('state');
    assert.ok(state && state.includes('.'), 'OAuth state must be HMAC-signed');
    assert.equal(extractCookieValue(startRes, 'oauth_state'), state);
    const webBindCookie = extractCookieValue(startRes, 'oauth_web_bind');
    assert.ok(webBindCookie && webBindCookie.length >= 32, 'Web OAuth start must set oauth_web_bind cookie');

    // 2. Callback sets sid cookie and redirects with single-use browser-bound #login_code= (no raw session token in URL!)
    const cbRes = await worker.fetch(
      new Request(`https://darayi.example/api/auth/google/callback?code=g_web_code&state=${encodeURIComponent(state)}`, {
        method: 'GET',
        headers: {
          'cf-connecting-ip': '203.0.113.10',
          cookie: `oauth_state=${state}; oauth_web_bind=${webBindCookie}`
        }
      }),
      env
    );
    assert.equal(cbRes.status, 302);
    assert.match(cbRes.headers.get('cache-control') || '', /no-store/i);
    const loc = cbRes.headers.get('location') || '';
    assert.ok(loc.startsWith('/#login_code='), `Expected web redirect to /#login_code=..., got ${loc}`);
    assert.equal(loc.includes('#login_token='), false, 'Full session token must never be placed in URL fragment');
    const webCode = decodeURIComponent(loc.slice('/#login_code='.length));
    assert.ok(extractCookieValue(cbRes, 'sid'), 'Web callback must set sid cookie');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM app_auth_codes').get().c, 1, 'Web login must store browser-bound one-time exchange code');

    // 3. Reject exchange without matching browser-binding cookie (without consuming the code)
    const wrongBrowserExRes = await worker.fetch(
      new Request('https://darayi.example/api/auth/web/exchange', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'cf-connecting-ip': '203.0.113.10',
          'x-requested-with': 'XMLHttpRequest'
        },
        body: JSON.stringify({ code: webCode })
      }),
      env
    );
    assert.equal(wrongBrowserExRes.status, 401);

    // 4. Exchange with matching oauth_web_bind cookie yields session token, sets sid, and consumes the single-use code
    const exRes = await worker.fetch(
      new Request('https://darayi.example/api/auth/web/exchange', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'cf-connecting-ip': '203.0.113.10',
          'x-requested-with': 'XMLHttpRequest',
          cookie: `oauth_web_bind=${webBindCookie}`
        },
        body: JSON.stringify({ code: webCode })
      }),
      env
    );
    assert.equal(exRes.status, 200);
    const exJson = await exRes.json();
    assert.equal(exJson.ok, true);
    assert.ok(exJson.token);
    const rowAfterExchange = db.prepare('SELECT consumed_at, token_enc FROM app_auth_codes LIMIT 1').get();
    assert.ok(Number(rowAfterExchange.consumed_at) > 0, 'Web exchange code must be atomically consumed');
    assert.equal(rowAfterExchange.token_enc, '');

    // 5. Returned token authenticates /api/me cleanly
    const meRes = await worker.fetch(
      new Request('https://darayi.example/api/me', {
        method: 'GET',
        headers: { authorization: `Bearer ${exJson.token}` }
      }),
      env
    );
    assert.equal(meRes.status, 200);
    const meJson = await meRes.json();
    assert.equal(meJson.user.email, 'webuser@example.com');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Android OAuth flow issues 256-bit one-time code (SHA-256 only in D1, <=60s TTL), exchanges atomically under concurrency, rejects replay/expiry, and verifies session validity before delivery', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);

  const env = {
    DB,
    APP_URL: 'https://darayi.example',
    AUTH_SECRET: 'test-auth-secret-key-minimum-32-chars!!',
    GOOGLE_CLIENT_ID: 'google-client-id-android-test.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'google-client-secret-test',
    ANDROID_PACKAGE_NAME: 'ir.daraeiman.app',
    ANDROID_SHA256_CERT_FINGERPRINTS: 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99'
  };

  const loggedMessages = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args) => { loggedMessages.push(args.join(' ')); };
  console.error = (...args) => { loggedMessages.push(args.join(' ')); };

  const origFetch = globalThis.fetch;
  let googleSubCounter = 0;
  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input?.url || '';
    if (url === 'https://oauth2.googleapis.com/token') {
      googleSubCounter++;
      return new Response(JSON.stringify({
        id_token: makeFakeGoogleIdToken({
          iss: 'https://accounts.google.com',
          aud: env.GOOGLE_CLIENT_ID,
          exp: Math.floor(Date.now() / 1000) + 3600,
          email_verified: true,
          sub: `google-sub-android-${googleSubCounter}`,
          email: `android${googleSubCounter}@example.com`,
          name: `کاربر اندروید ${googleSubCounter}`
        })
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error('Unexpected fetch: ' + url);
  };

  const runAndroidLoginToCode = async (ip = '198.51.100.1') => {
    const startRes = await worker.fetch(
      new Request('https://darayi.example/api/auth/google/start?app=android', {
        method: 'GET',
        headers: { 'cf-connecting-ip': ip }
      }),
      env
    );
    assert.equal(startRes.status, 302);
    assert.match(startRes.headers.get('cache-control') || '', /no-store/i);
    const googleUrl = new URL(startRes.headers.get('location'));
    const state = googleUrl.searchParams.get('state');
    assert.ok(state && state.includes('.'));
    assert.equal(extractCookieValue(startRes, 'oauth_state'), state);

    const cbRes = await worker.fetch(
      new Request(`https://darayi.example/api/auth/google/callback?code=g_code_${googleSubCounter}&state=${encodeURIComponent(state)}`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': ip, cookie: `oauth_state=${state}` }
      }),
      env
    );
    assert.equal(cbRes.status, 302);
    assert.match(cbRes.headers.get('cache-control') || '', /no-store/i);
    assert.equal(cbRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(extractCookieValue(cbRes, 'sid'), null, 'Android callback must NOT set sid cookie in Custom Tab');
    assert.equal(extractCookieValue(cbRes, 'oauth_state'), '', 'Android callback must clear oauth_state cookie');

    const rawAppCbLoc = cbRes.headers.get('location') || '';
    const appCbUrl = new URL(rawAppCbLoc);
    assert.equal(appCbUrl.protocol, 'intent:');
    assert.equal(appCbUrl.host, 'darayi.example');
    assert.equal(appCbUrl.pathname, '/auth/app-callback');
    const code = appCbUrl.searchParams.get('code');
    assert.ok(code && /^[A-Za-z0-9_-]{43}$/.test(code), `Expected 256-bit base64url code (43 chars), got ${code}`);
    const expectedHttpsFallback = `https://darayi.example/auth/app-callback?code=${encodeURIComponent(code)}`;
    assert.equal(
      rawAppCbLoc,
      `intent://darayi.example/auth/app-callback?code=${encodeURIComponent(code)}#Intent;scheme=https;package=${env.ANDROID_PACKAGE_NAME};S.browser_fallback_url=${encodeURIComponent(expectedHttpsFallback)};end`
    );
    return { code, state };
  };

  try {
    // 1. Android OAuth happy path + D1 SHA-256-only storage + concurrent atomic exchange
    const { code: code1 } = await runAndroidLoginToCode('198.51.100.10');
    const code1Hash = await sha256Hex(code1);
    const storedRow = db.prepare('SELECT * FROM app_auth_codes WHERE code_hash=?').get(code1Hash);
    assert.ok(storedRow, 'SHA-256 hash of 256-bit code must be stored in app_auth_codes');
    assert.equal(storedRow.consumed_at, null);
    assert.ok(storedRow.expires_at - storedRow.created_at <= 60 && storedRow.expires_at - storedRow.created_at > 0, 'Code TTL must be <= 60 seconds');
    assert.equal(JSON.stringify(storedRow).includes(code1), false, 'Raw code must NEVER be stored in D1');

    // Concurrent exchange: 8 parallel requests with the exact same code -> strictly 1 succeeds, 7 fail with 401
    const concurrentResponses = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        worker.fetch(
          new Request('https://darayi.example/api/auth/app/exchange', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'cf-connecting-ip': `198.51.100.${20 + idx}`
            },
            body: JSON.stringify({ code: code1 })
          }),
          env
        )
      )
    );
    const statuses = concurrentResponses.map((r) => r.status).sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 401, 401, 401, 401, 401, 401, 401], `Expected exactly one 200 and seven 401s, got ${statuses}`);

    const winnerRes = concurrentResponses.find((r) => r.status === 200);
    assert.match(winnerRes.headers.get('cache-control') || '', /no-store/i);
    assert.equal(winnerRes.headers.get('cdn-cache-control'), 'no-store');
    const winnerBody = await winnerRes.json();
    assert.equal(winnerBody.ok, true);
    assert.ok(winnerBody.token && winnerBody.token.split('.').length === 3);
    assert.equal(winnerBody.user.email, 'android1@example.com');

    // Verify encrypted token payload was scrubbed after consumption
    const postConsumeRow = db.prepare('SELECT consumed_at, token_enc FROM app_auth_codes WHERE code_hash=?').get(code1Hash);
    assert.ok(Number(postConsumeRow.consumed_at) > 0);
    assert.equal(postConsumeRow.token_enc, '');

    // Replay / reuse of already-consumed code MUST fail with 401
    const replayRes = await worker.fetch(
      new Request('https://darayi.example/api/auth/app/exchange', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.50' },
        body: JSON.stringify({ code: code1 })
      }),
      env
    );
    assert.equal(replayRes.status, 401);

    // Returned Bearer token authenticates /api/me
    const meRes = await worker.fetch(
      new Request('https://darayi.example/api/me', {
        method: 'GET',
        headers: { authorization: `Bearer ${winnerBody.token}` }
      }),
      env
    );
    assert.equal(meRes.status, 200);
    assert.equal((await meRes.json()).user.email, 'android1@example.com');

    // 2. Expired code (>60s) is rejected with 401
    const { code: codeExp } = await runAndroidLoginToCode('198.51.100.11');
    const codeExpHash = await sha256Hex(codeExp);
    db.prepare('UPDATE app_auth_codes SET expires_at = created_at - 1 WHERE code_hash=?').run(codeExpHash);
    const expRes = await worker.fetch(
      new Request('https://darayi.example/api/auth/app/exchange', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.51' },
        body: JSON.stringify({ code: codeExp })
      }),
      env
    );
    assert.equal(expRes.status, 401);

    // 3. Tampered TTL (>60s in DB) is also rejected by <= 60s enforcement
    const { code: codeLongTtl } = await runAndroidLoginToCode('198.51.100.12');
    const codeLongTtlHash = await sha256Hex(codeLongTtl);
    db.prepare('UPDATE app_auth_codes SET expires_at = created_at + 120 WHERE code_hash=?').run(codeLongTtlHash);
    const longTtlRes = await worker.fetch(
      new Request('https://darayi.example/api/auth/app/exchange', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.52' },
        body: JSON.stringify({ code: codeLongTtl })
      }),
      env
    );
    assert.equal(longTtlRes.status, 401);

    // 4. Session revoked/deleted before exchange -> exchange MUST reject with 401 and deliver NO token
    const { code: codeRevoked } = await runAndroidLoginToCode('198.51.100.13');
    const codeRevokedHash = await sha256Hex(codeRevoked);
    const revRow = db.prepare('SELECT session_id_hash FROM app_auth_codes WHERE code_hash=?').get(codeRevokedHash);
    db.prepare('DELETE FROM sessions WHERE id_hash=?').run(revRow.session_id_hash);
    const revokedRes = await worker.fetch(
      new Request('https://darayi.example/api/auth/app/exchange', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.53' },
        body: JSON.stringify({ code: codeRevoked })
      }),
      env
    );
    assert.equal(revokedRes.status, 401);
    const revokedJson = await revokedRes.json();
    assert.equal(revokedJson.token, undefined);

    // 5. Session expired in D1 before exchange -> exchange MUST reject with 401 and deliver NO token
    const { code: codeSessExp } = await runAndroidLoginToCode('198.51.100.14');
    const codeSessExpHash = await sha256Hex(codeSessExp);
    const sessExpRow = db.prepare('SELECT session_id_hash FROM app_auth_codes WHERE code_hash=?').get(codeSessExpHash);
    db.prepare('UPDATE sessions SET expires_at = ? WHERE id_hash=?').run(Math.floor(Date.now() / 1000) - 10, sessExpRow.session_id_hash);
    const sessExpRes = await worker.fetch(
      new Request('https://darayi.example/api/auth/app/exchange', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.54' },
        body: JSON.stringify({ code: codeSessExp })
      }),
      env
    );
    assert.equal(sessExpRes.status, 401);
    assert.equal((await sessExpRes.json()).token, undefined);

    // 6. User suspended before exchange -> exchange MUST reject with 403 and delete session
    const { code: codeSusp } = await runAndroidLoginToCode('198.51.100.15');
    const codeSuspHash = await sha256Hex(codeSusp);
    const suspRow = db.prepare('SELECT user_id, session_id_hash FROM app_auth_codes WHERE code_hash=?').get(codeSuspHash);
    db.prepare("INSERT OR REPLACE INTO kv(k,v,updated_at) VALUES('suspended_users',?,?)").run(JSON.stringify([suspRow.user_id]), Math.floor(Date.now() / 1000));
    const suspRes = await worker.fetch(
      new Request('https://darayi.example/api/auth/app/exchange', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.55' },
        body: JSON.stringify({ code: codeSusp })
      }),
      env
    );
    assert.equal(suspRes.status, 403);
    assert.equal((await suspRes.json()).token, undefined);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE id_hash=?').get(suspRow.session_id_hash).c, 0);

    // 7. Tampered OAuth state signature is rejected and Google denied error redirects cleanly to /auth/app-callback?error=denied
    const startAndroid = await worker.fetch(
      new Request('https://darayi.example/api/auth/google/start?app=android', {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.16' }
      }),
      env
    );
    const validAndroidState = new URL(startAndroid.headers.get('location')).searchParams.get('state');
    const tamperedState = validAndroidState.slice(0, -4) + 'AAAA';
    const tamperedRes = await worker.fetch(
      new Request(`https://darayi.example/api/auth/google/callback?code=g_bad&state=${encodeURIComponent(tamperedState)}`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.16', cookie: `oauth_state=${tamperedState}` }
      }),
      env
    );
    assert.equal(tamperedRes.status, 302);
    assert.equal(tamperedRes.headers.get('location'), '/?auth_error=invalid');

    const deniedRes = await worker.fetch(
      new Request(`https://darayi.example/api/auth/google/callback?error=access_denied&state=${encodeURIComponent(validAndroidState)}`, {
        method: 'GET',
        headers: { 'cf-connecting-ip': '198.51.100.16', cookie: `oauth_state=${validAndroidState}` }
      }),
      env
    );
    assert.equal(deniedRes.status, 302);
    assert.equal(deniedRes.headers.get('location'), 'https://darayi.example/auth/app-callback?error=denied');

    // 8. Verify no sensitive code or session token was ever written to logs
    const combinedLogs = loggedMessages.join('\n');
    assert.equal(combinedLogs.includes(code1), false, 'One-time code must never be logged');
    assert.equal(combinedLogs.includes(winnerBody.token), false, 'Session token must never be logged');
  } finally {
    globalThis.fetch = origFetch;
    console.log = origLog;
    console.error = origErr;
  }
});

test('Android /auth/app-callback, /.well-known/assetlinks.json, D1-primary rate limiting across isolates, and migration 005 cleanup work securely', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./migrations/004_schema_reconcile.sql', import.meta.url), 'utf8'));
  const mig005 = fs.readFileSync(new URL('./migrations/005_android_app_auth.sql', import.meta.url), 'utf8');
  assert.doesNotThrow(() => db.exec(mig005));
  assert.doesNotThrow(() => db.exec(mig005), '005_android_app_auth.sql must be idempotent');
  const { DB } = createSqliteD1Wrapper(db);

  const fp1Lower = '11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00';
  const fp2Compact = 'AABBCCDDEEFF00112233445566778899AABBCCDDEEFF00112233445566778899';
  const env = {
    DB,
    APP_URL: 'https://darayi.example',
    AUTH_SECRET: 'test-auth-secret-key-minimum-32-chars!!',
    ANDROID_PACKAGE_NAME: 'ir.daraeiman.app',
    ANDROID_SHA256_CERT_FINGERPRINTS: `${fp1Lower}, ${fp2Compact}, invalid-fp`
  };

  // 1. /.well-known/assetlinks.json returns valid Digital Asset Links JSON from env
  const alRes = await worker.fetch(new Request('https://darayi.example/.well-known/assetlinks.json', { method: 'GET' }), env);
  assert.equal(alRes.status, 200);
  assert.match(alRes.headers.get('content-type') || '', /application\/json/i);
  const alJson = await alRes.json();
  assert.equal(Array.isArray(alJson), true);
  assert.equal(alJson.length, 1);
  assert.deepEqual(alJson[0].relation, ['delegate_permission/common.handle_all_urls']);
  assert.equal(alJson[0].target.namespace, 'android_app');
  assert.equal(alJson[0].target.package_name, 'ir.daraeiman.app');
  assert.deepEqual(alJson[0].target.sha256_cert_fingerprints, [
    fp1Lower.toUpperCase(),
    'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99'
  ]);

  // Unconfigured assetlinks returns 503 with no-store (never fake fingerprints)
  const alUnconf = await worker.fetch(new Request('https://darayi.example/.well-known/assetlinks.json', { method: 'GET' }), { DB });
  assert.equal(alUnconf.status, 503);
  assert.match(alUnconf.headers.get('cache-control') || '', /no-store/i);

  // 2. /auth/app-callback validates inputs, enforces no-store & no-referrer & strict CSP, and prevents XSS
  const validCode = 'a'.repeat(43);
  const cbOk = await worker.fetch(
    new Request(`https://darayi.example/auth/app-callback?code=${validCode}`, {
      method: 'GET',
      headers: { 'cf-connecting-ip': '203.0.113.70' }
    }),
    env
  );
  assert.equal(cbOk.status, 200);
  assert.match(cbOk.headers.get('cache-control') || '', /no-store/i);
  assert.equal(cbOk.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(cbOk.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.match(cbOk.headers.get('content-security-policy') || '', /default-src 'none'/);
  const cbOkHtml = await cbOk.text();
  assert.ok(cbOkHtml.includes(`intent://darayi.example/auth/app-callback?code=${validCode}#Intent;scheme=https;package=ir.daraeiman.app;end`));

  const cbXss = await worker.fetch(
    new Request('https://darayi.example/auth/app-callback?error=%3Cscript%3Ealert(1)%3C/script%3E', {
      method: 'GET',
      headers: { 'cf-connecting-ip': '203.0.113.70' }
    }),
    env
  );
  assert.equal(cbXss.status, 200);
  const cbXssHtml = await cbXss.text();
  assert.equal(cbXssHtml.includes('<script>'), false, 'Error parameter must never be reflected into HTML');

  const cbInvalid = await worker.fetch(
    new Request('https://darayi.example/auth/app-callback?code=short', {
      method: 'GET',
      headers: { 'cf-connecting-ip': '203.0.113.70' }
    }),
    env
  );
  assert.equal(cbInvalid.status, 400);

  // 3. D1-primary rate limiting persists across Isolate resets (does NOT rely on in-memory Map as primary guard)
  const rlIp = '203.0.113.88';
  for (let i = 0; i < 15; i++) {
    // Wipe in-memory Map before every single request to simulate a brand new Cloudflare Worker Isolate
    __resetWorkerStateForTests();
    const res = await worker.fetch(
      new Request('https://darayi.example/api/auth/app/exchange', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': rlIp },
        body: JSON.stringify({ code: 'b'.repeat(43) })
      }),
      env
    );
    assert.equal(res.status, 401, `Attempt ${i + 1} should reach code check (401), got ${res.status}`);
  }
  __resetWorkerStateForTests();
  const rlBlocked = await worker.fetch(
    new Request('https://darayi.example/api/auth/app/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': rlIp },
      body: JSON.stringify({ code: 'b'.repeat(43) })
    }),
    env
  );
  assert.equal(rlBlocked.status, 429, '16th attempt across fresh isolates must be blocked by D1 rate_limits');
  assert.match(rlBlocked.headers.get('cache-control') || '', /no-store/i);

  // Strict rate limit fails closed (503) if DB is unavailable instead of falling back to memory Map
  await assert.rejects(
    async () => rateLimit({}, 'ip:strict_test', 10, 60, true, { strict: true }),
    (err) => err && err.status === 503
  );

  // 4. wrangler.toml routes /auth/app-callback and /.well-known/assetlinks.json through Worker first
  const wrangler = fs.readFileSync(new URL('./wrangler.toml', import.meta.url), 'utf8');
  assert.ok(wrangler.includes('/auth/app-callback'));
  assert.ok(wrangler.includes('/.well-known/assetlinks.json'));

  // 5. refreshMeta cleans up expired and old consumed app_auth_codes
  const now = Math.floor(Date.now() / 1000);
  db.prepare('INSERT INTO app_auth_codes(code_hash,user_id,session_id_hash,token_enc,expires_at,created_at,consumed_at) VALUES(?,?,?,?,?,?,?)')
    .run('expired_hash_1', 'u1', 's1', 'enc', now - 10, now - 70, null);
  db.prepare('INSERT INTO app_auth_codes(code_hash,user_id,session_id_hash,token_enc,expires_at,created_at,consumed_at) VALUES(?,?,?,?,?,?,?)')
    .run('fresh_hash_1', 'u1', 's1', 'enc', now + 50, now, null);
  await refreshMeta({ DB });
  const remaining = db.prepare('SELECT code_hash FROM app_auth_codes').all().map((r) => r.code_hash);
  assert.deepEqual(remaining, ['fresh_hash_1']);
});

// ============================================================================
// End-to-End Tests for Guest Migration (Email & Google), Conflict Resolution,
// Asset Detail Watchlist Toggle, Featured Picker Save, and Offline Recovery
// ============================================================================

function createClientHarness({ workerEnv, storage = new Map(), network = { offline: false, failPut: false }, cookies = new Map() }) {
  const html = assembleFrontendHtml();

  const sliceBetween = (startMarker, endMarker) => {
    const s = html.indexOf(startMarker);
    assert.notEqual(s, -1, `Missing startMarker: ${startMarker}`);
    const e = html.indexOf(endMarker, s);
    assert.notEqual(e, -1, `Missing endMarker: ${endMarker}`);
    return html.slice(s, e);
  };

  // Minimal DOM element implementation supporting classList, dataset, attributes, listeners, closest, and simple HTML parsing
  function makeEl(tag = 'div', attrs = {}, parent = null) {
    const attrMap = new Map(Object.entries(attrs));
    const listeners = new Map();
    const children = [];
    const el = {
      tagName: tag.toUpperCase(),
      parentNode: parent,
      children,
      style: {},
      value: attrs.value || '',
      scrollTop: 0,
      clientHeight: 300,
      scrollHeight: 300,
      textContent: '',
      _innerHTML: '',
      get id() { return attrMap.get('id') || ''; },
      set id(v) { attrMap.set('id', String(v)); },
      get className() { return attrMap.get('class') || ''; },
      set className(v) { attrMap.set('class', String(v)); },
      get innerHTML() { return this._innerHTML; },
      set innerHTML(v) {
        this._innerHTML = String(v ?? '');
        this.children.length = 0;
        parseInto(this, this._innerHTML);
      },
      insertAdjacentHTML(_pos, str) {
        this._innerHTML += String(str ?? '');
        parseInto(this, String(str ?? ''));
      },
      getAttribute(k) { return attrMap.has(k) ? attrMap.get(k) : null; },
      setAttribute(k, v) { attrMap.set(k, String(v)); },
      removeAttribute(k) { attrMap.delete(k); },
      hasAttribute(k) { return attrMap.has(k); },
      get dataset() {
        return new Proxy({}, {
          get(_t, prop) {
            const kebab = String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
            return attrMap.get('data-' + kebab);
          },
          set(_t, prop, val) {
            const kebab = String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
            attrMap.set('data-' + kebab, String(val));
            return true;
          }
        });
      },
      classList: {
        add(...cls) {
          const cur = new Set((attrMap.get('class') || '').split(/\s+/).filter(Boolean));
          for (const c of cls) cur.add(c);
          attrMap.set('class', [...cur].join(' '));
        },
        remove(...cls) {
          const cur = new Set((attrMap.get('class') || '').split(/\s+/).filter(Boolean));
          for (const c of cls) cur.delete(c);
          attrMap.set('class', [...cur].join(' '));
        },
        toggle(c, force) {
          const cur = new Set((attrMap.get('class') || '').split(/\s+/).filter(Boolean));
          const on = force === undefined ? !cur.has(c) : Boolean(force);
          if (on) cur.add(c); else cur.delete(c);
          attrMap.set('class', [...cur].join(' '));
          return on;
        },
        contains(c) {
          return (attrMap.get('class') || '').split(/\s+/).filter(Boolean).includes(c);
        }
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatchEvent(evObj) {
        const type = evObj.type;
        const e = {
          preventDefault() {},
          stopPropagation() {},
          target: el,
          currentTarget: el,
          ...evObj
        };
        if (type === 'click' && typeof el.onclick === 'function') el.onclick(e);
        if (type === 'input' && typeof el.oninput === 'function') el.oninput(e);
        for (const fn of (listeners.get(type) || [])) fn(e);
        if (el.parentNode && !evObj._noBubble) {
          el.parentNode.dispatchEvent({ ...e, currentTarget: el.parentNode });
        }
      },
      click() {
        return this.dispatchEvent({ type: 'click', target: this });
      },
      matches(sel) {
        sel = sel.trim();
        if (sel.startsWith('#')) return this.id === sel.slice(1);
        if (sel.startsWith('.')) return this.classList.contains(sel.slice(1));
        if (sel.startsWith('[') && sel.endsWith(']')) {
          const inner = sel.slice(1, -1);
          const eqIdx = inner.indexOf('=');
          if (eqIdx === -1) return this.hasAttribute(inner);
          const k = inner.slice(0, eqIdx).trim();
          const v = inner.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
          return this.getAttribute(k) === v;
        }
        return this.tagName.toLowerCase() === sel.toLowerCase();
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (cur.matches(sel)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      querySelectorAll(sel) {
        const parts = sel.trim().split(/\s+/);
        const out = [];
        const walk = (node) => {
          for (const ch of node.children) {
            if (parts.length === 1) {
              if (ch.matches(parts[0])) out.push(ch);
            } else if (parts.length === 2) {
              if (ch.matches(parts[1])) {
                let p = ch.parentNode;
                while (p) {
                  if (p.matches(parts[0])) { out.push(ch); break; }
                  p = p.parentNode;
                }
              }
            }
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] || null;
      }
    };
    return el;
  }

  function parseInto(parentEl, rawHtml) {
    // Parse open/close tags for structural elements needed by modal/list interactions
    const tokenRe = /<(\/?)(button|article|div|span|input|b|p|small|strong)\b([^>]*)>/gi;
    const stack = [parentEl];
    let m;
    while ((m = tokenRe.exec(rawHtml)) !== null) {
      const closing = m[1] === '/';
      const tag = m[2].toLowerCase();
      const attrStr = m[3] || '';
      if (closing) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      const attrs = {};
      const attrRe = /([a-zA-Z0-9_-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
      let am;
      while ((am = attrRe.exec(attrStr)) !== null) {
        attrs[am[1]] = am[2] ?? am[3] ?? am[4] ?? '';
      }
      const top = stack[stack.length - 1];
      const child = makeEl(tag, attrs, top);
      top.children.push(child);
      const selfClosing = tag === 'input' || attrStr.trim().endsWith('/');
      if (!selfClosing) stack.push(child);
    }
  }

  const root = makeEl('body');
  const modalBackdrop = makeEl('div', { id: 'modalBackdrop', class: 'modal-backdrop' }, root);
  const modalBody = makeEl('div', { id: 'modalBody' }, modalBackdrop);
  const modalTitle = makeEl('div', { id: 'modalTitle' }, modalBackdrop);
  const homeWatchList = makeEl('div', { id: 'homeWatchList' }, root);
  const homeWatchCount = makeEl('div', { id: 'homeWatchCount' }, root);
  const featuredGrid = makeEl('div', { id: 'featuredGrid' }, root);
  const toastEl = makeEl('div', { id: 'toast' }, root);
  root.children.push(modalBackdrop, homeWatchList, homeWatchCount, featuredGrid, toastEl);
  modalBackdrop.children.push(modalTitle, modalBody);

  const localStorageMock = {
    getItem(k) { return storage.has(k) ? storage.get(k) : null; },
    setItem(k, v) { storage.set(k, String(v)); },
    removeItem(k) { storage.delete(k); },
    clear() { storage.clear(); }
  };

  const toasts = [];
  let modalOnClose = null;
  let activeDetailId = null;
  const locationObj = { href: 'https://darayi.example/', pathname: '/', search: '', hash: '' };
  const putCalls = [];
  const fetchLog = [];

  const syntheticAssets = [
    { id: 'usd', name: 'دلار آمریکا', en: 'US Dollar', symbol: 'USD', cat: 'currency', icon: '$', price: 85000, change: 1.2, color: '#2ea44f', currency: 'IRT' },
    { id: 'eur', name: 'یورو', en: 'Euro', symbol: 'EUR', cat: 'currency', icon: '€', price: 92000, change: 0.4, color: '#2563eb', currency: 'IRT' },
    { id: 'gbp', name: 'پوند انگلیس', en: 'British Pound', symbol: 'GBP', cat: 'currency', icon: '£', price: 108000, change: -0.3, color: '#7c3aed', currency: 'IRT' },
    { id: 'try', name: 'لیر ترکیه', en: 'Turkish Lira', symbol: 'TRY', cat: 'currency', icon: '₺', price: 2400, change: -0.1, color: '#dc2626', currency: 'IRT' },
    { id: 'cad', name: 'دلار کانادا', en: 'Canadian Dollar', symbol: 'CAD', cat: 'currency', icon: 'C$', price: 61000, change: 0.2, color: '#ef4444', currency: 'IRT' },
    { id: 'gold18', name: 'طلای ۱۸ عیار', en: 'Gold 18K', symbol: 'GOLD18', cat: 'gold', icon: 'Au', price: 6500000, change: 2.1, color: '#d97706', currency: 'IRT' },
    { id: 'coin', name: 'سکه امامی', en: 'Emami Coin', symbol: 'COIN', cat: 'gold', icon: '●', price: 75000000, change: 1.5, color: '#b45309', currency: 'IRT' },
    { id: 'usdt', name: 'تتر', en: 'Tether', symbol: 'USDT', cat: 'crypto', icon: '₮', price: 85500, change: 0.1, color: '#26a17b', currency: 'IRT' },
    { id: 'btc', name: 'بیت‌کوین', en: 'Bitcoin', symbol: 'BTC', cat: 'crypto', icon: '₿', price: 95000, change: 3.4, color: '#f7931a', currency: 'USDT' },
    { id: 'eth', name: 'اتریوم', en: 'Ethereum', symbol: 'ETH', cat: 'crypto', icon: 'Ξ', price: 3200, change: 2.2, color: '#627eea', currency: 'USDT' },
    { id: 'sol', name: 'سولانا', en: 'Solana', symbol: 'SOL', cat: 'crypto', icon: 'S', price: 185, change: 5.1, color: '#14f195', currency: 'USDT' }
  ];

  const fetchBridge = async (path, opt = {}) => {
    const method = (opt.method || 'GET').toUpperCase();
    fetchLog.push({ method, path: String(path) });
    if (network.offline) throw new Error('Network offline');
    if (network.failPut && method === 'PUT' && String(path).includes('/api/me/data')) {
      return new Response(JSON.stringify({ ok: false, error: 'سرویس موقتاً در دسترس نیست' }), {
        status: 503,
        headers: { 'content-type': 'application/json' }
      });
    }
    const headers = new Headers(opt.headers || {});
    headers.set('cf-connecting-ip', '198.51.100.77');
    if (cookies.size) {
      headers.set('cookie', [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; '));
    }
    const url = path.startsWith('http') ? path : `https://darayi.example${path}`;
    if (method === 'PUT' && String(path).includes('/api/me/data')) {
      putCalls.push(JSON.parse(opt.body || '{}'));
    }
    const req = new Request(url, { method, headers, body: opt.body });
    const res = await worker.fetch(req, workerEnv);
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const m = setCookie.match(/^([^=]+)=([^;]*)/);
      if (m) {
        if (m[2]) cookies.set(m[1], m[2]);
        else cookies.delete(m[1]);
      }
    }
    return res;
  };

  let uidCounter = 1;
  const ctx = {
    window: { authConfig: { google: true }, innerHeight: 800, addEventListener: () => {}, removeEventListener: () => {} },
    document: {
      hidden: false,
      body: root,
      documentElement: { clientHeight: 800 },
      querySelector: (sel) => root.querySelector(sel),
      querySelectorAll: (sel) => root.querySelectorAll(sel)
    },
    navigator: { get onLine() { return !network.offline; } },
    location: locationObj,
    history: {
      replaceState(_s, _t, u) {
        locationObj.pathname = String(u || '/').split('?')[0];
        locationObj.search = '';
        locationObj.hash = '';
      },
      pushState(_s, _t, u) {
        locationObj.pathname = String(u || '/').split('?')[0];
        locationObj.search = '';
        locationObj.hash = '';
      }
    },
    localStorage: localStorageMock,
    fetch: fetchBridge,
    URLSearchParams,
    AbortController,
    setTimeout: (fn, _ms) => { const id = ++uidCounter; ctx._timers.set(id, fn); return id; },
    clearTimeout: (id) => { ctx._timers.delete(id); },
    queueMicrotask: (fn) => Promise.resolve().then(fn),
    requestAnimationFrame: () => 0,
    addEventListener: () => {},
    removeEventListener: () => {},
    _timers: new Map(),
    assets: syntheticAssets,
    snapshots: [],
    activeDetailId: null,
    detailPriorUrl: null,
    serverSparksMap: null,
    activeDetailBubbleIntrinsic: 0,
    activeDetailChartScale: null,
    RANGE_LABEL: { '1H': '۱ ساعت اخیر', '1D': '۲۴ ساعت اخیر', '3D': '۳ روز اخیر', '1W': '۱ هفته اخیر', '1M': '۱ ماه اخیر', '1Y': '۱ سال اخیر', '3Y': '۳ سال اخیر', 'ALL': 'کل دوره' },
    fmt: new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }),
    fmtP: (n) => String(n),
    pct: new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
    uid: () => 'id_' + (++uidCounter),
    $: (sel) => root.querySelector(sel),
    $$: (sel) => root.querySelectorAll(sel),
    escapeHtml: (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    safeColor: (c, def = '#7357ff') => String(c || def),
    normFa: (s) => String(s || '').toLowerCase().replace(/\s+/g, ''),
    sortAssetsStandard: (arr) => arr.slice(),
    assetTitles: (a) => ({ title: a.cat === 'crypto' ? a.symbol : a.name, sub: a.name, isCrypto: a.cat === 'crypto' }),
    getCryptoFullName: (a) => a.en || a.name,
    assetIcon: (a) => `<span class="ico">${a.id}</span>`,
    quote: (a) => String(a.price || 0),
    quoteToman: (a) => Number(a.price || 0),
    rialOn: () => ctx.__get().state.unit === 'rial',
    formatEnPrice: (n) => String(n),
    formatPlainPrice: (a, v) => String(v ?? '—'),
    fmtPctSign: (v) => (Number(v) >= 0 ? '+' : '') + Number(v || 0).toFixed(2) + '%',
    formatApiSourceName: (s) => String(s || 'نامشخص'),
    isStale: () => false,
    getAssetBubbleFormula: () => null,
    catName: (c) => String(c || ''),
    parseValue: (v) => Number(String(v || '').replace(/,/g, '')) || 0,
    groupedValue: (v) => String(v ?? ''),
    countDecimals: () => 2,
    applyAssetSeo: () => {},
    restoreDefaultSeo: () => {},
    resetDetailBubbleOverlay: () => {},
    setupDetailSheetBehavior: () => () => {},
    spark: () => '<svg></svg>',
    srcLabel: () => 'live',
    hydrateSparks: () => {},
    updateTrust: () => {},
    renderAlertsPreview: () => {},
    loadChart: () => {},
    buyForm: () => {},
    alertForm: () => {},
    renderFeatured: () => {
      const st = ctx.__get().state;
      featuredGrid.className = st.homeView === 'list' ? 'market-list-mode' : 'market-grid';
      featuredGrid.innerHTML = (st.featured || []).map((id) => `<article class="market-card" data-detail="${id}"></article>`).join('');
    },
    renderAll: () => {
      ctx.renderFeatured();
      ctx.renderWatch();
    },
    openModal: (title, bodyHtml, opt = {}) => {
      modalTitle.textContent = title;
      modalBody.innerHTML = bodyHtml;
      modalBackdrop.classList.add('open');
      modalOnClose = typeof opt.onClose === 'function' ? opt.onClose : null;
    },
    closeModal: (skipOnClose = false) => {
      modalBackdrop.classList.remove('open');
      activeDetailId = null;
      ctx.activeDetailId = null;
      const cb = modalOnClose;
      modalOnClose = null;
      if (!skipOnClose && typeof cb === 'function') cb();
    },
    toast: (msg) => { toasts.push(String(msg)); },
    toasts,
    putCalls,
    Set, Map, Array, String, Number, Object, Boolean, Math, Date, JSON, Promise, Error
  };

  // Extract actual production logic from src/index.html
  const partClientConsts = sliceBetween('const CLIENT_ASSET_ID_RE=', 'let assets=');
  const partState = sliceBetween('const PORTFOLIO_UNIT_IDS=', 'function toast(t){');
  const partSnaps = sliceBetween('function loadSnapshotsFor(email){', 'function snapshot(){');
  const partPickerAndSync = sliceBetween('const PICKER_BATCH_SIZE=60;', 'const faDigits=v=>');
  const partGoogle = sliceBetween('function handleGoogleSignIn(', 'const authLogin =');
  const partRenderWatch = sliceBetween('function renderWatch(){', 'function renderAllocation(');
  const partDetail = sliceBetween('function detail(id) {', 'function setupFeaturedDrag(){');
  const partToggleWatch = sliceBetween('function toggleWatch(id){', 'function download(');

  // Replace internal toast definition omitted by slice and expose let bindings on ctx for assertions
  const fullCode = [
    partClientConsts,
    partState,
    partSnaps,
    partPickerAndSync,
    partGoogle,
    partRenderWatch,
    partDetail,
    partToggleWatch,
    `
    globalThis.__get = () => ({
      state,
      snapshots,
      remoteRevision,
      syncDirty,
      syncBlocked,
      syncConflict,
      needsAfterLoginRetry,
      activeDetailId,
      DEFAULT_FEATURED,
      GUEST_STATE_KEY,
      GUEST_SNAP_KEY,
      acctStateKey,
      acctSnapKey,
      acctGuestDismissKey
    });
    globalThis.__setSnapshots = (arr) => { snapshots = arr; saveSnapshotsFor(state.ownerEmail, snapshots); };
    `
  ].join('\n');

  vm.createContext(ctx);
  vm.runInContext(fullCode, ctx);
  // Hydrate initial snapshots matching runtime boot
  vm.runInContext('snapshots = loadSnapshotsFor(state.ownerEmail);', ctx);

  return {
    ctx,
    get: () => {
      const g = ctx.__get();
      return {
        ...g,
        state: JSON.parse(JSON.stringify(g.state)),
        snapshots: JSON.parse(JSON.stringify(g.snapshots))
      };
    },
    rawState: () => ctx.__get().state,
    root,
    modalBackdrop,
    modalTitle,
    modalBody,
    homeWatchList,
    homeWatchCount,
    featuredGrid,
    toasts,
    putCalls,
    fetchLog,
    locationObj,
    storage,
    cookies
  };
}

async function createRealUserSession(db, env, cookies, { id, email, name, password = 'StrongPass!123' }) {
  const nowSec = Math.floor(Date.now() / 1000);
  const ph = await hashPassword(password, env);
  db.prepare('INSERT OR REPLACE INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?)')
    .run(id, email.toLowerCase(), name, ph, nowSec);
  const loginRes = await worker.fetch(
    new Request('https://darayi.example/api/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'cf-connecting-ip': '198.51.100.77',
        'x-requested-with': 'XMLHttpRequest'
      },
      body: JSON.stringify({ email, password })
    }),
    env
  );
  assert.equal(loginRes.status, 200, `Login for ${email} must succeed`);
  const loginJson = await loginRes.json();
  const sc = loginRes.headers.get('set-cookie') || '';
  const m = sc.match(/^sid=([^;]+)/);
  if (m && m[1]) cookies.set('sid', m[1]);
  return loginJson.token || (m ? m[1] : '');
}

test('Scenario 1: Guest with 3 trades, custom featured, watchlist, alerts, settings, and snapshots auto-migrates on first Email registration AND Google OAuth login', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./migrations/004_schema_reconcile.sql', import.meta.url), 'utf8'));
  db.exec(fs.readFileSync(new URL('./migrations/005_android_app_auth.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);
  const env = {
    DB,
    APP_URL: 'https://darayi.example',
    AUTH_SECRET: 'test-auth-secret-key-minimum-32-chars!!',
    GOOGLE_CLIENT_ID: 'cid-test',
    GOOGLE_CLIENT_SECRET: 'csec-test'
  };

  // --- Part A: First-time Email Registration ---
  const storageA = new Map();
  const cookiesA = new Map();
  const clientA = createClientHarness({ workerEnv: env, storage: storageA, cookies: cookiesA });

  // Guest enters 3 trades (buy, transfer, sell), custom featured + order + list view, watchlist, alert, settings, snapshots
  const stA = clientA.rawState();
  stA.holdings = [
    { id: 'tx_g1', assetId: 'usd', side: 'buy', qty: 100, buyPrice: 80000, fee: 0, wallet: 'کیف اصلی', toWallet: '', date: '1404/01/10', createdAt: 1000, note: 'خرید دلار مهمان' },
    { id: 'tx_g2', assetId: 'usd', side: 'transfer', qty: 40, buyPrice: 80000, fee: 0, wallet: 'کیف اصلی', toWallet: 'صندوق', date: '1404/01/11', createdAt: 2000, note: 'انتقال به صندوق' },
    { id: 'tx_g3', assetId: 'gold18', side: 'buy', qty: 5, buyPrice: 6200000, fee: 10000, wallet: 'کیف اصلی', toWallet: '', date: '1404/01/12', createdAt: 3000, note: 'خرید طلا' }
  ];
  stA.watch = ['btc', 'eth', 'gold18'];
  stA.featured = ['btc', 'gold18', 'usd', 'eur'];
  stA.featuredCustomized = true;
  stA.homeView = 'list';
  stA.portfolioUnit = 'usd';
  stA.theme = 'dark';
  stA.alerts = [{ id: 'al_g1', assetId: 'btc', direction: 'above', price: 100000, currency: 'USDT', attempts: 0, triggeredAt: null }];
  clientA.ctx.persist();
  clientA.ctx.__setSnapshots([[1710000000, 15000000], [1710086400, 16500000]]);

  // Register a brand-new user and issue real Worker HMAC-signed session (simulating /api/auth/register/verify result)
  const emailA = 'newuser@example.com';
  const userIdA = 'u_new_email_1';
  await createRealUserSession(db, env, cookiesA, { id: userIdA, email: emailA, name: 'کاربر جدید' });

  // Trigger checkSession() -> switchAccountContext() -> afterLogin() (exact path after register/verify!)
  await clientA.ctx.checkSession(true);

  const afterA = clientA.get();
  assert.equal(afterA.state.user?.email, emailA);
  assert.equal(afterA.state.holdings.length, 3, 'All 3 guest trades must be preserved after first registration');
  assert.deepEqual(afterA.state.watch, ['btc', 'eth', 'gold18']);
  assert.deepEqual(afterA.state.featured, ['btc', 'gold18', 'usd', 'eur'], 'Featured order must be preserved');
  assert.equal(afterA.state.homeView, 'list');
  assert.equal(afterA.state.portfolioUnit, 'usd');
  assert.equal(afterA.state.theme, 'dark');
  assert.equal(afterA.state.alerts.length, 1);
  assert.equal(afterA.snapshots.length, 2, 'Guest valuation snapshots must be migrated');
  assert.equal(afterA.state.dirty, false, 'Migrated data must be cleanly synced to server');
  assert.equal(afterA.state.pendingGuestCleanup, false);
  assert.equal(storageA.has(afterA.GUEST_STATE_KEY), false, 'Guest backup must be deleted only after confirmed server save');

  // Verify persisted in D1 on server!
  const { data: srvDataA } = await loadData(env, userIdA);
  assert.equal(srvDataA.holdings.length, 3);
  assert.deepEqual(srvDataA.watch, ['btc', 'eth', 'gold18']);
  assert.deepEqual(srvDataA.featured, ['btc', 'gold18', 'usd', 'eur']);
  assert.equal(srvDataA.settings.homeView, 'list');
  assert.equal(srvDataA.settings.portfolioUnit, 'usd');
  assert.equal(srvDataA.settings.theme, 'dark');
  assert.equal(srvDataA.alerts.length, 1);

  // Simulate full browser page refresh with the same localStorage & cookie
  const clientAReloaded = createClientHarness({ workerEnv: env, storage: storageA, cookies: cookiesA });
  await clientAReloaded.ctx.checkSession(false);
  const reloadedA = clientAReloaded.get();
  assert.equal(reloadedA.state.holdings.length, 3);
  assert.deepEqual(reloadedA.state.featured, ['btc', 'gold18', 'usd', 'eur']);
  assert.equal(reloadedA.state.homeView, 'list');
  assert.equal(reloadedA.state.portfolioUnit, 'usd');
  assert.deepEqual(reloadedA.state.watch, ['btc', 'eth', 'gold18']);
  assert.equal(reloadedA.snapshots.length, 2);

  // --- Part B: First-time Google OAuth Login ---
  const storageG = new Map();
  const cookiesG = new Map();
  const clientG1 = createClientHarness({ workerEnv: env, storage: storageG, cookies: cookiesG });

  // Guest creates trades + featured + watch + snapshots
  const stG = clientG1.rawState();
  stG.holdings = [
    { id: 'tx_goog1', assetId: 'btc', side: 'buy', qty: 0.25, buyPrice: 90000, fee: 5, wallet: 'صرافی', toWallet: '', date: '1404/02/01', createdAt: 4000, note: 'گوگل تست' }
  ];
  stG.watch = ['sol', 'usd'];
  stG.featured = ['sol', 'btc', 'usd'];
  stG.featuredCustomized = true;
  stG.homeView = 'list';
  clientG1.ctx.persist();
  clientG1.ctx.__setSnapshots([[1710200000, 99000000]]);

  // Click Google sign-in: must flush guest snapshot to GUEST_STATE_KEY and GUEST_SNAP_KEY before redirecting
  clientG1.ctx.handleGoogleSignIn();
  assert.equal(clientG1.locationObj.href, '/api/auth/google/start');
  assert.equal(storageG.has('darayi-guest-v1'), true, 'Google redirect must persist guest state first');
  assert.equal(storageG.has('darayi-valuations-guest-v1'), true, 'Google redirect must persist guest snapshots first');

  // Simulate return from Google OAuth callback creating a brand-new Google user with real signed session cookie
  const emailG = 'google-new@example.com';
  const userIdG = 'u_new_google_1';
  await createRealUserSession(db, env, cookiesG, { id: userIdG, email: emailG, name: 'کاربر گوگل' });

  // Fresh page load after Google OAuth redirect back to /
  const clientG2 = createClientHarness({ workerEnv: env, storage: storageG, cookies: cookiesG });
  await clientG2.ctx.checkSession(false);

  const afterG = clientG2.get();
  assert.equal(afterG.state.user?.email, emailG);
  assert.equal(afterG.state.holdings.length, 1);
  assert.equal(afterG.state.holdings[0].id, 'tx_goog1');
  assert.deepEqual(afterG.state.watch, ['sol', 'usd']);
  assert.deepEqual(afterG.state.featured, ['sol', 'btc', 'usd']);
  assert.equal(afterG.state.homeView, 'list');
  assert.equal(afterG.snapshots.length, 1);
  assert.equal(storageG.has('darayi-guest-v1'), false, 'Guest backup cleaned after confirmed Google account server save');

  const { data: srvDataG } = await loadData(env, userIdG);
  assert.equal(srvDataG.holdings.length, 1);
  assert.deepEqual(srvDataG.watch, ['sol', 'usd']);
  assert.deepEqual(srvDataG.featured, ['sol', 'btc', 'usd']);
  assert.equal(srvDataG.settings.homeView, 'list');
});

test('Scenario 2: Existing server account + differing guest data opens comparison modal and supports Merge (no duplicates), Server, and Local choices', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./migrations/004_schema_reconcile.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);
  const env = { DB, APP_URL: 'https://darayi.example', AUTH_SECRET: 'test-auth-secret-key-minimum-32-chars!!' };

  const email = 'existing@example.com';
  const userId = 'u_existing_1';
  const baseCookies = new Map();
  await createRealUserSession(db, env, baseCookies, { id: userId, email, name: 'کاربر قدیمی' });
  const sessToken = baseCookies.get('sid');

  // Seed existing server data with 1 holding + 1 duplicate-candidate holding + watch + alert
  await saveData(env, userId, {
    holdings: [
      { id: 'tx_srv_1', assetId: 'gold18', side: 'buy', qty: 2, buyPrice: 6000000, fee: 0, wallet: 'اصلی', toWallet: '', date: '1404/01/01', createdAt: 100, note: 'سرور' },
      { id: 'tx_shared', assetId: 'usd', side: 'buy', qty: 50, buyPrice: 80000, fee: 0, wallet: 'اصلی', toWallet: '', date: '1404/01/02', createdAt: 200, note: 'مشترک' }
    ],
    watch: ['gold18', 'usd'],
    featured: ['gold18', 'usd'],
    alerts: [{ id: 'al_srv_1', assetId: 'gold18', direction: 'above', price: 7000000, currency: 'IRT' }],
    settings: { theme: 'light', unit: 'toman', portfolioUnit: 'toman', homeView: 'grid', privacy: false, filter: 'all' }
  });

  // --- Sub-case A: User chooses Merge (#syncMerge) ---
  const storageMerge = new Map();
  const cookiesMerge = new Map([['sid', sessToken]]);
  const clientM = createClientHarness({ workerEnv: env, storage: storageMerge, cookies: cookiesMerge });
  const stM = clientM.rawState();
  stM.holdings = [
    // Exact duplicate of tx_shared with different id to verify content-fingerprint deduplication!
    { id: 'tx_dup_copy', assetId: 'usd', side: 'buy', qty: 50, buyPrice: 80000, fee: 0, wallet: 'اصلی', toWallet: '', date: '1404/01/02', createdAt: 200, note: 'مشترک' },
    { id: 'tx_guest_new', assetId: 'btc', side: 'buy', qty: 0.1, buyPrice: 92000, fee: 1, wallet: 'صرافی', toWallet: '', date: '1404/01/05', createdAt: 500, note: 'مهمان' }
  ];
  stM.watch = ['btc', 'usd'];
  stM.featured = ['btc', 'eth', 'usd'];
  stM.featuredCustomized = true;
  stM.alerts = [{ id: 'al_g_1', assetId: 'btc', direction: 'above', price: 110000, currency: 'USDT', attempts: 0, triggeredAt: null }];
  clientM.ctx.persist();

  await clientM.ctx.checkSession(false);

  // Conflict modal MUST be open with all 3 choices
  assert.equal(clientM.modalBackdrop.classList.contains('open'), true, 'Conflict modal must open when both server and guest have data');
  const mergeBtn = clientM.root.querySelector('#syncMerge');
  const srvBtn = clientM.root.querySelector('#syncUseServer');
  const localBtn = clientM.root.querySelector('#syncUseLocal');
  assert.ok(mergeBtn && srvBtn && localBtn, 'Conflict modal must expose Merge, Server, and Local buttons');

  // Click Merge and await async handler
  await mergeBtn.onclick();
  assert.equal(clientM.modalBackdrop.classList.contains('open'), false);
  const merged = clientM.get().state;
  assert.equal(merged.holdings.length, 3, 'Merge must combine server + guest without duplicating tx_shared (2 + 1 = 3)');
  assert.deepEqual(merged.watch, ['gold18', 'usd', 'btc']);
  assert.equal(merged.alerts.length, 2);
  assert.equal(storageMerge.has('darayi-guest-v1'), false, 'Guest backup cleaned after confirmed merge push');

  const { data: srvAfterMerge } = await loadData(env, userId);
  assert.equal(srvAfterMerge.holdings.length, 3);
  assert.deepEqual(srvAfterMerge.watch, ['gold18', 'usd', 'btc']);

  // --- Sub-case B: User chooses Use Server (#syncUseServer) ---
  const storageSrv = new Map();
  const cookiesSrv = new Map([['sid', sessToken]]);
  const clientS = createClientHarness({ workerEnv: env, storage: storageSrv, cookies: cookiesSrv });
  clientS.rawState().holdings = [
    { id: 'tx_g_only', assetId: 'eth', side: 'buy', qty: 1, buyPrice: 3000, fee: 0, wallet: 'اصلی', toWallet: '', date: '1404/01/09', createdAt: 900, note: '' }
  ];
  clientS.ctx.persist();
  await clientS.ctx.checkSession(false);
  assert.equal(clientS.modalBackdrop.classList.contains('open'), true);
  clientS.root.querySelector('#syncUseServer').onclick();
  assert.equal(clientS.get().state.holdings.length, 3, 'Use Server applies server holdings');
  assert.equal(clientS.get().state.holdings.some((h) => h.id === 'tx_g_only'), false);

  // --- Sub-case C: User chooses Replace with Local (#syncUseLocal) ---
  const storageLoc = new Map();
  const cookiesLoc = new Map([['sid', sessToken]]);
  const clientL = createClientHarness({ workerEnv: env, storage: storageLoc, cookies: cookiesLoc });
  clientL.rawState().holdings = [
    { id: 'tx_loc_replace', assetId: 'sol', side: 'buy', qty: 12, buyPrice: 180, fee: 0, wallet: 'اصلی', toWallet: '', date: '1404/01/15', createdAt: 1500, note: '' }
  ];
  clientL.ctx.persist();
  await clientL.ctx.checkSession(false);
  assert.equal(clientL.modalBackdrop.classList.contains('open'), true);
  await clientL.root.querySelector('#syncUseLocal').onclick();
  assert.equal(clientL.get().state.holdings.length, 1);
  assert.equal(clientL.get().state.holdings[0].id, 'tx_loc_replace');
  const { data: srvAfterLoc } = await loadData(env, userId);
  assert.equal(srvAfterLoc.holdings.length, 1);
  assert.equal(srvAfterLoc.holdings[0].id, 'tx_loc_replace');
});

test('Scenario 3: Watchlist is unified with dashboard featured list — adding/removing from Asset Detail updates dashboard #featuredGrid, management modal, and persists across refresh', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./migrations/004_schema_reconcile.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);
  const env = { DB, APP_URL: 'https://darayi.example', AUTH_SECRET: 'test-auth-secret-key-minimum-32-chars!!' };

  const storage = new Map();
  const client1 = createClientHarness({ workerEnv: env, storage });

  // Open detail modal for SOL (not in DEFAULT_FEATURED)
  client1.ctx.detail('sol');
  assert.equal(client1.modalBackdrop.classList.contains('open'), true);
  const watchBtn = client1.root.querySelector('#detailWatch');
  assert.ok(watchBtn, 'Asset detail modal must contain #detailWatch button');
  assert.equal(watchBtn.getAttribute('aria-pressed'), 'false');
  assert.ok(watchBtn.innerHTML.includes('<svg') && watchBtn.getAttribute('aria-label') === 'افزودن به واچ‌لیست');

  // Click Add to Watchlist -> must add directly into state.featured + state.watch + #featuredGrid on dashboard!
  watchBtn.click();
  assert.equal(client1.get().state.featured.includes('sol'), true, 'SOL must be added to dashboard watchlist (state.featured)');
  assert.deepEqual(client1.get().state.watch, client1.get().state.featured, 'state.watch must stay unified with state.featured');
  assert.equal(watchBtn.getAttribute('aria-pressed'), 'true', 'Button state must update live without reload');
  assert.equal(watchBtn.classList.contains('detail-watch-active'), true);
  assert.ok(watchBtn.innerHTML.includes('<svg') && watchBtn.getAttribute('aria-label') === 'حذف از واچ‌لیست');
  assert.ok(client1.featuredGrid.innerHTML.includes('data-detail="sol"'), 'Dashboard #featuredGrid must render SOL immediately');

  // Open management modal ("مدیریت واچ‌لیست") and verify SOL is checked there too
  client1.ctx.closeModal();
  client1.ctx.featuredPicker();
  assert.equal(client1.modalTitle.textContent, 'مدیریت واچ‌لیست');
  assert.equal(client1.root.querySelector('[data-feat="sol"]').getAttribute('aria-checked'), 'true');
  client1.ctx.closeModal();

  // Simulate full browser refresh
  const client2 = createClientHarness({ workerEnv: env, storage });
  client2.ctx.renderAll();
  assert.equal(client2.get().state.featured.includes('sol'), true, 'Watchlist must persist across page refresh');
  assert.ok(client2.featuredGrid.innerHTML.includes('data-detail="sol"'));

  // Reopen SOL detail after refresh -> must show "حذف از واچ‌لیست" and remove on click
  client2.ctx.detail('sol');
  const watchBtn2 = client2.root.querySelector('#detailWatch');
  assert.equal(watchBtn2.getAttribute('aria-pressed'), 'true');
  assert.ok(watchBtn2.innerHTML.includes('<svg') && watchBtn2.getAttribute('aria-label') === 'حذف از واچ‌لیست');
  watchBtn2.click();
  assert.equal(client2.get().state.featured.includes('sol'), false);
  assert.equal(client2.get().state.watch.includes('sol'), false);
  assert.equal(watchBtn2.getAttribute('aria-pressed'), 'false');
  assert.ok(watchBtn2.innerHTML.includes('<svg') && watchBtn2.getAttribute('aria-label') === 'افزودن به واچ‌لیست');
  assert.equal(client2.featuredGrid.innerHTML.includes('data-detail="sol"'), false);
});

test('Scenario 4: مدیریت واچ‌لیست modal saves custom selection, order, and grid/list homeView (guest + logged-in sync), supports Cancel, and CSS prevents footer clipping', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./migrations/004_schema_reconcile.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);
  const env = { DB, APP_URL: 'https://darayi.example', AUTH_SECRET: 'test-auth-secret-key-minimum-32-chars!!' };

  // Verify CSS fix prevents #featSave footer clipping inside .modal:has(#featList)
  const html = assembleFrontendHtml();
  assert.ok(html.includes('.modal:has(#featList) #modalBody'), 'Modal body must use flex column + min-height:0');
  assert.ok(html.includes('.modal:has(#featList) .asset-picker'), 'Asset picker wrapper must use flex:1 + min-height:0');

  // Create logged-in user with real signed session
  const email = 'feat@example.com';
  const userId = 'u_feat_1';
  const storage = new Map();
  const cookies = new Map();
  await createRealUserSession(db, env, cookies, { id: userId, email, name: 'کاربر منتخب' });
  const client1 = createClientHarness({ workerEnv: env, storage, cookies });
  await client1.ctx.checkSession(false);

  // Open featuredPicker -> verify title is "مدیریت واچ‌لیست", change view to list and toggle an item -> click Cancel -> MUST NOT persist!
  client1.ctx.featuredPicker();
  assert.equal(client1.modalTitle.textContent, 'مدیریت واچ‌لیست');
  const origFeatured = client1.get().state.featured.slice();
  const listToggleBtn = client1.root.querySelector('[data-home-view="list"]');
  listToggleBtn.click();
  client1.root.querySelector('[data-feat="sol"]').click();
  client1.root.querySelector('#featCancel').click();
  assert.equal(client1.get().state.homeView, 'grid', 'Cancel must not mutate state.homeView');
  assert.deepEqual(client1.get().state.featured, origFeatured, 'Cancel must not mutate state.featured');

  // Reopen featuredPicker -> deselect coin, cad, try, gbp, eur, usdt, gold18 and add sol, eth -> set list view -> Save
  client1.ctx.featuredPicker();
  for (const id of ['coin', 'cad', 'try', 'gbp', 'eur', 'usdt', 'gold18']) {
    client1.root.querySelector(`[data-feat="${id}"]`).click();
  }
  client1.root.querySelector('[data-feat="sol"]').click();
  client1.root.querySelector('[data-feat="eth"]').click();
  client1.root.querySelector('[data-home-view="list"]').click();
  client1.root.querySelector('#featSave').click();

  // Wait for immediate pushRemote() flush triggered by #featSave
  await new Promise((r) => setTimeout(r, 30));

  const expectedOrder = ['usd', 'btc', 'aed', 'chf', 'cny', 'aud', 'sar', 'kwd', 'bahar', 'sol', 'eth'];
  assert.deepEqual(client1.get().state.featured, expectedOrder, 'Watchlist selection and exact order must be saved');
  assert.deepEqual(client1.get().state.watch, expectedOrder, 'state.watch must match unified watchlist');
  assert.equal(client1.get().state.homeView, 'list', 'Dashboard homeView must be saved');
  assert.equal(client1.get().state.featuredCustomized, true);
  assert.equal(client1.featuredGrid.className, 'market-list-mode');
  assert.equal(client1.modalBackdrop.classList.contains('open'), false);
  assert.ok(client1.putCalls.length >= 1, 'Logged-in #featSave must immediately PUT /api/me/data');

  // Verify saved on server (D1)
  const { data: srvFeat } = await loadData(env, userId);
  assert.deepEqual(srvFeat.featured, expectedOrder);
  assert.deepEqual(srvFeat.watch, expectedOrder);
  assert.equal(srvFeat.settings.homeView, 'list');

  // Reopen modal and verify selections + list toggle reflect saved state
  client1.ctx.featuredPicker();
  assert.equal(client1.root.querySelector('[data-feat="sol"]').getAttribute('aria-checked'), 'true');
  assert.equal(client1.root.querySelector('[data-feat="gold18"]').getAttribute('aria-checked'), 'false');
  assert.equal(client1.root.querySelector('[data-home-view="list"]').getAttribute('aria-pressed'), 'true');
  client1.ctx.closeModal();

  // Simulate full browser refresh and verify persisted from both localStorage and server
  const client2 = createClientHarness({ workerEnv: env, storage, cookies });
  await client2.ctx.checkSession(false);
  assert.deepEqual(client2.get().state.featured, expectedOrder);
  assert.equal(client2.get().state.homeView, 'list');
});

test('Scenario 5: Server disconnect during guest migration and edits preserves local data and guest backup, then syncs cleanly upon reconnect', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./migrations/004_schema_reconcile.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);
  const env = { DB, APP_URL: 'https://darayi.example', AUTH_SECRET: 'test-auth-secret-key-minimum-32-chars!!' };

  const email = 'offline-test@example.com';
  const userId = 'u_offline_1';
  const storage = new Map();
  const cookies = new Map();
  await createRealUserSession(db, env, cookies, { id: userId, email, name: 'کاربر آفلاین' });
  const network = { offline: false, failPut: true }; // GET works, PUT fails with 503 simulating server drop mid-migration

  const client = createClientHarness({ workerEnv: env, storage, cookies, network });

  // Guest creates trade + watchlist + custom featured
  const st = client.rawState();
  st.holdings = [
    { id: 'tx_off_1', assetId: 'usd', side: 'buy', qty: 200, buyPrice: 84000, fee: 0, wallet: 'اصلی', toWallet: '', date: '1404/03/01', createdAt: 7000, note: 'تست قطع اتصال' }
  ];
  st.watch = ['btc'];
  st.featured = ['btc', 'usd'];
  st.featuredCustomized = true;
  client.ctx.persist();

  // First login happens while PUT /api/me/data fails (503)
  await client.ctx.checkSession(false);

  const mid = client.get();
  assert.equal(mid.state.holdings.length, 1, 'Local migrated trade must remain intact on PUT failure');
  assert.deepEqual(mid.state.watch, ['btc']);
  assert.deepEqual(mid.state.featured, ['btc', 'usd']);
  assert.equal(mid.state.dirty, true, 'dirty flag must stay true until server confirms');
  assert.equal(mid.state.pendingGuestCleanup, true, 'pendingGuestCleanup must stay true until server confirms');
  assert.equal(storage.has('darayi-guest-v1'), true, 'Guest backup MUST NOT be deleted when server save fails');

  // While still offline, user adds ETH to unified watchlist
  network.offline = true;
  client.ctx.toggleWatch('eth');
  assert.deepEqual(client.get().state.featured, ['btc', 'usd', 'eth']);
  assert.deepEqual(client.get().state.watch, ['btc', 'usd', 'eth']);

  // Server reconnects! Trigger pushRemote() (as window online event does)
  network.offline = false;
  network.failPut = false;
  const ok = await client.ctx.pushRemote();
  assert.equal(ok, true, 'Reconnect sync must succeed');

  const recovered = client.get();
  assert.equal(recovered.state.dirty, false);
  assert.equal(recovered.state.pendingGuestCleanup, false);
  assert.equal(storage.has('darayi-guest-v1'), false, 'Guest backup deleted only AFTER confirmed server sync');

  // Verify server has ALL data (migrated guest trade + unified watchlist with offline edit)
  const { data: srvRecovered } = await loadData(env, userId);
  assert.equal(srvRecovered.holdings.length, 1);
  assert.equal(srvRecovered.holdings[0].id, 'tx_off_1');
  assert.deepEqual(srvRecovered.watch, ['btc', 'usd', 'eth']);
  assert.deepEqual(srvRecovered.featured, ['btc', 'usd', 'eth']);
});

test('Scenario 6 (Stage 1): Two logged-in devices edit the same portfolio concurrently -> Device B gets 409, opens conflict modal, preserves both devices data, and Merge saves all trades', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./migrations/004_schema_reconcile.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);
  const env = { DB, APP_URL: 'https://darayi.example', AUTH_SECRET: 'test-auth-secret-key-minimum-32-chars!!' };

  const email = 'two-devices@example.com';
  const userId = 'u_two_dev_1';
  const cookiesA = new Map();
  const cookiesB = new Map();
  const tokA = await createRealUserSession(db, env, cookiesA, { id: userId, email, name: 'کاربر دو دستگاهه' });
  cookiesB.set('sid', tokA);

  // Seed initial shared portfolio on server
  await saveData(env, userId, {
    baseRevision: 0,
    holdings: [
      { id: 'tx_init', assetId: 'usd', side: 'buy', qty: 100, buyPrice: 82000, fee: 0, wallet: 'اصلی', toWallet: '', date: '1404/02/01', createdAt: 1000, note: 'معامله پایه' }
    ],
    watch: ['usd'],
    featured: ['usd'],
    alerts: [],
    settings: { theme: 'light', unit: 'toman', portfolioUnit: 'toman', homeView: 'grid', privacy: false, filter: 'all' }
  });

  const clientA = createClientHarness({ workerEnv: env, storage: new Map(), cookies: cookiesA });
  const clientB = createClientHarness({ workerEnv: env, storage: new Map(), cookies: cookiesB });
  await clientA.ctx.checkSession(false);
  await clientB.ctx.checkSession(false);

  const initialRev = clientA.get().remoteRevision;
  assert.ok(initialRev > 0);
  assert.equal(clientB.get().remoteRevision, initialRev, 'Both devices must start on the same server revision');

  // Device A edits and pushes first -> succeeds and advances server revision
  clientA.rawState().holdings.push({
    id: 'tx_dev_a', assetId: 'gold18', side: 'buy', qty: 4, buyPrice: 6400000, fee: 0, wallet: 'اصلی', toWallet: '', date: '1404/02/02', createdAt: 2000, note: 'تغییر دستگاه اول'
  });
  clientA.ctx.persist();
  const pushedA = await clientA.ctx.pushRemote();
  assert.equal(pushedA, true, 'Device A save must succeed');
  const revAfterA = clientA.get().remoteRevision;
  assert.ok(revAfterA > initialRev);

  // Device B (still on initialRev before 4-min pollRemote runs) makes a concurrent edit and pushes
  clientB.rawState().holdings.push({
    id: 'tx_dev_b', assetId: 'btc', side: 'buy', qty: 0.25, buyPrice: 94000, fee: 0, wallet: 'اصلی', toWallet: '', date: '1404/02/03', createdAt: 3000, note: 'تغییر دستگاه دوم'
  });
  clientB.ctx.persist();
  const pushedB = await clientB.ctx.pushRemote();

  // Device B MUST hit 409, open conflict modal, and NEVER overwrite Device A or drop Device B's data
  assert.equal(pushedB, false, 'Device B stale push must be rejected with 409');
  assert.equal(clientB.get().syncConflict, true, 'Device B must enter syncConflict state on 409');
  assert.equal(clientB.modalBackdrop.classList.contains('open'), true, 'Conflict resolution modal must open on Device B');
  assert.ok(clientB.modalTitle.textContent.includes('تضاد در همگام‌سازی'), `Expected conflict modal title, got: ${clientB.modalTitle.textContent}`);

  const mergeBtn = clientB.root.querySelector('#syncMerge');
  const srvBtn = clientB.root.querySelector('#syncUseServer');
  const localBtn = clientB.root.querySelector('#syncUseLocal');
  assert.ok(mergeBtn && srvBtn && localBtn, 'Conflict modal must present Merge, Use Server, and Use Local choices');

  // Verify server still preserves Device A's data untouched
  const { data: srvOnConflict } = await loadData(env, userId, true);
  assert.deepEqual(
    srvOnConflict.holdings.map((h) => h.id).sort(),
    ['tx_dev_a', 'tx_init'],
    'Newer server data from Device A must NOT be overwritten on 409'
  );
  // Verify Device B still preserves its own unsaved local edit
  assert.deepEqual(
    clientB.get().state.holdings.map((h) => h.id).sort(),
    ['tx_dev_b', 'tx_init'],
    'Device B local trade must NOT be auto-deleted on 409'
  );

  // User chooses Merge on Device B -> all 3 trades saved cleanly with zero data loss
  await mergeBtn.onclick();
  assert.equal(clientB.modalBackdrop.classList.contains('open'), false);
  assert.equal(clientB.get().syncConflict, false);
  assert.equal(clientB.get().syncDirty, false);
  assert.deepEqual(
    clientB.get().state.holdings.map((h) => h.id).sort(),
    ['tx_dev_a', 'tx_dev_b', 'tx_init']
  );

  const { data: srvAfterMerge } = await loadData(env, userId, true);
  assert.deepEqual(
    srvAfterMerge.holdings.map((h) => h.id).sort(),
    ['tx_dev_a', 'tx_dev_b', 'tx_init'],
    'Server must contain merged trades from both devices without duplicates'
  );

  // When Device A later polls (e.g. 4-min timer or tab return), it cleanly picks up the merged state
  await clientA.ctx.pollRemote();
  assert.deepEqual(
    clientA.get().state.holdings.map((h) => h.id).sort(),
    ['tx_dev_a', 'tx_dev_b', 'tx_init']
  );

  // Sub-check: On 409, choosing "Use Server" (#syncUseServer) must apply server data (never wipe to empty!)
  clientA.rawState().holdings.push({
    id: 'tx_dev_a_latest', assetId: 'eur', side: 'buy', qty: 50, buyPrice: 91000, fee: 0, wallet: 'اصلی', toWallet: '', date: '1404/02/04', createdAt: 4000, note: ''
  });
  clientA.ctx.persist();
  assert.equal(await clientA.ctx.pushRemote(), true);

  clientB.rawState().holdings.push({
    id: 'tx_dev_b_discard', assetId: 'sol', side: 'buy', qty: 5, buyPrice: 180, fee: 0, wallet: 'اصلی', toWallet: '', date: '1404/02/05', createdAt: 5000, note: ''
  });
  clientB.ctx.persist();
  assert.equal(await clientB.ctx.pushRemote(), false);
  const useSrvBtn = clientB.root.querySelector('#syncUseServer');
  assert.ok(useSrvBtn);
  assert.ok(clientB.modalBody.innerHTML.includes('استفاده از اطلاعات حساب ابری'));
  useSrvBtn.onclick();
  assert.deepEqual(
    clientB.get().state.holdings.map((h) => h.id).sort(),
    ['tx_dev_a', 'tx_dev_a_latest', 'tx_dev_b', 'tx_init'],
    'Use Server on 409 must apply newer server data instead of wiping account empty'
  );
});

test('Scenario 7 (Stage 1): Direct pollRemote() while syncDirty === true sends ZERO network requests and keeps unsaved local edits intact', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./migrations/004_schema_reconcile.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);
  const env = { DB, APP_URL: 'https://darayi.example', AUTH_SECRET: 'test-auth-secret-key-minimum-32-chars!!' };

  const email = 'dirty-poll@example.com';
  const userId = 'u_dirty_poll_1';
  const cookies = new Map();
  await createRealUserSession(db, env, cookies, { id: userId, email, name: 'کاربر در حال ویرایش' });

  await saveData(env, userId, {
    baseRevision: 0,
    holdings: [
      { id: 'tx_base', assetId: 'usd', side: 'buy', qty: 50, buyPrice: 80000, fee: 0, wallet: 'اصلی', toWallet: '', date: '1404/02/01', createdAt: 1000, note: '' }
    ],
    watch: ['usd'],
    featured: ['usd'],
    alerts: [],
    settings: { theme: 'light', unit: 'toman', portfolioUnit: 'toman', homeView: 'grid', privacy: false, filter: 'all' }
  });

  const client = createClientHarness({ workerEnv: env, storage: new Map(), cookies });
  await client.ctx.checkSession(false);
  const revBefore = client.get().remoteRevision;
  assert.ok(revBefore > 0);

  // Simulate another device advancing server state while this client is about to edit locally
  await saveData(env, userId, {
    baseRevision: revBefore,
    holdings: [
      { id: 'tx_base', assetId: 'usd', side: 'buy', qty: 50, buyPrice: 80000, fee: 0, wallet: 'اصلی', toWallet: '', date: '1404/02/01', createdAt: 1000, note: '' },
      { id: 'tx_remote_newer', assetId: 'eur', side: 'buy', qty: 200, buyPrice: 91000, fee: 0, wallet: 'اصلی', toWallet: '', date: '1404/02/04', createdAt: 2000, note: '' }
    ],
    watch: ['usd', 'eur'],
    featured: ['usd', 'eur'],
    alerts: [],
    settings: { theme: 'dark', unit: 'toman', portfolioUnit: 'toman', homeView: 'grid', privacy: false, filter: 'all' }
  });

  // Local user creates an unsaved edit -> persist() marks syncDirty = true (without flushing pushRemote yet)
  client.rawState().holdings.push({
    id: 'tx_local_unsaved', assetId: 'sol', side: 'buy', qty: 10, buyPrice: 185, fee: 0, wallet: 'اصلی', toWallet: '', date: '1404/02/05', createdAt: 3000, note: 'تغییر محلی ذخیره‌نشده'
  });
  client.ctx.persist();
  assert.equal(client.get().syncDirty, true, 'Local edit must set syncDirty = true');
  assert.equal(client.get().state.dirty, true);

  // Clear fetch log and invoke pollRemote() directly
  client.fetchLog.length = 0;
  await client.ctx.pollRemote();

  // MUST send ZERO network requests and leave local unsaved edits completely untouched
  assert.equal(client.fetchLog.length, 0, 'pollRemote() must send ZERO network requests while syncDirty is true');
  assert.equal(client.get().syncDirty, true);
  assert.equal(client.get().remoteRevision, revBefore, 'remoteRevision must remain unchanged so subsequent pushRemote detects conflict');
  assert.deepEqual(
    client.get().state.holdings.map((h) => h.id).sort(),
    ['tx_base', 'tx_local_unsaved'],
    'Unsaved local edit must remain untouched and NOT be clobbered by remote data'
  );
});

test('Scenario 8 (Stage 1): Device B edits offline while Device A edits online -> Device B reconnects, hits 409 conflict, preserves both devices data, and merges cleanly', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./migrations/004_schema_reconcile.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);
  const env = { DB, APP_URL: 'https://darayi.example', AUTH_SECRET: 'test-auth-secret-key-minimum-32-chars!!' };

  const email = 'offline-conflict@example.com';
  const userId = 'u_offline_conf_1';
  const cookiesA = new Map();
  const cookiesB = new Map();
  const tok = await createRealUserSession(db, env, cookiesA, { id: userId, email, name: 'کاربر آفلاین دو دستگاهه' });
  cookiesB.set('sid', tok);

  await saveData(env, userId, {
    baseRevision: 0,
    holdings: [
      { id: 'tx_shared', assetId: 'usd', side: 'buy', qty: 100, buyPrice: 83000, fee: 0, wallet: 'اصلی', toWallet: '', date: '1404/03/01', createdAt: 1000, note: '' }
    ],
    watch: ['usd'],
    featured: ['usd'],
    alerts: [],
    settings: { theme: 'light', unit: 'toman', portfolioUnit: 'toman', homeView: 'grid', privacy: false, filter: 'all' }
  });

  const networkA = { offline: false };
  const networkB = { offline: false };
  const clientA = createClientHarness({ workerEnv: env, storage: new Map(), cookies: cookiesA, network: networkA });
  const clientB = createClientHarness({ workerEnv: env, storage: new Map(), cookies: cookiesB, network: networkB });
  await clientA.ctx.checkSession(false);
  await clientB.ctx.checkSession(false);

  // Device B goes offline and makes local portfolio + watchlist edits
  networkB.offline = true;
  clientB.rawState().holdings.push({
    id: 'tx_offline_b', assetId: 'eth', side: 'buy', qty: 2, buyPrice: 3200, fee: 0, wallet: 'اصلی', toWallet: '', date: '1404/03/02', createdAt: 2000, note: 'خرید آفلاین دستگاه دوم'
  });
  clientB.ctx.toggleWatch('eth');
  clientB.ctx.persist();
  const offlinePush = await clientB.ctx.pushRemote();
  assert.equal(offlinePush, false, 'Push while offline must fail safely');
  assert.equal(clientB.get().syncDirty, true, 'Offline edits must remain marked dirty');

  // Meanwhile Device A (online) makes its own edits and saves to server
  clientA.rawState().holdings.push({
    id: 'tx_online_a', assetId: 'eur', side: 'buy', qty: 300, buyPrice: 92000, fee: 0, wallet: 'اصلی', toWallet: '', date: '1404/03/03', createdAt: 3000, note: 'خرید آنلاین دستگاه اول'
  });
  // toggleWatch already triggers pushRemote() synchronously when online; flush microtasks/promises and confirm server received it
  clientA.ctx.toggleWatch('eur');
  await new Promise((r) => setTimeout(r, 30));
  const { data: srvAfterA } = await loadData(env, userId, true);
  assert.deepEqual(srvAfterA.holdings.map((h) => h.id).sort(), ['tx_online_a', 'tx_shared'], 'Device A online push must succeed');

  // Device B reconnects and runs pushRemote() (same path as online event listener)
  networkB.offline = false;
  const reconnectPushB = await clientB.ctx.pushRemote();
  assert.equal(reconnectPushB, false, 'Reconnected Device B must receive 409 instead of overwriting Device A');
  assert.equal(clientB.get().syncConflict, true, 'Device B must enter syncConflict state');
  assert.equal(clientB.modalBackdrop.classList.contains('open'), true, 'Conflict modal must open on reconnect conflict');

  // Confirm server data from Device A was NOT overwritten, and Device B offline edit was NOT lost
  const { data: srvBeforeMerge } = await loadData(env, userId, true);
  assert.deepEqual(srvBeforeMerge.holdings.map((h) => h.id).sort(), ['tx_online_a', 'tx_shared']);
  assert.deepEqual(clientB.get().state.holdings.map((h) => h.id).sort(), ['tx_offline_b', 'tx_shared']);

  // Merge resolves cleanly and preserves both devices' trades and watchlists
  await clientB.root.querySelector('#syncMerge').onclick();
  assert.equal(clientB.modalBackdrop.classList.contains('open'), false);
  assert.equal(clientB.get().syncConflict, false);
  assert.equal(clientB.get().syncDirty, false);

  const { data: srvFinal } = await loadData(env, userId, true);
  assert.deepEqual(
    srvFinal.holdings.map((h) => h.id).sort(),
    ['tx_offline_b', 'tx_online_a', 'tx_shared'],
    'Merged server portfolio must preserve shared, online Device A, and offline Device B trades'
  );
  assert.deepEqual(
    srvFinal.watch.slice().sort(),
    ['eth', 'eur', 'usd'],
    'Merged watchlist must preserve both devices additions'
  );
});

// =========================================================================
// Server-only canonical price snapshot architecture tests (all 7 invariants)
// =========================================================================

function createMockCoordinatorAndKvEnv(initialSnap = null) {
  const doStorage = new Map();
  const kvStore = new Map();
  if (initialSnap) {
    doStorage.set(KV_SNAPSHOT_KEY, structuredClone(initialSnap));
    kvStore.set(KV_SNAPSHOT_KEY, JSON.stringify(initialSnap));
  }
  const state = {
    storage: {
      async get(k) { return doStorage.has(k) ? structuredClone(doStorage.get(k)) : undefined; },
      async put(k, v) { doStorage.set(k, structuredClone(v)); },
      async delete(k) { doStorage.delete(k); }
    },
    waitUntil() {}
  };
  let coordInstance = null;
  const env = {
    INLINE_REFRESH_S: '60',
    PRICE_STALE_S: '360',
    PRICE_COORDINATOR: {
      idFromName(name) { return name; },
      get() {
        if (!coordInstance) coordInstance = new PriceCoordinator(state, env);
        return { fetch: (input, init) => coordInstance.fetch(new Request(input, init)) };
      }
    },
    PRICES_KV: {
      async get(k, opts) {
        const raw = kvStore.get(k);
        if (!raw) return null;
        return opts?.type === 'json' ? JSON.parse(raw) : raw;
      },
      async put(k, v) { kvStore.set(k, String(v)); },
      async delete(k) { kvStore.delete(k); }
    }
  };
  return { env, doStorage, kvStore, resetCoordinatorInstance: () => { coordInstance = null; } };
}

test('Server-only price architecture (1 & 2): GET /api/prices makes ZERO external calls on fresh, stale, or ?refresh=1 requests', async () => {
  __resetWorkerStateForTests();
  const now = Math.floor(Date.now() / 1000);
  const freshSnap = {
    version: 1,
    snapshotId: `snap_${now - 20}_4`,
    snapshotSeq: 4,
    updatedAt: now - 20,
    checkedAt: now - 20,
    items: {
      usd: { price: 91200, unit: 'IRT', sym: 'USD', name: 'دلار', kind: 'domestic', t: now - 20, checkedAt: now - 20 },
      usdt: { price: 91500, unit: 'IRT', sym: 'USDT', name: 'تتر', kind: 'domestic', t: now - 20, checkedAt: now - 20 },
      btc: { price: 95000, unit: 'USDT', sym: 'BTC', name: 'بیت‌کوین', crypto: 1, pair: 'BTCUSDT', vol: 1000000, t: now - 20, checkedAt: now - 20 }
    },
    feeds: { domestic: { ok: true, checkedAt: now - 20 }, crypto: { ok: true, checkedAt: now - 20, source: 'kucoin' } }
  };

  let externalFetchCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    externalFetchCalls++;
    throw new Error('User request must NEVER trigger external API fetch');
  };

  try {
    // 1. Fresh snapshot -> 0 external calls, stale=false, snapshotStatus='fresh'
    const { env: freshEnv } = createMockCoordinatorAndKvEnv(freshSnap);
    const resFresh = await worker.fetch(new Request('https://darayi.example/api/prices'), freshEnv, { waitUntil() {} });
    assert.equal(resFresh.status, 200);
    const freshBody = await resFresh.json();
    assert.equal(externalFetchCalls, 0, 'Fresh GET /api/prices must make 0 external calls');
    assert.equal(freshBody.stale, false);
    assert.equal(freshBody.snapshotStatus, 'fresh');
    assert.equal(freshBody.unavailable, false);
    assert.equal(freshBody.snapshotId, freshSnap.snapshotId);
    assert.equal(freshBody.snapshotSeq, 4);
    assert.equal(freshBody.updatedAt, freshSnap.updatedAt);
    assert.equal(freshBody.items.usd.price, 91200);
    assert.equal(freshBody.items.btc.price, 95000);
    assert.equal(resFresh.headers.get('x-darayi-snapshot-status'), 'fresh');

    // 2. Stale / expired snapshot (30 minutes old) + ?refresh=1 -> STILL 0 external calls, returns last snapshot with stale=true
    __resetWorkerStateForTests();
    const staleAt = now - 1800;
    const staleSnap = {
      ...structuredClone(freshSnap),
      snapshotId: `snap_${staleAt}_4`,
      updatedAt: staleAt,
      checkedAt: staleAt,
      items: {
        usd: { price: 89000, unit: 'IRT', sym: 'USD', name: 'دلار', kind: 'domestic', t: staleAt, checkedAt: staleAt },
        btc: { price: 93000, unit: 'USDT', sym: 'BTC', name: 'بیت‌کوین', crypto: 1, pair: 'BTCUSDT', vol: 1000000, t: staleAt, checkedAt: staleAt }
      }
    };
    const { env: staleEnv } = createMockCoordinatorAndKvEnv(staleSnap);
    const resStale = await worker.fetch(new Request('https://darayi.example/api/prices?refresh=1'), staleEnv, { waitUntil() {} });
    assert.equal(resStale.status, 200);
    const staleBody = await resStale.json();
    assert.equal(externalFetchCalls, 0, 'Stale GET /api/prices?refresh=1 must STILL make 0 external calls');
    assert.equal(staleBody.stale, true);
    assert.equal(staleBody.snapshotStatus, 'stale');
    assert.equal(staleBody.unavailable, false);
    assert.equal(staleBody.updatedAt, staleAt);
    assert.equal(staleBody.checkedAt, staleAt);
    assert.ok(staleBody.ageSec >= 1795, `Expected ageSec >= 1795, got ${staleBody.ageSec}`);
    assert.equal(staleBody.items.usd.price, 89000);
    assert.equal(resStale.headers.get('x-darayi-snapshot-status'), 'stale');
    assert.match(resStale.headers.get('cache-control') || '', /no-store/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Server-only price architecture (3 & 5): 30 concurrent users across isolates trigger ZERO external calls and receive the exact same central snapshotId', async () => {
  __resetWorkerStateForTests();
  const now = Math.floor(Date.now() / 1000);
  const { env } = createMockCoordinatorAndKvEnv(null);

  let externalFetchCalls = 0;
  let currentUsd = 92500;
  let currentBtc = 96400;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    externalFetchCalls++;
    const u = typeof input === 'string' ? input : input?.url || '';
    if (u === 'https://nerkhara.com/api/v1/latest.json') {
      const iso = new Date().toISOString();
      return new Response(JSON.stringify({
        stale: false,
        generated_utc: iso,
        items: [{ id: 'usd', price: currentUsd, unit: 'IRT', updated_utc: iso }]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'https://api.kucoin.com/api/v1/market/allTickers') {
      const ticker = [];
      for (let i = 0; i < 16; i++) {
        const sym = i === 0 ? 'BTC-USDT' : `C${i}-USDT`;
        ticker.push({ symbol: sym, last: String(currentBtc + i), changeRate: '0.015', volValue: '900000' });
      }
      return new Response(JSON.stringify({ data: { time: Date.now(), ticker } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    // Scheduled Cron publishes snapshot #1
    const cron1 = await runCron(env);
    assert.ok(cron1.snapshotId, 'Cron must assign canonical snapshotId');
    assert.equal(cron1.snapshotSeq, 1);
    const callsAfterCron1 = externalFetchCalls;
    assert.ok(callsAfterCron1 > 0, 'Cron must perform upstream fetches');

    // Simulate 30 concurrent users from different IPs hitting GET /api/prices (including after fresh isolate reset)
    __resetWorkerStateForTests();
    const responses = await Promise.all(
      Array.from({ length: 30 }, (_, idx) =>
        worker.fetch(
          new Request('https://darayi.example/api/prices', {
            headers: { 'cf-connecting-ip': `198.51.100.${(idx % 200) + 1}` }
          }),
          env,
          { waitUntil() {} }
        )
      )
    );
    assert.equal(externalFetchCalls, callsAfterCron1, '30 concurrent user requests must trigger ZERO external API calls');

    const bodies = await Promise.all(responses.map((r) => r.json()));
    const firstId = bodies[0].snapshotId;
    assert.equal(firstId, cron1.snapshotId);
    for (const b of bodies) {
      assert.equal(b.snapshotId, firstId, 'All concurrent users must receive the exact same canonical snapshotId');
      assert.equal(b.snapshotSeq, 1);
      assert.equal(b.items.usd.price, 92500);
      assert.equal(b.items.btc.price, 96400);
    }

    // Publish snapshot #2 via Cron -> fresh isolate / user immediately converges to snapshot #2 with 0 extra user calls
    currentUsd = 93100;
    currentBtc = 97200;
    const cron2 = await runCron(env);
    assert.equal(cron2.snapshotSeq, 2);
    assert.notEqual(cron2.snapshotId, cron1.snapshotId);
    const callsAfterCron2 = externalFetchCalls;

    __resetWorkerStateForTests();
    const resAfterUpdate = await worker.fetch(new Request('https://darayi.example/api/prices'), env, { waitUntil() {} });
    const bodyAfterUpdate = await resAfterUpdate.json();
    assert.equal(externalFetchCalls, callsAfterCron2, 'User request after Cron #2 must make 0 external calls');
    assert.equal(bodyAfterUpdate.snapshotId, cron2.snapshotId);
    assert.equal(bodyAfterUpdate.snapshotSeq, 2);
    assert.equal(bodyAfterUpdate.items.usd.price, 93100);
    assert.equal(bodyAfterUpdate.items.btc.price, 97200);
    assert.ok(bodyAfterUpdate.updatedAt >= now);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Server-only price architecture (4, 6 & 7): empty snapshot transparency, strict scheduled-only gate, failure preservation, and /api/history isolation', async () => {
  __resetWorkerStateForTests();
  const { env } = createMockCoordinatorAndKvEnv(null);

  let externalFetchCalls = 0;
  let failUpstreams = false;
  const origFetch = globalThis.fetch;
  const origWs = globalThis.WebSocket;
  globalThis.WebSocket = class MockClosedWebSocket {
    constructor() { throw new Error('offline_ws'); }
  };
  globalThis.fetch = async (input) => {
    externalFetchCalls++;
    if (failUpstreams) return new Response('{}', { status: 503 });
    const u = typeof input === 'string' ? input : input?.url || '';
    if (u === 'https://nerkhara.com/api/v1/latest.json') {
      const iso = new Date().toISOString();
      return new Response(JSON.stringify({
        stale: false,
        generated_utc: iso,
        items: [{ id: 'usd', price: 90100, unit: 'IRT', updated_utc: iso }]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'https://api.kucoin.com/api/v1/market/allTickers') {
      const ticker = [];
      for (let i = 0; i < 16; i++) {
        const sym = i === 0 ? 'BTC-USDT' : `M${i}-USDT`;
        ticker.push({ symbol: sym, last: String(94000 + i), changeRate: '0.01', volValue: '750000' });
      }
      return new Response(JSON.stringify({ data: { time: Date.now(), ticker } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    // 1. Empty store: GET /api/prices returns transparent empty response with ZERO external calls
    const emptyRes = await worker.fetch(new Request('https://darayi.example/api/prices'), env, { waitUntil() {} });
    assert.equal(emptyRes.status, 200);
    const emptyBody = await emptyRes.json();
    assert.equal(externalFetchCalls, 0, 'Empty GET /api/prices must make 0 external calls');
    assert.equal(emptyBody.ok, true);
    assert.equal(emptyBody.unavailable, true);
    assert.equal(emptyBody.reason, 'no_snapshot_yet');
    assert.equal(emptyBody.snapshotStatus, 'empty');
    assert.equal(emptyBody.stale, true);
    assert.equal(emptyBody.snapshotId, null);
    assert.equal(emptyBody.snapshotSeq, 0);
    assert.equal(emptyBody.updatedAt, 0);
    assert.equal(emptyBody.checkedAt, 0);
    assert.equal(emptyBody.ageSec, null);
    assert.deepEqual(emptyBody.items, {});
    assert.equal(emptyRes.headers.get('x-darayi-snapshot-status'), 'empty');

    // 2. Direct unscheduled POST /refresh to PriceCoordinator DO is rejected (403) with 0 external calls
    const stub = env.PRICE_COORDINATOR.get(env.PRICE_COORDINATOR.idFromName('global-price-coordinator-v1'));
    const unauthRefresh = await stub.fetch('https://price-coordinator.internal/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ force: true })
    });
    assert.equal(unauthRefresh.status, 403);
    assert.equal(externalFetchCalls, 0, 'Unscheduled DO /refresh must make 0 external calls');

    // 3. worker.scheduled() runs runCron and publishes valid snapshot #1
    const scheduledPromises = [];
    worker.scheduled({ cron: '*/5 * * * *' }, env, { waitUntil(p) { scheduledPromises.push(p); } });
    await Promise.all(scheduledPromises);
    assert.ok(externalFetchCalls > 0, 'Scheduled Cron must fetch prices from upstreams');

    const resAfterCron = await worker.fetch(new Request('https://darayi.example/api/prices'), env, { waitUntil() {} });
    const bodyAfterCron = await resAfterCron.json();
    assert.equal(bodyAfterCron.snapshotStatus, 'fresh');
    assert.equal(bodyAfterCron.stale, false);
    assert.equal(bodyAfterCron.items.usd.price, 90100);
    assert.equal(bodyAfterCron.items.btc.price, 94000);
    const validSnapId = bodyAfterCron.snapshotId;
    const validUpdatedAt = bodyAfterCron.updatedAt;
    const validCheckedAt = bodyAfterCron.checkedAt;

    // 4. Subsequent Cron fails completely -> last valid snapshot MUST be preserved intact!
    failUpstreams = true;
    const failedCron = await runCron(env);
    assert.equal(failedCron.updated.length, 0);

    __resetWorkerStateForTests();
    const callsBeforeRead = externalFetchCalls;
    const resAfterFailure = await worker.fetch(new Request('https://darayi.example/api/prices'), env, { waitUntil() {} });
    const bodyAfterFailure = await resAfterFailure.json();
    assert.equal(externalFetchCalls, callsBeforeRead, 'Read after failed Cron must make 0 external calls');
    assert.equal(bodyAfterFailure.snapshotId, validSnapId, 'Failed Cron must preserve snapshotId');
    assert.equal(bodyAfterFailure.updatedAt, validUpdatedAt, 'Failed Cron must preserve updatedAt');
    assert.equal(bodyAfterFailure.checkedAt, validCheckedAt, 'Failed Cron must preserve checkedAt');
    assert.equal(bodyAfterFailure.items.usd.price, 90100, 'Failed Cron must preserve domestic prices');
    assert.equal(bodyAfterFailure.items.btc.price, 94000, 'Failed Cron must preserve crypto prices');

    // 5. Verify history() does NOT invoke refreshPrices() when live snapshot is empty
    const workerHistorySrc = fs.readFileSync(new URL('./src/worker/market/history.js', import.meta.url), 'utf8');
    const histIdx = workerHistorySrc.indexOf('export async function history(');
    assert.ok(histIdx >= 0, 'history() must exist in src/worker/market/history.js');
    const histBody = workerHistorySrc.slice(histIdx, histIdx + 2500);
    assert.equal(/refreshPrices\s*\(/.test(histBody), false, 'history() must never call refreshPrices()');

    // 6. Verify GET /api/prices route in src/worker/routes/public.js and server.ts never calls refreshPrices/updateAllPrices
    const workerPublicSrc = fs.readFileSync(new URL('./src/worker/routes/public.js', import.meta.url), 'utf8');
    const apiPricesIdx = workerPublicSrc.indexOf("if (p === '/api/prices' && m === 'GET')");
    const apiPricesEnd = workerPublicSrc.indexOf("if (p === '/api/crypto-icons' && m === 'GET')", apiPricesIdx);
    assert.ok(apiPricesIdx >= 0 && apiPricesEnd > apiPricesIdx, 'GET /api/prices route must exist in src/worker/routes/public.js');
    const apiPricesBlock = workerPublicSrc.slice(apiPricesIdx, apiPricesEnd);
    assert.equal(/refreshPrices\s*\(/.test(apiPricesBlock), false, 'GET /api/prices in worker public routes must never call refreshPrices()');

    const serverSrc = fs.readFileSync(new URL('./src/preview/routes/public.ts', import.meta.url), 'utf8');
    const srvPricesIdx = serverSrc.indexOf("app.get('/api/prices'");
    const srvPricesEnd = serverSrc.indexOf("app.get('/api/sparks'", srvPricesIdx);
    assert.ok(srvPricesIdx >= 0 && srvPricesEnd > srvPricesIdx, 'GET /api/prices route must exist in src/preview/routes/public.ts');
    const srvPricesBlock = serverSrc.slice(srvPricesIdx, srvPricesEnd);
    assert.equal(/updateAllPrices\s*\(/.test(srvPricesBlock), false, 'GET /api/prices in Preview public routes must never call updateAllPrices()');
  } finally {
    globalThis.fetch = origFetch;
    globalThis.WebSocket = origWs;
  }
});

test('downsampleSparkPoints, mergeRollingSparkPoints, and normalizeSparksSnapshotMeta keep bounded canonical 24h series', () => {
  const baseTs = 1760000000;
  const dense = Array.from({ length: 80 }, (_, idx) => [baseTs + idx * 900, 90000 + idx * 10]);
  const down = downsampleSparkPoints(dense, SPARK_MAX_POINTS);
  assert.equal(down.length, SPARK_MAX_POINTS);
  assert.deepEqual(down[0], dense[0]);
  assert.deepEqual(down[down.length - 1], dense[dense.length - 1]);

  // Prunes points older than 24h window + normalizes millisecond timestamps + deduplicates same-timestamp entries
  const oldTs = baseTs - SPARK_WINDOW_SEC - 1200;
  const rolling = mergeRollingSparkPoints(
    [[oldTs, 88000], [(baseTs - 3600) * 1000, 90500], [baseTs, 91000]],
    baseTs + 300,
    91250
  );
  assert.equal(rolling.length, 3);
  assert.equal(rolling[0][0], baseTs - 3600);
  assert.deepEqual(rolling[rolling.length - 1], [baseTs + 300, 91250]);

  const normalized = normalizeSparksSnapshotMeta({
    snapshotSeq: 4,
    updatedAt: baseTs + 300,
    checkedAt: baseTs + 300,
    sparks: {
      btc: { r: '1D', p: rolling, s: 'kucoin' },
      singlePointInvalid: { r: '1D', p: [[baseTs, 100]], s: 'bad' }
    }
  });
  assert.equal(normalized.snapshotSeq, 4);
  assert.equal(normalized.snapshotId, `spark_${baseTs + 300}_4`);
  assert.ok(normalized.sparks.btc);
  assert.equal(normalized.sparks.singlePointInvalid, undefined);
});

test('Server-only precomputed sparklines: Cron populates DO/KV/D1, GET /api/sparks is strictly read-only with ETag 304, and scroll triggers 0 external calls', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);

  const kvStore = new Map();
  const doStore = new Map();
  let doRef = null;
  const mockKv = {
    async get(k, opts) {
      const raw = kvStore.get(k);
      return raw && opts?.type === 'json' ? JSON.parse(raw) : raw;
    },
    async put(k, v) { kvStore.set(k, typeof v === 'string' ? v : JSON.stringify(v)); },
    async delete(k) { kvStore.delete(k); }
  };
  const env = {
    DB,
    PRICES_KV: mockKv,
    INLINE_REFRESH_S: '60',
    PRICE_STALE_S: '360',
    PRICE_COORDINATOR: {
      idFromName(name) { return `do:${name}`; },
      get() { return doRef; }
    }
  };
  const doCtx = {
    storage: {
      async get(k) { return doStore.get(k); },
      async put(k, v) { doStore.set(k, v); },
      async delete(k) { doStore.delete(k); }
    }
  };
  doRef = new PriceCoordinator(doCtx, env);

  const now = Math.floor(Date.now() / 1000);
  // Seed real domestic intraday ticks in D1 (24h for usd + 7D sparse weekend points for gold18)
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price) VALUES (?, ?, ?)').run('usd', now - 14400, 91200);
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price) VALUES (?, ?, ?)').run('usd', now - 7200, 91600);
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price) VALUES (?, ?, ?)').run('gold18', now - 3 * 86400, 6450000);
  db.prepare('INSERT INTO price_history_v2 (asset_id, t, price) VALUES (?, ?, ?)').run('gold18', now - 2 * 86400, 6510000);

  let externalFetchCalls = 0;
  let klineBackfillCalls = 0;
  let wallexHistoryCalls = 0;
  let failUpstreams = false;
  let liveUsd = 92100;
  let liveBtc = 95500;
  const origFetch = globalThis.fetch;
  const origWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = class MockFailWebSocket {
    constructor() {
      this.readyState = 0;
      queueMicrotask(() => {
        this.readyState = 3;
        if (typeof this.onerror === 'function') this.onerror(new Error('mock_ws_offline'));
      });
    }
    send() {}
    close() { this.readyState = 3; }
  };

  globalThis.fetch = async (input) => {
    externalFetchCalls++;
    if (failUpstreams) return new Response('{}', { status: 503 });
    const u = typeof input === 'string' ? input : input?.url || '';
    if (u === 'https://nerkhara.com/api/v1/latest.json') {
      const iso = new Date().toISOString();
      return new Response(JSON.stringify({
        stale: false,
        generated_utc: iso,
        items: [
          { id: 'usd', price: liveUsd, unit: 'IRT', updated_utc: iso },
          { id: 'gold-18k', price: 6590000, unit: 'IRT', updated_utc: iso },
          { id: 'usdt', price: 91900, unit: 'IRT', updated_utc: iso }
        ]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'https://api.kucoin.com/api/v1/market/allTickers') {
      const ticker = [
        { symbol: 'BTC-USDT', last: String(liveBtc), changeRate: '0.02', volValue: '9900000' },
        { symbol: 'ETH-USDT', last: '3250', changeRate: '0.015', volValue: '8800000' }
      ];
      for (let i = 0; i < 20; i++) {
        ticker.push({ symbol: `ALT${i}-USDT`, last: String(10 + i), changeRate: '0.01', volValue: String(100000 - i * 1000) });
      }
      return new Response(JSON.stringify({ data: { time: Date.now(), ticker } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://api.kucoin.com/api/v1/market/candles?')) {
      klineBackfillCalls++;
      const parsed = new URL(u);
      const sym = parsed.searchParams.get('symbol') || 'BTC-USDT';
      const baseP = sym === 'BTC-USDT' ? liveBtc : (sym === 'ETH-USDT' ? 3250 : 25);
      const candles = [];
      for (let h = 12; h >= 1; h--) {
        candles.push([String(now - h * 3600), String(baseP * 0.99), String(baseP * (0.985 + (12 - h) * 0.001))]);
      }
      return new Response(JSON.stringify({ data: candles }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://api.wallex.ir/v1/udf/history?')) {
      wallexHistoryCalls++;
      const parsed = new URL(u);
      const res = parsed.searchParams.get('resolution') || '15';
      const ptsT = [], ptsC = [];
      if (res === '1D') {
        for (let d = 400; d >= 2; d -= 10) {
          ptsT.push(now - d * 86400);
          ptsC.push(86000 + (400 - d) * 14);
        }
      } else {
        const fromSec = Number(parsed.searchParams.get('from') || 0);
        const toSec = Number(parsed.searchParams.get('to') || now);
        const is1MRange = res === '60' && (toSec - fromSec) > 86400 * 10;
        const step = res === '1' ? 120 : (res === '15' ? 900 : (is1MRange ? 14400 : (res === '60' ? 3600 : 14400)));
        const count = is1MRange ? 48 : (res === '60' ? 24 : 18);
        for (let i = count; i >= 1; i--) {
          ptsT.push(now - i * step);
          ptsC.push(91500 + (count - i) * 20);
        }
      }
      return new Response(JSON.stringify({ s: 'ok', t: ptsT, c: ptsC }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    // 1. Empty store: GET /api/sparks must return transparent empty payload with ZERO external calls
    const emptyRes = await worker.fetch(new Request('https://darayi.example/api/sparks'), env, { waitUntil() {} });
    assert.equal(emptyRes.status, 200);
    const emptyBody = await emptyRes.json();
    assert.equal(externalFetchCalls, 0);
    assert.equal(emptyBody.unavailable, true);
    assert.equal(emptyBody.snapshotStatus, 'empty');
    assert.equal(emptyBody.count, 0);
    assert.deepEqual(emptyBody.sparks, {});

    // 2. Direct unscheduled POST /sparks to PriceCoordinator is blocked (403)
    const unauthPost = await doRef.fetch(new Request('https://price-coordinator.internal/sparks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ snapshot: { sparks: { btc: { r: '1D', p: [[now - 600, 95000], [now, 95500]] } } } })
    }));
    assert.equal(unauthPost.status, 403);

    // 3. Scheduled runCron builds central sparklines & Stage 4 precomputed USD/USDT history bundle (D1 + deduplicated Wallex <= 4 + bounded KuCoin backfill <= 16)
    const cron1 = await runCron(env);
    assert.ok(cron1.sparksSnapshotId, 'Cron must assign canonical sparksSnapshotId');
    assert.ok(cron1.historyBundleId, 'Cron must assign Stage 4 historyBundleId');
    assert.ok(wallexHistoryCalls >= 1 && wallexHistoryCalls <= 4, `Expected deduplicated cold USDT backfill/bundle from Wallex (1..4), got ${wallexHistoryCalls}`);
    assert.equal(klineBackfillCalls, 16, 'Expected bounded progressive backfill <= 16 coins per Cron run');
    const callsAfterCron1 = externalFetchCalls;

    // 4. Second Cron with same prices/filled points skips redundant kline calls on already-filled coins!
    liveUsd = 92300;
    liveBtc = 95800;
    klineBackfillCalls = 0;
    const cron2 = await runCron(env, { maxSparksBackfill: 10 });
    assert.ok(klineBackfillCalls <= 10);
    const callsAfterCron2 = externalFetchCalls;

    // 5. Simulate 30 concurrent users on fresh isolate hitting /api/sparks (and /api/prices) -> 0 external calls!
    __resetWorkerStateForTests();
    const pricesRes = await worker.fetch(new Request('https://darayi.example/api/prices?refresh=1'), env, { waitUntil() {} });
    const pricesBody = await pricesRes.json();
    assert.equal(pricesBody.sparksSnapshotId, cron2.sparksSnapshotId, 'GET /api/prices must announce latest sparksSnapshotId');

    __resetWorkerStateForTests();
    const sparkResponses = await Promise.all(
      Array.from({ length: 30 }, (_, idx) =>
        worker.fetch(
          new Request('https://darayi.example/api/sparks?refresh=1', {
            headers: { 'cf-connecting-ip': `203.0.113.${(idx % 200) + 1}` }
          }),
          env,
          { waitUntil() {} }
        )
      )
    );
    assert.equal(externalFetchCalls, callsAfterCron2, '30 concurrent /api/sparks requests (even with ?refresh=1) must make 0 external API calls');

    const sparkBodies = await Promise.all(sparkResponses.map((r) => r.json()));
    const firstEtag = sparkResponses[0].headers.get('etag');
    assert.ok(firstEtag && firstEtag !== '"sparks-empty"');
    for (const sb of sparkBodies) {
      assert.equal(sb.snapshotId, cron2.sparksSnapshotId, 'All users must receive identical canonical sparks snapshotId');
      assert.equal(sb.unavailable, false);
      assert.ok(sb.sparks.usd?.p?.length >= 2, 'Expected D1 intraday domestic sparkline for usd');
      assert.equal(sb.sparks.gold18?.r, '1W', 'Expected 7D D1 fallback sparkline range for quiet gold18');
      assert.ok(sb.sparks.usdt?.p?.length >= 6, 'Expected Wallex-backed USDT sparkline');
      assert.ok(sb.sparks.btc?.p?.length >= 6, 'Expected precomputed BTC sparkline');
      assert.equal(sb.sparks.btc.p.at(-1)[1], 95800, 'Expected rolling live price point included');
    }

    // 6. ETag conditional GET returns 304 Not Modified cleanly with 0 external calls
    const notModRes = await worker.fetch(
      new Request('https://darayi.example/api/sparks', { headers: { 'If-None-Match': firstEtag } }),
      env,
      { waitUntil() {} }
    );
    assert.equal(notModRes.status, 304);
    assert.equal(externalFetchCalls, callsAfterCron2);

    // 7. Subsequent upstream failure preserves valid central sparklines intact
    failUpstreams = true;
    await runCron(env);
    __resetWorkerStateForTests();
    const resAfterFail = await worker.fetch(new Request('https://darayi.example/api/sparks'), env, { waitUntil() {} });
    const bodyAfterFail = await resAfterFail.json();
    assert.equal(bodyAfterFail.snapshotId, cron2.sparksSnapshotId);
    assert.ok(bodyAfterFail.sparks.btc?.p?.length >= 6);

    // 8. Verify static guarantees in worker public routes, server.ts, and src/index.html
    const workerPublicSrc = fs.readFileSync(new URL('./src/worker/routes/public.js', import.meta.url), 'utf8');
    const apiSparksIdx = workerPublicSrc.indexOf("if (p === '/api/sparks' && m === 'GET')");
    const apiIconsIdx = workerPublicSrc.indexOf("if (p === '/api/crypto-icons' && m === 'GET')", apiSparksIdx);
    assert.ok(apiSparksIdx >= 0 && apiIconsIdx > apiSparksIdx, 'GET /api/sparks route must exist in src/worker/routes/public.js');
    const apiSparksBlock = workerPublicSrc.slice(apiSparksIdx, apiIconsIdx);
    assert.equal(/refreshPrices|buildAndPersistServerSparks|klines|wallexHistory/.test(apiSparksBlock), false, 'GET /api/sparks must never fetch upstreams');

    const serverSrc = fs.readFileSync(new URL('./src/preview/routes/public.ts', import.meta.url), 'utf8');
    const srvHistIdx = serverSrc.indexOf("app.get('/api/history'");
    const srvHistEnd = serverSrc.indexOf('// 1. Crypto & Tether history', srvHistIdx);
    assert.ok(srvHistIdx >= 0 && srvHistEnd > srvHistIdx, 'GET /api/history route must exist in src/preview/routes/public.ts');
    const srvHistHead = serverSrc.slice(srvHistIdx, srvHistEnd);
    assert.equal(/updateAllPrices\s*\(/.test(srvHistHead), false, 'GET /api/history in Preview public routes must never invoke updateAllPrices()');
    assert.ok(serverSrc.includes("app.get('/api/sparks'"), 'Preview public routes must expose read-only /api/sparks');

    const htmlSrc = assembleFrontendHtml();
    assert.ok(htmlSrc.includes('async function loadSparks('), 'src/index.html must preload /api/sparks upfront');
    assert.ok(htmlSrc.includes("nextSparksSnapId!==lastSparksSnapshotId"), 'src/index.html must refresh sparks only when server sparksSnapshotId changes');
  } finally {
    globalThis.fetch = origFetch;
    globalThis.WebSocket = origWebSocket;
  }
});

test('selectConsistentIntradaySeries and isArchiveAnchorCompatible isolate inter-source spreads without suppressing real market swings', () => {
  const now = 1775200000;
  // 1. Real NerkhAra market swing (+2.75% intraday rally) PLUS a brief 2-tick Bonbast outage fallback (+3% higher basis -> zigzag)
  // Expected: Bonbast ticks are filtered out; genuine NerkhAra rally points remain untouched!
  const mixedRaw = [
    [now - 7200, 91000, 'nerkhara'],
    [now - 6300, 91800, 'nerkhara'],
    [now - 5400, 94500, 'bonbast'],  // outage spike #1 from different provider
    [now - 4500, 92400, 'nerkhara'],
    [now - 3600, 95200, 'bonbast'],  // outage spike #2 from different provider
    [now - 2700, 93500, 'nerkhara'], // genuine +2.75% market move preserved
    [now - 1800, 93200, 'nerkhara']
  ];
  const res1 = selectConsistentIntradaySeries(mixedRaw, {
    preferredSource: 'nerkhara',
    minTs: now - 86400,
    maxTs: now + 60,
    livePoint: [now - 600, 93600, 'nerkhara']
  });
  assert.equal(res1.canonicalSource, 'nerkhara');
  assert.equal(res1.rejectedCount, 2);
  assert.deepEqual(res1.points, [
    [now - 7200, 91000],
    [now - 6300, 91800],
    [now - 4500, 92400],
    [now - 2700, 93500],
    [now - 1800, 93200],
    [now - 600, 93600]
  ]);

  // 2. If primary NerkhAra fails ONLY for live tick (falls back to Bonbast at +3% basis), do NOT append mismatched live tail onto NerkhAra curve
  const resWithMismatchedLive = selectConsistentIntradaySeries(mixedRaw, {
    preferredSource: 'bonbast',
    minTs: now - 86400,
    maxTs: now + 60,
    livePoint: [now - 300, 96200, 'bonbast']
  });
  assert.equal(resWithMismatchedLive.canonicalSource, 'nerkhara', 'Short 2-3 tick fallback must not hijack canonical NerkhAra series');
  assert.equal(resWithMismatchedLive.points.at(-1)[1], 93200, 'Mismatched Bonbast live tail must not spike NerkhAra series');

  // 3. Sustained source transition (>= 4 ticks of new preferredSource) cleanly switches to the new single-source series without splicing old source
  const sustainedSwitch = [
    [now - 9000, 91000, 'nerkhara'],
    [now - 8100, 91100, 'nerkhara'],
    [now - 7200, 91050, 'nerkhara'],
    [now - 6300, 91120, 'nerkhara'],
    [now - 5400, 91200, 'nerkhara'],
    [now - 3600, 94100, 'bonbast'],
    [now - 2700, 94250, 'bonbast'],
    [now - 1800, 94050, 'bonbast'],
    [now - 900, 94300, 'bonbast']
  ];
  const switched = selectConsistentIntradaySeries(sustainedSwitch, {
    preferredSource: 'bonbast',
    minTs: now - 86400,
    maxTs: now + 60,
    livePoint: [now - 300, 94400, 'bonbast']
  });
  assert.equal(switched.canonicalSource, 'bonbast');
  assert.deepEqual(switched.points, [
    [now - 3600, 94100],
    [now - 2700, 94250],
    [now - 1800, 94050],
    [now - 900, 94300],
    [now - 300, 94400]
  ]);

  // 4. Legacy unlabeled D1 rows smoothly bridge when continuous (<= 1.5%) and reject jump if boundary gap > 1.5%
  const legacySmooth = selectConsistentIntradaySeries([
    [now - 7200, 91000, ''],
    [now - 5400, 91300, ''],
    [now - 3600, 91600, 'nerkhara']
  ], { preferredSource: 'nerkhara', minTs: now - 86400, maxTs: now + 60 });
  assert.equal(legacySmooth.points.length, 3);

  const legacyJump = selectConsistentIntradaySeries([
    [now - 7200, 88000, ''],
    [now - 5400, 88200, ''],
    [now - 3600, 92000, 'nerkhara']
  ], { preferredSource: 'nerkhara', minTs: now - 86400, maxTs: now + 60 });
  assert.deepEqual(legacyJump.points, [[now - 3600, 92000]]);

  // 5. Archive anchor compatibility checks (permits smooth <=3% domestic bridge, blocks >3% jump and crypto cross-exchange)
  assert.equal(isArchiveAnchorCompatible('iran_market', 'nerkhara', 89500, 91000), true);
  assert.equal(isArchiveAnchorCompatible('iran_market', 'bonbast', 91000, 91200), true);
  assert.equal(isArchiveAnchorCompatible('iran_market', 'nerkhara', 87000, 91000), false);
  assert.equal(isArchiveAnchorCompatible('nerkhara', 'nerkhara', 89000, 91000), true);
  assert.equal(isArchiveAnchorCompatible('nerkhara', '', 90900, 91000), true);
  assert.equal(isArchiveAnchorCompatible('iran_market', '', 88000, 91000), false);
});

test('domestic 1H/1D charts and /api/sparks eliminate cross-source zigzag across NerkhAra outage/recovery, block mismatched 1D anchors, preserve USDT Wallex path, and match server.ts', async () => {
  __resetWorkerStateForTests();
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);

  // Verify 006_price_history_source.sql upgrades an authentic pre-006 table cleanly while preserving existing rows
  const pre006Db = new DatabaseSync(':memory:');
  pre006Db.exec(`
    CREATE TABLE price_history_v2 (asset_id TEXT NOT NULL, t INTEGER NOT NULL, price REAL NOT NULL, PRIMARY KEY (asset_id, t));
  `);
  pre006Db.prepare('INSERT INTO price_history_v2(asset_id,t,price) VALUES(?,?,?)').run('usd', 1775100000, 90500);
  const mig006 = fs.readFileSync(new URL('./migrations/006_price_history_source.sql', import.meta.url), 'utf8');
  assert.doesNotThrow(() => pre006Db.exec(mig006));
  const preRow = pre006Db.prepare('SELECT t, price, src FROM price_history_v2 WHERE asset_id=?').get('usd');
  assert.equal(preRow.price, 90500);
  assert.equal(preRow.src, '');

  const kvStore = new Map();
  const doStore = new Map();
  let doRef = null;
  const mockKv = {
    async get(k, opts) {
      const raw = kvStore.get(k);
      return raw && opts?.type === 'json' ? JSON.parse(raw) : raw;
    },
    async put(k, v) { kvStore.set(k, typeof v === 'string' ? v : JSON.stringify(v)); },
    async delete(k) { kvStore.delete(k); }
  };
  const env = {
    DB,
    PRICES_KV: mockKv,
    INLINE_REFRESH_S: '60',
    PRICE_STALE_S: '360',
    PRICE_COORDINATOR: {
      idFromName(name) { return `do:${name}`; },
      get() { return doRef; }
    }
  };
  const doCtx = {
    storage: {
      async get(k) { return doStore.get(k); },
      async put(k, v) { doStore.set(k, v); },
      async delete(k) { doStore.delete(k); }
    }
  };
  doRef = new PriceCoordinator(doCtx, env);

  const now = Math.floor(Date.now() / 1000);
  const ts1 = now - 3000;
  const ts2 = now - 2400;
  const ts3 = now - 1800; // NerkhAra outage -> Bonbast (+3.3% higher!)
  const ts4 = now - 1200; // NerkhAra recovers
  const ts5 = now - 600;  // NerkhAra continues

  // Seed historical ticks with source tags directly via recordD1DomesticHistory (and verify src column populated)
  await recordD1DomesticHistory(env, {
    usd: { price: 91000, unit: 'IRT', kind: 'domestic', src: 'nerkhara', t: ts1, sourceTimestamp: ts1, receivedAt: ts1 }
  }, ts1, true);
  await recordD1DomesticHistory(env, {
    usd: { price: 91200, unit: 'IRT', kind: 'domestic', src: 'nerkhara', t: ts2, sourceTimestamp: ts2, receivedAt: ts2 }
  }, ts2, true);
  await recordD1DomesticHistory(env, {
    usd: { price: 94300, unit: 'IRT', kind: 'domestic', src: 'bonbast', t: ts3, sourceTimestamp: ts3, receivedAt: ts3 }
  }, ts3, true);
  await recordD1DomesticHistory(env, {
    usd: { price: 91500, unit: 'IRT', kind: 'domestic', src: 'nerkhara', t: ts4, sourceTimestamp: ts4, receivedAt: ts4 }
  }, ts4, true);

  const d1UsdRows = db.prepare('SELECT t, price, src FROM price_history_v2 WHERE asset_id = ? ORDER BY t ASC').all('usd');
  assert.deepEqual(d1UsdRows.map((r) => [r.t, r.price, r.src]), [
    [ts1, 91000, 'nerkhara'],
    [ts2, 91200, 'nerkhara'],
    [ts3, 94300, 'bonbast'],
    [ts4, 91500, 'nerkhara']
  ]);

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const u = typeof input === 'string' ? input : input?.url || '';
    if (u === 'https://nerkhara.com/api/v1/latest.json') {
      const iso = new Date(ts5 * 1000).toISOString();
      return new Response(JSON.stringify({
        stale: false,
        generated_utc: iso,
        items: [
          { id: 'usd', price: 91600, unit: 'IRT', updated_utc: iso },
          { id: 'usdt', price: 95200, unit: 'IRT', updated_utc: iso }
        ]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'https://nerkhara.com/api/v1/history/usd.json') {
      const yDay = new Date((now - 86400) * 1000).toISOString().slice(0, 10);
      return new Response(JSON.stringify({
        points: [[yDay, 90800]]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://iran-market.github.io/data/charts/')) {
      // Mismatched lower iran-market price that MUST NOT get stitched onto NerkhAra usd 1D chart!
      const yDay = new Date((now - 86400) * 1000).toISOString().slice(0, 10);
      return new Response(JSON.stringify({
        meta: { unit: 'toman' },
        data: [{ date: yDay, open: 87000, close: 87200 }]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'https://api.kucoin.com/api/v1/market/allTickers') {
      return new Response(JSON.stringify({
        data: { time: Date.now(), ticker: [{ symbol: 'BTC-USDT', last: '95000', changeRate: '0.01', volValue: '999999' }] }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://api.kucoin.com/api/v1/market/candles?')) {
      return new Response(JSON.stringify({
        data: [
          [String(now - 3600), '94800', '94900'],
          [String(now - 1800), '94900', '95000']
        ]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://api.wallex.ir/v1/udf/history?')) {
      const ptsT = [], ptsC = [];
      for (let h = 23; h >= 1; h--) {
        ptsT.push(now - h * 3600);
        ptsC.push(91300 + (23 - h) * 18);
      }
      return new Response(JSON.stringify({
        s: 'ok',
        t: ptsT,
        c: ptsC
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    // Force snapshot state where usdt came from nerkhara fallback (not wallex) so we verify Wallex chart isolation
    await runCron(env);
    const snapBefore = await getPrices(env, { force: true });
    if (snapBefore?.items?.usdt) {
      snapBefore.items.usdt.src = 'nerkhara';
      await writePricesKvSnapshot(env, snapBefore, true);
    }

    // Check 1H USD history: must exclude 94300 Bonbast zigzag point and keep strictly monotonic NerkhAra points
    __resetWorkerStateForTests();
    const res1h = await history(env, new URL('https://darayi.example/api/history?id=usd&range=1H'), { waitUntil() {} });
    const body1h = await res1h.json();
    assert.equal(res1h.status, 200);
    assert.equal(body1h.points.some((p) => p[1] === 94300), false, '1H chart must exclude transient Bonbast outage tick (94300)');
    assert.deepEqual(body1h.points.map((p) => p[1]), [91000, 91200, 91500, 91600]);

    // Check 1D USD history: uses NerkhAra daily anchor (90800), NOT iran_market (87200), and excludes 94300
    const res1d = await history(env, new URL('https://darayi.example/api/history?id=usd&range=1D'), { waitUntil() {} });
    const body1d = await res1d.json();
    assert.equal(res1d.status, 200);
    assert.equal(body1d.points.some((p) => p[1] === 94300 || p[1] === 87000 || p[1] === 87200), false, '1D chart must never mix bonbast or mismatched iran_market anchor onto NerkhAra series');
    assert.ok(body1d.points.some((p) => p[1] === 90800), '1D chart should pick matching NerkhAra daily anchor');

    // Check /api/sparks for usd: must also exclude Bonbast 94300 and tag canonical upstream u='nerkhara'
    const sparksRes = await worker.fetch(new Request('https://darayi.example/api/sparks'), env, { waitUntil() {} });
    const sparksBody = await sparksRes.json();
    assert.equal(sparksRes.status, 200);
    assert.equal(sparksBody.sparks.usd.u, 'nerkhara');
    assert.equal(sparksBody.sparks.usd.p.some((p) => p[1] === 94300 || p[1] === 87000 || p[1] === 87200), false, 'USD sparkline must exclude cross-source Bonbast spike and mismatched iran_market anchor');
    assert.equal(sparksBody.sparks.usd.p[0][1], 90800);
    assert.equal(sparksBody.sparks.usd.p.at(-1)[1], 91600);
    assert.deepEqual(body1d.points.map((p) => p[1]), sparksBody.sparks.usd.p.map((p) => p[1]), '1D chart and server sparkline must share aligned 24h NerkhAra anchor');

    // Check USDT Wallex history path remains intact and ignores non-Wallex live tail (95200 from nerkhara)
    const usdtRes = await history(env, new URL('https://darayi.example/api/history?id=usdt&range=1D'), { waitUntil() {} });
    const usdtBody = await usdtRes.json();
    assert.equal(usdtRes.status, 200);
    assert.equal(usdtBody.source, 'wallex');
    assert.equal(usdtBody.points.some((p) => p[1] === 95200), false, 'USDT Wallex candles must not stitch mismatched nerkhara spot price');

    // Verify Preview market modules mirror source-consistent intraday/archive/sparks logic
    const previewHistorySrc = fs.readFileSync(new URL('./src/preview/market/history.ts', import.meta.url), 'utf8');
    const previewRefreshSrc = fs.readFileSync(new URL('./src/preview/market/refresh.ts', import.meta.url), 'utf8');
    assert.ok(previewHistorySrc.includes('selectConsistentIntradaySeries'), 'Preview history module must use selectConsistentIntradaySeries');
    assert.ok(previewHistorySrc.includes('isArchiveAnchorCompatible'), 'Preview history module must use isArchiveAnchorCompatible');
    assert.ok(previewRefreshSrc.includes('recordDomesticTick(ctx, id, effectiveT, price, src)'), 'Preview refresh module must persist source tags on domestic ticks');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('market-core & client VM: preservePricePrecision handles micro-cap prices, isLivePointCompatibleWithChart & withCurrent block cross-source jumps while keeping genuine volatility', () => {
  // 1. Micro-cap precision (babydoge ~1.99e-10) must NOT collapse to 0
  assert.equal(preservePricePrecision(1.99e-10) > 1e-11, true, 'babydoge tiny price must remain positive');
  assert.equal(preservePricePrecision('0.000000000199'), 1.99e-10);
  assert.equal(preservePricePrecision(177.84), 177.84);

  // 2. normalizeHistorySourceTag strips storage/UI wrappers & keeps canonical upstream
  assert.equal(normalizeHistorySourceTag('f_nerkhara'), 'nerkhara');
  assert.equal(normalizeHistorySourceTag('wallex_cache'), 'wallex');
  assert.equal(normalizeHistorySourceTag('d1_intraday'), '');
  assert.equal(normalizeHistorySourceTag('server-sparks-snapshot'), '');

  // 3. isLivePointCompatibleWithChart permits smooth domestic cross-source (<=2.5%), blocks >2.5% cross-source & exchange mismatch, permits same-source 4% volatility, caps unlabeled at 1.5%
  assert.equal(isLivePointCompatibleWithChart('nerkhara', 'bonbast', 91000, 91450, 0.015), true, 'Smooth domestic cross-provider tick (<=2.5%) is allowed');
  assert.equal(isLivePointCompatibleWithChart('nerkhara', 'bonbast', 91000, 94000, 0.015), false, 'Cross-source domestic jump (>2.5%) must be rejected');
  assert.equal(isLivePointCompatibleWithChart('wallex', 'nerkhara', 91500, 91900, 0.015), false);
  assert.equal(isLivePointCompatibleWithChart('nerkhara', 'nerkhara', 91000, 94640, 0.015), true, 'Same-source real 4% swing must be preserved');
  assert.equal(isLivePointCompatibleWithChart('', 'bonbast', 91000, 92800, 0.015), false, 'Unlabeled chart rejects >1.5% jump');
  assert.equal(isLivePointCompatibleWithChart('nerkhara', '', 91000, 92000, 0.015), true, 'Unlabeled <=1.5% is admitted');

  // 4. selectConsistentIntradaySeries Mode A (legacy unlabeled D1 rows) caps live append at 1.5% and keeps canonicalSource empty if rejected
  const now = Math.floor(Date.now() / 1000);
  const modeARes = selectConsistentIntradaySeries(
    [[now - 1200, 91000, ''], [now - 600, 91050, '']],
    { preferredSource: 'bonbast', livePoint: [now - 60, 93200, 'bonbast'], legacyBoundaryMaxDiff: 0.015 }
  );
  assert.equal(modeARes.points.length, 2, 'Mode A must reject >1.5% legacy-to-live jump');
  assert.equal(modeARes.canonicalSource, '', 'Mode A rejected live point must not mislabel canonicalSource');

  // 5. Evaluate client withCurrent(), normalizeClientSourceTag(), resolveChartCanonicalSource(), renderDetailSourceMeta context in node:vm
  const html = assembleFrontendHtml();
  const chartStart = html.indexOf('function normalizeClientSourceTag(');
  const chartEnd = html.indexOf('function spark(a){');
  const clientRangesStart = html.indexOf('const CLIENT_RANGES=');
  const valClientEnd = html.indexOf('const RESOLUTION_LABELS = {', clientRangesStart);
  const withCurStart = html.indexOf('function withCurrent(');
  const withCurEnd = html.indexOf('function applyServerSparks(', withCurStart);
  assert.ok(chartStart > 0 && chartEnd > chartStart && clientRangesStart > 0 && valClientEnd > clientRangesStart && withCurStart > 0 && withCurEnd > withCurStart);

  const clientSparkDom = new Map();
  const ctx = {
    Math, Number, Array, String, Boolean, Object, Set, Map, Date, isFinite,
    uid: () => 't1',
    histories: new Map(),
    sparkSvgCache: new Map(),
    sparkSvgMeta: new Map(),
    sparkSvgSeq: 0,
    instantiateSparkSvg: (s) => String(s || '').replace(/__SGID__/g, 'sg_test'),
    normalizeChartPoints: (pts) => (Array.isArray(pts) ? pts.filter((p) => Array.isArray(p) && p[0] > 0 && p[1] > 0) : []),
    chartGeometry: (pts) => pts.map((p, i) => [i * 10, 100]),
    smoothPath: (p) => (p.length >= 2 ? `M${p[0][0]},${p[0][1]} L${p[1][0]},${p[1][1]}` : ''),
    getClientGapThresholdSec: () => 90000,
    splitClientChartGapSegments: (pts) => [pts.map((pt, i) => [pt, i])],
    chartSVG: (pts) => `<svg data-pts="${pts.length}"><path d="M0,0"/></svg>`,
    asset: (id) => ({ id, price: 96500, source: 'bonbast', updatedAt: now - 30, cat: 'currency', change: 1.2 }),
    document: {
      querySelectorAll: (sel) => {
        const m = /^\[data-spark="([^"]+)"\]$/.exec(sel);
        if (!m) return [];
        const el = clientSparkDom.get(m[1]);
        return el ? [el] : [];
      }
    }
  };
  vm.createContext(ctx);
  vm.runInContext(
    html.slice(clientRangesStart, valClientEnd) + '\n' +
    html.slice(chartStart, chartEnd) + '\n' +
    html.slice(withCurStart, withCurEnd),
    ctx
  );

  // Confirm all portfolioChart / drawDetail call sites pass meta to withCurrent
  const bareWithCurrentCalls = html.match(/withCurrent\([^)\n]+,\s*['"][^'"]+['"]\s*\)/g) || [];
  assert.equal(bareWithCurrentCalls.length, 0, `Found withCurrent() calls missing meta argument: ${bareWithCurrentCalls.join('; ')}`);

  const basePts = [[now - 1800, 91000], [now - 1200, 91150], [now - 600, 91300]];
  // Live Bonbast (96500) onto NerkhAra 1D chart -> must be blocked
  const blockedCross = ctx.withCurrent(basePts, { id: 'usd', price: 96500, source: 'bonbast', updatedAt: now - 20, cat: 'currency' }, '1D', { source: 'd1_intraday', chartSource: 'nerkhara', isDomestic: true });
  assert.equal(blockedCross.length, 3, 'Client withCurrent must NOT append Bonbast live price onto NerkhAra series');
  assert.equal(blockedCross.some((p) => p[1] === 96500), false);

  // Smooth domestic cross-source (91500 vs 91300, ~0.22%) is allowed while >2.5% cross-source jump (94000) is blocked
  const smoothDomCross = ctx.withCurrent(basePts, { id: 'usd', price: 91500, source: 'iran_market', updatedAt: now - 20, cat: 'currency' }, '1D', { source: 'd1_intraday', chartSource: 'nerkhara', isDomestic: true });
  assert.equal(smoothDomCross.length, 4, 'Client withCurrent permits continuous domestic cross-source transition (<=2.5%)');
  const blockedCrossJump = ctx.withCurrent(basePts, { id: 'usd', price: 94000, source: 'iran_market', updatedAt: now - 20, cat: 'currency' }, '1D', { source: 'd1_intraday', chartSource: 'nerkhara', isDomestic: true });
  assert.equal(blockedCrossJump.length, 3, 'Client withCurrent must block >2.5% domestic cross-source jump');

  // Same-source real swing (94500, ~3.5%) MUST be appended cleanly
  const sameSourceSwing = ctx.withCurrent(basePts, { id: 'usd', price: 94500, source: 'nerkhara', updatedAt: now - 20, cat: 'currency' }, '1D', { source: 'd1_intraday', chartSource: 'nerkhara', isDomestic: true });
  assert.equal(sameSourceSwing.length, 4, 'Client withCurrent must preserve genuine same-source market volatility');
  assert.equal(sameSourceSwing[3][1], 94500);

  // Legacy unlabeled chart (meta = null) blocks >1.5% jump (formerly 35% allowed!)
  const blockedLegacyJump = ctx.withCurrent(basePts, { id: 'usd', price: 93200, source: '', updatedAt: now - 20, cat: 'currency' }, '1D', null);
  assert.equal(blockedLegacyJump.length, 3, 'Client withCurrent must reject >1.5% jump when chartSource is missing');
});

test('Worker & client sparkline immediate display: cold-start domestic sparse backfill builds u-tagged sparks including babydoge, and initial load renders SVGs with 0 clicks', async () => {
  __resetWorkerStateForTests();
  const now = Math.floor(Date.now() / 1000);
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const { DB } = createSqliteD1Wrapper(db);

  // Seed only 1 D1 point for silver999 & usd (cold-start / sparse intraday ticks), and 0 points for eur
  db.prepare('INSERT INTO price_history_v2(asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('usd', now - 1200, 91200, 'nerkhara');
  db.prepare('INSERT INTO price_history_v2(asset_id, t, price, src) VALUES (?, ?, ?, ?)').run('silver999', now - 1200, 145000, 'nerkhara');

  const kvStore = new Map([
    [
      KV_SNAPSHOT_KEY,
      JSON.stringify({
        version: 1,
        snapshotId: 'snap_sparse_test',
        snapshotSeq: 5,
        updatedAt: now - 20,
        checkedAt: now - 20,
        items: {
          usd: { price: 91300, change: 0.4, unit: 'IRT', src: 'nerkhara', t: now - 20, sourceTimestamp: now - 20 },
          eur: { price: 99200, change: 0.5, unit: 'IRT', src: 'nerkhara', t: now - 20, sourceTimestamp: now - 20 },
          silver999: { price: 145500, change: 0.6, unit: 'IRT', src: 'nerkhara', t: now - 20, sourceTimestamp: now - 20 },
          usdt: { price: 91600, change: 0.2, unit: 'IRT', src: 'wallex', crypto: true, t: now - 20, sourceTimestamp: now - 20 },
          btc: { price: 95200, change: 1.5, unit: 'USDT', crypto: true, src: 'kucoin', pair: 'BTC-USDT', sym: 'BTC', t: now - 20 },
          babydoge: { price: 1.99e-10, change: 2.1, unit: 'USDT', crypto: true, src: 'okx', pair: 'BABYDOGE-USDT', sym: 'BABYDOGE', t: now - 20 }
        },
        feeds: {}
      })
    ]
  ]);
  const env = {
    DB,
    PRICES_KV: {
      async get(k, opts) {
        const raw = kvStore.get(k);
        return raw && opts?.type === 'json' ? JSON.parse(raw) : raw;
      },
      async put(k, v) { kvStore.set(k, v); }
    }
  };

  const yDay = new Date((now - 86400) * 1000).toISOString().slice(0, 10);
  const tDay = new Date((now - 43200) * 1000).toISOString().slice(0, 10);
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u === 'https://nerkhara.com/api/v1/history/usd.json') {
      return new Response(JSON.stringify({ points: [[yDay, 90900], [tDay, 91050]] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'https://nerkhara.com/api/v1/history/eur.json') {
      return new Response(JSON.stringify({ points: [[yDay, 98800], [tDay, 99000]] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://nerkhara.com/api/v1/history/silver')) {
      return new Response(JSON.stringify({ points: [[yDay, 144200], [tDay, 144800]] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://api.wallex.ir/v1/udf/history?')) {
      const ptsT = [], ptsC = [];
      for (let h = 23; h >= 1; h--) {
        ptsT.push(now - h * 3600);
        ptsC.push(91350 + (23 - h) * 10);
      }
      return new Response(JSON.stringify({
        s: 'ok',
        t: ptsT,
        c: ptsC
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://api.kucoin.com/api/v1/market/candles?')) {
      return new Response(JSON.stringify({
        data: [[String(now - 3600), '94900', '95000'], [String(now - 1800), '95000', '95150']]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://www.okx.com/api/v5/market/candles?')) {
      return new Response(JSON.stringify({
        data: [
          [String((now - 3600) * 1000), '0.000000000192', '0', '0', '0.000000000195'],
          [String((now - 1800) * 1000), '0.000000000195', '0', '0', '0.000000000198']
        ]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    const snap = await getPrices(env);
    await buildAndPersistServerSparks(env, snap, now, { forceFull: true });
    const sparksSnap = await getSparks(env);
    assert.ok(sparksSnap?.sparks?.usd?.p?.length >= 2, 'Cold-start/sparse USD sparkline must be built on server');
    assert.equal(sparksSnap.sparks.usd.u, 'nerkhara');
    assert.ok(sparksSnap?.sparks?.eur?.p?.length >= 2, 'Zero-tick domestic EUR sparkline must be backfilled from archive');
    assert.ok(sparksSnap?.sparks?.silver999?.p?.length >= 2, 'Sparse silver999 sparkline must be backfilled on server');
    assert.ok(sparksSnap?.sparks?.babydoge?.p?.length >= 2, 'Micro-cap babydoge (1.99e-10) sparkline must survive precision preservation');
    assert.ok(sparksSnap.sparks.babydoge.p[0][1] > 1e-11 && sparksSnap.sparks.babydoge.p[0][1] < 1e-8);
    assert.equal(sparksSnap.sparks.usdt.u, 'wallex');

    // Second pass preserves canonical source tag u even across rolling refresh
    await buildAndPersistServerSparks(env, snap, now + 60, { forceFull: false });
    const sparksSnap2 = await getSparks(env);
    assert.equal(sparksSnap2.sparks.usd.u, 'nerkhara', 'Rolling refresh must preserve canonical upstream tag u');
    assert.equal(sparksSnap2.sparks.babydoge.u, 'okx', 'Rolling crypto refresh must preserve canonical upstream tag u');

    // Verify /api/history response includes explicit chartSource field for client matching
    const histRes = await history(env, new URL('https://darayi.example/api/history?id=usd&range=1D'), { waitUntil() {} });
    const histJson = await histRes.json();
    assert.equal(histJson.chartSource, 'nerkhara');

    // Verify client index.html spark() + applyServerSparks() + loadSparks() + loadPrices() in VM:
    // even if 1 asset was clicked before loadSparks arrived (sparkSvgCache.size === 1),
    // loadPrices() still triggers loadSparks() & populates remaining cards (eur, silver999, babydoge) without clicking!
    const html = assembleFrontendHtml();
    assert.equal(html.includes('sparkSvgCache.size===0'), false, 'loadPrices must NOT skip applyServerSparks/loadSparks just because 1 card was clicked');

    const srcHelperStart = html.indexOf('const sparkSvgCache = new Map();');
    const srcHelperEnd = html.indexOf('function lineChart(', srcHelperStart);
    const clientRangesStart = html.indexOf('const CLIENT_RANGES=');
    const valClientEnd = html.indexOf('const RESOLUTION_LABELS = {', clientRangesStart);
    const loadPricesStart = html.indexOf('async function loadPrices(');
    const loadPricesEnd = html.indexOf('let syncCryptoActive = false;', loadPricesStart);
    const withCurStart = html.indexOf('function withCurrent(');
    const loadSparksEnd = html.indexOf('const preloadedIconUrls = new Set();', withCurStart);
    const hydStart = html.indexOf('function hydrateSparks(');
    const hydEnd = html.indexOf('let sparkScrollTimer=0;', hydStart);

    const cardEls = ['usd', 'eur', 'silver999', 'babydoge'].map((id) => ({
      dataset: { spark: id, sparkState: '' },
      innerHTML: '',
      querySelector: function (q) { return q === 'svg' && this.innerHTML.includes('<svg') ? {} : null; }
    }));
    const liveAssets = {
      usd: { id: 'usd', price: 91300, source: 'nerkhara', updatedAt: now - 15, cat: 'currency', change: 0.4 },
      eur: { id: 'eur', price: 99200, source: 'nerkhara', updatedAt: now - 15, cat: 'currency', change: 0.5 },
      silver999: { id: 'silver999', price: 145500, source: 'nerkhara', updatedAt: now - 15, cat: 'gold', change: 0.6 },
      babydoge: { id: 'babydoge', price: 1.99e-10, source: 'okx', updatedAt: now - 15, cat: 'crypto', change: 2.1 }
    };
    let sparksCalls = 0;
    const clientCtx = {
      Math, Number, Array, String, Boolean, Object, Set, Map, Date, isFinite,
      AbortSignal: { timeout: () => undefined },
      clearTimeout, setTimeout,
      uid: () => 't2',
      escapeHtml: (s) => String(s ?? ''),
      histories: new Map(),
      state: { lastSync: '' },
      window: {},
      navigator: { onLine: true },
      document: {
        hidden: false,
        querySelectorAll: (sel) => {
          if (sel === '[data-spark]') return cardEls;
          const m = /^\[data-spark="([^"]+)"\]$/.exec(sel);
          if (m) return cardEls.filter((el) => el.dataset.spark === m[1]);
          return [];
        }
      },
      $: () => null,
      normalizeChartPoints: (pts) => (Array.isArray(pts) ? pts.filter((p) => Array.isArray(p) && p[0] > 0 && p[1] > 0) : []),
      chartGeometry: (pts) => pts.map((p, i) => [i * 10, 100]),
      smoothPath: (p) => (p.length >= 2 ? `M${p[0][0]},${p[0][1]} L${p[1][0]},${p[1][1]}` : ''),
      getClientGapThresholdSec: () => 90000,
      splitClientChartGapSegments: (pts) => [pts.map((pt, i) => [pt, i])],
      chartSVG: (pts) => `<svg data-pts="${pts.length}"><path d="M0,0"/></svg>`,
      asset: (id) => liveAssets[id],
      applyPrices: () => ({ n: 4, added: 0, sig: 's1' }),
      savePriceCache: () => {},
      loadCryptoIconsOnce: () => {},
      evaluateAlerts: () => {},
      renderAll: () => {},
      softRender: () => {},
      renderPortfolio: () => {},
      snapshot: () => {},
      updateTrust: () => {},
      triggerServerStatusIntro: () => {},
      toast: () => {},
      prefetchUpcomingAssets: () => {},
      api: async (url) => {
        if (url.startsWith('/api/prices')) {
          return {
            ok: true,
            snapshotId: 'snap_1',
            snapshotSeq: 1,
            sparksSnapshotId: 'spark_1',
            updatedAt: now - 15,
            items: liveAssets
          };
        }
        if (url.startsWith('/api/sparks')) {
          sparksCalls++;
          if (sparksCalls === 1) {
            return { ok: true, unavailable: true, count: 0, sparks: {} };
          }
          return { ok: true, unavailable: false, snapshotId: 'spark_1', sparks: sparksSnap.sparks };
        }
        throw new Error('unexpected api ' + url);
      },
      priceJob: null, sparksJob: null, serverSparksMap: {}, serverSparksLoadedOnce: false,
      serverSparksUnavailable: false, serverSparksStale: false, serverSparksStatus: 'idle',
      lastSparksLoadedAt: 0, lastSparksSnapshotId: null, sparksRetryCount: 0, sparksRetryTimer: 0,
      lastPriceFetchTime: 0, lastServerReceiveTime: 0, consecutivePriceFails: 0, serverConnected: null,
      lastServerSnapshotId: null, lastServerSnapshotSeq: 0, serverSnapshotStatus: 'idle',
      serverSnapshotStale: false, serverSnapshotUpdatedAt: 0, hasFreshPricesLoaded: false,
      lastPriceSig: '', splashPending: false, statusIntroTriggered: true
    };
    vm.createContext(clientCtx);
    vm.runInContext(
      html.slice(clientRangesStart, valClientEnd) + '\n' +
      html.slice(srcHelperStart, srcHelperEnd) + '\n' +
      html.slice(withCurStart, loadSparksEnd) + '\n' +
      html.slice(hydStart, hydEnd) + '\n' +
      html.slice(loadPricesStart, loadPricesEnd),
      clientCtx
    );

    // Simulate user clicked only 1 card ('usd') while /api/sparks initially returned unavailable
    vm.runInContext('sparkSvgCache.set("usd", "<svg id=\\"pre\\"></svg>");', clientCtx);
    await vm.runInContext('loadSparks(true)', clientCtx);
    assert.equal(vm.runInContext('serverSparksUnavailable', clientCtx), true);
    vm.runInContext('clearTimeout(sparksRetryTimer); sparksRetryTimer = 0;', clientCtx);

    // Now /api/prices runs -> must NOT bail out because sparkSvgCache.size === 1! It reloads /api/sparks and renders ALL 4 cards
    await vm.runInContext('loadPrices(false)', clientCtx);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sparksCalls, 2, 'loadPrices must trigger /api/sparks recovery even when 1 card was cached');
    for (const el of cardEls) {
      assert.equal(el.dataset.sparkState, 'ready', `Card ${el.dataset.spark} must be ready without clicking`);
      assert.ok(el.innerHTML.includes('<svg'), `Card ${el.dataset.spark} must contain rendered SVG`);
    }

    // Also test synchronous spark(a) renders SVG directly from serverSparksMap without prior DOM pass
    vm.runInContext('sparkSvgCache.clear();', clientCtx);
    const directMarkup = vm.runInContext('spark(asset("babydoge"))', clientCtx);
    assert.ok(directMarkup.includes('<svg') && directMarkup.includes('data-spark-state="ready"'));

    // Mirror parity in Preview modules
    const previewPublicSrc = fs.readFileSync(new URL('./src/preview/routes/public.ts', import.meta.url), 'utf8');
    const previewSparksSrc = fs.readFileSync(new URL('./src/preview/market/sparks.ts', import.meta.url), 'utf8');
    assert.ok(previewPublicSrc.includes('isLivePointCompatibleWithChart'), 'Preview public routes must use isLivePointCompatibleWithChart');
    assert.ok(previewSparksSrc.includes('sparseDomArchiveBackfill'), 'Preview sparks module must include domestic cold-start archive backfill for sparks');
    assert.ok(previewPublicSrc.includes('chartSource:'), 'Preview /api/history must pass chartSource to buildHistoryMetadata');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('detail modal drawDetail is completely isolated from sparkSvgCache, partial /api/sparks retries cleanly, and wallex_cache enforces source parity', async () => {
  __resetWorkerStateForTests();
  const html = assembleFrontendHtml();
  const now = Math.floor(Date.now() / 1000);

  // 1. VM check: opening & drawing detail modal (1D) MUST NOT touch sparkSvgCache, sparkSvgMeta, or [data-spark]
  const srcHelperStart = html.indexOf('const sparkSvgCache = new Map();');
  const chartGeomEnd = html.indexOf('function paintChart(');
  const clientRangesStart = html.indexOf('const CLIENT_RANGES=');
  const getHistStart = html.indexOf('const histories=new Map()');
  const withCurEnd = html.indexOf('const preloadedIconUrls = new Set();', getHistStart);
  const valClientEnd = html.indexOf('const RESOLUTION_LABELS = {', clientRangesStart);
  const drawDetailStart = html.indexOf('const RESOLUTION_LABELS = {');
  const drawDetailEnd = html.indexOf('const histories=new Map()', drawDetailStart);
  const hydStart = html.indexOf('function hydrateSparks(');
  const hydEnd = html.indexOf('let sparkScrollTimer=0;', hydStart);
  const loadPricesStart = html.indexOf('async function loadPrices(');
  const loadPricesEnd = html.indexOf('let syncCryptoActive = false;', loadPricesStart);

  const cardEl = {
    dataset: { spark: 'usd', sparkState: 'ready' },
    innerHTML: '<svg data-origin="server-spark"><path d="M0,1 L10,2"/></svg>',
    querySelector: function (q) { return q === 'svg' && this.innerHTML.includes('<svg') ? {} : null; }
  };
  const missingCardEl = {
    dataset: { spark: 'btc', sparkState: '' },
    innerHTML: '',
    querySelector: function (q) { return q === 'svg' && this.innerHTML.includes('<svg') ? {} : null; }
  };
  const detailChartEl = { innerHTML: '', dataset: {} };
  const detailNoteEl = { textContent: '' };
  const detailStartEl = { textContent: '' };
  const detailHdrEl = { innerHTML: '', className: '' };
  const detailMetaEl = { innerHTML: '' };
  const capEndEl = { textContent: '' };

  const fetchOptsLog = [];
  let sparksAttempt = 0;
  const liveAssets = {
    usd: { id: 'usd', price: 294700, source: 'nerkhara', updatedAt: now - 20, sourceTimestamp: now - 20, cat: 'currency', currency: 'IRT', change: -0.5 },
    btc: { id: 'btc', price: 43200, source: 'kucoin', updatedAt: now - 20, sourceTimestamp: now - 20, cat: 'crypto', currency: 'USDT', change: -1.2 }
  };

  const ctx = {
    Math, Number, Array, String, Boolean, Object, Set, Map, Date, isFinite,
    AbortSignal: { timeout: () => undefined },
    clearTimeout, setTimeout,
    uid: () => 'd1',
    escapeHtml: (s) => String(s ?? ''),
    state: { lastSync: '' },
    window: {},
    navigator: { onLine: true },
    RANGE_LABEL: { '1H': '1H', '1D': '1D', '3D': '3D', '1W': '1W', '1M': '1M', '1Y': '1Y' },
    isClientTehranMarketOpen: () => false,
    isStale: () => false,
    formatApiSourceName: (s) => s,
    formatChartResolutionLabel: () => '۵ دقیقه‌ای',
    formatRelativeDate: () => 'لحظاتی پیش',
    fmtPctSign: (v) => `${v}%`,
    quote: (a, v) => String(v ?? a?.price ?? ''),
    asset: (id) => liveAssets[id],
    paintChart: (box, pts) => { box.innerHTML = `<svg data-detail-pts="${pts.length}"></svg>`; },
    prefetchUpcomingAssets: () => {},
    applyPrices: () => ({ n: 2, added: 0, sig: 'sig_fresh' }),
    savePriceCache: () => {},
    loadCryptoIconsOnce: () => {},
    evaluateAlerts: () => {},
    renderAll: () => {},
    softRender: () => {},
    renderPortfolio: () => {},
    snapshot: () => {},
    updateTrust: () => {},
    triggerServerStatusIntro: () => {},
    toast: () => {},
    $: (sel) => {
      if (sel === '#detailChart') return detailChartEl;
      if (sel === '#detailNote') return detailNoteEl;
      if (sel === '#detailRangeStart') return detailStartEl;
      if (sel === '#detailHeaderChange') return detailHdrEl;
      if (sel === '#detailSourceMeta') return detailMetaEl;
      if (sel === '.detail-chart-caption') return { style: {}, lastElementChild: capEndEl };
      return null;
    },
    $$: () => [],
    document: {
      hidden: false,
      querySelectorAll: (sel) => {
        if (sel === '[data-spark]') return [cardEl, missingCardEl];
        const m = /^\[data-spark="([^"]+)"\]$/.exec(sel);
        if (m) return [cardEl, missingCardEl].filter((e) => e.dataset.spark === m[1]);
        return [];
      }
    },
    api: async (url, opts) => {
      fetchOptsLog.push({ url, cache: opts?.cache || 'unset' });
      if (url.startsWith('/api/prices')) {
        return { ok: true, snapshotId: 'snap_10', snapshotSeq: 10, sparksSnapshotId: 'spark_10', updatedAt: now - 10, items: liveAssets };
      }
      if (url.startsWith('/api/sparks')) {
        sparksAttempt++;
        if (sparksAttempt === 1) {
          return {
            ok: true, unavailable: false, incomplete: true, snapshotId: 'spark_9',
            sparks: { usd: { r: '1D', s: 'd1_intraday', u: 'nerkhara', p: [[now - 86400, 296000], [now - 3600, 294800]] } }
          };
        }
        return {
          ok: true, unavailable: false, incomplete: false, snapshotId: 'spark_10',
          sparks: {
            usd: { r: '1D', s: 'd1_intraday', u: 'nerkhara', p: [[now - 86400, 296000], [now - 3600, 294800]] },
            btc: { r: '1D', s: 'kucoin', u: 'kucoin', p: [[now - 86400, 44000], [now - 3600, 43300]] }
          }
        };
      }
      throw new Error('unexpected url: ' + url);
    },
    priceJob: null, sparksJob: null, serverSparksMap: {}, serverSparksLoadedOnce: false,
    serverSparksUnavailable: false, serverSparksStale: false, serverSparksStatus: 'idle',
    lastSparksLoadedAt: 0, lastSparksSnapshotId: null, sparksRetryCount: 0, sparksRetryTimer: 0,
    lastPriceFetchTime: 0, lastServerReceiveTime: 0, consecutivePriceFails: 0, serverConnected: null,
    lastServerSnapshotId: null, lastServerSnapshotSeq: 0, serverSnapshotStatus: 'idle',
    serverSnapshotStale: false, serverSnapshotUpdatedAt: 0, hasFreshPricesLoaded: false,
    lastPriceSig: '', splashPending: false, statusIntroTriggered: true, detailState: null, chartReq: 0
  };
  vm.createContext(ctx);
  vm.runInContext(
    html.slice(clientRangesStart, valClientEnd) + '\n' +
    html.slice(srcHelperStart, chartGeomEnd) + '\n' +
    html.slice(drawDetailStart, drawDetailEnd) + '\n' +
    html.slice(getHistStart, withCurEnd) + '\n' +
    html.slice(hydStart, hydEnd) + '\n' +
    html.slice(loadPricesStart, loadPricesEnd),
    ctx
  );

  vm.runInContext(
    'globalThis.__vm = { sparkSvgCache, sparkSvgMeta, setDetailState: (v) => { detailState = v; }, getRetryTimer: () => sparksRetryTimer, clearRetry: () => { clearTimeout(sparksRetryTimer); sparksRetryTimer = 0; } };',
    ctx
  );
  // Set known server spark template & DOM for usd
  const preSvg = '<svg data-origin="server-spark"><path d="M4,20 L119,30"/></svg>';
  ctx.__vm.sparkSvgCache.set('usd', preSvg);
  ctx.__vm.sparkSvgMeta.set('usd', { at: Date.now(), range: '1D', chartSource: 'nerkhara' });
  cardEl.innerHTML = preSvg;

  // Draw 1D detail chart with very different points -> MUST NOT touch sparkSvgCache, sparkSvgMeta, or cardEl!
  ctx.__vm.setDetailState({
    id: 'usd',
    range: '1D',
    points: [[now - 86400, 280000], [now - 7200, 310000], [now - 600, 294700]],
    meta: { source: 'd1_intraday', chartSource: 'nerkhara', isDomestic: true }
  });
  ctx.drawDetail();
  assert.equal(ctx.__vm.sparkSvgCache.get('usd'), preSvg, 'drawDetail must never overwrite sparkSvgCache');
  assert.equal(cardEl.innerHTML, preSvg, 'drawDetail must never overwrite DOM card [data-spark]');
  assert.ok(detailChartEl.innerHTML.includes('data-detail-pts="4"'), 'detail chart must still render its own SVG with compatible live point');

  // Verify partial /api/sparks (attempt 1) schedules retry, uses cache:'no-cache', and merges without wiping usd
  await ctx.loadSparks(false);
  assert.equal(fetchOptsLog.find((x) => x.url === '/api/sparks')?.cache, 'no-cache', 'loadSparks must always pass cache: no-cache');
  assert.ok(ctx.__vm.getRetryTimer() !== 0, 'Partial /api/sparks response must schedule retry');
  ctx.__vm.clearRetry();

  // Verify loadPrices detects new sparksSnapshotId / missing btc spark and upgrades both cards using no-cache
  await ctx.loadPrices(false);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetchOptsLog.find((x) => x.url === '/api/prices')?.cache, 'no-cache', 'loadPrices must pass cache: no-cache');
  assert.equal(sparksAttempt, 2);
  assert.equal(missingCardEl.dataset.sparkState, 'ready', 'Missing btc card must automatically become ready without clicking');
  assert.ok(missingCardEl.innerHTML.includes('<svg'), 'btc card must render server sparkline SVG automatically');

  // 2. Worker wallex_cache fallback MUST NOT append non-Wallex live tick
  const kvMap = new Map([
    [`hist_cache:usdt:1D`, JSON.stringify({ t: now - 300, points: [[now - 7200, 300000], [now - 3600, 300500]] })],
    ['darayi:prices:snapshot:v2', JSON.stringify({
      version: 2,
      snapshotId: 'snap_t',
      snapshotSeq: 1,
      updatedAt: now - 30,
      checkedAt: now - 30,
      items: { usdt: { price: 315000, src: 'nobitex', unit: 'IRT', kind: 'crypto', crypto: 1, name: 'تتر', sym: 'USDT', t: now - 30, sourceTimestamp: now - 30 } },
      feeds: {}
    })]
  ]);
  const workerEnv = {
    PRICES_KV: {
      async get(k, opts) { const v = kvMap.get(k); return v && opts?.type === 'json' ? JSON.parse(v) : v; },
      async put(k, v) { kvMap.set(k, typeof v === 'string' ? v : JSON.stringify(v)); }
    }
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{}', { status: 503 });
  try {
    const usdtHistRes = await history(workerEnv, new URL('https://darayi.example/api/history?id=usdt&range=1D'), { waitUntil() {} });
    const usdtHistJson = await usdtHistRes.json();
    assert.equal(usdtHistJson.chartSource, 'wallex');
    assert.deepEqual(usdtHistJson.points, [[now - 7200, 300000], [now - 3600, 300500]], 'wallex_cache must NOT append incompatible nobitex live price');
  } finally {
    globalThis.fetch = origFetch;
  }

  // 3. isArchiveAnchorCompatible blocks >20% archive discontinuity even when source matches
  assert.equal(isArchiveAnchorCompatible('nerkhara', 'nerkhara', 60000, 91000), false);
});










