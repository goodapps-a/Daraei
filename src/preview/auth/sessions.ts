// Preview authentication helpers: password verification, role resolution, HMAC sessions, cookies, and audit logging
import crypto from 'node:crypto';
import type express from 'express';
import {
  teq,
  sha256Hex,
  hmacHex,
  cleanEmail,
  getPrimaryAdminEmail,
  isEmailAdmin as isEnvAdminEmail,
  verifyPassword,
  parsePbkdf2Hash,
  iterOf
} from '../../shared/security/index.js';
import { isPreviewRequest } from '../middleware/security.ts';
import type { PreviewContext, SessionRecord, StoredUser } from '../types.ts';

export function isEmailAdmin(ctx: PreviewContext, email: string): boolean {
  return isEnvAdminEmail(ctx.config.env, email);
}

export function getResolvedPrimaryAdminEmail(ctx: PreviewContext): string {
  return getPrimaryAdminEmail(ctx.config.env) || ctx.claimedPrimaryAdminEmail || '';
}

export function getAdminRoleMeta(ctx: PreviewContext, email: string, storedRole?: string) {
  const norm = cleanEmail(email);
  const primary = getResolvedPrimaryAdminEmail(ctx);
  const isPrimaryAdmin = Boolean(norm && primary && norm === primary);
  const isAdmin = isPrimaryAdmin || storedRole === 'admin';
  return {
    isAdmin,
    isPrimaryAdmin,
    adminTier: isAdmin ? (isPrimaryAdmin ? 'primary' : 'secondary') : null,
    envPinned: isPrimaryAdmin,
    role: (isAdmin ? 'admin' : 'user') as 'admin' | 'user'
  };
}

export async function verifyStoredPassword(
  ctx: PreviewContext,
  password: string,
  storedHash: string
): Promise<boolean> {
  if (!storedHash || typeof storedHash !== 'string') return false;
  if (parsePbkdf2Hash(storedHash)) {
    return verifyPassword(password, storedHash, ctx.config.env);
  }
  // پشتیبانی موقت از فرمت قدیمی ۳بخشی ذخیره‌شده در .auth-session.json و ارتقای خودکار هنگام ورود
  const parts = storedHash.split('$');
  if (parts.length === 3 && parts[0] === 'pbkdf2') {
    const [, salt, hash] = parts;
    const candidate = crypto.pbkdf2Sync(String(password), salt, 100000, 32, 'sha256').toString('hex');
    return teq(candidate, hash);
  }
  return false;
}

export function shouldUpgradeStoredHash(ctx: PreviewContext, storedHash: string): boolean {
  const parsed = parsePbkdf2Hash(storedHash);
  if (!parsed) return Boolean(storedHash && storedHash.startsWith('pbkdf2$'));
  return parsed.iter < iterOf(ctx.config.env);
}

export function pushAuditLog(ctx: PreviewContext, type: string, msg: string, maxLen = 40) {
  ctx.systemAuditLogs.unshift({
    id: Date.now(),
    time: 'هم‌اکنون',
    type,
    msg
  });
  if (maxLen > 0 && ctx.systemAuditLogs.length > maxLen) {
    ctx.systemAuditLogs.pop();
  }
}

export async function createSessionForUser(
  ctx: PreviewContext,
  res: express.Response,
  req: express.Request,
  user: StoredUser
) {
  const baseSid = crypto.randomBytes(32).toString('hex');
  const sig = await hmacHex(ctx.config.authSecret, baseSid);
  const signedToken = `${baseSid}.${sig}`;
  const sidHash = await sha256Hex(baseSid);
  const ttlSec = 60 * 60 * 24 * 14;
  const nowSec = Math.floor(Date.now() / 1000);
  const meta = getAdminRoleMeta(ctx, user.email, user.role);
  const sessionRec: SessionRecord = {
    sidHash,
    userId: user.id,
    email: user.email.toLowerCase(),
    name: user.name,
    role: meta.role,
    isAdmin: meta.isAdmin,
    expiresAt: nowSec + ttlSec
  };
  ctx.activeSessions.set(sidHash, sessionRec);
  const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const sameSiteAttr =
    isSecure && isPreviewRequest(req) ? 'SameSite=None; Secure' : `SameSite=Lax${isSecure ? '; Secure' : ''}`;
  res.setHeader('Set-Cookie', `sid=${signedToken}; Path=/; Max-Age=${ttlSec}; HttpOnly; ${sameSiteAttr}`);
  return {
    id: user.id,
    name: user.name,
    email: user.email.toLowerCase(),
    role: meta.role,
    isAdmin: meta.isAdmin,
    isPrimaryAdmin: meta.isPrimaryAdmin,
    adminTier: meta.adminTier
  };
}

export function clearSessionCookie(res: express.Response, req: express.Request) {
  const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const sameSiteAttr =
    isSecure && isPreviewRequest(req) ? 'SameSite=None; Secure' : `SameSite=Lax${isSecure ? '; Secure' : ''}`;
  res.setHeader('Set-Cookie', `sid=; Path=/; Max-Age=0; HttpOnly; ${sameSiteAttr}`);
}

export function revokeUserSessions(ctx: PreviewContext, email: string) {
  const norm = String(email || '').toLowerCase();
  for (const [sidHash, sess] of ctx.activeSessions.entries()) {
    if (sess.email === norm) {
      ctx.activeSessions.delete(sidHash);
      ctx.revokedSessions.add(sidHash);
    }
  }
}

export function extractRawSessionToken(req: express.Request): string {
  const cookieHeader = String(req.headers.cookie || '');
  const match = cookieHeader.match(/(?:^|;\s*)sid=([^;]+)/);
  if (match && match[1]) return decodeURIComponent(match[1].trim());
  const authHeader = String(req.headers.authorization || '');
  if (authHeader.startsWith('Bearer ')) return authHeader.slice(7).trim();
  return '';
}

export async function resolveReqUser(ctx: PreviewContext, req: express.Request) {
  const rawToken = extractRawSessionToken(req);
  if (!rawToken || !rawToken.includes('.')) return null;
  const dotIdx = rawToken.indexOf('.');
  const baseSid = rawToken.slice(0, dotIdx);
  const sig = rawToken.slice(dotIdx + 1);
  if (!baseSid || !sig) return null;
  const expectedSig = await hmacHex(ctx.config.authSecret, baseSid);
  if (!teq(sig, expectedSig)) return null;

  const sidHash = await sha256Hex(baseSid);
  if (ctx.revokedSessions.has(sidHash)) return null;

  const sess = ctx.activeSessions.get(sidHash);
  if (!sess) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  if (sess.expiresAt <= nowSec) {
    ctx.activeSessions.delete(sidHash);
    return null;
  }

  const usr = ctx.systemUsers.find((u) => u.email.toLowerCase() === sess.email);
  if (usr && usr.status === 'suspended') {
    ctx.activeSessions.delete(sidHash);
    ctx.revokedSessions.add(sidHash);
    return null;
  }

  const meta = getAdminRoleMeta(ctx, sess.email, usr?.role);
  return {
    id: sess.userId,
    name: usr?.name || sess.name,
    email: sess.email,
    role: meta.role,
    isAdmin: meta.isAdmin,
    isPrimaryAdmin: meta.isPrimaryAdmin,
    adminTier: meta.adminTier
  };
}

export function sanitizeUserForAdmin(ctx: PreviewContext, u: StoredUser) {
  const meta = getAdminRoleMeta(ctx, u.email, u.role);
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    role: meta.role,
    isPrimaryAdmin: meta.isPrimaryAdmin,
    adminTier: meta.adminTier,
    envPinned: meta.envPinned,
    status: u.status,
    registeredAt: u.registeredAt,
    holdingsCount: u.holdingsCount,
    alertsCount: u.alertsCount,
    lastLogin: u.lastLogin
  };
}
