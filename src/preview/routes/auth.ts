// Preview authentication and authenticated user routes (/api/me, /api/auth/*, /api/me/data, /api/me/alerts/:id/retry)
import crypto from 'node:crypto';
import type express from 'express';
import {
  teq,
  sha256Hex,
  cleanEmail,
  isEmail,
  okPass,
  normCode,
  getConfiguredAdminPassword as getSharedAdminPassword,
  getAdminSecret,
  hashPassword,
  cleanData,
  validateTransactions
} from '../../shared/security/index.js';
import { getClientIp, checkRateLimit } from '../middleware/security.ts';
import { saveAuthSessionToDisk } from '../storage/local-store.ts';
import {
  isEmailAdmin,
  getResolvedPrimaryAdminEmail,
  getAdminRoleMeta,
  verifyStoredPassword,
  shouldUpgradeStoredHash,
  pushAuditLog,
  createSessionForUser,
  clearSessionCookie,
  revokeUserSessions,
  extractRawSessionToken,
  resolveReqUser
} from '../auth/sessions.ts';
import { evaluateAlertsForRecord } from '../services/alerts.ts';
import { cleanUserData, validateHoldingsLedger } from '../services/user-data.ts';
import type { PreviewContext, StoredUser } from '../types.ts';

export function registerAuthAndUserRoutes(app: express.Express, ctx: PreviewContext) {
  app.get('/api/me', async (req, res) => {
    res.json({ user: await resolveReqUser(ctx, req) });
  });

  app.post('/api/auth/check-email', (req, res) => {
    const ip = getClientIp(req);
    const normalizedEmail = cleanEmail(req.body?.email);
    if (!isEmail(normalizedEmail) || normalizedEmail.length > 120) {
      return res.status(400).json({ error: 'ایمیل معتبر نیست.' });
    }
    if (
      !checkRateLimit(ctx, `check_email_ip:${ip}`, 25, 900) ||
      !checkRateLimit(ctx, `check_email:${ip}:${normalizedEmail}`, 12, 900)
    ) {
      return res.status(429).json({ error: 'تعداد درخواست‌ها بیش از حد مجاز است. لطفاً کمی صبر کنید.' });
    }
    const isEnvAdm = isEmailAdmin(ctx, normalizedEmail);
    const isPrimAdm = normalizedEmail === getResolvedPrimaryAdminEmail(ctx);
    const existing = ctx.systemUsers.find((u) => u.email.toLowerCase() === normalizedEmail);
    const storeRec = ctx.userStore[normalizedEmail];
    const hasActiveAccount = Boolean((existing && existing.passwordHash) || storeRec || isEnvAdm || isPrimAdm);
    if (hasActiveAccount) {
      return res.json({
        ok: true,
        exists: true,
        hasPassword: Boolean(existing?.passwordHash || (isEnvAdm && getSharedAdminPassword(ctx.config.env))),
        hasGoogle: false
      });
    }
    return res.json({
      ok: true,
      exists: false,
      allowRegister: existing?.role === 'admin' || ctx.systemSettings.allowNewRegistrations !== false
    });
  });

  app.post('/api/auth/login', async (req, res) => {
    const ip = getClientIp(req);
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'ایمیل و رمز عبور را وارد کنید.' });
    const normalizedEmail = cleanEmail(email);
    if (!isEmail(normalizedEmail) || normalizedEmail.length > 120) {
      return res.status(400).json({ error: 'ایمیل معتبر نیست.' });
    }
    if (
      !checkRateLimit(ctx, `login:${ip}:${normalizedEmail}`, 8, 900) ||
      !checkRateLimit(ctx, `login_ip:${ip}`, 20, 900)
    ) {
      return res.status(429).json({ error: 'تعداد تلاش‌های ورود بیش از حد مجاز است. لطفاً ۱۵ دقیقه صبر کنید.' });
    }

    const passStr = String(password);
    if (!okPass(passStr)) {
      return res.status(401).json({ error: 'ایمیل یا رمز عبور نادرست است.' });
    }

    let existing = ctx.systemUsers.find((u) => u.email.toLowerCase() === normalizedEmail);
    const meta = getAdminRoleMeta(ctx, normalizedEmail, existing?.role);

    if (existing && existing.status === 'suspended' && !meta.isPrimaryAdmin && !meta.envPinned) {
      return res.status(403).json({ error: 'حساب کاربری شما توسط مدیریت مسدود شده است.' });
    }

    if (meta.envPinned && !ctx.claimedPrimaryAdminEmail && isEmailAdmin(ctx, normalizedEmail)) {
      if (cleanEmail(passStr) === normalizedEmail) {
        return res.status(401).json({ error: 'استفاده از آدرس ایمیل به‌عنوان رمز عبور مدیر مجاز نیست.' });
      }
      const envAdminPass = getSharedAdminPassword(ctx.config.env);
      let adminAuthenticated = false;
      if (existing?.passwordHash && (await verifyStoredPassword(ctx, passStr, existing.passwordHash))) {
        adminAuthenticated = true;
        if (shouldUpgradeStoredHash(ctx, existing.passwordHash)) {
          existing.passwordHash = await hashPassword(passStr, ctx.config.env);
        }
      } else if ((!existing || !existing.passwordHash) && envAdminPass && teq(passStr, envAdminPass)) {
        adminAuthenticated = true;
        const newHash = await hashPassword(passStr, ctx.config.env);
        if (!existing) {
          const isPrimary = normalizedEmail === getResolvedPrimaryAdminEmail(ctx);
          existing = {
            id:
              isPrimary && !ctx.systemUsers.some((u) => u.id === 'u_admin')
                ? 'u_admin'
                : 'u_adm_' + crypto.randomBytes(6).toString('hex'),
            name: isPrimary ? 'مدیر کل دارایی' : normalizedEmail.split('@')[0],
            email: normalizedEmail,
            role: 'admin',
            status: 'active',
            registeredAt: 'هم‌اکنون',
            holdingsCount: 0,
            alertsCount: 0,
            lastLogin: 'هم‌اکنون',
            passwordHash: newHash
          };
          ctx.systemUsers.unshift(existing);
        } else {
          existing.passwordHash = newHash;
        }
      }
      if (!adminAuthenticated) {
        return res.status(401).json({ error: 'ایمیل یا رمز عبور نادرست است.' });
      }
    } else {
      if (!existing || !existing.passwordHash || !(await verifyStoredPassword(ctx, passStr, existing.passwordHash))) {
        return res.status(401).json({ error: 'ایمیل یا رمز عبور نادرست است.' });
      }
      if (shouldUpgradeStoredHash(ctx, existing.passwordHash)) {
        existing.passwordHash = await hashPassword(passStr, ctx.config.env);
      }
    }

    const targetUser = existing!;
    targetUser.lastLogin = 'هم‌اکنون';
    const sessionUser = await createSessionForUser(ctx, res, req, targetUser);
    saveAuthSessionToDisk(ctx);

    pushAuditLog(
      ctx,
      'auth',
      `ورود موفق کاربر: ${sessionUser.email} (${sessionUser.isAdmin ? 'سطح دسترسی: مدیر ارشد' : 'کاربر'})`
    );
    res.json({ ok: true, user: sessionUser });
  });

  app.post('/api/auth/claim-admin', async (req, res) => {
    const ip = getClientIp(req);
    if (!checkRateLimit(ctx, `claim_admin:${ip}`, 10, 900)) {
      return res.status(429).json({ error: 'تعداد تلاش‌ها بیش از حد مجاز است. کمی صبر کنید.' });
    }
    const configuredSecret = getAdminSecret(ctx.config.env);
    if (!configuredSecret) {
      return res.status(403).json({ error: 'سیکرت مدیر کل روی سرور تنظیم نشده است.' });
    }
    const { secret, email, password, name } = req.body || {};
    const secretStr = String(secret || '').trim();
    if (!secretStr || !teq(secretStr, configuredSecret)) {
      return res.status(401).json({ error: 'سیکرت ادمین کل نامعتبر است.' });
    }
    if (getResolvedPrimaryAdminEmail(ctx)) {
      return res.status(409).json({
        error: 'مدیر اصلی سیستم قبلاً انتخاب شده است. ادمین‌های بعدی فقط از داخل پنل مدیریت تعریف می‌شوند.'
      });
    }
    const normalizedEmail = cleanEmail(email);
    if (!isEmail(normalizedEmail) || normalizedEmail.length > 120) {
      return res.status(400).json({ error: 'ایمیل معتبر نیست.' });
    }
    const rawName = String(name || '').trim().slice(0, 40);
    if (rawName && rawName.length < 2) {
      return res.status(400).json({ error: 'نام باید حداقل ۲ کاراکتر باشد.' });
    }
    const passStr = String(password || '').slice(0, 128);
    if (!okPass(passStr)) {
      return res.status(400).json({ error: 'رمز عبور باید حداقل ۸ کاراکتر باشد.' });
    }
    if (cleanEmail(passStr) === normalizedEmail) {
      return res.status(400).json({ error: 'رمز عبور نمی‌تواند برابر با آدرس ایمیل باشد.' });
    }

    let target = ctx.systemUsers.find((u) => u.email.toLowerCase() === normalizedEmail);
    if (target && target.status === 'suspended') {
      return res.status(403).json({ error: 'حساب کاربری شما مسدود شده است.' });
    }
    const passHash = await hashPassword(passStr, ctx.config.env);
    ctx.claimedPrimaryAdminEmail = normalizedEmail;
    if (target) {
      target.name = rawName || target.name || 'مدیر کل دارایی';
      target.role = 'admin';
      target.status = 'active';
      target.passwordHash = passHash;
      target.lastLogin = 'هم‌اکنون';
    } else {
      target = {
        id: !ctx.systemUsers.some((u) => u.id === 'u_admin')
          ? 'u_admin'
          : 'u_adm_' + crypto.randomBytes(6).toString('hex'),
        name: rawName || 'مدیر کل دارایی',
        email: normalizedEmail,
        role: 'admin',
        status: 'active',
        registeredAt: 'هم‌اکنون',
        holdingsCount: 0,
        alertsCount: 0,
        lastLogin: 'هم‌اکنون',
        passwordHash: passHash
      };
      ctx.systemUsers.unshift(target);
    }
    const sessionUser = await createSessionForUser(ctx, res, req, target);
    saveAuthSessionToDisk(ctx);

    pushAuditLog(ctx, 'admin', `مدیر اصلی سیستم (${normalizedEmail}) با سیکرت فعال شد.`);
    res.json({ ok: true, user: sessionUser });
  });

  app.post('/api/auth/register/start', async (req, res) => {
    if (ctx.systemSettings.maintenance) {
      return res.status(503).json({ error: 'سامانه موقتاً در حال بروزرسانی و نگهداری است.' });
    }
    const ip = getClientIp(req);
    const { email, name, password } = req.body || {};
    if (!email || !name || !password) return res.status(400).json({ error: 'نام، ایمیل و رمز عبور را کامل وارد کنید.' });
    const normalizedEmail = cleanEmail(email);
    if (!isEmail(normalizedEmail) || normalizedEmail.length > 120) {
      return res.status(400).json({ error: 'ایمیل معتبر نیست.' });
    }
    const existingPre = ctx.systemUsers.find((u) => u.email.toLowerCase() === normalizedEmail);
    const isPreSelectedAdmin =
      isEmailAdmin(ctx, normalizedEmail) || (existingPre?.role === 'admin' && !existingPre?.passwordHash);
    if (!ctx.systemSettings.allowNewRegistrations && !isPreSelectedAdmin) {
      return res.status(403).json({ error: 'ثبت‌نام کاربران جدید موقتاً توسط مدیریت غیرفعال شده است.' });
    }
    const cleanName = String(name).trim().slice(0, 80);
    const passStr = String(password);
    if (cleanName.length < 2) return res.status(400).json({ error: 'نام باید حداقل ۲ کاراکتر باشد.' });
    if (!okPass(passStr)) return res.status(400).json({ error: 'رمز عبور باید حداقل ۸ کاراکتر باشد.' });
    if (cleanEmail(passStr) === normalizedEmail) {
      return res.status(400).json({ error: 'رمز عبور نمی‌تواند برابر با آدرس ایمیل باشد.' });
    }
    if (
      !checkRateLimit(ctx, `reg_start:${ip}:${normalizedEmail}`, 5, 900) ||
      !checkRateLimit(ctx, `reg_ip:${ip}`, 15, 900) ||
      !checkRateLimit(ctx, `otp_hour:${normalizedEmail}`, 5, 3600)
    ) {
      return res.status(429).json({ error: 'تعداد درخواست‌های ثبت‌نام بیش از حد مجاز است. کمی صبر کنید.' });
    }
    if (existingPre && existingPre.passwordHash) {
      return res.json({ ok: true });
    }

    const code = String(crypto.randomInt(100000, 1000000));
    ctx.pendingOtps[`register:${normalizedEmail}`] = {
      codeHash: await sha256Hex(code),
      expires: Date.now() + 10 * 60 * 1000,
      attempts: 0,
      name: cleanName,
      passwordHash: await hashPassword(passStr, ctx.config.env)
    };

    pushAuditLog(ctx, 'auth', `کد تأیید عضویت برای ${normalizedEmail} صادر شد.`);
    res.json({ ok: true });
  });

  app.post('/api/auth/register/verify', async (req, res) => {
    if (ctx.systemSettings.maintenance) {
      return res.status(503).json({ error: 'سامانه موقتاً در حال بروزرسانی و نگهداری است.' });
    }
    const ip = getClientIp(req);
    const { email, code } = req.body || {};
    if (!email || !code) return res.status(400).json({ error: 'اطلاعات ناقص است.' });
    const normalizedEmail = cleanEmail(email);
    const existingPre = ctx.systemUsers.find((u) => u.email.toLowerCase() === normalizedEmail);
    const isPreSelectedAdmin =
      isEmailAdmin(ctx, normalizedEmail) || (existingPre?.role === 'admin' && !existingPre?.passwordHash);
    if (!ctx.systemSettings.allowNewRegistrations && !isPreSelectedAdmin) {
      return res.status(403).json({ error: 'ثبت‌نام کاربران جدید موقتاً توسط مدیریت غیرفعال شده است.' });
    }
    const cleanCode = normCode(code);
    if (!checkRateLimit(ctx, `reg_verify:${ip}:${normalizedEmail}`, 8, 900)) {
      return res.status(429).json({ error: 'تلاش‌های ناموفق بیش از حد مجاز است. لطفاً کمی صبر کنید.' });
    }

    const otpRec = ctx.pendingOtps[`register:${normalizedEmail}`];
    if (!otpRec || otpRec.expires < Date.now()) {
      delete ctx.pendingOtps[`register:${normalizedEmail}`];
      return res.status(400).json({ error: 'کد تأیید منقضی شده یا نامعتبر است.' });
    }
    otpRec.attempts += 1;
    if (otpRec.attempts > 5) {
      delete ctx.pendingOtps[`register:${normalizedEmail}`];
      return res.status(400).json({ error: 'تعداد تلاش‌های مجاز برای این کد به پایان رسید. کد جدید دریافت کنید.' });
    }
    if (cleanCode.length !== 6 || !teq(await sha256Hex(cleanCode), otpRec.codeHash)) {
      return res.status(400).json({ error: 'کد تأیید نادرست است.' });
    }

    delete ctx.pendingOtps[`register:${normalizedEmail}`];
    const isAdmin = isEmailAdmin(ctx, normalizedEmail);

    let existing: StoredUser | undefined = ctx.systemUsers.find((u) => u.email.toLowerCase() === normalizedEmail);
    if (!existing) {
      existing = {
        id: 'u_' + Date.now(),
        name: otpRec.name || normalizedEmail.split('@')[0],
        email: normalizedEmail,
        role: isAdmin ? 'admin' : 'user',
        status: 'active',
        registeredAt: 'هم‌اکنون',
        holdingsCount: 0,
        alertsCount: 0,
        lastLogin: 'هم‌اکنون',
        passwordHash: otpRec.passwordHash || (await hashPassword(crypto.randomBytes(16).toString('hex'), ctx.config.env))
      };
      ctx.systemUsers.push(existing);
    }

    const sessionUser = await createSessionForUser(ctx, res, req, existing);
    saveAuthSessionToDisk(ctx);

    pushAuditLog(ctx, 'auth', `ثبت‌نام و ورود موفق کاربر جدید: ${normalizedEmail}`);
    res.json({ ok: true, user: sessionUser });
  });

  app.post('/api/auth/reset/start', async (req, res) => {
    if (ctx.systemSettings.maintenance) {
      return res.status(503).json({ error: 'سامانه موقتاً در حال بروزرسانی و نگهداری است.' });
    }
    const ip = getClientIp(req);
    const { email } = req.body || {};
    if (!email) return res.status(400).json({ error: 'ایمیل را وارد کنید.' });
    const normalizedEmail = cleanEmail(email);
    if (!isEmail(normalizedEmail)) return res.status(400).json({ error: 'ایمیل معتبر نیست.' });
    if (
      !checkRateLimit(ctx, `reset_start:${ip}:${normalizedEmail}`, 5, 900) ||
      !checkRateLimit(ctx, `reset_ip:${ip}`, 15, 900) ||
      !checkRateLimit(ctx, `otp_hour:${normalizedEmail}`, 5, 3600)
    ) {
      return res.status(429).json({ error: 'تعداد درخواست‌های بازیابی بیش از حد مجاز است. کمی صبر کنید.' });
    }
    const existingUser = ctx.systemUsers.find((u) => u.email.toLowerCase() === normalizedEmail);
    const exists = !!existingUser || !!ctx.userStore[normalizedEmail];
    if (!exists || existingUser?.status === 'suspended') {
      return res.json({ ok: true });
    }
    const code = String(crypto.randomInt(100000, 1000000));
    ctx.pendingOtps[`reset:${normalizedEmail}`] = {
      codeHash: await sha256Hex(code),
      expires: Date.now() + 10 * 60 * 1000,
      attempts: 0
    };

    pushAuditLog(ctx, 'auth', `درخواست بازیابی رمز عبور برای ${normalizedEmail} ثبت شد.`);
    res.json({ ok: true });
  });

  app.post('/api/auth/reset/verify', async (req, res) => {
    if (ctx.systemSettings.maintenance) {
      return res.status(503).json({ error: 'سامانه موقتاً در حال بروزرسانی و نگهداری است.' });
    }
    const ip = getClientIp(req);
    const { email, code } = req.body || {};
    if (!email || !code) return res.status(400).json({ error: 'اطلاعات ناقص است.' });
    const normalizedEmail = cleanEmail(email);
    const cleanCode = normCode(code);
    if (!checkRateLimit(ctx, `reset_verify:${ip}:${normalizedEmail}`, 8, 900)) {
      return res.status(429).json({ error: 'تلاش‌های ناموفق بیش از حد مجاز است.' });
    }

    const otpRec = ctx.pendingOtps[`reset:${normalizedEmail}`];
    if (!otpRec || otpRec.expires < Date.now()) {
      delete ctx.pendingOtps[`reset:${normalizedEmail}`];
      return res.status(400).json({ error: 'کد بازیابی منقضی شده یا نامعتبر است.' });
    }
    otpRec.attempts += 1;
    if (otpRec.attempts > 5) {
      delete ctx.pendingOtps[`reset:${normalizedEmail}`];
      return res.status(400).json({ error: 'تعداد تلاش‌های مجاز برای این کد به پایان رسید.' });
    }
    if (cleanCode.length !== 6 || !teq(await sha256Hex(cleanCode), otpRec.codeHash)) {
      return res.status(400).json({ error: 'کد تأیید نادرست است.' });
    }

    delete ctx.pendingOtps[`reset:${normalizedEmail}`];
    const resetUser = ctx.systemUsers.find((x) => x.email.toLowerCase() === normalizedEmail);
    if (resetUser?.status === 'suspended') {
      return res.status(403).json({ error: 'حساب کاربری شما مسدود شده است.' });
    }
    const rawResetToken = 'rst_' + crypto.randomBytes(24).toString('hex');
    ctx.pendingResets[normalizedEmail] = {
      tokenHash: await sha256Hex(rawResetToken),
      expires: Date.now() + 10 * 60 * 1000
    };
    res.json({ ok: true, resetToken: rawResetToken });
  });

  app.post('/api/auth/reset/finish', async (req, res) => {
    if (ctx.systemSettings.maintenance) {
      return res.status(503).json({ error: 'سامانه موقتاً در حال بروزرسانی و نگهداری است.' });
    }
    const ip = getClientIp(req);
    const { email, resetToken, password } = req.body || {};
    if (!email || !resetToken || !password) {
      return res.status(400).json({ error: 'اطلاعات بازیابی رمز عبور ناقص است.' });
    }
    const normalizedEmail = cleanEmail(email);
    if (!checkRateLimit(ctx, `reset_finish:${ip}:${normalizedEmail}`, 5, 900)) {
      return res.status(429).json({ error: 'تعداد درخواست‌ها بیش از حد مجاز است.' });
    }
    const resetRec = ctx.pendingResets[normalizedEmail];
    if (!resetRec || resetRec.expires < Date.now() || !teq(await sha256Hex(String(resetToken)), resetRec.tokenHash)) {
      return res.status(400).json({ error: 'توکن بازیابی رمز عبور نامعتبر یا منقضی شده است.' });
    }

    const passStr = String(password);
    if (!okPass(passStr)) {
      return res.status(400).json({ error: 'رمز عبور جدید باید حداقل ۸ کاراکتر باشد.' });
    }
    if (cleanEmail(passStr) === normalizedEmail) {
      return res.status(400).json({ error: 'رمز عبور نمی‌تواند برابر با آدرس ایمیل باشد.' });
    }

    delete ctx.pendingResets[normalizedEmail];
    const u = ctx.systemUsers.find((x) => x.email.toLowerCase() === normalizedEmail);
    if (!u) {
      return res.status(404).json({ error: 'کاربر یافت نشد.' });
    }
    if (u.status === 'suspended') {
      return res.status(403).json({ error: 'حساب کاربری شما مسدود شده است.' });
    }

    u.passwordHash = await hashPassword(passStr, ctx.config.env);
    revokeUserSessions(ctx, normalizedEmail);
    const sessionUser = await createSessionForUser(ctx, res, req, u);
    saveAuthSessionToDisk(ctx);

    pushAuditLog(ctx, 'auth', `رمز عبور کاربر ${normalizedEmail} با موفقیت بازنشانی شد.`);
    res.json({ ok: true, user: sessionUser });
  });

  app.post('/api/auth/logout', async (req, res) => {
    const rawToken = extractRawSessionToken(req);
    if (rawToken && rawToken.includes('.')) {
      const baseSid = rawToken.slice(0, rawToken.indexOf('.'));
      if (baseSid) {
        const sidHash = await sha256Hex(baseSid);
        ctx.activeSessions.delete(sidHash);
        ctx.revokedSessions.add(sidHash);
      }
    }
    clearSessionCookie(res, req);
    res.json({ ok: true });
  });

  app.delete('/api/me', async (req, res) => {
    const u = await resolveReqUser(ctx, req);
    if (!u) {
      return res.status(401).json({ error: 'ابتدا وارد حساب کاربری خود شوید.' });
    }
    if (u.isPrimaryAdmin || u.id === 'u_admin' || cleanEmail(u.email) === getResolvedPrimaryAdminEmail(ctx)) {
      return res.status(403).json({ error: 'حساب مدیر اصلی سیستم قابل حذف نیست.' });
    }
    if (ctx.systemSettings.maintenance && !u.isAdmin && !isEmailAdmin(ctx, u.email)) {
      return res.status(503).json({ error: 'سامانه موقتاً در حال بروزرسانی و نگهداری است.' });
    }
    const email = u.email.toLowerCase();
    delete ctx.userStore[email];
    revokeUserSessions(ctx, email);
    const idx = ctx.systemUsers.findIndex((usr) => usr.email.toLowerCase() === email);
    if (idx !== -1) ctx.systemUsers.splice(idx, 1);
    saveAuthSessionToDisk(ctx);
    clearSessionCookie(res, req);
    res.json({ ok: true });
  });

  app.get('/api/me/data', async (req, res) => {
    const u = await resolveReqUser(ctx, req);
    if (!u) {
      return res.status(401).json({ error: 'ابتدا وارد حساب کاربری خود شوید.' });
    }
    const email = u.email.toLowerCase();
    const target = ctx.userStore[email];
    if (target?.data?.alerts) {
      if (evaluateAlertsForRecord(ctx, target.data.alerts, email)) {
        target.updatedAt = Math.max(Date.now() * 1000, (Number(target.updatedAt) || 0) + 1);
        target.revision = (Number(target.revision) || 1) + 1;
        saveAuthSessionToDisk(ctx);
      }
    }
    const clientRev = req.query?.rev;
    if (target && clientRev !== undefined && Number(target.updatedAt) > 0 && String(target.updatedAt) === String(clientRev)) {
      return res.json({
        ok: true,
        status: 'unchanged',
        unchanged: true,
        exists: true,
        updatedAt: target.updatedAt
      });
    }
    if (target) {
      return res.json({
        ok: true,
        status: 'loaded',
        ...target
      });
    }
    res.json({
      ok: true,
      status: 'empty',
      exists: false,
      revision: 0,
      updatedAt: 0,
      data: {
        holdings: [],
        watch: [],
        featured: [],
        alerts: [],
        settings: {}
      }
    });
  });

  app.put('/api/me/data', async (req, res) => {
    const u = await resolveReqUser(ctx, req);
    if (!u) {
      return res.status(401).json({ error: 'ابتدا وارد حساب کاربری خود شوید.' });
    }
    if (ctx.systemSettings.maintenance && !u.isAdmin && !isEmailAdmin(ctx, u.email)) {
      return res.status(503).json({ error: 'سامانه موقتاً در حال بروزرسانی و نگهداری است.' });
    }
    const body = req.body || {};
    const email = u.email.toLowerCase();
    const prevRec = ctx.userStore[email];
    const currentRev = Number(prevRec?.updatedAt) || 0;
    const hasBaseRev = body.baseRevision !== undefined && body.baseRevision !== null;
    if (hasBaseRev && Number(body.baseRevision) !== currentRev) {
      return res.status(409).json({
        error: 'نسخه داده‌های شما قدیمی است؛ اطلاعات جدید دریافت شد.',
        exists: Boolean(prevRec),
        data: prevRec?.data || { holdings: [], watch: [], featured: [], alerts: [], settings: {} },
        updatedAt: currentRev
      });
    }

    const c = cleanData(body);
    try {
      validateTransactions(c.holdings);
    } catch (err: any) {
      return res.status(400).json({ error: err?.message || 'معامله معتبر نیست.' });
    }
    const cleaned = cleanUserData(body, prevRec?.data?.alerts || []);
    const ledgerErr = validateHoldingsLedger(cleaned.holdings);
    if (ledgerErr) {
      return res.status(400).json({ error: ledgerErr });
    }

    const nextRev = (Number(prevRec?.revision) || 0) + 1;
    if (Array.isArray(cleaned.alerts)) {
      evaluateAlertsForRecord(ctx, cleaned.alerts, email);
    }

    const updated = {
      ok: true,
      status: 'loaded',
      exists: true,
      revision: nextRev,
      updatedAt: Math.max(Date.now() * 1000, currentRev + 1),
      data: cleaned
    };

    ctx.userStore[email] = updated;
    const usr = ctx.systemUsers.find((x) => x.email.toLowerCase() === email);
    if (usr) {
      usr.holdingsCount = cleaned.holdings.length;
      usr.alertsCount = cleaned.alerts.length;
    }
    saveAuthSessionToDisk(ctx);

    res.json(updated);
  });

  app.post('/api/me/alerts/:id/retry', async (req, res) => {
    const u = await resolveReqUser(ctx, req);
    if (!u) {
      return res.status(401).json({ error: 'ابتدا وارد حساب کاربری خود شوید.' });
    }
    if (ctx.systemSettings.maintenance && !u.isAdmin && !isEmailAdmin(ctx, u.email)) {
      return res.status(503).json({ error: 'سامانه موقتاً در حال بروزرسانی و نگهداری است.' });
    }
    const email = u.email.toLowerCase();
    const alertId = String(req.params.id || '');
    const target = ctx.userStore[email];
    if (target?.data?.alerts && Array.isArray(target.data.alerts)) {
      for (const al of target.data.alerts) {
        if (String(al.id) === alertId) {
          al.triggeredAt = null;
          al.attempts = 0;
        }
      }
      evaluateAlertsForRecord(ctx, target.data.alerts, email);
      target.updatedAt = Math.max(Date.now() * 1000, (Number(target.updatedAt) || 0) + 1);
      target.revision = (Number(target.revision) || 1) + 1;
      saveAuthSessionToDisk(ctx);
    }
    res.json({ ok: true });
  });
}
