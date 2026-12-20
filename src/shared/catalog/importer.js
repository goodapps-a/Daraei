// موتور مستقل Import قابل ادامه (Batch + Resume + Budget D1 رایگان + جلوگیری از درج تکراری با IranMarket/TGJU)
import { TABLOO_HISTORY_SOURCE_TAG, TABLOO_SOURCE_ID, makeTablooInternalId } from './tabloo.js';
import { fetchTablooHistoryIndex, fetchTablooSymbolHistory, isExcludedTablooCrypto } from '../providers/tabloo.js';

export const DEFAULT_IMPORT_BATCH_SIZE = 250;
export const DEFAULT_DAILY_WRITE_BUDGET = 25000; // محافظه‌کارانه برای پلن رایگان D1 (سقف ۱۰۰ هزار write/روز)
export const DEFAULT_D1_DAILY_WRITE_BUDGET = DEFAULT_DAILY_WRITE_BUDGET;
export const DEFAULT_CRON_MAX_WRITES_PER_RUN = 1000;

export function todayUtcKey(nowSec = Math.floor(Date.now() / 1000)) {
  return new Date(Number(nowSec) * 1000).toISOString().slice(0, 10);
}

/**
 * ذخیره دسته‌ای کندل‌های روزانه با بررسی رکوردهای موجود (tabloo و iran_market/TGJU مشترک)
 * از ایجاد رکورد تکراری جلوگیری می‌کند و اختلاف دانلود/ذخیره/تکراری را دقیق برمی‌گرداند.
 */
export async function saveValidatedHistoryBatch(db, {
  assetId,
  externalSymbol,
  candles,
  source = TABLOO_HISTORY_SOURCE_TAG,
  upstreamSource = 'TGJU',
  importedAt = Math.floor(Date.now() / 1000),
  maxWrites = 500
} = {}) {
  if (!db || !assetId || !Array.isArray(candles) || !candles.length) {
    return { saved: 0, duplicates: 0, writesUsed: 0, skippedForBudget: 0, lastTs: 0 };
  }

  let minTs = Infinity;
  let maxTs = -Infinity;
  for (const c of candles) {
    const ts = Number(c?.dayTs);
    if (!Number.isFinite(ts)) continue;
    if (ts < minTs) minTs = ts;
    if (ts > maxTs) maxTs = ts;
  }
  if (!Number.isFinite(minTs) || !Number.isFinite(maxTs)) {
    return { saved: 0, duplicates: 0, writesUsed: 0, skippedForBudget: 0, lastTs: 0 };
  }

  // ۱. بررسی رکوردهای قبلاً ذخیره‌شده در source_history_daily برای این دارایی
  const existingMap = new Map(); // dayTs -> closePrice
  const existingRes = await db
    .prepare('SELECT day_ts, close_price, source FROM source_history_daily WHERE asset_id = ? AND day_ts >= ? AND day_ts <= ?')
    .bind(assetId, minTs, maxTs)
    .all();
  for (const r of existingRes?.results || []) {
    existingMap.set(Number(r.day_ts), { close: Number(r.close_price), source: String(r.source || '') });
  }

  // ۲. بررسی تاریخچه قبلی IranMarket/TGJU در price_history_daily تا داده یکسان دو بار درج نشود
  const legacyImMap = new Map();
  try {
    const legacyRes = await db
      .prepare("SELECT day_ts, price, src FROM price_history_daily WHERE asset_id = ? AND day_ts >= ? AND day_ts <= ? AND src IN ('iran_market', 'tabloo')")
      .bind(assetId, minTs, maxTs)
      .all();
    for (const r of legacyRes?.results || []) {
      legacyImMap.set(Number(r.day_ts), { close: Number(r.price), src: String(r.src || '') });
    }
  } catch {
    // در صورت نبود جدول قدیمی مشکلی ایجاد نمی‌شود
  }

  let saved = 0;
  let duplicates = 0;
  let skippedForBudget = 0;
  let lastTs = 0;
  let hitBudget = false;
  const stmts = [];

  for (const c of candles) {
    if (hitBudget) {
      skippedForBudget++;
      continue;
    }

    const existing = existingMap.get(c.dayTs);
    if (existing) {
      duplicates++;
      lastTs = Math.max(lastTs, c.dayTs);
      continue;
    }

    const legacy = legacyImMap.get(c.dayTs);
    if (legacy && Math.abs(legacy.close - c.closePrice) / Math.max(1, Math.abs(legacy.close)) < 1e-6) {
      duplicates++;
      lastTs = Math.max(lastTs, c.dayTs);
      continue;
    }

    if (stmts.length >= maxWrites) {
      // پس از رسیدن به سقف write دیگر lastTs جلو نمی‌رود تا هیچ کندل تکراری بعدی باعث پرش روی رکورد ذخیره‌نشده نشود
      hitBudget = true;
      skippedForBudget++;
      continue;
    }

    stmts.push(
      db.prepare(
        `INSERT OR IGNORE INTO source_history_daily (
          asset_id, day_ts, open_price, high_price, low_price, close_price,
          volume, ticks, source, upstream_source, currency, unit, quality, date_jalali, imported_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        assetId,
        c.dayTs,
        c.openPrice ?? c.closePrice,
        c.highPrice ?? c.closePrice,
        c.lowPrice ?? c.closePrice,
        c.closePrice,
        c.volume ?? null,
        c.ticks ?? null,
        source,
        c.origin || upstreamSource || 'TGJU',
        c.currency || 'IRT',
        c.unit || 'unit',
        c.quality || '',
        c.dateJalali || '',
        importedAt
      )
    );
    lastTs = Math.max(lastTs, c.dayTs);
  }

  // اجرای دسته‌ای با رعایت اندازه امن batch در D1/SQLite
  const chunkSize = 80;
  let writesUsed = 0;
  for (let i = 0; i < stmts.length; i += chunkSize) {
    const slice = stmts.slice(i, i + chunkSize);
    if (typeof db.batch === 'function') {
      await db.batch(slice);
    } else {
      for (const s of slice) await s.run();
    }
    writesUsed += slice.length;
    saved += slice.length;
  }

  return {
    saved,
    duplicates,
    writesUsed,
    skippedForBudget,
    lastTs,
    externalSymbol
  };
}

export async function createOrResumeTablooImportJob(db, {
  jobId = null,
  batchSize = DEFAULT_IMPORT_BATCH_SIZE,
  dailyWriteBudget = DEFAULT_DAILY_WRITE_BUDGET,
  symbolsFilter = null,
  fetchIndexFn = fetchTablooHistoryIndex,
  nowSec = Math.floor(Date.now() / 1000)
} = {}) {
  const dayKey = todayUtcKey(nowSec);
  let job = null;

  if (jobId) {
    job = await db.prepare('SELECT * FROM import_jobs WHERE id = ?').bind(jobId).first();
  } else {
    job = await db
      .prepare("SELECT * FROM import_jobs WHERE source_id = ? AND job_type = 'tabloo_history' AND status IN ('pending', 'running', 'paused', 'budget_paused') ORDER BY updated_at DESC LIMIT 1")
      .bind(TABLOO_SOURCE_ID)
      .first();
  }

  if (job) {
    const writesToday = job.budget_day === dayKey ? Number(job.writes_used_today || 0) : 0;
    await db
      .prepare("UPDATE import_jobs SET status = 'running', batch_size = ?, daily_write_budget = ?, writes_used_today = ?, budget_day = ?, updated_at = ? WHERE id = ?")
      .bind(
        Math.max(20, Math.min(2000, Math.floor(Number(batchSize) || job.batch_size || DEFAULT_IMPORT_BATCH_SIZE))),
        Math.max(100, Math.floor(Number(dailyWriteBudget) || job.daily_write_budget || DEFAULT_DAILY_WRITE_BUDGET)),
        writesToday,
        dayKey,
        nowSec,
        job.id
      )
      .run();
    return db.prepare('SELECT * FROM import_jobs WHERE id = ?').bind(job.id).first();
  }

  // ساخت Job جدید از فهرست واقعی history/index.json (با حذف قطعی رمزارزها و تتر)
  const indexRes = await fetchIndexFn();
  const rawIndexList = Array.isArray(indexRes?.entries) ? indexRes.entries : (Array.isArray(indexRes?.items) ? indexRes.items : []);
  const allowedSet = Array.isArray(symbolsFilter) && symbolsFilter.length
    ? new Set(symbolsFilter.map((s) => String(s || '').trim().toUpperCase()))
    : null;
  const targetItems = rawIndexList.filter((it) => {
    const sym = String(it?.symbol || '').trim().toUpperCase();
    if (!sym) return false;
    if (allowedSet && !allowedSet.has(sym)) return false;
    if (isExcludedTablooCrypto(sym, it?.category || '')) return false;
    const aid = makeTablooInternalId(sym);
    if (!aid || aid === 'usdt') return false;
    return true;
  });

  const newJobId = `imp_tabloo_${nowSec}`;
  await db.prepare(
    `INSERT INTO import_jobs (
      id, job_type, source_id, status, total_symbols, completed_symbols, failed_symbols, skipped_symbols,
      downloaded_rows, saved_rows, duplicate_rows, batch_size, daily_write_budget, writes_used_today,
      budget_day, current_symbol, current_cursor, error_summary, started_at, updated_at, finished_at
    ) VALUES (?, 'tabloo_history', ?, 'running', ?, 0, 0, 0, 0, 0, 0, ?, ?, 0, ?, '', '', '', ?, ?, NULL)`
  ).bind(
    newJobId,
    TABLOO_SOURCE_ID,
    targetItems.length,
    Math.max(20, Math.min(2000, Math.floor(Number(batchSize) || DEFAULT_IMPORT_BATCH_SIZE))),
    Math.max(100, Math.floor(Number(dailyWriteBudget) || DEFAULT_DAILY_WRITE_BUDGET)),
    dayKey,
    nowSec,
    nowSec
  ).run();

  const progStmts = [];
  for (const item of targetItems) {
    const assetId = makeTablooInternalId(item.symbol);
    progStmts.push(
      db.prepare(
        `INSERT OR IGNORE INTO import_progress (
          job_id, asset_id, external_symbol, status, expected_rows, downloaded_rows, saved_rows, duplicate_rows,
          last_cursor, last_ts, attempts, last_error, updated_at
        ) VALUES (?, ?, ?, 'pending', ?, 0, 0, 0, '', 0, 0, '', ?)`
      ).bind(newJobId, assetId, item.symbol, Number(item.records) || 0, nowSec)
    );
  }
  for (let i = 0; i < progStmts.length; i += 80) {
    const slice = progStmts.slice(i, i + 80);
    if (typeof db.batch === 'function') await db.batch(slice);
    else for (const s of slice) await s.run();
  }

  return db.prepare('SELECT * FROM import_jobs WHERE id = ?').bind(newJobId).first();
}

export async function runTablooImportStep(db, jobId, {
  maxSymbolsPerRun = 10,
  maxSymbols = null,
  batchSize: overrideBatchSize = null,
  dailyWriteBudget: overrideBudget = null,
  maxWritesPerRun = null,
  retryFailed = false,
  fetchHistoryFn = fetchTablooSymbolHistory,
  fetchJson = null,
  nowFn = () => Math.floor(Date.now() / 1000)
} = {}) {
  const nowSec = nowFn();
  const dayKey = todayUtcKey(nowSec);
  const job = await db.prepare('SELECT * FROM import_jobs WHERE id = ?').bind(jobId).first();
  if (!job) return { ok: false, error: 'جاب ایمپورت یافت نشد.' };
  if (job.status === 'paused') {
    return { ok: true, status: 'paused', processed: 0, job };
  }
  if (job.status === 'completed' && !retryFailed) {
    return { ok: true, status: 'completed', processed: 0, job };
  }

  if (retryFailed) {
    await db
      .prepare("UPDATE import_progress SET status = 'pending', updated_at = ? WHERE job_id = ? AND status = 'failed'")
      .bind(nowSec, jobId)
      .run();
  }

  const effectiveLimit = Math.max(1, Math.min(500, Math.floor(Number(maxSymbols ?? maxSymbolsPerRun) || 10)));
  let writesToday = job.budget_day === dayKey ? Number(job.writes_used_today || 0) : 0;
  const budget = Math.max(100, Number(overrideBudget ?? job.daily_write_budget ?? DEFAULT_DAILY_WRITE_BUDGET));
  const batchSize = Math.max(20, Number(overrideBatchSize ?? job.batch_size ?? DEFAULT_IMPORT_BATCH_SIZE));
  const parsedRunCap = Number(maxWritesPerRun);
  const runWriteCap = Number.isFinite(parsedRunCap) && parsedRunCap > 0 ? Math.floor(parsedRunCap) : Infinity;

  const pendingRes = await db
    .prepare("SELECT * FROM import_progress WHERE job_id = ? AND status IN ('pending', 'in_progress') ORDER BY CASE WHEN status = 'in_progress' THEN 0 ELSE 1 END, external_symbol ASC LIMIT ?")
    .bind(jobId, effectiveLimit)
    .all();
  const queue = pendingRes?.results || [];

  let processed = 0;
  let pausedForBudget = false;
  let pausedForRunLimit = false;
  let writesUsedInRun = 0;
  let totalSavedInRun = 0;
  let totalDuplicatesInRun = 0;
  let totalDownloadedInRun = 0;
  const touchedAssetIds = [];

  for (const row of queue) {
    // بررسی وضعیت توقف کنترل‌شده بین نمادها
    const latestJob = await db.prepare('SELECT status FROM import_jobs WHERE id = ?').bind(jobId).first();
    if (latestJob?.status === 'paused') {
      return {
        ok: true,
        status: 'paused',
        processed,
        pausedForBudget,
        pausedForRunLimit,
        writesUsedInRun,
        writesUsedToday: writesToday,
        dailyWriteBudget: budget,
        touchedAssetIds,
        saved: totalSavedInRun,
        duplicates: totalDuplicatesInRun,
        downloaded: totalDownloadedInRun,
        totalSavedInRun,
        totalDuplicatesInRun,
        totalDownloadedInRun
      };
    }

    if (budget - writesToday <= 0) {
      pausedForBudget = true;
      break;
    }
    if (runWriteCap - writesUsedInRun <= 0) {
      pausedForRunLimit = true;
      break;
    }

    if (row.asset_id === 'usdt' || isExcludedTablooCrypto(row.external_symbol, '')) {
      await db.prepare(
        "UPDATE import_progress SET status = 'skipped', last_error = 'excluded_crypto_or_usdt', updated_at = ? WHERE job_id = ? AND asset_id = ?"
      ).bind(nowFn(), jobId, row.asset_id).run();
      processed++;
      continue;
    }

    await db
      .prepare('UPDATE import_jobs SET current_symbol = ?, updated_at = ? WHERE id = ?')
      .bind(row.external_symbol, nowFn(), jobId)
      .run();

    try {
      const hist = await fetchHistoryFn(row.external_symbol, {
        file: `history/${row.external_symbol}.json`,
        cursor: row.last_cursor || null,
        ...(fetchJson ? { fetchJson } : {})
      });
      const allCandles = (Array.isArray(hist?.rows) ? hist.rows : (Array.isArray(hist?.candles) ? hist.candles : []))
        .slice()
        .sort((a, b) => Number(a.dayTs) - Number(b.dayTs));
      const dlCount = Number(hist?.rawCount ?? hist?.downloadedCount ?? allCandles.length) || 0;
      const expectedCount = Number(hist?.expectedCount ?? hist?.validCount ?? row.expected_rows) || 0;
      const dupInSource = Number(row.last_ts || 0) > 0 ? 0 : (Number(hist?.duplicateInSource ?? hist?.duplicateInFile ?? 0) || 0);
      const isComplete = hist?.complete !== false;
      const candles = Number(row.last_ts || 0) > 0
        ? allCandles.filter((c) => Number(c.dayTs) > Number(row.last_ts))
        : allCandles;

      let symSaved = 0;
      let symDup = dupInSource;
      let lastTs = Number(row.last_ts || 0);
      let symStoppedEarly = false;

      for (let i = 0; i < candles.length; i += batchSize) {
        const allowDaily = budget - writesToday;
        const allowRun = runWriteCap - writesUsedInRun;
        const allow = Math.min(allowDaily, allowRun);
        if (allow <= 0) {
          symStoppedEarly = true;
          if (allowDaily <= 0) pausedForBudget = true;
          else pausedForRunLimit = true;
          break;
        }
        const slice = candles.slice(i, i + batchSize);
        const batchRes = await saveValidatedHistoryBatch(db, {
          assetId: row.asset_id,
          externalSymbol: row.external_symbol,
          candles: slice,
          source: TABLOO_HISTORY_SOURCE_TAG,
          upstreamSource: hist?.upstreamSource || 'TGJU',
          importedAt: nowFn(),
          maxWrites: allow
        });
        symSaved += batchRes.saved;
        symDup += batchRes.duplicates;
        writesToday += batchRes.writesUsed;
        writesUsedInRun += batchRes.writesUsed;
        if (batchRes.lastTs > lastTs) lastTs = batchRes.lastTs;
        if (batchRes.skippedForBudget > 0) {
          symStoppedEarly = true;
          if (budget - writesToday <= 0) pausedForBudget = true;
          else pausedForRunLimit = true;
          break;
        }
      }

      const nextStatus = symStoppedEarly || !isComplete ? 'in_progress' : 'completed';
      await db.prepare(
        `UPDATE import_progress SET
          status = ?, expected_rows = ?, downloaded_rows = MAX(downloaded_rows, ?),
          saved_rows = saved_rows + ?, duplicate_rows = duplicate_rows + ?,
          last_cursor = ?, last_ts = ?, attempts = attempts + 1, last_error = '', updated_at = ?
        WHERE job_id = ? AND asset_id = ?`
      ).bind(
        nextStatus,
        expectedCount,
        dlCount,
        symSaved,
        symDup,
        hist?.nextCursor || '',
        lastTs,
        nowFn(),
        jobId,
        row.asset_id
      ).run();

      if (symSaved > 0) {
        touchedAssetIds.push(row.asset_id);
      }

      try {
        const statRow = await db
          .prepare('SELECT COUNT(*) AS cnt FROM source_history_daily WHERE asset_id = ? AND source = ?')
          .bind(row.asset_id, TABLOO_HISTORY_SOURCE_TAG)
          .first();
        const cnt = Number(statRow?.cnt || 0);
        const hStatus = cnt > 0 ? (nextStatus === 'completed' ? 'active' : 'partial') : (nextStatus === 'completed' ? 'no_history' : 'partial');
        await db
          .prepare('UPDATE assets SET history_status = ?, updated_at = ? WHERE id = ?')
          .bind(hStatus, nowFn(), row.asset_id)
          .run();
      } catch {}

      totalSavedInRun += symSaved;
      totalDuplicatesInRun += symDup;
      totalDownloadedInRun += dlCount;
      processed++;
      if (pausedForBudget || pausedForRunLimit) break;
    } catch (err) {
      await db.prepare(
        `UPDATE import_progress SET
          status = 'failed', attempts = attempts + 1, last_error = ?, updated_at = ?
        WHERE job_id = ? AND asset_id = ?`
      ).bind(String(err?.message || err).slice(0, 300), nowFn(), jobId, row.asset_id).run();
      processed++;
    }
  }

  // محاسبه دقیق وضعیت کل جاب از روی جدول پیشرفت
  const aggRes = await db.prepare(
    `SELECT
      SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_cnt,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_cnt,
      SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) AS skipped_cnt,
      SUM(CASE WHEN status IN ('pending', 'in_progress') THEN 1 ELSE 0 END) AS remaining_cnt,
      COALESCE(SUM(downloaded_rows), 0) AS dl_rows,
      COALESCE(SUM(saved_rows), 0) AS sv_rows,
      COALESCE(SUM(duplicate_rows), 0) AS dup_rows
    FROM import_progress WHERE job_id = ?`
  ).bind(jobId).first();

  const remaining = Number(aggRes?.remaining_cnt || 0);
  const failed = Number(aggRes?.failed_cnt || 0);
  let nextJobStatus = 'running';
  let finishedAt = null;
  if (pausedForBudget) {
    nextJobStatus = 'budget_paused';
  } else if (remaining === 0) {
    nextJobStatus = failed > 0 ? 'completed_with_errors' : 'completed';
    finishedAt = nowFn();
  }

  await db.prepare(
    `UPDATE import_jobs SET
      status = ?, completed_symbols = ?, failed_symbols = ?, skipped_symbols = ?,
      downloaded_rows = ?, saved_rows = ?, duplicate_rows = ?,
      writes_used_today = ?, budget_day = ?, updated_at = ?, finished_at = ?
    WHERE id = ?`
  ).bind(
    nextJobStatus,
    Number(aggRes?.completed_cnt || 0),
    failed,
    Number(aggRes?.skipped_cnt || 0),
    Number(aggRes?.dl_rows || 0),
    Number(aggRes?.sv_rows || 0),
    Number(aggRes?.dup_rows || 0),
    writesToday,
    dayKey,
    nowFn(),
    finishedAt,
    jobId
  ).run();

  const updatedJob = await db.prepare('SELECT * FROM import_jobs WHERE id = ?').bind(jobId).first();
  return {
    ok: true,
    status: nextJobStatus,
    processed,
    pausedForBudget,
    pausedForRunLimit,
    writesUsedInRun,
    writesUsedToday: writesToday,
    dailyWriteBudget: budget,
    remainingSymbols: remaining,
    remainingBudgetToday: Math.max(0, budget - writesToday),
    touchedAssetIds,
    saved: totalSavedInRun,
    duplicates: totalDuplicatesInRun,
    downloaded: totalDownloadedInRun,
    totalSavedInRun,
    totalDuplicatesInRun,
    totalDownloadedInRun,
    job: updatedJob
  };
}
