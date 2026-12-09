// Worker settings, D1 kv helpers, system feeds, broadcast, admin stats cache, and active-alerts hint
import { DEFAULT_SYSTEM_FEEDS, normalizeSystemFeeds } from '../../shared/market/index.js';
import { isEmailAdmin } from '../../shared/security/index.js';
import { nowS, HttpError } from '../http.js';

export const EDGE_BROADCAST_URL = 'https://edge.darayi.local/api/broadcast';

let inMemoryAdminSettings = null;
let inMemoryAdminSettingsTime = 0;
let inMemorySystemFeeds = null;
let inMemorySystemFeedsTime = 0;
let inMemoryBroadcast = null;
let inMemoryBroadcastTime = 0;
let inMemoryAdminStats = null;
let inMemoryAdminStatsTime = 0;
let hasActiveAlertsCache = null;
let hasActiveAlertsCacheTime = 0;

function createEmptyKvMetrics() {
  return {
    puts: {
      total: 0,
      pricesSnapshot: 0,
      sparksSnapshot: 0,
      historyBundle: 0,
      historyItem: 0,
      legacyUsdtHistory: 0,
      cacheVersion: 0,
      broadcast: 0,
      backup: 0,
      other: 0
    },
    deletes: {
      total: 0,
      adminClear: 0,
      other: 0
    },
    skipped: {
      total: 0,
      unchanged: 0,
      throttled: 0,
      byCategory: {}
    }
  };
}

// شمارنده‌های محلی فقط برای همین Isolate از زمان شروع (با Cold Start صفر می‌شوند و مجموع کل Cloudflare را نشان نمی‌دهند)
let kvMetrics = createEmptyKvMetrics();
let kvMetricsStartedAt = nowS();

export function recordKvPut(category = 'other') {
  kvMetrics.puts.total += 1;
  const key = Object.prototype.hasOwnProperty.call(kvMetrics.puts, category) ? category : 'other';
  kvMetrics.puts[key] += 1;
}

export function recordKvDelete(category = 'other') {
  kvMetrics.deletes.total += 1;
  const key = Object.prototype.hasOwnProperty.call(kvMetrics.deletes, category) ? category : 'other';
  kvMetrics.deletes[key] += 1;
}

export function recordKvSkip(category = 'other', reason = 'throttled') {
  kvMetrics.skipped.total += 1;
  if (reason === 'unchanged') kvMetrics.skipped.unchanged += 1;
  else kvMetrics.skipped.throttled += 1;
  const cur = kvMetrics.skipped.byCategory[category] || { unchanged: 0, throttled: 0 };
  if (reason === 'unchanged') cur.unchanged += 1;
  else cur.throttled += 1;
  kvMetrics.skipped.byCategory[category] = cur;
}

export function getKvMetrics() {
  return {
    scope: 'isolate_local',
    persistent: false,
    resetsOnColdStart: true,
    globalDailyUsageTracked: false,
    startedAt: kvMetricsStartedAt,
    puts: { ...kvMetrics.puts },
    deletes: { ...kvMetrics.deletes },
    skipped: {
      total: kvMetrics.skipped.total,
      unchanged: kvMetrics.skipped.unchanged,
      throttled: kvMetrics.skipped.throttled,
      byCategory: Object.fromEntries(
        Object.entries(kvMetrics.skipped.byCategory).map(([k, v]) => [k, { ...v }])
      )
    }
  };
}

export function resetKvMetrics() {
  kvMetrics = createEmptyKvMetrics();
  kvMetricsStartedAt = nowS();
}

export const kvGet = async (env, k) =>
  env.DB ? env.DB.prepare('SELECT v,updated_at FROM kv WHERE k=?').bind(k).first() : null;

export const kvPut = async (env, k, v, t) =>
  env.DB
    ? env.DB
        .prepare('INSERT INTO kv(k,v,updated_at) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v,updated_at=excluded.updated_at')
        .bind(k, JSON.stringify(v), t)
        .run()
    : null;

export const hasPricesKv = (env) =>
  Boolean(env && env.PRICES_KV && typeof env.PRICES_KV.get === 'function' && typeof env.PRICES_KV.put === 'function');

export async function getAdminSettingsObj(env) {
  const now = nowS();
  if (inMemoryAdminSettings && now - inMemoryAdminSettingsTime < 300) return inMemoryAdminSettings;
  let st = { maintenance: false, baseCurrency: 'toman', pollIntervalSec: 15, allowNewRegistrations: true };
  if (env && env.DB) {
    try {
      const row = await env.DB.prepare("SELECT v FROM kv WHERE k='admin_settings'").first();
      if (row && row.v) st = { ...st, ...JSON.parse(row.v) };
    } catch {}
  }
  inMemoryAdminSettings = st;
  inMemoryAdminSettingsTime = now;
  return st;
}

export async function saveAdminSettingsObj(env, nextSettings) {
  inMemoryAdminSettings = nextSettings;
  inMemoryAdminSettingsTime = nowS();
  if (env && env.DB) {
    try {
      await env.DB
        .prepare("INSERT INTO kv(k,v,updated_at) VALUES('admin_settings',?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_at=excluded.updated_at")
        .bind(JSON.stringify(inMemoryAdminSettings), nowS())
        .run();
    } catch {}
  }
  return inMemoryAdminSettings;
}

export async function ensureNotMaintenance(env, allowUser = null) {
  if (allowUser && (allowUser.isAdmin || isEmailAdmin(env, allowUser.email))) return;
  const admSt = await getAdminSettingsObj(env);
  if (admSt && admSt.maintenance) {
    throw new HttpError(503, 'سامانه موقتاً در حال بروزرسانی و نگهداری است.');
  }
}

export async function getSystemFeeds(env, forceDb = false) {
  const t = nowS();
  if (!forceDb && inMemorySystemFeeds && inMemorySystemFeeds.length && t - inMemorySystemFeedsTime < 5) {
    return inMemorySystemFeeds;
  }
  if (env && env.DB) {
    try {
      const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'system_feeds'").first();
      if (row && row.v) {
        const parsed = JSON.parse(row.v);
        if (Array.isArray(parsed) && parsed.length) {
          inMemorySystemFeeds = normalizeSystemFeeds(parsed);
          inMemorySystemFeedsTime = t;
          return inMemorySystemFeeds;
        }
      }
    } catch {}
  }
  if (inMemorySystemFeeds && inMemorySystemFeeds.length) {
    inMemorySystemFeeds = normalizeSystemFeeds(inMemorySystemFeeds);
    inMemorySystemFeedsTime = t;
    return inMemorySystemFeeds;
  }
  inMemorySystemFeeds = normalizeSystemFeeds(DEFAULT_SYSTEM_FEEDS.map((f) => ({ ...f })));
  inMemorySystemFeedsTime = t;
  return inMemorySystemFeeds;
}

export async function saveSystemFeeds(env, feeds) {
  const normalized = normalizeSystemFeeds(feeds);
  inMemorySystemFeeds = normalized;
  inMemorySystemFeedsTime = nowS();
  if (env && env.DB) {
    try {
      await env.DB
        .prepare("INSERT INTO kv(k,v,updated_at) VALUES('system_feeds',?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_at=excluded.updated_at")
        .bind(JSON.stringify(normalized), nowS())
        .run();
    } catch {}
  }
  return normalized;
}

export function clearSystemFeedsCache() {
  inMemorySystemFeeds = null;
  inMemorySystemFeedsTime = 0;
}

export function getCachedBroadcast(now = nowS()) {
  if (inMemoryBroadcast && now - inMemoryBroadcastTime < 3600) {
    return inMemoryBroadcast;
  }
  return null;
}

export function setCachedBroadcast(msg, now = nowS()) {
  inMemoryBroadcast = { msg };
  inMemoryBroadcastTime = now;
}

export async function saveBroadcastMessage(env, message) {
  const now = nowS();
  setCachedBroadcast(message, now);
  if (hasPricesKv(env)) {
    try {
      await env.PRICES_KV.put('broadcast:v1', JSON.stringify({ message, t: now }));
      recordKvPut('broadcast');
    } catch {}
  }
  if (env && env.DB) {
    try {
      await env.DB
        .prepare("INSERT INTO kv(k,v,updated_at) VALUES('broadcast',?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_at=excluded.updated_at")
        .bind(JSON.stringify({ message }), now)
        .run();
    } catch {}
  }
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      await caches.default.delete(EDGE_BROADCAST_URL);
    }
  } catch {}
  return message;
}

export function getAdminStatsCache(db, now = nowS()) {
  if (inMemoryAdminStats && inMemoryAdminStats.db === db && now - inMemoryAdminStatsTime < 60) {
    return inMemoryAdminStats;
  }
  return null;
}

export function setAdminStatsCache(stats, now = nowS()) {
  inMemoryAdminStats = stats;
  inMemoryAdminStatsTime = now;
}

export function invalidateAdminStatsCache() {
  inMemoryAdminStats = null;
  inMemoryAdminStatsTime = 0;
}

export function getActiveAlertsHint() {
  return { value: hasActiveAlertsCache, updatedAt: hasActiveAlertsCacheTime };
}

export function setActiveAlertsHint(value, updatedAt = nowS()) {
  hasActiveAlertsCache = value;
  hasActiveAlertsCacheTime = updatedAt;
}

export function resetSettingsState() {
  inMemoryAdminStats = null;
  inMemoryAdminStatsTime = 0;
  inMemoryAdminSettings = null;
  inMemoryAdminSettingsTime = 0;
  inMemorySystemFeeds = null;
  inMemorySystemFeedsTime = 0;
  inMemoryBroadcast = null;
  inMemoryBroadcastTime = 0;
  hasActiveAlertsCache = null;
  hasActiveAlertsCacheTime = 0;
  resetKvMetrics();
}
