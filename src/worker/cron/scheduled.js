// Cloudflare Cron scheduled jobs: periodic market refresh, sparkline persistence, alerts, and daily cleanup
import { KV_SNAPSHOT_KEY } from '../../shared/market/index.js';
import { SHOWCASE_HISTORY_ASSET_IDS } from '../../shared/history/index.js';
import { nowS } from '../http.js';
import { isSchemaMigrationsEnsured, ensureDatabaseMigrations, ensureTableColumns } from '../db/migrations.js';
import { kvPut, hasPricesKv } from '../services/settings.js';
import { checkAlerts } from '../services/alerts.js';
import {
  serializeLastHistoryMap,
  clearSparksDirtySinceIfUnchanged,
  hydrateDirtySparksSince,
  clearDirtySparksInCoordinator
} from '../market/d1-history.js';
import {
  PRICES_EDGE_CACHE_KEY,
  syncIsolateSnapshot,
  syncIsolateSparksDirtyState,
  getIsolatePricesSnapshot,
  getIsolateSparksSnapshot,
  hasPriceCoordinator,
  writePricesKvSnapshot,
  buildPublicPricesResponse,
  recordD1DomesticHistory
} from '../market/snapshots.js';
import { refreshPrices } from '../market/refresh.js';
import { buildAndPersistServerSparks } from '../market/sparks.js';
import { buildAndPersistServerHistoryBundle } from '../market/history.js';
import { rollupAndPrunePriceHistory, runHourlyIncrementalRollup } from '../market/history-rollup.js';
import { syncTablooCatalogAndPrices, advanceTablooHistoryImportCron } from '../services/catalog.js';

export async function runCron(env, opts = {}) {
  const t = nowS();
  if (env && env.DB && !isSchemaMigrationsEnsured()) {
    try {
      await ensureDatabaseMigrations(env);
    } catch {}
  }
  const source = opts && opts.source === 'admin' ? 'admin' : 'cron';
  // تنها فرایند مستقل سمت سرور که مجاز به دریافت قیمت از منابع خارجی و انتشار اسنپ‌شات مرکزی است
  const refreshed = await refreshPrices(env, true, true, null, { fromCron: true, source });
  const updatedCount = Array.isArray(refreshed?.updated) ? refreshed.updated.length : 0;
  const items = refreshed?.items || {};
  const snap = refreshed?.snapshot || getIsolatePricesSnapshot();
  if (snap && Object.keys(snap.items || {}).length) syncIsolateSnapshot(snap);
  const currentPrices = getIsolatePricesSnapshot();
  // ۱. ثبت نقاط واقعی قیمت دارایی‌های داخلی و تتر در جدول price_history_v2 دیتابیس D1 (فقط در صورت دریافت داده تازه)
  if (updatedCount > 0 && env && env.DB && items && Object.keys(items).length) {
    await recordD1DomesticHistory(env, items, t, true);
  }
  if (env && env.DB) {
    try {
      await runHourlyIncrementalRollup(env, { nowSec: t });
    } catch (e) {
      console.error('runHourlyIncrementalRollup error:', e?.message);
    }
  }
  // ۲. آماده‌سازی و ذخیره مرکزی نمودارهای کوچک (Sparklines) تمام ارزها روی سرور قبل از انتشار متادیتای اسنپ‌شات قیمت‌ها
  let sparksSnap = null;
  let deferredDirtyInfo = null;
  let sparksBackfillAttempted = 0;
  if (updatedCount > 0 && currentPrices && Object.keys(currentPrices.items || {}).length) {
    try {
      sparksSnap = await buildAndPersistServerSparks(env, currentPrices, t, {
        ...opts,
        deferDirtyClearForIds: SHOWCASE_HISTORY_ASSET_IDS,
        onBuildStats: (stats) => {
          sparksBackfillAttempted = Number(stats?.attempted || 0);
        },
        onDirtyConsumed: (info) => {
          deferredDirtyInfo = info;
        }
      });
    } catch (e) {
      console.error('buildAndPersistServerSparks error:', e?.message);
    }
  }
  // ۳. ذخیره Snapshot مرکزی معتبر قیمت‌ها در Cloudflare KV یا D1 (در صورت خطا، آخرین اسنپ‌شات معتبر قبلی دست‌نخورده می‌ماند)
  if (updatedCount > 0 && currentPrices && Object.keys(currentPrices.items || {}).length) {
    if (hasPricesKv(env)) {
      await writePricesKvSnapshot(env, currentPrices, Boolean(opts?.force || source === 'admin'));
    } else if (env && env.DB) {
      currentPrices.lastHistory = serializeLastHistoryMap(currentPrices.lastHistory);
      await kvPut(env, KV_SNAPSHOT_KEY, currentPrices, t);
    }
  }
  // ۴. همگام‌سازی کش محلی PoP با همان اسنپ‌شات مرکزی جدید
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      if (currentPrices && Object.keys(currentPrices.items || {}).length) {
        const built = buildPublicPricesResponse(currentPrices, env, nowS());
        if (built.cacheable) {
          await caches.default.put(PRICES_EDGE_CACHE_KEY, built.response);
        } else {
          await caches.default.delete(PRICES_EDGE_CACHE_KEY);
        }
      } else {
        await caches.default.delete(PRICES_EDGE_CACHE_KEY);
      }
    }
  } catch {}
  const sent = updatedCount > 0 ? await checkAlerts(env, items) : 0;
  // ۵. آماده‌سازی زمان‌بندی‌شده تمام بازه‌های نمودار دلار و تتر در حافظه مشترک (بدون نیاز به محاسبه در درخواست کاربر)
  let historyBundle = null;
  let bundlePersistResult = null;
  const deferredDirtyIds = Array.from(
    new Set([
      ...Object.keys(deferredDirtyInfo?.deferredDoTokens || {}),
      ...Object.keys(deferredDirtyInfo?.deferredLocalTokens || {})
    ])
  );
  if (currentPrices && Object.keys(currentPrices.items || {}).length) {
    try {
      historyBundle = await buildAndPersistServerHistoryBundle(env, currentPrices, t, {
        ...opts,
        updatedIds: refreshed?.updated || [],
        dirtyAssetIds: deferredDirtyIds,
        sparksSnapshot: sparksSnap || getIsolateSparksSnapshot(),
        sparksBackfillAttempted,
        onPersistResult: (res) => {
          bundlePersistResult = res;
        }
      });
    } catch (e) {
      bundlePersistResult = { ok: false, reason: e?.message || 'history_bundle_exception' };
      console.error('buildAndPersistServerHistoryBundle error:', e?.message);
    }
  }
  // ۶. پاک‌کردن مشروط dirtySince دارایی‌های پیش‌محاسبه‌شده (usd/usdt) فقط پس از موفقیت هم‌زمان اسپارک‌ها و بسته نمودارها
  if (deferredDirtyInfo?.sparksSucceeded === true && bundlePersistResult?.ok === true) {
    const doTokens = deferredDirtyInfo.deferredDoTokens || {};
    const localTokens = deferredDirtyInfo.deferredLocalTokens || {};
    if (hasPriceCoordinator(env) && Object.keys(doTokens).length > 0) {
      const clearRes = await clearDirtySparksInCoordinator(env, doTokens, { source });
      if (clearRes && clearRes.ok) {
        if (clearRes.dirtySince && typeof clearRes.dirtySince === 'object') {
          syncIsolateSparksDirtyState(clearRes.dirtySince, clearRes.dirtyRev || {});
          hydrateDirtySparksSince(clearRes.dirtySince);
        }
        if (Object.keys(localTokens).length > 0) {
          clearSparksDirtySinceIfUnchanged(localTokens);
        }
      }
    } else if (Object.keys(localTokens).length > 0) {
      clearSparksDirtySinceIfUnchanged(localTokens);
    }
  }
  const currentSparks = getIsolateSparksSnapshot();
  let tablooSync = null;
  let tablooHistoryImport = null;
  if (env && env.DB && source === 'cron') {
    try {
      tablooSync = await syncTablooCatalogAndPrices(env, { force: false, nowSec: t, includeHistoryIndex: false });
    } catch (e) {
      console.error('tabloo periodic sync error:', e?.message);
    }
    try {
      tablooHistoryImport = await advanceTablooHistoryImportCron(env, {
        nowSec: t,
        maxSymbols: 1,
        batchSize: 200,
        maxWritesPerRun: 1000
      });
    } catch (e) {
      console.error('tabloo history cron import error:', e?.message);
    }
  }
  return {
    sent,
    updated: refreshed?.updated || [],
    snapshotId: currentPrices?.snapshotId || null,
    snapshotSeq: currentPrices?.snapshotSeq || 0,
    sparksSnapshotId: sparksSnap?.snapshotId || currentSparks?.snapshotId || null,
    sparksCount: sparksSnap
      ? Object.keys(sparksSnap.sparks || {}).length
      : Object.keys(currentSparks?.sparks || {}).length,
    historyBundleId: historyBundle?.bundleId || null,
    historyBundleSeq: historyBundle?.bundleSeq || 0,
    tablooSync,
    tablooHistoryImport
  };
}

export async function refreshMeta(env) {
  if (env && env.DB) {
    let migOk = isSchemaMigrationsEnsured();
    if (!migOk) {
      try {
        const migRes = await ensureDatabaseMigrations(env);
        migOk = Boolean(migRes?.ok && isSchemaMigrationsEnsured());
      } catch {}
    }
    const t = nowS();
    const cleanups = [
      () => env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(t).run(),
      () => env.DB.prepare('DELETE FROM otp_codes WHERE expires_at < ?').bind(t).run(),
      () => env.DB.prepare('DELETE FROM oauth_states WHERE expires_at < ?').bind(t).run(),
      () =>
        env.DB
          .prepare('DELETE FROM app_auth_codes WHERE expires_at < ? OR (consumed_at IS NOT NULL AND consumed_at < ?)')
          .bind(t, t - 3600)
          .run(),
      async () => {
        try {
          await env.DB.prepare('DELETE FROM rate_limits WHERE reset_at > 0 AND reset_at < ?').bind(t).run();
        } catch (err) {
          if (!/no such column:\s*reset_at/i.test(String(err?.message || ''))) throw err;
          await ensureTableColumns(env, 'rate_limits', [
            ['count', 'INTEGER NOT NULL DEFAULT 0'],
            ['reset_at', 'INTEGER NOT NULL DEFAULT 0']
          ]);
          try {
            await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_rate_limits_reset ON rate_limits(reset_at)').run();
          } catch {}
        }
      },
      () => env.DB.prepare("DELETE FROM kv WHERE k LIKE 'h:%' AND updated_at < ?").bind(t - 86400).run()
    ];
    if (migOk) {
      cleanups.push(() => rollupAndPrunePriceHistory(env, { nowSec: t }));
    }
    for (const runCleanup of cleanups) {
      try {
        await runCleanup();
      } catch (e) {
        console.error('cleanup failed', e?.message);
      }
    }
  }
}

export function handleScheduled(event, env, ctx) {
  ctx.waitUntil(event.cron === '17 3 * * *' ? refreshMeta(env) : runCron(env));
}
