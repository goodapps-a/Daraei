#!/usr/bin/env node
// ابزار خط فرمان محلی برای همگام‌سازی کاتالوگ واقعی Tabloo و ایمپورت قابل ادامه تاریخچه روی SQLite محلی
// این اسکریپت هیچ دسترسی یا تغییری روی Cloudflare D1 Production ندارد.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ensureCatalogSeeded,
  syncTablooCatalogAndPrices,
  getImportStatusSummary,
  getCatalogSummary,
  listCategoriesWithCounts
} from '../src/shared/catalog/service.js';
import {
  createOrResumeTablooImportJob,
  runTablooImportStep,
  DEFAULT_IMPORT_BATCH_SIZE,
  DEFAULT_DAILY_WRITE_BUDGET
} from '../src/shared/catalog/importer.js';

function createD1CompatibleWrapper(sqlite) {
  const wrapStmt = (sql, bound = []) => ({
    sql,
    bound,
    bind(...args) {
      return wrapStmt(sql, args);
    },
    async first(colName) {
      const stmt = sqlite.prepare(sql);
      const row = stmt.get(...bound);
      if (!row) return null;
      if (colName) return row[colName] ?? null;
      return row;
    },
    async all() {
      const stmt = sqlite.prepare(sql);
      const rows = stmt.all(...bound);
      return { results: rows || [], success: true, meta: {} };
    },
    async run() {
      const stmt = sqlite.prepare(sql);
      const info = stmt.run(...bound);
      return {
        success: true,
        meta: {
          changes: Number(info?.changes ?? 0),
          last_row_id: Number(info?.lastInsertRowid ?? 0)
        }
      };
    }
  });

  return {
    prepare(sql) {
      return wrapStmt(sql, []);
    },
    async exec(sql) {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
    async batch(statements) {
      const results = [];
      sqlite.exec('BEGIN');
      try {
        for (const st of statements) {
          const isSelect = /^\s*(SELECT|PRAGMA|WITH)\b/i.test(st.sql);
          const compiled = sqlite.prepare(st.sql);
          if (isSelect) {
            const rows = compiled.all(...st.bound);
            results.push({ results: rows || [], success: true, meta: {} });
          } else {
            const info = compiled.run(...st.bound);
            results.push({
              success: true,
              meta: {
                changes: Number(info?.changes ?? 0),
                last_row_id: Number(info?.lastInsertRowid ?? 0)
              }
            });
          }
        }
        sqlite.exec('COMMIT');
        return results;
      } catch (err) {
        try {
          sqlite.exec('ROLLBACK');
        } catch {}
        throw err;
      }
    }
  };
}

function parseArgs(argv) {
  const args = {
    syncCatalog: false,
    forceSync: false,
    status: false,
    pause: false,
    retryFailed: false,
    resume: false,
    runImport: false,
    batchSize: DEFAULT_IMPORT_BATCH_SIZE,
    dailyBudget: DEFAULT_DAILY_WRITE_BUDGET,
    maxSymbols: 100,
    dbPath: process.env.LOCAL_CATALOG_DB_PATH
      ? path.resolve(process.env.LOCAL_CATALOG_DB_PATH)
      : path.resolve(process.cwd(), '.local-data', 'malet-catalog.sqlite')
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--sync-catalog') args.syncCatalog = true;
    else if (a === '--force') args.forceSync = true;
    else if (a === '--status') args.status = true;
    else if (a === '--pause') args.pause = true;
    else if (a === '--retry-failed') { args.retryFailed = true; args.runImport = true; }
    else if (a === '--resume') { args.resume = true; args.runImport = true; }
    else if (a === '--import') args.runImport = true;
    else if (a === '--batch-size' && argv[i + 1]) args.batchSize = Math.max(20, Number(argv[++i]) || DEFAULT_IMPORT_BATCH_SIZE);
    else if (a === '--daily-budget' && argv[i + 1]) args.dailyBudget = Math.max(100, Number(argv[++i]) || DEFAULT_DAILY_WRITE_BUDGET);
    else if (a === '--max-symbols' && argv[i + 1]) args.maxSymbols = Math.max(1, Number(argv[++i]) || 100);
    else if (a === '--db' && argv[i + 1]) args.dbPath = path.resolve(argv[++i]);
  }
  return args;
}

function applyLocalSchema(sqlite, rootDir) {
  sqlite.exec('PRAGMA journal_mode = WAL;');
  sqlite.exec('PRAGMA foreign_keys = OFF;');
  const schemaPath = path.join(rootDir, 'schema.sql');
  if (fs.existsSync(schemaPath)) sqlite.exec(fs.readFileSync(schemaPath, 'utf8'));
  const mig010Path = path.join(rootDir, 'migrations', '010_asset_catalog_and_sources.sql');
  if (fs.existsSync(mig010Path)) sqlite.exec(fs.readFileSync(mig010Path, 'utf8'));
}

async function printReport(env, sqlite) {
  const [summary, categories, importStatus] = await Promise.all([
    getCatalogSummary(env),
    listCategoriesWithCounts(env),
    getImportStatusSummary(env)
  ]);

  const tablooStats = sqlite.prepare(`
    SELECT
      COUNT(DISTINCT asset_id) AS assets_with_history,
      COUNT(*) AS total_rows,
      MIN(day_ts) AS min_ts,
      MAX(day_ts) AS max_ts
    FROM source_history_daily
    WHERE source = 'tabloo'
  `).get();

  const sourceBreakdown = sqlite.prepare(`
    SELECT base_currency, COUNT(*) AS cnt FROM assets GROUP BY base_currency ORDER BY cnt DESC
  `).all();

  const duplicateCheck = sqlite.prepare(`
    SELECT COUNT(*) AS dup_groups FROM (
      SELECT external_id, COUNT(*) AS c FROM assets WHERE external_id != '' GROUP BY external_id HAVING c > 1
    )
  `).get();

  const legacyPriceHist = sqlite.prepare("SELECT COUNT(*) AS cnt FROM price_history_daily WHERE src = 'iran_market'").get();
  const job = importStatus.activeJob;

  console.log(JSON.stringify({
    dbPath: env.__LOCAL_CATALOG_DB_PATH,
    sources: summary.sources,
    assets: summary.assets,
    categories: categories.map((c) => ({
      id: c.id,
      nameFa: c.nameFa,
      ...c.counts
    })),
    byBaseCurrency: sourceBreakdown,
    duplicateExternalIds: Number(duplicateCheck?.dup_groups || 0),
    sourceHistoryDaily: {
      totalRows: Number(tablooStats?.total_rows || 0),
      assetsWithHistory: Number(tablooStats?.assets_with_history || 0),
      minDate: tablooStats?.min_ts ? new Date(Number(tablooStats.min_ts) * 1000).toISOString().slice(0, 10) : null,
      maxDate: tablooStats?.max_ts ? new Date(Number(tablooStats.max_ts) * 1000).toISOString().slice(0, 10) : null
    },
    legacyIranMarketHistoryRows: Number(legacyPriceHist?.cnt || 0),
    syncStatus: summary.syncStatus?.tabloo_latest || null,
    importJob: job ? {
      id: job.id,
      status: job.status,
      totalSymbols: job.total_symbols,
      completedSymbols: job.completed_symbols,
      failedSymbols: job.failed_symbols,
      skippedSymbols: job.skipped_symbols,
      downloadedRows: job.downloaded_rows,
      savedRows: job.saved_rows,
      duplicateRows: job.duplicate_rows,
      batchSize: job.batch_size,
      dailyWriteBudget: job.daily_write_budget,
      writesUsedToday: job.writes_used_today,
      budgetDay: job.budget_day
    } : null,
    progressCounts: importStatus.progressCounts,
    failedSamples: importStatus.failedSamples
  }, null, 2));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const rootDir = process.cwd();
  fs.mkdirSync(path.dirname(args.dbPath), { recursive: true });
  const sqlite = new DatabaseSync(args.dbPath);

  try {
    applyLocalSchema(sqlite, rootDir);
    const d1 = createD1CompatibleWrapper(sqlite);
    const env = {
      ...process.env,
      DB: d1,
      __LOCAL_PREVIEW_CATALOG: true,
      __LOCAL_CATALOG_DB_PATH: args.dbPath
    };

    await ensureCatalogSeeded(env);

    if (args.pause) {
      const nowSec = Math.floor(Date.now() / 1000);
      await d1.prepare("UPDATE import_jobs SET status = 'paused', updated_at = ? WHERE status IN ('running', 'pending', 'budget_paused')").bind(nowSec).run();
      console.log('Paused active local import job(s).');
      await printReport(env, sqlite);
      return;
    }

    if (args.syncCatalog) {
      console.log('Syncing Tabloo non-crypto catalog & latest prices...');
      const syncRes = await syncTablooCatalogAndPrices(env, { force: args.forceSync, includeHistoryIndex: true });
      console.log('Sync result:', JSON.stringify(syncRes));
    }

    if (args.runImport) {
      console.log(`Starting/resuming local Tabloo history import (batchSize=${args.batchSize}, dailyBudget=${args.dailyBudget}, maxSymbols=${args.maxSymbols}, retryFailed=${args.retryFailed})...`);
      const job = await createOrResumeTablooImportJob(d1, {
        batchSize: args.batchSize,
        dailyWriteBudget: args.dailyBudget
      });
      const stepRes = await runTablooImportStep(d1, job.id, {
        maxSymbols: args.maxSymbols,
        batchSize: args.batchSize,
        dailyWriteBudget: args.dailyBudget,
        retryFailed: args.retryFailed
      });
      console.log('Import step result:', JSON.stringify({
        ok: stepRes.ok,
        status: stepRes.status,
        processed: stepRes.processed,
        pausedForBudget: stepRes.pausedForBudget,
        saved: stepRes.saved,
        duplicates: stepRes.duplicates,
        downloaded: stepRes.downloaded
      }));
    }

    if (args.status || (!args.syncCatalog && !args.runImport && !args.pause)) {
      await printReport(env, sqlite);
    }
  } finally {
    sqlite.close();
  }
}

main().catch((err) => {
  console.error('Local Tabloo CLI failed:', err);
  process.exit(1);
});
