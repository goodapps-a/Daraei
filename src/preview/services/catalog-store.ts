// لایه ذخیره‌سازی محلی SQLite (سازگار با رابط Cloudflare D1) برای کاتالوگ دارایی‌ها، منابع API و تاریخچه Tabloo در محیط Preview
// هیچ تغییری در D1 Production ایجاد نمی‌کند و دقیقاً همان Migrationها و سرویس مرکزی Worker را اجرا می‌کند.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureCatalogSeeded } from '../../shared/catalog/service.js';
import { formatFeed } from '../../shared/market/index.js';
import type { PreviewContext } from '../types.ts';

function createD1CompatibleWrapper(sqlite: DatabaseSync) {
  const wrapStmt = (sql: string, bound: unknown[] = []) => ({
    sql,
    bound,
    bind(...args: unknown[]) {
      return wrapStmt(sql, args);
    },
    async first<T = any>(colName?: string): Promise<T | null> {
      const stmt = sqlite.prepare(sql);
      const row = stmt.get(...(bound as any[])) as Record<string, any> | undefined;
      if (!row) return null;
      if (colName) return (row[colName] ?? null) as T | null;
      return row as T;
    },
    async all<T = any>(): Promise<{ results: T[]; success: boolean; meta: Record<string, unknown> }> {
      const stmt = sqlite.prepare(sql);
      const rows = stmt.all(...(bound as any[])) as T[];
      return { results: rows || [], success: true, meta: {} };
    },
    async run(): Promise<{ success: boolean; meta: { changes: number; last_row_id: number } }> {
      const stmt = sqlite.prepare(sql);
      const info = stmt.run(...(bound as any[])) as { changes?: number | bigint; lastInsertRowid?: number | bigint };
      return {
        success: true,
        meta: {
          changes: Number(info?.changes ?? 0),
          last_row_id: Number(info?.lastInsertRowid ?? 0)
        }
      };
    }
  });

  return {
    prepare(sql: string) {
      return wrapStmt(sql, []);
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
    async batch(statements: Array<ReturnType<typeof wrapStmt>>) {
      const results: Array<{ results?: any[]; success: boolean; meta: Record<string, unknown> }> = [];
      sqlite.exec('BEGIN');
      try {
        for (const st of statements) {
          const isSelect = /^\s*(SELECT|PRAGMA|WITH)\b/i.test(st.sql);
          const compiled = sqlite.prepare(st.sql);
          if (isSelect) {
            const rows = compiled.all(...(st.bound as any[])) as any[];
            results.push({ results: rows || [], success: true, meta: {} });
          } else {
            const info = compiled.run(...(st.bound as any[])) as { changes?: number | bigint; lastInsertRowid?: number | bigint };
            results.push({
              success: true,
              meta: {
                changes: Number(info?.changes ?? 0),
                last_row_id: Number(info?.lastInsertRowid ?? 0)
              }
            });
          }
        }
        sqlite.exec('COMMIT');
        return results;
      } catch (err) {
        try {
          sqlite.exec('ROLLBACK');
        } catch {}
        throw err;
      }
    }
  };
}

let cachedStore: { dbPath: string; sqlite: DatabaseSync; env: Record<string, any> } | null = null;

function applyLocalSchema(sqlite: DatabaseSync, rootDir: string) {
  sqlite.exec('PRAGMA journal_mode = WAL;');
  sqlite.exec('PRAGMA foreign_keys = OFF;');
  const schemaPath = path.join(rootDir, 'schema.sql');
  if (fs.existsSync(schemaPath)) {
    const sql = fs.readFileSync(schemaPath, 'utf8');
    sqlite.exec(sql);
  }
  const mig010Path = path.join(rootDir, 'migrations', '010_asset_catalog_and_sources.sql');
  if (fs.existsSync(mig010Path)) {
    const sql = fs.readFileSync(mig010Path, 'utf8');
    sqlite.exec(sql);
  }
}

export async function getPreviewCatalogEnv(ctx: PreviewContext) {
  const rootDir = ctx.paths?.rootDir || process.cwd();
  const dbDir = path.join(rootDir, '.local-data');
  const dbPath = process.env.LOCAL_CATALOG_DB_PATH
    ? path.resolve(process.env.LOCAL_CATALOG_DB_PATH)
    : path.join(dbDir, 'malet-catalog.sqlite');

  if (cachedStore && cachedStore.dbPath === dbPath) {
    return cachedStore.env;
  }

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const sqlite = new DatabaseSync(dbPath);
  applyLocalSchema(sqlite, rootDir);
  const d1 = createD1CompatibleWrapper(sqlite);
  const legacyAdapter = {
    getSystemFeeds: async () => ctx.systemFeeds.map((f) => formatFeed(f)),
    saveSystemFeeds: async (_env: any, nextFeeds: any[]) => {
      if (!Array.isArray(nextFeeds) || !nextFeeds.length) return ctx.systemFeeds;
      const byId = new Map(nextFeeds.map((f) => [String(f.id), f]));
      const merged = ctx.systemFeeds.map((existing) => {
        const incoming = byId.get(String(existing.id));
        if (!incoming) return existing;
        byId.delete(String(existing.id));
        return {
          ...existing,
          name: incoming.name || existing.name,
          url: incoming.url || existing.url,
          type: incoming.type || existing.type,
          status: incoming.status || existing.status,
          pingMs: incoming.pingMs !== undefined ? incoming.pingMs : existing.pingMs,
          reliability: incoming.reliability || existing.reliability,
          priority: Number(incoming.priority) || existing.priority,
          supported: incoming.supported !== undefined ? Boolean(incoming.supported) : existing.supported,
          statusReason: incoming.statusReason !== undefined ? incoming.statusReason : existing.statusReason
        };
      });
      for (const extra of byId.values()) {
        merged.push(formatFeed(extra) as any);
      }
      merged.sort((a, b) => (Number(a.priority) || 99) - (Number(b.priority) || 99));
      merged.forEach((f, idx) => { f.priority = idx + 1; });
      ctx.systemFeeds = merged as any;
      ctx.lastFetchTime = 0;
      if (ctx.cachedPrices) ctx.cachedPrices.checkedAt = 0;
      // Sync persistent WS monitor if present
      const wsFeed = ctx.systemFeeds.find((x) => x.id === 'f_nobitex_ws');
      if (ctx.tetherWsMonitor) {
        if (wsFeed && wsFeed.status === 'active') {
          ctx.tetherWsMonitor.start?.();
        } else {
          ctx.tetherWsMonitor.stop?.();
        }
      }
      return ctx.systemFeeds;
    }
  };

  const env: Record<string, any> = {
    ...(ctx.config?.env || process.env),
    DB: d1,
    __LOCAL_PREVIEW_CATALOG: true,
    __LOCAL_CATALOG_DB_PATH: dbPath,
    __CATALOG_LEGACY_FEEDS_ADAPTER: legacyAdapter
  };

  await ensureCatalogSeeded(env);
  cachedStore = { dbPath, sqlite, env };
  return env;
}

export function closePreviewCatalogStore() {
  if (cachedStore) {
    try {
      cachedStore.sqlite.close();
    } catch {}
    cachedStore = null;
  }
}
