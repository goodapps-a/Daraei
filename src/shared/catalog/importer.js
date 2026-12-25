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

export function normalizeImportSource(source) {
  const clean = String(source ?? '').trim().toLowerCase();
  if (!clean || !/^[a-z0-9_.:-]{1,64}$/.test(clean)) {
    return '';
  }
  return clean;
}

function numsDiffer(a, b) {
  if (a === null || a === undefined) return !(b === null || b === undefined);
  if (b === null || b === undefined) return true;
  const na = Number(a);
  const nb = Number(b);
  if (!Number.isFinite(na) || !Number.isFinite(nb)) return String(a) !== String(b);
  if (na === nb) return false;
  const tol = Math.max(1e-12, Math.max(Math.abs(na), Math.abs(nb)) * 1e-12);
  return Math.abs(na - nb) > tol;
}

function strsDiffer(a, b) {
  return String(a ?? '').trim() !== String(b ?? '').trim();
}

function hasDistinctOhlcValues(candle) {
  if (!candle || typeof candle !== 'object') return false;
  if (candle.hasOhlc === false || candle.ohlcComplete === false) return false;
  const q = String(candle.quality || '');
  if (/(?:^|,)\s*(close_only|partial_ohlc)\s*(?:,|$)/i.test(q)) return false;
  const o = Number(candle.openPrice);
  const h = Number(candle.highPrice);
  const l = Number(candle.lowPrice);
  const c = Number(candle.closePrice);
  if (!(o > 0 && h > 0 && l > 0 && c > 0)) return false;
  return h > l || o !== c || h !== c || l !== c;
}

function isValidCandleForImport(c) {
  if (!c || typeof c !== 'object') return { ok: false, reason: 'invalid_object' };
  const ts = Math.floor(Number(c.dayTs));
  if (!Number.isFinite(ts) || ts < 1262304000) return { ok: false, reason: 'invalid_day_ts' };
  const close = Number(c.closePrice);
  if (!Number.isFinite(close) || close <= 0) return { ok: false, reason: 'invalid_close' };
  const hasRealOhlc =
    c.openPrice !== null && c.openPrice !== undefined &&
    c.highPrice !== null && c.highPrice !== undefined &&
    c.lowPrice !== null && c.lowPrice !== undefined;
  const open = c.openPrice !== null && c.openPrice !== undefined ? Number(c.openPrice) : close;
  const high = c.highPrice !== null && c.highPrice !== undefined ? Number(c.highPrice) : Math.max(open, close);
  const low = c.lowPrice !== null && c.lowPrice !== undefined ? Number(c.lowPrice) : Math.min(open, close);
  if (!(Number.isFinite(open) && open > 0 && Number.isFinite(high) && high > 0 && Number.isFinite(low) && low > 0)) {
    return { ok: false, reason: 'invalid_ohlc' };
  }
  const tol = Math.max(1e-12, Math.max(open, high, low, close) * 1e-9);
  if (high + tol < Math.max(open, close) || low - tol > Math.min(open, close) || low > high + tol) {
    return { ok: false, reason: 'inconsistent_ohlc' };
  }
  const vol = c.volume !== null && c.volume !== undefined ? Number(c.volume) : null;
  if (vol !== null && (!Number.isFinite(vol) || vol < 0)) {
    return { ok: false, reason: 'invalid_volume' };
  }
  const ticks = c.ticks !== null && c.ticks !== undefined ? Math.floor(Number(c.ticks)) : null;
  if (ticks !== null && (!Number.isFinite(ticks) || ticks < 0)) {
    return { ok: false, reason: 'invalid_ticks' };
  }
  let quality = Array.isArray(c.quality) ? c.quality.filter(Boolean).join(',') : String(c.quality || '').trim();
  if ((!hasRealOhlc || c.hasOhlc === false) && !/(?:^|,)\s*close_only\s*(?:,|$)/i.test(quality)) {
    quality = quality ? `${quality},close_only` : 'close_only';
  }
  return {
    ok: true,
    dayTs: ts,
    openPrice: open,
    highPrice: high,
    lowPrice: low,
    closePrice: close,
    volume: vol,
    ticks,
    currency: String(c.currency || 'IRT').trim().toUpperCase(),
    unit: String(c.unit || 'unit').trim().toLowerCase(),
    quality,
    origin: String(c.origin || '').trim(),
    dateJalali: String(c.dateJalali || '').trim(),
    hasOhlc: hasRealOhlc && c.hasOhlc !== false && !/(?:^|,)\s*close_only\s*(?:,|$)/i.test(quality)
  };
}

/**
 * ذخیره دسته‌ای کندل‌های روزانه با کلید یکتای `(asset_id, day_ts, source)` و Upsert بدون نوشتن تکراری.
 * - اگر رکوردی برای همان `(asset_id, day_ts, source)` با مقادیر کاملاً یکسان وجود داشته باشد، ۰ write مصرف می‌شود.
 * - اگر هر فیلد واقعی (OHLC، حجم، تیک، ارز، واحد، کیفیت، تاریخ شمسی یا منبع بالادستی) اصلاح شده باشد، به‌صورت idempotent به‌روزرسانی می‌شود.
 * - رکورد قدیمی `price_history_daily` تنها زمانی باعث صرف‌نظر می‌شود که کندل ورودی فاقد OHLC متمایز باشد و `close` یکسان باشد؛ کندل‌های دارای OHLC واقعی هرگز به‌خاطر جدول قدیمی حذف نمی‌شوند.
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
  const emptyRes = {
    saved: 0,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    duplicates: 0,
    invalid: 0,
    writesUsed: 0,
    skippedForBudget: 0,
    lastTs: 0,
    externalSymbol
  };
  if (!db || !assetId || !Array.isArray(candles) || !candles.length) {
    return emptyRes;
  }

  const normalizedSource = normalizeImportSource(source);
  if (!normalizedSource) {
    return {
      ...emptyRes,
      invalid: candles.length,
      error: 'invalid_source'
    };
  }

  const cleanAssetId = String(assetId).trim();
  if (!cleanAssetId) {
    return { ...emptyRes, invalid: candles.length, error: 'invalid_asset_id' };
  }

  // Dedupe within the incoming batch by (dayTs, normalizedSource), preferring later valid/richer correction
  let minTs = Infinity;
  let maxTs = -Infinity;
  let invalid = 0;
  const dedupedInBatch = new Map();
  let inBatchDuplicates = 0;

  for (const raw of candles) {
    const v = isValidCandleForImport(raw);
    if (!v.ok) {
      invalid++;
      continue;
    }
    const prev = dedupedInBatch.get(v.dayTs);
    if (prev) {
      inBatchDuplicates++;
      const incomingRicher = v.hasOhlc && !prev.hasOhlc;
      const sameQualityOrBetter = !(prev.hasOhlc && !v.hasOhlc);
      if (incomingRicher || sameQualityOrBetter) {
        dedupedInBatch.set(v.dayTs, v);
      }
    } else {
      dedupedInBatch.set(v.dayTs, v);
    }
    if (v.dayTs < minTs) minTs = v.dayTs;
    if (v.dayTs > maxTs) maxTs = v.dayTs;
  }

  if (!dedupedInBatch.size || !Number.isFinite(minTs) || !Number.isFinite(maxTs)) {
    return { ...emptyRes, invalid, duplicates: inBatchDuplicates };
  }

  const orderedCandles = [...dedupedInBatch.values()].sort((a, b) => a.dayTs - b.dayTs);

  // ۱. بررسی رکوردهای قبلاً ذخیره‌شده در source_history_daily دقیقاً برای همین (asset_id, source)
  const existingMap = new Map(); // `${dayTs}\0${normalizedSource}` -> full row
  const existingRes = await db
    .prepare(
      `SELECT day_ts, open_price, high_price, low_price, close_price, volume, ticks,
              source, upstream_source, currency, unit, quality, date_jalali
       FROM source_history_daily
       WHERE asset_id = ? AND source = ? AND day_ts >= ? AND day_ts <= ?`
    )
    .bind(cleanAssetId, normalizedSource, minTs, maxTs)
    .all();
  for (const r of existingRes?.results || []) {
    const rowSrc = normalizeImportSource(r.source) || normalizedSource;
    const key = `${Number(r.day_ts)}\u0000${rowSrc}`;
    existingMap.set(key, r);
  }

  // ۲. بررسی تاریخچه قبلی IranMarket/TGJU در price_history_daily
  // فقط در صورتی که کندل ورودی دقیقاً هم‌قیمت و فاقد OHLC متمایز باشد از درج تکراری صرف‌نظر می‌شود؛
  // کندل‌های دارای OHLC واقعی یا منبع مستقل همیشه در source_history_daily حفظ می‌شوند.
  const legacyImMap = new Map();
  if (normalizedSource === TABLOO_HISTORY_SOURCE_TAG) {
    try {
      const legacyRes = await db
        .prepare("SELECT day_ts, price, open_price, high_price, low_price, src FROM price_history_daily WHERE asset_id = ? AND day_ts >= ? AND day_ts <= ? AND src IN ('iran_market', 'tabloo')")
        .bind(cleanAssetId, minTs, maxTs)
        .all();
      for (const r of legacyRes?.results || []) {
        const lPrice = Number(r.price);
        const lOpen = Number(r.open_price || lPrice);
        const lHigh = Number(r.high_price || lPrice);
        const lLow = Number(r.low_price || lPrice);
        legacyImMap.set(Number(r.day_ts), {
          close: lPrice,
          hasLegacyOhlc: lHigh > lLow || lOpen !== lPrice,
          src: String(r.src || '')
        });
      }
    } catch {
      // در صورت نبود جدول قدیمی مشکلی ایجاد نمی‌شود
    }
  }

  let inserted = 0;
  let updated = 0;
  let unchanged = 0;
  let duplicates = inBatchDuplicates;
  let skippedForBudget = 0;
  let lastTs = 0;
  let hitBudget = false;
  const stmts = [];
  const stmtKinds = [];

  for (const c of orderedCandles) {
    if (hitBudget) {
      skippedForBudget++;
      continue;
    }

    const rowKey = `${c.dayTs}\u0000${normalizedSource}`;
    const existing = existingMap.get(rowKey);
    const nextUpstream = c.origin || String(upstreamSource || 'TGJU').trim();

    if (existing) {
      const changed =
        numsDiffer(existing.open_price, c.openPrice) ||
        numsDiffer(existing.high_price, c.highPrice) ||
        numsDiffer(existing.low_price, c.lowPrice) ||
        numsDiffer(existing.close_price, c.closePrice) ||
        numsDiffer(existing.volume, c.volume) ||
        numsDiffer(existing.ticks, c.ticks) ||
        strsDiffer(existing.upstream_source, nextUpstream) ||
        strsDiffer(existing.currency, c.currency) ||
        strsDiffer(existing.unit, c.unit) ||
        strsDiffer(existing.quality, c.quality) ||
        strsDiffer(existing.date_jalali, c.dateJalali);

      if (!changed) {
        duplicates++;
        unchanged++;
        lastTs = Math.max(lastTs, c.dayTs);
        continue;
      }

      if (stmts.length >= maxWrites) {
        hitBudget = true;
        skippedForBudget++;
        continue;
      }

      stmts.push(
        db.prepare(
          `INSERT INTO source_history_daily (
            asset_id, day_ts, open_price, high_price, low_price, close_price,
            volume, ticks, source, upstream_source, currency, unit, quality, date_jalali, imported_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(asset_id, day_ts, source) DO UPDATE SET
            open_price = excluded.open_price,
            high_price = excluded.high_price,
            low_price = excluded.low_price,
            close_price = excluded.close_price,
            volume = excluded.volume,
            ticks = excluded.ticks,
            upstream_source = excluded.upstream_source,
            currency = excluded.currency,
            unit = excluded.unit,
            quality = excluded.quality,
            date_jalali = excluded.date_jalali,
            imported_at = excluded.imported_at`
        ).bind(
          cleanAssetId,
          c.dayTs,
          c.openPrice,
          c.highPrice,
          c.lowPrice,
          c.closePrice,
          c.volume,
          c.ticks,
          normalizedSource,
          nextUpstream,
          c.currency,
          c.unit,
          c.quality,
          c.dateJalali,
          importedAt
        )
      );
      stmtKinds.push('update');
      lastTs = Math.max(lastTs, c.dayTs);
      continue;
    }

    const legacy = legacyImMap.get(c.dayTs);
    if (
      legacy &&
      !hasDistinctOhlcValues(c) &&
      Math.abs(legacy.close - c.closePrice) / Math.max(1, Math.abs(legacy.close)) < 1e-6
    ) {
      duplicates++;
      unchanged++;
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
        `INSERT INTO source_history_daily (
          asset_id, day_ts, open_price, high_price, low_price, close_price,
          volume, ticks, source, upstream_source, currency, unit, quality, date_jalali, imported_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(asset_id, day_ts, source) DO UPDATE SET
          open_price = excluded.open_price,
          high_price = excluded.high_price,
          low_price = excluded.low_price,
          close_price = excluded.close_price,
          volume = excluded.volume,
          ticks = excluded.ticks,
          upstream_source = excluded.upstream_source,
          currency = excluded.currency,
          unit = excluded.unit,
          quality = excluded.quality,
          date_jalali = excluded.date_jalali,
          imported_at = excluded.imported_at`
      ).bind(
        cleanAssetId,
        c.dayTs,
        c.openPrice,
        c.highPrice,
        c.lowPrice,
        c.closePrice,
        c.volume,
        c.ticks,
        normalizedSource,
        nextUpstream,
        c.currency,
        c.unit,
        c.quality,
        c.dateJalali,
        importedAt
      )
    );
    stmtKinds.push('insert');
    lastTs = Math.max(lastTs, c.dayTs);
  }

  // اجرای دسته‌ای با رعایت اندازه امن batch در D1/SQLite
  const chunkSize = 80;
  let writesUsed = 0;
  let saved = 0;
  for (let i = 0; i < stmts.length; i += chunkSize) {
    const slice = stmts.slice(i, i + chunkSize);
    const kindSlice = stmtKinds.slice(i, i + chunkSize);
    if (typeof db.batch === 'function') {
      await db.batch(slice);
    } else {
      for (const s of slice) await s.run();
    }
    writesUsed += slice.length;
    saved += slice.length;
    for (const k of kindSlice) {
      if (k === 'update') updated++;
      else inserted++;
    }
  }

  return {
    saved,
    inserted,
    updated,
    unchanged,
    duplicates,
    invalid,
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
  historyDb = null,
  maxSymbolsPerRun = 10,
  maxSymbols = null,
  batchSize: overrideBatchSize = null,
  dailyWriteBudget: overrideBudget = null,
  maxWritesPerRun = null,
  retryFailed = false,
  overlapDays = 30,
  checkFullWindow = false,
  source = TABLOO_HISTORY_SOURCE_TAG,
  fetchHistoryFn = fetchTablooSymbolHistory,
  fetchJson = null,
  nowFn = () => Math.floor(Date.now() / 1000)
} = {}) {
  const opsDb = db;
  const histDb = historyDb || db;
  const nowSec = nowFn();
  const dayKey = todayUtcKey(nowSec);
  const job = await opsDb.prepare('SELECT * FROM import_jobs WHERE id = ?').bind(jobId).first();
  if (!job) return { ok: false, error: 'جاب ایمپورت یافت نشد.' };
  if (job.status === 'paused') {
    return { ok: true, status: 'paused', processed: 0, job };
  }
  if (job.status === 'completed' && !retryFailed) {
    return { ok: true, status: 'completed', processed: 0, job };
  }

  if (retryFailed) {
    await opsDb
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
  const overlapSec = Math.max(0, Math.floor(Number(overlapDays) || 0)) * 86400;

  const pendingRes = await opsDb
    .prepare("SELECT * FROM import_progress WHERE job_id = ? AND status IN ('pending', 'in_progress') ORDER BY CASE WHEN status = 'in_progress' THEN 0 ELSE 1 END, external_symbol ASC LIMIT ?")
    .bind(jobId, effectiveLimit)
    .all();
  const queue = pendingRes?.results || [];

  let processed = 0;
  let pausedForBudget = false;
  let pausedForRunLimit = false;
  let writesUsedInRun = 0;
  let totalSavedInRun = 0;
  let totalInsertedInRun = 0;
  let totalUpdatedInRun = 0;
  let totalUnchangedInRun = 0;
  let totalInvalidInRun = 0;
  let totalDuplicatesInRun = 0;
  let totalDownloadedInRun = 0;
  const touchedAssetIds = [];

  for (const row of queue) {
    // بررسی وضعیت توقف کنترل‌شده بین نمادها
    const latestJob = await opsDb.prepare('SELECT status FROM import_jobs WHERE id = ?').bind(jobId).first();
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
        inserted: totalInsertedInRun,
        updated: totalUpdatedInRun,
        unchanged: totalUnchangedInRun,
        invalid: totalInvalidInRun,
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
      await opsDb.prepare(
        "UPDATE import_progress SET status = 'skipped', last_error = 'excluded_crypto_or_usdt', updated_at = ? WHERE job_id = ? AND asset_id = ?"
      ).bind(nowFn(), jobId, row.asset_id).run();
      processed++;
      continue;
    }

    await opsDb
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
      const prevLastTs = Number(row.last_ts || 0);
      // هنگام ازسرگیری، یک پنجره همپوشانی (یا کل بازه در صورت درخواست) بررسی می‌شود تا اصلاحات تاریخی
      // بدون از دست رفتن اعمال شوند؛ رکوردهای بدون تغییر صفر write مصرف می‌کنند.
      const windowFloorTs =
        prevLastTs > 0 && !checkFullWindow
          ? Math.max(0, prevLastTs - overlapSec)
          : 0;
      const candles =
        prevLastTs > 0 && !checkFullWindow && overlapSec >= 0
          ? allCandles.filter((c) => Number(c.dayTs) >= windowFloorTs)
          : allCandles;

      let symSaved = 0;
      let symInserted = 0;
      let symUpdated = 0;
      let symUnchanged = 0;
      let symInvalid = Number(hist?.invalidCount || 0);
      let symDup = dupInSource;
      let lastTs = prevLastTs;
      let symStoppedEarly = false;
      let symBatchFailed = null;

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
        let batchRes;
        try {
          batchRes = await saveValidatedHistoryBatch(histDb, {
            assetId: row.asset_id,
            externalSymbol: row.external_symbol,
            candles: slice,
            source,
            upstreamSource: hist?.upstreamSource || 'TGJU',
            importedAt: nowFn(),
            maxWrites: allow
          });
        } catch (batchErr) {
          // در صورت خطای ذخیره، lastTs این دسته جلو نمی‌رود و وضعیت روی failed می‌ماند تا قابل Retry باشد
          symBatchFailed = batchErr;
          break;
        }
        symSaved += batchRes.saved;
        symInserted += batchRes.inserted || 0;
        symUpdated += batchRes.updated || 0;
        symUnchanged += batchRes.unchanged || 0;
        symInvalid += batchRes.invalid || 0;
        symDup += batchRes.duplicates;
        writesToday += batchRes.writesUsed;
        writesUsedInRun += batchRes.writesUsed;
        if (batchRes.error) {
          symBatchFailed = new Error(batchRes.error);
          break;
        }
        if (batchRes.lastTs > lastTs) lastTs = batchRes.lastTs;
        if (batchRes.skippedForBudget > 0) {
          symStoppedEarly = true;
          if (budget - writesToday <= 0) pausedForBudget = true;
          else pausedForRunLimit = true;
          break;
        }
      }

      if (symBatchFailed) {
        await opsDb.prepare(
          `UPDATE import_progress SET
            status = 'failed', saved_rows = saved_rows + ?, duplicate_rows = duplicate_rows + ?,
            last_ts = ?, attempts = attempts + 1, last_error = ?, updated_at = ?
          WHERE job_id = ? AND asset_id = ?`
        ).bind(
          symSaved,
          symDup,
          lastTs,
          String(symBatchFailed?.message || symBatchFailed).slice(0, 300),
          nowFn(),
          jobId,
          row.asset_id
        ).run();
        if (symSaved > 0) touchedAssetIds.push(row.asset_id);
        totalSavedInRun += symSaved;
        totalInsertedInRun += symInserted;
        totalUpdatedInRun += symUpdated;
        totalUnchangedInRun += symUnchanged;
        totalInvalidInRun += symInvalid;
        totalDuplicatesInRun += symDup;
        totalDownloadedInRun += dlCount;
        processed++;
        continue;
      }

      const nextStatus = symStoppedEarly || !isComplete ? 'in_progress' : 'completed';
      const nextCursor = symStoppedEarly ? (row.last_cursor || '') : (hist?.nextCursor || '');
      await opsDb.prepare(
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
        nextCursor,
        lastTs,
        nowFn(),
        jobId,
        row.asset_id
      ).run();

      if (symSaved > 0) {
        touchedAssetIds.push(row.asset_id);
      }

      try {
        const statRow = await histDb
          .prepare('SELECT COUNT(*) AS cnt FROM source_history_daily WHERE asset_id = ? AND source = ?')
          .bind(row.asset_id, normalizeImportSource(source) || TABLOO_HISTORY_SOURCE_TAG)
          .first();
        const cnt = Number(statRow?.cnt || 0);
        const hStatus = cnt > 0 ? (nextStatus === 'completed' ? 'active' : 'partial') : (nextStatus === 'completed' ? 'no_history' : 'partial');
        await opsDb
          .prepare('UPDATE assets SET history_status = ?, updated_at = ? WHERE id = ?')
          .bind(hStatus, nowFn(), row.asset_id)
          .run();
      } catch {}

      totalSavedInRun += symSaved;
      totalInsertedInRun += symInserted;
      totalUpdatedInRun += symUpdated;
      totalUnchangedInRun += symUnchanged;
      totalInvalidInRun += symInvalid;
      totalDuplicatesInRun += symDup;
      totalDownloadedInRun += dlCount;
      processed++;
      if (pausedForBudget || pausedForRunLimit) break;
    } catch (err) {
      await opsDb.prepare(
        `UPDATE import_progress SET
          status = 'failed', attempts = attempts + 1, last_error = ?, updated_at = ?
        WHERE job_id = ? AND asset_id = ?`
      ).bind(String(err?.message || err).slice(0, 300), nowFn(), jobId, row.asset_id).run();
      processed++;
    }
  }

  // محاسبه دقیق وضعیت کل جاب از روی جدول پیشرفت
  const aggRes = await opsDb.prepare(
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

  await opsDb.prepare(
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

  const updatedJob = await opsDb.prepare('SELECT * FROM import_jobs WHERE id = ?').bind(jobId).first();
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
    inserted: totalInsertedInRun,
    updated: totalUpdatedInRun,
    unchanged: totalUnchangedInRun,
    invalid: totalInvalidInRun,
    duplicates: totalDuplicatesInRun,
    downloaded: totalDownloadedInRun,
    totalSavedInRun,
    totalDuplicatesInRun,
    totalDownloadedInRun,
    job: updatedJob
  };
}
