// Cloudflare Cron scheduled jobs: periodic market refresh, sparkline persistence, alerts, and daily cleanup
import { KV_SNAPSHOT_KEY } from '../../shared/market/index.js';
import { nowS } from '../http.js';
import { isSchemaMigrationsEnsured, ensureDatabaseMigrations, ensureTableColumns } from '../db/migrations.js';
import { kvPut, hasPricesKv } from '../services/settings.js';
import { checkAlerts } from '../services/alerts.js';
import { serializeLastHistoryMap } from '../market/d1-history.js';
import {
  PRICES_EDGE_CACHE_KEY,
  syncIsolateSnapshot,
  getIsolatePricesSnapshot,
  getIsolateSparksSnapshot,
  writePricesKvSnapshot,
  buildPublicPricesResponse,
  recordD1DomesticHistory
} from '../market/snapshots.js';
import { refreshPrices } from '../market/refresh.js';
import { buildAndPersistServerSparks } from '../market/sparks.js';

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
  // ۲. آماده‌سازی و ذخیره مرکزی نمودارهای کوچک (Sparklines) تمام ارزها روی سرور قبل از انتشار متادیتای اسنپ‌شات قیمت‌ها
  let sparksSnap = null;
  if (updatedCount > 0 && currentPrices && Object.keys(currentPrices.items || {}).length) {
    try {
      sparksSnap = await buildAndPersistServerSparks(env, currentPrices, t, opts);
    } catch (e) {
      console.error('buildAndPersistServerSparks error:', e?.message);
    }
  }
  // ۳. ذخیره Snapshot مرکزی معتبر قیمت‌ها در Cloudflare KV یا D1 (در صورت خطا، آخرین اسنپ‌شات معتبر قبلی دست‌نخورده می‌ماند)
  if (updatedCount > 0 && currentPrices && Object.keys(currentPrices.items || {}).length) {
    if (hasPricesKv(env)) {
      await writePricesKvSnapshot(env, currentPrices, true);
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
  const currentSparks = getIsolateSparksSnapshot();
  return {
    sent,
    updated: refreshed?.updated || [],
    snapshotId: currentPrices?.snapshotId || null,
    snapshotSeq: currentPrices?.snapshotSeq || 0,
    sparksSnapshotId: sparksSnap?.snapshotId || currentSparks?.snapshotId || null,
    sparksCount: sparksSnap
      ? Object.keys(sparksSnap.sparks || {}).length
      : Object.keys(currentSparks?.sparks || {}).length
  };
}

export async function refreshMeta(env) {
  if (env && env.DB) {
    try {
      await ensureDatabaseMigrations(env);
    } catch {}
    const t = nowS();
    const keepDays = Math.max(3, Math.min(14, Number(env.PRICE_HISTORY_DAYS) || 7));
    const cutoffTs = t - keepDays * 86400;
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
      () => env.DB.prepare("DELETE FROM kv WHERE k LIKE 'h:%' AND updated_at < ?").bind(t - 86400).run(),
      async () => {
        try {
          await env.DB
            .prepare('DELETE FROM price_history_v2 WHERE rowid IN (SELECT rowid FROM price_history_v2 WHERE t < ? LIMIT 5000)')
            .bind(cutoffTs)
            .run();
        } catch (err) {
          if (!/no such column:\s*rowid/i.test(String(err?.message || ''))) throw err;
          // سازگاری با جداول قدیمی که با WITHOUT ROWID ساخته شده‌اند (با استفاده از ایندکس idx_ph2_t و حذف با PK)
          const oldRows = await env.DB
            .prepare('SELECT asset_id, t FROM price_history_v2 WHERE t < ? ORDER BY t ASC LIMIT 500')
            .bind(cutoffTs)
            .all();
          const list = oldRows?.results || [];
          for (let i = 0; i < list.length; i += 100) {
            const chunk = list.slice(i, i + 100);
            await env.DB.batch(
              chunk.map((r) => env.DB.prepare('DELETE FROM price_history_v2 WHERE asset_id=? AND t=?').bind(r.asset_id, r.t))
            );
          }
        }
      }
    ];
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
