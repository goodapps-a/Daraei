// Local JSON disk persistence adapters for Preview caches, intraday history, and auth/user state
import fs from 'node:fs';
import path from 'node:path';
import { KV_SNAPSHOT_VERSION, preservePricePrecision } from '../../shared/market/index.js';
import { normalizeHistorySourceTag } from '../../shared/history/index.js';
import { emptySparksSnapshot, normalizeSparksSnapshotMeta } from '../../shared/sparks/index.js';
import { cleanEmail, isEmail, getPrimaryAdminEmail } from '../../shared/security/index.js';
import type { DomesticTickPoint, PreviewContext, PreviewPaths } from '../types.ts';

export function resolvePreviewPaths(rootDir: string, dataDir?: string): PreviewPaths {
  const baseDataDir = dataDir || rootDir;
  return {
    rootDir,
    dataDir: baseDataDir,
    cacheFile: path.join(baseDataDir, 'cached-prices.json'),
    cacheSparksFile: path.join(baseDataDir, 'cached-sparks.json'),
    intradayHistoryFile: path.join(baseDataDir, 'cached-intraday-history.json'),
    authSessionFile: path.join(baseDataDir, '.auth-session.json')
  };
}

export function loadPricesCacheFromDisk(cacheFile: string) {
  const cachedPrices: any = {
    version: KV_SNAPSHOT_VERSION,
    snapshotId: null,
    snapshotSeq: 0,
    updatedAt: 0,
    checkedAt: 0,
    items: {},
    feeds: {}
  };
  try {
    if (fs.existsSync(cacheFile)) {
      const raw = fs.readFileSync(cacheFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.items === 'object') {
        const cleanItems: Record<string, any> = {};
        for (const [id, item] of Object.entries(parsed.items)) {
          const it: any = item;
          if (it && it.price > 0 && it.src && it.src !== 'seed_cache') {
            cleanItems[id] = it;
          }
        }
        cachedPrices.items = cleanItems;
        cachedPrices.updatedAt = parsed.updatedAt || 0;
        cachedPrices.checkedAt = parsed.checkedAt || parsed.updatedAt || 0;
        cachedPrices.feeds = parsed.feeds || {};
      }
    }
  } catch (e) {
    console.warn('Failed to read cached-prices.json:', e);
  }
  return cachedPrices;
}

export function savePricesCacheToDisk(ctx: PreviewContext) {
  try {
    fs.writeFileSync(ctx.paths.cacheFile, JSON.stringify(ctx.cachedPrices, null, 2), 'utf8');
  } catch (e) {
    console.warn('Failed to persist cache to disk:', e);
  }
}

export function loadSparksCacheFromDisk(cacheSparksFile: string) {
  let cachedSparks: any = emptySparksSnapshot();
  try {
    if (fs.existsSync(cacheSparksFile)) {
      const rawSparks = fs.readFileSync(cacheSparksFile, 'utf8');
      const parsedSparks = JSON.parse(rawSparks);
      const normalized = normalizeSparksSnapshotMeta(parsedSparks);
      if (normalized.sparks && Object.keys(normalized.sparks).length > 0) {
        cachedSparks = normalized;
      }
    }
  } catch (e) {
    console.warn('Failed to read cached-sparks.json:', e);
  }
  return cachedSparks;
}

export function saveSparksCacheToDisk(ctx: PreviewContext) {
  try {
    fs.writeFileSync(ctx.paths.cacheSparksFile, JSON.stringify(ctx.cachedSparks), 'utf8');
  } catch (e) {
    console.warn('Failed to persist cached-sparks.json:', e);
  }
}

export function loadIntradayHistoryFromDisk(intradayHistoryFile: string): Map<string, DomesticTickPoint[]> {
  const ticks = new Map<string, DomesticTickPoint[]>();
  try {
    if (fs.existsSync(intradayHistoryFile)) {
      const raw = JSON.parse(fs.readFileSync(intradayHistoryFile, 'utf8'));
      const cutoff = Math.floor(Date.now() / 1000) - 7 * 86400;
      if (raw && typeof raw === 'object') {
        for (const [id, pts] of Object.entries(raw)) {
          if (Array.isArray(pts)) {
            const valid = pts
              .filter((p: any) => Array.isArray(p) && p.length >= 2 && Number(p[0]) >= cutoff && Number(p[1]) > 0)
              .map((p: any): DomesticTickPoint => {
                const s = normalizeHistorySourceTag(p[2]);
                return s
                  ? [Math.floor(Number(p[0])), preservePricePrecision(p[1]), s]
                  : [Math.floor(Number(p[0])), preservePricePrecision(p[1])];
              });
            if (valid.length) ticks.set(id, valid);
          }
        }
      }
    }
  } catch {}
  return ticks;
}

export function flushIntradayHistoryToDisk(ctx: PreviewContext, nowSec: number) {
  if (nowSec - ctx.lastIntradayDiskFlush < 60) return;
  ctx.lastIntradayDiskFlush = nowSec;
  try {
    const out: Record<string, DomesticTickPoint[]> = {};
    for (const [id, arr] of ctx.domesticIntradayTicks.entries()) {
      if (arr.length) out[id] = arr;
    }
    fs.writeFileSync(ctx.paths.intradayHistoryFile, JSON.stringify(out), 'utf8');
  } catch {}
}

export function removeDiskMarketCaches(ctx: PreviewContext) {
  try {
    if (fs.existsSync(ctx.paths.cacheFile)) fs.unlinkSync(ctx.paths.cacheFile);
    if (fs.existsSync(ctx.paths.cacheSparksFile)) fs.unlinkSync(ctx.paths.cacheSparksFile);
  } catch {}
}

export function loadAuthSessionFromDisk(ctx: PreviewContext) {
  try {
    if (fs.existsSync(ctx.paths.authSessionFile)) {
      const raw = JSON.parse(fs.readFileSync(ctx.paths.authSessionFile, 'utf8'));
      if (raw && typeof raw === 'object') {
        if (typeof raw.claimedPrimaryAdminEmail === 'string' && isEmail(cleanEmail(raw.claimedPrimaryAdminEmail))) {
          ctx.claimedPrimaryAdminEmail = cleanEmail(raw.claimedPrimaryAdminEmail);
        }
        if (raw.userStore && typeof raw.userStore === 'object') {
          Object.assign(ctx.userStore, raw.userStore);
        }
        const resolvedPrimary = getPrimaryAdminEmail(ctx.config.env) || ctx.claimedPrimaryAdminEmail || '';
        if (Array.isArray(raw.users)) {
          for (const savedUser of raw.users) {
            if (!savedUser || !savedUser.email) continue;
            const norm = cleanEmail(savedUser.email);
            const existing = ctx.systemUsers.find((u) => u.email.toLowerCase() === norm);
            const isPrim = Boolean(resolvedPrimary && norm === resolvedPrimary);
            const resolvedRole: 'admin' | 'user' = isPrim || savedUser.role === 'admin' ? 'admin' : 'user';
            if (existing) {
              if (savedUser.name) existing.name = String(savedUser.name).slice(0, 80);
              if (savedUser.passwordHash && String(savedUser.passwordHash).startsWith('pbkdf2$')) {
                existing.passwordHash = savedUser.passwordHash;
              }
              if (savedUser.status === 'suspended' && !isPrim) {
                existing.status = 'suspended';
              }
              existing.role = resolvedRole;
            } else if (
              (savedUser.passwordHash && String(savedUser.passwordHash).startsWith('pbkdf2$')) ||
              resolvedRole === 'admin'
            ) {
              ctx.systemUsers.push({
                id: String(savedUser.id || 'u_' + Date.now()),
                name: String(savedUser.name || norm.split('@')[0]).slice(0, 80),
                email: norm,
                role: resolvedRole,
                status: savedUser.status === 'suspended' && !isPrim ? 'suspended' : 'active',
                registeredAt: String(savedUser.registeredAt || 'هم‌اکنون'),
                holdingsCount: Number(savedUser.holdingsCount) || 0,
                alertsCount: Number(savedUser.alertsCount) || 0,
                lastLogin: String(savedUser.lastLogin || 'انتخاب‌شده در پنل'),
                passwordHash:
                  savedUser.passwordHash && String(savedUser.passwordHash).startsWith('pbkdf2$')
                    ? savedUser.passwordHash
                    : ''
              });
            }
          }
        }
      }
    }
  } catch {}
}

export function saveAuthSessionToDisk(ctx: PreviewContext) {
  try {
    const safeUsers = ctx.systemUsers.map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      role: u.role,
      status: u.status,
      registeredAt: u.registeredAt,
      holdingsCount: u.holdingsCount,
      alertsCount: u.alertsCount,
      lastLogin: u.lastLogin,
      passwordHash: u.passwordHash
    }));
    fs.writeFileSync(
      ctx.paths.authSessionFile,
      JSON.stringify(
        { userStore: ctx.userStore, users: safeUsers, claimedPrimaryAdminEmail: ctx.claimedPrimaryAdminEmail },
        null,
        2
      ),
      { encoding: 'utf8', mode: 0o600 }
    );
  } catch {}
}
