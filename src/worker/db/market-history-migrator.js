// Resumable, idempotent, non-destructive D1 -> Turso market history migrator.
//
// Guarantees:
// - Uses composite-PK keyset pagination (zero OFFSET) driven by MARKET_HISTORY_TABLE_SPECS.
// - Never mutates or deletes any row in sourceDb (D1).
// - Verifies target table existence and required columns before copying (fail-closed).
// - Persists resumable per-table checkpoints (supports opsDb `kv` table or injected store).
// - Uses idempotent INSERT ... ON CONFLICT(pk...) DO UPDATE SET ... preserving exact
//   source, OHLC, timestamp, precision, nullability, and bigint values.
// - Verifies both keys AND content via reconcileAllMarketHistoryTables / reconcileTableData
//   before reporting ok: true (never claims fake success on mismatch, truncation, or missing schema).

import {
  MARKET_HISTORY_TABLE_SPECS,
  HARD_MAX_RECONCILE_ROWS,
  HARD_MAX_PAGE_SIZE,
  reconcileTableData
} from './market-history-sync.js';

export const DEFAULT_MIGRATION_CHECKPOINT_KEY = 'turso_migration_ckpt:v1';
export const DEFAULT_MIGRATION_TABLES = Object.freeze(Object.keys(MARKET_HISTORY_TABLE_SPECS));
const WRITE_BATCH_CHUNK = 100;

function isValidIdentifier(name) {
  return typeof name === 'string' && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name);
}

async function getTableColumns(db, tableName) {
  if (!isValidIdentifier(tableName)) {
    throw new Error(`Invalid table identifier: ${String(tableName)}`);
  }
  const res = await db.prepare(`PRAGMA table_info(${tableName})`).all();
  const cols = (res?.results || []).map((r) => String(r?.name || '').trim()).filter(Boolean);
  return new Set(cols);
}

function buildKeysetWhere(pkCols, afterPk) {
  if (!Array.isArray(afterPk) || afterPk.length !== pkCols.length) {
    return { clause: '', binds: [] };
  }
  const branches = [];
  const binds = [];
  for (let i = 0; i < pkCols.length; i++) {
    const eqParts = [];
    for (let j = 0; j < i; j++) {
      eqParts.push(`${pkCols[j]} = ?`);
      binds.push(afterPk[j]);
    }
    eqParts.push(`${pkCols[i]} > ?`);
    binds.push(afterPk[i]);
    branches.push(`(${eqParts.join(' AND ')})`);
  }
  return { clause: `WHERE ${branches.join(' OR ')}`, binds };
}

function buildUpsertSql(tableName, cols, pkCols) {
  const nonPkCols = cols.filter((c) => !pkCols.includes(c));
  const placeholders = cols.map(() => '?').join(', ');
  const insertHead = `INSERT INTO ${tableName} (${cols.join(', ')}) VALUES (${placeholders})`;
  if (!nonPkCols.length) {
    return `${insertHead} ON CONFLICT(${pkCols.join(', ')}) DO NOTHING`;
  }
  const updates = nonPkCols.map((c) => `${c} = excluded.${c}`).join(', ');
  return `${insertHead} ON CONFLICT(${pkCols.join(', ')}) DO UPDATE SET ${updates}`;
}

export function createKvCheckpointStore(opsDb, checkpointKey = DEFAULT_MIGRATION_CHECKPOINT_KEY) {
  if (!opsDb) {
    throw new Error('opsDb is required to create a KV checkpoint store');
  }
  return {
    async load() {
      try {
        const row = await opsDb.prepare('SELECT v FROM kv WHERE k = ? LIMIT 1').bind(checkpointKey).first();
        if (!row || typeof row.v !== 'string' || !row.v) return null;
        const parsed = JSON.parse(row.v);
        return parsed && typeof parsed === 'object' ? parsed : null;
      } catch {
        return null;
      }
    },
    async save(state) {
      const now = Date.now();
      await opsDb
        .prepare(
          `INSERT INTO kv (k, v, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at`
        )
        .bind(checkpointKey, JSON.stringify(state), now)
        .run();
    },
    async clear() {
      await opsDb.prepare('DELETE FROM kv WHERE k = ?').bind(checkpointKey).run();
    }
  };
}

function createMemoryCheckpointStore() {
  let current = null;
  return {
    async load() {
      return current ? JSON.parse(JSON.stringify(current)) : null;
    },
    async save(state) {
      current = JSON.parse(JSON.stringify(state));
    },
    async clear() {
      current = null;
    }
  };
}

function resolveCheckpointStore(checkpointStore, opsDb, checkpointKey) {
  if (checkpointStore && typeof checkpointStore.load === 'function' && typeof checkpointStore.save === 'function') {
    return checkpointStore;
  }
  if (opsDb) return createKvCheckpointStore(opsDb, checkpointKey);
  return createMemoryCheckpointStore();
}

function emptyCheckpointState(tables) {
  const tableStates = {};
  for (const t of tables) {
    tableStates[t] = {
      lastPk: null,
      rowsRead: 0,
      rowsWritten: 0,
      completed: false,
      truncated: false,
      updatedAt: 0
    };
  }
  return {
    version: 1,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    tables: tableStates
  };
}

async function execBatchedWrites(targetDb, stmts) {
  for (let i = 0; i < stmts.length; i += WRITE_BATCH_CHUNK) {
    const chunk = stmts.slice(i, i + WRITE_BATCH_CHUNK);
    if (typeof targetDb.batch === 'function') {
      await targetDb.batch(chunk);
    } else {
      for (const st of chunk) {
        await st.run();
      }
    }
  }
}

export async function migrateMarketHistoryD1ToTurso({
  sourceDb,
  targetDb,
  opsDb = null,
  checkpointStore = null,
  checkpointKey = DEFAULT_MIGRATION_CHECKPOINT_KEY,
  tables = DEFAULT_MIGRATION_TABLES,
  pageSize = 500,
  maxPagesPerTable = null,
  maxRowsPerTable = HARD_MAX_RECONCILE_ROWS,
  dryRun = false,
  verifyContent = true,
  resetCheckpoint = false,
  floatTolerance = 0,
  onProgress = null
} = {}) {
  if (!sourceDb || typeof sourceDb.prepare !== 'function') {
    return {
      ok: false,
      status: 'invalid_source_db',
      dryRun: Boolean(dryRun),
      errors: ['sourceDb is missing or invalid'],
      tables: {}
    };
  }
  if (!targetDb || typeof targetDb.prepare !== 'function') {
    return {
      ok: false,
      status: 'invalid_target_db',
      dryRun: Boolean(dryRun),
      errors: ['targetDb is missing or invalid'],
      tables: {}
    };
  }

  const requestedTables = (Array.isArray(tables) && tables.length ? tables : DEFAULT_MIGRATION_TABLES)
    .map((t) => String(t || '').trim())
    .filter(Boolean);

  for (const t of requestedTables) {
    if (!MARKET_HISTORY_TABLE_SPECS[t]) {
      return {
        ok: false,
        status: 'invalid_table',
        dryRun: Boolean(dryRun),
        errors: [`Unsupported market history table: ${t}`],
        tables: {}
      };
    }
  }

  const safePageSize = Math.max(1, Math.min(HARD_MAX_PAGE_SIZE, Math.floor(Number(pageSize) || 500)));
  const safeMaxRows = Math.max(1, Math.min(HARD_MAX_RECONCILE_ROWS, Math.floor(Number(maxRowsPerTable) || HARD_MAX_RECONCILE_ROWS)));
  const pageCap = maxPagesPerTable != null && Number(maxPagesPerTable) > 0
    ? Math.floor(Number(maxPagesPerTable))
    : null;

  const store = resolveCheckpointStore(checkpointStore, opsDb, checkpointKey);
  if (resetCheckpoint && typeof store.clear === 'function') {
    await store.clear();
  }

  const loaded = resetCheckpoint ? null : await store.load();
  const ckpt = loaded && loaded.tables && typeof loaded.tables === 'object'
    ? loaded
    : emptyCheckpointState(requestedTables);
  for (const t of requestedTables) {
    if (!ckpt.tables[t]) {
      ckpt.tables[t] = {
        lastPk: null,
        rowsRead: 0,
        rowsWritten: 0,
        completed: false,
        truncated: false,
        updatedAt: 0
      };
    }
  }

  const errors = [];
  const tableReports = {};
  let allCopied = true;
  let allVerified = true;
  let anyTruncated = false;
  let anyPaused = false;

  for (const tableName of requestedTables) {
    const spec = MARKET_HISTORY_TABLE_SPECS[tableName];
    const pkCols = [...spec.pkCols];
    const tState = ckpt.tables[tableName];
    const report = {
      table: tableName,
      ok: false,
      status: 'pending',
      rowsRead: Number(tState.rowsRead || 0),
      rowsWritten: Number(tState.rowsWritten || 0),
      pagesProcessed: 0,
      completed: Boolean(tState.completed),
      truncated: Boolean(tState.truncated),
      resumedFromPk: tState.lastPk ? [...tState.lastPk] : null,
      lastPk: tState.lastPk ? [...tState.lastPk] : null,
      missingTargetColumns: [],
      missingSourceColumns: [],
      verification: null,
      error: null
    };
    tableReports[tableName] = report;

    // 1. Validate source & target schemas BEFORE writing (fail-closed)
    let sourceCols;
    let targetCols;
    try {
      sourceCols = await getTableColumns(sourceDb, tableName);
    } catch (err) {
      report.status = 'source_schema_error';
      report.error = String(err?.message || err);
      errors.push(`${tableName}: ${report.error}`);
      allCopied = false;
      allVerified = false;
      continue;
    }
    try {
      targetCols = await getTableColumns(targetDb, tableName);
    } catch (err) {
      report.status = 'target_schema_error';
      report.error = String(err?.message || err);
      errors.push(`${tableName}: ${report.error}`);
      allCopied = false;
      allVerified = false;
      continue;
    }

    if (sourceCols.size === 0) {
      report.status = 'source_table_missing';
      report.error = `Source table ${tableName} is missing`;
      errors.push(`${tableName}: ${report.error}`);
      allCopied = false;
      allVerified = false;
      continue;
    }
    if (targetCols.size === 0) {
      report.status = 'target_table_missing';
      report.error = `Target table ${tableName} is missing`;
      errors.push(`${tableName}: ${report.error}`);
      allCopied = false;
      allVerified = false;
      continue;
    }

    // Required PK columns must exist on both sides
    const missingSrcPk = pkCols.filter((c) => !sourceCols.has(c));
    const missingTgtPk = pkCols.filter((c) => !targetCols.has(c));
    if (missingSrcPk.length || missingTgtPk.length) {
      report.missingSourceColumns = missingSrcPk;
      report.missingTargetColumns = missingTgtPk;
      report.status = 'pk_schema_mismatch';
      report.error = `PK columns missing (source=${missingSrcPk.join(',')}, target=${missingTgtPk.join(',')})`;
      errors.push(`${tableName}: ${report.error}`);
      allCopied = false;
      allVerified = false;
      continue;
    }

    // Any column present in source must exist in target so no data is silently dropped
    const missingInTarget = spec.cols.filter((c) => sourceCols.has(c) && !targetCols.has(c));
    if (missingInTarget.length > 0) {
      report.missingTargetColumns = missingInTarget;
      report.status = 'target_schema_missing_columns';
      report.error = `Target table ${tableName} missing columns: ${missingInTarget.join(', ')}`;
      errors.push(`${tableName}: ${report.error}`);
      allCopied = false;
      allVerified = false;
      continue;
    }

    const copyCols = spec.cols.filter((c) => sourceCols.has(c) && targetCols.has(c));
    const orderBy = pkCols.map((c) => `${c} ASC`).join(', ');
    const upsertSql = buildUpsertSql(tableName, copyCols, pkCols);

    // 2. Keyset-paginated copy (zero OFFSET, read-only against sourceDb)
    if (!tState.completed) {
      try {
        while (true) {
          if (report.rowsRead >= safeMaxRows) {
            tState.truncated = true;
            report.truncated = true;
            anyTruncated = true;
            allCopied = false;
            report.status = 'truncated_max_rows';
            break;
          }
          if (pageCap !== null && report.pagesProcessed >= pageCap) {
            anyPaused = true;
            allCopied = false;
            report.status = 'paused_page_budget';
            break;
          }

          const remaining = safeMaxRows - report.rowsRead;
          const fetchLimit = Math.min(safePageSize, remaining + 1);
          const { clause, binds } = buildKeysetWhere(pkCols, tState.lastPk);
          const sql = `SELECT ${copyCols.join(', ')} FROM ${tableName} ${clause} ORDER BY ${orderBy} LIMIT ?`;
          const res = await sourceDb.prepare(sql).bind(...binds, fetchLimit).all();
          const fetchedRows = Array.isArray(res?.results) ? res.results : [];

          if (fetchedRows.length === 0) {
            tState.completed = true;
            report.completed = true;
            tState.truncated = false;
            report.truncated = false;
            report.status = dryRun ? 'dry_run_complete' : 'copied';
            ckpt.updatedAt = Date.now();
            tState.updatedAt = ckpt.updatedAt;
            if (!dryRun) await store.save(ckpt);
            break;
          }

          const hitRowCap = fetchedRows.length > remaining;
          const pageRows = hitRowCap ? fetchedRows.slice(0, remaining) : fetchedRows;

          if (!dryRun && pageRows.length > 0) {
            const stmts = pageRows.map((row) =>
              targetDb.prepare(upsertSql).bind(...copyCols.map((c) => (row[c] === undefined ? null : row[c])))
            );
            await execBatchedWrites(targetDb, stmts);
            tState.rowsWritten = Number(tState.rowsWritten || 0) + pageRows.length;
            report.rowsWritten = tState.rowsWritten;
          }

          const lastRow = pageRows[pageRows.length - 1];
          tState.lastPk = pkCols.map((c) => lastRow[c]);
          report.lastPk = [...tState.lastPk];
          tState.rowsRead = Number(tState.rowsRead || 0) + pageRows.length;
          report.rowsRead = tState.rowsRead;
          report.pagesProcessed += 1;
          ckpt.updatedAt = Date.now();
          tState.updatedAt = ckpt.updatedAt;

          if (!dryRun) {
            await store.save(ckpt);
          }

          if (typeof onProgress === 'function') {
            await onProgress({
              table: tableName,
              rowsRead: report.rowsRead,
              rowsWritten: report.rowsWritten,
              lastPk: [...tState.lastPk],
              pagesProcessed: report.pagesProcessed
            });
          }

          if (hitRowCap) {
            tState.truncated = true;
            report.truncated = true;
            anyTruncated = true;
            allCopied = false;
            report.status = 'truncated_max_rows';
            break;
          }

          if (fetchedRows.length < fetchLimit) {
            tState.completed = true;
            report.completed = true;
            tState.truncated = false;
            report.truncated = false;
            report.status = dryRun ? 'dry_run_complete' : 'copied';
            ckpt.updatedAt = Date.now();
            tState.updatedAt = ckpt.updatedAt;
            if (!dryRun) await store.save(ckpt);
            break;
          }
        }
      } catch (err) {
        report.status = 'copy_failed';
        report.error = String(err?.message || err);
        errors.push(`${tableName}: ${report.error}`);
        allCopied = false;
        allVerified = false;
        continue;
      }
    } else {
      report.status = dryRun ? 'dry_run_complete' : 'copied';
    }

    // 3. Key + Content verification via reconciliation engine
    if (verifyContent && !dryRun && report.completed && !report.truncated) {
      try {
        const rec = await reconcileTableData({
          sourceDb,
          targetDb,
          tableName,
          pageSize: safePageSize,
          maxRows: safeMaxRows,
          floatTolerance,
          apply: false
        });
        report.verification = {
          inSync: Boolean(rec.inSync),
          complete: Boolean(rec.complete),
          scanConsistent: Boolean(rec.scanConsistent),
          diffHash: rec.diffHash || null,
          sourceCount: Number(rec.sourceCount ?? rec.counts?.source ?? 0),
          targetCount: Number(rec.targetCount ?? rec.counts?.target ?? 0),
          missingInTarget: Number(rec.missingInTarget ?? rec.counts?.missingInTarget ?? 0),
          extraInTarget: Number(rec.extraInTarget ?? rec.counts?.extraInTarget ?? 0),
          mismatchedValues: Number(rec.mismatchedValues ?? rec.counts?.mismatched ?? 0)
        };
        const verified = Boolean(rec.inSync && rec.complete && rec.scanConsistent);
        report.ok = verified;
        if (verified) {
          report.status = 'verified';
        } else {
          report.status = !rec.complete
            ? 'verification_incomplete'
            : (!rec.scanConsistent ? 'verification_inconsistent_scan' : 'verification_mismatch');
          allVerified = false;
          errors.push(`${tableName}: ${report.status}`);
        }
      } catch (err) {
        report.status = 'verification_error';
        report.error = String(err?.message || err);
        errors.push(`${tableName}: ${report.error}`);
        allVerified = false;
      }
    } else if (dryRun && report.completed && !report.truncated) {
      report.ok = true;
    } else if (!verifyContent && report.completed && !report.truncated) {
      report.ok = true;
      report.status = 'copied_unverified';
    } else {
      report.ok = false;
      allVerified = false;
    }
  }

  const ok = errors.length === 0 && allCopied && allVerified && !anyTruncated && !anyPaused;
  const status = ok
    ? (dryRun ? 'dry_run_ok' : (verifyContent ? 'verified' : 'copied_unverified'))
    : (anyPaused ? 'paused' : (anyTruncated ? 'truncated' : 'incomplete_or_failed'));

  return {
    ok,
    status,
    dryRun: Boolean(dryRun),
    verified: Boolean(verifyContent && !dryRun && allVerified && allCopied && !anyTruncated && !anyPaused),
    paused: anyPaused,
    truncated: anyTruncated,
    checkpointKey,
    errors,
    tables: tableReports
  };
}

export function createMarketHistoryMigrator({
  sourceDb,
  targetDb,
  opsDb = null,
  checkpointStore = null,
  checkpointKey = DEFAULT_MIGRATION_CHECKPOINT_KEY
} = {}) {
  const store = resolveCheckpointStore(checkpointStore, opsDb, checkpointKey);
  return {
    checkpointKey,
    getCheckpoint: () => store.load(),
    clearCheckpoint: () => store.clear(),
    run: (opts = {}) =>
      migrateMarketHistoryD1ToTurso({
        sourceDb,
        targetDb,
        opsDb,
        checkpointStore: store,
        checkpointKey,
        ...opts
      })
  };
}
