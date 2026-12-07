// Hybrid in-memory + Cloudflare D1 rate limiting
import { createMemoryRateLimiter } from '../../shared/security/index.js';
import { nowS, HttpError, clientIp } from '../http.js';
import {
  ensureTableColumns,
  getRateLimitSchemaMode,
  setRateLimitSchemaMode
} from './migrations.js';

const memRateLimiter = createMemoryRateLimiter(2000);

export function resetRateLimitState() {
  memRateLimiter.clear();
}

export async function executeRateLimitDbUpsert(env, key, resetAt, now) {
  const sqlStandard =
    'INSERT INTO rate_limits(k, count, reset_at) VALUES(?, 1, ?) ON CONFLICT(k) DO UPDATE SET count = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.count + 1 END, reset_at = CASE WHEN rate_limits.reset_at <= ? THEN excluded.reset_at ELSE rate_limits.reset_at END RETURNING count, reset_at';
  const sqlLegacyAltered =
    'INSERT INTO rate_limits(k, n, win, count, reset_at) VALUES(?, 0, 0, 1, ?) ON CONFLICT(k) DO UPDATE SET count = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.count + 1 END, reset_at = CASE WHEN rate_limits.reset_at <= ? THEN excluded.reset_at ELSE rate_limits.reset_at END RETURNING count, reset_at';

  if (getRateLimitSchemaMode() === 'legacy_altered') {
    return await env.DB.prepare(sqlLegacyAltered).bind(key, resetAt, now, now).first();
  }
  try {
    return await env.DB.prepare(sqlStandard).bind(key, resetAt, now, now).first();
  } catch (err) {
    const msg = String(err?.message || '');
    if (/no such table:\s*rate_limits/i.test(msg)) {
      try {
        await env.DB.prepare('CREATE TABLE IF NOT EXISTS rate_limits (k TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, reset_at INTEGER NOT NULL DEFAULT 0)').run();
      } catch {}
      try {
        await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_rate_limits_reset ON rate_limits(reset_at)').run();
      } catch {}
      return await env.DB.prepare(sqlStandard).bind(key, resetAt, now, now).first();
    }
    // اگر جدول قدیمی پروداکشن فقط ستون‌های (k, n, win) را داشته باشد، بدون حذف جدول یا حدس مقادیر، ستون‌های جدید را غیرمخرب اضافه کن
    if (msg.includes('no column named count') || msg.includes('no column named reset_at') || /no such column:\s*(?:count|reset_at)/i.test(msg)) {
      await ensureTableColumns(env, 'rate_limits', [
        ['count', 'INTEGER NOT NULL DEFAULT 0'],
        ['reset_at', 'INTEGER NOT NULL DEFAULT 0']
      ]);
      try {
        await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_rate_limits_reset ON rate_limits(reset_at)').run();
      } catch {}
      setRateLimitSchemaMode('legacy_altered');
      return await env.DB.prepare(sqlLegacyAltered).bind(key, resetAt, now, now).first();
    }
    // اگر ستون‌های count و reset_at قبلاً با ALTER اضافه شده‌اند اما ستون‌های قدیمی n و win محدودیت NOT NULL دارند
    if (msg.includes('rate_limits.n') || msg.includes('rate_limits.win')) {
      setRateLimitSchemaMode('legacy_altered');
      return await env.DB.prepare(sqlLegacyAltered).bind(key, resetAt, now, now).first();
    }
    throw err;
  }
}

export async function rateLimit(env, key, limit, windowS, persistDb = false, opts = {}) {
  const now = nowS();
  const strictDb = Boolean(opts && opts.strict);
  if (strictDb) {
    if (!env || !env.DB) {
      throw new HttpError(503, 'دیتابیس برای بررسی محدودیت نرخ درخواست‌ها در دسترس نیست.');
    }
    const resetAt = now + windowS;
    let row;
    try {
      row = await executeRateLimitDbUpsert(env, key, resetAt, now);
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(503, 'خطا در بررسی محدودیت نرخ درخواست‌ها.');
    }
    const dbCount = Number(row?.count) || 1;
    const dbResetAt = Number(row?.reset_at) || resetAt;
    memRateLimiter.sync(key, dbCount, dbResetAt);
    if (dbCount > limit) {
      throw new HttpError(429, 'تعداد درخواست‌ها زیاد است؛ کمی بعد دوباره تلاش کن.');
    }
    return;
  }
  const mem = memRateLimiter.check(key, limit, windowS, now);
  if (!mem.allowed) {
    throw new HttpError(429, 'تعداد درخواست‌ها زیاد است؛ کمی بعد دوباره تلاش کن.');
  }
  if (persistDb && env && env.DB) {
    try {
      const resetAt = now + windowS;
      const row = await executeRateLimitDbUpsert(env, key, resetAt, now);
      if (row && Number(row.count) > limit) {
        memRateLimiter.sync(key, Number(row.count), Number(row.reset_at) || resetAt);
        throw new HttpError(429, 'تعداد درخواست‌ها زیاد است؛ کمی بعد دوباره تلاش کن.');
      }
    } catch (e) {
      if (e instanceof HttpError) throw e;
    }
  }
}

export async function authRateLimits(req, env, email, kind, n) {
  await rateLimit(env, `${kind}:${email}`, n, 900, true);
  await rateLimit(env, `ip:${kind}:${clientIp(req)}`, 25, 900, true);
}
