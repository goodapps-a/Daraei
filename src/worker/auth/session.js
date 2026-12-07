// Worker session tokens, D1 session verification, admin RBAC resolution, and suspension checks
import {
  enc,
  b64u,
  b64uDec,
  teq,
  sha256,
  hmacB64u,
  cleanEmail,
  isEmail,
  getPrimaryAdminEmail,
  isEmailAdmin
} from '../../shared/security/index.js';
import { nowS, rand, HttpError, cookieOpts, getCookie } from '../http.js';
import { ensureAdminRolesTable } from '../db/migrations.js';

export const SESSION_S = 30 * 86400;
const SESSION_CACHE_TTL_S = 30;
const SUSPENDED_CACHE_TTL_S = 30;
const REVOKED_CACHE_TTL_S = 60;
const ADMIN_ROLE_CACHE_TTL_S = 30;

const sessionUserCache = new Map();
const revokedSessionsCache = new Map();
let inMemorySuspendedUsers = null;
let inMemorySuspendedUsersTime = 0;
let inMemoryPrimaryAdminEmail = null;
let inMemoryPrimaryAdminLoaded = false;
let inMemorySecondaryAdmins = null;
let inMemorySecondaryAdminsTime = 0;

export function resetSessionState() {
  sessionUserCache.clear();
  revokedSessionsCache.clear();
  inMemorySuspendedUsers = null;
  inMemorySuspendedUsersTime = 0;
  inMemorySecondaryAdmins = null;
  inMemorySecondaryAdminsTime = 0;
  inMemoryPrimaryAdminEmail = null;
  inMemoryPrimaryAdminLoaded = false;
}

export function getAuthSecret(env) {
  if (env && typeof env.AUTH_SECRET === 'string' && env.AUTH_SECRET.trim().length >= 16) {
    return env.AUTH_SECRET.trim();
  }
  throw new HttpError(503, 'تنظیمات امنیتی سرور (AUTH_SECRET) کامل نیست.');
}

export async function hmacSign(env, msg) {
  return hmacB64u(getAuthSecret(env), msg);
}

export function setResolvedPrimaryAdminEmail(email) {
  inMemoryPrimaryAdminEmail = email || null;
  inMemoryPrimaryAdminLoaded = true;
}

export async function getResolvedPrimaryAdminEmail(env, forceFresh = false) {
  const envPrimary = getPrimaryAdminEmail(env);
  if (envPrimary) return envPrimary;
  if (!forceFresh && inMemoryPrimaryAdminLoaded) return inMemoryPrimaryAdminEmail || '';
  let found = '';
  if (env && env.DB) {
    try {
      const row = await env.DB.prepare("SELECT v FROM kv WHERE k='primary_admin_email'").first();
      if (row && row.v) {
        const parsed = cleanEmail(JSON.parse(row.v));
        if (isEmail(parsed)) found = parsed;
      }
    } catch {}
    if (!found) {
      try {
        const roleRow = await env.DB.prepare("SELECT email FROM admin_roles WHERE role='primary_admin' LIMIT 1").first();
        if (roleRow && roleRow.email) {
          const parsed = cleanEmail(roleRow.email);
          if (isEmail(parsed)) found = parsed;
        }
      } catch {}
    }
  }
  inMemoryPrimaryAdminEmail = found || null;
  inMemoryPrimaryAdminLoaded = true;
  return found;
}

export async function canInheritLegacyAdminRoot(env, uid) {
  const primary = await getResolvedPrimaryAdminEmail(env);
  if (!primary || !env || !env.DB || uid === 'admin_root') return false;
  const uRow = await env.DB.prepare('SELECT email FROM users WHERE id=? LIMIT 1').bind(uid).first();
  if (!uRow || cleanEmail(uRow.email) !== primary) return false;
  const rootOwner = await env.DB.prepare("SELECT email FROM users WHERE id='admin_root' LIMIT 1").first();
  if (rootOwner && cleanEmail(rootOwner.email) !== primary) return false;
  return true;
}

export function markSessionRevoked(h) {
  if (!h) return;
  const now = nowS();
  if (revokedSessionsCache.size > 1000) {
    for (const [k, exp] of revokedSessionsCache) {
      if (now >= exp) revokedSessionsCache.delete(k);
    }
  }
  revokedSessionsCache.set(h, now + REVOKED_CACHE_TTL_S);
}

export function isSessionRevoked(h) {
  const exp = revokedSessionsCache.get(h);
  if (!exp) return false;
  if (nowS() >= exp) {
    revokedSessionsCache.delete(h);
    return false;
  }
  return true;
}

export function revokeSessionHash(h) {
  if (!h) return;
  markSessionRevoked(h);
  sessionUserCache.delete(h);
}

export function evictUserSessionCache(uid, email) {
  const uidLower = String(uid || '').toLowerCase();
  const emailLower = cleanEmail(email || '');
  for (const [k, v] of sessionUserCache) {
    const cu = v?.user || v?.val;
    if (
      (uidLower && String(cu?.id || '').toLowerCase() === uidLower) ||
      (emailLower && cleanEmail(cu?.email || '') === emailLower)
    ) {
      sessionUserCache.delete(k);
    }
  }
}

export function revokeUserSessions(ids = [], email = '') {
  const idSet = new Set(
    (Array.isArray(ids) ? ids : [ids])
      .map((x) => String(x || '').toLowerCase())
      .filter(Boolean)
  );
  const emailLower = cleanEmail(email || '');
  for (const [k, v] of sessionUserCache) {
    const cu = v?.user || v?.val;
    const cuId = String(cu?.id || '').toLowerCase();
    const cuEmail = cleanEmail(cu?.email || '');
    if ((cuId && idSet.has(cuId)) || (emailLower && cuEmail === emailLower)) {
      sessionUserCache.delete(k);
      markSessionRevoked(k);
    }
  }
}

export function updateSuspendedUsersCache(set, now = nowS()) {
  inMemorySuspendedUsers = set;
  inMemorySuspendedUsersTime = now;
}

export async function getSuspendedUsers(env, forceFresh = false) {
  if (!env || !env.DB) {
    throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  }
  const now = nowS();
  if (!forceFresh && inMemorySuspendedUsers && now - inMemorySuspendedUsersTime < SUSPENDED_CACHE_TTL_S) {
    return inMemorySuspendedUsers;
  }
  let list = [];
  let row;
  try {
    row = await env.DB.prepare("SELECT v FROM kv WHERE k='suspended_users'").first();
  } catch (err) {
    console.error('getSuspendedUsers D1 error:', err?.message);
    throw new HttpError(503, 'خطا در بررسی وضعیت حساب در دیتابیس.');
  }
  if (row && row.v) {
    try {
      const parsed = JSON.parse(row.v);
      if (Array.isArray(parsed)) list = parsed;
    } catch (err) {
      console.error('getSuspendedUsers JSON parse error:', err?.message);
      throw new HttpError(503, 'خطا در خواندن فهرست وضعیت کاربران.');
    }
  }
  inMemorySuspendedUsers = new Set(list.map((x) => String(x).toLowerCase()));
  inMemorySuspendedUsersTime = now;
  return inMemorySuspendedUsers;
}

export async function isUserSuspended(env, uid, email, forceFresh = false) {
  const set = await getSuspendedUsers(env, forceFresh);
  const uidLower = String(uid || '').toLowerCase();
  const emailLower = cleanEmail(email);
  return (uidLower && set.has(uidLower)) || (emailLower && set.has(emailLower));
}

export async function getSecondaryAdmins(env, forceFresh = false) {
  if (!env || !env.DB) {
    throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  }
  const now = nowS();
  if (!forceFresh && inMemorySecondaryAdmins && now - inMemorySecondaryAdminsTime < ADMIN_ROLE_CACHE_TTL_S) {
    return inMemorySecondaryAdmins;
  }
  const byEmail = new Map();
  const byId = new Map();
  try {
    const res = await env.DB.prepare('SELECT user_id, email, role, granted_by, created_at FROM admin_roles').all();
    for (const r of res?.results || []) {
      if (r.role === 'primary_admin') continue;
      const em = cleanEmail(r.email);
      const uid = String(r.user_id || '').toLowerCase();
      const entry = {
        userId: r.user_id,
        email: em,
        role: r.role || 'secondary_admin',
        grantedBy: cleanEmail(r.granted_by || ''),
        createdAt: Number(r.created_at) || 0
      };
      if (em) byEmail.set(em, entry);
      if (uid) byId.set(uid, entry);
    }
  } catch (err) {
    const msg = String(err?.message || '');
    if (/no such table:\s*admin_roles/i.test(msg)) {
      await ensureAdminRolesTable(env);
    } else {
      console.error('getSecondaryAdmins D1 error:', msg);
      throw new HttpError(503, 'خطا در بررسی نقش‌های مدیریتی در دیتابیس.');
    }
  }
  inMemorySecondaryAdmins = { byEmail, byId };
  inMemorySecondaryAdminsTime = now;
  return inMemorySecondaryAdmins;
}

export async function resolveAdminStatus(env, uid, email, forceFresh = false) {
  const em = cleanEmail(email);
  const uidLower = String(uid || '').toLowerCase();
  const primaryAdm = await getResolvedPrimaryAdminEmail(env, forceFresh);
  const isPrimaryAdmin = Boolean(em && primaryAdm && em === primaryAdm);
  if (isPrimaryAdmin) {
    return { isAdmin: true, isPrimaryAdmin: true, adminTier: 'primary', envPinned: true, role: 'admin' };
  }
  const sec = await getSecondaryAdmins(env, forceFresh);
  const isDbSec = Boolean((em && sec.byEmail.has(em)) || (uidLower && sec.byId.has(uidLower)));
  if (isDbSec) {
    return { isAdmin: true, isPrimaryAdmin: false, adminTier: 'secondary', envPinned: false, role: 'admin' };
  }
  return { isAdmin: false, isPrimaryAdmin: false, adminTier: null, envPinned: false, role: 'user' };
}

export function invalidateAdminRoleCache() {
  inMemorySecondaryAdmins = null;
  inMemorySecondaryAdminsTime = 0;
}

export async function createSignedToken(env, uid, meta = {}) {
  const sid = rand(24);
  const exp = nowS() + SESSION_S;
  const emailLower = cleanEmail(meta.email);
  const isAdm = typeof meta.isAdmin === 'boolean' ? meta.isAdmin : isEmailAdmin(env, emailLower);
  const payloadObj = {
    id: uid,
    email: emailLower,
    name: String(meta.name || ''),
    isAdmin: isAdm,
    exp
  };
  const payloadB64 = b64u(enc.encode(JSON.stringify(payloadObj)));
  const sig = await hmacSign(env, `${sid}.${payloadB64}`);
  return { sid, token: `${sid}.${payloadB64}.${sig}`, payloadObj, exp };
}

export async function verifySignedToken(env, rawToken) {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const parts = rawToken.split('.');
  if (parts.length !== 3) return null;
  const [sid, payloadB64, sig] = parts;
  let expected;
  try {
    expected = await hmacSign(env, `${sid}.${payloadB64}`);
  } catch {
    return null;
  }
  if (!teq(sig, expected)) return null;
  try {
    const jsonStr = new TextDecoder().decode(b64uDec(payloadB64));
    const data = JSON.parse(jsonStr);
    if (!data || !data.email || !Number.isFinite(data.exp) || data.exp <= nowS()) return null;
    const emailLower = cleanEmail(data.email);
    const liveIsAdmin =
      isEmailAdmin(env, emailLower) || (inMemoryPrimaryAdminLoaded && inMemoryPrimaryAdminEmail === emailLower);
    return {
      sid,
      user: {
        id: data.id || 'u_' + emailLower,
        email: emailLower,
        name: data.name || emailLower.split('@')[0],
        isAdmin: liveIsAdmin
      }
    };
  } catch {
    return null;
  }
}

export async function currentUser(req, env, opts = {}) {
  const fresh = Boolean(opts && opts.fresh);
  const authHeader = req.headers.get('authorization') || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  const cookieToken = getCookie(req, 'sid');
  const rawToken = cookieToken || bearer;
  if (!rawToken) return null;
  const now = nowS();

  // ۱. اعتبارسنجی رمزنگاری‌شده توکن الزامی است (هیچ توکن بدون امضای معتبر یا منقضی‌شده پذیرفته نمی‌شود)
  const verified = await verifySignedToken(env, rawToken);
  if (!verified || !verified.sid || !verified.user) return null;

  const h = await sha256(verified.sid);
  const hFull = rawToken !== verified.sid ? await sha256(rawToken) : h;
  if (isSessionRevoked(h) || isSessionRevoked(hFull)) return null;

  // ۲. کش کوتاه‌مدت نشست روی همین Isolate (در مسیرهای حساس مسدود است؛ سطح دسترسی مدیر و وضعیت مسدودسازی همیشه راستی‌آزمایی می‌شوند)
  if (!fresh) {
    const cached = sessionUserCache.get(h);
    if (cached && now < cached.exp) {
      try {
        if (await isUserSuspended(env, cached.user.id, cached.user.email, false)) {
          sessionUserCache.delete(h);
          markSessionRevoked(h);
          return null;
        }
        const admStatus = await resolveAdminStatus(env, cached.user.id, cached.user.email, false);
        return {
          ...cached.user,
          isAdmin: admStatus.isAdmin,
          isPrimaryAdmin: admStatus.isPrimaryAdmin,
          adminTier: admStatus.adminTier,
          role: admStatus.role
        };
      } catch {
        return null;
      }
    }
  }

  // ۳. راستی‌آزمایی اجباری در D1 (Fail-closed: خطای D1 یا نبود سشن معتبر => عدم احراز هویت)
  if (!env || !env.DB) return null;

  let sRow = null;
  let admRow = null;
  try {
    sRow = await env.DB
      .prepare(
        'SELECT s.user_id, s.expires_at, u.id, u.email, u.name FROM sessions s LEFT JOIN users u ON u.id=s.user_id WHERE s.id_hash IN (?,?) AND s.expires_at>? LIMIT 1'
      )
      .bind(h, hFull, now)
      .first();

    if (!sRow) {
      // سشن در دیتابیس ابطال یا منقضی شده است؛ هیچ‌گونه بازگشتی به payload توکن مجاز نیست
      markSessionRevoked(h);
      if (hFull !== h) markSessionRevoked(hFull);
      sessionUserCache.delete(h);
      return null;
    }

    if (!sRow.id && sRow.user_id === 'admin_root') {
      const primaryAdm = await getResolvedPrimaryAdminEmail(env, fresh);
      if (primaryAdm && cleanEmail(verified.user.email) === primaryAdm) {
        admRow = await env.DB.prepare('SELECT id,email,name FROM users WHERE email=? LIMIT 1').bind(primaryAdm).first();
      }
    }
  } catch (err) {
    console.error('currentUser D1 check failed:', err?.message);
    return null;
  }

  let u = sRow.id && sRow.email ? { id: sRow.id, email: sRow.email, name: sRow.name } : null;
  if (!u && sRow.user_id === 'admin_root') {
    const primaryAdm = await getResolvedPrimaryAdminEmail(env, fresh);
    if (primaryAdm && cleanEmail(verified.user.email) === primaryAdm) {
      u = admRow || { id: 'admin_root', email: primaryAdm, name: 'مدیر کل دارایی' };
    }
  }
  if (!u) {
    markSessionRevoked(h);
    sessionUserCache.delete(h);
    return null;
  }

  let admStatus;
  try {
    if (await isUserSuspended(env, u.id, u.email, fresh)) {
      markSessionRevoked(h);
      sessionUserCache.delete(h);
      return null;
    }
    admStatus = await resolveAdminStatus(env, u.id, u.email, fresh);
  } catch {
    return null;
  }

  u.isAdmin = admStatus.isAdmin;
  u.isPrimaryAdmin = admStatus.isPrimaryAdmin;
  u.adminTier = admStatus.adminTier;
  u.role = admStatus.role;
  const sExp = Number(sRow.expires_at) || now + SESSION_CACHE_TTL_S;
  sessionUserCache.set(h, { user: u, exp: Math.min(now + SESSION_CACHE_TTL_S, sExp) });
  return u;
}

export async function sessionCookie(env, url, uid, userMeta = {}) {
  if (!env || !env.DB) {
    throw new HttpError(503, 'دیتابیس در دسترس نیست؛ ثبت نشست ممکن نیست.');
  }
  const { sid, token, payloadObj, exp } = await createSignedToken(env, uid, userMeta);
  const h = await sha256(sid);
  const created = nowS();
  try {
    await env.DB
      .prepare('INSERT OR REPLACE INTO sessions(id_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)')
      .bind(h, uid, exp, created)
      .run();
  } catch (err) {
    const msg = String(err?.message || '');
    if (/has no column named created_at|no such column:\s*created_at/i.test(msg)) {
      try {
        await env.DB.prepare('ALTER TABLE sessions ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0').run();
      } catch {}
      try {
        await env.DB
          .prepare('INSERT OR REPLACE INTO sessions(id_hash,user_id,expires_at) VALUES(?,?,?)')
          .bind(h, uid, exp)
          .run();
      } catch (err2) {
        console.error('sessionCookie legacy D1 insert failed:', err2?.message);
        throw new HttpError(503, 'امکان ثبت نشست در دیتابیس وجود ندارد؛ دوباره تلاش کن.');
      }
    } else {
      console.error('sessionCookie D1 insert failed:', msg);
      throw new HttpError(503, 'امکان ثبت نشست در دیتابیس وجود ندارد؛ دوباره تلاش کن.');
    }
  }
  revokedSessionsCache.delete(h);
  sessionUserCache.set(h, {
    user: {
      id: uid,
      email: payloadObj.email,
      name: payloadObj.name,
      isAdmin: Boolean(payloadObj.isAdmin),
      isPrimaryAdmin: Boolean(userMeta.isPrimaryAdmin),
      adminTier: userMeta.adminTier || (payloadObj.isAdmin ? 'secondary' : null),
      role: payloadObj.isAdmin ? 'admin' : 'user'
    },
    exp: Math.min(created + SESSION_CACHE_TTL_S, exp)
  });
  return { cookie: `sid=${encodeURIComponent(token)}; ${cookieOpts(url, SESSION_S)}`, token, sidHash: h, expiresAt: exp };
}

export async function upsertUser(env, { email, name, sub }) {
  email = email.toLowerCase();
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  let u = sub ? await env.DB.prepare('SELECT * FROM users WHERE google_sub=?').bind(sub).first() : null;
  if (!u) u = await env.DB.prepare('SELECT * FROM users WHERE email=?').bind(email).first();
  if (u) {
    if (sub && !u.google_sub) await env.DB.prepare('UPDATE users SET google_sub=? WHERE id=?').bind(sub, u.id).run();
    if (name && !u.name) await env.DB.prepare('UPDATE users SET name=? WHERE id=?').bind(name, u.id).run();
    return u.id;
  }
  const id = rand(12);
  await env.DB
    .prepare('INSERT INTO users(id,email,name,google_sub,created_at) VALUES(?,?,?,?,?)')
    .bind(id, email, name || email.split('@')[0], sub || null, nowS())
    .run();
  return id;
}

export function requireAdmin(user) {
  if (!user) throw new HttpError(401, 'لطفاً ابتدا به حساب مدیریت وارد شوید.');
  if (!user.isAdmin) {
    throw new HttpError(403, 'دسترسی فقط برای مدیر کل دارایی مجاز است.');
  }
}

export function requirePrimaryAdmin(user) {
  requireAdmin(user);
  if (!user.isPrimaryAdmin) {
    throw new HttpError(403, 'این عملیات فقط برای مدیر اصلی سیستم مجاز است.');
  }
}
