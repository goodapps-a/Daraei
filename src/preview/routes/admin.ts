// Preview admin panel routes and admin-only Worker bundle download route
import fs from 'node:fs';
import path from 'node:path';
import type express from 'express';
import {
  KV_SNAPSHOT_VERSION,
  UNSUPPORTED_WS_STATUS_REASON,
  formatFeed,
  isTehranMarketOpen,
  isWebSocketFeed,
  isSupportedWebSocketFeed
} from '../../shared/market/index.js';
import { fetchNobitexWsSnapshot } from '../../shared/providers/nobitex-ws.js';
import {
  cleanEmail,
  isEmail,
  okPass,
  hashPassword,
  isSafePublicUrl
} from '../../shared/security/index.js';
import { emptySparksSnapshot } from '../../shared/sparks/index.js';
import { getClientIp, checkRateLimit } from '../middleware/security.ts';
import { saveAuthSessionToDisk, removeDiskMarketCaches } from '../storage/local-store.ts';
import {
  isEmailAdmin,
  getAdminRoleMeta,
  createSessionForUser,
  revokeUserSessions,
  resolveReqUser,
  sanitizeUserForAdmin
} from '../auth/sessions.ts';
import { transferPreviewUserAssets } from '../services/user-data.ts';
import { updateAllPrices } from '../market/refresh.ts';
import { registerAdminCatalogRoutes } from './admin-catalog.ts';
import type { PreviewContext, StoredUser, SystemFeed } from '../types.ts';

const formatFeedResponse = (f: SystemFeed) => formatFeed(f);

export function registerAdminRoutes(app: express.Express, ctx: PreviewContext) {
  const normalizeServerFeeds = () => {
    ctx.systemFeeds.sort((a, b) => a.priority - b.priority);
    ctx.systemFeeds.forEach((f, idx) => {
      f.priority = idx + 1;
    });
  };

  // Download endpoint for the final Cloudflare Worker bundle (Admin-only)
  app.get('/api/download/worker.js', async (req, res) => {
    const u = await resolveReqUser(ctx, req);
    if (!u || !u.isAdmin) {
      return res.status(403).json({ error: 'دسترسی فقط برای مدیر سیستم مجاز است.' });
    }
    const candidatePaths = [
      path.join(process.cwd(), 'dist', 'worker.js'),
      path.join(ctx.paths.rootDir, 'dist', 'worker.js')
    ];
    for (const p of candidatePaths) {
      if (fs.existsSync(p)) {
        res.setHeader('content-disposition', 'attachment; filename="worker.js"');
        res.setHeader('content-type', 'application/javascript; charset=utf-8');
        return res.sendFile(p);
      }
    }
    return res.status(404).send('Worker file not built yet.');
  });

  // Admin Panel API guard
  app.use('/api/admin', async (req, res, next) => {
    const ip = getClientIp(req);
    if (!checkRateLimit(ctx, `admin:${ip}`, 60, 60)) {
      return res.status(429).json({ error: 'تعداد درخواست‌های پنل مدیریت بیش از حد مجاز است.' });
    }
    const u = await resolveReqUser(ctx, req);
    if (!u || !u.isAdmin) {
      return res.status(403).json({ error: 'دسترسی فقط برای مدیر سیستم مجاز است.' });
    }
    next();
  });

  app.get('/api/admin/overview', (_req, res) => {
    const now = Math.floor(Date.now() / 1000);
    const items = ctx.cachedPrices.items || {};
    const totalCrypto = Object.values(items).filter((i: any) => i.crypto).length;
    const totalDomestic = Object.values(items).filter((i: any) => i.kind === 'domestic').length;

    res.json({
      ok: true,
      system: {
        database: true,
        kv: 'local_file_snapshot',
        google: false,
        email: false,
        marketOpen: isTehranMarketOpen(now)
      },
      stats: {
        totalUsers: ctx.systemUsers.length,
        activeUsers: ctx.systemUsers.filter((u) => u.status === 'active').length,
        trackedHoldings: ctx.systemUsers.reduce((s, u) => s + u.holdingsCount, 0),
        totalAlerts: ctx.systemUsers.reduce((s, u) => s + u.alertsCount, 0),
        uptimeSeconds: process.uptime(),
        memoryMb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
        totalMarkets: Object.keys(items).length,
        totalCrypto,
        totalDomestic,
        lastSyncTime: ctx.lastFetchTime ? new Date(ctx.lastFetchTime * 1000).toLocaleTimeString('fa-IR') : '—'
      },
      feeds: [...ctx.systemFeeds].sort((a, b) => a.priority - b.priority).map(formatFeedResponse),
      broadcast: ctx.broadcastMessage
    });
  });

  app.get('/api/admin/feeds', (_req, res) => {
    normalizeServerFeeds();
    const sorted = [...ctx.systemFeeds].map(formatFeedResponse);
    res.json({ ok: true, feeds: sorted });
  });

  app.post('/api/admin/feeds/add', (req, res) => {
    const { name, url } = req.body || {};
    const type = req.body?.type || req.body?.protocol || 'crypto';
    if (!name || !url) return res.status(400).json({ error: 'نام و آدرس ایندپوینت الزامی است.' });
    if (!isSafePublicUrl(String(url))) {
      return res.status(400).json({ error: 'فقط آدرس‌های عمومی و امن (https://) مجاز هستند.' });
    }
    if (isWebSocketFeed({ url: String(url), type })) {
      return res.status(400).json({ error: 'اتصال WebSocket در نسخه فعلی پشتیبانی نمی‌شود؛ لطفاً یک آدرس https:// معتبر وارد کنید.' });
    }
    normalizeServerFeeds();
    const maxPriority = ctx.systemFeeds.reduce((max, f) => Math.max(max, f.priority), 0);
    const newFeed: SystemFeed = {
      id: 'f_' + Date.now(),
      name: String(name).trim().slice(0, 80),
      url: String(url).trim().slice(0, 300),
      type: ['crypto', 'domestic', 'tether'].includes(type) ? type : 'crypto',
      status: 'active',
      pingMs: 0,
      reliability: '100%',
      priority: maxPriority + 1,
      custom: true
    };
    ctx.systemFeeds.push(newFeed);
    normalizeServerFeeds();
    ctx.systemAuditLogs.unshift({
      id: Date.now(),
      time: 'هم‌اکنون',
      type: 'admin',
      msg: `فید وب‌سرویس جدید ${newFeed.name} با اولویت ${newFeed.priority} اضافه گردید.`
    });
    res.json({ ok: true, feed: formatFeedResponse(newFeed), feeds: ctx.systemFeeds.map(formatFeedResponse) });
  });

  app.post('/api/admin/feeds/:id/toggle', (req, res) => {
    normalizeServerFeeds();
    const f = ctx.systemFeeds.find((x) => x.id === req.params.id);
    if (!f) return res.status(404).json({ error: 'فید یافت نشد.' });
    if (isWebSocketFeed(f)) {
      return res.status(400).json({ ok: false, unsupported: true, error: UNSUPPORTED_WS_STATUS_REASON });
    }
    f.status = f.status === 'active' ? 'inactive' : 'active';
    ctx.lastFetchTime = 0;
    if (ctx.cachedPrices) ctx.cachedPrices.checkedAt = 0;
    ctx.systemAuditLogs.unshift({
      id: Date.now(),
      time: 'هم‌اکنون',
      type: 'admin',
      msg: `وضعیت وب‌سرویس ${f.name} به ${f.status === 'active' ? 'فعال' : 'غیرفعال'} تغییر یافت.`
    });
    res.json({ ok: true, feed: formatFeedResponse(f), feeds: ctx.systemFeeds.map(formatFeedResponse) });
  });

  app.post('/api/admin/feeds/:id/move-up', (req, res) => {
    normalizeServerFeeds();
    const idx = ctx.systemFeeds.findIndex((x) => x.id === req.params.id);
    if (idx > 0) {
      [ctx.systemFeeds[idx - 1], ctx.systemFeeds[idx]] = [ctx.systemFeeds[idx], ctx.systemFeeds[idx - 1]];
      normalizeServerFeeds();
      ctx.lastFetchTime = 0;
      if (ctx.cachedPrices) ctx.cachedPrices.checkedAt = 0;
      ctx.systemAuditLogs.unshift({
        id: Date.now(),
        time: 'هم‌اکنون',
        type: 'admin',
        msg: `اولویت فید ${ctx.systemFeeds[idx - 1].name} به رتبه ${ctx.systemFeeds[idx - 1].priority} ارتقا یافت.`
      });
    }
    const result = ctx.systemFeeds.map(formatFeedResponse);
    res.json({ ok: true, feeds: result });
  });

  app.post('/api/admin/feeds/:id/move-down', (req, res) => {
    normalizeServerFeeds();
    const idx = ctx.systemFeeds.findIndex((x) => x.id === req.params.id);
    if (idx !== -1 && idx < ctx.systemFeeds.length - 1) {
      [ctx.systemFeeds[idx], ctx.systemFeeds[idx + 1]] = [ctx.systemFeeds[idx + 1], ctx.systemFeeds[idx]];
      normalizeServerFeeds();
      ctx.lastFetchTime = 0;
      if (ctx.cachedPrices) ctx.cachedPrices.checkedAt = 0;
      ctx.systemAuditLogs.unshift({
        id: Date.now(),
        time: 'هم‌اکنون',
        type: 'admin',
        msg: `اولویت فید ${ctx.systemFeeds[idx + 1].name} به رتبه ${ctx.systemFeeds[idx + 1].priority} تنزل یافت.`
      });
    }
    const result = ctx.systemFeeds.map(formatFeedResponse);
    res.json({ ok: true, feeds: result });
  });

  app.delete('/api/admin/feeds/:id', (req, res) => {
    const idx = ctx.systemFeeds.findIndex((x) => x.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'فید یافت نشد.' });
    const [removed] = ctx.systemFeeds.splice(idx, 1);
    normalizeServerFeeds();
    ctx.lastFetchTime = 0;
    if (ctx.cachedPrices) ctx.cachedPrices.checkedAt = 0;
    ctx.systemAuditLogs.unshift({
      id: Date.now(),
      time: 'هم‌اکنون',
      type: 'admin',
      msg: `فید وب‌سرویس ${removed.name} توسط مدیر حذف شد.`
    });
    res.json({ ok: true, feeds: ctx.systemFeeds.map(formatFeedResponse) });
  });

  app.post('/api/admin/feeds/:id/test', async (req, res) => {
    const f = ctx.systemFeeds.find((x) => x.id === req.params.id);
    if (!f) return res.status(404).json({ error: 'فید یافت نشد.' });
    if (isSupportedWebSocketFeed(f)) {
      const wsStart = performance.now();
      const wsRes = await fetchNobitexWsSnapshot({ url: f.url || undefined, timeoutMs: 4500 });
      const wsPing = Math.max(1, Math.round(performance.now() - wsStart));
      if (wsRes.ok) f.pingMs = wsPing;
      return res.json({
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
      return res.json({
        ok: false,
        unsupported: true,
        pingMs: null,
        timerLimited: false,
        httpStatus: 0,
        error: UNSUPPORTED_WS_STATUS_REASON
      });
    }
    if (!isSafePublicUrl(f.url)) {
      return res.status(400).json({ error: 'آدرس فید نامعتبر یا غیرمجاز است.' });
    }
    const start = performance.now();
    let ok = false;
    let status = 0;
    const pingUrlSafe = async (targetUrl: string) => {
      let cur = targetUrl;
      for (let hop = 0; hop < 4; hop++) {
        if (!isSafePublicUrl(cur)) return { ok: false, status: 0 };
        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), 5000);
        try {
          const resp = await fetch(cur, {
            method: 'GET',
            headers: {
              'cache-control': 'no-cache',
              pragma: 'no-cache',
              'user-agent': 'Mozilla/5.0 (compatible; Darayi/1.0)',
              accept: 'application/json, text/plain, text/html;q=0.9, */*;q=0.8'
            },
            redirect: 'manual',
            signal: ctrl.signal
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
          const st = resp.status;
          const isOk = resp.ok;
          try {
            const reader = resp.body?.getReader?.();
            if (reader) {
              await reader.read();
              await reader.cancel().catch(() => {});
            }
          } catch {}
          return { ok: isOk, status: st };
        } finally {
          clearTimeout(tid);
        }
      }
      return { ok: false, status: 0 };
    };
    try {
      if (f.url.startsWith('https://')) {
        const r = await pingUrlSafe(f.url);
        ok = r.ok;
        status = r.status;
      }
    } catch {
      ok = false;
      status = 0;
    }
    const rawPing = Math.round(performance.now() - start);
    const timerLimited = rawPing <= 0;
    const ping = rawPing > 0 ? rawPing : null;
    if (ping !== null) f.pingMs = ping;
    res.json({ ok, pingMs: ping, timerLimited, httpStatus: status });
  });

  app.get('/api/admin/users', (_req, res) => {
    res.json({ ok: true, users: ctx.systemUsers.map((u) => sanitizeUserForAdmin(ctx, u)) });
  });

  app.post('/api/admin/users/:id/toggle', async (req, res) => {
    const reqAdmin = await resolveReqUser(ctx, req);
    const u = ctx.systemUsers.find((x) => x.id === req.params.id);
    if (!u) return res.status(404).json({ error: 'کاربر یافت نشد.' });
    const meta = getAdminRoleMeta(ctx, u.email, u.role);
    if (meta.isPrimaryAdmin || meta.envPinned || (reqAdmin && u.id === reqAdmin.id)) {
      return res.status(400).json({ error: 'امکان تغییر وضعیت مدیر اصلی یا ادمین‌های ثابت وجود ندارد.' });
    }
    if (meta.isAdmin && !reqAdmin?.isPrimaryAdmin) {
      return res.status(403).json({ error: 'فقط مدیر اصلی سیستم می‌تواند وضعیت ادمین‌های ثانویه را تغییر دهد.' });
    }
    u.status = u.status === 'active' ? 'suspended' : 'active';
    if (u.status === 'suspended') {
      revokeUserSessions(ctx, u.email);
    }
    saveAuthSessionToDisk(ctx);
    ctx.systemAuditLogs.unshift({
      id: Date.now(),
      time: 'هم‌اکنون',
      type: 'system',
      msg: `وضعیت کاربر ${u.email} به ${u.status === 'active' ? 'فعال' : 'مسدود'} تغییر یافت.`
    });
    res.json({ ok: true, user: sanitizeUserForAdmin(ctx, u) });
  });

  app.post('/api/admin/users/:id/role', async (req, res) => {
    const reqAdmin = await resolveReqUser(ctx, req);
    if (!reqAdmin || !reqAdmin.isPrimaryAdmin) {
      return res.status(403).json({ error: 'تغییر سطح دسترسی ادمین فقط توسط مدیر اصلی سیستم مجاز است.' });
    }
    const u = ctx.systemUsers.find(
      (x) => x.id === req.params.id || x.email.toLowerCase() === decodeURIComponent(req.params.id).toLowerCase()
    );
    if (!u) return res.status(404).json({ error: 'کاربر یافت نشد.' });
    const nextRole = req.body?.role === 'admin' ? 'admin' : req.body?.role === 'user' ? 'user' : '';
    if (!nextRole) return res.status(400).json({ error: 'نقش درخواستی نامعتبر است.' });
    const meta = getAdminRoleMeta(ctx, u.email, u.role);
    if (meta.isPrimaryAdmin || u.id === reqAdmin.id) {
      return res.status(400).json({ error: 'نقش مدیر اصلی سیستم قابل تغییر نیست.' });
    }
    if (meta.envPinned && nextRole === 'user') {
      return res.status(400).json({ error: 'این ادمین از طریق تنظیمات محیطی سرور تعریف شده است و از پنل قابل لغو نیست.' });
    }
    if (nextRole === 'admin' && u.status === 'suspended') {
      return res.status(400).json({ error: 'ابتدا حساب کاربر را از حالت مسدود خارج کنید.' });
    }
    u.role = nextRole;
    const normEmail = cleanEmail(u.email);
    for (const sess of ctx.activeSessions.values()) {
      if (sess.email === normEmail) {
        sess.role = nextRole;
        sess.isAdmin = nextRole === 'admin';
      }
    }
    saveAuthSessionToDisk(ctx);
    ctx.systemAuditLogs.unshift({
      id: Date.now(),
      time: 'هم‌اکنون',
      type: 'admin',
      msg: `نقش کاربر ${u.email} به ${nextRole === 'admin' ? 'ادمین ثانویه' : 'کاربر عادی'} تغییر یافت.`
    });
    res.json({ ok: true, user: sanitizeUserForAdmin(ctx, u) });
  });

  app.get('/api/admin/logs', (_req, res) => {
    res.json({ ok: true, logs: ctx.systemAuditLogs });
  });

  app.post('/api/admin/logs/clear', (_req, res) => {
    ctx.systemAuditLogs = [
      { id: Date.now(), time: 'هم‌اکنون', type: 'system', msg: 'گزارش وقایع توسط مدیر سیستم پاکسازی شد.' }
    ];
    res.json({ ok: true });
  });

  app.post('/api/admin/users/add', async (req, res) => {
    const reqAdmin = await resolveReqUser(ctx, req);
    const { name, email, password, role } = req.body || {};
    if (!email) return res.status(400).json({ error: 'ایمیل الزامی است.' });
    const normalizedEmail = cleanEmail(email);
    if (!isEmail(normalizedEmail) || normalizedEmail.length > 120) {
      return res.status(400).json({ error: 'ایمیل معتبر نیست.' });
    }
    const requestedAdmin = role === 'admin';
    if (requestedAdmin && !reqAdmin?.isPrimaryAdmin) {
      return res.status(403).json({ error: 'فقط مدیر اصلی سیستم می‌تواند ادمین جدید در داشبورد انتخاب کند.' });
    }
    const pass = String(password || '').trim();
    if (!requestedAdmin && !okPass(pass)) {
      return res.status(400).json({ error: 'رمز عبور باید حداقل ۸ کاراکتر باشد.' });
    }
    if (pass && !okPass(pass)) {
      return res.status(400).json({ error: 'در صورت وارد کردن رمز عبور، طول آن باید حداقل ۸ کاراکتر باشد.' });
    }
    if (pass && cleanEmail(pass) === normalizedEmail) {
      return res.status(400).json({ error: 'رمز عبور نمی‌تواند برابر با آدرس ایمیل باشد.' });
    }
    const existing = ctx.systemUsers.find((u) => u.email.toLowerCase() === normalizedEmail);
    if (existing && !requestedAdmin) {
      return res.status(409).json({ error: 'این ایمیل قبلاً ثبت شده است.' });
    }
    if (existing && requestedAdmin) {
      if (name && String(name).trim()) {
        existing.name = String(name).trim().slice(0, 80);
      }
      if (pass) {
        existing.passwordHash = await hashPassword(pass, ctx.config.env);
      }
      existing.role = 'admin';
      existing.status = 'active';
      for (const sess of ctx.activeSessions.values()) {
        if (sess.email === normalizedEmail) {
          sess.role = 'admin';
          sess.isAdmin = true;
        }
      }
      saveAuthSessionToDisk(ctx);
      ctx.systemAuditLogs.unshift({
        id: Date.now(),
        time: 'هم‌اکنون',
        type: 'admin',
        msg: `کاربر ${existing.email} توسط مدیر اصلی به ادمین ثانویه ارتقا یافت.`
      });
      return res.json({ ok: true, user: sanitizeUserForAdmin(ctx, existing) });
    }
    const finalName = String(name || '').trim().slice(0, 80) || normalizedEmail.split('@')[0];
    const newUser: StoredUser = {
      id: 'u_' + Date.now(),
      name: finalName,
      email: normalizedEmail,
      role: requestedAdmin || isEmailAdmin(ctx, normalizedEmail) ? 'admin' : 'user',
      status: 'active',
      registeredAt: 'هم‌اکنون',
      holdingsCount: 0,
      alertsCount: 0,
      lastLogin: requestedAdmin && !pass ? 'انتخاب‌شده در پنل' : 'تازه ثبت‌نام‌شده',
      passwordHash: pass ? await hashPassword(pass, ctx.config.env) : ''
    };
    ctx.systemUsers.unshift(newUser);
    saveAuthSessionToDisk(ctx);
    ctx.systemAuditLogs.unshift({
      id: Date.now(),
      time: 'هم‌اکنون',
      type: 'admin',
      msg: requestedAdmin
        ? `ادمین ثانویه جدید (${newUser.email}) توسط مدیر اصلی در داشبورد انتخاب شد.`
        : `کاربر جدید با ایمیل ${newUser.email} توسط مدیر ایجاد شد.`
    });
    res.json({ ok: true, user: sanitizeUserForAdmin(ctx, newUser) });
  });

  app.post('/api/admin/users/transfer-assets', async (req, res) => {
    const reqAdmin = await resolveReqUser(ctx, req);
    if (!reqAdmin || !reqAdmin.isPrimaryAdmin) {
      return res.status(403).json({ error: 'انتقال امن دارایی بین حساب‌ها فقط توسط مدیر اصلی سیستم مجاز است.' });
    }
    const rawSource = String(req.body?.source || '').trim();
    const rawTarget = String(req.body?.target || '').trim();
    const dryRun = Boolean(req.body?.dryRun);
    if (!rawSource || !rawTarget) {
      return res.status(400).json({ error: 'شناسه یا ایمیل حساب مبدا و حساب مقصد الزامی است.' });
    }
    const result = transferPreviewUserAssets(ctx, rawSource, rawTarget, dryRun);
    return res.status(result.status).json(result.body);
  });

  app.post('/api/admin/password', async (req, res) => {
    const reqAdmin = await resolveReqUser(ctx, req);
    if (!reqAdmin || !reqAdmin.isAdmin) {
      return res.status(403).json({ error: 'دسترسی فقط برای مدیر سیستم مجاز است.' });
    }
    const newPassword = String(req.body?.newPassword || req.body?.password || '').trim();
    if (!okPass(newPassword)) {
      return res.status(400).json({ error: 'رمز عبور جدید باید بین ۸ تا ۱۲۸ کاراکتر باشد.' });
    }
    const targetEmail = cleanEmail(reqAdmin.email);
    if (targetEmail && cleanEmail(newPassword) === targetEmail) {
      return res.status(400).json({ error: 'رمز عبور مدیر نمی‌تواند برابر با آدرس ایمیل باشد.' });
    }
    const adminUser = ctx.systemUsers.find((u) => u.email.toLowerCase() === targetEmail);
    if (adminUser) {
      adminUser.passwordHash = await hashPassword(newPassword, ctx.config.env);
      revokeUserSessions(ctx, adminUser.email);
      await createSessionForUser(ctx, res, req, adminUser);
      saveAuthSessionToDisk(ctx);
    } else if (targetEmail) {
      revokeUserSessions(ctx, targetEmail);
    }
    ctx.systemAuditLogs.unshift({
      id: Date.now(),
      time: 'هم‌اکنون',
      type: 'admin',
      msg: `رمز عبور مدیر (${targetEmail}) با موفقیت تغییر یافت و نشست‌های قبلی باطل شدند.`
    });
    res.json({ ok: true });
  });

  app.get('/api/admin/settings', (_req, res) => {
    res.json({ ok: true, settings: ctx.systemSettings });
  });

  app.post('/api/admin/settings', (req, res) => {
    const body = req.body || {};
    ctx.systemSettings = {
      maintenance: Boolean(body.maintenance ?? ctx.systemSettings.maintenance),
      baseCurrency: body.baseCurrency === 'rial' ? 'rial' : 'toman',
      pollIntervalSec: Math.min(300, Math.max(5, Number(body.pollIntervalSec) || 15)),
      defaultFeePct: Math.min(10, Math.max(0, Number(body.defaultFeePct) || 0)),
      allowNewRegistrations: Boolean(body.allowNewRegistrations ?? ctx.systemSettings.allowNewRegistrations)
    };
    ctx.systemAuditLogs.unshift({
      id: Date.now(),
      time: 'هم‌اکنون',
      type: 'system',
      msg: 'تنظیمات کلان سامانه توسط مدیر به‌روزرسانی شد.'
    });
    res.json({ ok: true, settings: ctx.systemSettings });
  });

  app.post('/api/admin/clear-cache', async (req, res) => {
    const reqAdmin = await resolveReqUser(ctx, req);
    if (!reqAdmin || !reqAdmin.isAdmin) {
      return res.status(403).json({ error: 'دسترسی فقط برای مدیر سیستم مجاز است.' });
    }
    ctx.sparksCacheEpoch++;
    ctx.sparkBackfillCooldownUntil.clear();
    ctx.cachedPrices = { version: KV_SNAPSHOT_VERSION, items: {}, updatedAt: 0, checkedAt: 0, feeds: {} };
    ctx.cachedSparks = emptySparksSnapshot();
    ctx.lastFetchTime = 0;
    ctx.historyMemCache.clear();
    ctx.dailyArchiveMemCache.clear();
    ctx.domesticIntradayTicks.clear();
    ctx.domesticPrevCloseCache = null;
    ctx.domesticPrevCloseTime = 0;
    ctx.dynamicCryptoIconsCache = null;
    ctx.dynamicCryptoIconsTime = 0;
    ctx.dynamicCryptoIconsJob = null;
    removeDiskMarketCaches(ctx);
    ctx.systemAuditLogs.unshift({
      id: Date.now(),
      time: 'هم‌اکنون',
      type: 'system',
      msg: 'تمام لایه‌های کش موقت قیمت، نمودار و آیکون‌ها توسط مدیر تخلیه شد.'
    });
    res.json({ ok: true });
  });

  app.get('/api/admin/migrations', async (req, res) => {
    const reqAdmin = await resolveReqUser(ctx, req);
    if (!reqAdmin || !reqAdmin.isAdmin) {
      return res.status(403).json({ error: 'دسترسی فقط برای مدیر سیستم مجاز است.' });
    }
    res.json({
      ok: true,
      healthy: true,
      preview: true,
      missingTables: [],
      missingColumns: [],
      missingIndexes: [],
      migrations: [
        { version: '001_fix', status: 'applied' },
        { version: '002_admin_roles', status: 'applied' },
        { version: '003_legacy_columns', status: 'applied' },
        { version: '004_schema_reconcile', status: 'applied' }
      ]
    });
  });

  app.post('/api/admin/migrations/run', async (req, res) => {
    const reqAdmin = await resolveReqUser(ctx, req);
    if (!reqAdmin || !reqAdmin.isPrimaryAdmin) {
      return res.status(403).json({ error: 'اجرای دستی Migration فقط توسط مدیر اصلی سیستم مجاز است.' });
    }
    const status = {
      ok: true,
      healthy: true,
      preview: true,
      missingTables: [],
      missingColumns: [],
      missingIndexes: [],
      migrations: [
        { version: '001_fix', status: 'applied' },
        { version: '002_admin_roles', status: 'applied' },
        { version: '003_legacy_columns', status: 'applied' },
        { version: '004_schema_reconcile', status: 'applied' }
      ]
    };
    res.json({
      ok: true,
      preview: true,
      runResult: { ok: true, healthy: true, createdTables: [], addedColumns: [], createdIndexes: [], errors: [] },
      status
    });
  });

  app.post('/api/admin/refresh-prices', async (_req, res) => {
    await updateAllPrices(ctx, true);
    ctx.systemAuditLogs.unshift({
      id: Date.now(),
      time: 'هم‌اکنون',
      type: 'system',
      msg: 'به‌روزرسانی اجباری کلیه فیدهای قیمت توسط مدیر انجام شد.'
    });
    res.json({ ok: true, updatedAt: ctx.cachedPrices.updatedAt });
  });

  app.post('/api/admin/broadcast', (req, res) => {
    ctx.broadcastMessage = String(req.body?.message || '').trim().slice(0, 500);
    res.json({ ok: true, message: ctx.broadcastMessage });
  });

  registerAdminCatalogRoutes(app, ctx);
}
