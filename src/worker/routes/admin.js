// Admin panel routes (/api/admin/*): overview, migrations, feeds, cache control, users, RBAC, broadcast, settings
import {
  ALL_DOMESTIC_IDS,
  KV_SNAPSHOT_KEY,
  CHART_RANGES as RANGES,
  UNSUPPORTED_WS_STATUS_REASON,
  isWebSocketFeed,
  isSupportedWebSocketFeed,
  formatFeed,
  isTehranMarketOpen
} from '../../shared/market/index.js';
import { fetchNobitexWsSnapshot } from '../../shared/providers/nobitex-ws.js';
import { SPARKS_SNAPSHOT_KEY } from '../../shared/sparks/index.js';
import {
  cleanEmail,
  isEmail,
  okPass,
  getAdminEmails,
  isEmailAdmin,
  hashPassword,
  isSafePublicUrl
} from '../../shared/security/index.js';
import { nowS, rand, json, readJson, HttpError, clientIp } from '../http.js';
import {
  isSchemaMigrationsEnsured,
  ensureDatabaseMigrations,
  getDatabaseMigrationStatus,
  ensureAdminRolesTable
} from '../db/migrations.js';
import { rateLimit } from '../db/rate-limit.js';
import {
  hasPricesKv,
  getAdminSettingsObj,
  saveAdminSettingsObj,
  getSystemFeeds,
  saveSystemFeeds,
  clearSystemFeedsCache,
  getCachedBroadcast,
  setCachedBroadcast,
  saveBroadcastMessage,
  getAdminStatsCache,
  setAdminStatsCache,
  invalidateAdminStatsCache,
  recordKvPut,
  recordKvDelete
} from '../services/settings.js';
import { resetDynamicIconsState } from '../services/icons.js';
import { transferUserAssetsSafely } from '../services/user-data.js';
import {
  requireAdmin,
  requirePrimaryAdmin,
  getResolvedPrimaryAdminEmail,
  getSecondaryAdmins,
  resolveAdminStatus,
  invalidateAdminRoleCache,
  evictUserSessionCache,
  revokeUserSessions,
  getSuspendedUsers,
  updateSuspendedUsersCache,
  isUserSuspended,
  sessionCookie
} from '../auth/session.js';
import { resetD1HistoryState } from '../market/d1-history.js';
import {
  PRICES_EDGE_CACHE_KEY,
  SPARKS_EDGE_CACHE_KEY,
  CACHE_VERSION_KEY,
  getIsolateCacheVersion,
  syncIsolateCacheVersion,
  readCacheVersion,
  hasPriceCoordinator,
  getPriceCoordinatorStub,
  getIsolatePricesSnapshot,
  invalidatePricesCacheForFeeds,
  clearSnapshotsState
} from '../market/snapshots.js';
import { resetRefreshState } from '../market/refresh.js';
import { clearHistoryCaches, HISTORY_BUNDLE_KEY } from '../market/history.js';
import { runCron } from '../cron/scheduled.js';
import { handleAdminCatalogRoute } from './admin-catalog.js';

export async function handleAdminRoute(req, env, url, ctx, user) {
  const p = url.pathname;
  const m = req.method;

  await rateLimit(env, 'admin:' + clientIp(req), 60, 60);
  requireAdmin(user);
  if (env.DB && !isSchemaMigrationsEnsured() && p !== '/api/admin/migrations/run') {
    try {
      await ensureDatabaseMigrations(env);
    } catch {}
  }

  if (p === '/api/admin/overview' && m === 'GET') {
    const now = nowS();
    let totalUsers = 0;
    let activeUsers = 0;
    let trackedHoldings = 0;
    let totalAlerts = 0;
    const cachedStats = getAdminStatsCache(env.DB, now);
    if (cachedStats) {
      ({ totalUsers, activeUsers, trackedHoldings, totalAlerts } = cachedStats);
    } else if (env.DB) {
      try {
        const susp = await getSuspendedUsers(env, true);
        let batchRes;
        try {
          batchRes = await env.DB.batch([
            env.DB.prepare('SELECT COUNT(*) AS c FROM users'),
            env.DB.prepare('SELECT COUNT(*) AS c FROM alerts'),
            env.DB.prepare("SELECT COALESCE(SUM(CASE WHEN json_valid(holdings) AND json_type(holdings)='array' THEN json_array_length(holdings) ELSE 0 END), 0) AS c FROM user_data")
          ]);
          if (batchRes?.[0]?.results) {
            totalUsers = Number(batchRes[0]?.results?.[0]?.c || 0);
            totalAlerts = Number(batchRes[1]?.results?.[0]?.c || 0);
            trackedHoldings = Number(batchRes[2]?.results?.[0]?.c || 0);
          } else {
            const uRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first();
            const aRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM alerts').first();
            const hRes = await env.DB.prepare('SELECT holdings FROM user_data').all();
            totalUsers = Number(uRow?.c || 0);
            totalAlerts = Number(aRow?.c || 0);
            for (const r of hRes?.results || []) {
              try {
                trackedHoldings += JSON.parse(r.holdings || '[]').length;
              } catch {}
            }
          }
        } catch {
          const uRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first();
          const aRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM alerts').first();
          const hRes = await env.DB.prepare('SELECT holdings FROM user_data').all();
          totalUsers = Number(uRow?.c || 0);
          totalAlerts = Number(aRow?.c || 0);
          for (const r of hRes?.results || []) {
            try {
              trackedHoldings += JSON.parse(r.holdings || '[]').length;
            } catch {}
          }
        }
        const primOverview = await getResolvedPrimaryAdminEmail(env);
        const secAdminsOverview = await getSecondaryAdmins(env);
        const minAdminUsers = (primOverview ? 1 : 0) + (secAdminsOverview?.byEmail?.size || 0);
        totalUsers = Math.max(totalUsers, getAdminEmails(env).length || 0, minAdminUsers);
        activeUsers = Math.max(0, totalUsers - susp.size);
        setAdminStatsCache({ totalUsers, activeUsers, trackedHoldings, totalAlerts, db: env.DB }, now);
      } catch (e) {
        if (e instanceof HttpError) throw e;
        console.error('admin overview db err:', e?.message);
        throw new HttpError(503, 'خطا در دریافت آمار سیستم از دیتابیس.');
      }
    }
    let bMsg = '';
    const cachedBroadcast = getCachedBroadcast(now);
    if (cachedBroadcast) {
      bMsg = cachedBroadcast.msg || '';
    } else {
      let loadedBroadcast = false;
      if (hasPricesKv(env)) {
        try {
          const kvVal = await env.PRICES_KV.get('broadcast:v1', { type: 'json', cacheTtl: 600 });
          if (kvVal && typeof kvVal.message === 'string') {
            bMsg = kvVal.message;
            loadedBroadcast = true;
          }
        } catch {}
      }
      if (!loadedBroadcast && env.DB) {
        try {
          const r = await env.DB.prepare("SELECT v FROM kv WHERE k='broadcast'").first();
          if (r && r.v) bMsg = JSON.parse(r.v).message || '';
          loadedBroadcast = true;
        } catch {}
      }
      if (loadedBroadcast) {
        setCachedBroadcast(bMsg, now);
      }
    }
    const sysFeeds = await getSystemFeeds(env, true);
    const curPrices = getIsolatePricesSnapshot();
    const curItems = curPrices?.items || {};
    const totalCrypto = Object.values(curItems).filter((i) => i.crypto).length;
    const totalDomestic = Object.values(curItems).filter((i) => i.kind === 'domestic').length;
    return json({
      ok: true,
      system: {
        database: !!env.DB,
        kv: hasPricesKv(env) ? 'bound' : 'unbound_optional',
        google: !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
        email: !!((env.MAIL_WEBHOOK_URL && env.MAIL_WEBHOOK_SECRET) || env.RESEND_API_KEY || env.EMAIL),
        marketOpen: isTehranMarketOpen(now)
      },
      stats: {
        totalUsers,
        activeUsers,
        trackedHoldings,
        totalAlerts,
        uptimeSeconds: null,
        memoryMb: null,
        totalMarkets: Object.keys(curItems).length,
        totalCrypto,
        totalDomestic,
        lastSyncTime: curPrices?.updatedAt ? new Date(curPrices.updatedAt * 1000).toLocaleTimeString('fa-IR') : '—'
      },
      feeds: [...sysFeeds].sort((a, b) => (a.priority || 0) - (b.priority || 0)).map(formatFeed),
      broadcast: bMsg
    });
  }

  if (p === '/api/admin/migrations' && m === 'GET') {
    const status = await getDatabaseMigrationStatus(env);
    return json(status);
  }

  if (p === '/api/admin/migrations/run' && m === 'POST') {
    requirePrimaryAdmin(user);
    const runResult = await ensureDatabaseMigrations(env, { force: true });
    const status = await getDatabaseMigrationStatus(env);
    const overallOk = Boolean(runResult.ok && status.healthy);
    return json({ ok: overallOk, runResult, status }, overallOk ? 200 : 500);
  }

  if (p === '/api/admin/refresh-prices' && m === 'POST') {
    let result = null;
    try {
      result = await runCron(env, { source: 'admin' });
    } catch (err) {
      console.error('admin refresh prices err:', err?.message);
    }
    const curPrices = getIsolatePricesSnapshot();
    return json({
      ok: true,
      snapshotId: result?.snapshotId || curPrices?.snapshotId || null,
      snapshotSeq: result?.snapshotSeq || curPrices?.snapshotSeq || 0
    });
  }

  if (p === '/api/admin/clear-cache' && m === 'POST') {
    const now = nowS();
    const prevCacheVer = Math.max(getIsolateCacheVersion(), await readCacheVersion(env, { force: true }));
    let nextCacheVer = prevCacheVer + 1;

    clearSnapshotsState();
    resetRefreshState();
    resetD1HistoryState();
    clearHistoryCaches();
    resetDynamicIconsState();
    clearSystemFeedsCache();
    syncIsolateCacheVersion(nextCacheVer, now);

    const details = {
      coordinator: { attempted: false, ok: true, deletedCount: 0, error: null },
      edgeCache: { attempted: 0, deleted: 0, failed: 0, errors: [] },
      kv: {
        attempted: 0,
        deleted: 0,
        failed: 0,
        versionPutOk: true,
        invalidatedByVersion: false,
        errors: []
      },
      d1: { attempted: false, ok: true, error: null }
    };

    // ۱. پاک‌سازی و افزایش نسخه کش در Durable Object (۱ درخواست داخلی)
    if (hasPriceCoordinator(env)) {
      details.coordinator.attempted = true;
      try {
        const stub = getPriceCoordinatorStub(env);
        const doRes = await stub.fetch(
          new Request('https://price-coordinator.internal/clear', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ minCacheVersion: nextCacheVer })
          })
        );
        const doBody = doRes ? await doRes.json().catch(() => null) : null;
        if (!doRes || !doRes.ok || doBody?.ok === false) {
          details.coordinator.ok = false;
          details.coordinator.error = doBody?.error || `do_clear_status_${doRes?.status || 0}`;
        } else {
          details.coordinator.deletedCount = Number(doBody?.deletedCount || 0);
          if (Number(doBody?.cacheVersion) > nextCacheVer) {
            nextCacheVer = Math.floor(Number(doBody.cacheVersion));
            syncIsolateCacheVersion(nextCacheVer, now);
          }
        }
      } catch (e) {
        details.coordinator.ok = false;
        details.coordinator.error = e?.message || 'do_clear_exception';
      }
    }

    // ۲. پاک‌سازی فقط ۲ کلید ثابت Edge Cache (قیمت‌ها و اسپارک‌ها)؛ تمام کلیدهای تاریخچه با تغییر cacheVersion فوراً بی‌اعتبار می‌شوند
    if (typeof caches !== 'undefined' && caches.default) {
      const edgeKeys = [PRICES_EDGE_CACHE_KEY, SPARKS_EDGE_CACHE_KEY];
      details.edgeCache.attempted = edgeKeys.length;
      const edgeResults = await Promise.allSettled(edgeKeys.map((k) => caches.default.delete(k)));
      for (let i = 0; i < edgeResults.length; i++) {
        if (edgeResults[i].status === 'rejected') {
          details.edgeCache.failed++;
          details.edgeCache.errors.push({
            key: edgeKeys[i],
            error: edgeResults[i].reason?.message || 'edge_delete_failed'
          });
        } else {
          details.edgeCache.deleted++;
        }
      }
    }

    // ۳. افزایش نسخه کش در KV (ابطال O(1) تمام hist_cache:v1:*) + حذف محدود و امن کلیدهای اصلی (حداکثر <= ۲۵ عملیات در کل)
    if (hasPricesKv(env)) {
      if (typeof env.PRICES_KV.put === 'function') {
        try {
          await env.PRICES_KV.put(CACHE_VERSION_KEY, JSON.stringify({ v: nextCacheVer, updatedAt: now }));
          recordKvPut('cacheVersion');
          details.kv.versionPutOk = true;
          details.kv.invalidatedByVersion = true;
        } catch (e) {
          details.kv.versionPutOk = false;
          details.kv.failed++;
          details.kv.errors.push({ key: CACHE_VERSION_KEY, error: e?.message || 'kv_version_put_failed' });
        }
      }

      if (typeof env.PRICES_KV.delete === 'function') {
        const canonicalKeys = [KV_SNAPSHOT_KEY, SPARKS_SNAPSHOT_KEY, HISTORY_BUNDLE_KEY];
        const histKeysToDelete = new Set();
        const MAX_KV_HIST_DELETES = 20;

        if (typeof env.PRICES_KV.list === 'function') {
          try {
            const listed = await env.PRICES_KV.list({ prefix: 'hist_cache:', limit: MAX_KV_HIST_DELETES });
            for (const entry of listed?.keys || []) {
              if (entry?.name && histKeysToDelete.size < MAX_KV_HIST_DELETES) {
                histKeysToDelete.add(entry.name);
              }
            }
          } catch (e) {
            details.kv.errors.push({ key: 'hist_cache:*', error: e?.message || 'kv_list_failed' });
          }
        }
        // همیشه کلیدهای legacy تتر و پرمصرف‌ترین کلیدها را در سقف مجاز قرار بده تا محیط‌های بدون KV.list نیز پاک شوند
        for (const r of Object.keys(RANGES)) {
          if (histKeysToDelete.size < MAX_KV_HIST_DELETES) histKeysToDelete.add(`hist_cache:usdt:${r}`);
        }
        for (const hid of ['btc', 'eth', 'usdt', 'usd']) {
          if (histKeysToDelete.size < MAX_KV_HIST_DELETES) histKeysToDelete.add(`hist_cache:v1:${hid}:1D`);
        }

        const kvDeleteList = [...canonicalKeys, ...Array.from(histKeysToDelete)];
        details.kv.attempted = kvDeleteList.length;
        const kvResults = await Promise.allSettled(kvDeleteList.map((k) => env.PRICES_KV.delete(k)));
        for (let i = 0; i < kvResults.length; i++) {
          if (kvResults[i].status === 'rejected') {
            details.kv.failed++;
            details.kv.errors.push({
              key: kvDeleteList[i],
              error: kvResults[i].reason?.message || 'kv_delete_failed'
            });
          } else {
            details.kv.deleted++;
            recordKvDelete('adminClear');
          }
        }
      }
    }

    // ۴. پاک‌سازی جدول kv در D1 و ذخیره نسخه جدید کش
    if (env.DB) {
      details.d1.attempted = true;
      try {
        await env.DB
          .prepare("DELETE FROM kv WHERE k IN ('prices','prices_checked', ?, ?, ?) OR k LIKE 'hist_cache:%'")
          .bind(KV_SNAPSHOT_KEY, SPARKS_SNAPSHOT_KEY, HISTORY_BUNDLE_KEY)
          .run();
        await env.DB
          .prepare('INSERT OR REPLACE INTO kv (k, v, updated_at) VALUES (?, ?, ?)')
          .bind(CACHE_VERSION_KEY, JSON.stringify({ v: nextCacheVer, updatedAt: now }), now)
          .run();
      } catch (e) {
        details.d1.ok = false;
        details.d1.error = e?.message || 'd1_clear_failed';
      }
    }

    const partialFailure = Boolean(
      !details.coordinator.ok ||
      details.edgeCache.failed > 0 ||
      !details.kv.versionPutOk ||
      details.kv.failed > 0 ||
      !details.d1.ok
    );

    if (partialFailure) {
      return json(
        {
          ok: false,
          partialFailure: true,
          error: 'پاک‌سازی کش با خطای جزئی مواجه شد.',
          cacheVersion: nextCacheVer,
          invalidationStrategy: 'versioned_plus_bounded_delete',
          details
        },
        500
      );
    }

    return json({
      ok: true,
      partialFailure: false,
      cacheVersion: nextCacheVer,
      invalidationStrategy: 'versioned_plus_bounded_delete',
      details
    });
  }

  if (p === '/api/admin/feeds' && m === 'GET') {
    const feeds = await getSystemFeeds(env, true);
    const sorted = [...feeds].sort((a, b) => (a.priority || 0) - (b.priority || 0)).map(formatFeed);
    return json({ ok: true, feeds: sorted });
  }

  if (p.startsWith('/api/admin/feeds/') && p.endsWith('/test') && m === 'POST') {
    const id = decodeURIComponent(p.split('/')[4] || '');
    const feeds = await getSystemFeeds(env, true);
    const f = feeds.find((x) => x.id === id);
    if (!f) return json({ ok: false, error: 'فید یافت نشد.' }, 404);
    if (isSupportedWebSocketFeed(f)) {
      const wsStart = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
      const wsRes = await fetchNobitexWsSnapshot({ wsUrl: f.url || undefined, timeoutMs: 4500 });
      const wsEnd = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
      const wsPing = Math.max(1, Math.round(wsEnd - wsStart));
      if (wsRes.ok) {
        f.pingMs = wsPing;
        await saveSystemFeeds(env, feeds);
      }
      return json({
        ok: Boolean(wsRes.ok),
        protocol: 'wss',
        pingMs: wsPing,
        timerLimited: false,
        httpStatus: wsRes.ok ? 101 : 0,
        ...(wsRes.ok ? { sample: { price: wsRes.price, currency: 'IRT', channel: wsRes.channel } } : { error: wsRes.error })
      });
    }
    if (isWebSocketFeed(f)) {
      f.status = 'inactive';
      f.pingMs = null;
      f.supported = false;
      f.reliability = 'غیرفعال';
      f.statusReason = UNSUPPORTED_WS_STATUS_REASON;
      await saveSystemFeeds(env, feeds);
      return json({
        ok: false,
        unsupported: true,
        pingMs: null,
        timerLimited: false,
        httpStatus: 0,
        error: UNSUPPORTED_WS_STATUS_REASON
      });
    }
    const getNowMs = () =>
      typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
    const start = getNowMs();
    let ok = false;
    let httpStatus = 0;
    const pingUrlSafe = async (targetUrl) => {
      let cur = targetUrl;
      for (let hop = 0; hop < 4; hop++) {
        if (!isSafePublicUrl(cur)) return { ok: false, status: 0 };
        const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const tid = ctrl ? setTimeout(() => ctrl.abort(), 5000) : 0;
        try {
          const resp = await fetch(cur, {
            method: 'GET',
            cf: { cacheTtl: 0, cacheEverything: false },
            headers: {
              'cache-control': 'no-cache',
              pragma: 'no-cache',
              'user-agent': 'Mozilla/5.0 (compatible; Darayi/1.0)',
              accept: 'application/json, text/plain, text/html;q=0.9, */*;q=0.8'
            },
            ...(ctrl ? { signal: ctrl.signal } : {}),
            redirect: 'manual'
          });
          if (resp.status >= 300 && resp.status < 400) {
            const loc = resp.headers.get('location');
            try {
              await resp.body?.cancel?.();
            } catch {}
            if (!loc) return { ok: false, status: resp.status };
            cur = new URL(loc, cur).href;
            continue;
          }
          const status = resp.status;
          const isOk = resp.ok;
          try {
            const reader = resp.body?.getReader?.();
            if (reader) {
              await reader.read();
              await reader.cancel().catch(() => {});
            }
          } catch {}
          return { ok: isOk, status };
        } finally {
          if (tid) clearTimeout(tid);
        }
      }
      return { ok: false, status: 0 };
    };
    if (f.url && f.url.startsWith('https://') && isSafePublicUrl(f.url)) {
      try {
        const r = await pingUrlSafe(f.url);
        ok = r.ok;
        httpStatus = r.status;
      } catch {
        ok = false;
        httpStatus = 0;
      }
    }
    const rawElapsed = Math.round(getNowMs() - start);
    const timerLimited = rawElapsed <= 0;
    const measuredPing = rawElapsed > 0 ? rawElapsed : null;
    if (measuredPing !== null) {
      f.pingMs = measuredPing;
      await saveSystemFeeds(env, feeds);
    }
    return json({ ok, pingMs: measuredPing, timerLimited, httpStatus });
  }

  if (p.startsWith('/api/admin/feeds/') && p.endsWith('/toggle') && m === 'POST') {
    const id = decodeURIComponent(p.split('/')[4] || '');
    const feeds = await getSystemFeeds(env, true);
    const f = feeds.find((x) => x.id === id);
    if (f) {
      if (isWebSocketFeed(f)) {
        throw new HttpError(400, UNSUPPORTED_WS_STATUS_REASON);
      }
      f.status = f.status === 'active' ? 'inactive' : 'active';
      const saved = await saveSystemFeeds(env, feeds);
      await invalidatePricesCacheForFeeds(env, ctx);
      return json({ ok: true, feed: formatFeed(f), feeds: saved.map(formatFeed) });
    }
    return json({ ok: false, error: 'Feed not found' }, 404);
  }

  if (p.startsWith('/api/admin/feeds/') && p.endsWith('/move-up') && m === 'POST') {
    const id = decodeURIComponent(p.split('/')[4] || '');
    const feeds = [...(await getSystemFeeds(env, true))].sort((a, b) => (a.priority || 0) - (b.priority || 0));
    const idx = feeds.findIndex((x) => x.id === id);
    if (idx > 0) {
      [feeds[idx - 1], feeds[idx]] = [feeds[idx], feeds[idx - 1]];
      feeds.forEach((item, i) => {
        item.priority = i + 1;
      });
      const saved = await saveSystemFeeds(env, feeds);
      await invalidatePricesCacheForFeeds(env, ctx);
      return json({ ok: true, feeds: saved.map(formatFeed) });
    }
    return json({ ok: true, feeds: feeds.map(formatFeed) });
  }

  if (p.startsWith('/api/admin/feeds/') && p.endsWith('/move-down') && m === 'POST') {
    const id = decodeURIComponent(p.split('/')[4] || '');
    const feeds = [...(await getSystemFeeds(env, true))].sort((a, b) => (a.priority || 0) - (b.priority || 0));
    const idx = feeds.findIndex((x) => x.id === id);
    if (idx !== -1 && idx < feeds.length - 1) {
      [feeds[idx], feeds[idx + 1]] = [feeds[idx + 1], feeds[idx]];
      feeds.forEach((item, i) => {
        item.priority = i + 1;
      });
      const saved = await saveSystemFeeds(env, feeds);
      await invalidatePricesCacheForFeeds(env, ctx);
      return json({ ok: true, feeds: saved.map(formatFeed) });
    }
    return json({ ok: true, feeds: feeds.map(formatFeed) });
  }

  if (p.startsWith('/api/admin/feeds/') && m === 'DELETE') {
    const id = decodeURIComponent(p.split('/')[4] || '');
    let feeds = await getSystemFeeds(env, true);
    feeds = feeds.filter((x) => x.id !== id);
    const saved = await saveSystemFeeds(env, feeds);
    await invalidatePricesCacheForFeeds(env, ctx);
    return json({ ok: true, feeds: saved.map(formatFeed) });
  }

  if (p === '/api/admin/feeds/add' && m === 'POST') {
    const b = await readJson(req);
    const feedName = String(b.name || '').trim().slice(0, 80);
    const feedUrl = String(b.url || '').trim().slice(0, 300);
    const feedProto = b.type || b.protocol;
    if (!feedName || !feedUrl) throw new HttpError(400, 'نام و آدرس ایندپوینت الزامی است.');
    if (!isSafePublicUrl(feedUrl)) {
      throw new HttpError(400, 'فقط آدرس‌های عمومی و امن (https:// روی پورت استاندارد) مجاز هستند.');
    }
    if (isWebSocketFeed({ url: feedUrl, type: feedProto })) {
      throw new HttpError(400, 'اتصال WebSocket در نسخه فعلی پشتیبانی نمی‌شود؛ لطفاً یک آدرس https:// معتبر وارد کنید.');
    }
    const feeds = await getSystemFeeds(env, true);
    if (feeds.length >= 30) throw new HttpError(400, 'حداکثر تعداد مجاز فیدها تکمیل شده است.');
    const maxPriority = feeds.reduce((max, f) => Math.max(max, f.priority || 0), 0);
    const newFeed = {
      id: 'f_' + nowS(),
      name: feedName,
      url: feedUrl,
      type: ['crypto', 'domestic', 'tether'].includes(feedProto) ? feedProto : 'crypto',
      status: 'active',
      pingMs: 0,
      reliability: '100%',
      priority: maxPriority + 1,
      custom: true
    };
    feeds.push(newFeed);
    const saved = await saveSystemFeeds(env, feeds);
    return json({ ok: true, feed: formatFeed(newFeed), feeds: saved.map(formatFeed) });
  }

  if (p === '/api/admin/users' && m === 'GET') {
    if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
    let usersList = [];
    const suspendedSet = await getSuspendedUsers(env, true);
    const secAdmins = await getSecondaryAdmins(env, true);
    const primaryAdm = await getResolvedPrimaryAdminEmail(env, true);
    try {
      let rows;
      try {
        rows = await env.DB
          .prepare("SELECT u.id, u.email, u.name, u.created_at, (SELECT COUNT(*) FROM alerts a WHERE a.user_id = u.id) AS alertCount, (SELECT CASE WHEN json_valid(ud.holdings) AND json_type(ud.holdings)='array' THEN json_array_length(ud.holdings) ELSE 0 END FROM user_data ud WHERE ud.user_id = u.id) AS holdingsCount FROM users u ORDER BY u.created_at DESC LIMIT 100")
          .all();
      } catch {
        rows = await env.DB
          .prepare('SELECT u.id, u.email, u.name, u.created_at, (SELECT COUNT(*) FROM alerts a WHERE a.user_id = u.id) AS alertCount, (SELECT holdings FROM user_data ud WHERE ud.user_id = u.id) AS rawHoldings FROM users u ORDER BY u.created_at DESC LIMIT 100')
          .all();
      }
      if (rows && rows.results) {
        usersList = rows.results.map((r) => {
          let hCount = Number(r.holdingsCount);
          if (!Number.isFinite(hCount)) {
            hCount = 0;
            try {
              hCount = JSON.parse(r.rawHoldings || '[]').length;
            } catch {}
          }
          const emLower = cleanEmail(r.email);
          const idLower = String(r.id || '').toLowerCase();
          const isPrimary = Boolean(primaryAdm && emLower === primaryAdm);
          const isDbSecAdm = !isPrimary && Boolean(secAdmins.byEmail.has(emLower) || secAdmins.byId.has(idLower));
          const isAdm = isPrimary || isDbSecAdm;
          const isSusp = !isPrimary && (suspendedSet.has(idLower) || suspendedSet.has(emLower));
          return {
            id: r.id,
            email: r.email,
            name: r.name || r.email.split('@')[0],
            role: isAdm ? 'admin' : 'user',
            isPrimaryAdmin: isPrimary,
            adminTier: isAdm ? (isPrimary ? 'primary' : 'secondary') : null,
            envPinned: isPrimary,
            status: isSusp ? 'suspended' : 'active',
            holdingsCount: hCount,
            alertsCount: Number(r.alertCount || 0),
            lastLogin: isSusp ? 'مسدود' : 'فعال'
          };
        });
      }
    } catch (e) {
      console.error('admin users list err:', e?.message);
      throw new HttpError(503, 'خطا در دریافت فهرست کاربران از دیتابیس.');
    }
    const listedEmails = new Set(usersList.map((u) => cleanEmail(u.email)));
    for (const [secEm, secEntry] of secAdmins.byEmail.entries()) {
      if (!secEm || listedEmails.has(secEm) || (primaryAdm && secEm === primaryAdm)) continue;
      listedEmails.add(secEm);
      const isSusp =
        suspendedSet.has(secEm) || (secEntry.userId && suspendedSet.has(String(secEntry.userId).toLowerCase()));
      usersList.push({
        id: secEntry.userId || `adm_${secEm}`,
        email: secEm,
        name: secEm.split('@')[0],
        role: 'admin',
        isPrimaryAdmin: false,
        adminTier: 'secondary',
        envPinned: false,
        status: isSusp ? 'suspended' : 'active',
        holdingsCount: 0,
        alertsCount: 0,
        lastLogin: isSusp ? 'مسدود' : 'انتخاب‌شده در پنل'
      });
    }
    if (primaryAdm && !listedEmails.has(primaryAdm)) {
      usersList.unshift({
        id: 'admin_root',
        email: primaryAdm,
        name: 'مدیر کل دارایی',
        role: 'admin',
        isPrimaryAdmin: true,
        adminTier: 'primary',
        envPinned: true,
        status: 'active',
        holdingsCount: 0,
        alertsCount: 0,
        lastLogin: 'هم‌اکنون'
      });
    }
    return json({ ok: true, users: usersList });
  }

  if (p === '/api/admin/users/add' && m === 'POST') {
    if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
    const b = await readJson(req);
    const email = cleanEmail(b.email);
    const name = String(b.name || '').trim().slice(0, 40);
    if (!isEmail(email)) throw new HttpError(400, 'ایمیل معتبر نیست.');
    const requestedAdmin = b.role === 'admin';
    if (requestedAdmin && !user.isPrimaryAdmin) {
      throw new HttpError(403, 'فقط مدیر اصلی سیستم می‌تواند ادمین جدید در داشبورد انتخاب کند.');
    }
    const pass = String(b.password || '').trim();
    if (!requestedAdmin && !okPass(pass)) {
      throw new HttpError(400, 'رمز عبور باید حداقل ۸ کاراکتر باشد.');
    }
    if (pass && !okPass(pass)) {
      throw new HttpError(400, 'در صورت وارد کردن رمز عبور، طول آن باید حداقل ۸ کاراکتر باشد.');
    }
    if (pass && cleanEmail(pass) === email) {
      throw new HttpError(400, 'رمز عبور نمی‌تواند برابر با ایمیل باشد.');
    }
    const existing = await env.DB.prepare('SELECT id, email, name, password_hash FROM users WHERE email=?').bind(email).first();
    if (existing && !requestedAdmin) {
      throw new HttpError(409, 'این ایمیل قبلاً ثبت شده است.');
    }
    const id = existing?.id || rand(12);
    const finalName = name || existing?.name || email.split('@')[0];
    const passHash = pass ? await hashPassword(pass, env) : existing?.password_hash || null;
    if (existing) {
      await env.DB.prepare('UPDATE users SET name=?, password_hash=? WHERE id=?').bind(finalName, passHash, id).run();
    } else {
      await env.DB
        .prepare('INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?)')
        .bind(id, email, finalName, passHash, nowS())
        .run();
    }
    const primaryAdm = await getResolvedPrimaryAdminEmail(env, true);
    if (requestedAdmin && email !== primaryAdm) {
      await ensureAdminRolesTable(env);
      await env.DB
        .prepare(
          "INSERT INTO admin_roles(user_id,email,role,granted_by,created_at) VALUES(?,?,'secondary_admin',?,?) ON CONFLICT(user_id) DO UPDATE SET email=excluded.email, role='secondary_admin', granted_by=excluded.granted_by"
        )
        .bind(id, email, cleanEmail(user.email), nowS())
        .run();
      invalidateAdminRoleCache();
      evictUserSessionCache(id, email);
    }
    invalidateAdminStatsCache();
    const admStatus = await resolveAdminStatus(env, id, email, true);
    return json({
      ok: true,
      user: {
        id,
        email,
        name: finalName,
        role: admStatus.role,
        isPrimaryAdmin: admStatus.isPrimaryAdmin,
        adminTier: admStatus.adminTier,
        envPinned: admStatus.envPinned,
        status: 'active'
      }
    });
  }

  if (p === '/api/admin/users/transfer-assets' && m === 'POST') {
    requirePrimaryAdmin(user);
    const b = await readJson(req);
    const result = await transferUserAssetsSafely(env, {
      source: b.source,
      target: b.target,
      dryRun: Boolean(b.dryRun),
      actorEmail: user.email
    });
    return json(result);
  }

  if (p.startsWith('/api/admin/users/') && p.endsWith('/role') && m === 'POST') {
    requirePrimaryAdmin(user);
    if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
    const rawTarget = decodeURIComponent(p.split('/')[4] || '').trim();
    const lowerParam = rawTarget.toLowerCase();
    if (!lowerParam) throw new HttpError(400, 'شناسه کاربر نامعتبر است.');
    const b = await readJson(req);
    const nextRole = b.role === 'admin' ? 'admin' : b.role === 'user' ? 'user' : '';
    if (!nextRole) throw new HttpError(400, 'نقش درخواستی نامعتبر است.');

    await ensureAdminRolesTable(env);
    let targetUser = null;
    try {
      targetUser = await env.DB
        .prepare('SELECT id, email, name FROM users WHERE LOWER(id)=? OR LOWER(email)=? LIMIT 1')
        .bind(lowerParam, lowerParam)
        .first();
    } catch (err) {
      console.error('admin role lookup D1 err:', err?.message);
      throw new HttpError(503, 'خطا در بررسی حساب کاربر در دیتابیس.');
    }
    if (!targetUser) {
      const roleRow = await env.DB
        .prepare('SELECT user_id, email FROM admin_roles WHERE LOWER(user_id)=? OR LOWER(email)=? LIMIT 1')
        .bind(lowerParam, lowerParam)
        .first();
      if (roleRow) {
        targetUser = { id: roleRow.user_id, email: roleRow.email, name: String(roleRow.email || '').split('@')[0] };
      } else if (nextRole === 'admin' && isEmail(lowerParam)) {
        const newId = rand(12);
        const defaultName = lowerParam.split('@')[0];
        await env.DB
          .prepare('INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?)')
          .bind(newId, lowerParam, defaultName, null, nowS())
          .run();
        targetUser = { id: newId, email: lowerParam, name: defaultName };
      }
    }
    if (!targetUser) throw new HttpError(404, 'کاربر مورد نظر در دیتابیس یافت نشد.');

    const targetIdLower = String(targetUser.id || '').toLowerCase();
    const targetEmailLower = cleanEmail(targetUser.email || '');
    const primaryAdm = await getResolvedPrimaryAdminEmail(env, true);

    if (
      (primaryAdm && targetEmailLower === primaryAdm) ||
      targetIdLower === 'admin_root' ||
      targetIdLower === String(user.id || '').toLowerCase()
    ) {
      throw new HttpError(400, 'نقش مدیر اصلی سیستم قابل تغییر نیست.');
    }
    if (nextRole === 'admin' && (await isUserSuspended(env, targetUser.id, targetEmailLower, true))) {
      throw new HttpError(400, 'امکان ارتقای کاربر مسدود وجود ندارد؛ ابتدا حساب را فعال کنید.');
    }

    if (nextRole === 'admin') {
      await env.DB
        .prepare(
          "INSERT INTO admin_roles(user_id,email,role,granted_by,created_at) VALUES(?,?,'secondary_admin',?,?) ON CONFLICT(user_id) DO UPDATE SET email=excluded.email, role='secondary_admin', granted_by=excluded.granted_by"
        )
        .bind(targetUser.id, targetEmailLower, cleanEmail(user.email), nowS())
        .run();
    } else {
      await env.DB
        .prepare('DELETE FROM admin_roles WHERE LOWER(user_id)=? OR LOWER(email)=?')
        .bind(targetIdLower, targetEmailLower)
        .run();
    }
    invalidateAdminRoleCache();
    evictUserSessionCache(targetUser.id, targetEmailLower);
    const admStatus = await resolveAdminStatus(env, targetUser.id, targetEmailLower, true);
    return json({
      ok: true,
      user: {
        id: targetUser.id,
        email: targetUser.email,
        name: targetUser.name || targetEmailLower.split('@')[0],
        role: admStatus.role,
        isPrimaryAdmin: admStatus.isPrimaryAdmin,
        adminTier: admStatus.adminTier,
        envPinned: admStatus.envPinned
      }
    });
  }

  if (p === '/api/admin/password' && m === 'POST') {
    if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
    const b = await readJson(req);
    const newPass = String(b.newPassword || b.password || '').trim();
    const targetEmail = cleanEmail(user.email);
    if (!targetEmail || !user.isAdmin) throw new HttpError(403, 'دسترسی فقط برای مدیر کل دارایی مجاز است.');
    if (!okPass(newPass)) throw new HttpError(400, 'رمز عبور جدید باید حداقل ۸ کاراکتر باشد.');
    if (cleanEmail(newPass) === targetEmail) throw new HttpError(400, 'رمز عبور مدیر نمی‌تواند برابر با ایمیل باشد.');
    const passHash = await hashPassword(newPass, env);
    const existingAdmin = await env.DB.prepare('SELECT id, name FROM users WHERE email=?').bind(targetEmail).first();
    let adminId = existingAdmin?.id;
    const primaryAdm = await getResolvedPrimaryAdminEmail(env, true);
    if (!adminId) {
      if (targetEmail === primaryAdm) {
        const rootOwner = await env.DB.prepare("SELECT email FROM users WHERE id='admin_root' LIMIT 1").first();
        adminId = !rootOwner || cleanEmail(rootOwner.email) === targetEmail ? 'admin_root' : rand(12);
      } else {
        adminId = rand(12);
      }
    }
    const adminName = existingAdmin?.name || user.name || (targetEmail === primaryAdm ? 'مدیر کل دارایی' : targetEmail.split('@')[0]);
    await env.DB.batch([
      env.DB
        .prepare('INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?) ON CONFLICT(email) DO UPDATE SET password_hash=excluded.password_hash')
        .bind(adminId, targetEmail, adminName, passHash, nowS()),
      env.DB.prepare('DELETE FROM sessions WHERE user_id IN (?, ?)').bind(adminId, user.id || adminId)
    ]);
    revokeUserSessions([adminId, user.id], targetEmail);
    const sess = await sessionCookie(env, url, adminId, {
      email: targetEmail,
      name: adminName,
      isAdmin: true,
      isPrimaryAdmin: Boolean(user.isPrimaryAdmin),
      adminTier: user.adminTier || (user.isPrimaryAdmin ? 'primary' : 'secondary'),
      role: 'admin'
    });
    return json({ ok: true, token: sess.token }, 200, { 'set-cookie': sess.cookie });
  }

  if (p.startsWith('/api/admin/users/') && p.endsWith('/toggle') && m === 'POST') {
    if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
    const rawTarget = decodeURIComponent(p.split('/')[4] || '').trim();
    const lowerParam = rawTarget.toLowerCase();
    if (!lowerParam) throw new HttpError(400, 'شناسه کاربر نامعتبر است.');
    let targetUser = null;
    try {
      targetUser = await env.DB
        .prepare('SELECT id,email FROM users WHERE LOWER(id)=? OR LOWER(email)=? LIMIT 1')
        .bind(lowerParam, lowerParam)
        .first();
    } catch (err) {
      console.error('admin user toggle lookup D1 err:', err?.message);
      throw new HttpError(503, 'خطا در بررسی حساب کاربر در دیتابیس.');
    }
    const exactId = targetUser?.id || rawTarget;
    const canonicalIdLower = String(exactId).toLowerCase();
    const targetEmailLower = cleanEmail(targetUser?.email || '');
    const primaryAdm = await getResolvedPrimaryAdminEmail(env, true);
    const secAdmins = await getSecondaryAdmins(env, true);
    const targetIsDbSecAdmin = Boolean(
      secAdmins.byId.has(canonicalIdLower) ||
        secAdmins.byId.has(lowerParam) ||
        (targetEmailLower && secAdmins.byEmail.has(targetEmailLower))
    );

    if (
      (canonicalIdLower === 'admin_root' &&
        (!targetEmailLower || targetEmailLower === primaryAdm || isEmailAdmin(env, targetEmailLower))) ||
      (primaryAdm && (targetEmailLower === primaryAdm || lowerParam === primaryAdm)) ||
      isEmailAdmin(env, lowerParam) ||
      (targetEmailLower && isEmailAdmin(env, targetEmailLower)) ||
      canonicalIdLower === String(user.id || '').toLowerCase()
    ) {
      throw new HttpError(400, 'امکان مسدودسازی حساب مدیر کل یا ادمین‌های ثابت وجود ندارد.');
    }
    if (targetIsDbSecAdmin && !user.isPrimaryAdmin) {
      throw new HttpError(403, 'فقط مدیر اصلی سیستم می‌تواند وضعیت ادمین‌های ثانویه را تغییر دهد.');
    }
    const susp = await getSuspendedUsers(env, true);
    const wasSuspended =
      susp.has(canonicalIdLower) || susp.has(lowerParam) || (targetEmailLower && susp.has(targetEmailLower));
    let newStatus = 'active';
    if (wasSuspended) {
      susp.delete(canonicalIdLower);
      susp.delete(lowerParam);
      if (targetEmailLower) susp.delete(targetEmailLower);
      newStatus = 'active';
    } else {
      susp.delete(lowerParam);
      if (targetEmailLower) susp.delete(targetEmailLower);
      susp.add(canonicalIdLower);
      newStatus = 'suspended';
      await env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(exactId).run();
      revokeUserSessions([canonicalIdLower, lowerParam], targetEmailLower);
    }
    updateSuspendedUsersCache(susp, nowS());
    invalidateAdminStatsCache();
    await env.DB
      .prepare("INSERT INTO kv(k,v,updated_at) VALUES('suspended_users',?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_at=excluded.updated_at")
      .bind(JSON.stringify([...susp]), nowS())
      .run();
    return json({ ok: true, status: newStatus });
  }

  if (p === '/api/admin/broadcast' && m === 'POST') {
    const b = await readJson(req);
    const message = String(b.message || '').trim().slice(0, 500);
    await saveBroadcastMessage(env, message);
    return json({ ok: true, message });
  }

  if (p === '/api/admin/logs' && m === 'GET') {
    return json({ ok: true, logs: [] });
  }

  if (p === '/api/admin/logs/clear' && m === 'POST') {
    return json({ ok: true });
  }

  if (p === '/api/admin/settings' && m === 'GET') {
    const st = await getAdminSettingsObj(env);
    return json({ ok: true, settings: st });
  }

  if (p === '/api/admin/settings' && m === 'POST') {
    const b = await readJson(req);
    const prev = await getAdminSettingsObj(env);
    const nextSettings = {
      maintenance: typeof b.maintenance === 'boolean' ? b.maintenance : !!prev.maintenance,
      baseCurrency: b.baseCurrency === 'rial' ? 'rial' : 'toman',
      pollIntervalSec: Math.min(300, Math.max(5, Number(b.pollIntervalSec) || 15)),
      allowNewRegistrations:
        typeof b.allowNewRegistrations === 'boolean' ? b.allowNewRegistrations : prev.allowNewRegistrations !== false
    };
    const saved = await saveAdminSettingsObj(env, nextSettings);
    return json({ ok: true, settings: saved });
  }

  const catalogRes = await handleAdminCatalogRoute(req, env, url, ctx, user);
  if (catalogRes) return catalogRes;

  return null;
}
