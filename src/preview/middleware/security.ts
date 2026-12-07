// Express security middleware, client IP extraction, rate limiting, CSRF verification, and error handler
import type express from 'express';
import type { PreviewContext } from '../types.ts';

export function isPreviewRequest(req: express.Request): boolean {
  const host = String(req.headers.host || '').toLowerCase();
  const origin = String(req.headers.origin || req.headers.referer || '').toLowerCase();
  return (
    host.includes('.run.app') ||
    host.startsWith('localhost') ||
    host.startsWith('127.0.0.1') ||
    origin.includes('aistudio.google.com') ||
    origin.includes('.googleusercontent.com')
  );
}

export function securityHeadersMiddleware(req: express.Request, res: express.Response, next: express.NextFunction) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!isPreviewRequest(req)) {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  }
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  if (
    req.path.startsWith('/api/me') ||
    req.path.startsWith('/api/auth') ||
    req.path.startsWith('/api/admin') ||
    req.path.startsWith('/api/download')
  ) {
    res.setHeader('Cache-Control', 'no-store, no-cache, private, must-revalidate, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
  next();
}

export function getClientIp(req: express.Request): string {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.trim()) return cf.trim().slice(0, 64);
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim().slice(0, 64);
  return (req.socket?.remoteAddress || 'local').slice(0, 64);
}

export function checkRateLimit(ctx: PreviewContext, key: string, limit: number, windowSec: number): boolean {
  return ctx.rateLimiter.check(key, limit, windowSec).allowed;
}

export function verifyCsrf(req: express.Request): boolean {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return true;
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (secFetchSite === 'cross-site') return false;
  const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
  const allowedHosts = new Set([rawHost, String(req.headers.host || '').trim().toLowerCase()].filter(Boolean));
  const origin = String(req.headers.origin || '').trim();
  const referer = String(req.headers.referer || '').trim();
  if (origin) {
    if (origin === 'null') return false;
    try {
      const u = new URL(origin);
      if (allowedHosts.size && !allowedHosts.has(u.host.toLowerCase())) return false;
    } catch {
      return false;
    }
  } else if (referer) {
    try {
      const u = new URL(referer);
      if (allowedHosts.size && !allowedHosts.has(u.host.toLowerCase())) return false;
    } catch {
      return false;
    }
  }
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  const xrw = String(req.headers['x-requested-with'] || '').toLowerCase();
  if (!ct.includes('application/json') && xrw !== 'xmlhttprequest') return false;
  return true;
}

export function apiCsrfMiddleware(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!verifyCsrf(req)) {
    return res.status(403).json({ error: 'درخواست نامعتبر است (CSRF محافظت‌شده).' });
  }
  next();
}

export function globalErrorHandler(
  err: any,
  _req: express.Request,
  res: express.Response,
  _next: express.NextFunction
) {
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'حجم داده‌های ارسالی بیش از حد مجاز است.' });
  }
  if (err instanceof SyntaxError) {
    return res.status(400).json({ error: 'فرمت JSON ارسالی نامعتبر است.' });
  }
  return res.status(500).json({ error: 'خطای داخلی سرور رخ داده است.' });
}
