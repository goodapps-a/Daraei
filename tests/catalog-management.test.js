import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  MALET_CATEGORIES,
  classifyTablooSymbol,
  mapLegacyCategoryToMalet,
  DEFAULT_API_SOURCES,
  validateSourceInput,
  readSafeJsonPath,
  formatApiSourceForAdmin,
  buildTablooMergedCatalog,
  makeTablooInternalId,
  isTablooBubbleSymbol,
  resolveCanonicalAssetNames
} from '../src/shared/catalog/index.js';
import {
  ASSET_UNIT_NOTES,
  getAssetUnitSpec,
  resolveCanonicalCurrency,
  applyCanonicalPriceScale,
  applyCanonicalOhlcScale
} from '../src/shared/catalog/names.js';
import { mergeUnifiedDailyHistory } from '../src/shared/history/series.js';
import { preservePricePrecision } from '../src/shared/market/index.js';
import {
  TABLOO_SYNC_INTERVAL_SEC,
  isTablooSyncDue,
  isExcludedTablooCrypto,
  parseTablooPriceRecord,
  validateTablooOhlcCandle,
  fetchTablooSymbols,
  fetchTablooLatestPrices,
  fetchTablooHistoryIndex,
  fetchTablooSymbolHistory
} from '../src/shared/providers/tabloo.js';
import {
  saveValidatedHistoryBatch,
  createOrResumeTablooImportJob,
  runTablooImportStep,
  DEFAULT_D1_DAILY_WRITE_BUDGET
} from '../src/shared/catalog/importer.js';
import {
  ensureCatalogSeeded,
  listApiSources,
  createApiSource,
  updateApiSource,
  toggleApiSource,
  moveApiSourcePriority,
  deleteApiSource,
  testApiSourceConnection,
  listCategoriesWithCounts,
  listCatalogAssets,
  updateCatalogAsset,
  upsertAssetMapping,
  removeAssetMapping,
  syncTablooCatalogAndPrices,
  advanceTablooHistoryImportCron,
  pauseTablooImport,
  getActiveSourceHistoryDaily
} from '../src/worker/services/catalog.js';
import { handleAdminCatalogRoute } from '../src/worker/routes/admin-catalog.js';
import { HttpError as WorkerHttpError } from '../src/worker/http.js';

function createTestEnv(extraEnv = {}) {
  const sqlite = new DatabaseSync(':memory:');
  const rootDir = process.cwd();
  sqlite.exec(fs.readFileSync(path.join(rootDir, 'schema.sql'), 'utf8'));
  sqlite.exec(fs.readFileSync(path.join(rootDir, 'migrations', '010_asset_catalog_and_sources.sql'), 'utf8'));

  const wrapStmt = (sql, bound = []) => ({
    sql,
    bound,
    bind(...args) { return wrapStmt(sql, args); },
    async first(colName) {
      const row = sqlite.prepare(sql).get(...bound);
      if (!row) return null;
      return colName ? (row[colName] ?? null) : row;
    },
    async all() {
      const rows = sqlite.prepare(sql).all(...bound);
      return { results: rows || [], success: true, meta: {} };
    },
    async run() {
      const info = sqlite.prepare(sql).run(...bound);
      return { success: true, meta: { changes: Number(info?.changes ?? 0), last_row_id: Number(info?.lastInsertRowid ?? 0) } };
    }
  });

  const db = {
    prepare(sql) { return wrapStmt(sql, []); },
    async exec(sql) { sqlite.exec(sql); return { count: 1, duration: 0 }; },
    async batch(stmts) {
      const out = [];
      sqlite.exec('BEGIN');
      try {
        for (const s of stmts) {
          const isSel = /^\s*(SELECT|PRAGMA|WITH)\b/i.test(s.sql);
          const compiled = sqlite.prepare(s.sql);
          if (isSel) out.push({ results: compiled.all(...s.bound) || [], success: true, meta: {} });
          else {
            const info = compiled.run(...s.bound);
            out.push({ success: true, meta: { changes: Number(info?.changes ?? 0), last_row_id: Number(info?.lastInsertRowid ?? 0) } });
          }
        }
        sqlite.exec('COMMIT');
        return out;
      } catch (err) {
        try { sqlite.exec('ROLLBACK'); } catch {}
        throw err;
      }
    }
  };

  return { sqlite, env: { DB: db, ...extraEnv } };
}

describe('Malet 7 Categories & Classification Rules', () => {
  it('defines exactly 7 canonical Malet categories', () => {
    assert.equal(MALET_CATEGORIES.length, 7);
    assert.deepEqual(
      MALET_CATEGORIES.map((c) => c.id),
      ['currency', 'crypto', 'gold_coin', 'metal', 'energy', 'index', 'other']
    );
    assert.deepEqual(
      MALET_CATEGORIES.map((c) => c.nameFa),
      ['ارز', 'ارز دیجیتال', 'طلا و سکه', 'فلز', 'انرژی', 'شاخص', 'متفرقه']
    );
  });

  it('maps silver999 to metal, usdt to currency, and coin bubbles to gold_coin', () => {
    assert.equal(mapLegacyCategoryToMalet('gold', 'silver999'), 'metal');
    assert.equal(mapLegacyCategoryToMalet('crypto', 'usdt'), 'currency');
    assert.equal(mapLegacyCategoryToMalet('gold', 'gold18'), 'gold_coin');
    assert.equal(classifyTablooSymbol({ symbol: 'COIN_BAHAR_BUBBLE_IRR', category: 'coin', name_fa: 'حباب سکه بهار آزادی' }).categoryId, 'gold_coin');
    assert.equal(classifyTablooSymbol({ symbol: 'XAU_USD', category: 'precious_metal', name_fa: 'انس طلا' }).categoryId, 'gold_coin');
    assert.equal(classifyTablooSymbol({ symbol: 'SILVER_999_IRR', category: 'precious_metal', name_fa: 'نقره ۹۹۹' }).categoryId, 'metal');
    assert.equal(classifyTablooSymbol({ symbol: 'PLATINUM', category: 'precious_metal', name_fa: 'پلاتین' }).categoryId, 'metal');
    assert.equal(classifyTablooSymbol({ symbol: 'PALLADIUM', category: 'precious_metal', name_fa: 'پالادیوم' }).categoryId, 'metal');
  });

  it('distinguishes industrial metals from non-metal commodities and flags ambiguous items for review', () => {
    assert.equal(classifyTablooSymbol({ symbol: 'COPPER', category: 'commodity', name_en: 'Copper' }).categoryId, 'metal');
    assert.equal(classifyTablooSymbol({ symbol: 'ZINC', category: 'commodity', name_en: 'Zinc' }).categoryId, 'metal');
    assert.equal(classifyTablooSymbol({ symbol: 'ALUMINUM', category: 'commodity', name_en: 'Aluminum' }).categoryId, 'metal');
    assert.equal(classifyTablooSymbol({ symbol: 'WHEAT', category: 'commodity', name_en: 'Wheat' }).categoryId, 'other');
    assert.equal(classifyTablooSymbol({ symbol: 'SUGAR', category: 'commodity', name_en: 'Sugar' }).categoryId, 'other');
    assert.equal(classifyTablooSymbol({ symbol: 'BRENT_OIL', category: 'energy', name_en: 'Brent Oil' }).categoryId, 'energy');
    assert.equal(classifyTablooSymbol({ symbol: 'TEDPIX', category: 'index', name_en: 'Tehran Index' }).categoryId, 'index');
    const amb = classifyTablooSymbol({ symbol: 'MYSTERY_COMMODITY', category: 'commodity', name_en: 'Mystery' });
    assert.equal(amb.categoryId, 'other');
    assert.equal(amb.needsReview, true);
  });

  it('strictly excludes crypto symbols even if mislabeled under other', () => {
    assert.equal(isExcludedTablooCrypto('BTC_IRR', 'crypto'), true);
    assert.equal(isExcludedTablooCrypto('USDT_IRR', 'currency'), true);
    assert.equal(isExcludedTablooCrypto('ETH_IRR', 'other'), true);
    assert.equal(isExcludedTablooCrypto('XRP_IRR', 'other'), true);
    assert.equal(isExcludedTablooCrypto('XLM_IRR', 'other'), true);
    assert.equal(classifyTablooSymbol({ symbol: 'ETH_IRR', category: 'other' }).excludedCrypto, true);
  });
});

describe('Tabloo Live Envelope Parsing & Validation', () => {
  it('parses Tabloo { meta, data } envelopes and excludes crypto everywhere', async () => {
    const mockFetch = async (url) => {
      if (url.endsWith('symbols.json')) {
        return {
          meta: { published_at: '2026-12-18T21:38:50.994Z' },
          data: [
            { symbol: 'USD_IRR_FREE', name_fa: 'دلار', category: 'currency', currency: 'IRR', unit: 'unit' },
            { symbol: 'BTC_IRR', name_fa: 'بیت کوین', category: 'crypto', currency: 'IRR', unit: 'unit' },
            { symbol: 'ETH_IRR', name_fa: 'اتریوم', category: 'other', currency: 'IRR', unit: 'unit' },
            { symbol: 'USDT_IRR', name_fa: 'تتر', category: 'currency', currency: 'IRR', unit: 'unit' },
            { symbol: 'ZINC', name_fa: 'روی', category: 'commodity', currency: 'USD', unit: 'unit' }
          ]
        };
      }
      if (url.endsWith('latest-toman.json')) {
        return {
          meta: { published_at: '2026-12-18T21:38:50.994Z', unit: 'toman' },
          data: {
            generated_at: '2026-12-18T21:38:50.994Z',
            categories: {
              currency: [
                { symbol: 'USD_IRR_FREE', price: 286500, currency: 'IRT', unit: 'unit' },
                { symbol: 'BAD_IRR', price: 1000, currency: 'IRR', unit: 'unit' }
              ],
              crypto: [{ symbol: 'BTC_IRR', price: 9000000000, currency: 'IRT', unit: 'unit' }],
              commodity: [{ symbol: 'ZINC', price: 3555.2, currency: 'USD', unit: 'unit' }]
            }
          }
        };
      }
      if (url.endsWith('history/index.json')) {
        return {
          meta: { published_at: '2026-12-18T21:38:50.994Z' },
          data: [
            { symbol: 'USD_IRR_FREE', category: 'currency', file: 'history/USD_IRR_FREE.json', records: 2, currency: 'IRT' },
            { symbol: 'BTC_IRR', category: 'crypto', file: 'history/BTC_IRR.json', records: 100, currency: 'IRT' }
          ]
        };
      }
      return {
        meta: { symbol: 'USD_IRR_FREE', currency: 'IRT', unit: 'toman', source: 'TGJU', next_cursor: null },
        data: [
          { t: '2026-12-17T20:30:00.000Z', open: 285000, high: 287000, low: 284000, close: 286000, origin: 'source', quality: [] },
          { t: '2026-12-18T20:30:00.000Z', open: 286000, high: 288000, low: 285500, close: 286500, origin: 'source', quality: ['stale'] },
          { t: '2026-12-18T20:30:00.000Z', open: 286000, high: 288000, low: 285500, close: 286500, origin: 'source', quality: [] }
        ]
      };
    };

    const sym = await fetchTablooSymbols({ fetchJson: mockFetch });
    assert.equal(sym.symbols.length, 2);
    assert.equal(sym.excludedCrypto, 3);

    const lat = await fetchTablooLatestPrices({ fetchJson: mockFetch });
    assert.equal(lat.pricesBySymbol.size, 2);
    assert.equal(lat.excludedCrypto, 1);
    assert.equal(lat.rejectedReasons.currency_file_mismatch_irr_in_toman, 1);

    const hi = await fetchTablooHistoryIndex({ fetchJson: mockFetch });
    assert.equal(hi.entries.length, 1);
    assert.equal(hi.excludedCrypto, 1);

    const hist = await fetchTablooSymbolHistory('USD_IRR_FREE', { fetchJson: mockFetch });
    assert.equal(hist.rawCount, 3);
    assert.equal(hist.validCount, 2);
    assert.equal(hist.duplicateInSource, 1);
    assert.equal(hist.rows[0].origin, 'TGJU');
    assert.equal(hist.rows[1].quality, 'stale');
  });

  it('rejects IRR in latest-toman.json, missing currency, and inconsistent OHLC', () => {
    assert.equal(parseTablooPriceRecord({ symbol: 'FOO', price: 100, currency: 'IRR' }, { sourceFile: 'latest-toman.json' }).valid, false);
    assert.equal(parseTablooPriceRecord({ symbol: 'FOO', price: 100, currency: '' }, { sourceFile: 'latest-toman.json' }).valid, false);
    assert.equal(validateTablooOhlcCandle({ t: '2026-12-18T20:30:00Z', open: 10, high: 9, low: 8, close: 10 }).valid, false);
    assert.equal(validateTablooOhlcCandle({ t: '2026-12-18T20:30:00Z', open: 10, high: 12, low: 9, close: -1 }).valid, false);
    assert.equal(isTablooSyncDue(1000, 1000 + TABLOO_SYNC_INTERVAL_SEC - 10), false);
    assert.equal(isTablooSyncDue(1000, 1000 + TABLOO_SYNC_INTERVAL_SEC + 10), true);
  });

  it('merges canonical domestic assets without duplication and marks no_price/no_history accurately', () => {
    const existing = {
      silver999: { id: 'silver999', categoryId: 'metal', primarySourceId: 'f_nerkhara', symbol: 'XAG_TMN', nameFa: 'نقره ۹۹۹', meta: { existingDomestic: true }, mappings: [] }
    };
    const merged = buildTablooMergedCatalog({
      symbolsData: [
        { symbol: 'SILVER_999_IRR', category: 'precious_metal', currency: 'IRR', unit: 'gram' },
        { symbol: 'NO_DATA_ITEM', category: 'other', currency: 'IRR', unit: 'unit' },
        { symbol: 'BTC_IRR', category: 'crypto', currency: 'IRR', unit: 'unit' }
      ],
      latestItemsMap: { SILVER_999_IRR: { price: 120000, currency: 'IRT', unit: 'gram', sourceTimestamp: 1766000000 } },
      historyIndexMap: {},
      existingAssetsMap: existing,
      nowSec: 1766000100
    });
    assert.equal(merged.stats.excludedCryptoCount, 1);
    assert.equal(merged.stats.withPriceCount, 1);
    assert.equal(merged.stats.withoutPriceCount, 1);
    assert.equal(merged.stats.withoutHistoryCount, 2);
    const noData = merged.assets.find((a) => a.id === makeTablooInternalId('NO_DATA_ITEM'));
    assert.equal(noData.priceStatus, 'no_price');
    assert.equal(noData.historyStatus, 'no_history');
    assert.equal(noData.isPublic, false);
  });
});

describe('Central API Source Security & CRUD', () => {
  it('blocks SSRF URLs, enforces secret env names, and parses JSON paths safely without eval', () => {
    assert.equal(validateSourceInput({ name: 'Local', adapterKey: 'custom_json_rest', baseUrl: 'http://localhost:8080/api' }).ok, false);
    assert.equal(validateSourceInput({ name: 'Priv', adapterKey: 'custom_json_rest', baseUrl: 'https://192.168.1.5/prices' }).ok, false);
    assert.equal(validateSourceInput({ name: 'Good', adapterKey: 'custom_json_rest', baseUrl: 'https://api.example.com/v1/prices', authType: 'bearer_env', authSecretName: 'MY_API_TOKEN' }).ok, true);
    assert.equal(validateSourceInput({ name: 'BadSecret', adapterKey: 'custom_json_rest', baseUrl: 'https://api.example.com/v1/prices', authType: 'bearer_env', authSecretName: 'sk-live-secret-123' }).ok, false);
    assert.equal(readSafeJsonPath({ data: { items: [{ price: 4200 }] } }, 'data.items.0.price'), 4200);
    assert.equal(readSafeJsonPath({ safe: 1 }, '__proto__.polluted'), undefined);

    const formatted = formatApiSourceForAdmin(
      { id: 'f_test', name: 'Test', authType: 'bearer_env', authSecretName: 'MY_API_TOKEN', config: { pricePath: 'a.b' } },
      { env: { MY_API_TOKEN: 'SUPER_SECRET_VALUE' } }
    );
    assert.equal(JSON.stringify(formatted).includes('SUPER_SECRET_VALUE'), false);
    assert.equal(formatted.authConfigured, true);
  });

  it('supports full API CRUD, priority move, toggle, many-to-many mapping, preserves assets/history on delete, and protects f_wallex', async () => {
    const { env, sqlite } = createTestEnv({ TEST_API_KEY: 'top_secret_never_returned' });
    await ensureCatalogSeeded(env);

    const initial = await listApiSources(env);
    assert.equal(initial.length, DEFAULT_API_SOURCES.length);
    const ws = initial.find((s) => s.id === 'f_nobitex_ws');
    assert.equal(ws.supported, true);
    assert.equal(ws.isEnabled, true);
    const wsToggledOff = await toggleApiSource(env, 'f_nobitex_ws');
    assert.equal(wsToggledOff.isEnabled, false);
    const wsToggledOn = await toggleApiSource(env, 'f_nobitex_ws');
    assert.equal(wsToggledOn.isEnabled, true);

    const created = await createApiSource(env, {
      id: 'f_custom_demo',
      name: 'منبع سفارشی تست',
      adapterKey: 'custom_json_rest',
      baseUrl: 'https://api.example.com/prices',
      authType: 'bearer_env',
      authSecretName: 'TEST_API_KEY',
      config: { pricePath: 'result.usd.price' }
    });
    assert.equal(created.id, 'f_custom_demo');
    assert.equal(JSON.stringify(created).includes('top_secret_never_returned'), false);

    const updated = await updateApiSource(env, 'f_custom_demo', { name: 'منبع سفارشی ویرایش‌شده' });
    assert.equal(updated.name, 'منبع سفارشی ویرایش‌شده');

    await moveApiSourcePriority(env, 'f_custom_demo', 'up');
    await testApiSourceConnection(env, 'f_custom_demo', {
      fetchImpl: async (_url, opts) => {
        assert.equal(opts.headers.authorization, 'Bearer top_secret_never_returned');
        return new Response(JSON.stringify({ result: { usd: { price: 123456 } } }), { status: 200 });
      }
    });

    // اتصال به دارایی و ذخیره یک ردیف تاریخچه تا از حفظ آن هنگام حذف منبع مطمئن شویم
    await upsertAssetMapping(env, 'usd', { apiSourceId: 'f_custom_demo', externalSymbol: 'USD', priority: 10, isPrimary: false });
    sqlite.prepare(`
      INSERT INTO source_history_daily (asset_id, day_ts, open_price, high_price, low_price, close_price, source, upstream_source, currency, unit, imported_at)
      VALUES ('usd', 1766016000, 100, 110, 95, 105, 'tabloo', 'TGJU', 'IRT', 'toman', 1766016000)
    `).run();

    await assert.rejects(() => deleteApiSource(env, 'f_wallex'));
    const delRes = await deleteApiSource(env, 'f_custom_demo');
    assert.equal(delRes.ok, true);
    assert.equal(delRes.preservedAssets, 1);

    const usdStillThere = sqlite.prepare("SELECT id FROM assets WHERE id = 'usd'").get();
    assert.equal(usdStillThere?.id, 'usd');
    const histRows = await getActiveSourceHistoryDaily(env, 'usd', 0, 'tabloo');
    assert.equal(histRows.length, 1);

    const cats = await listCategoriesWithCounts(env);
    assert.equal(cats.length, 7);
    const curCat = await listCatalogAssets(env, { categoryId: 'currency', search: 'usdt' });
    assert.ok(curCat.assets.some((a) => a.id === 'usdt'));
    await assert.rejects(() => upsertAssetMapping(env, 'usdt', { apiSourceId: 'f_tabloo', externalSymbol: 'USDT_IRR' }));
    const metalCat = await listCatalogAssets(env, { categoryId: 'metal', search: 'silver999' });
    assert.ok(metalCat.assets.some((a) => a.id === 'silver999'));
    sqlite.close();
  });
});

describe('Resumable Import, Dedup & D1 Write Budget', () => {
  it('deduplicates against both source_history_daily and legacy iran_market rows', async () => {
    const { env, sqlite } = createTestEnv();
    const day1 = 1765929600; // 2025-12-17
    const day2 = 1766016000; // 2025-12-18
    const day3 = 1766102400; // 2025-12-19

    sqlite.prepare("INSERT INTO price_history_daily (asset_id, day_ts, price, src) VALUES ('usd', ?, 100000, 'iran_market')").run(day1);

    const candles = [
      { dayTs: day1, openPrice: 100000, highPrice: 100000, lowPrice: 100000, closePrice: 100000, currency: 'IRT', unit: 'toman' },
      { dayTs: day2, openPrice: 101000, highPrice: 102000, lowPrice: 100500, closePrice: 101500, currency: 'IRT', unit: 'toman' },
      { dayTs: day3, openPrice: 101500, highPrice: 103000, lowPrice: 101000, closePrice: 102500, currency: 'IRT', unit: 'toman' }
    ];

    const first = await saveValidatedHistoryBatch(env.DB, { assetId: 'usd', externalSymbol: 'USD_IRR_FREE', candles });
    assert.equal(first.saved, 2);
    assert.equal(first.duplicates, 1);

    const second = await saveValidatedHistoryBatch(env.DB, { assetId: 'usd', externalSymbol: 'USD_IRR_FREE', candles });
    assert.equal(second.saved, 0);
    assert.equal(second.duplicates, 3);
    sqlite.close();
  });

  it('supports batching, D1 daily write budget pause, pause/resume, error recording, and retry', async () => {
    const { env, sqlite } = createTestEnv();
    await ensureCatalogSeeded(env);
    assert.equal(DEFAULT_D1_DAILY_WRITE_BUDGET, 25000);

    const entries = [
      { symbol: 'AAA_IRR', records: 150, file: 'history/AAA_IRR.json' },
      { symbol: 'BBB_IRR', records: 50, file: 'history/BBB_IRR.json' }
    ];
    const makeCandles = (count) => Array.from({ length: count }, (_, i) => ({
      dayTs: 1704067200 + i * 86400,
      openPrice: 100 + i,
      highPrice: 105 + i,
      lowPrice: 95 + i,
      closePrice: 102 + i,
      currency: 'IRT',
      unit: 'toman'
    }));

    const job = await createOrResumeTablooImportJob(env.DB, {
      batchSize: 50,
      dailyWriteBudget: 100,
      fetchIndexFn: async () => ({ entries })
    });

    // اجرا تا سقف بودجه (۱۰۰ write) -> باید روی budget_paused متوقف شود
    const step1 = await runTablooImportStep(env.DB, job.id, {
      maxSymbols: 2,
      fetchHistoryFn: async (sym) => ({
        rawCount: sym === 'AAA_IRR' ? 150 : 50,
        expectedCount: sym === 'AAA_IRR' ? 150 : 50,
        duplicateInSource: 0,
        rows: makeCandles(sym === 'AAA_IRR' ? 150 : 50)
      })
    });
    assert.equal(step1.status, 'budget_paused');
    assert.equal(step1.pausedForBudget, true);
    assert.equal(step1.saved, 100);

    // افزایش بودجه و خطای موقت روی BBB_IRR
    const step2 = await runTablooImportStep(env.DB, job.id, {
      maxSymbols: 2,
      dailyWriteBudget: 500,
      fetchHistoryFn: async (sym) => {
        if (sym === 'BBB_IRR') throw new Error('network_timeout');
        return { rawCount: 150, expectedCount: 150, duplicateInSource: 0, rows: makeCandles(150) };
      }
    });
    assert.equal(step2.status, 'completed_with_errors');
    assert.equal(step2.job.failed_symbols, 1);

    // Retry روی نماد ناموفق
    const step3 = await runTablooImportStep(env.DB, job.id, {
      maxSymbols: 2,
      dailyWriteBudget: 500,
      retryFailed: true,
      fetchHistoryFn: async () => ({ rawCount: 50, expectedCount: 50, duplicateInSource: 0, rows: makeCandles(50) })
    });
    assert.equal(step3.status, 'completed');
    assert.equal(step3.job.failed_symbols, 0);
    assert.equal(step3.job.saved_rows, 200);
    sqlite.close();
  });

  it('skips Tabloo sync when not due or when published_at is unchanged', async () => {
    const { env, sqlite } = createTestEnv();
    await ensureCatalogSeeded(env);
    let fetches = 0;
    const mockFetch = async (url) => {
      fetches++;
      if (url.endsWith('symbols.json')) return { meta: { published_at: 'v1' }, data: [{ symbol: 'USD_IRR_FREE', category: 'currency', currency: 'IRR', unit: 'unit' }] };
      if (url.endsWith('latest-toman.json')) return { meta: { published_at: 'v1' }, data: { categories: { currency: [{ symbol: 'USD_IRR_FREE', price: 280000, currency: 'IRT', unit: 'unit' }] } } };
      return { meta: { published_at: 'v1' }, data: [] };
    };
    const r1 = await syncTablooCatalogAndPrices(env, { force: true, nowSec: 10000, fetchJson: mockFetch });
    assert.equal(r1.ok, true);
    assert.equal(r1.skipped, false);
    const fetchesAfterFirst = fetches;

    const r2 = await syncTablooCatalogAndPrices(env, { force: false, nowSec: 10600, fetchJson: mockFetch });
    assert.equal(r2.skipped, true);
    assert.equal(r2.reason, 'not_due');
    assert.equal(fetches, fetchesAfterFirst);

    const r3 = await syncTablooCatalogAndPrices(env, { force: false, nowSec: 10000 + TABLOO_SYNC_INTERVAL_SEC + 5, fetchJson: mockFetch });
    assert.equal(r3.skipped, true);
    assert.equal(r3.reason, 'unchanged_published_at');
    sqlite.close();
  });

  it('does not advance lastTs past budget-skipped rows when later candles are duplicates', async () => {
    const { env, sqlite } = createTestEnv();
    const d1 = 1765929600;
    const d2 = 1766016000;
    const d3 = 1766102400;
    // d3 already exists in source_history_daily; d1 and d2 are new
    sqlite.prepare(
      "INSERT INTO source_history_daily (asset_id, day_ts, open_price, high_price, low_price, close_price, source, currency, unit, imported_at) VALUES ('usd', ?, 102000, 102000, 102000, 102000, 'tabloo', 'IRT', 'toman', 1)"
    ).run(d3);

    const candles = [
      { dayTs: d1, openPrice: 100000, highPrice: 100000, lowPrice: 100000, closePrice: 100000, currency: 'IRT', unit: 'toman' },
      { dayTs: d2, openPrice: 101000, highPrice: 101000, lowPrice: 101000, closePrice: 101000, currency: 'IRT', unit: 'toman' },
      { dayTs: d3, openPrice: 102000, highPrice: 102000, lowPrice: 102000, closePrice: 102000, currency: 'IRT', unit: 'toman' }
    ];

    const res = await saveValidatedHistoryBatch(env.DB, {
      assetId: 'usd',
      externalSymbol: 'USD_IRR_FREE',
      candles,
      maxWrites: 1
    });
    assert.equal(res.saved, 1);
    assert.equal(res.skippedForBudget, 2);
    // Crucial: lastTs must stop at d1 (NOT jump to duplicate d3!)
    assert.equal(res.lastTs, d1);
    sqlite.close();
  });

  it('auto-imports Tabloo history incrementally via cron, respects maxWritesPerRun, admin pause, completion, and daily budget', async () => {
    const { env, sqlite } = createTestEnv();
    await ensureCatalogSeeded(env);

    const entries = [
      { symbol: 'USDT_IRR', category: 'other', records: 10, file: 'history/USDT_IRR.json' },
      { symbol: 'BTC_IRR', category: 'crypto', records: 10, file: 'history/BTC_IRR.json' },
      { symbol: 'USD_IRR_FREE', category: 'currency', records: 120, file: 'history/USD_IRR_FREE.json' }
    ];
    const makeRows = (n) => Array.from({ length: n }, (_, i) => ({
      dayTs: 1704067200 + i * 86400,
      openPrice: 100 + i,
      highPrice: 105 + i,
      lowPrice: 95 + i,
      closePrice: 102 + i,
      currency: 'IRT',
      unit: 'toman'
    }));

    let indexCalls = 0;
    let histCalls = 0;
    const fetchIndexFn = async () => { indexCalls++; return { entries }; };
    const fetchHistoryFn = async () => {
      histCalls++;
      return { rawCount: 120, expectedCount: 120, duplicateInSource: 0, rows: makeRows(120) };
    };

    const day1Ts = 1766000000;
    // Tick 1: creates job excluding USDT/BTC and stops at maxWritesPerRun=50 (status stays running)
    const t1 = await advanceTablooHistoryImportCron(env, {
      nowSec: day1Ts,
      maxSymbols: 1,
      batchSize: 50,
      maxWritesPerRun: 50,
      dailyWriteBudget: 100,
      fetchIndexFn,
      fetchHistoryFn
    });
    assert.equal(t1.ok, true);
    assert.equal(t1.skipped, false);
    assert.equal(t1.status, 'running');
    assert.equal(t1.pausedForRunLimit, true);
    assert.equal(t1.saved, 50);
    assert.equal(t1.job.total_symbols, 1); // USDT_IRR and BTC_IRR excluded!
    assert.equal(t1.job.downloaded_rows, 120);

    // Tick 2: hits dailyWriteBudget=100 -> budget_paused, downloaded_rows NOT double-counted
    const t2 = await advanceTablooHistoryImportCron(env, {
      nowSec: day1Ts + 300,
      maxSymbols: 1,
      batchSize: 50,
      maxWritesPerRun: 80,
      dailyWriteBudget: 100,
      fetchIndexFn,
      fetchHistoryFn
    });
    assert.equal(t2.status, 'budget_paused');
    assert.equal(t2.saved, 50);
    assert.equal(t2.job.saved_rows, 100);
    assert.equal(t2.job.downloaded_rows, 120);

    // Tick 3 (same UTC day): skips with zero extra fetches
    const callsBeforeSkip = histCalls;
    const t3 = await advanceTablooHistoryImportCron(env, {
      nowSec: day1Ts + 600,
      maxSymbols: 1,
      batchSize: 50,
      maxWritesPerRun: 80,
      dailyWriteBudget: 100,
      fetchIndexFn,
      fetchHistoryFn
    });
    assert.equal(t3.skipped, true);
    assert.equal(t3.reason, 'daily_budget_exhausted');
    assert.equal(histCalls, callsBeforeSkip);

    // Tick 4 (admin pause respected)
    await pauseTablooImport(env, t1.jobId);
    const t4 = await advanceTablooHistoryImportCron(env, {
      nowSec: day1Ts + 90000,
      fetchIndexFn,
      fetchHistoryFn
    });
    assert.equal(t4.skipped, true);
    assert.equal(t4.reason, 'paused_by_admin');

    // Resume into next UTC day -> completes remaining 20 rows
    sqlite.prepare("UPDATE import_jobs SET status = 'budget_paused' WHERE id = ?").run(t1.jobId);
    const t5 = await advanceTablooHistoryImportCron(env, {
      nowSec: day1Ts + 90000,
      maxSymbols: 1,
      batchSize: 50,
      maxWritesPerRun: 80,
      dailyWriteBudget: 100,
      fetchIndexFn,
      fetchHistoryFn
    });
    assert.equal(t5.status, 'completed');
    assert.equal(t5.saved, 20);
    assert.equal(t5.job.saved_rows, 120);
    assert.equal(t5.job.downloaded_rows, 120);
    assert.equal(indexCalls, 1);

    // Tick 6: already completed -> zero extra network calls
    const callsAfterComplete = histCalls;
    const t6 = await advanceTablooHistoryImportCron(env, {
      nowSec: day1Ts + 95000,
      fetchIndexFn,
      fetchHistoryFn
    });
    assert.equal(t6.skipped, true);
    assert.equal(t6.reason, 'already_completed');
    assert.equal(histCalls, callsAfterComplete);

    const rowCount = sqlite.prepare("SELECT COUNT(*) AS cnt FROM source_history_daily WHERE asset_id = 'usd' AND source = 'tabloo'").get();
    assert.equal(rowCount.cnt, 120);
    const syncRow = sqlite.prepare("SELECT status, records_count FROM sync_status WHERE source_id = 'f_tabloo' AND scope = 'history'").get();
    assert.equal(syncRow.status, 'ok');
    assert.equal(syncRow.records_count, 120);
    sqlite.close();
  });
});

describe('Tabloo Bubble Exclusion, Bulk Activation, Naming & Mapping Hardening', () => {
  it('excludes real coin bubbles while keeping GOLD_17 (ex-bubble) and real coins', () => {
    assert.equal(isTablooBubbleSymbol({ symbol: 'COIN_EMAMI_BUBBLE_IRR', name_fa: 'حباب سکه امامی' }), true);
    assert.equal(isTablooBubbleSymbol({ symbol: 'COIN_BAHAR_BUBBLE_IRR', name_fa: 'حباب سکه بهار آزادی' }), true);
    assert.equal(isTablooBubbleSymbol({ symbol: 'GOLD_17', name_fa: 'مثقال / بدون حباب', name_en: 'Mesghal / Global Gold' }), false);
    assert.equal(isTablooBubbleSymbol({ symbol: 'COIN_EMAMI_IRR', name_fa: 'سکه امامی', name_en: 'Emami gold coin' }), false);
  });

  it('auto-activates eligible non-crypto Tabloo history assets, skips bubbles/cryptos/usdt, keeps unpriced honestly no_price, and upgrades bad names without overwriting admin edits', async () => {
    const { env, sqlite } = createTestEnv();
    await ensureCatalogSeeded(env, { syncLegacyFeeds: false });

    // Pre-insert a bad technical name and a customized name using real tb_ Tabloo IDs
    const now = Math.floor(Date.now() / 1000);
    const tinId = makeTablooInternalId('BASE_GLOBAL_TIN');
    const cornId = makeTablooInternalId('COMMODITY_CORN');
    sqlite.prepare(`
      INSERT OR REPLACE INTO assets (id, external_id, symbol, name_fa, name_en, category_id, source_category, base_currency, unit, unit_size, price_status, history_status, is_active, is_public, icon, needs_review, primary_source_id, meta_json, created_at, updated_at)
      VALUES (?, 'BASE_GLOBAL_TIN', 'BASE_GLOBAL_TIN', 'base_global_tin', '', 'metal', 'commodity', 'USD', 'ton', 1, 'no_price', 'active', 0, 0, 'cat:metal', 0, 'f_tabloo', '{}', ?, ?)
    `).run(tinId, now, now);

    // Custom admin edit on COMMODITY_CORN
    sqlite.prepare(`
      INSERT OR REPLACE INTO assets (id, external_id, symbol, name_fa, name_en, category_id, source_category, base_currency, unit, unit_size, price_status, history_status, is_active, is_public, icon, needs_review, primary_source_id, meta_json, created_at, updated_at)
      VALUES (?, 'COMMODITY_CORN', 'COMMODITY_CORN', 'ذرت سفارشی مدیر', 'Admin Corn', 'other', 'commodity', 'USD', 'unit', 1, 'no_price', 'active', 1, 1, 'cat:other', 0, 'f_tabloo', '{"nameFaCustomized":true,"nameEnCustomized":true}', ?, ?)
    `).run(cornId, now, now);

    const mockFetch = async (url) => {
      if (url.endsWith('/symbols.json')) {
        return {
          published_at: '2026-12-23T12:00:00Z',
          data: [
            { symbol: 'OIL', category: 'energy', currency: 'USD', name_fa: null, name_en: null },
            { symbol: 'GOLD_17', category: 'gold', currency: 'IRT', name_fa: 'مثقال / بدون حباب', name_en: 'Mesghal / Global Gold' },
            { symbol: 'COIN_EMAMI_BUBBLE_IRR', category: 'coin', currency: 'IRT', name_fa: 'حباب سکه امامی', name_en: 'Emami coin bubble' },
            { symbol: 'COMMODITY_SOYBEAN_OIL', category: 'energy', currency: 'USD', name_fa: 'روغن سویا', name_en: 'US Soybean Oil' },
            { symbol: 'BASE_GLOBAL_TIN', category: 'commodity', currency: 'USD', name_fa: 'base_global_tin', name_en: 'Tin' },
            { symbol: 'COMMODITY_CORN', category: 'commodity', currency: 'USD', name_fa: 'ذرت', name_en: 'Corn' },
            { symbol: 'DIFF_EUR_USD', category: 'index', currency: 'POINTS', name_fa: 'EUR/USD', name_en: null },
            { symbol: 'BTC_IRR', category: 'other', currency: 'IRT', name_fa: 'بیت کوین', name_en: 'Bitcoin' },
            { symbol: 'USDT_IRR', category: 'currency', currency: 'IRT', name_fa: 'تتر', name_en: 'Tether' }
          ]
        };
      }
      if (url.endsWith('/latest-toman.json')) {
        return {
          published_at: '2026-12-23T12:00:00Z',
          data: [
            // OIL intentionally has NO live price to test honest no_price activation
            { symbol: 'GOLD_17', category: 'gold', currency: 'IRT', price: 24500000, updated_at: '2026-12-23T12:00:00Z' },
            { symbol: 'COMMODITY_SOYBEAN_OIL', category: 'energy', currency: 'USD', price: 48.5, updated_at: '2026-12-23T12:00:00Z' },
            { symbol: 'COIN_EMAMI_BUBBLE_IRR', category: 'coin', currency: 'IRT', price: 9500000, updated_at: '2026-12-23T12:00:00Z' }
          ]
        };
      }
      if (url.endsWith('/history/index.json')) {
        return {
          data: [
            { symbol: 'OIL', records: 4426 },
            { symbol: 'GOLD_17', records: 2557 },
            { symbol: 'COIN_EMAMI_BUBBLE_IRR', records: 2074 },
            { symbol: 'COMMODITY_SOYBEAN_OIL', records: 4051 },
            { symbol: 'BASE_GLOBAL_TIN', records: 3953 },
            { symbol: 'COMMODITY_CORN', records: 4050 },
            { symbol: 'DIFF_EUR_USD', records: 5126 },
            { symbol: 'BTC_IRR', records: 1200 },
            { symbol: 'USDT_IRR', records: 1200 }
          ]
        };
      }
      throw new Error('Unexpected URL ' + url);
    };

    const r1 = await syncTablooCatalogAndPrices(env, { force: true, fetchJson: mockFetch, nowSec: now + 10 });
    assert.equal(r1.ok, true);

    // Bubble excluded, crypto & usdt excluded, GOLD_17 kept
    assert.equal(sqlite.prepare("SELECT id FROM assets WHERE external_id = 'COIN_EMAMI_BUBBLE_IRR'").get(), undefined);
    assert.equal(sqlite.prepare("SELECT id FROM assets WHERE external_id = 'BTC_IRR'").get(), undefined);

    const gold17 = sqlite.prepare("SELECT * FROM assets WHERE external_id = 'GOLD_17'").get();
    assert.equal(gold17.is_active, 1);
    assert.equal(gold17.is_public, 1);
    assert.equal(gold17.category_id, 'gold_coin');

    const oil = sqlite.prepare("SELECT * FROM assets WHERE external_id = 'OIL'").get();
    assert.equal(oil.is_active, 1);
    assert.equal(oil.is_public, 1);
    assert.equal(oil.price_status, 'no_price');
    assert.equal(oil.last_price, null);
    assert.equal(oil.name_fa, 'نفت خام');
    assert.equal(oil.name_en, 'Crude Oil');

    const soyOil = sqlite.prepare("SELECT * FROM assets WHERE external_id = 'COMMODITY_SOYBEAN_OIL'").get();
    assert.equal(soyOil.category_id, 'other');

    const tin = sqlite.prepare('SELECT * FROM assets WHERE id = ?').get(tinId);
    assert.equal(tin.name_fa, 'قلع');
    assert.equal(tin.name_en, 'Tin');
    assert.equal(tin.is_active, 1);
    assert.equal(tin.is_public, 1);

    const corn = sqlite.prepare('SELECT * FROM assets WHERE id = ?').get(cornId);
    assert.equal(corn.name_fa, 'ذرت سفارشی مدیر');
    assert.equal(corn.name_en, 'Admin Corn');

    const eurUsd = sqlite.prepare("SELECT * FROM assets WHERE external_id = 'DIFF_EUR_USD'").get();
    assert.equal(eurUsd.name_fa, 'یورو به دلار');
    assert.equal(eurUsd.name_en, 'Euro / US Dollar');

    // Admin hides OIL -> re-sync preserves hidden flag and existing mapping
    await updateCatalogAsset(env, oil.id, { isPublic: false });
    await syncTablooCatalogAndPrices(env, { force: true, fetchJson: mockFetch, nowSec: now + 2000 });
    assert.equal(sqlite.prepare('SELECT is_public FROM assets WHERE id = ?').get(oil.id).is_public, 0);

    // Checked-first sort: public assets always precede hidden assets
    const listed = await listCatalogAssets(env, { limit: 50 });
    let seenHidden = false;
    for (const a of listed.assets) {
      if (!a.isPublic) seenHidden = true;
      else assert.equal(seenHidden, false, `Public asset ${a.id} appeared after hidden asset`);
    }

    // Domestic seed has real English names rather than duplicating code
    const usd = sqlite.prepare("SELECT name_en FROM assets WHERE id = 'usd'").get();
    assert.equal(usd.name_en, 'US Dollar');

    // Canonical fallback check
    assert.deepEqual(
      resolveCanonicalAssetNames({ externalSymbol: 'COMMODITY_LONDON_WHEAT', rawNameFa: 'گندم', rawNameEn: 'London Wheat' }),
      { nameFa: 'گندم لندن', nameEn: 'London Wheat', symbol: 'WHEAT-LDN' }
    );

    sqlite.close();
  });

  it('converts catalog validation errors to Worker HttpError (400/404, never 500) and keeps upsertAssetMapping atomic', async () => {
    const { env, sqlite } = createTestEnv();
    await ensureCatalogSeeded(env, { syncLegacyFeeds: false });

    const callPost = (assetId, body) =>
      handleAdminCatalogRoute(
        new Request(`https://malet.test/api/admin/catalog/assets/${assetId}/mappings`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body)
        }),
        env,
        new URL(`https://malet.test/api/admin/catalog/assets/${assetId}/mappings`),
        {}
      );

    await assert.rejects(
      () => callPost('usd', { apiSourceId: '' }),
      (err) => err instanceof WorkerHttpError && err.status === 400
    );
    await assert.rejects(
      () => callPost('missing_asset_xyz', { apiSourceId: 'f_nerkhara' }),
      (err) => err instanceof WorkerHttpError && err.status === 404
    );
    await assert.rejects(
      () => callPost('usdt', { apiSourceId: 'f_tabloo' }),
      (err) => err instanceof WorkerHttpError && err.status === 400
    );

    // Atomic rollback if batch fails mid-primary-switch
    const before = sqlite.prepare("SELECT primary_source_id FROM assets WHERE id = 'usd'").get();
    const brokenEnv = {
      ...env,
      DB: {
        ...env.DB,
        async batch() {
          throw new Error('SIMULATED_D1_BATCH_FAILURE');
        }
      }
    };
    await assert.rejects(
      () => upsertAssetMapping(brokenEnv, 'usd', { apiSourceId: 'f_bonbast', externalSymbol: 'usd', isPrimary: true }),
      /SIMULATED_D1_BATCH_FAILURE/
    );
    const after = sqlite.prepare("SELECT primary_source_id FROM assets WHERE id = 'usd'").get();
    assert.equal(after.primary_source_id, before.primary_source_id);

    sqlite.close();
  });

  it('applies exact canonical unit/currency metadata and identical live vs history scaling for all 16 Tabloo commodities and JPY_IRR_FREE', () => {
    const expected = [
      // 11 US¢ futures -> / 100, USD, verified
      { sym: 'COMMODITY_US_COFFEE_C', cur: 'USD', unit: 'lb', factor: 0.01, status: 'verified', raw: 305.6 },
      { sym: 'COMMODITY_US_SUGAR_NO11', cur: 'USD', unit: 'lb', factor: 0.01, status: 'verified', raw: 20.85 },
      { sym: 'COMMODITY_CORN', cur: 'USD', unit: 'bushel', factor: 0.01, status: 'verified', raw: 474.25 },
      { sym: 'COMMODITY_US_WHEAT', cur: 'USD', unit: 'bushel', factor: 0.01, status: 'verified', raw: 660.5 },
      { sym: 'COMMODITY_SOYBEANS', cur: 'USD', unit: 'bushel', factor: 0.01, status: 'verified', raw: 1261.25 },
      { sym: 'COMMODITY_COTTON', cur: 'USD', unit: 'lb', factor: 0.01, status: 'verified', raw: 80 },
      { sym: 'COMMODITY_OATS', cur: 'USD', unit: 'bushel', factor: 0.01, status: 'verified', raw: 397.75 },
      { sym: 'COMMODITY_ORANGE_JUICE', cur: 'USD', unit: 'lb', factor: 0.01, status: 'verified', raw: 141.4 },
      { sym: 'COMMODITY_SOYBEAN_OIL', cur: 'USD', unit: 'lb', factor: 0.01, status: 'verified', raw: 67.1 },
      { sym: 'COMMODITY_LIVE_CATTLE', cur: 'USD', unit: 'lb', factor: 0.01, status: 'verified', raw: 227.55 },
      { sym: 'COMMODITY_FEED_CATTLE', cur: 'USD', unit: 'lb', factor: 0.01, status: 'verified', raw: 343.625 },
      // 4 confirmed non-USD -> factor 1, unscaled, verified
      { sym: 'COMMODITY_BARLEY', cur: 'INR', unit: 'metric_ton', factor: 1, status: 'verified', raw: 3252 },
      { sym: 'COMMODITY_TEA', cur: 'INR', unit: 'kg', factor: 1, status: 'verified', raw: 202.02 },
      { sym: 'BASE_GLOBAL_IRON_ORE', cur: 'CNY', unit: 'metric_ton', factor: 1, status: 'verified', raw: 672.5 },
      { sym: 'COMMODITY_LONDON_COCOA', cur: 'GBP', unit: 'metric_ton', factor: 1, status: 'verified', raw: 4389.5 },
      // 1 provisional -> GBP, factor 1, unscaled, provisional
      { sym: 'COMMODITY_LONDON_WHEAT', cur: 'GBP', unit: 'unverified', factor: 1, status: 'provisional', raw: 204.4 },
      // JPY_IRR_FREE stays / 100
      { sym: 'JPY_IRR_FREE', cur: 'IRT', unit: '1_jpy', factor: 0.01, status: 'verified', raw: 172320 }
    ];

    for (const item of expected) {
      assert.ok(ASSET_UNIT_NOTES[item.sym], `Missing ASSET_UNIT_NOTES entry for ${item.sym}`);
      const id = `tb_${item.sym.toLowerCase()}`;
      const spec = getAssetUnitSpec({ id, externalSymbol: item.sym, rawCurrency: 'USD' });
      assert.equal(spec.pricingCurrency, item.cur, `${item.sym} pricingCurrency`);
      assert.equal(spec.baseUnit, item.unit, `${item.sym} baseUnit`);
      assert.equal(spec.conversionFactor, item.factor, `${item.sym} conversionFactor`);
      assert.equal(spec.verificationStatus, item.status, `${item.sym} verificationStatus`);
      assert.equal(resolveCanonicalCurrency({ id, externalSymbol: item.sym, rawCurrency: 'USD' }), item.cur, `${item.sym} resolveCanonicalCurrency`);

      const liveScaled = applyCanonicalPriceScale(item.raw, { id, externalSymbol: item.sym });
      const expectedScaled = Number((item.raw * item.factor).toPrecision(12));
      assert.equal(liveScaled, expectedScaled, `${item.sym} live price scale`);

      const rawOhlc = {
        open_price: item.raw,
        high_price: item.raw * 1.02,
        low_price: item.raw * 0.98,
        close_price: item.raw
      };
      const ohlcScaled = applyCanonicalOhlcScale(rawOhlc, { id, externalSymbol: item.sym });
      assert.equal(ohlcScaled.close_price, liveScaled, `${item.sym} OHLC close matches live price`);
      assert.equal(ohlcScaled.open_price, liveScaled, `${item.sym} OHLC open matches live price`);
      // Raw object must remain unmutated
      assert.equal(rawOhlc.close_price, item.raw, `${item.sym} raw OHLC unmutated`);

      const merged = mergeUnifiedDailyHistory({
        assetId: id,
        sourceDailyRows: [{ day_ts: 1700000000, close_price: item.raw, currency: 'USD', source: 'tabloo' }],
        expectedCurrency: 'USD'
      });
      assert.equal(merged.length, 1);
      assert.equal(merged[0][1], preservePricePrecision(liveScaled), `${item.sym} merged history matches precision-normalized live scaled price`);
    }
  });
});

