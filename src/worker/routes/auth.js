// Auth endpoints (/api/auth/*) and authenticated user account/portfolio endpoints (/api/me/*)
import { sha256 } from '../../shared/security/index.js';
import { nowS, rand, randInt, json, readJson, HttpError, cookieOpts, getCookie } from '../http.js';
import { rateLimit } from '../db/rate-limit.js';
import { ensureNotMaintenance, setActiveAlertsHint } from '../services/settings.js';
import { canInheritLegacyAdminRoot, revokeSessionHash } from '../auth/session.js';
import {
  checkEmail,
  registerStart,
  registerVerify,
  login,
  claimPrimaryAdmin,
  resetStart,
  resetVerify,
  resetFinish
} from '../auth/password-otp.js';
import { googleStart, googleCallback, appAuthExchange, webAuthExchange } from '../auth/oauth.js';
import { loadData, saveData, deleteAccount, evictUserDataCache } from '../services/user-data.js';

export async function handleAuthRoute(req, env, url) {
  const p = url.pathname;
  const m = req.method;

  if (p === '/api/auth/check-email' && m === 'POST') return checkEmail(req, env);
  if (p === '/api/auth/register/start' && m === 'POST') {
    await ensureNotMaintenance(env);
    return registerStart(req, env, url);
  }
  if (p === '/api/auth/register/verify' && m === 'POST') {
    await ensureNotMaintenance(env);
    return registerVerify(req, env, url);
  }
  if (p === '/api/auth/login' && m === 'POST') return login(req, env, url);
  if (p === '/api/auth/claim-admin' && m === 'POST') return claimPrimaryAdmin(req, env, url);
  if (p === '/api/auth/reset/start' && m === 'POST') {
    await ensureNotMaintenance(env);
    return resetStart(req, env);
  }
  if (p === '/api/auth/reset/verify' && m === 'POST') {
    await ensureNotMaintenance(env);
    return resetVerify(req, env);
  }
  if (p === '/api/auth/reset/finish' && m === 'POST') {
    await ensureNotMaintenance(env);
    return resetFinish(req, env, url);
  }
  if (p === '/api/auth/google/start' && m === 'GET') return googleStart(env, url, req);
  if (p === '/api/auth/google/callback' && m === 'GET') return googleCallback(env, url, req);
  if (p === '/api/auth/app/exchange' && m === 'POST') return appAuthExchange(req, env);
  if (p === '/api/auth/web/exchange' && m === 'POST') return webAuthExchange(req, env, url);
  if (p === '/api/auth/logout' && m === 'POST') {
    const authHeader = req.headers.get('authorization') || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    const rawToken = getCookie(req, 'sid') || bearer;
    if (rawToken) {
      const baseSid = rawToken.split('.')[0];
      const h = await sha256(baseSid);
      const hFull = await sha256(rawToken);
      revokeSessionHash(h);
      revokeSessionHash(hFull);
      if (env.DB) {
        try {
          await env.DB.prepare('DELETE FROM sessions WHERE id_hash IN (?, ?)').bind(h, hFull).run();
        } catch {}
      }
    }
    return json({ ok: true }, 200, { 'set-cookie': `sid=; ${cookieOpts(url, 0)}` });
  }

  return null;
}

export async function handleUserRoute(req, env, url, user) {
  const p = url.pathname;
  const m = req.method;

  if (p === '/api/me' && m === 'DELETE') {
    await ensureNotMaintenance(env, user);
    await deleteAccount(env, user);
    return json({ ok: true }, 200, { 'set-cookie': `sid=; ${cookieOpts(url, 0)}` });
  }

  if (p.startsWith('/api/me/alerts/') && p.endsWith('/retry') && m === 'POST') {
    await ensureNotMaintenance(env, user);
    await rateLimit(env, 'retry:' + user.id, 10, 900);
    const localId = p.slice('/api/me/alerts/'.length, -'/retry'.length);
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(localId)) throw new HttpError(400, 'شناسه نامعتبر است.');
    if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
    let targetId = user.id + ':' + localId;
    let row = await env.DB.prepare('SELECT id,user_id FROM alerts WHERE id=? AND user_id=?').bind(targetId, user.id).first();
    if (!row && (await canInheritLegacyAdminRoot(env, user.id))) {
      const legacyId = 'admin_root:' + localId;
      row = await env.DB.prepare('SELECT id,user_id FROM alerts WHERE id=? AND user_id=?').bind(legacyId, 'admin_root').first();
      if (row) targetId = legacyId;
    }
    if (!row) throw new HttpError(404, 'هشدار پیدا نشد.');
    const targetOwnerId = row.user_id || user.id;
    const revBump = Date.now() * 1000 + randInt(1000);
    await env.DB.batch([
      env.DB.prepare('UPDATE alerts SET triggered_at=NULL,attempts=0 WHERE id=? AND user_id=?').bind(targetId, targetOwnerId),
      env.DB
        .prepare('UPDATE user_data SET updated_at=CASE WHEN updated_at>=? THEN updated_at+1 ELSE ? END WHERE user_id=?')
        .bind(revBump, revBump, targetOwnerId)
    ]);
    try {
      await env.DB.prepare('DELETE FROM alert_delivery WHERE alert_id=?').bind(targetId).run();
    } catch {}
    try {
      await env.DB
        .prepare('INSERT INTO alert_state(alert_id,version) VALUES(?,?) ON CONFLICT(alert_id) DO UPDATE SET version=excluded.version')
        .bind(targetId, rand(16))
        .run();
    } catch {}
    evictUserDataCache(user.id);
    if (targetOwnerId !== user.id) evictUserDataCache(targetOwnerId);
    setActiveAlertsHint(true, nowS());
    return json({ ok: true });
  }

  if (p === '/api/me/data' && m === 'GET') {
    const forceDb = url.searchParams.get('fresh') === '1';
    const clientRevParam = url.searchParams.get('rev');
    const res = await loadData(env, user.id, forceDb);
    if (
      clientRevParam !== null &&
      res.exists &&
      Number(res.updatedAt) > 0 &&
      String(res.updatedAt) === String(clientRevParam)
    ) {
      return json({ ok: true, status: 'unchanged', unchanged: true, exists: true, updatedAt: res.updatedAt });
    }
    return json(res);
  }

  if (p === '/api/me/data' && m === 'PUT') {
    await ensureNotMaintenance(env, user);
    await rateLimit(env, 'put:' + user.id, 120, 60);
    return json(await saveData(env, user.id, await readJson(req)));
  }

  return null;
}
