// سرویس مرکزی مدیریت کاتالوگ دارایی‌ها، ۷ دسته‌بندی مالِت، منابع API، همگام‌سازی ۳۰ دقیقه‌ای Tabloo و ایمپورت قابل ادامه تاریخچه
// کاملاً منطبق با ستون‌های مهاجرت افزایشی 010_asset_catalog_and_sources.sql
import { isSafePublicUrl } from '../security/index.js';
import { isWebSocketFeed, isSupportedWebSocketFeed, UNSUPPORTED_WS_STATUS_REASON, DEFAULT_SYSTEM_FEEDS } from '../market/index.js';
import { fetchNobitexWsSnapshot, NOBITEX_WS_SOURCE_ID } from '../providers/nobitex-ws.js';
import { TABLOO_FALLBACK_AFTER_SEC, getSourcePool } from './source-policy.js';
import { MALET_CATEGORIES, normalizeCategoryFilter } from './categories.js';
import {
  getCanonicalAssetEntry,
  stripMarketSuffix,
  displayUnitForCurrency,
  getAssetUnitSpec,
  resolveCanonicalCurrency,
  applyCanonicalPriceScale,
  getAssetSpecUnitFa
} from './names.js';
import {
  DEFAULT_API_SOURCES,
  ADAPTER_REGISTRY,
  validateSourceInput,
  formatApiSourceForAdmin,
  readSafeJsonPath
} from './adapters.js';
import {
  TABLOO_SYNC_INTERVAL_SEC,
  TABLOO_SOURCE_ID,
  TABLOO_HISTORY_SOURCE_TAG,
  buildExistingDomesticCatalogSeeds,
  buildTablooMergedCatalog
} from './tabloo.js';
import {
  createOrResumeTablooImportJob,
  runTablooImportStep,
  DEFAULT_DAILY_WRITE_BUDGET,
  DEFAULT_CRON_MAX_WRITES_PER_RUN,
  todayUtcKey
} from './importer.js';
import {
  isTablooSyncDue,
  isExcludedTablooCrypto,
  fetchTablooSymbols,
  fetchTablooLatestPrices,
  fetchTablooHistoryIndex
} from '../providers/tabloo.js';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

function getDb(env) {
  return env ? env["DB"] : null;
}

function getHistoryDb(env) {
  return env?.__CATALOG_HISTORY_DB || getDb(env);
}

function nowS() {
  return Math.floor(Date.now() / 1000);
}

const LEGACY_TO_SOURCE_TYPE = new Set(['crypto', 'domestic', 'tether', 'websocket']);

function safeJsonParse(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function makeMappingId(assetId, apiSourceId) {
  return `${assetId}__${apiSourceId}`;
}

function dbRowToApiSource(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    sourceType: row.source_type,
    adapterKey: row.adapter_key,
    baseUrl: row.base_url || '',
    endpoint: row.endpoint || '',
    httpMethod: row.http_method || 'GET',
    authType: row.auth_type || 'none',
    authSecretName: row.auth_secret_name || '',
    config: safeJsonParse(row.config_json, {}),
    rateLimitRpm: Number(row.rate_limit_rpm) || 60,
    priority: Number(row.priority) || 99,
    isEnabled: Boolean(Number(row.is_enabled)),
    supported: Boolean(Number(row.supported)),
    statusReason: row.status_reason || '',
    isCustom: Boolean(Number(row.is_custom)),
    lastRequestAt: Number(row.last_request_at) || null,
    lastSuccessAt: Number(row.last_success_at) || null,
    lastError: row.last_error || '',
    lastErrorAt: Number(row.last_error_at) || null,
    lastPingMs: row.last_ping_ms !== null && row.last_ping_ms !== undefined ? Number(row.last_ping_ms) : null,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0
  };
}

function normalizeAdminSourceView(rawSrc, env, connectedCount = 0) {
  const formatted = formatApiSourceForAdmin(rawSrc, { env, connectedAssetsCount: connectedCount });
  return {
    ...formatted,
    // کلیدهای سازگار با رابط مدیریت مرکزی
    isActive: Boolean(formatted.isEnabled),
    isSupported: Boolean(formatted.supported),
    connectedAssets: Number(formatted.connectedAssetsCount || 0),
    rateLimitPerMin: Number(formatted.rateLimitRpm || 60),
    method: formatted.httpMethod || 'GET',
    configJson: formatted.config || {},
    lastPingMs: formatted.pingMs ?? null
  };
}

function dbRowToAsset(row, histStat = null) {
  if (!row) return null;
  const meta = safeJsonParse(row.meta_json, {});
  const priceStatus = row.price_status || 'no_price';
  const hasPrice = priceStatus === 'active' || priceStatus === 'priced' || Number(row.last_price) > 0;
  return {
    id: row.id,
    externalId: row.external_id || '',
    symbol: row.symbol || '',
    nameFa: row.name_fa || row.id,
    nameEn: row.name_en || '',
    categoryId: row.category_id,
    sourceCategory: row.source_category || '',
    baseCurrency: row.base_currency || 'IRT',
    unit: row.unit || 'unit',
    unitSize: Number(row.unit_size) || 1,
    latestPrice: row.last_price !== null && row.last_price !== undefined ? Number(row.last_price) : null,
    lastPrice: row.last_price !== null && row.last_price !== undefined ? Number(row.last_price) : null,
    priceTimestamp: Number(row.last_price_at) || null,
    lastSyncAt: Number(row.last_sync_at) || null,
    priceStatus: hasPrice ? 'priced' : 'no_price',
    rawPriceStatus: priceStatus,
    historyStatus: row.history_status || 'no_history',
    historyRows: histStat ? Number(histStat.cnt || 0) : Number(meta.importedHistoryRows || 0),
    historyFromTs: histStat?.minTs ? Number(histStat.minTs) : null,
    historyToTs: histStat?.maxTs ? Number(histStat.maxTs) : null,
    isActive: Boolean(Number(row.is_active)),
    isPublic: Boolean(Number(row.is_public)),
    icon: row.icon || '',
    needsReview: Boolean(Number(row.needs_review)),
    primarySourceId: row.primary_source_id || '',
    meta,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0
  };
}

async function execBatchChunked(db, statements, chunkSize = 40) {
  if (!statements.length) return;
  for (let i = 0; i < statements.length; i += chunkSize) {
    const slice = statements.slice(i, i + chunkSize);
    if (typeof db.batch === 'function') {
      await db.batch(slice);
    } else {
      for (const st of slice) await st.run();
    }
  }
}

export async function ensureCatalogSeeded(env, { nowSec = nowS(), syncLegacyFeeds = true } = {}) {
  const db = getDb(env);
  if (!db) return { ok: false, reason: 'no_db' };

  const stmts = [];
  for (const cat of MALET_CATEGORIES) {
    stmts.push(
      db.prepare(`
        INSERT OR IGNORE INTO asset_categories (id, slug, name_fa, name_en, sort_order, is_active, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 1, ?, ?)
      `).bind(cat.id, cat.slug || cat.id, cat.nameFa, cat.nameEn, cat.sortOrder, nowSec, nowSec)
    );
  }

  for (const src of DEFAULT_API_SOURCES) {
    const unsupported = isWebSocketFeed({ id: src.id, url: src.baseUrl, type: src.sourceType }) || src.supported === false;
    stmts.push(
      db.prepare(`
        INSERT OR IGNORE INTO api_sources (
          id, name, source_type, adapter_key, base_url, endpoint, http_method,
          auth_type, auth_secret_name, config_json, rate_limit_rpm, priority,
          is_enabled, supported, status_reason, is_custom, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        src.id,
        src.name,
        src.sourceType || 'custom',
        src.adapterKey || 'unsupported',
        src.baseUrl || '',
        src.endpoint || '',
        src.httpMethod || 'GET',
        src.authType || 'none',
        src.authSecretName || '',
        JSON.stringify(src.config || {}),
        Number(src.rateLimitRpm) || 60,
        Number(src.priority) || 100,
        unsupported ? 0 : (src.isEnabled ? 1 : 0),
        unsupported ? 0 : 1,
        unsupported ? (src.statusReason || UNSUPPORTED_WS_STATUS_REASON) : (src.statusReason || ''),
        src.isCustom ? 1 : 0,
        nowSec,
        nowSec
      )
    );
  }

  // تضمین انتقال غیرمخرب دارایی‌های داخلی فعلی + تتر (silver999 -> metal، usdt -> currency)
  const domesticSeeds = buildExistingDomesticCatalogSeeds(nowSec);
  for (const asset of domesticSeeds) {
    stmts.push(
      db.prepare(`
        INSERT OR IGNORE INTO assets (
          id, external_id, symbol, name_fa, name_en, category_id, source_category,
          base_currency, unit, unit_size, price_status, history_status, is_active, is_public,
          icon, needs_review, primary_source_id, meta_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        asset.id,
        asset.externalId,
        asset.symbol,
        asset.nameFa,
        asset.nameEn,
        asset.categoryId,
        asset.sourceCategory,
        asset.baseCurrency,
        asset.unit,
        asset.unitSize,
        asset.priceStatus,
        asset.historyStatus,
        asset.isActive ? 1 : 0,
        asset.isPublic ? 1 : 0,
        asset.icon,
        asset.needsReview ? 1 : 0,
        asset.primarySourceId || '',
        JSON.stringify(asset.meta || {}),
        nowSec,
        nowSec
      )
    );
    for (const m of asset.mappings || []) {
      stmts.push(
        db.prepare(`
          INSERT OR IGNORE INTO asset_api_mappings (
            id, asset_id, api_source_id, external_symbol, priority, is_primary, is_enabled,
            unit, currency, unit_size, config_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?)
        `).bind(
          makeMappingId(asset.id, m.apiSourceId),
          asset.id,
          m.apiSourceId,
          m.externalSymbol || asset.id,
          Number(m.priority) || 1,
          m.isPrimary ? 1 : 0,
          m.isEnabled ? 1 : 0,
          m.unit || 'unit',
          m.currency || 'IRT',
          Number(m.unitSize) || 1,
          nowSec,
          nowSec
        )
      );
    }
  }

  await execBatchChunked(db, stmts, 40);

  await execBatchChunked(db, [
    db.prepare("UPDATE assets SET category_id = 'metal', updated_at = ? WHERE id = 'silver999' AND category_id = 'gold'").bind(nowSec),
    db.prepare("UPDATE assets SET category_id = 'currency', updated_at = ? WHERE id = 'usdt' AND category_id = 'crypto'").bind(nowSec),
    db.prepare("INSERT OR IGNORE INTO sync_status (source_id, scope, status, updated_at) VALUES (?, 'latest', 'idle', ?)").bind(TABLOO_SOURCE_ID, nowSec),
    db.prepare("INSERT OR IGNORE INTO sync_status (source_id, scope, status, updated_at) VALUES (?, 'history', 'idle', ?)").bind(TABLOO_SOURCE_ID, nowSec)
  ]);

  if (syncLegacyFeeds) {
    await migrateLegacySystemFeedsToApiSources(env, nowSec);
  }
  return { ok: true };
}

export async function migrateLegacySystemFeedsToApiSources(env, nowSec = nowS()) {
  const db = getDb(env);
  const legacyAdapter = env?.__CATALOG_LEGACY_FEEDS_ADAPTER;
  if (!db || typeof legacyAdapter?.getSystemFeeds !== 'function') return;
  try {
    const legacy = await legacyAdapter.getSystemFeeds(env, true);
    if (!Array.isArray(legacy) || !legacy.length) return;
    const stmts = [];
    for (const f of legacy) {
      if (!f || !f.id || f.id === 'f_binance_ws') continue;
      const unsupported = isWebSocketFeed(f) || f.supported === false;
      const srcType = LEGACY_TO_SOURCE_TYPE.has(f.type) ? f.type : 'custom';
      const defaultSpec = DEFAULT_API_SOURCES.find((s) => s.id === f.id);
      const adapterKey = defaultSpec?.adapterKey || (f.id === 'f_nerkh' ? 'iran_market_tgju' : (unsupported ? 'websocket_unsupported' : 'custom_json_rest'));
      stmts.push(
        db.prepare(`
          INSERT OR IGNORE INTO api_sources (
            id, name, source_type, adapter_key, base_url, endpoint, http_method,
            auth_type, auth_secret_name, config_json, rate_limit_rpm, priority,
            is_enabled, supported, status_reason, is_custom, last_ping_ms, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, '', 'GET', 'none', '', '{}', 60, ?, ?, ?, ?, ?, ?, ?, ?)
        `).bind(
          String(f.id),
          String(f.name || f.id),
          unsupported ? 'websocket' : srcType,
          adapterKey,
          String(f.url || ''),
          Number(f.priority) || 99,
          unsupported ? 0 : (f.status === 'inactive' ? 0 : 1),
          unsupported ? 0 : 1,
          unsupported ? UNSUPPORTED_WS_STATUS_REASON : '',
          DEFAULT_SYSTEM_FEEDS.some((d) => d.id === f.id) ? 0 : 1,
          f.pingMs !== null && f.pingMs !== undefined ? Number(f.pingMs) : null,
          nowSec,
          nowSec
        )
      );
    }
    if (stmts.length) await execBatchChunked(db, stmts, 25);
  } catch {}
}

export async function syncApiSourcesToLegacyFeeds(env) {
  const db = getDb(env);
  if (!db) return;
  try {
    const res = await db.prepare('SELECT * FROM api_sources ORDER BY priority ASC, id ASC').all();
    const rows = res?.results || [];
    const legacyIds = new Set(DEFAULT_SYSTEM_FEEDS.map((d) => d.id));
    const feeds = [];
    for (const r of rows) {
      if (!legacyIds.has(r.id)) continue;
      const supportedWs = isSupportedWebSocketFeed({ id: r.id, adapterKey: r.adapter_key });
      const unsupported = !supportedWs && (!Number(r.supported) || isWebSocketFeed({ id: r.id, url: r.base_url, type: r.source_type, adapterKey: r.adapter_key }));
      feeds.push({
        id: r.id,
        name: r.name,
        url: r.base_url || '',
        type: unsupported ? 'websocket' : (LEGACY_TO_SOURCE_TYPE.has(r.source_type) ? r.source_type : (supportedWs ? 'tether' : 'domestic')),
        status: unsupported ? 'inactive' : (Number(r.is_enabled) ? 'active' : 'inactive'),
        pingMs: unsupported ? null : (r.last_ping_ms !== null && r.last_ping_ms !== undefined ? Number(r.last_ping_ms) : null),
        reliability: unsupported ? 'غیرفعال' : '100%',
        priority: Number(r.priority) || 99,
        supported: !unsupported,
        ...(supportedWs ? { adapterKey: 'nobitex_ws', protocol: 'wss' } : {}),
        statusReason: unsupported ? (r.status_reason || UNSUPPORTED_WS_STATUS_REASON) : null
      });
    }
    const legacyAdapter = env?.__CATALOG_LEGACY_FEEDS_ADAPTER;
    if (feeds.length && typeof legacyAdapter?.saveSystemFeeds === 'function') {
      await legacyAdapter.saveSystemFeeds(env, feeds);
    }
  } catch {}
}

export async function listApiSources(env) {
  await ensureCatalogSeeded(env, { syncLegacyFeeds: false });
  const db = getDb(env);
  const [srcRes, countRes] = await Promise.all([
    db.prepare('SELECT * FROM api_sources ORDER BY priority ASC, id ASC').all(),
    db.prepare('SELECT api_source_id, COUNT(DISTINCT asset_id) AS cnt FROM asset_api_mappings WHERE is_enabled = 1 GROUP BY api_source_id').all()
  ]);
  const counts = new Map();
  for (const r of countRes?.results || []) {
    counts.set(r.api_source_id, Number(r.cnt) || 0);
  }
  return (srcRes?.results || []).map((row) =>
    normalizeAdminSourceView(dbRowToApiSource(row), env, counts.get(row.id) || 0)
  );
}

export async function getApiSourceRaw(env, id) {
  await ensureCatalogSeeded(env, { syncLegacyFeeds: false });
  const row = await getDb(env).prepare('SELECT * FROM api_sources WHERE id = ?').bind(id).first();
  return dbRowToApiSource(row);
}

export async function createApiSource(env, rawInput) {
  await ensureCatalogSeeded(env, { syncLegacyFeeds: false });
  const normalizedInput = {
    ...rawInput,
    httpMethod: rawInput.httpMethod || rawInput.method || 'GET',
    rateLimitRpm: rawInput.rateLimitRpm ?? rawInput.rateLimitPerMin ?? 60,
    config: rawInput.config ?? rawInput.configJson ?? {},
    isEnabled: rawInput.isEnabled !== undefined ? Boolean(rawInput.isEnabled) : (rawInput.isActive !== undefined ? Boolean(rawInput.isActive) : true)
  };
  const check = validateSourceInput(normalizedInput);
  if (!check.ok) throw new HttpError(400, check.error);
  const src = check.value;

  let sourceId = String(rawInput.id || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '');
  if (!sourceId) sourceId = `f_custom_${nowS()}`;
  const existing = await getDb(env).prepare('SELECT id FROM api_sources WHERE id = ?').bind(sourceId).first();
  if (existing) throw new HttpError(409, 'منبع API با این شناسه داخلی قبلاً ثبت شده است.');

  const maxRow = await getDb(env).prepare('SELECT COALESCE(MAX(priority), 0) AS m FROM api_sources').first();
  const priority = Number(rawInput.priority) > 0 ? Math.min(999, Math.floor(Number(rawInput.priority))) : (Number(maxRow?.m || 0) + 1);
  const t = nowS();

  await getDb(env).prepare(`
    INSERT INTO api_sources (
      id, name, source_type, adapter_key, base_url, endpoint, http_method,
      auth_type, auth_secret_name, config_json, rate_limit_rpm, priority,
      is_enabled, supported, status_reason, is_custom, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
  `).bind(
    sourceId,
    src.name,
    src.sourceType,
    src.adapterKey,
    src.baseUrl,
    src.endpoint,
    src.httpMethod,
    src.authType,
    src.authSecretName,
    JSON.stringify(src.config || {}),
    src.rateLimitRpm,
    priority,
    src.isEnabled ? 1 : 0,
    src.supported ? 1 : 0,
    src.statusReason || '',
    t,
    t
  ).run();

  await syncApiSourcesToLegacyFeeds(env);
  const created = await getApiSourceRaw(env, sourceId);
  return normalizeAdminSourceView(created, env, 0);
}

export async function updateApiSource(env, id, patch) {
  await ensureCatalogSeeded(env, { syncLegacyFeeds: false });
  const existing = await getApiSourceRaw(env, id);
  if (!existing) throw new HttpError(404, 'منبع API یافت نشد.');

  const merged = {
    name: patch.name !== undefined ? patch.name : existing.name,
    adapterKey: patch.adapterKey !== undefined ? patch.adapterKey : existing.adapterKey,
    sourceType: patch.sourceType !== undefined ? patch.sourceType : existing.sourceType,
    baseUrl: patch.baseUrl !== undefined ? patch.baseUrl : existing.baseUrl,
    endpoint: patch.endpoint !== undefined ? patch.endpoint : existing.endpoint,
    httpMethod: patch.httpMethod ?? patch.method ?? existing.httpMethod,
    authType: patch.authType !== undefined ? patch.authType : existing.authType,
    authSecretName: patch.authSecretName !== undefined ? patch.authSecretName : existing.authSecretName,
    config: patch.config ?? patch.configJson ?? existing.config,
    rateLimitRpm: patch.rateLimitRpm ?? patch.rateLimitPerMin ?? existing.rateLimitRpm,
    isEnabled: patch.isEnabled !== undefined ? Boolean(patch.isEnabled) : (patch.isActive !== undefined ? Boolean(patch.isActive) : existing.isEnabled)
  };

  if (existing.id === NOBITEX_WS_SOURCE_ID) {
    merged.adapterKey = 'nobitex_ws';
    merged.sourceType = 'tether';
  }

  const check = validateSourceInput(merged);
  if (!check.ok) throw new HttpError(400, check.error);
  const src = check.value;
  const finalPriority = Number.isFinite(Number(patch.priority)) && Number(patch.priority) > 0
    ? Math.min(999, Math.floor(Number(patch.priority)))
    : existing.priority;
  const t = nowS();

  await getDb(env).prepare(`
    UPDATE api_sources SET
      name = ?, source_type = ?, adapter_key = ?, base_url = ?, endpoint = ?, http_method = ?,
      auth_type = ?, auth_secret_name = ?, config_json = ?, rate_limit_rpm = ?,
      priority = ?, is_enabled = ?, supported = ?, status_reason = ?, updated_at = ?
    WHERE id = ?
  `).bind(
    src.name,
    src.sourceType,
    src.adapterKey,
    src.baseUrl,
    src.endpoint,
    src.httpMethod,
    src.authType,
    src.authSecretName,
    JSON.stringify(src.config || {}),
    src.rateLimitRpm,
    finalPriority,
    src.isEnabled ? 1 : 0,
    src.supported ? 1 : 0,
    src.statusReason || '',
    t,
    existing.id
  ).run();

  await syncApiSourcesToLegacyFeeds(env);
  const updated = await getApiSourceRaw(env, existing.id);
  const cntRow = await getDb(env).prepare('SELECT COUNT(DISTINCT asset_id) AS cnt FROM asset_api_mappings WHERE api_source_id = ? AND is_enabled = 1').bind(existing.id).first();
  return normalizeAdminSourceView(updated, env, Number(cntRow?.cnt) || 0);
}

export async function toggleApiSource(env, id) {
  const existing = await getApiSourceRaw(env, id);
  if (!existing) throw new HttpError(404, 'منبع API یافت نشد.');
  const supportedWs = isSupportedWebSocketFeed({ id: existing.id, adapterKey: existing.adapterKey });
  if (!supportedWs && (!existing.supported || isWebSocketFeed({ id: existing.id, url: existing.baseUrl, type: existing.sourceType, adapterKey: existing.adapterKey }))) {
    throw new HttpError(400, UNSUPPORTED_WS_STATUS_REASON);
  }
  const nextEnabled = existing.isEnabled ? 0 : 1;
  await getDb(env).prepare('UPDATE api_sources SET is_enabled = ?, supported = ?, updated_at = ? WHERE id = ?')
    .bind(nextEnabled, supportedWs ? 1 : (existing.supported ? 1 : 0), nowS(), id).run();
  await syncApiSourcesToLegacyFeeds(env);
  const updated = await getApiSourceRaw(env, id);
  const cntRow = await getDb(env).prepare('SELECT COUNT(DISTINCT asset_id) AS cnt FROM asset_api_mappings WHERE api_source_id = ? AND is_enabled = 1').bind(id).first();
  return normalizeAdminSourceView(updated, env, Number(cntRow?.cnt) || 0);
}

export async function moveApiSourcePriority(env, id, direction) {
  await ensureCatalogSeeded(env, { syncLegacyFeeds: false });
  const rows = (await getDb(env).prepare('SELECT id, priority FROM api_sources ORDER BY priority ASC, id ASC').all())?.results || [];
  const idx = rows.findIndex((r) => r.id === id);
  if (idx === -1) throw new HttpError(404, 'منبع API یافت نشد.');
  if (direction === 'up' && idx > 0) {
    [rows[idx - 1], rows[idx]] = [rows[idx], rows[idx - 1]];
  } else if (direction === 'down' && idx < rows.length - 1) {
    [rows[idx], rows[idx + 1]] = [rows[idx + 1], rows[idx]];
  }
  const t = nowS();
  const stmts = rows.map((r, i) =>
    getDb(env).prepare('UPDATE api_sources SET priority = ?, updated_at = ? WHERE id = ?').bind(i + 1, t, r.id)
  );
  await execBatchChunked(getDb(env), stmts, 30);
  await syncApiSourcesToLegacyFeeds(env);
  return listApiSources(env);
}

export async function deleteApiSource(env, id) {
  await ensureCatalogSeeded(env, { syncLegacyFeeds: false });
  const existing = await getApiSourceRaw(env, id);
  if (!existing) throw new HttpError(404, 'منبع API یافت نشد.');
  if (id === 'f_wallex') {
    throw new HttpError(400, 'منبع اصلی تتر (Wallex REST) برای حفظ پایداری قیمت تتر قابل حذف نیست؛ می‌توانید آن را موقتاً غیرفعال کنید.');
  }
  const t = nowS();

  // حفظ کامل دارایی‌ها و تاریخچه: فقط پیوند منبع را جدا می‌کنیم و اگر منبع جایگزین دارد ارتقا می‌دهیم
  const affectedRes = await getDb(env).prepare('SELECT DISTINCT asset_id FROM asset_api_mappings WHERE api_source_id = ?').bind(id).all();
  const affectedIds = (affectedRes?.results || []).map((r) => r.asset_id);

  await getDb(env).prepare('DELETE FROM asset_api_mappings WHERE api_source_id = ?').bind(id).run();
  await getDb(env).prepare("UPDATE assets SET primary_source_id = '', updated_at = ? WHERE primary_source_id = ?").bind(t, id).run();

  for (const assetId of affectedIds) {
    const nextMap = await getDb(env).prepare(`
      SELECT id, api_source_id FROM asset_api_mappings
      WHERE asset_id = ? AND is_enabled = 1
      ORDER BY priority ASC, id ASC LIMIT 1
    `).bind(assetId).first();
    if (nextMap) {
      await getDb(env).batch([
        getDb(env).prepare('UPDATE asset_api_mappings SET is_primary = 1, updated_at = ? WHERE id = ?').bind(t, nextMap.id),
        getDb(env).prepare('UPDATE assets SET primary_source_id = ?, updated_at = ? WHERE id = ?').bind(nextMap.api_source_id, t, assetId)
      ]);
    }
  }

  await getDb(env).prepare('DELETE FROM api_sources WHERE id = ?').bind(id).run();
  await syncApiSourcesToLegacyFeeds(env);
  return { ok: true, deletedId: id, preservedAssets: affectedIds.length };
}

export async function testApiSourceConnection(env, id, { fetchImpl = null } = {}) {
  const src = await getApiSourceRaw(env, id);
  if (!src) throw new HttpError(404, 'منبع API یافت نشد.');
  const t = nowS();

  const supportedWs = isSupportedWebSocketFeed({ id: src.id, adapterKey: src.adapterKey });
  if (supportedWs) {
    const started = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
    const wsRes = await fetchNobitexWsSnapshot({ wsUrl: src.baseUrl || undefined, timeoutMs: 4500 });
    const ended = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
    const pingMs = Math.max(1, Math.round(ended - started));
    if (wsRes.ok) {
      await getDb(env).prepare(`
        UPDATE api_sources SET supported = 1, last_request_at = ?, last_success_at = ?, last_error = '', last_ping_ms = ?, status_reason = '', updated_at = ?
        WHERE id = ?
      `).bind(t, t, pingMs, t, id).run();
      return {
        ok: true,
        protocol: 'wss',
        httpStatus: 101,
        pingMs,
        sample: { price: wsRes.price, currency: 'IRT', channel: wsRes.channel, mode: wsRes.mode }
      };
    }
    const errMsg = `خطای اتصال WebSocket نوبیتکس: ${wsRes.error || 'ws_unavailable'}`;
    await getDb(env).prepare(`
      UPDATE api_sources SET supported = 1, last_request_at = ?, last_error = ?, last_error_at = ?, last_ping_ms = ?, updated_at = ?
      WHERE id = ?
    `).bind(t, errMsg, t, pingMs, t, id).run();
    return { ok: false, protocol: 'wss', httpStatus: 0, pingMs, error: errMsg };
  }

  if (!src.supported || isWebSocketFeed({ id: src.id, url: src.baseUrl, type: src.sourceType, adapterKey: src.adapterKey })) {
    await getDb(env).prepare(`
      UPDATE api_sources SET is_enabled = 0, supported = 0, last_request_at = ?, last_error = ?, last_error_at = ?, status_reason = ?, updated_at = ?
      WHERE id = ?
    `).bind(t, UNSUPPORTED_WS_STATUS_REASON, t, UNSUPPORTED_WS_STATUS_REASON, t, id).run();
    return {
      ok: false,
      unsupported: true,
      httpStatus: 0,
      pingMs: null,
      error: UNSUPPORTED_WS_STATUS_REASON
    };
  }

  const fullUrl = src.endpoint
    ? (src.endpoint.startsWith('https://') ? src.endpoint : `${src.baseUrl.replace(/\/+$/, '')}/${src.endpoint.replace(/^\/+/, '')}`)
    : src.baseUrl;

  if (!fullUrl || !isSafePublicUrl(fullUrl)) {
    const errMsg = 'آدرس API نامعتبر یا غیرمجاز است (فقط HTTPS عمومی مجاز است).';
    await getDb(env).prepare('UPDATE api_sources SET last_request_at = ?, last_error = ?, last_error_at = ?, updated_at = ? WHERE id = ?')
      .bind(t, errMsg, t, t, id).run();
    return { ok: false, httpStatus: 0, pingMs: null, error: errMsg };
  }

  const headers = {
    'cache-control': 'no-cache',
    accept: 'application/json, text/plain, text/html;q=0.9, */*;q=0.8',
    'user-agent': 'Mozilla/5.0 (compatible; Darayi/1.0)'
  };
  if (src.authType && src.authType !== 'none' && src.authSecretName) {
    const secretVal = env?.[src.authSecretName] ? String(env[src.authSecretName]).trim() : '';
    if (!secretVal) {
      const errMsg = `متغیر محیطی کلید (${src.authSecretName}) روی سرور تنظیم نشده است.`;
      await getDb(env).prepare('UPDATE api_sources SET last_request_at = ?, last_error = ?, last_error_at = ?, updated_at = ? WHERE id = ?')
        .bind(t, errMsg, t, t, id).run();
      return { ok: false, httpStatus: 0, pingMs: null, missingSecret: true, error: errMsg };
    }
    if (src.authType === 'bearer_env') headers.authorization = `Bearer ${secretVal}`;
    else if (src.authType === 'header_env') headers[src.config?.headerName || 'x-api-key'] = secretVal;
    else if (src.authType === 'basic_env') headers.authorization = `Basic ${btoa(secretVal)}`;
  }

  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch;
  const started = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
  let ok = false;
  let httpStatus = 0;
  let errMsg = '';
  let samplePreview = null;

  try {
    let cur = fullUrl;
    for (let hop = 0; hop < 4; hop++) {
      if (!isSafePublicUrl(cur)) {
        errMsg = 'تغییر مسیر (Redirect) به آدرس غیرمجاز مسدود شد.';
        break;
      }
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const tid = ctrl ? setTimeout(() => ctrl.abort(), 8000) : 0;
      try {
        const resp = await doFetch(cur, {
          method: src.httpMethod === 'POST' ? 'POST' : 'GET',
          headers,
          redirect: 'manual',
          ...(ctrl ? { signal: ctrl.signal } : {})
        });
        if (resp.status >= 300 && resp.status < 400) {
          const loc = resp.headers?.get?.('location');
          try { await resp.body?.cancel?.(); } catch {}
          if (!loc) {
            httpStatus = resp.status;
            errMsg = `HTTP ${resp.status}`;
            break;
          }
          cur = new URL(loc, cur).href;
          continue;
        }
        httpStatus = resp.status || 0;
        ok = Boolean(resp.ok);
        if (ok && src.adapterKey === 'custom_json_rest' && src.config?.pricePath) {
          try {
            const payload = await resp.json();
            const val = readSafeJsonPath(payload, src.config.pricePath);
            samplePreview = { pricePath: src.config.pricePath, found: val !== undefined, value: typeof val === 'number' || typeof val === 'string' ? val : null };
          } catch {
            errMsg = 'پاسخ دریافت‌شده JSON معتبر نبود.';
          }
        } else {
          try { await resp.body?.cancel?.(); } catch {}
        }
        if (!ok && !errMsg) errMsg = `پاسخ HTTP ${httpStatus}`;
        break;
      } finally {
        if (tid) clearTimeout(tid);
      }
    }
  } catch (err) {
    errMsg = err?.name === 'AbortError' ? 'زمان انتظار اتصال تمام شد.' : (err?.message || 'خطا در اتصال به منبع.');
    ok = false;
  }

  const ended = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
  const elapsed = Math.round(ended - started);
  const pingMs = elapsed > 0 ? elapsed : null;

  await getDb(env).prepare(`
    UPDATE api_sources SET
      last_request_at = ?,
      last_success_at = CASE WHEN ? = 1 THEN ? ELSE last_success_at END,
      last_ping_ms = COALESCE(?, last_ping_ms),
      last_error = ?,
      last_error_at = CASE WHEN ? = 1 THEN last_error_at ELSE ? END,
      updated_at = ?
    WHERE id = ?
  `).bind(t, ok ? 1 : 0, t, pingMs, ok ? '' : errMsg, ok ? 1 : 0, t, t, id).run();

  return { ok, httpStatus, pingMs, error: errMsg || null, samplePreview };
}

export async function listCategoriesWithCounts(env) {
  await ensureCatalogSeeded(env, { syncLegacyFeeds: false });
  const db = getDb(env);
  const [catRes, statsRes] = await Promise.all([
    db.prepare('SELECT id, name_fa, name_en, sort_order, is_active FROM asset_categories ORDER BY sort_order ASC').all(),
    db.prepare(`
      SELECT
        category_id,
        COUNT(*) AS total,
        SUM(CASE WHEN price_status IN ('active', 'priced') OR last_price > 0 THEN 1 ELSE 0 END) AS priced,
        SUM(CASE WHEN price_status NOT IN ('active', 'priced') AND (last_price IS NULL OR last_price <= 0) THEN 1 ELSE 0 END) AS no_price,
        SUM(CASE WHEN history_status IN ('active', 'partial') THEN 1 ELSE 0 END) AS with_history,
        SUM(CASE WHEN history_status = 'no_history' THEN 1 ELSE 0 END) AS no_history,
        SUM(CASE WHEN needs_review = 1 THEN 1 ELSE 0 END) AS needs_review
      FROM assets
      GROUP BY category_id
    `).all()
  ]);

  const byCat = new Map();
  for (const r of statsRes?.results || []) {
    byCat.set(r.category_id, {
      total: Number(r.total) || 0,
      priced: Number(r.priced) || 0,
      noPrice: Number(r.no_price) || 0,
      withHistory: Number(r.with_history) || 0,
      noHistory: Number(r.no_history) || 0,
      needsReview: Number(r.needs_review) || 0
    });
  }

  return (catRes?.results || []).map((c) => {
    const st = byCat.get(c.id) || { total: 0, priced: 0, noPrice: 0, withHistory: 0, noHistory: 0, needsReview: 0 };
    return {
      id: c.id,
      nameFa: c.name_fa,
      nameEn: c.name_en,
      sortOrder: Number(c.sort_order) || 0,
      isActive: Boolean(Number(c.is_active)),
      isCryptoEngineManaged: c.id === 'crypto',
      counts: st
    };
  });
}

export async function listCatalogAssets(env, query = {}) {
  await ensureCatalogSeeded(env, { syncLegacyFeeds: false });
  const db = getDb(env);
  const where = [];
  const binds = [];

  if (query.categoryId && query.categoryId !== 'all') {
    where.push('a.category_id = ?');
    binds.push(normalizeCategoryFilter(String(query.categoryId)));
  }
  const search = String(query.search || '').trim();
  if (search) {
    const like = `%${search}%`;
    where.push('(a.id LIKE ? OR a.symbol LIKE ? OR a.external_id LIKE ? OR a.name_fa LIKE ? OR a.name_en LIKE ?)');
    binds.push(like, like, like, like, like);
  }
  const status = String(query.status || '').trim();
  if (status === 'priced') where.push("(a.price_status IN ('active', 'priced') OR a.last_price > 0)");
  else if (status === 'no_price') where.push("(a.price_status NOT IN ('active', 'priced') AND (a.last_price IS NULL OR a.last_price <= 0))");
  else if (status === 'no_history') where.push("a.history_status = 'no_history'");
  else if (status === 'has_history') where.push("a.history_status IN ('active', 'partial')");
  else if (status === 'needs_review') where.push('a.needs_review = 1');
  else if (status === 'public') where.push('a.is_public = 1');
  else if (status === 'hidden') where.push('a.is_public = 0');

  if (query.isPublic === true || query.isPublic === '1' || query.isPublic === 'true') {
    where.push('a.is_public = 1');
  } else if (query.isPublic === false || query.isPublic === '0' || query.isPublic === 'false') {
    where.push('a.is_public = 0');
  }

  if (query.needsReview === true || query.needsReview === '1' || query.needsReview === 'true') {
    where.push('a.needs_review = 1');
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = Math.min(200, Math.max(10, Number(query.limit) || 50));
  const offset = Math.max(0, Number(query.offset) || 0);

  const countRow = await db.prepare(`SELECT COUNT(*) AS cnt FROM assets a ${whereSql}`).bind(...binds).first();
  const rowsRes = await db.prepare(`
    SELECT a.* FROM assets a
    ${whereSql}
    ORDER BY
      CASE WHEN a.is_public = 1 THEN 0 ELSE 1 END,
      CASE WHEN a.id IN ('usdt', 'usd', 'eur', 'gold18', 'gold24', 'coin', 'silver999') THEN 0 ELSE 1 END,
      CASE WHEN a.price_status IN ('active', 'priced') OR a.last_price > 0 THEN 0 ELSE 1 END,
      CASE WHEN a.history_status = 'active' THEN 0 ELSE 1 END,
      a.name_fa ASC
    LIMIT ? OFFSET ?
  `).bind(...binds, limit, offset).all();

  const rawAssets = rowsRes?.results || [];
  let histStats = new Map();
  let mapByAsset = new Map();

  if (rawAssets.length) {
    const ids = rawAssets.map((a) => a.id);
    const placeholders = ids.map(() => '?').join(',');
    const [mapRes, hRes] = await Promise.all([
      db.prepare(`
        SELECT m.*, s.name AS source_name, s.is_enabled AS source_enabled, s.supported AS source_supported
        FROM asset_api_mappings m
        LEFT JOIN api_sources s ON s.id = m.api_source_id
        WHERE m.asset_id IN (${placeholders})
        ORDER BY m.is_primary DESC, m.priority ASC, m.id ASC
      `).bind(...ids).all(),
      getHistoryDb(env).prepare(`
        SELECT asset_id, COUNT(*) AS cnt, MIN(day_ts) AS min_ts, MAX(day_ts) AS max_ts
        FROM source_history_daily
        WHERE asset_id IN (${placeholders})
        GROUP BY asset_id
      `).bind(...ids).all()
    ]);

    for (const h of hRes?.results || []) {
      histStats.set(h.asset_id, { cnt: Number(h.cnt) || 0, minTs: h.min_ts, maxTs: h.max_ts });
    }
    for (const m of mapRes?.results || []) {
      const list = mapByAsset.get(m.asset_id) || [];
      list.push({
        id: m.id,
        assetId: m.asset_id,
        apiSourceId: m.api_source_id,
        sourceName: m.source_name || m.api_source_id,
        sourceActive: Boolean(Number(m.source_enabled)),
        sourceSupported: Boolean(Number(m.source_supported)),
        externalSymbol: m.external_symbol,
        priority: Number(m.priority) || 1,
        isPrimary: Boolean(Number(m.is_primary)),
        isEnabled: Boolean(Number(m.is_enabled)),
        unit: m.unit || 'unit',
        currency: m.currency || 'IRT',
        unitSize: Number(m.unit_size) || 1
      });
      mapByAsset.set(m.asset_id, list);
    }
  }

  const assets = rawAssets.map((r) => {
    const a = dbRowToAsset(r, histStats.get(r.id) || null);
    a.mappings = mapByAsset.get(r.id) || [];
    return a;
  });

  return {
    ok: true,
    total: Number(countRow?.cnt) || 0,
    limit,
    offset,
    assets
  };
}

export async function updateCatalogAsset(env, assetId, patch) {
  await ensureCatalogSeeded(env, { syncLegacyFeeds: false });
  const existing = await getDb(env).prepare('SELECT * FROM assets WHERE id = ?').bind(assetId).first();
  if (!existing) throw new HttpError(404, 'دارایی یافت نشد.');

  const validCats = new Set(MALET_CATEGORIES.map((c) => c.id));
  const nextCat = patch.categoryId !== undefined ? String(patch.categoryId) : existing.category_id;
  if (!validCats.has(nextCat)) throw new HttpError(400, 'دسته‌بندی انتخاب‌شده نامعتبر است.');

  if (existing.id === 'usdt' && nextCat === 'crypto') {
    throw new HttpError(400, 'تتر باید در دسته «ارز» باقی بماند.');
  }

  const nameFa = patch.nameFa !== undefined ? String(patch.nameFa || '').trim().slice(0, 120) : existing.name_fa;
  const nameEn = patch.nameEn !== undefined ? String(patch.nameEn || '').trim().slice(0, 120) : existing.name_en;
  const icon = patch.icon !== undefined ? String(patch.icon || '').trim().slice(0, 120) : existing.icon;
  const isActive = patch.isActive !== undefined ? (patch.isActive ? 1 : 0) : existing.is_active;
  const isPublic = patch.isPublic !== undefined ? (patch.isPublic ? 1 : 0) : existing.is_public;
  const needsReview = patch.needsReview !== undefined ? (patch.needsReview ? 1 : 0) : existing.needs_review;

  const metaObj = safeJsonParse(existing.meta_json, {});
  if (patch.nameFa !== undefined && nameFa) metaObj.nameFaCustomized = true;
  if (patch.nameEn !== undefined && nameEn) metaObj.nameEnCustomized = true;
  if (patch.isPublic !== undefined) metaObj.visibilityCustomized = true;

  await getDb(env).prepare(`
    UPDATE assets SET
      category_id = ?, name_fa = ?, name_en = ?, icon = ?, is_active = ?, is_public = ?, needs_review = ?, meta_json = ?, updated_at = ?
    WHERE id = ?
  `).bind(
    nextCat,
    nameFa || existing.name_fa,
    nameEn || existing.name_en,
    icon,
    isActive,
    isPublic,
    needsReview,
    JSON.stringify(metaObj),
    nowS(),
    assetId
  ).run();

  const updated = await listCatalogAssets(env, { search: assetId, limit: 10 });
  return updated.assets.find((a) => a.id === assetId) || null;
}

export async function upsertAssetMapping(env, assetId, input = {}) {
  await ensureCatalogSeeded(env, { syncLegacyFeeds: false });
  const cleanAssetId = String(assetId || '').trim();
  if (!cleanAssetId) throw new HttpError(400, 'شناسه دارایی نامعتبر است.');

  const db = getDb(env);
  const asset = await db.prepare('SELECT id, external_id, category_id, base_currency, unit FROM assets WHERE id = ?').bind(cleanAssetId).first();
  if (!asset) throw new HttpError(404, 'دارایی یافت نشد.');

  const apiSourceId = String(input?.apiSourceId || '').trim();
  if (!apiSourceId) throw new HttpError(400, 'انتخاب منبع API الزامی است.');

  const src = await db.prepare('SELECT id, supported, source_type FROM api_sources WHERE id = ?').bind(apiSourceId).first();
  if (!src) throw new HttpError(404, 'منبع API انتخاب‌شده یافت نشد.');

  if (
    (cleanAssetId === 'usdt' || asset.category_id === 'crypto' || isExcludedTablooCrypto(asset.external_id || cleanAssetId, asset.category_id)) &&
    apiSourceId === TABLOO_SOURCE_ID
  ) {
    throw new HttpError(400, 'تتر و رمزارزها نباید به منبع Tabloo متصل شوند.');
  }

  const externalSymbol = String(input.externalSymbol || cleanAssetId).trim().slice(0, 80);
  if (!externalSymbol) throw new HttpError(400, 'نماد خارجی نامعتبر است.');
  const priority = Math.max(1, Math.min(99, Math.floor(Number(input.priority) || 1)));
  const isPrimary = Boolean(input.isPrimary);
  const isEnabled = input.isEnabled !== false;
  const unit = String(input.unit || asset.unit || 'unit').trim().slice(0, 32);
  const currency = String(input.currency || asset.base_currency || 'IRT').trim().toUpperCase().slice(0, 16);
  const t = nowS();

  const stmts = [];
  if (isPrimary) {
    stmts.push(db.prepare('UPDATE asset_api_mappings SET is_primary = 0, updated_at = ? WHERE asset_id = ?').bind(t, cleanAssetId));
    stmts.push(db.prepare('UPDATE assets SET primary_source_id = ?, updated_at = ? WHERE id = ?').bind(apiSourceId, t, cleanAssetId));
  }
  stmts.push(db.prepare(`
    INSERT INTO asset_api_mappings (
      id, asset_id, api_source_id, external_symbol, priority, is_primary, is_enabled,
      unit, currency, unit_size, config_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, '{}', ?, ?)
    ON CONFLICT(asset_id, api_source_id) DO UPDATE SET
      external_symbol = excluded.external_symbol,
      priority = excluded.priority,
      is_primary = excluded.is_primary,
      is_enabled = excluded.is_enabled,
      unit = excluded.unit,
      currency = excluded.currency,
      updated_at = excluded.updated_at
  `).bind(makeMappingId(cleanAssetId, apiSourceId), cleanAssetId, apiSourceId, externalSymbol, priority, isPrimary ? 1 : 0, isEnabled ? 1 : 0, unit, currency, t, t));

  if (typeof db.batch === 'function') {
    await db.batch(stmts);
  } else {
    for (const s of stmts) await s.run();
  }

  const list = await listCatalogAssets(env, { search: cleanAssetId, limit: 10 });
  return list.assets.find((a) => a.id === cleanAssetId) || null;
}

export async function removeAssetMapping(env, assetId, mappingId) {
  await ensureCatalogSeeded(env, { syncLegacyFeeds: false });
  const m = await getDb(env).prepare('SELECT id, api_source_id, is_primary FROM asset_api_mappings WHERE id = ? AND asset_id = ?')
    .bind(String(mappingId), assetId).first();
  if (!m) throw new HttpError(404, 'اتصال منبع یافت نشد.');
  const t = nowS();
  await getDb(env).prepare('DELETE FROM asset_api_mappings WHERE id = ?').bind(m.id).run();
  if (Number(m.is_primary)) {
    const next = await getDb(env).prepare(`
      SELECT id, api_source_id FROM asset_api_mappings
      WHERE asset_id = ? AND is_enabled = 1 ORDER BY priority ASC, id ASC LIMIT 1
    `).bind(assetId).first();
    if (next) {
      await getDb(env).batch([
        getDb(env).prepare('UPDATE asset_api_mappings SET is_primary = 1, updated_at = ? WHERE id = ?').bind(t, next.id),
        getDb(env).prepare('UPDATE assets SET primary_source_id = ?, updated_at = ? WHERE id = ?').bind(next.api_source_id, t, assetId)
      ]);
    } else {
      await getDb(env).prepare("UPDATE assets SET primary_source_id = '', updated_at = ? WHERE id = ?").bind(t, assetId).run();
    }
  }
  return { ok: true };
}

export async function bulkAssignAssetSource(env, { assetIds, apiSourceId, isPrimary = false }) {
  await ensureCatalogSeeded(env, { syncLegacyFeeds: false });
  const ids = Array.isArray(assetIds) ? assetIds.filter(Boolean).slice(0, 100) : [];
  if (!ids.length) throw new HttpError(400, 'هیچ دارایی‌ای انتخاب نشده است.');
  const src = await getDb(env).prepare('SELECT id FROM api_sources WHERE id = ?').bind(String(apiSourceId || '')).first();
  if (!src) throw new HttpError(404, 'منبع API یافت نشد.');

  let updated = 0;
  let skipped = 0;
  for (const assetId of ids) {
    if (assetId === 'usdt' && src.id === TABLOO_SOURCE_ID) {
      skipped += 1;
      continue;
    }
    try {
      await upsertAssetMapping(env, assetId, { apiSourceId: src.id, externalSymbol: assetId, isPrimary, priority: isPrimary ? 1 : 5 });
      updated += 1;
    } catch {
      skipped += 1;
    }
  }
  return { ok: true, updated, skipped };
}

export async function getCatalogSummary(env) {
  await ensureCatalogSeeded(env, { syncLegacyFeeds: false });
  const db = getDb(env);
  const [srcRow, assetRow, histRows, withHistAssets, syncRows, latestJob] = await Promise.all([
    db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN is_enabled = 1 AND supported = 1 THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN supported = 0 THEN 1 ELSE 0 END) AS unsupported
      FROM api_sources
    `).first(),
    db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN price_status IN ('active', 'priced') OR last_price > 0 THEN 1 ELSE 0 END) AS priced,
        SUM(CASE WHEN price_status NOT IN ('active', 'priced') AND (last_price IS NULL OR last_price <= 0) THEN 1 ELSE 0 END) AS no_price,
        SUM(CASE WHEN history_status IN ('active', 'partial') THEN 1 ELSE 0 END) AS with_history,
        SUM(CASE WHEN history_status = 'no_history' THEN 1 ELSE 0 END) AS no_history,
        SUM(CASE WHEN needs_review = 1 THEN 1 ELSE 0 END) AS needs_review,
        SUM(CASE WHEN is_public = 1 THEN 1 ELSE 0 END) AS published
      FROM assets
    `).first(),
    getHistoryDb(env).prepare('SELECT COUNT(*) AS cnt FROM source_history_daily').first(),
    getHistoryDb(env).prepare('SELECT COUNT(DISTINCT asset_id) AS cnt FROM source_history_daily').first(),
    db.prepare('SELECT * FROM sync_status').all(),
    db.prepare('SELECT * FROM import_jobs ORDER BY started_at DESC LIMIT 1').first()
  ]);

  const syncStatus = {};
  for (const r of syncRows?.results || []) {
    const key = `${r.source_id}_${r.scope}`;
    const item = {
      sourceId: r.source_id,
      scope: r.scope,
      intervalSec: r.scope === 'latest' ? TABLOO_SYNC_INTERVAL_SEC : 86400,
      lastAttemptAt: Number(r.last_attempt_at) || null,
      lastSuccessAt: Number(r.last_success_at) || null,
      lastStatus: r.status || 'idle',
      lastError: r.last_error || null,
      lastVersion: r.last_source_published_at || '',
      recordsCount: Number(r.records_count) || 0,
      meta: safeJsonParse(r.meta_json, {})
    };
    syncStatus[key] = item;
    if (r.source_id === TABLOO_SOURCE_ID && r.scope === 'latest') {
      syncStatus.tabloo_latest = item;
    }
  }

  return {
    sources: {
      total: Number(srcRow?.total) || 0,
      active: Number(srcRow?.active) || 0,
      unsupported: Number(srcRow?.unsupported) || 0
    },
    assets: {
      total: Number(assetRow?.total) || 0,
      priced: Number(assetRow?.priced) || 0,
      noPrice: Number(assetRow?.no_price) || 0,
      withHistory: Number(assetRow?.with_history) || 0,
      withImportedHistory: Number(withHistAssets?.cnt) || 0,
      noHistory: Number(assetRow?.no_history) || 0,
      needsReview: Number(assetRow?.needs_review) || 0,
      published: Number(assetRow?.published) || 0
    },
    tablooPolicy: {
      primarySourceId: TABLOO_SOURCE_ID,
      fallbackAfterSec: TABLOO_FALLBACK_AFTER_SEC,
      fallbackAfterHours: Math.round(TABLOO_FALLBACK_AFTER_SEC / 3600)
    },
    sourceHistoryRows: Number(histRows?.cnt) || 0,
    syncStatus,
    latestImportJob: latestJob || null,
    adapters: Object.values(ADAPTER_REGISTRY).map((ad) => ({
      ...ad,
      labelFa: ad.label
    }))
  };
}

export async function syncTablooCatalogAndPrices(env, {
  force = false,
  nowSec = nowS(),
  fetchJson = null,
  includeHistoryIndex = false
} = {}) {
  await ensureCatalogSeeded(env, { syncLegacyFeeds: false });
  const db = getDb(env);

  const syncRow = await db.prepare("SELECT * FROM sync_status WHERE source_id = ? AND scope = 'latest'")
    .bind(TABLOO_SOURCE_ID).first();
  if (!force && syncRow && !isTablooSyncDue(syncRow.last_success_at, nowSec, TABLOO_SYNC_INTERVAL_SEC)) {
    return {
      ok: true,
      skipped: true,
      reason: 'not_due',
      nextDueAt: Number(syncRow.last_success_at) + TABLOO_SYNC_INTERVAL_SEC
    };
  }

  await db.prepare(`
    INSERT INTO sync_status (source_id, scope, last_attempt_at, status, updated_at)
    VALUES (?, 'latest', ?, 'running', ?)
    ON CONFLICT(source_id, scope) DO UPDATE SET last_attempt_at = excluded.last_attempt_at, status = 'running', updated_at = excluded.updated_at
  `).bind(TABLOO_SOURCE_ID, nowSec, nowSec).run();

  try {
    const [symRes, priceRes, histRes] = await Promise.all([
      fetchTablooSymbols({ fetchJson }),
      fetchTablooLatestPrices({ fetchJson, sourceFile: 'latest-toman.json' }),
      includeHistoryIndex ? fetchTablooHistoryIndex({ fetchJson }) : Promise.resolve({ entries: [], excludedCrypto: 0 })
    ]);

    const publishedVersion = priceRes.publishedAt || symRes.publishedAt || '';
    if (!force && publishedVersion && syncRow?.last_source_published_at && syncRow.last_source_published_at === publishedVersion) {
      await execBatchChunked(db, [
        db.prepare("UPDATE sync_status SET last_success_at = ?, status = 'unchanged', last_error = '', updated_at = ? WHERE source_id = ? AND scope = 'latest'")
          .bind(nowSec, nowSec, TABLOO_SOURCE_ID),
        db.prepare("UPDATE api_sources SET last_request_at = ?, last_success_at = ?, last_error = '', updated_at = ? WHERE id = ?")
          .bind(nowSec, nowSec, nowSec, TABLOO_SOURCE_ID)
      ]);
      return { ok: true, skipped: true, reason: 'unchanged_published_at', publishedVersion };
    }

    // تبدیل خروجی‌های fetchTabloo* به ساختار مورد انتظار buildTablooMergedCatalog
    const latestItemsMap = {};
    for (const [sym, rec] of priceRes.pricesBySymbol.entries()) {
      latestItemsMap[sym] = rec;
    }
    const historyIndexMap = {};
    for (const h of histRes.entries || []) {
      historyIndexMap[h.symbol] = h;
    }
    const existingRows = (await db.prepare('SELECT * FROM assets').all())?.results || [];
    const existingAssetsMap = {};
    for (const r of existingRows) {
      existingAssetsMap[r.id] = dbRowToAsset(r, null);
    }

    const merged = buildTablooMergedCatalog({
      symbolsData: symRes.symbols,
      latestItemsMap,
      historyIndexMap,
      existingAssetsMap,
      nowSec
    });

    const stmts = [];
    for (const a of merged.assets) {
      const existing = existingAssetsMap[a.id];
      const isDomesticCore = Boolean(existing?.meta?.existingDomestic);

      stmts.push(
        db.prepare(`
          INSERT INTO assets (
            id, external_id, symbol, name_fa, name_en, category_id, source_category,
            base_currency, unit, unit_size, price_status, history_status, is_active, is_public,
            icon, needs_review, primary_source_id, last_price, last_price_at, last_sync_at,
            meta_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            external_id = CASE WHEN assets.external_id = '' THEN excluded.external_id ELSE assets.external_id END,
            name_fa = excluded.name_fa,
            name_en = excluded.name_en,
            category_id = CASE WHEN ? = 1 THEN assets.category_id ELSE excluded.category_id END,
            is_active = CASE WHEN excluded.is_active = 1 THEN 1 ELSE assets.is_active END,
            is_public = excluded.is_public,
            last_price = COALESCE(excluded.last_price, assets.last_price),
            last_price_at = COALESCE(excluded.last_price_at, assets.last_price_at),
            last_sync_at = excluded.last_sync_at,
            price_status = CASE WHEN excluded.last_price IS NOT NULL THEN 'active' ELSE assets.price_status END,
            history_status = CASE
              WHEN assets.history_status = 'active' THEN 'active'
              WHEN excluded.history_status = 'active' THEN 'active'
              ELSE assets.history_status
            END,
            primary_source_id = CASE
              WHEN assets.primary_source_id = '' THEN excluded.primary_source_id
              ELSE assets.primary_source_id
            END,
            needs_review = CASE WHEN ? = 1 THEN assets.needs_review ELSE excluded.needs_review END,
            meta_json = excluded.meta_json,
            updated_at = excluded.updated_at
        `).bind(
          a.id,
          a.externalId,
          a.symbol,
          a.nameFa,
          a.nameEn,
          a.categoryId,
          a.sourceCategory,
          a.baseCurrency,
          a.unit,
          a.unitSize,
          a.priceStatus,
          a.historyStatus,
          a.isActive ? 1 : 0,
          a.isPublic ? 1 : 0,
          a.icon,
          a.needsReview ? 1 : 0,
          a.primarySourceId || '',
          a.lastPrice,
          a.lastPriceAt,
          a.lastSyncAt,
          JSON.stringify(a.meta || {}),
          nowSec,
          nowSec,
          isDomesticCore ? 1 : 0,
          isDomesticCore ? 1 : 0
        )
      );

      // اتصال fallback به Tabloo برای دارایی‌های داخلی غیرتتری (بدون تغییر منبع اصلی آن‌ها)
      if (a.id !== 'usdt' && a.categoryId !== 'crypto') {
        stmts.push(
          db.prepare(`
            INSERT OR IGNORE INTO asset_api_mappings (
              id, asset_id, api_source_id, external_symbol, priority, is_primary, is_enabled,
              unit, currency, unit_size, config_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, '{}', ?, ?)
          `).bind(
            makeMappingId(a.id, TABLOO_SOURCE_ID),
            a.id,
            TABLOO_SOURCE_ID,
            a.externalId,
            isDomesticCore ? 4 : 1,
            isDomesticCore ? 0 : 1,
            a.unit || 'unit',
            a.baseCurrency || 'IRT',
            Number(a.unitSize) || 1,
            nowSec,
            nowSec
          )
        );
      }
    }

    await execBatchChunked(db, stmts, 25);

    const summaryMeta = {
      publishedVersion,
      totalSymbolsNonCrypto: symRes.symbols.length,
      excludedCryptoSymbols: symRes.excludedCrypto,
      excludedCryptoPrices: priceRes.excludedCrypto,
      excludedCryptoHistory: histRes.excludedCrypto || 0,
      excludedBubbleCount: merged.stats.excludedBubbleCount || 0,
      excludedBubbles: merged.excludedBubble || [],
      historyIndexCount: (histRes.entries || []).length,
      totalNonCryptoAssets: merged.stats.nonCryptoCount,
      ...merged.stats
    };

    await execBatchChunked(db, [
      db.prepare(`
        UPDATE sync_status SET
          last_success_at = ?, last_source_published_at = ?, records_count = ?,
          status = 'ok', last_error = '', meta_json = ?, updated_at = ?
        WHERE source_id = ? AND scope = 'latest'
      `).bind(nowSec, publishedVersion, merged.stats.nonCryptoCount, JSON.stringify(summaryMeta), nowSec, TABLOO_SOURCE_ID),
      db.prepare(`
        UPDATE api_sources SET
          last_request_at = ?, last_success_at = ?, last_error = '', updated_at = ?
        WHERE id = ?
      `).bind(nowSec, nowSec, nowSec, TABLOO_SOURCE_ID)
    ]);

    return { ok: true, skipped: false, ...summaryMeta };
  } catch (err) {
    const msg = String(err?.message || 'tabloo_sync_failed').slice(0, 300);
    await execBatchChunked(db, [
      db.prepare("UPDATE sync_status SET status = 'error', last_error = ?, updated_at = ? WHERE source_id = ? AND scope = 'latest'")
        .bind(msg, nowSec, TABLOO_SOURCE_ID),
      db.prepare('UPDATE api_sources SET last_request_at = ?, last_error = ?, last_error_at = ?, updated_at = ? WHERE id = ?')
        .bind(nowSec, msg, nowSec, nowSec, TABLOO_SOURCE_ID)
    ]);
    return { ok: false, error: msg };
  }
}

export async function getImportStatusSummary(env) {
  await ensureCatalogSeeded(env, { syncLegacyFeeds: false });
  const db = getDb(env);
  const jobsRes = await db.prepare('SELECT * FROM import_jobs ORDER BY started_at DESC LIMIT 5').all();
  const jobs = jobsRes?.results || [];
  const activeJob = jobs[0] || null;
  let progressCounts = { pending: 0, in_progress: 0, completed: 0, done: 0, failed: 0, skipped: 0, total: 0 };
  let failedSamples = [];
  if (activeJob) {
    const cntRes = await db.prepare('SELECT status, COUNT(*) AS cnt FROM import_progress WHERE job_id = ? GROUP BY status').bind(activeJob.id).all();
    for (const r of cntRes?.results || []) {
      const k = r.status;
      if (k in progressCounts) progressCounts[k] = Number(r.cnt) || 0;
      progressCounts.total += Number(r.cnt) || 0;
    }
    progressCounts.done = progressCounts.completed;
    const failRes = await db.prepare("SELECT asset_id, external_symbol, attempts, last_error FROM import_progress WHERE job_id = ? AND status = 'failed' ORDER BY updated_at DESC LIMIT 10").bind(activeJob.id).all();
    failedSamples = failRes?.results || [];
  }
  return {
    ok: true,
    activeJob,
    jobs,
    progressCounts,
    failedSamples,
    defaultDailyWriteBudget: DEFAULT_DAILY_WRITE_BUDGET
  };
}

export async function startOrResumeTablooImport(env, opts = {}) {
  await ensureCatalogSeeded(env, { syncLegacyFeeds: false });
  const jobInfo = await createOrResumeTablooImportJob(getDb(env), {
    jobId: opts.jobId || null,
    dailyWriteBudget: opts.dailyWriteBudget || DEFAULT_DAILY_WRITE_BUDGET,
    batchSize: opts.batchSize || 200,
    ...(opts.fetchJson ? { fetchIndexFn: () => fetchTablooHistoryIndex({ fetchJson: opts.fetchJson }) } : {}),
    nowSec: opts.nowSec || nowS()
  });
  const stepResult = await runTablooImportStep(getDb(env), jobInfo.id, {
    historyDb: getHistoryDb(env),
    maxSymbols: Math.max(1, Math.min(200, Number(opts.maxSymbols) || 5)),
    batchSize: Math.max(50, Math.min(500, Number(opts.batchSize) || 200)),
    dailyWriteBudget: Math.max(100, Number(opts.dailyWriteBudget) || DEFAULT_DAILY_WRITE_BUDGET),
    maxWritesPerRun: opts.maxWritesPerRun ?? 1500,
    fetchJson: opts.fetchJson || null,
    retryFailed: Boolean(opts.retryFailed),
    ...(opts.fetchHistoryFn ? { fetchHistoryFn: opts.fetchHistoryFn } : {}),
    ...(opts.nowSec ? { nowFn: () => opts.nowSec } : {})
  });
  const status = await getImportStatusSummary(env);
  return { ok: true, jobInfo, stepResult, status };
}

/**
 * اجرای خودکار و تدریجی انتقال تاریخچه روزانه Tabloo به D1 در Cron سرور.
 * - اگر مدیر ایمپورت را متوقف کرده باشد (`paused`)، خودسرانه از سر نمی‌گیرد.
 * - اگر آخرین جاب کامل شده باشد (`completed` / `completed_with_errors`)، درخواست شبکه اضافه ارسال نمی‌کند.
 * - اگر بودجه نوشتن روزانه D1 تمام شده باشد (`budget_paused` در همان روز UTC)، بدون هزینه متوقف می‌ماند و روز بعد ادامه می‌دهد.
 * - برای جلوگیری از timeout یا عبور از محدودیت Worker Free، در هر اجرا محدود به `maxSymbols` و `maxWritesPerRun` است.
 */
export async function advanceTablooHistoryImportCron(env, opts = {}) {
  const db = getDb(env);
  if (!db) return { ok: false, skipped: true, reason: 'no_db' };
  const autoFlag = String(env?.TABLOO_AUTO_IMPORT ?? '').trim().toLowerCase();
  if (autoFlag === '0' || autoFlag === 'false' || autoFlag === 'off') {
    return { ok: true, skipped: true, reason: 'disabled_by_env' };
  }

  await ensureCatalogSeeded(env, { syncLegacyFeeds: false });
  const t = Number(opts.nowSec) || nowS();
  const dayKey = todayUtcKey(t);
  const dailyBudget = Math.max(100, Number(opts.dailyWriteBudget) || DEFAULT_DAILY_WRITE_BUDGET);
  const maxSymbols = Math.max(1, Math.min(20, Number(opts.maxSymbols) || 1));
  const batchSize = Math.max(50, Math.min(500, Number(opts.batchSize) || 200));
  const maxWritesPerRun = Math.max(50, Math.min(5000, Number(opts.maxWritesPerRun) || DEFAULT_CRON_MAX_WRITES_PER_RUN));

  const latestJob = await db
    .prepare("SELECT * FROM import_jobs WHERE source_id = ? AND job_type = 'tabloo_history' ORDER BY started_at DESC LIMIT 1")
    .bind(TABLOO_SOURCE_ID)
    .first();

  if (latestJob) {
    if (latestJob.status === 'paused') {
      return { ok: true, skipped: true, reason: 'paused_by_admin', jobId: latestJob.id };
    }
    if ((latestJob.status === 'completed' || latestJob.status === 'completed_with_errors') && !opts.forceNewJob) {
      return { ok: true, skipped: true, reason: 'already_completed', jobId: latestJob.id };
    }
    if (
      latestJob.status === 'budget_paused' &&
      latestJob.budget_day === dayKey &&
      Number(latestJob.writes_used_today || 0) >= Number(latestJob.daily_write_budget || dailyBudget)
    ) {
      return { ok: true, skipped: true, reason: 'daily_budget_exhausted', jobId: latestJob.id, writesUsedToday: Number(latestJob.writes_used_today || 0) };
    }
  }

  await db.prepare(`
    INSERT INTO sync_status (source_id, scope, last_attempt_at, status, updated_at)
    VALUES (?, 'history', ?, 'running', ?)
    ON CONFLICT(source_id, scope) DO UPDATE SET last_attempt_at = excluded.last_attempt_at, status = 'running', updated_at = excluded.updated_at
  `).bind(TABLOO_SOURCE_ID, t, t).run();

  try {
    const jobInfo = await createOrResumeTablooImportJob(db, {
      jobId: latestJob && ['pending', 'running', 'budget_paused'].includes(latestJob.status) ? latestJob.id : null,
      dailyWriteBudget: dailyBudget,
      batchSize,
      ...(opts.fetchIndexFn
        ? { fetchIndexFn: opts.fetchIndexFn }
        : (opts.fetchJson ? { fetchIndexFn: () => fetchTablooHistoryIndex({ fetchJson: opts.fetchJson }) } : {})),
      nowSec: t
    });

    const stepResult = await runTablooImportStep(db, jobInfo.id, {
      historyDb: getHistoryDb(env),
      maxSymbols,
      batchSize,
      dailyWriteBudget: dailyBudget,
      maxWritesPerRun,
      fetchJson: opts.fetchJson || null,
      ...(opts.fetchHistoryFn ? { fetchHistoryFn: opts.fetchHistoryFn } : {}),
      nowFn: () => t
    });

    const syncState = stepResult.status === 'completed' || stepResult.status === 'completed_with_errors'
      ? 'ok'
      : (stepResult.status === 'budget_paused' ? 'budget_paused' : 'running');
    const totalSavedRows = Number(stepResult.job?.saved_rows || 0);
    await db.prepare(`
      UPDATE sync_status SET
        last_success_at = ?, records_count = ?, status = ?, last_error = '', meta_json = ?, updated_at = ?
      WHERE source_id = ? AND scope = 'history'
    `).bind(
      t,
      totalSavedRows,
      syncState,
      JSON.stringify({
        jobId: jobInfo.id,
        jobStatus: stepResult.status,
        savedInRun: Number(stepResult.saved || 0),
        duplicatesInRun: Number(stepResult.duplicates || 0),
        writesUsedInRun: Number(stepResult.writesUsedInRun || 0),
        writesUsedToday: Number(stepResult.writesUsedToday || 0),
        remainingSymbols: Number(stepResult.remainingSymbols ?? 0)
      }),
      t,
      TABLOO_SOURCE_ID
    ).run();

    return { ok: true, skipped: false, jobId: jobInfo.id, ...stepResult };
  } catch (err) {
    const msg = String(err?.message || 'tabloo_history_cron_failed').slice(0, 300);
    await db.prepare("UPDATE sync_status SET status = 'error', last_error = ?, updated_at = ? WHERE source_id = ? AND scope = 'history'")
      .bind(msg, t, TABLOO_SOURCE_ID).run();
    return { ok: false, skipped: false, error: msg };
  }
}

export async function pauseTablooImport(env, jobId = null) {
  await ensureCatalogSeeded(env, { syncLegacyFeeds: false });
  const t = nowS();
  if (jobId) {
    await getDb(env).prepare("UPDATE import_jobs SET status = 'paused', updated_at = ? WHERE id = ?").bind(t, jobId).run();
  } else {
    await getDb(env).prepare("UPDATE import_jobs SET status = 'paused', updated_at = ? WHERE status IN ('running', 'pending', 'budget_paused')").bind(t).run();
  }
  return getImportStatusSummary(env);
}

export async function retryFailedTablooImport(env, jobId = null, opts = {}) {
  await ensureCatalogSeeded(env, { syncLegacyFeeds: false });
  const targetJob = jobId
    ? await getDb(env).prepare('SELECT id FROM import_jobs WHERE id = ?').bind(jobId).first()
    : await getDb(env).prepare('SELECT id FROM import_jobs ORDER BY started_at DESC LIMIT 1').first();
  if (!targetJob) throw new HttpError(404, 'هیچ کار ایمپورتی یافت نشد.');
  const stepResult = await runTablooImportStep(getDb(env), targetJob.id, {
    historyDb: getHistoryDb(env),
    maxSymbols: Math.max(1, Math.min(100, Number(opts.maxSymbols) || 10)),
    batchSize: Math.max(50, Math.min(500, Number(opts.batchSize) || 200)),
    dailyWriteBudget: Math.max(100, Number(opts.dailyWriteBudget) || DEFAULT_DAILY_WRITE_BUDGET),
    maxWritesPerRun: opts.maxWritesPerRun ?? 1500,
    fetchJson: opts.fetchJson || null,
    retryFailed: true
  });
  const status = await getImportStatusSummary(env);
  return { ok: true, stepResult, status };
}

// خواندن تاریخچه روزانه واقعی یک دارایی از source_history_daily (برای بسته‌های نمودار سمت سرور؛ بدون هیچ درخواست کاربر به API خارجی)
export async function getActiveSourceHistoryDaily(env, assetId, sinceTs = 0, source = TABLOO_HISTORY_SOURCE_TAG) {
  const histDb = getHistoryDb(env);
  if (!histDb || !assetId) return [];
  try {
    const aid = String(assetId);
    const res = await histDb.prepare(`
      SELECT day_ts, open_price, high_price, low_price, close_price, currency, unit
      FROM source_history_daily
      WHERE asset_id = ? AND source = ? AND day_ts >= ?
      ORDER BY day_ts ASC
    `).bind(aid, String(source), Math.max(0, Math.floor(Number(sinceTs) || 0))).all();
    return (res?.results || []).map((r) => [
      Number(r.day_ts),
      applyCanonicalPriceScale(Number(r.close_price), { id: aid })
    ]);
  } catch {
    return [];
  }
}

export async function getActiveSourceHistoryDailyDetailed(env, assetId, sinceTs = 0, source = null) {
  const db = getHistoryDb(env);
  if (!db || !assetId) return [];
  try {
    const aid = String(assetId);
    const ts = Math.max(0, Math.floor(Number(sinceTs) || 0));
    const sql = source
      ? `SELECT day_ts, open_price, high_price, low_price, close_price, volume, ticks, source, upstream_source, currency, unit, quality, date_jalali FROM source_history_daily WHERE asset_id = ? AND source = ? AND day_ts >= ? ORDER BY day_ts ASC`
      : `SELECT day_ts, open_price, high_price, low_price, close_price, volume, ticks, source, upstream_source, currency, unit, quality, date_jalali FROM source_history_daily WHERE asset_id = ? AND day_ts >= ? ORDER BY day_ts ASC`;
    const res = source
      ? await db.prepare(sql).bind(aid, String(source), ts).all()
      : await db.prepare(sql).bind(aid, ts).all();
    const spec = getAssetUnitSpec({ id: aid });
    return (res?.results || []).map((r) => ({
      ts: Number(r.day_ts),
      price: applyCanonicalPriceScale(Number(r.close_price), { id: aid }),
      src: String(r.source || ''),
      currency: resolveCanonicalCurrency({ id: aid, rawCurrency: r.currency }),
      unit: spec.baseUnit || String(r.unit || ''),
      quality: String(r.quality || '')
    }));
  } catch {
    return [];
  }
}

export async function bulkSetAssetsPublic(env, { assetIds = null, categoryId = null, search = '', status = '', isPublic = true } = {}) {
  await ensureCatalogSeeded(env, { syncLegacyFeeds: false });
  const db = getDb(env);
  const pubVal = isPublic ? 1 : 0;
  const t = nowS();

  const metaExpr = "json_set(CASE WHEN json_valid(meta_json) THEN meta_json ELSE '{}' END, '$.visibilityCustomized', json('true'))";

  if (Array.isArray(assetIds) && assetIds.length > 0) {
    const cleanIds = assetIds.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 500);
    if (!cleanIds.length) throw new HttpError(400, 'هیچ دارایی معتبری انتخاب نشده است.');
    const stmts = cleanIds.map((id) =>
      db.prepare(`UPDATE assets SET is_public = ?, meta_json = ${metaExpr}, updated_at = ? WHERE id = ?`).bind(pubVal, t, id)
    );
    await execBatchChunked(db, stmts, 25);
    return { ok: true, updated: cleanIds.length, isPublic: Boolean(isPublic) };
  }

  const where = [];
  const binds = [];
  if (categoryId && categoryId !== 'all') {
    where.push('category_id = ?');
    binds.push(normalizeCategoryFilter(String(categoryId)));
  }
  const s = String(search || '').trim();
  if (s) {
    const like = `%${s}%`;
    where.push('(id LIKE ? OR symbol LIKE ? OR external_id LIKE ? OR name_fa LIKE ? OR name_en LIKE ?)');
    binds.push(like, like, like, like, like);
  }
  const st = String(status || '').trim();
  if (st === 'priced') where.push("(price_status IN ('active', 'priced') OR last_price > 0)");
  else if (st === 'no_price') where.push("(price_status NOT IN ('active', 'priced') AND (last_price IS NULL OR last_price <= 0))");
  else if (st === 'needs_review') where.push('needs_review = 1');

  if (!where.length && pubVal === 1) {
    // Safety: avoid accidentally publishing unpriced rows when applying across everything without filter
    where.push("(price_status IN ('active', 'priced') OR last_price > 0)");
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const info = await db.prepare(`UPDATE assets SET is_public = ?, meta_json = ${metaExpr}, updated_at = ? ${whereSql}`).bind(pubVal, t, ...binds).run();
  return { ok: true, updated: Number(info?.meta?.changes || 0), isPublic: Boolean(isPublic) };
}

export async function listPublicPricedCatalogAssets(env) {
  const db = getDb(env);
  if (!db) return [];
  try {
    const res = await db.prepare(`
      SELECT id, external_id, symbol, name_fa, name_en, category_id, base_currency,
             unit, unit_size, last_price, last_price_at, primary_source_id, icon, meta_json
      FROM assets
      WHERE is_public = 1 AND is_active = 1 AND last_price > 0 AND category_id != 'crypto'
      ORDER BY category_id ASC, name_fa ASC
      LIMIT 400
    `).all();
    return (res?.results || []).map((r) => {
      const meta = safeJsonParse(r.meta_json, {});
      const canonical = getCanonicalAssetEntry({ id: r.id, externalSymbol: r.external_id, symbol: r.symbol });
      const unitSpec = getAssetUnitSpec({ id: r.id, externalSymbol: r.external_id, unitSize: r.unit_size, rawCurrency: r.base_currency });
      const cur = resolveCanonicalCurrency({ id: r.id, externalSymbol: r.external_id, rawCurrency: r.base_currency });
      const customizedName = Boolean(meta?.nameFaCustomized || meta?.nameCustomized);
      const rawNameFa = customizedName ? (r.name_fa || r.id) : (canonical?.nameFa || stripMarketSuffix(r.name_fa || r.id));
      const cleanSym = canonical?.sym || String(r.symbol || r.external_id || r.id.toUpperCase()).trim();
      const scaledPrice = applyCanonicalPriceScale(Number(r.last_price), { id: r.id, externalSymbol: r.external_id, unitSize: r.unit_size });
      const specUnitFa = getAssetSpecUnitFa({
        id: r.id,
        externalSymbol: r.external_id,
        categoryId: r.category_id,
        currency: cur,
        unit: unitSpec.baseUnit || r.unit
      });
      return {
        id: r.id,
        symbol: cleanSym,
        nameFa: stripMarketSuffix(rawNameFa),
        nameEn: r.name_en || canonical?.nameEn || '',
        categoryId: normalizeCategoryFilter(r.category_id || 'other'),
        currency: cur,
        displayUnit: displayUnitForCurrency(cur),
        specUnitFa,
        unitSize: unitSpec.scaleDivisor > 1 ? 1 : (Number(r.unit_size) || 1),
        price: scaledPrice,
        priceTimestamp: Number(r.last_price_at) || null,
        primarySourceId: r.primary_source_id || 'tabloo',
        icon: r.icon || '',
        meta: {
          ...meta,
          ...(unitSpec.verificationStatus && unitSpec.verificationStatus !== 'default'
            ? {
                unitSpec: {
                  pricingCurrency: unitSpec.pricingCurrency,
                  baseUnit: unitSpec.baseUnit,
                  rawScale: unitSpec.rawScale,
                  conversionFactor: unitSpec.conversionFactor,
                  verificationStatus: unitSpec.verificationStatus
                }
              }
            : {})
        }
      };
    });
  } catch {
    return [];
  }
}

export function annotateSourcesWithPool(sources = []) {
  return (Array.isArray(sources) ? sources : []).map((s) => ({
    ...s,
    pool: getSourcePool(s)
  }));
}
