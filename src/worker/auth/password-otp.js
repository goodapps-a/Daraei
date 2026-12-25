// Password, email OTP registration, password reset, and primary admin claim flows
import {
  teq,
  sha256,
  cleanEmail,
  isEmail,
  okPass,
  normCode,
  isEmailAdmin,
  getConfiguredAdminPassword,
  getAdminSecret,
  iterOf,
  parsePbkdf2Hash,
  hashPassword,
  verifyPassword
} from '../../shared/security/index.js';
import { nowS, rand, randInt, json, readJson, HttpError, clientIp } from '../http.js';
import { ensureAdminRolesTable, ensureLegacyOtpSchema } from '../db/migrations.js';
import { rateLimit, authRateLimits } from '../db/rate-limit.js';
import { mailCode, mailFailed } from '../services/mail.js';
import { getAdminSettingsObj, invalidateAdminStatsCache } from '../services/settings.js';
import { enforceRegistrationGuard, getRegistrationPolicy, resolveRegistrationSession } from './registration-policy.js';
import {
  getAuthSecret,
  hmacSign,
  getResolvedPrimaryAdminEmail,
  setResolvedPrimaryAdminEmail,
  getSecondaryAdmins,
  resolveAdminStatus,
  invalidateAdminRoleCache,
  isUserSuspended,
  revokeUserSessions,
  sessionCookie
} from './session.js';

export async function issueCode(env, email, purpose, payload) {
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  const code = String(randInt(1e6)).padStart(6, '0');
  const codeHash = await hmacSign(env, `${email}:${purpose}:${code}`);
  const payloadJson = payload ? JSON.stringify(payload) : null;
  const now = nowS();
  const runBatch = () =>
    env.DB.batch([
      env.DB.prepare('DELETE FROM otp_codes WHERE email=? AND purpose=?').bind(email, purpose),
      env.DB
        .prepare('INSERT INTO otp_codes(email,purpose,code_hash,payload,expires_at,created_at) VALUES(?,?,?,?,?,?)')
        .bind(email, purpose, codeHash, payloadJson, now + 600, now)
    ]);
  try {
    await runBatch();
  } catch (err) {
    if (!/no such (?:column|table)|has no column/i.test(String(err?.message || ''))) throw err;
    await ensureLegacyOtpSchema(env);
    await runBatch();
  }
  return code;
}

export async function checkCode(env, email, purpose, code) {
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  code = normCode(code);
  let row;
  try {
    row = await env.DB
      .prepare('UPDATE otp_codes SET attempts=attempts+1 WHERE email=? AND purpose=? AND expires_at>? AND attempts<5 RETURNING code_hash,payload')
      .bind(email, purpose, nowS())
      .first();
  } catch (err) {
    if (!/no such (?:column|table)|has no column/i.test(String(err?.message || ''))) throw err;
    await ensureLegacyOtpSchema(env);
    row = await env.DB
      .prepare('UPDATE otp_codes SET attempts=attempts+1 WHERE email=? AND purpose=? AND expires_at>? AND attempts<5 RETURNING code_hash,payload')
      .bind(email, purpose, nowS())
      .first();
  }
  if (!row || code.length !== 6) throw new HttpError(400, 'کد نامعتبر یا منقضی شده است؛ کد جدید بگیر.');
  if (!teq(await hmacSign(env, `${email}:${purpose}:${code}`), row.code_hash)) {
    throw new HttpError(400, 'کد اشتباه است.');
  }
  const used = await env.DB
    .prepare('DELETE FROM otp_codes WHERE email=? AND purpose=? AND code_hash=? RETURNING email')
    .bind(email, purpose, row.code_hash)
    .first();
  if (!used) throw new HttpError(400, 'این کد قبلاً استفاده شده است.');
  return row.payload ? JSON.parse(row.payload) : {};
}

export async function checkEmail(req, env) {
  const b = await readJson(req);
  const email = cleanEmail(b.email);
  if (!isEmail(email) || email.length > 120) throw new HttpError(400, 'ایمیل معتبر نیست.');
  await rateLimit(env, `chk_ip:${clientIp(req)}`, 25, 900, true);
  await rateLimit(env, `chk_em:${clientIp(req)}:${email}`, 12, 900, true);
  const primaryAdm = await getResolvedPrimaryAdminEmail(env);
  const isEnvAdminEmail = isEmailAdmin(env, email);
  const isPrimaryOrEnvAdmin = isEnvAdminEmail || Boolean(primaryAdm && email === primaryAdm);
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  let u = null;
  try {
    u = await env.DB.prepare('SELECT id,password_hash,google_sub FROM users WHERE email=?').bind(email).first();
  } catch (err) {
    console.error('checkEmail D1 error:', err?.message);
    throw new HttpError(503, 'خطا در بررسی وضعیت حساب در دیتابیس.');
  }
  const hasActiveAccount = Boolean(u && (u.password_hash || u.google_sub));
  if (hasActiveAccount || isPrimaryOrEnvAdmin) {
    return json({
      ok: true,
      exists: true,
      hasPassword: Boolean(u?.password_hash || (isEnvAdminEmail && getConfiguredAdminPassword(env))),
      hasGoogle: Boolean(u?.google_sub)
    });
  }
  const st = await getAdminSettingsObj(env);
  const secAdmins = await getSecondaryAdmins(env);
  const isPreSelectedSecAdmin = Boolean(secAdmins.byEmail.has(email));
  return json({
    ok: true,
    exists: false,
    allowRegister: isPreSelectedSecAdmin || !(st && st.allowNewRegistrations === false)
  });
}

export async function registerStart(req, env, url) {
  getAuthSecret(env);
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  const reqUrl = url || new URL(req.url);
  const b = await readJson(req);
  const email = cleanEmail(b.email);
  const name = String(b.name || '').trim();
  if (name.length < 2 || name.length > 40) throw new HttpError(400, 'نام باید بین ۲ تا ۴۰ حرف باشد.');
  if (!isEmail(email)) throw new HttpError(400, 'ایمیل معتبر نیست.');
  if (!okPass(b.password)) throw new HttpError(400, 'رمز عبور باید حداقل ۸ کاراکتر باشد.');
  if (cleanEmail(b.password) === email) throw new HttpError(400, 'رمز عبور نمی‌تواند برابر با آدرس ایمیل باشد.');
  const st = await getAdminSettingsObj(env);
  const secAdmins = await getSecondaryAdmins(env);
  if (st && st.allowNewRegistrations === false && !secAdmins.byEmail.has(email)) {
    throw new HttpError(403, 'ثبت‌نام کاربران جدید موقتاً توسط مدیر غیرفعال شده است.');
  }
  const policy = getRegistrationPolicy(env);
  const regSession = await resolveRegistrationSession(req, env, reqUrl, policy);
  const attachSessionCookie = (res) => {
    if (regSession.setCookieHeader) {
      res.headers.append('set-cookie', regSession.setCookieHeader);
    }
    return res;
  };
  try {
    await enforceRegistrationGuard({
      req,
      env,
      url: reqUrl,
      email,
      turnstileToken: b.turnstileToken,
      session: regSession
    });
  } catch (e) {
    if (e instanceof HttpError) {
      return attachSessionCookie(
        json({ error: e.message, ...(e.extra && typeof e.extra === 'object' ? e.extra : {}) }, e.status)
      );
    }
    throw e;
  }
  const ex = await env.DB.prepare('SELECT id, password_hash, google_sub FROM users WHERE email=?').bind(email).first();
  if (!ex || (!ex.password_hash && !ex.google_sub)) {
    try {
      await mailCode(
        env,
        email,
        'کد تأیید ثبت‌نام',
        'برای تکمیل ثبت‌نام در مالت این کد را وارد کن.',
        await issueCode(env, email, 'register', { name, hash: await hashPassword(b.password, env) }),
        'register'
      );
    } catch (e) {
      const me = mailFailed(e);
      return attachSessionCookie(
        json({ error: me.message, ...(me.extra && typeof me.extra === 'object' ? me.extra : {}) }, me.status)
      );
    }
  }
  return attachSessionCookie(json({ ok: true }));
}

export async function registerVerify(req, env, url) {
  getAuthSecret(env);
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  const b = await readJson(req);
  const email = cleanEmail(b.email);
  if (!isEmail(email)) throw new HttpError(400, 'ایمیل معتبر نیست.');
  const st = await getAdminSettingsObj(env);
  const secAdmins = await getSecondaryAdmins(env);
  if (st && st.allowNewRegistrations === false && !secAdmins.byEmail.has(email)) {
    throw new HttpError(403, 'ثبت‌نام کاربران جدید موقتاً توسط مدیر غیرفعال شده است.');
  }
  await authRateLimits(req, env, email, 'regv', 10);
  const p = await checkCode(env, email, 'register', b.code);
  const existingUser = await env.DB.prepare('SELECT id, password_hash, google_sub FROM users WHERE email=?').bind(email).first();
  if (existingUser && (existingUser.password_hash || existingUser.google_sub)) {
    throw new HttpError(409, 'این ایمیل قبلاً ثبت شده است.');
  }
  const id = existingUser?.id || rand(12);
  if (existingUser) {
    await env.DB.prepare('UPDATE users SET name=?, password_hash=? WHERE id=?').bind(p.name, p.hash, id).run();
  } else {
    await env.DB
      .prepare('INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?)')
      .bind(id, email, p.name, p.hash, nowS())
      .run();
  }
  const admStatus = await resolveAdminStatus(env, id, email, true);
  const userObj = {
    id,
    email,
    name: p.name || email.split('@')[0],
    isAdmin: admStatus.isAdmin,
    isPrimaryAdmin: admStatus.isPrimaryAdmin,
    adminTier: admStatus.adminTier,
    role: admStatus.role
  };
  const sess = await sessionCookie(env, url, id, userObj);
  return json({ ok: true, user: userObj, token: sess.token }, 200, { 'set-cookie': sess.cookie });
}

export async function login(req, env, url) {
  getAuthSecret(env);
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  const b = await readJson(req);
  const email = cleanEmail(b.email);
  if (!isEmail(email)) throw new HttpError(400, 'ایمیل معتبر نیست.');
  await authRateLimits(req, env, email, 'login', 10);
  const primaryAdm = await getResolvedPrimaryAdminEmail(env, true);
  const isEnvAdminEmail = isEmailAdmin(env, email);
  const rawPass = String(b.password || '').slice(0, 128);
  if (!rawPass) throw new HttpError(401, 'ایمیل یا رمز عبور اشتباه است.');
  const configuredAdminPass = getConfiguredAdminPassword(env);

  let u;
  try {
    u = await env.DB.prepare('SELECT id,email,password_hash,name FROM users WHERE email=?').bind(email).first();
  } catch (err) {
    console.error('login user lookup D1 error:', err?.message);
    throw new HttpError(503, 'خطا در ارتباط با دیتابیس.');
  }
  if (u && (await isUserSuspended(env, u.id, email, true))) {
    throw new HttpError(403, 'حساب کاربری شما مسدود شده است.');
  }

  // راه‌اندازی اولیه ادمین محیطی (فقط ADMIN_EMAIL/ADMIN_EMAILS) در صورت نبود ردیف یا نداشتن رمز در DB
  if (isEnvAdminEmail && (!u || !u.password_hash) && configuredAdminPass && teq(rawPass.trim(), configuredAdminPass)) {
    let adminId = u?.id || '';
    if (!adminId) {
      if (email === primaryAdm) {
        const rootOwner = await env.DB.prepare("SELECT email FROM users WHERE id='admin_root' LIMIT 1").first();
        adminId = !rootOwner || cleanEmail(rootOwner.email) === email ? 'admin_root' : rand(12);
      } else {
        adminId = rand(12);
      }
    }
    let adminName = u?.name || (email === primaryAdm ? 'مدیر کل مالت' : email.split('@')[0]);
    try {
      const passHash = await hashPassword(configuredAdminPass, env);
      await env.DB
        .prepare('INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?) ON CONFLICT(email) DO UPDATE SET password_hash=excluded.password_hash')
        .bind(adminId, email, adminName, passHash, nowS())
        .run();
      const actual = await env.DB.prepare('SELECT id,name FROM users WHERE email=?').bind(email).first();
      if (actual?.id) adminId = actual.id;
      if (actual?.name) adminName = actual.name;
    } catch (err) {
      console.error('admin setup D1 error:', err?.message);
      throw new HttpError(503, 'خطا در ثبت اطلاعات مدیر در دیتابیس.');
    }
    const isPrim = Boolean(primaryAdm && email === primaryAdm);
    const userObj = {
      id: adminId,
      email,
      name: adminName,
      isAdmin: true,
      isPrimaryAdmin: isPrim,
      adminTier: isPrim ? 'primary' : 'secondary',
      role: 'admin'
    };
    const sess = await sessionCookie(env, url, adminId, userObj);
    return json({ ok: true, user: userObj, token: sess.token }, 200, { 'set-cookie': sess.cookie });
  }

  const dbPassValid = Boolean(u && u.password_hash && (await verifyPassword(rawPass, u.password_hash, env)));
  if (!dbPassValid) {
    throw new HttpError(401, 'ایمیل یا رمز عبور اشتباه است.');
  }
  if (u && u.password_hash) {
    const parsedHash = parsePbkdf2Hash(u.password_hash);
    if (parsedHash && parsedHash.iter < iterOf(env)) {
      try {
        const upgradedHash = await hashPassword(rawPass, env);
        await env.DB.prepare('UPDATE users SET password_hash=? WHERE id=?').bind(upgradedHash, u.id).run();
      } catch {}
    }
  }
  const uid = u.id;
  const admStatus = await resolveAdminStatus(env, uid, u.email || email, true);
  const userObj = {
    id: uid,
    email: u.email || email,
    name: u.name || (admStatus.isPrimaryAdmin ? 'مدیر کل مالت' : email.split('@')[0]),
    isAdmin: admStatus.isAdmin,
    isPrimaryAdmin: admStatus.isPrimaryAdmin,
    adminTier: admStatus.adminTier,
    role: admStatus.role
  };
  const sess = await sessionCookie(env, url, uid, userObj);
  return json({ ok: true, user: userObj, token: sess.token }, 200, { 'set-cookie': sess.cookie });
}

export async function claimPrimaryAdmin(req, env, url) {
  getAuthSecret(env);
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  await rateLimit(env, `ip:claim_admin:${clientIp(req)}`, 10, 900, true);
  const configuredSecret = getAdminSecret(env);
  if (!configuredSecret) {
    throw new HttpError(403, 'سیکرت مدیر کل روی سرور تنظیم نشده است.');
  }
  const b = await readJson(req);
  const secret = String(b.secret || '').trim();
  if (!secret || !teq(secret, configuredSecret)) {
    throw new HttpError(401, 'سیکرت ادمین کل نامعتبر است.');
  }
  const existingPrimary = await getResolvedPrimaryAdminEmail(env, true);
  await ensureAdminRolesTable(env);
  let rolePrimary = null;
  try {
    rolePrimary = await env.DB.prepare("SELECT email FROM admin_roles WHERE role='primary_admin' LIMIT 1").first();
  } catch {}
  if (existingPrimary || rolePrimary) {
    throw new HttpError(409, 'مدیر اصلی سیستم قبلاً انتخاب شده است. ادمین‌های بعدی فقط از داخل پنل مدیریت تعریف می‌شوند.');
  }

  const email = cleanEmail(b.email);
  if (!isEmail(email) || email.length > 120) throw new HttpError(400, 'ایمیل معتبر نیست.');
  const rawName = String(b.name || '').trim().slice(0, 40);
  if (rawName && rawName.length < 2) throw new HttpError(400, 'نام باید حداقل ۲ کاراکتر باشد.');
  const password = String(b.password || '').slice(0, 128);
  if (!okPass(password)) throw new HttpError(400, 'رمز عبور باید حداقل ۸ کاراکتر باشد.');
  if (cleanEmail(password) === email) throw new HttpError(400, 'رمز عبور نمی‌تواند برابر با آدرس ایمیل باشد.');

  const existingUser = await env.DB.prepare('SELECT id,email,name FROM users WHERE email=?').bind(email).first();
  if (existingUser && (await isUserSuspended(env, existingUser.id, email, true))) {
    throw new HttpError(403, 'حساب کاربری شما مسدود شده است.');
  }
  let adminId = existingUser?.id || '';
  if (!adminId) {
    const rootOwner = await env.DB.prepare("SELECT email FROM users WHERE id='admin_root' LIMIT 1").first();
    adminId = !rootOwner || cleanEmail(rootOwner.email) === email ? 'admin_root' : rand(12);
  }
  const adminName = rawName || existingUser?.name || 'مدیر کل مالت';
  const passHash = await hashPassword(password, env);
  const tNow = nowS();

  await env.DB.batch([
    env.DB
      .prepare('INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?) ON CONFLICT(email) DO UPDATE SET name=excluded.name, password_hash=excluded.password_hash')
      .bind(adminId, email, adminName, passHash, tNow),
    env.DB
      .prepare("INSERT INTO kv(k,v,updated_at) VALUES('primary_admin_email',?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_at=excluded.updated_at")
      .bind(JSON.stringify(email), tNow),
    env.DB
      .prepare("INSERT OR REPLACE INTO admin_roles(user_id,email,role,granted_by,created_at) VALUES(?,?,'primary_admin','secret_claim',?)")
      .bind(adminId, email, tNow)
  ]);

  setResolvedPrimaryAdminEmail(email);
  invalidateAdminRoleCache();
  invalidateAdminStatsCache();

  const userObj = {
    id: adminId,
    email,
    name: adminName,
    isAdmin: true,
    isPrimaryAdmin: true,
    adminTier: 'primary',
    role: 'admin'
  };
  const sess = await sessionCookie(env, url, adminId, userObj);
  return json({ ok: true, user: userObj, token: sess.token }, 200, { 'set-cookie': sess.cookie });
}

export async function resetStart(req, env) {
  getAuthSecret(env);
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  const email = cleanEmail((await readJson(req)).email);
  if (!isEmail(email)) throw new HttpError(400, 'ایمیل معتبر نیست.');
  await authRateLimits(req, env, email, 'rst', 3, { strict: true });
  await rateLimit(env, `otp_reset_hour:${email}`, 5, 3600, true, { strict: true });
  const u = await env.DB.prepare('SELECT id FROM users WHERE email=?').bind(email).first();
  if (!u || (await isUserSuspended(env, u.id, email, true))) {
    return json({ ok: true });
  }
  try {
    await mailCode(
      env,
      email,
      'کد بازیابی رمز عبور',
      'برای تعیین رمز عبور جدید این کد را وارد کن.',
      await issueCode(env, email, 'reset', null),
      'reset'
    );
  } catch (e) {
    throw mailFailed(e);
  }
  return json({ ok: true });
}

export async function resetVerify(req, env) {
  getAuthSecret(env);
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  const b = await readJson(req);
  const email = cleanEmail(b.email);
  if (!isEmail(email)) throw new HttpError(400, 'ایمیل معتبر نیست.');
  await authRateLimits(req, env, email, 'rstv', 10);
  await checkCode(env, email, 'reset', b.code);
  const u = await env.DB.prepare('SELECT id FROM users WHERE email=?').bind(email).first();
  if (!u) throw new HttpError(400, 'مرحلهٔ بازیابی منقضی شده است؛ از اول شروع کن.');
  if (await isUserSuspended(env, u.id, email, true)) {
    throw new HttpError(403, 'حساب کاربری شما مسدود شده است.');
  }
  const token = rand(24);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM otp_codes WHERE email=? AND purpose='reset_ok'").bind(email),
    env.DB
      .prepare("INSERT INTO otp_codes(email,purpose,code_hash,expires_at,created_at) VALUES(?,'reset_ok',?,?,?)")
      .bind(email, await sha256(token), nowS() + 600, nowS())
  ]);
  return json({ ok: true, resetToken: token });
}

export async function resetFinish(req, env, url) {
  getAuthSecret(env);
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  const b = await readJson(req);
  const email = cleanEmail(b.email);
  if (!isEmail(email)) throw new HttpError(400, 'ایمیل معتبر نیست.');
  if (!okPass(b.password)) throw new HttpError(400, 'رمز عبور باید حداقل ۸ کاراکتر باشد.');
  if (cleanEmail(b.password) === email) throw new HttpError(400, 'رمز عبور نمی‌تواند برابر با آدرس ایمیل باشد.');
  await authRateLimits(req, env, email, 'rstf', 10);
  const row = await env.DB
    .prepare("UPDATE otp_codes SET attempts=attempts+1 WHERE email=? AND purpose='reset_ok' AND expires_at>? AND attempts<5 RETURNING code_hash")
    .bind(email, nowS())
    .first();
  if (!row || !teq(await sha256(String(b.resetToken || '')), row.code_hash)) {
    throw new HttpError(400, 'مرحلهٔ بازیابی منقضی شده است؛ از اول شروع کن.');
  }
  const u = await env.DB.prepare('SELECT id,name FROM users WHERE email=?').bind(email).first();
  if (!u) throw new HttpError(400, 'مرحلهٔ بازیابی منقضی شده است؛ از اول شروع کن.');
  if (await isUserSuspended(env, u.id, email, true)) {
    throw new HttpError(403, 'حساب کاربری شما مسدود شده است.');
  }
  const used = await env.DB
    .prepare("DELETE FROM otp_codes WHERE email=? AND purpose='reset_ok' AND code_hash=? RETURNING email")
    .bind(email, row.code_hash)
    .first();
  if (!used) throw new HttpError(400, 'این درخواست قبلاً استفاده شده است.');
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET password_hash=? WHERE id=?').bind(await hashPassword(b.password, env), u.id),
    env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(u.id),
    env.DB.prepare("DELETE FROM otp_codes WHERE email=? AND purpose='reset_ok'").bind(email)
  ]);
  revokeUserSessions([u.id], email);
  const admStatus = await resolveAdminStatus(env, u.id, email, true);
  const userObj = {
    id: u.id,
    email,
    name: u.name || email.split('@')[0],
    isAdmin: admStatus.isAdmin,
    isPrimaryAdmin: admStatus.isPrimaryAdmin,
    adminTier: admStatus.adminTier,
    role: admStatus.role
  };
  const sess = await sessionCookie(env, url, u.id, userObj);
  return json({ ok: true, user: userObj, token: sess.token }, 200, { 'set-cookie': sess.cookie });
}
