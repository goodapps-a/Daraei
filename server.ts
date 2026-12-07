// فقط پیش‌نمایش AI Studio — پروداکشن = src/worker.js
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DOMESTIC_META,
  IRAN_MARKET_MAP,
  NERKH,
  DOMESTIC_EXTRA,
  CORE_ASSETS,
  ALL_DOMESTIC_IDS,
  KV_SNAPSHOT_VERSION,
  CHART_RANGES as RANGES_MAP,
  DEFAULT_SYSTEM_FEEDS,
  preservePricePrecision,
  isTehranMarketOpen,
  isPriceItemStale,
  pruneStaleCryptoItems,
  setBoundedMapEntry,
  parseDomesticPrevClosesFromArchiveText,
  buildPriceItemRecord
} from './src/shared/market/index.js';
import {
  buildHtmlCsp,
  extractInlineScriptBodies,
  teq,
  sha256Hex,
  hmacHex,
  createMemoryRateLimiter,
  cleanEmail,
  isEmail,
  okPass,
  normCode,
  getAdminEmails,
  getPrimaryAdminEmail,
  isEmailAdmin as isEnvAdminEmail,
  getConfiguredAdminPassword as getSharedAdminPassword,
  getAdminSecret,
  hashPassword,
  verifyPassword,
  parsePbkdf2Hash,
  iterOf,
  isSafePublicUrl,
  cleanData,
  validateTransactions
} from './src/shared/security/index.js';
import {
  CRYPTO_ICONS,
  buildLocalCryptoIconsMap,
  buildDynamicCryptoIconsMap
} from './src/shared/icons/index.js';
import {
  createFetchJson,
  fetchBonbastData as sharedFetchBonbastData,
  fetchWallexHistory,
  createExchangeSources,
  fetchCryptoTickersWithFallback,
  fetchDomesticAndTetherBatch
} from './src/shared/providers/index.js';
import {
  normalizeHistorySourceTag,
  selectConsistentIntradaySeries,
  isArchiveAnchorCompatible,
  isLivePointCompatibleWithChart,
  buildHistoryMetadata,
  validateHistoryPoints,
  upsertDomesticIntradayTick,
  appendCompatibleUsdtLiveTail,
  resolveArchiveHistory,
  formatExchangePair,
  resolveExchangeCryptoHistory
} from './src/shared/history/index.js';
import {
  SPARKS_SNAPSHOT_VERSION,
  SPARK_WINDOW_SEC,
  emptySparksSnapshot,
  normalizeSparksSnapshotMeta,
  buildSparksSnapshot
} from './src/shared/sparks/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;

app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));
function isPreviewRequest(req: express.Request): boolean {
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

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!isPreviewRequest(req)) {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  }
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  if (req.path.startsWith('/api/me') || req.path.startsWith('/api/auth') || req.path.startsWith('/api/admin') || req.path.startsWith('/api/download')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, private, must-revalidate, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
  next();
});

const memRateLimiter = createMemoryRateLimiter(5000);
function getClientIp(req: express.Request): string {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.trim()) return cf.trim().slice(0, 64);
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim().slice(0, 64);
  return (req.socket?.remoteAddress || 'local').slice(0, 64);
}

function checkRateLimit(key: string, limit: number, windowSec: number): boolean {
  return memRateLimiter.check(key, limit, windowSec).allowed;
}

function verifyCsrf(req: express.Request): boolean {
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

app.use('/api', (req, res, next) => {
  if (!verifyCsrf(req)) {
    return res.status(403).json({ error: 'درخواست نامعتبر است (CSRF محافظت‌شده).' });
  }
  next();
});

// Persistent on-disk cache for genuine fetched prices (never seeded with fake data)
const CACHE_FILE = path.join(__dirname, 'cached-prices.json');
const CACHE_SPARKS_FILE = path.join(__dirname, 'cached-sparks.json');
const INTRADAY_HISTORY_FILE = path.join(__dirname, 'cached-intraday-history.json');
let cachedPrices: any = { version: KV_SNAPSHOT_VERSION, snapshotId: null, snapshotSeq: 0, updatedAt: 0, checkedAt: 0, items: {}, feeds: {} };
let cachedSparks: any = emptySparksSnapshot();
let lastFetchTime = 0;
let isFetching = false;
let sparksCacheEpoch = 0;
let isWarmingSparks = false;
const sparkBackfillCooldownUntil = new Map<string, number>();

// Load previously persisted real cache from disk if available (filtering out any legacy seed_cache entries)
try {
  if (fs.existsSync(CACHE_FILE)) {
    const raw = fs.readFileSync(CACHE_FILE, 'utf8');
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

try {
  if (fs.existsSync(CACHE_SPARKS_FILE)) {
    const rawSparks = fs.readFileSync(CACHE_SPARKS_FILE, 'utf8');
    const parsedSparks = JSON.parse(rawSparks);
    const normalized = normalizeSparksSnapshotMeta(parsedSparks);
    if (normalized.sparks && Object.keys(normalized.sparks).length > 0) {
      cachedSparks = normalized;
    }
  }
} catch (e) {
  console.warn('Failed to read cached-sparks.json:', e);
}

const ASSETS: Record<string, string> = { ...CORE_ASSETS };

const fetchJSON = createFetchJson({
  defaultHeaders: {
    accept: 'application/json',
    'user-agent': 'Darayi/1.0 (personal portfolio app)'
  },
  defaultTimeoutSec: 7
});

// Multi-exchange crypto adapters with automatic fallback and OKX multi-page pagination
const EXCHANGE_SOURCES: Record<string, any> = createExchangeSources({
  fetchJson: fetchJSON,
  nowSec: () => Math.floor(Date.now() / 1000),
  timeouts: {
    kucoinTicker: 6,
    kucoinKline: 5,
    okxTicker: 6,
    okxKline: 5,
    gateTicker: 6,
    gateKline: 5,
    binance: 5
  },
  binanceHosts: ['https://data-api.binance.vision/api/v3'],
  breakOnBinance403: false
});

export interface SystemFeed {
  id: string;
  name: string;
  url: string;
  type: 'crypto' | 'domestic' | 'tether' | 'websocket';
  status: 'active' | 'inactive';
  pingMs: number;
  reliability: string;
  priority: number;
  custom?: boolean;
}

let systemFeeds: SystemFeed[] = DEFAULT_SYSTEM_FEEDS.map((f) => ({ ...f })) as SystemFeed[];

let domesticPrevCloseCache: Record<string, number[]> | null = null;
let domesticPrevCloseTime = 0;

async function getDomesticPrevCloses(): Promise<Record<string, number[]>> {
  const now = Math.floor(Date.now() / 1000);
  if (domesticPrevCloseCache && now - domesticPrevCloseTime < 1800) {
    return domesticPrevCloseCache;
  }
  try {
    const text = await getRatesArchiveText();
    if (!text) return domesticPrevCloseCache || {};
    const map = parseDomesticPrevClosesFromArchiveText(text);
    if (Object.keys(map).length) {
      domesticPrevCloseCache = map;
      domesticPrevCloseTime = now;
    }
    return map;
  } catch {
    return domesticPrevCloseCache || {};
  }
}

type DomesticTickPoint = [number, number] | [number, number, string];
const domesticIntradayTicks = new Map<string, DomesticTickPoint[]>();
let lastIntradayDiskFlush = 0;

// Load persisted real intraday history points (corresponding to D1 price_history_v2 in Cloudflare)
try {
  if (fs.existsSync(INTRADAY_HISTORY_FILE)) {
    const raw = JSON.parse(fs.readFileSync(INTRADAY_HISTORY_FILE, 'utf8'));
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
          if (valid.length) domesticIntradayTicks.set(id, valid);
        }
      }
    }
  }
} catch {}

function recordDomesticTick(id: string, ts: number, price: number, src = '') {
  upsertDomesticIntradayTick(domesticIntradayTicks, id, ts, price, src, {
    minTs: 1500000000,
    retentionSec: 7 * 86400,
    maxLen: 600,
    trimTo: 600,
    pruneBeforeInsert: true
  });
}

function flushIntradayHistoryToDisk(nowSec: number) {
  if (nowSec - lastIntradayDiskFlush < 60) return;
  lastIntradayDiskFlush = nowSec;
  try {
    const out: Record<string, DomesticTickPoint[]> = {};
    for (const [id, arr] of domesticIntradayTicks.entries()) {
      if (arr.length) out[id] = arr;
    }
    fs.writeFileSync(INTRADAY_HISTORY_FILE, JSON.stringify(out), 'utf8');
  } catch {}
}

async function fetchBonbastData(nowSec = Math.floor(Date.now() / 1000)) {
  return sharedFetchBonbastData({ nowSec });
}

async function updateAllPrices(force = false) {
  if (isFetching) return cachedPrices;
  isFetching = true;
  const now = Math.floor(Date.now() / 1000);

  try {
    const items: Record<string, any> = { ...cachedPrices.items };
    const feeds: Record<string, any> = { ...cachedPrices.feeds };
    let freshCount = 0;

    const put = (
      id: string,
      price: number,
      change: number | null,
      src: string,
      sourceTimestamp: number | null,
      unit = 'IRT',
      extra: any = {}
    ): boolean => {
      const built = buildPriceItemRecord({
        price,
        change,
        src,
        sourceTimestamp,
        unit,
        extra,
        oldItem: items[id],
        nowSec: now
      });
      if (!built) return false;
      const effectiveT = built.effectiveT;
      items[id] = built.record;
      if (unit === 'IRT') recordDomesticTick(id, effectiveT, price, src);
      freshCount++;
      return true;
    };

    // 1. Independent Tether & Per-Asset Domestic Rates (NerkhAra -> Bonbast -> IranMarket -> Nerkhsanj -> PersianToolbox)
    const domesticTask = async () => {
      const { tetherResult, domesticRecords, resolvedDomesticIds, sourcesSummary } = await fetchDomesticAndTetherBatch({
        fetchJson: fetchJSON,
        fetchBonbast: (nowSec: number) => fetchBonbastData(nowSec),
        getPrevCloses: getDomesticPrevCloses,
        systemFeeds,
        prevItems: cachedPrices.items,
        nowSec: now
      });

      let usdtResolved = false;
      let usdtSourceUsed: string | null = null;
      if (tetherResult.ok && tetherResult.record) {
        const rec = tetherResult.record;
        if (put(rec.id, rec.price, rec.change, rec.src, rec.sourceTimestamp, rec.unit, rec.extra)) {
          usdtResolved = true;
          usdtSourceUsed = tetherResult.source;
        }
      }
      feeds.tether = { ok: usdtResolved, checkedAt: now, source: usdtSourceUsed || feeds.tether?.source || null };

      const persistedDomesticIds = new Set<string>();
      for (const rec of domesticRecords) {
        if (put(rec.id, rec.price, rec.change, rec.src, rec.sourceTimestamp, rec.unit, rec.extra)) {
          persistedDomesticIds.add(rec.id);
        }
      }

      if (persistedDomesticIds.size > 0 && resolvedDomesticIds.size > 0) {
        const primarySrc = Object.entries(sourcesSummary).sort((a, b) => Number(b[1]) - Number(a[1]))[0]?.[0] || 'multi';
        feeds.domestic = { ok: true, checkedAt: now, count: persistedDomesticIds.size, source: primarySrc, sources: sourcesSummary };
      } else {
        feeds.domestic = { ok: false, checkedAt: now, error: 'no_fresh_domestic_source', fallback: 'cached_values_preserved' };
      }
    };

    // 2. Crypto Rates according to active feeds and prioritized order
    const cryptoTask = async () => {
      const res = await fetchCryptoTickersWithFallback({
        sources: EXCHANGE_SOURCES,
        systemFeeds,
        cap: 450,
        requireUnicodeAlnumBase: false,
        maxErrorLen: 200,
        maxJoinedErrorLen: 1000
      });
      if (res.ok) {
        const freshCryptoIds = new Set<string>();
        for (const x of res.rows) {
          const base = String(x.base);
          const id = base.toLowerCase();
          freshCryptoIds.add(id);
          const srcTs = (Number.isFinite(x.ts) && x.ts > 1500000000 && x.ts <= now + 300) ? Math.floor(x.ts) : null;
          put(id, x.last, x.open > 0 ? (x.last / x.open - 1) * 100 : null, String(res.source || ''), srcTs, 'USDT', {
            crypto: 1,
            name: ASSETS[id] || base,
            sym: base,
            pair: x.pair,
            vol: x.vol || 0,
            priceType: 'last'
          });
        }
        pruneStaleCryptoItems(items, freshCryptoIds);
        feeds.crypto = { ok: true, checkedAt: now, count: res.rows.length, source: res.source };
        return;
      }
      feeds.crypto = { ok: false, checkedAt: now, error: res.error };
    };

    await Promise.allSettled([domesticTask(), cryptoTask()]);

    const prevHadItems = Object.keys(cachedPrices.items || {}).length > 0;
    const prevSeq = Number(cachedPrices.snapshotSeq) || (prevHadItems ? 1 : 0);
    const nextSeq = freshCount > 0 ? prevSeq + 1 : prevSeq;
    const nextUpdatedAt = freshCount > 0 ? now : (cachedPrices.updatedAt || 0);
    const nextCheckedAt = freshCount > 0 ? now : (cachedPrices.checkedAt || 0);
    const nextSnapshotId = freshCount > 0
      ? `snap_${nextCheckedAt}_${nextSeq}`
      : (prevHadItems ? (cachedPrices.snapshotId || `snap_${nextCheckedAt}_${prevSeq}`) : null);

    cachedPrices = {
      version: KV_SNAPSHOT_VERSION,
      snapshotId: nextSnapshotId,
      snapshotSeq: nextSeq,
      updatedAt: nextUpdatedAt,
      checkedAt: nextCheckedAt,
      items,
      feeds
    };
    if (freshCount > 0) {
      lastFetchTime = now;
    }

    if (freshCount > 0) {
      try {
        await updateServerSparks(cachedPrices.items, now, 48);
      } catch (e) {
        console.warn('Failed to update server sparklines:', e);
      }
      scheduleRemainingServerSparksWarmup();
      try {
        fs.writeFileSync(CACHE_FILE, JSON.stringify(cachedPrices, null, 2), 'utf8');
      } catch (e) {
        console.warn('Failed to persist cache to disk:', e);
      }
      flushIntradayHistoryToDisk(now);
      evaluateAllStoredAlerts();
    }
  } catch (err: any) {
    console.error('Error updating prices:', err);
  } finally {
    isFetching = false;
  }
  return cachedPrices;
}

async function updateServerSparks(items: Record<string, any>, nowSec: number, maxBackfill = 48) {
  const epochAtStart = sparksCacheEpoch;
  const prevSparks = (cachedSparks && cachedSparks.sparks && typeof cachedSparks.sparks === 'object') ? cachedSparks.sparks : {};
  if (!items || (!Object.keys(items).length && !Object.keys(prevSparks).length)) {
    return { snapshot: cachedSparks, remainingCandidates: 0, attempted: 0 };
  }

  const domesticSeriesMap = new Map<string, any>();
  for (const id of ALL_DOMESTIC_IDS) {
    if (id === 'usdt') continue;
    const ticksAll = domesticIntradayTicks.get(id) || [];
    const ticks24h = ticksAll.filter((p) => p[0] >= nowSec - SPARK_WINDOW_SEC && p[0] <= nowSec + 60);
    if (ticks24h.length >= 2) {
      domesticSeriesMap.set(id, ticks24h);
    } else {
      const ticks7d = ticksAll.filter((p) => p[0] >= nowSec - 7 * 86400 && p[0] <= nowSec + 60);
      if (ticks7d.length >= 2) {
        domesticSeriesMap.set(id, { pts: ticks7d, range: '1W' });
      }
    }
  }
  const ticksUsdt = (domesticIntradayTicks.get('usdt') || []).filter((p) => p[0] >= nowSec - SPARK_WINDOW_SEC && p[0] <= nowSec + 60);
  if (ticksUsdt.length) domesticSeriesMap.set('usdt', ticksUsdt);

  const built = await buildSparksSnapshot({
    prevSnap: cachedSparks,
    items,
    domesticSeriesMap,
    nowSec,
    options: {
      sparseDomArchiveBackfill: maxBackfill > 0,
      skipSparksBackfill: false,
      maxCryptoBackfill: maxBackfill,
      cryptoConcurrency: 6,
      sortDomByPriority: false
    },
    adapters: {
      shouldAbort: () => sparksCacheEpoch !== epochAtStart,
      canAttemptBackfill: (key: string, now: number) => now >= (sparkBackfillCooldownUntil.get(key) || 0),
      onBackfillResult: (key: string, filled: boolean, now: number) => {
        if (filled) sparkBackfillCooldownUntil.delete(key);
        else sparkBackfillCooldownUntil.set(key, now + 600);
      },
      fetchDomestic1DArchive: (id: string, item: any) => archiveHistory(id, '1D', item),
      fetchUsdt1DWallex: (usdtPrice: number) => wallexHistory('USDTTMN', '1D', usdtPrice),
      fetchCrypto1HKlines: async (id: string, item: any) => {
        const srcName = (item?.src && EXCHANGE_SOURCES[item.src]) ? item.src : 'kucoin';
        const src = EXCHANGE_SOURCES[srcName];
        if (!src || typeof src.klines !== 'function') return null;
        const base = String(item?.sym || id).toUpperCase();
        const pair = item?.pair ? item.pair : formatExchangePair(srcName, base, item);
        const points = await src.klines(pair, '1h', 25);
        return { srcName, points };
      }
    }
  });

  if (built.aborted || sparksCacheEpoch !== epochAtStart) {
    return { snapshot: cachedSparks, remainingCandidates: 0, attempted: 0 };
  }

  if (!built.changed || !Object.keys(built.snapshot?.sparks || {}).length) {
    return { snapshot: cachedSparks, remainingCandidates: built.remainingCandidates, attempted: built.attempted };
  }

  cachedSparks = built.snapshot;
  try {
    fs.writeFileSync(CACHE_SPARKS_FILE, JSON.stringify(cachedSparks), 'utf8');
  } catch (e) {
    console.warn('Failed to persist cached-sparks.json:', e);
  }
  return { snapshot: cachedSparks, remainingCandidates: built.remainingCandidates, attempted: built.attempted };
}

function scheduleRemainingServerSparksWarmup() {
  if (isWarmingSparks) return;
  isWarmingSparks = true;
  (async () => {
    try {
      const startEpoch = sparksCacheEpoch;
      for (let pass = 0; pass < 12; pass++) {
        await new Promise((r) => setTimeout(r, 300));
        if (sparksCacheEpoch !== startEpoch) break;
        const items = cachedPrices?.items;
        if (!items || !Object.keys(items).length) break;
        const res = await updateServerSparks(items, Math.floor(Date.now() / 1000), 60);
        if (!res || res.attempted === 0 || res.remainingCandidates === 0) break;
      }
    } catch (e) {
      console.warn('Background sparks warmup error:', e);
    } finally {
      isWarmingSparks = false;
    }
  })();
}

const PREVIEW_PRICE_FRESHNESS_S = Math.min(90, Math.max(15, Number(process.env.INLINE_REFRESH_S || 60)));
const PREVIEW_SNAPSHOT_STALE_S = Math.max(180, Number(process.env.PRICE_STALE_S || 360));

function startPriceRefreshScheduler() {
  setInterval(() => {
    updateAllPrices().catch((err) => console.error('Scheduled price refresh error:', err));
  }, PREVIEW_PRICE_FRESHNESS_S * 1000);
  setTimeout(() => {
    updateAllPrices(true).catch((err) => console.error('Initial price refresh error:', err));
  }, 200);
}

// ---------- API Routes ----------

app.get('/api/health', (_req, res) => {
  const now = Math.floor(Date.now() / 1000);
  res.json({ ok: true, time: now });
});

app.get('/api/auth/config', (_req, res) => {
  res.json({
    ok: true,
    google: false,
    canClaimPrimaryAdmin: Boolean(!getResolvedPrimaryAdminEmail() && getAdminSecret(process.env))
  });
});

// مسیر کاملاً فقط‌خواندنی؛ هیچ درخواست کاربری باعث دریافت قیمت از منابع خارجی نمی‌شود
app.get('/api/prices', (req, res) => {
  if (!checkRateLimit('prices_get:' + getClientIp(req), 120, 60)) {
    return res.status(429).json({ error: 'تعداد درخواست‌ها بیش از حد مجاز است. کمی صبر کنید.' });
  }
  const bypassLocalCache = req.query.refresh === '1';
  const t = Math.floor(Date.now() / 1000);
  const marketOpen = isTehranMarketOpen(t);
  const items: Record<string, any> = {};
  const rawCheckedAt = Number(cachedPrices.checkedAt || cachedPrices.updatedAt || 0);
  for (const [id, i] of Object.entries(cachedPrices.items || {})) {
    const item: any = i;
    if (!item || !(Number(item.price) > 0)) continue;
    const sourceTimestamp = Number(item.sourceTimestamp) > 0 ? Number(item.sourceTimestamp) : null;
    const receivedAt = Number(item.receivedAt) > 0 ? Number(item.receivedAt) : (Number(item.t) > 0 ? Number(item.t) : rawCheckedAt);
    const effectiveUpdatedAt = sourceTimestamp || (Number(item.t) > 0 ? Number(item.t) : receivedAt);
    items[id] = {
      price: item.price,
      change: item.change,
      updatedAt: effectiveUpdatedAt,
      sourceTimestamp,
      receivedAt,
      checkedAt: Number(item.checkedAt) > 0 ? Number(item.checkedAt) : rawCheckedAt,
      stale: isPriceItemStale(item, id, t),
      estimated: false,
      currency: item.unit || 'IRT',
      source: item.src || item.source || null,
      priceType: item.priceType || 'last',
      ...(item.method ? { method: item.method } : {}),
      ...(Number.isFinite(item.spreadPct) ? { spreadPct: item.spreadPct } : {}),
      ...(Number.isFinite(item.sourcesCount) ? { sourcesCount: item.sourcesCount } : {}),
      ...(item.crypto
        ? { kind: 'crypto', name: item.name, symbol: item.sym, volume: item.vol || 0, pair: item.pair }
        : item.kind === 'domestic'
        ? { kind: 'domestic', name: item.name, symbol: item.sym, cat: item.cat, marketOpen }
        : {})
    };
  }

  const itemCount = Object.keys(items).length;
  const checkedAt = itemCount > 0 ? rawCheckedAt : 0;
  const updatedAt = itemCount > 0 ? Number(cachedPrices.updatedAt || 0) : 0;
  const ageSec = (itemCount > 0 && checkedAt > 0) ? Math.max(0, t - checkedAt) : null;
  const snapshotStatus = itemCount === 0
    ? 'empty'
    : (ageSec === null || ageSec > PREVIEW_SNAPSHOT_STALE_S ? 'stale' : 'fresh');
  const stale = snapshotStatus !== 'fresh';
  const unavailable = itemCount === 0;
  const snapshotSeq = itemCount > 0 ? Math.max(1, Number(cachedPrices.snapshotSeq) || 1) : 0;
  const snapshotId = itemCount > 0 ? (cachedPrices.snapshotId || `snap_${checkedAt}_${snapshotSeq}`) : null;

  res.setHeader('X-Darayi-Snapshot-Id', String(snapshotId || 'none'));
  res.setHeader('X-Darayi-Snapshot-Seq', String(snapshotSeq));
  res.setHeader('X-Darayi-Snapshot-At', String(checkedAt));
  res.setHeader('X-Darayi-Snapshot-Status', snapshotStatus);

  if (bypassLocalCache || stale || unavailable) {
    res.setHeader('Cache-Control', 'no-store, no-cache, private, must-revalidate');
    res.setHeader('CDN-Cache-Control', 'no-store');
  } else {
    const remainingTtl = Math.max(1, Math.min(15, PREVIEW_SNAPSHOT_STALE_S - (ageSec || 0)));
    res.setHeader('Cache-Control', `public, max-age=${remainingTtl}, s-maxage=${remainingTtl}, stale-while-revalidate=5`);
    res.setHeader('CDN-Cache-Control', `public, max-age=${remainingTtl}, stale-while-revalidate=5`);
    res.setHeader('Cloudflare-CDN-Cache-Control', `public, max-age=${remainingTtl}, stale-while-revalidate=5`);
    res.setHeader('Vary', 'Accept-Encoding');
  }
  res.json({
    ok: true,
    version: KV_SNAPSHOT_VERSION,
    snapshotId,
    snapshotSeq,
    updatedAt,
    checkedAt,
    ageSec,
    stale,
    staleAfterSec: PREVIEW_SNAPSHOT_STALE_S,
    snapshotStatus,
    unavailable,
    ...(unavailable ? { reason: 'no_snapshot_yet' } : {}),
    source: 'server-snapshot',
    marketOpen,
    sparksSnapshotId: cachedSparks?.snapshotId || null,
    sparksUpdatedAt: Number(cachedSparks?.updatedAt || cachedSparks?.checkedAt || 0),
    items,
    feeds: cachedPrices.feeds || {}
  });
});

// مسیر کاملاً فقط‌خواندنی برای دریافت یک‌جای تمام نمودارهای کوچک پیش‌ساخته‌شده روی سرور (بدون درخواست به صرافی‌ها)
app.get('/api/sparks', (req, res) => {
  if (!checkRateLimit('sparks_get:' + getClientIp(req), 120, 60)) {
    return res.status(429).json({ error: 'تعداد درخواست‌ها بیش از حد مجاز است.' });
  }
  const bypassLocalCache = req.query.refresh === '1';
  const ifNoneMatch = String(req.headers['if-none-match'] || '').replace(/^W\//i, '').trim();
  const t = Math.floor(Date.now() / 1000);
  const normalized = normalizeSparksSnapshotMeta(cachedSparks);
  const count = Object.keys(normalized.sparks || {}).length;
  const itemsMap: Record<string, any> = (cachedPrices?.items as Record<string, any>) || {};
  const sparksMap: Record<string, any> = (normalized.sparks as Record<string, any>) || {};
  const pricedCount = Object.values(itemsMap).filter((it) => it && Number(it.price) > 0).length;
  const missingDomestic = ALL_DOMESTIC_IDS.some((did) => {
    const it = itemsMap[did];
    return it && Number(it.price) > 0 && !(sparksMap[did]?.p?.length >= 2);
  });
  const incomplete = count > 0 && (
    Boolean(isWarmingSparks) ||
    missingDomestic ||
    (pricedCount > 0 && count < pricedCount - Math.max(5, Math.floor(pricedCount * 0.05)))
  );
  const checkedAt = count > 0 ? normalized.checkedAt : 0;
  const updatedAt = count > 0 ? normalized.updatedAt : 0;
  const ageSec = (count > 0 && checkedAt > 0) ? Math.max(0, t - checkedAt) : null;
  const snapshotStatus = count === 0
    ? 'empty'
    : (ageSec === null || ageSec > PREVIEW_SNAPSHOT_STALE_S ? 'stale' : 'fresh');
  const stale = snapshotStatus !== 'fresh';
  const unavailable = count === 0;
  const etag = normalized.snapshotId ? `"${normalized.snapshotId}"` : '"sparks-empty"';

  res.setHeader('ETag', etag);
  res.setHeader('X-Darayi-Sparks-Id', String(normalized.snapshotId || 'none'));
  res.setHeader('X-Darayi-Sparks-Seq', String(normalized.snapshotSeq || 0));
  res.setHeader('X-Darayi-Sparks-At', String(checkedAt));
  res.setHeader('X-Darayi-Sparks-Status', snapshotStatus);

  if (bypassLocalCache || stale || unavailable || incomplete) {
    res.setHeader('Cache-Control', 'no-store, no-cache, private, must-revalidate');
    res.setHeader('CDN-Cache-Control', 'no-store');
  } else {
    const remainingTtl = Math.max(1, Math.min(60, PREVIEW_SNAPSHOT_STALE_S - (ageSec || 0)));
    res.setHeader('Cache-Control', `public, max-age=${remainingTtl}, s-maxage=${remainingTtl}, stale-while-revalidate=30`);
    res.setHeader('CDN-Cache-Control', `public, max-age=${remainingTtl}, stale-while-revalidate=30`);
    res.setHeader('Cloudflare-CDN-Cache-Control', `public, max-age=${remainingTtl}, stale-while-revalidate=30`);
    res.setHeader('Vary', 'Accept-Encoding');
  }

  if (ifNoneMatch && normalized.snapshotId && ifNoneMatch === etag) {
    return res.status(304).end();
  }

  res.json({
    ok: true,
    version: SPARKS_SNAPSHOT_VERSION,
    snapshotId: normalized.snapshotId,
    snapshotSeq: normalized.snapshotSeq,
    updatedAt,
    checkedAt,
    ageSec,
    stale,
    staleAfterSec: PREVIEW_SNAPSHOT_STALE_S,
    snapshotStatus,
    unavailable,
    incomplete,
    ...(pricedCount > 0 ? { expectedCount: pricedCount } : {}),
    ...(unavailable ? { reason: 'no_sparks_snapshot_yet' } : {}),
    source: 'server-sparks-snapshot',
    count,
    sparks: normalized.sparks
  });
});

let cachedRatesArchiveText = '';
let cachedRatesArchiveTime = 0;
let archiveFetchPromise: Promise<string> | null = null;

async function getRatesArchiveText(): Promise<string> {
  const now = Date.now();
  if (cachedRatesArchiveText && now - cachedRatesArchiveTime < 1800000) {
    return cachedRatesArchiveText;
  }
  if (archiveFetchPromise) {
    return archiveFetchPromise;
  }
  archiveFetchPromise = (async () => {
    try {
      const archiveRes = await fetch('https://nerkh.jahankhahan.shop/data/rates.json', {
        headers: { accept: 'application/json', 'user-agent': 'Darayi/1.0' },
        signal: AbortSignal.timeout(12000)
      });
      if (archiveRes.ok) {
        cachedRatesArchiveText = await archiveRes.text();
        cachedRatesArchiveTime = Date.now();
        return cachedRatesArchiveText;
      }
    } catch {
      // Ignore network errors
    } finally {
      archiveFetchPromise = null;
    }
    return cachedRatesArchiveText;
  })();
  return archiveFetchPromise;
}

const historyMemCache = new Map<string, { at: number; data: any }>();
const dailyArchiveMemCache = new Map<string, { at: number; im?: any; na?: any }>();

async function fetchIranMarketDailyRaw(sym: string): Promise<any | null> {
  const now = Math.floor(Date.now() / 1000);
  const hit = dailyArchiveMemCache.get('im:' + sym);
  if (hit && now - hit.at < 900) return hit.im;
  try {
    const j = await fetchJSON(`https://iran-market.github.io/data/history/${encodeURIComponent(sym)}.json`, 7);
    if (j) {
      setBoundedMapEntry(dailyArchiveMemCache, 'im:' + sym, { at: now, im: j }, 120);
      return j;
    }
  } catch {}
  return hit?.im || null;
}

async function fetchNerkharaDailyRaw(naId: string): Promise<any | null> {
  const now = Math.floor(Date.now() / 1000);
  const hit = dailyArchiveMemCache.get('na:' + naId);
  if (hit && now - hit.at < 900) return hit.na;
  try {
    const j = await fetchJSON(`https://nerkhara.com/api/v1/history/${encodeURIComponent(naId)}.json`, 7);
    if (j) {
      setBoundedMapEntry(dailyArchiveMemCache, 'na:' + naId, { at: now, na: j }, 120);
      return j;
    }
  } catch {}
  return hit?.na || null;
}

// Real history extraction with ZERO synthetic/interpolated points, strict range boundaries, and single-source continuity
async function archiveHistory(id: string, range: string, liveItem: any = null): Promise<{ points: [number, number][]; source: string; chartSource?: string | null }> {
  const now = Math.floor(Date.now() / 1000);
  return resolveArchiveHistory({
    id,
    range,
    liveItem,
    nowSec: now,
    policies: {
      selectConsistentIntradaySeries,
      isArchiveAnchorCompatible,
      isLivePointCompatibleWithChart
    },
    adapters: {
      getIntradayPoints: async (assetId: string, windowStart: number, maxTs: number) =>
        (domesticIntradayTicks.get(assetId) || []).filter((p) => p[0] >= windowStart && p[0] <= maxTs),
      getRecentIntradayForMultiTail: async (assetId: string, minTs: number, maxTs: number) =>
        (domesticIntradayTicks.get(assetId) || []).filter((p) => p[0] >= minTs && p[0] <= maxTs),
      getMultiDayFallbackPoints: async (assetId: string, minTs: number, maxTs: number) =>
        (domesticIntradayTicks.get(assetId) || []).filter((p) => p[0] >= minTs && p[0] <= maxTs),
      fetchIranMarketDaily: fetchIranMarketDailyRaw,
      fetchNerkharaDaily: fetchNerkharaDailyRaw,
      fetchNerkhsanjRatesText: getRatesArchiveText
    }
  });
}

async function wallexHistory(symbol: string, range: string, refPrice = 0): Promise<[number, number][]> {
  return fetchWallexHistory({
    symbol,
    range,
    refPrice,
    nowSec: Math.floor(Date.now() / 1000),
    fetchJson: fetchJSON,
    timeoutSec: 5
  });
}

// Fast klines & historical archive (Real verified data only — zero synthetic charts)
app.get('/api/history', async (req, res) => {
  if (!checkRateLimit('hist:' + getClientIp(req), 450, 60)) {
    return res.status(429).json({ error: 'تعداد درخواست‌های نمودار بیش از حد مجاز است.' });
  }
  const id = String(req.query.id || '');
  const range = String(req.query.range || '1D');
  if (!/^[a-z0-9]{1,20}$/.test(id) || !Object.prototype.hasOwnProperty.call(RANGES_MAP, range)) {
    return res.status(400).json({ error: 'پارامتر نامعتبر است.' });
  }
  res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
  const cacheKey = `${id}:${range}`;
  const now = Math.floor(Date.now() / 1000);
  const ttlSec = (range === '1H' || range === '1D') ? 60 : 300;
  const mem = historyMemCache.get(cacheKey);
  if (mem && (now - mem.at < ttlSec) && mem.data?.points?.length >= 2) {
    return res.json(mem.data);
  }

  const item = cachedPrices.items?.[id];
  const isDomesticAsset = id !== 'usdt' && (Boolean((NERKH as Record<string, any>)[id]) || Boolean((DOMESTIC_EXTRA as Record<string, any>)[id]) || Boolean((IRAN_MARKET_MAP as Record<string, any>)[id]) || Boolean((DOMESTIC_META as Record<string, any>)[id]) || item?.kind === 'domestic');
  if (Object.keys(cachedPrices.items || {}).length > 0 && !item && id !== 'usdt' && !isDomesticAsset && !ASSETS[id]) {
    res.setHeader('Cache-Control', 'public, max-age=60');
    return res.json({ id, range, currency: 'USDT', points: [], unavailable: true, reason: 'unknown_asset' });
  }

  const liveRefTs = item
    ? (Number(item.sourceTimestamp) > 1500000000 ? Math.floor(Number(item.sourceTimestamp)) : (Number(item.t) > 1500000000 ? Math.floor(Number(item.t)) : 0))
    : 0;

  // 1. Crypto & Tether history
  if (item?.crypto || !isDomesticAsset) {
    if (id === 'usdt') {
      const refP = (item && !isPriceItemStale(item, 'usdt', now)) ? (item.price || 0) : 0;
      let pts = await wallexHistory('USDTTMN', range, refP);
      let srcUsed = 'wallex';
      let archChartSource: string | null = null;
      if (pts.length < 2) {
        const archRes = await archiveHistory('usdt', range, item);
        pts = validateHistoryPoints(archRes.points, range, now, true, refP, false, liveRefTs);
        srcUsed = archRes.source || ((range === '1H' || range === '1D') ? 'd1_intraday' : 'archive');
        archChartSource = archRes.chartSource || null;
      }
      if (pts.length >= 2) {
        const usdtChartSource = (srcUsed === 'wallex' || srcUsed === 'wallex_cache')
          ? 'wallex'
          : (normalizeHistorySourceTag(archChartSource || srcUsed) || null);
        pts = appendCompatibleUsdtLiveTail({
          points: pts,
          chartSource: usdtChartSource,
          liveItem: item,
          refPrice: refP,
          liveRefTs,
          nowSec: now,
          compatibilityCheck: isLivePointCompatibleWithChart
        });
        const meta = buildHistoryMetadata({ id, range, source: srcUsed, chartSource: usdtChartSource, points: pts, liveItem: item, nowSec: now, isDomestic: true });
        const payload = { id, range, currency: 'IRT', ...meta, points: pts };
        setBoundedMapEntry(historyMemCache, cacheKey, { at: now, data: payload }, 400);
        return res.json(payload);
      }
      return res.json({ id, range, currency: 'IRT', points: [], unavailable: true, reason: 'insufficient_real_points' });
    }

    const hit = await resolveExchangeCryptoHistory({
      id,
      range,
      liveItem: item,
      sources: EXCHANGE_SOURCES,
      nowSec: now,
      liveRefTs
    });
    if (hit) {
      const meta = buildHistoryMetadata({ id, range, source: hit.name, chartSource: hit.name, points: hit.points, liveItem: item, nowSec: now, isDomestic: false });
      const payload = { id, range, currency: 'USDT', ...meta, points: hit.points };
      setBoundedMapEntry(historyMemCache, cacheKey, { at: now, data: payload }, 400);
      return res.json(payload);
    }
    return res.json({ id, range, currency: 'USDT', points: [], unavailable: true, reason: 'exchange_klines_unavailable' });
  }

  // 2. Domestic history (zero synthetic points, strict range bounds)
  try {
    const curPrice = (item && !isPriceItemStale(item, id, now)) ? (item.price || 0) : 0;
    const isIntraday = range === '1H' || range === '1D';
    const archRes = await archiveHistory(id, range, item);
    const points = validateHistoryPoints(archRes.points, range, now, true, curPrice, false, liveRefTs);
    if (points.length < 2) {
      return res.json({
        id,
        range,
        currency: item?.unit || 'IRT',
        points: [],
        unavailable: true,
        reason: isIntraday ? 'insufficient_intraday_history' : 'archive_unavailable'
      });
    }

    const srcUsed = archRes.source || (isIntraday ? 'd1_intraday' : 'archive');
    const meta = buildHistoryMetadata({ id, range, source: srcUsed, chartSource: archRes.chartSource || null, points, liveItem: item, nowSec: now, isDomestic: true });
    const payload = {
      id,
      range,
      currency: item?.unit || 'IRT',
      ...meta,
      points
    };
    setBoundedMapEntry(historyMemCache, cacheKey, { at: now, data: payload }, 400);
    return res.json(payload);
  } catch (e) {
    return res.json({ id, range, currency: item?.unit || 'IRT', points: [], unavailable: true });
  }
});

// Persistent user store & cryptographic session management
function isEmailAdmin(email: string): boolean {
  return isEnvAdminEmail(process.env, email);
}
const AUTH_SECRET = (process.env.AUTH_SECRET && process.env.AUTH_SECRET.trim().length >= 16)
  ? process.env.AUTH_SECRET.trim()
  : crypto.randomBytes(32).toString('hex');
const AUTH_SESSION_FILE = path.join(__dirname, '.auth-session.json');

async function verifyStoredPassword(password: string, storedHash: string): Promise<boolean> {
  if (!storedHash || typeof storedHash !== 'string') return false;
  if (parsePbkdf2Hash(storedHash)) {
    return verifyPassword(password, storedHash, process.env);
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

function shouldUpgradeStoredHash(storedHash: string): boolean {
  const parsed = parsePbkdf2Hash(storedHash);
  if (!parsed) return Boolean(storedHash && storedHash.startsWith('pbkdf2$'));
  return parsed.iter < iterOf(process.env);
}

interface StoredUser {
  id: string;
  name: string;
  email: string;
  role: 'admin' | 'user';
  status: 'active' | 'suspended';
  registeredAt: string;
  holdingsCount: number;
  alertsCount: number;
  lastLogin: string;
  passwordHash: string;
}

interface SessionRecord {
  sidHash: string;
  userId: string;
  email: string;
  name: string;
  role: 'admin' | 'user';
  isAdmin: boolean;
  expiresAt: number;
}

const userStore: Record<string, any> = {};
const pendingOtps: Record<string, { codeHash: string; expires: number; attempts: number; name?: string; passwordHash?: string }> = {};
const pendingResets: Record<string, { tokenHash: string; expires: number }> = {};
const activeSessions = new Map<string, SessionRecord>();
const revokedSessions = new Set<string>();
let broadcastMessage: string = '';

const initialAdminPass = getSharedAdminPassword(process.env);
const initialAdminPassHash = initialAdminPass ? await hashPassword(initialAdminPass, process.env) : '';
const configuredAdminList = getAdminEmails(process.env);
const primaryAdminEmail = getPrimaryAdminEmail(process.env);
let systemUsers: StoredUser[] = [
  ...configuredAdminList.map((admEmail, idx) => ({
    id: admEmail === primaryAdminEmail ? 'u_admin' : `u_admin_${idx + 1}`,
    name: admEmail === primaryAdminEmail ? 'مدیر کل دارایی' : admEmail.split('@')[0],
    email: admEmail,
    role: 'admin' as const,
    status: 'active' as const,
    registeredAt: '1403/01/15',
    holdingsCount: 0,
    alertsCount: 0,
    lastLogin: 'هم‌اکنون',
    passwordHash: initialAdminPassHash
  })),
  { id: 'u_2', name: 'امیرحسین رضایی', email: 'amir.financial@yahoo.com', role: 'user', status: 'active', registeredAt: '1403/06/10', holdingsCount: 12, alertsCount: 3, lastLogin: '۲ ساعت قبل', passwordHash: '' },
  { id: 'u_3', name: 'سارا تهرانی', email: 'sara.trader@gmail.com', role: 'user', status: 'active', registeredAt: '1403/08/22', holdingsCount: 5, alertsCount: 2, lastLogin: 'دیروز', passwordHash: '' },
  { id: 'u_4', name: 'رضا کریمی', email: 'reza.crypto@outlook.com', role: 'user', status: 'active', registeredAt: '1403/09/04', holdingsCount: 28, alertsCount: 7, lastLogin: '۳ روز قبل', passwordHash: '' },
  { id: 'u_5', name: 'مهدی زرگر', email: 'mehdi.gold@gmail.com', role: 'user', status: 'active', registeredAt: '1403/10/12', holdingsCount: 8, alertsCount: 1, lastLogin: '۱ هفته قبل', passwordHash: '' }
];

let claimedPrimaryAdminEmail = '';

function getResolvedPrimaryAdminEmail(): string {
  return getPrimaryAdminEmail(process.env) || claimedPrimaryAdminEmail || '';
}

function getAdminRoleMeta(email: string, storedRole?: string) {
  const norm = cleanEmail(email);
  const primary = getResolvedPrimaryAdminEmail();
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

function loadAuthSessionFromDisk() {
  try {
    if (fs.existsSync(AUTH_SESSION_FILE)) {
      const raw = JSON.parse(fs.readFileSync(AUTH_SESSION_FILE, 'utf8'));
      if (raw && typeof raw === 'object') {
        if (typeof raw.claimedPrimaryAdminEmail === 'string' && isEmail(cleanEmail(raw.claimedPrimaryAdminEmail))) {
          claimedPrimaryAdminEmail = cleanEmail(raw.claimedPrimaryAdminEmail);
        }
        if (raw.userStore && typeof raw.userStore === 'object') {
          Object.assign(userStore, raw.userStore);
        }
        if (Array.isArray(raw.users)) {
          for (const savedUser of raw.users) {
            if (!savedUser || !savedUser.email) continue;
            const norm = cleanEmail(savedUser.email);
            const existing = systemUsers.find(u => u.email.toLowerCase() === norm);
            const isPrim = norm === getResolvedPrimaryAdminEmail();
            const resolvedRole = (isPrim || savedUser.role === 'admin') ? 'admin' : 'user';
            if (existing) {
              if (savedUser.name) existing.name = String(savedUser.name).slice(0, 80);
              if (savedUser.passwordHash && String(savedUser.passwordHash).startsWith('pbkdf2$')) {
                existing.passwordHash = savedUser.passwordHash;
              }
              if (savedUser.status === 'suspended' && !isPrim) {
                existing.status = 'suspended';
              }
              existing.role = resolvedRole;
            } else if ((savedUser.passwordHash && String(savedUser.passwordHash).startsWith('pbkdf2$')) || resolvedRole === 'admin') {
              systemUsers.push({
                id: String(savedUser.id || 'u_' + Date.now()),
                name: String(savedUser.name || norm.split('@')[0]).slice(0, 80),
                email: norm,
                role: resolvedRole,
                status: savedUser.status === 'suspended' && !isPrim ? 'suspended' : 'active',
                registeredAt: String(savedUser.registeredAt || 'هم‌اکنون'),
                holdingsCount: Number(savedUser.holdingsCount) || 0,
                alertsCount: Number(savedUser.alertsCount) || 0,
                lastLogin: String(savedUser.lastLogin || 'انتخاب‌شده در پنل'),
                passwordHash: savedUser.passwordHash && String(savedUser.passwordHash).startsWith('pbkdf2$') ? savedUser.passwordHash : ''
              });
            }
          }
        }
      }
    }
  } catch {}
}

function saveAuthSessionToDisk() {
  try {
    const safeUsers = systemUsers.map(u => ({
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
    fs.writeFileSync(AUTH_SESSION_FILE, JSON.stringify({ userStore, users: safeUsers, claimedPrimaryAdminEmail }, null, 2), { encoding: 'utf8', mode: 0o600 });
  } catch {}
}
loadAuthSessionFromDisk();

let systemAuditLogs = [
  { id: 1, time: 'هم‌اکنون', type: 'info', msg: 'وب‌سرویس بایننس و صرافی‌ها در حالت همگام‌سازی بلادرنگ هستند.' },
  { id: 2, time: '۲ دقیقه قبل', type: 'success', msg: 'فید قیمت‌های داخلی (طلا و ارز) بدون خطا به‌روز شد.' },
  { id: 3, time: '۱۰ دقیقه قبل', type: 'auth', msg: 'بررسی امنیتی نشست‌ها و توکن‌های احراز هویت انجام شد.' },
  { id: 4, time: '۳۵ دقیقه قبل', type: 'system', msg: 'بررسی سلامت کش قیمت‌ها و ارتباط با دیتابیس با موفقیت انجام شد.' }
];

async function createSessionForUser(res: express.Response, req: express.Request, user: StoredUser) {
  const baseSid = crypto.randomBytes(32).toString('hex');
  const sig = await hmacHex(AUTH_SECRET, baseSid);
  const signedToken = `${baseSid}.${sig}`;
  const sidHash = await sha256Hex(baseSid);
  const ttlSec = 60 * 60 * 24 * 14;
  const nowSec = Math.floor(Date.now() / 1000);
  const meta = getAdminRoleMeta(user.email, user.role);
  const sessionRec: SessionRecord = {
    sidHash,
    userId: user.id,
    email: user.email.toLowerCase(),
    name: user.name,
    role: meta.role,
    isAdmin: meta.isAdmin,
    expiresAt: nowSec + ttlSec
  };
  activeSessions.set(sidHash, sessionRec);
  const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const sameSiteAttr = (isSecure && isPreviewRequest(req)) ? 'SameSite=None; Secure' : `SameSite=Lax${isSecure ? '; Secure' : ''}`;
  res.setHeader(
    'Set-Cookie',
    `sid=${signedToken}; Path=/; Max-Age=${ttlSec}; HttpOnly; ${sameSiteAttr}`
  );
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

function clearSessionCookie(res: express.Response, req: express.Request) {
  const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const sameSiteAttr = (isSecure && isPreviewRequest(req)) ? 'SameSite=None; Secure' : `SameSite=Lax${isSecure ? '; Secure' : ''}`;
  res.setHeader(
    'Set-Cookie',
    `sid=; Path=/; Max-Age=0; HttpOnly; ${sameSiteAttr}`
  );
}

function revokeUserSessions(email: string) {
  const norm = String(email || '').toLowerCase();
  for (const [sidHash, sess] of activeSessions.entries()) {
    if (sess.email === norm) {
      activeSessions.delete(sidHash);
      revokedSessions.add(sidHash);
    }
  }
}

function extractRawSessionToken(req: express.Request): string {
  const cookieHeader = String(req.headers.cookie || '');
  const match = cookieHeader.match(/(?:^|;\s*)sid=([^;]+)/);
  if (match && match[1]) return decodeURIComponent(match[1].trim());
  const authHeader = String(req.headers.authorization || '');
  if (authHeader.startsWith('Bearer ')) return authHeader.slice(7).trim();
  return '';
}

async function resolveReqUser(req: express.Request) {
  const rawToken = extractRawSessionToken(req);
  if (!rawToken || !rawToken.includes('.')) return null;
  const dotIdx = rawToken.indexOf('.');
  const baseSid = rawToken.slice(0, dotIdx);
  const sig = rawToken.slice(dotIdx + 1);
  if (!baseSid || !sig) return null;
  const expectedSig = await hmacHex(AUTH_SECRET, baseSid);
  if (!teq(sig, expectedSig)) return null;

  const sidHash = await sha256Hex(baseSid);
  if (revokedSessions.has(sidHash)) return null;

  const sess = activeSessions.get(sidHash);
  if (!sess) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  if (sess.expiresAt <= nowSec) {
    activeSessions.delete(sidHash);
    return null;
  }

  const usr = systemUsers.find(u => u.email.toLowerCase() === sess.email);
  if (usr && usr.status === 'suspended') {
    activeSessions.delete(sidHash);
    revokedSessions.add(sidHash);
    return null;
  }

  const meta = getAdminRoleMeta(sess.email, usr?.role);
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

// Download endpoint for the final Cloudflare Worker bundle (Admin-only)
app.get('/api/download/worker.js', async (req, res) => {
  const u = await resolveReqUser(req);
  if (!u || !u.isAdmin) {
    return res.status(403).json({ error: 'دسترسی فقط برای مدیر سیستم مجاز است.' });
  }
  const candidatePaths = [
    path.join(process.cwd(), 'dist', 'worker.js'),
    path.join(__dirname, 'dist', 'worker.js')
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

app.get('/api/me', async (req, res) => {
  res.json({ user: await resolveReqUser(req) });
});

app.post('/api/auth/check-email', (req, res) => {
  const ip = getClientIp(req);
  const normalizedEmail = cleanEmail(req.body?.email);
  if (!isEmail(normalizedEmail) || normalizedEmail.length > 120) {
    return res.status(400).json({ error: 'ایمیل معتبر نیست.' });
  }
  if (!checkRateLimit(`check_email_ip:${ip}`, 25, 900) || !checkRateLimit(`check_email:${ip}:${normalizedEmail}`, 12, 900)) {
    return res.status(429).json({ error: 'تعداد درخواست‌ها بیش از حد مجاز است. لطفاً کمی صبر کنید.' });
  }
  const isEnvAdm = isEmailAdmin(normalizedEmail);
  const isPrimAdm = normalizedEmail === getResolvedPrimaryAdminEmail();
  const existing = systemUsers.find(u => u.email.toLowerCase() === normalizedEmail);
  const storeRec = userStore[normalizedEmail];
  const hasActiveAccount = Boolean((existing && existing.passwordHash) || storeRec || isEnvAdm || isPrimAdm);
  if (hasActiveAccount) {
    return res.json({
      ok: true,
      exists: true,
      hasPassword: Boolean(existing?.passwordHash || (isEnvAdm && getSharedAdminPassword(process.env))),
      hasGoogle: false
    });
  }
  return res.json({
    ok: true,
    exists: false,
    allowRegister: existing?.role === 'admin' || systemSettings.allowNewRegistrations !== false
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
  if (!checkRateLimit(`login:${ip}:${normalizedEmail}`, 8, 900) || !checkRateLimit(`login_ip:${ip}`, 20, 900)) {
    return res.status(429).json({ error: 'تعداد تلاش‌های ورود بیش از حد مجاز است. لطفاً ۱۵ دقیقه صبر کنید.' });
  }

  const passStr = String(password);
  if (!okPass(passStr)) {
    return res.status(401).json({ error: 'ایمیل یا رمز عبور نادرست است.' });
  }

  let existing = systemUsers.find(u => u.email.toLowerCase() === normalizedEmail);
  const meta = getAdminRoleMeta(normalizedEmail, existing?.role);

  if (existing && existing.status === 'suspended' && !meta.isPrimaryAdmin && !meta.envPinned) {
    return res.status(403).json({ error: 'حساب کاربری شما توسط مدیریت مسدود شده است.' });
  }

  if (meta.envPinned && !claimedPrimaryAdminEmail && isEmailAdmin(normalizedEmail)) {
    if (cleanEmail(passStr) === normalizedEmail) {
      return res.status(401).json({ error: 'استفاده از آدرس ایمیل به‌عنوان رمز عبور مدیر مجاز نیست.' });
    }
    const envAdminPass = getSharedAdminPassword(process.env);
    let adminAuthenticated = false;
    if (existing?.passwordHash && await verifyStoredPassword(passStr, existing.passwordHash)) {
      adminAuthenticated = true;
      if (shouldUpgradeStoredHash(existing.passwordHash)) {
        existing.passwordHash = await hashPassword(passStr, process.env);
      }
    } else if ((!existing || !existing.passwordHash) && envAdminPass && teq(passStr, envAdminPass)) {
      adminAuthenticated = true;
      const newHash = await hashPassword(passStr, process.env);
      if (!existing) {
        const isPrimary = normalizedEmail === getResolvedPrimaryAdminEmail();
        existing = {
          id: isPrimary && !systemUsers.some(u => u.id === 'u_admin') ? 'u_admin' : ('u_adm_' + crypto.randomBytes(6).toString('hex')),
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
        systemUsers.unshift(existing);
      } else {
        existing.passwordHash = newHash;
      }
    }
    if (!adminAuthenticated) {
      return res.status(401).json({ error: 'ایمیل یا رمز عبور نادرست است.' });
    }
  } else {
    if (!existing || !existing.passwordHash || !(await verifyStoredPassword(passStr, existing.passwordHash))) {
      return res.status(401).json({ error: 'ایمیل یا رمز عبور نادرست است.' });
    }
    if (shouldUpgradeStoredHash(existing.passwordHash)) {
      existing.passwordHash = await hashPassword(passStr, process.env);
    }
  }

  const targetUser = existing!;
  targetUser.lastLogin = 'هم‌اکنون';
  const sessionUser = await createSessionForUser(res, req, targetUser);
  saveAuthSessionToDisk();

  systemAuditLogs.unshift({
    id: Date.now(),
    time: 'هم‌اکنون',
    type: 'auth',
    msg: `ورود موفق کاربر: ${sessionUser.email} (${sessionUser.isAdmin ? 'سطح دسترسی: مدیر ارشد' : 'کاربر'})`
  });
  if (systemAuditLogs.length > 40) systemAuditLogs.pop();
  res.json({ ok: true, user: sessionUser });
});

app.post('/api/auth/claim-admin', async (req, res) => {
  const ip = getClientIp(req);
  if (!checkRateLimit(`claim_admin:${ip}`, 10, 900)) {
    return res.status(429).json({ error: 'تعداد تلاش‌ها بیش از حد مجاز است. کمی صبر کنید.' });
  }
  const configuredSecret = getAdminSecret(process.env);
  if (!configuredSecret) {
    return res.status(403).json({ error: 'سیکرت مدیر کل روی سرور تنظیم نشده است.' });
  }
  const { secret, email, password, name } = req.body || {};
  const secretStr = String(secret || '').trim();
  if (!secretStr || !teq(secretStr, configuredSecret)) {
    return res.status(401).json({ error: 'سیکرت ادمین کل نامعتبر است.' });
  }
  if (getResolvedPrimaryAdminEmail()) {
    return res.status(409).json({ error: 'مدیر اصلی سیستم قبلاً انتخاب شده است. ادمین‌های بعدی فقط از داخل پنل مدیریت تعریف می‌شوند.' });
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

  let target = systemUsers.find(u => u.email.toLowerCase() === normalizedEmail);
  if (target && target.status === 'suspended') {
    return res.status(403).json({ error: 'حساب کاربری شما مسدود شده است.' });
  }
  const passHash = await hashPassword(passStr, process.env);
  claimedPrimaryAdminEmail = normalizedEmail;
  if (target) {
    target.name = rawName || target.name || 'مدیر کل دارایی';
    target.role = 'admin';
    target.status = 'active';
    target.passwordHash = passHash;
    target.lastLogin = 'هم‌اکنون';
  } else {
    target = {
      id: !systemUsers.some(u => u.id === 'u_admin') ? 'u_admin' : ('u_adm_' + crypto.randomBytes(6).toString('hex')),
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
    systemUsers.unshift(target);
  }
  const sessionUser = await createSessionForUser(res, req, target);
  saveAuthSessionToDisk();

  systemAuditLogs.unshift({
    id: Date.now(),
    time: 'هم‌اکنون',
    type: 'admin',
    msg: `مدیر اصلی سیستم (${normalizedEmail}) با سیکرت فعال شد.`
  });
  if (systemAuditLogs.length > 40) systemAuditLogs.pop();
  res.json({ ok: true, user: sessionUser });
});

// Admin Panel APIs
app.use('/api/admin', async (req, res, next) => {
  const ip = getClientIp(req);
  if (!checkRateLimit(`admin:${ip}`, 60, 60)) {
    return res.status(429).json({ error: 'تعداد درخواست‌های پنل مدیریت بیش از حد مجاز است.' });
  }
  const u = await resolveReqUser(req);
  if (!u || !u.isAdmin) {
    return res.status(403).json({ error: 'دسترسی فقط برای مدیر سیستم مجاز است.' });
  }
  next();
});

const formatFeedResponse = (f: SystemFeed) => ({
  ...f,
  active: f.status === 'active',
  protocol: f.type
});

app.get('/api/admin/overview', (_req, res) => {
  const now = Math.floor(Date.now() / 1000);
  const items = cachedPrices.items || {};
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
      totalUsers: systemUsers.length,
      activeUsers: systemUsers.filter(u => u.status === 'active').length,
      trackedHoldings: systemUsers.reduce((s, u) => s + u.holdingsCount, 0),
      totalAlerts: systemUsers.reduce((s, u) => s + u.alertsCount, 0),
      uptimeSeconds: process.uptime(),
      memoryMb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
      totalMarkets: Object.keys(items).length,
      totalCrypto,
      totalDomestic,
      lastSyncTime: lastFetchTime ? new Date(lastFetchTime * 1000).toLocaleTimeString('fa-IR') : '—'
    },
    feeds: [...systemFeeds].sort((a, b) => a.priority - b.priority).map(formatFeedResponse),
    broadcast: broadcastMessage
  });
});

const normalizeServerFeeds = () => {
  systemFeeds.sort((a, b) => a.priority - b.priority);
  systemFeeds.forEach((f, idx) => { f.priority = idx + 1; });
};

app.get('/api/admin/feeds', (req, res) => {
  normalizeServerFeeds();
  const sorted = [...systemFeeds].map(formatFeedResponse);
  res.json({ ok: true, feeds: sorted });
});

app.post('/api/admin/feeds/add', (req, res) => {
  const { name, url } = req.body || {};
  const type = req.body?.type || req.body?.protocol || 'crypto';
  if (!name || !url) return res.status(400).json({ error: 'نام و آدرس ایندپوینت الزامی است.' });
  if (!isSafePublicUrl(String(url))) return res.status(400).json({ error: 'فقط آدرس‌های عمومی و امن (https:// یا wss://) مجاز هستند.' });
  normalizeServerFeeds();
  const maxPriority = systemFeeds.reduce((max, f) => Math.max(max, f.priority), 0);
  const newFeed: SystemFeed = {
    id: 'f_' + Date.now(),
    name: String(name).trim().slice(0, 80),
    url: String(url).trim().slice(0, 300),
    type: ['crypto', 'domestic', 'tether', 'websocket'].includes(type) ? type : 'crypto',
    status: 'active',
    pingMs: 0,
    reliability: '100%',
    priority: maxPriority + 1,
    custom: true
  };
  systemFeeds.push(newFeed);
  normalizeServerFeeds();
  systemAuditLogs.unshift({
    id: Date.now(),
    time: 'هم‌اکنون',
    type: 'admin',
    msg: `فید وب‌سرویس جدید ${newFeed.name} با اولویت ${newFeed.priority} اضافه گردید.`
  });
  res.json({ ok: true, feed: formatFeedResponse(newFeed), feeds: systemFeeds.map(formatFeedResponse) });
});

app.post('/api/admin/feeds/:id/toggle', (req, res) => {
  normalizeServerFeeds();
  const f = systemFeeds.find(x => x.id === req.params.id);
  if (!f) return res.status(404).json({ error: 'فید یافت نشد.' });
  f.status = f.status === 'active' ? 'inactive' : 'active';
  lastFetchTime = 0;
  if (cachedPrices) cachedPrices.checkedAt = 0;
  systemAuditLogs.unshift({
    id: Date.now(),
    time: 'هم‌اکنون',
    type: 'admin',
    msg: `وضعیت وب‌سرویس ${f.name} به ${f.status === 'active' ? 'فعال' : 'غیرفعال'} تغییر یافت.`
  });
  res.json({ ok: true, feed: formatFeedResponse(f), feeds: systemFeeds.map(formatFeedResponse) });
});

app.post('/api/admin/feeds/:id/move-up', (req, res) => {
  normalizeServerFeeds();
  const idx = systemFeeds.findIndex(x => x.id === req.params.id);
  if (idx > 0) {
    [systemFeeds[idx - 1], systemFeeds[idx]] = [systemFeeds[idx], systemFeeds[idx - 1]];
    normalizeServerFeeds();
    lastFetchTime = 0;
    if (cachedPrices) cachedPrices.checkedAt = 0;
    systemAuditLogs.unshift({
      id: Date.now(),
      time: 'هم‌اکنون',
      type: 'admin',
      msg: `اولویت فید ${systemFeeds[idx - 1].name} به رتبه ${systemFeeds[idx - 1].priority} ارتقا یافت.`
    });
  }
  const result = systemFeeds.map(formatFeedResponse);
  res.json({ ok: true, feeds: result });
});

app.post('/api/admin/feeds/:id/move-down', (req, res) => {
  normalizeServerFeeds();
  const idx = systemFeeds.findIndex(x => x.id === req.params.id);
  if (idx !== -1 && idx < systemFeeds.length - 1) {
    [systemFeeds[idx], systemFeeds[idx + 1]] = [systemFeeds[idx + 1], systemFeeds[idx]];
    normalizeServerFeeds();
    lastFetchTime = 0;
    if (cachedPrices) cachedPrices.checkedAt = 0;
    systemAuditLogs.unshift({
      id: Date.now(),
      time: 'هم‌اکنون',
      type: 'admin',
      msg: `اولویت فید ${systemFeeds[idx + 1].name} به رتبه ${systemFeeds[idx + 1].priority} تنزل یافت.`
    });
  }
  const result = systemFeeds.map(formatFeedResponse);
  res.json({ ok: true, feeds: result });
});

app.delete('/api/admin/feeds/:id', (req, res) => {
  const idx = systemFeeds.findIndex(x => x.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'فید یافت نشد.' });
  const [removed] = systemFeeds.splice(idx, 1);
  normalizeServerFeeds();
  lastFetchTime = 0;
  if (cachedPrices) cachedPrices.checkedAt = 0;
  systemAuditLogs.unshift({
    id: Date.now(),
    time: 'هم‌اکنون',
    type: 'admin',
    msg: `فید وب‌سرویس ${removed.name} توسط مدیر حذف شد.`
  });
  res.json({ ok: true, feeds: systemFeeds.map(formatFeedResponse) });
});

app.post('/api/admin/feeds/:id/test', async (req, res) => {
  const f = systemFeeds.find(x => x.id === req.params.id);
  if (!f) return res.status(404).json({ error: 'فید یافت نشد.' });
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
            'pragma': 'no-cache',
            'user-agent': 'Mozilla/5.0 (compatible; Darayi/1.0)',
            'accept': 'application/json, text/plain, text/html;q=0.9, */*;q=0.8'
          },
          redirect: 'manual',
          signal: ctrl.signal
        });
        if (resp.status >= 300 && resp.status < 400) {
          const loc = resp.headers.get('location');
          try { await resp.body?.cancel?.(); } catch {}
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
    } else if (f.url.startsWith('wss://')) {
      const probeHttps = 'https://' + new URL(f.url).host + '/';
      const r = await pingUrlSafe(probeHttps);
      status = r.status > 0 ? r.status : 101;
      ok = r.status > 0 && r.status < 500;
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

function sanitizeUserForAdmin(u: StoredUser) {
  const meta = getAdminRoleMeta(u.email, u.role);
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

app.get('/api/admin/users', (req, res) => {
  res.json({ ok: true, users: systemUsers.map(sanitizeUserForAdmin) });
});

app.post('/api/admin/users/:id/toggle', async (req, res) => {
  const reqAdmin = await resolveReqUser(req);
  const u = systemUsers.find(x => x.id === req.params.id);
  if (!u) return res.status(404).json({ error: 'کاربر یافت نشد.' });
  const meta = getAdminRoleMeta(u.email, u.role);
  if (meta.isPrimaryAdmin || meta.envPinned || (reqAdmin && u.id === reqAdmin.id)) {
    return res.status(400).json({ error: 'امکان تغییر وضعیت مدیر اصلی یا ادمین‌های ثابت وجود ندارد.' });
  }
  if (meta.isAdmin && !reqAdmin?.isPrimaryAdmin) {
    return res.status(403).json({ error: 'فقط مدیر اصلی سیستم می‌تواند وضعیت ادمین‌های ثانویه را تغییر دهد.' });
  }
  u.status = u.status === 'active' ? 'suspended' : 'active';
  if (u.status === 'suspended') {
    revokeUserSessions(u.email);
  }
  saveAuthSessionToDisk();
  systemAuditLogs.unshift({
    id: Date.now(),
    time: 'هم‌اکنون',
    type: 'system',
    msg: `وضعیت کاربر ${u.email} به ${u.status === 'active' ? 'فعال' : 'مسدود'} تغییر یافت.`
  });
  res.json({ ok: true, user: sanitizeUserForAdmin(u) });
});

app.post('/api/admin/users/:id/role', async (req, res) => {
  const reqAdmin = await resolveReqUser(req);
  if (!reqAdmin || !reqAdmin.isPrimaryAdmin) {
    return res.status(403).json({ error: 'تغییر سطح دسترسی ادمین فقط توسط مدیر اصلی سیستم مجاز است.' });
  }
  const u = systemUsers.find(x => x.id === req.params.id || x.email.toLowerCase() === decodeURIComponent(req.params.id).toLowerCase());
  if (!u) return res.status(404).json({ error: 'کاربر یافت نشد.' });
  const nextRole = req.body?.role === 'admin' ? 'admin' : req.body?.role === 'user' ? 'user' : '';
  if (!nextRole) return res.status(400).json({ error: 'نقش درخواستی نامعتبر است.' });
  const meta = getAdminRoleMeta(u.email, u.role);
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
  for (const sess of activeSessions.values()) {
    if (sess.email === normEmail) {
      sess.role = nextRole;
      sess.isAdmin = nextRole === 'admin';
    }
  }
  saveAuthSessionToDisk();
  systemAuditLogs.unshift({
    id: Date.now(),
    time: 'هم‌اکنون',
    type: 'admin',
    msg: `نقش کاربر ${u.email} به ${nextRole === 'admin' ? 'ادمین ثانویه' : 'کاربر عادی'} تغییر یافت.`
  });
  res.json({ ok: true, user: sanitizeUserForAdmin(u) });
});

app.get('/api/admin/logs', (req, res) => {
  res.json({ ok: true, logs: systemAuditLogs });
});

app.post('/api/admin/logs/clear', (req, res) => {
  systemAuditLogs = [
    { id: Date.now(), time: 'هم‌اکنون', type: 'system', msg: 'گزارش وقایع توسط مدیر سیستم پاکسازی شد.' }
  ];
  res.json({ ok: true });
});

app.post('/api/admin/users/add', async (req, res) => {
  const reqAdmin = await resolveReqUser(req);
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
  const existing = systemUsers.find(u => u.email.toLowerCase() === normalizedEmail);
  if (existing && !requestedAdmin) {
    return res.status(409).json({ error: 'این ایمیل قبلاً ثبت شده است.' });
  }
  if (existing && requestedAdmin) {
    if (name && String(name).trim()) {
      existing.name = String(name).trim().slice(0, 80);
    }
    if (pass) {
      existing.passwordHash = await hashPassword(pass, process.env);
    }
    existing.role = 'admin';
    existing.status = 'active';
    for (const sess of activeSessions.values()) {
      if (sess.email === normalizedEmail) {
        sess.role = 'admin';
        sess.isAdmin = true;
      }
    }
    saveAuthSessionToDisk();
    systemAuditLogs.unshift({
      id: Date.now(),
      time: 'هم‌اکنون',
      type: 'admin',
      msg: `کاربر ${existing.email} توسط مدیر اصلی به ادمین ثانویه ارتقا یافت.`
    });
    return res.json({ ok: true, user: sanitizeUserForAdmin(existing) });
  }
  const finalName = String(name || '').trim().slice(0, 80) || normalizedEmail.split('@')[0];
  const newUser: StoredUser = {
    id: 'u_' + Date.now(),
    name: finalName,
    email: normalizedEmail,
    role: (requestedAdmin || isEmailAdmin(normalizedEmail)) ? 'admin' : 'user',
    status: 'active',
    registeredAt: 'هم‌اکنون',
    holdingsCount: 0,
    alertsCount: 0,
    lastLogin: requestedAdmin && !pass ? 'انتخاب‌شده در پنل' : 'تازه ثبت‌نام‌شده',
    passwordHash: pass ? await hashPassword(pass, process.env) : ''
  };
  systemUsers.unshift(newUser);
  saveAuthSessionToDisk();
  systemAuditLogs.unshift({
    id: Date.now(),
    time: 'هم‌اکنون',
    type: 'admin',
    msg: requestedAdmin
      ? `ادمین ثانویه جدید (${newUser.email}) توسط مدیر اصلی در داشبورد انتخاب شد.`
      : `کاربر جدید با ایمیل ${newUser.email} توسط مدیر ایجاد شد.`
  });
  res.json({ ok: true, user: sanitizeUserForAdmin(newUser) });
});

const previewTransferBackups: Record<string, any> = {};

app.post('/api/admin/users/transfer-assets', async (req, res) => {
  const reqAdmin = await resolveReqUser(req);
  if (!reqAdmin || !reqAdmin.isPrimaryAdmin) {
    return res.status(403).json({ error: 'انتقال امن دارایی بین حساب‌ها فقط توسط مدیر اصلی سیستم مجاز است.' });
  }
  const rawSource = String(req.body?.source || '').trim();
  const rawTarget = String(req.body?.target || '').trim();
  const dryRun = Boolean(req.body?.dryRun);
  if (!rawSource || !rawTarget) {
    return res.status(400).json({ error: 'شناسه یا ایمیل حساب مبدا و حساب مقصد الزامی است.' });
  }

  const resolvePreviewAccount = (rawRef: string, roleLabel: 'source' | 'target') => {
    const cleanRef = rawRef.trim();
    const lowerRef = cleanRef.toLowerCase();
    const matchedUser = systemUsers.find(
      (u) => u.id.toLowerCase() === lowerRef || u.email.toLowerCase() === lowerRef
    );
    if (matchedUser) {
      return {
        userId: matchedUser.id,
        storeKey: matchedUser.email.toLowerCase(),
        email: matchedUser.email.toLowerCase(),
        name: matchedUser.name || ''
      };
    }
    if (userStore[lowerRef]) {
      return {
        userId: cleanRef,
        storeKey: lowerRef,
        email: lowerRef.includes('@') ? lowerRef : '',
        name: ''
      };
    }
    return {
      error: roleLabel === 'source' ? 'حساب مبدا یافت نشد.' : 'حساب مقصد یافت نشد.'
    };
  };

  const srcAcct = resolvePreviewAccount(rawSource, 'source');
  if ('error' in srcAcct) return res.status(404).json({ error: srcAcct.error });
  const tgtAcct = resolvePreviewAccount(rawTarget, 'target');
  if ('error' in tgtAcct) return res.status(404).json({ error: tgtAcct.error });
  if (srcAcct.storeKey === tgtAcct.storeKey) {
    return res.status(400).json({ error: 'حساب مبدا و مقصد نمی‌توانند یکسان باشند.' });
  }

  const srcRec = userStore[srcAcct.storeKey]?.data || { holdings: [], watch: [], featured: [], alerts: [], settings: {} };
  const tgtRec = userStore[tgtAcct.storeKey]?.data || { holdings: [], watch: [], featured: [], alerts: [], settings: {} };

  const holdingSig = (h: any) => [
    String(h?.assetId || '').trim().toLowerCase(),
    String(h?.side || 'buy').trim().toLowerCase(),
    Number(h?.qty) || 0,
    Number(h?.buyPrice) || 0,
    String(h?.wallet || '').trim(),
    String(h?.date || '').trim(),
    Number(h?.fee) || 0,
    String(h?.note || '').trim()
  ].join('|');

  const srcHoldings = Array.isArray(srcRec.holdings) ? srcRec.holdings : [];
  const tgtHoldings = Array.isArray(tgtRec.holdings) ? tgtRec.holdings : [];
  const seenIds = new Set(tgtHoldings.map((h: any) => String(h?.id || '').trim()).filter(Boolean));
  const seenSigs = new Set(tgtHoldings.map(holdingSig));
  const mergedHoldings = [...tgtHoldings];
  let addedHoldings = 0;
  let skippedDuplicateHoldings = 0;

  for (const h of srcHoldings) {
    if (!h || typeof h !== 'object') continue;
    const hId = String(h.id || '').trim();
    const sig = holdingSig(h);
    if ((hId && seenIds.has(hId)) || seenSigs.has(sig)) {
      skippedDuplicateHoldings++;
      continue;
    }
    const finalId = hId || `tr_${crypto.randomBytes(4).toString('hex')}`;
    seenIds.add(finalId);
    seenSigs.add(sig);
    mergedHoldings.push({ ...h, id: finalId });
    addedHoldings++;
  }

  const srcWatch = Array.isArray(srcRec.watch) ? srcRec.watch : [];
  const tgtWatch = Array.isArray(tgtRec.watch) ? tgtRec.watch : [];
  const seenWatch = new Set(tgtWatch.map((w: any) => String(w || '').trim().toLowerCase()).filter(Boolean));
  const mergedWatch = [...tgtWatch];
  let addedWatch = 0;
  for (const w of srcWatch) {
    const cw = String(w || '').trim();
    if (!cw || seenWatch.has(cw.toLowerCase())) continue;
    seenWatch.add(cw.toLowerCase());
    mergedWatch.push(cw);
    addedWatch++;
  }

  const srcFeatured = Array.isArray(srcRec.featured) ? srcRec.featured : [];
  const tgtFeatured = Array.isArray(tgtRec.featured) ? tgtRec.featured : [];
  const adoptedFeatured = tgtFeatured.length === 0 && srcFeatured.length > 0;
  const mergedFeatured = adoptedFeatured ? [...srcFeatured] : [...tgtFeatured];

  const srcSettings = (srcRec.settings && typeof srcRec.settings === 'object') ? srcRec.settings : {};
  const tgtSettings = (tgtRec.settings && typeof tgtRec.settings === 'object') ? tgtRec.settings : {};
  const mergedSettings = { ...tgtSettings };
  let mergedSettingsKeys = 0;
  for (const [k, v] of Object.entries(srcSettings)) {
    if (!Object.hasOwn(mergedSettings, k)) {
      mergedSettings[k] = v;
      mergedSettingsKeys++;
    }
  }

  const srcAlerts = Array.isArray(srcRec.alerts) ? srcRec.alerts : [];
  const tgtAlerts = Array.isArray(tgtRec.alerts) ? tgtRec.alerts : [];
  const alertSig = (a: any) => [
    String(a?.assetId || '').trim().toLowerCase(),
    String(a?.direction || '').trim().toLowerCase(),
    Number(a?.price) || 0,
    String(a?.currency || 'IRT').trim().toUpperCase()
  ].join('|');
  const seenAlertSigs = new Set(tgtAlerts.map(alertSig));
  const mergedAlerts = [...tgtAlerts];
  let addedAlerts = 0;
  let skippedDuplicateAlerts = 0;
  for (const a of srcAlerts) {
    if (!a || typeof a !== 'object') continue;
    const sig = alertSig(a);
    if (seenAlertSigs.has(sig)) {
      skippedDuplicateAlerts++;
      continue;
    }
    seenAlertSigs.add(sig);
    mergedAlerts.push({ ...a, id: `tr_${String(a.id || crypto.randomBytes(4).toString('hex'))}` });
    addedAlerts++;
  }

  const wouldChange = Boolean(
    addedHoldings > 0 ||
    addedWatch > 0 ||
    adoptedFeatured ||
    mergedSettingsKeys > 0 ||
    addedAlerts > 0
  );

  const summary = {
    sourceHoldings: srcHoldings.length,
    targetHoldingsBefore: tgtHoldings.length,
    targetHoldingsAfter: mergedHoldings.length,
    addedHoldings,
    skippedDuplicateHoldings,
    addedWatch,
    adoptedFeatured,
    mergedSettingsKeys,
    sourceAlerts: srcAlerts.length,
    addedAlerts,
    skippedDuplicateAlerts,
    wouldChange
  };

  if (dryRun) {
    return res.json({
      ok: true,
      dryRun: true,
      backupKey: null,
      source: { userId: srcAcct.userId, email: srcAcct.email, name: srcAcct.name },
      target: { userId: tgtAcct.userId, email: tgtAcct.email, name: tgtAcct.name },
      summary
    });
  }

  const now = Math.floor(Date.now() / 1000);
  const backupKey = `backup:asset_transfer:${tgtAcct.userId}:${now}:${crypto.randomBytes(2).toString('hex')}`;
  previewTransferBackups[backupKey] = {
    createdAt: now,
    source: srcAcct,
    target: tgtAcct,
    sourceSnapshot: srcRec,
    targetSnapshotBefore: tgtRec
  };

  if (wouldChange) {
    const prevObj = userStore[tgtAcct.storeKey];
    const currentRev = Number(prevObj?.updatedAt) || 0;
    const nextRev = (Number(prevObj?.revision) || 0) + 1;
    userStore[tgtAcct.storeKey] = {
      ok: true,
      status: 'loaded',
      exists: true,
      revision: nextRev,
      updatedAt: Math.max(Date.now() * 1000, currentRev + 1),
      data: {
        holdings: mergedHoldings,
        watch: mergedWatch,
        featured: mergedFeatured,
        alerts: mergedAlerts,
        settings: mergedSettings
      }
    };
    const usr = systemUsers.find(x => x.email.toLowerCase() === tgtAcct.storeKey);
    if (usr) {
      usr.holdingsCount = mergedHoldings.length;
      usr.alertsCount = mergedAlerts.length;
    }
    saveAuthSessionToDisk();
  }

  systemAuditLogs.unshift({
    id: Date.now(),
    time: 'هم‌اکنون',
    type: 'admin',
    msg: `انتقال امن دارایی از ${srcAcct.email || srcAcct.userId} به ${tgtAcct.email || tgtAcct.userId} (${addedHoldings} رکورد جدید، پشتیبان ${backupKey})`
  });

  res.json({
    ok: true,
    dryRun: false,
    backupKey,
    source: { userId: srcAcct.userId, email: srcAcct.email, name: srcAcct.name },
    target: { userId: tgtAcct.userId, email: tgtAcct.email, name: tgtAcct.name },
    summary
  });
});

app.post('/api/admin/password', async (req, res) => {
  const reqAdmin = await resolveReqUser(req);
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
  const adminUser = systemUsers.find(u => u.email.toLowerCase() === targetEmail);
  if (adminUser) {
    adminUser.passwordHash = await hashPassword(newPassword, process.env);
    revokeUserSessions(adminUser.email);
    await createSessionForUser(res, req, adminUser);
    saveAuthSessionToDisk();
  } else if (targetEmail) {
    revokeUserSessions(targetEmail);
  }
  systemAuditLogs.unshift({
    id: Date.now(),
    time: 'هم‌اکنون',
    type: 'admin',
    msg: `رمز عبور مدیر (${targetEmail}) با موفقیت تغییر یافت و نشست‌های قبلی باطل شدند.`
  });
  res.json({ ok: true });
});

let systemSettings = {
  maintenance: false,
  baseCurrency: 'toman',
  pollIntervalSec: 15,
  defaultFeePct: 0.1,
  allowNewRegistrations: true
};

app.get('/api/admin/settings', (req, res) => {
  res.json({ ok: true, settings: systemSettings });
});

app.post('/api/admin/settings', (req, res) => {
  const body = req.body || {};
  systemSettings = {
    maintenance: Boolean(body.maintenance ?? systemSettings.maintenance),
    baseCurrency: body.baseCurrency === 'rial' ? 'rial' : 'toman',
    pollIntervalSec: Math.min(300, Math.max(5, Number(body.pollIntervalSec) || 15)),
    defaultFeePct: Math.min(10, Math.max(0, Number(body.defaultFeePct) || 0)),
    allowNewRegistrations: Boolean(body.allowNewRegistrations ?? systemSettings.allowNewRegistrations)
  };
  systemAuditLogs.unshift({
    id: Date.now(),
    time: 'هم‌اکنون',
    type: 'system',
    msg: 'تنظیمات کلان سامانه توسط مدیر به‌روزرسانی شد.'
  });
  res.json({ ok: true, settings: systemSettings });
});

app.post('/api/admin/clear-cache', async (req, res) => {
  const reqAdmin = await resolveReqUser(req);
  if (!reqAdmin || !reqAdmin.isAdmin) {
    return res.status(403).json({ error: 'دسترسی فقط برای مدیر سیستم مجاز است.' });
  }
  sparksCacheEpoch++;
  sparkBackfillCooldownUntil.clear();
  cachedPrices = { version: KV_SNAPSHOT_VERSION, items: {}, updatedAt: 0, checkedAt: 0, feeds: {} };
  cachedSparks = emptySparksSnapshot();
  lastFetchTime = 0;
  historyMemCache.clear();
  dailyArchiveMemCache.clear();
  domesticIntradayTicks.clear();
  domesticPrevCloseCache = null;
  domesticPrevCloseTime = 0;
  dynamicCryptoIconsCache = null;
  dynamicCryptoIconsTime = 0;
  dynamicCryptoIconsJob = null;
  try {
    if (fs.existsSync(CACHE_FILE)) fs.unlinkSync(CACHE_FILE);
    if (fs.existsSync(CACHE_SPARKS_FILE)) fs.unlinkSync(CACHE_SPARKS_FILE);
  } catch {}
  systemAuditLogs.unshift({
    id: Date.now(),
    time: 'هم‌اکنون',
    type: 'system',
    msg: 'تمام لایه‌های کش موقت قیمت، نمودار و آیکون‌ها توسط مدیر تخلیه شد.'
  });
  res.json({ ok: true });
});

app.get('/api/admin/migrations', async (req, res) => {
  const reqAdmin = await resolveReqUser(req);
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
  const reqAdmin = await resolveReqUser(req);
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

app.post('/api/admin/refresh-prices', async (req, res) => {
  await updateAllPrices(true);
  systemAuditLogs.unshift({
    id: Date.now(),
    time: 'هم‌اکنون',
    type: 'system',
    msg: 'به‌روزرسانی اجباری کلیه فیدهای قیمت توسط مدیر انجام شد.'
  });
  res.json({ ok: true, updatedAt: cachedPrices.updatedAt });
});

app.get('/api/broadcast', (req, res) => {
  res.json({ message: broadcastMessage });
});

app.post('/api/admin/broadcast', (req, res) => {
  broadcastMessage = String(req.body?.message || '').trim().slice(0, 500);
  res.json({ ok: true, message: broadcastMessage });
});

app.post('/api/auth/register/start', async (req, res) => {
  if (systemSettings.maintenance) {
    return res.status(503).json({ error: 'سامانه موقتاً در حال بروزرسانی و نگهداری است.' });
  }
  const ip = getClientIp(req);
  const { email, name, password } = req.body || {};
  if (!email || !name || !password) return res.status(400).json({ error: 'نام، ایمیل و رمز عبور را کامل وارد کنید.' });
  const normalizedEmail = cleanEmail(email);
  if (!isEmail(normalizedEmail) || normalizedEmail.length > 120) {
    return res.status(400).json({ error: 'ایمیل معتبر نیست.' });
  }
  const existingPre = systemUsers.find(u => u.email.toLowerCase() === normalizedEmail);
  const isPreSelectedAdmin = isEmailAdmin(normalizedEmail) || (existingPre?.role === 'admin' && !existingPre?.passwordHash);
  if (!systemSettings.allowNewRegistrations && !isPreSelectedAdmin) {
    return res.status(403).json({ error: 'ثبت‌نام کاربران جدید موقتاً توسط مدیریت غیرفعال شده است.' });
  }
  const cleanName = String(name).trim().slice(0, 80);
  const passStr = String(password);
  if (cleanName.length < 2) return res.status(400).json({ error: 'نام باید حداقل ۲ کاراکتر باشد.' });
  if (!okPass(passStr)) return res.status(400).json({ error: 'رمز عبور باید حداقل ۸ کاراکتر باشد.' });
  if (cleanEmail(passStr) === normalizedEmail) {
    return res.status(400).json({ error: 'رمز عبور نمی‌تواند برابر با آدرس ایمیل باشد.' });
  }
  if (!checkRateLimit(`reg_start:${ip}:${normalizedEmail}`, 5, 900) || !checkRateLimit(`reg_ip:${ip}`, 15, 900) || !checkRateLimit(`otp_hour:${normalizedEmail}`, 5, 3600)) {
    return res.status(429).json({ error: 'تعداد درخواست‌های ثبت‌نام بیش از حد مجاز است. کمی صبر کنید.' });
  }
  if (existingPre && existingPre.passwordHash) {
    return res.json({ ok: true });
  }

  const code = String(crypto.randomInt(100000, 1000000));
  pendingOtps[`register:${normalizedEmail}`] = {
    codeHash: await sha256Hex(code),
    expires: Date.now() + 10 * 60 * 1000,
    attempts: 0,
    name: cleanName,
    passwordHash: await hashPassword(passStr, process.env)
  };
  
  systemAuditLogs.unshift({
    id: Date.now(),
    time: 'هم‌اکنون',
    type: 'auth',
    msg: `کد تأیید عضویت برای ${normalizedEmail} صادر شد.`
  });
  if (systemAuditLogs.length > 40) systemAuditLogs.pop();
  res.json({ ok: true });
});

app.post('/api/auth/register/verify', async (req, res) => {
  if (systemSettings.maintenance) {
    return res.status(503).json({ error: 'سامانه موقتاً در حال بروزرسانی و نگهداری است.' });
  }
  const ip = getClientIp(req);
  const { email, code } = req.body || {};
  if (!email || !code) return res.status(400).json({ error: 'اطلاعات ناقص است.' });
  const normalizedEmail = cleanEmail(email);
  const existingPre = systemUsers.find(u => u.email.toLowerCase() === normalizedEmail);
  const isPreSelectedAdmin = isEmailAdmin(normalizedEmail) || (existingPre?.role === 'admin' && !existingPre?.passwordHash);
  if (!systemSettings.allowNewRegistrations && !isPreSelectedAdmin) {
    return res.status(403).json({ error: 'ثبت‌نام کاربران جدید موقتاً توسط مدیریت غیرفعال شده است.' });
  }
  const cleanCode = normCode(code);
  if (!checkRateLimit(`reg_verify:${ip}:${normalizedEmail}`, 8, 900)) {
    return res.status(429).json({ error: 'تلاش‌های ناموفق بیش از حد مجاز است. لطفاً کمی صبر کنید.' });
  }

  const otpRec = pendingOtps[`register:${normalizedEmail}`];
  if (!otpRec || otpRec.expires < Date.now()) {
    delete pendingOtps[`register:${normalizedEmail}`];
    return res.status(400).json({ error: 'کد تأیید منقضی شده یا نامعتبر است.' });
  }
  otpRec.attempts += 1;
  if (otpRec.attempts > 5) {
    delete pendingOtps[`register:${normalizedEmail}`];
    return res.status(400).json({ error: 'تعداد تلاش‌های مجاز برای این کد به پایان رسید. کد جدید دریافت کنید.' });
  }
  if (cleanCode.length !== 6 || !teq(await sha256Hex(cleanCode), otpRec.codeHash)) {
    return res.status(400).json({ error: 'کد تأیید نادرست است.' });
  }

  delete pendingOtps[`register:${normalizedEmail}`];
  const isAdmin = isEmailAdmin(normalizedEmail);

  let existing = systemUsers.find(u => u.email.toLowerCase() === normalizedEmail);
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
      passwordHash: otpRec.passwordHash || await hashPassword(crypto.randomBytes(16).toString('hex'), process.env)
    };
    systemUsers.push(existing);
  }

  const sessionUser = await createSessionForUser(res, req, existing);
  saveAuthSessionToDisk();

  systemAuditLogs.unshift({
    id: Date.now(),
    time: 'هم‌اکنون',
    type: 'auth',
    msg: `ثبت‌نام و ورود موفق کاربر جدید: ${normalizedEmail}`
  });
  if (systemAuditLogs.length > 40) systemAuditLogs.pop();
  res.json({ ok: true, user: sessionUser });
});

app.post('/api/auth/reset/start', async (req, res) => {
  if (systemSettings.maintenance) {
    return res.status(503).json({ error: 'سامانه موقتاً در حال بروزرسانی و نگهداری است.' });
  }
  const ip = getClientIp(req);
  const { email } = req.body || {};
  if (!email) return res.status(400).json({ error: 'ایمیل را وارد کنید.' });
  const normalizedEmail = cleanEmail(email);
  if (!isEmail(normalizedEmail)) return res.status(400).json({ error: 'ایمیل معتبر نیست.' });
  if (!checkRateLimit(`reset_start:${ip}:${normalizedEmail}`, 5, 900) || !checkRateLimit(`reset_ip:${ip}`, 15, 900) || !checkRateLimit(`otp_hour:${normalizedEmail}`, 5, 3600)) {
    return res.status(429).json({ error: 'تعداد درخواست‌های بازیابی بیش از حد مجاز است. کمی صبر کنید.' });
  }
  const existingUser = systemUsers.find(u => u.email.toLowerCase() === normalizedEmail);
  const exists = !!existingUser || !!userStore[normalizedEmail];
  if (!exists || existingUser?.status === 'suspended') {
    return res.json({ ok: true });
  }
  const code = String(crypto.randomInt(100000, 1000000));
  pendingOtps[`reset:${normalizedEmail}`] = {
    codeHash: await sha256Hex(code),
    expires: Date.now() + 10 * 60 * 1000,
    attempts: 0
  };

  systemAuditLogs.unshift({
    id: Date.now(),
    time: 'هم‌اکنون',
    type: 'auth',
    msg: `درخواست بازیابی رمز عبور برای ${normalizedEmail} ثبت شد.`
  });
  if (systemAuditLogs.length > 40) systemAuditLogs.pop();
  res.json({ ok: true });
});

app.post('/api/auth/reset/verify', async (req, res) => {
  if (systemSettings.maintenance) {
    return res.status(503).json({ error: 'سامانه موقتاً در حال بروزرسانی و نگهداری است.' });
  }
  const ip = getClientIp(req);
  const { email, code } = req.body || {};
  if (!email || !code) return res.status(400).json({ error: 'اطلاعات ناقص است.' });
  const normalizedEmail = cleanEmail(email);
  const cleanCode = normCode(code);
  if (!checkRateLimit(`reset_verify:${ip}:${normalizedEmail}`, 8, 900)) {
    return res.status(429).json({ error: 'تلاش‌های ناموفق بیش از حد مجاز است.' });
  }

  const otpRec = pendingOtps[`reset:${normalizedEmail}`];
  if (!otpRec || otpRec.expires < Date.now()) {
    delete pendingOtps[`reset:${normalizedEmail}`];
    return res.status(400).json({ error: 'کد بازیابی منقضی شده یا نامعتبر است.' });
  }
  otpRec.attempts += 1;
  if (otpRec.attempts > 5) {
    delete pendingOtps[`reset:${normalizedEmail}`];
    return res.status(400).json({ error: 'تعداد تلاش‌های مجاز برای این کد به پایان رسید.' });
  }
  if (cleanCode.length !== 6 || !teq(await sha256Hex(cleanCode), otpRec.codeHash)) {
    return res.status(400).json({ error: 'کد تأیید نادرست است.' });
  }

  delete pendingOtps[`reset:${normalizedEmail}`];
  const resetUser = systemUsers.find(x => x.email.toLowerCase() === normalizedEmail);
  if (resetUser?.status === 'suspended') {
    return res.status(403).json({ error: 'حساب کاربری شما مسدود شده است.' });
  }
  const rawResetToken = 'rst_' + crypto.randomBytes(24).toString('hex');
  pendingResets[normalizedEmail] = {
    tokenHash: await sha256Hex(rawResetToken),
    expires: Date.now() + 10 * 60 * 1000
  };
  res.json({ ok: true, resetToken: rawResetToken });
});

app.post('/api/auth/reset/finish', async (req, res) => {
  if (systemSettings.maintenance) {
    return res.status(503).json({ error: 'سامانه موقتاً در حال بروزرسانی و نگهداری است.' });
  }
  const ip = getClientIp(req);
  const { email, resetToken, password } = req.body || {};
  if (!email || !resetToken || !password) {
    return res.status(400).json({ error: 'اطلاعات بازیابی رمز عبور ناقص است.' });
  }
  const normalizedEmail = cleanEmail(email);
  if (!checkRateLimit(`reset_finish:${ip}:${normalizedEmail}`, 5, 900)) {
    return res.status(429).json({ error: 'تعداد درخواست‌ها بیش از حد مجاز است.' });
  }
  const resetRec = pendingResets[normalizedEmail];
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

  delete pendingResets[normalizedEmail];
  const u = systemUsers.find(x => x.email.toLowerCase() === normalizedEmail);
  if (!u) {
    return res.status(404).json({ error: 'کاربر یافت نشد.' });
  }
  if (u.status === 'suspended') {
    return res.status(403).json({ error: 'حساب کاربری شما مسدود شده است.' });
  }

  u.passwordHash = await hashPassword(passStr, process.env);
  revokeUserSessions(normalizedEmail);
  const sessionUser = await createSessionForUser(res, req, u);
  saveAuthSessionToDisk();

  systemAuditLogs.unshift({
    id: Date.now(),
    time: 'هم‌اکنون',
    type: 'auth',
    msg: `رمز عبور کاربر ${normalizedEmail} با موفقیت بازنشانی شد.`
  });
  if (systemAuditLogs.length > 40) systemAuditLogs.pop();
  res.json({ ok: true, user: sessionUser });
});

app.post('/api/auth/logout', async (req, res) => {
  const rawToken = extractRawSessionToken(req);
  if (rawToken && rawToken.includes('.')) {
    const baseSid = rawToken.slice(0, rawToken.indexOf('.'));
    if (baseSid) {
      const sidHash = await sha256Hex(baseSid);
      activeSessions.delete(sidHash);
      revokedSessions.add(sidHash);
    }
  }
  clearSessionCookie(res, req);
  res.json({ ok: true });
});

app.delete('/api/me', async (req, res) => {
  const u = await resolveReqUser(req);
  if (!u) {
    return res.status(401).json({ error: 'ابتدا وارد حساب کاربری خود شوید.' });
  }
  if (u.isPrimaryAdmin || u.id === 'u_admin' || cleanEmail(u.email) === getResolvedPrimaryAdminEmail()) {
    return res.status(403).json({ error: 'حساب مدیر اصلی سیستم قابل حذف نیست.' });
  }
  if (systemSettings.maintenance && !u.isAdmin && !isEmailAdmin(u.email)) {
    return res.status(503).json({ error: 'سامانه موقتاً در حال بروزرسانی و نگهداری است.' });
  }
  const email = u.email.toLowerCase();
  delete userStore[email];
  revokeUserSessions(email);
  const idx = systemUsers.findIndex(usr => usr.email.toLowerCase() === email);
  if (idx !== -1) systemUsers.splice(idx, 1);
  saveAuthSessionToDisk();
  clearSessionCookie(res, req);
  res.json({ ok: true });
});

let dynamicCryptoIconsCache: Record<string, string> | null = null;
let dynamicCryptoIconsTime = 0;
let dynamicCryptoIconsJob: Promise<Record<string, string>> | null = null;

async function fetchJsonQuick(url: string, timeoutMs = 5500): Promise<any> {
  const res = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'Darayi/1.0' },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function getDynamicCryptoIcons(): Promise<Record<string, string>> {
  const now = Math.floor(Date.now() / 1000);
  const memTtl = (dynamicCryptoIconsCache && Object.keys(dynamicCryptoIconsCache).length >= 300) ? 43200 : 60;
  if (dynamicCryptoIconsCache && (now - dynamicCryptoIconsTime < memTtl)) {
    return dynamicCryptoIconsCache;
  }
  if (dynamicCryptoIconsJob) return dynamicCryptoIconsJob;
  const job = (async (): Promise<Record<string, string>> => {
    const localIcons: Record<string, string> = buildLocalCryptoIconsMap();
    const { icons: out } = await buildDynamicCryptoIconsMap({
      pricesItems: cachedPrices?.items || {},
      localIcons,
      fetchJson: (url: string, sec: number) => fetchJsonQuick(url, sec * 1000),
      cmcTopLimit: 1500,
      timeouts: { cmc: 6.5, cp: 6.5, cg: 5.5 }
    });
    dynamicCryptoIconsCache = out as Record<string, string>;
    dynamicCryptoIconsTime = now;
    return out as Record<string, string>;
  })().finally(() => {
    dynamicCryptoIconsJob = null;
  });
  dynamicCryptoIconsJob = job;
  return job;
}

app.get('/api/crypto-icons', async (req, res) => {
  try {
    const icons = await getDynamicCryptoIcons();
    const maxAge = Object.keys(icons).length >= 300 ? 43200 : 60;
    res.setHeader('Cache-Control', `public, max-age=${maxAge}`);
    res.json({ ok: true, icons });
  } catch {
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.json({ ok: true, icons: CRYPTO_ICONS });
  }
});

function evaluateAlertsForRecord(alerts: any[], ownerEmail?: string): boolean {
  if (!Array.isArray(alerts) || !cachedPrices.items) return false;
  let changed = false;
  const usdtIrt = Number(cachedPrices.items.usdt?.price) || 0;
  for (const al of alerts) {
    if (!al || !al.assetId || !(al.price > 0) || al.triggeredAt) continue;
    const item = cachedPrices.items[al.assetId];
    if (!item || !(item.price > 0)) continue;
    let cur = Number(item.price);
    const itemCur = item.unit || 'IRT';
    const targetCur = al.currency || 'IRT';
    if (targetCur === 'IRT' && itemCur === 'USDT') {
      if (!(usdtIrt > 0)) continue;
      cur = cur * usdtIrt;
    } else if (targetCur === 'USD' && itemCur === 'IRT') {
      if (!(usdtIrt > 0)) continue;
      cur = cur / usdtIrt;
    }
    const hit = (al.direction === 'above' && cur >= al.price) ||
                (al.direction === 'below' && cur <= al.price);
    if (hit) {
      al.triggeredAt = Date.now();
      changed = true;
      systemAuditLogs.unshift({
        id: Date.now(),
        time: 'هم‌اکنون',
        type: 'system',
        msg: `هدف قیمتی دارایی ${al.assetId} محقق شد؛ اعلان هشدار به ${ownerEmail || 'کاربر'} ارسال گردید.`
      });
      if (systemAuditLogs.length > 40) systemAuditLogs.pop();
    }
  }
  return changed;
}

function evaluateAllStoredAlerts() {
  let anyChanged = false;
  for (const [email, rec] of Object.entries(userStore)) {
    if (rec?.data?.alerts && evaluateAlertsForRecord(rec.data.alerts, email)) {
      rec.updatedAt = Math.max(Date.now() * 1000, (Number(rec.updatedAt) || 0) + 1);
      rec.revision = (Number(rec.revision) || 1) + 1;
      anyChanged = true;
    }
  }
  if (anyChanged) saveAuthSessionToDisk();
}

function cleanUserData(raw: any, prevAlerts: any[] = []) {
  const prevMap = new Map(Array.isArray(prevAlerts) ? prevAlerts.map((a: any) => [a.id, a]) : []);
  const holdings = Array.isArray(raw?.holdings)
    ? raw.holdings
        .filter((x: any) => x && /^[a-z0-9]{1,20}$/.test(String(x.assetId || '')) && Number(x.qty) > 0 && Number.isFinite(Number(x.qty)) && Number(x.buyPrice) >= 0 && Number.isFinite(Number(x.buyPrice)))
        .slice(0, 500)
        .map((x: any) => {
          const side = x.side === 'sell' ? 'sell' : x.side === 'transfer' ? 'transfer' : 'buy';
          return {
            id: String(x.id || crypto.randomBytes(6).toString('hex')).slice(0, 40),
            assetId: String(x.assetId),
            side,
            qty: Number(x.qty),
            buyPrice: side === 'transfer' ? 0 : Number(x.buyPrice),
            fee: Math.max(0, Number(x.fee) || 0),
            wallet: String(x.wallet || 'کیف پول اصلی').slice(0, 40),
            toWallet: side === 'transfer' ? String(x.toWallet || '').slice(0, 40) : '',
            date: String(x.date || '').slice(0, 24),
            note: String(x.note || '').slice(0, 140),
            createdAt: Number(x.createdAt) > 0 ? Number(x.createdAt) : 0
          };
        })
    : [];
  const watch = Array.isArray(raw?.watch)
    ? [...new Set(raw.watch.map((x: any) => String(x)).filter((x: string) => /^[a-z0-9]{1,20}$/.test(x)))].slice(0, 200)
    : [];
  const featured = Array.isArray(raw?.featured)
    ? [...new Set(raw.featured.map((x: any) => String(x)).filter((x: string) => /^[a-z0-9]{1,20}$/.test(x)))].slice(0, 24)
    : ['usd', 'usdt', 'gold18', 'btc', 'eur', 'gbp', 'try', 'cad', 'coin'];
  const alerts = Array.isArray(raw?.alerts)
    ? raw.alerts
        .filter((x: any) => x && /^[a-z0-9]{1,20}$/.test(String(x.assetId || '')) && (x.direction === 'above' || x.direction === 'below') && Number(x.price) > 0 && Number.isFinite(Number(x.price)))
        .slice(0, 100)
        .map((x: any) => {
          const id = String(x.id || crypto.randomBytes(6).toString('hex')).slice(0, 40);
          const prev: any = prevMap.get(id);
          const sameRule = prev && prev.assetId === x.assetId && prev.direction === x.direction && Number(prev.price) === Number(x.price) && (prev.currency || 'IRT') === (x.currency || 'IRT');
          return {
            id,
            assetId: String(x.assetId),
            direction: x.direction,
            price: Number(x.price),
            currency: ['USD', 'USDT'].includes(x.currency) ? x.currency : 'IRT',
            triggeredAt: sameRule ? (prev.triggeredAt || x.triggeredAt || null) : (x.triggeredAt || null),
            attempts: sameRule ? (prev.attempts || 0) : 0
          };
        })
    : [];
  const s = raw?.settings || {};
  const settings: Record<string, any> = {
    theme: s.theme === 'dark' ? 'dark' : 'light',
    unit: s.unit === 'rial' ? 'rial' : 'toman',
    privacy: Boolean(s.privacy),
    filter: ['all', 'gold', 'currency', 'crypto', 'global', 'watch'].includes(s.filter) ? s.filter : 'all'
  };
  if (s.homeView === 'grid' || s.homeView === 'list') {
    settings.homeView = s.homeView;
  }
  if (typeof s.portfolioUnit === 'string' && /^[a-z0-9]{1,20}$/.test(s.portfolioUnit)) {
    settings.portfolioUnit = s.portfolioUnit;
  }
  return { holdings, watch, featured, alerts, settings };
}

function validateHoldingsLedger(holdings: any[]): string | null {
  const sorted = [...holdings].sort((a, b) => {
    const da = String(a.date || ''), db = String(b.date || '');
    if (da && db && da !== db) return da.localeCompare(db);
    return (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0);
  });
  const wallets = new Map<string, number>();
  for (const tx of sorted) {
    const w = tx.wallet || 'کیف پول اصلی';
    const key = `${tx.assetId}::${w}`;
    const cur = wallets.get(key) || 0;
    if (tx.side === 'buy') {
      wallets.set(key, cur + tx.qty);
    } else if (tx.side === 'sell') {
      if (tx.qty > cur + 1e-9) {
        return `موجودی کیف پول «${w}» برای فروش دارایی ${tx.assetId} کافی نیست.`;
      }
      wallets.set(key, Math.max(0, cur - tx.qty));
    } else if (tx.side === 'transfer') {
      if (!tx.toWallet || tx.toWallet === w) {
        return 'کیف پول مقصد در انتقال باید متفاوت از کیف پول مبدأ باشد.';
      }
      if (tx.qty > cur + 1e-9) {
        return `موجودی کیف پول «${w}» برای انتقال دارایی ${tx.assetId} کافی نیست.`;
      }
      wallets.set(key, Math.max(0, cur - tx.qty));
      const toKey = `${tx.assetId}::${tx.toWallet}`;
      wallets.set(toKey, (wallets.get(toKey) || 0) + tx.qty);
    }
  }
  return null;
}

app.get('/api/me/data', async (req, res) => {
  const u = await resolveReqUser(req);
  if (!u) {
    return res.status(401).json({ error: 'ابتدا وارد حساب کاربری خود شوید.' });
  }
  const email = u.email.toLowerCase();
  const target = userStore[email];
  if (target?.data?.alerts) {
    if (evaluateAlertsForRecord(target.data.alerts, email)) {
      target.updatedAt = Math.max(Date.now() * 1000, (Number(target.updatedAt) || 0) + 1);
      target.revision = (Number(target.revision) || 1) + 1;
      saveAuthSessionToDisk();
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
  const u = await resolveReqUser(req);
  if (!u) {
    return res.status(401).json({ error: 'ابتدا وارد حساب کاربری خود شوید.' });
  }
  if (systemSettings.maintenance && !u.isAdmin && !isEmailAdmin(u.email)) {
    return res.status(503).json({ error: 'سامانه موقتاً در حال بروزرسانی و نگهداری است.' });
  }
  const body = req.body || {};
  const email = u.email.toLowerCase();
  const prevRec = userStore[email];
  const currentRev = Number(prevRec?.updatedAt) || 0;
  const hasBaseRev = body.baseRevision !== undefined && body.baseRevision !== null;
  if (hasBaseRev && Number(body.baseRevision) !== currentRev) {
    return res.status(409).json({
      error: 'نسخه داده‌های شما قدیمی است؛ اطلاعات جدید دریافت شد.',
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
    evaluateAlertsForRecord(cleaned.alerts, email);
  }

  const updated = {
    ok: true,
    status: 'loaded',
    exists: true,
    revision: nextRev,
    updatedAt: Math.max(Date.now() * 1000, currentRev + 1),
    data: cleaned
  };

  userStore[email] = updated;
  const usr = systemUsers.find(x => x.email.toLowerCase() === email);
  if (usr) {
    usr.holdingsCount = cleaned.holdings.length;
    usr.alertsCount = cleaned.alerts.length;
  }
  saveAuthSessionToDisk();

  res.json(updated);
});

app.post('/api/me/alerts/:id/retry', async (req, res) => {
  const u = await resolveReqUser(req);
  if (!u) {
    return res.status(401).json({ error: 'ابتدا وارد حساب کاربری خود شوید.' });
  }
  if (systemSettings.maintenance && !u.isAdmin && !isEmailAdmin(u.email)) {
    return res.status(503).json({ error: 'سامانه موقتاً در حال بروزرسانی و نگهداری است.' });
  }
  const email = u.email.toLowerCase();
  const alertId = String(req.params.id || '');
  const target = userStore[email];
  if (target?.data?.alerts && Array.isArray(target.data.alerts)) {
    for (const al of target.data.alerts) {
      if (String(al.id) === alertId) {
        al.triggeredAt = null;
        al.attempts = 0;
      }
    }
    evaluateAlertsForRecord(target.data.alerts, email);
    target.updatedAt = Math.max(Date.now() * 1000, (Number(target.updatedAt) || 0) + 1);
    target.revision = (Number(target.revision) || 1) + 1;
    saveAuthSessionToDisk();
  }
  res.json({ ok: true });
});

// PWA Static Assets
app.get('/manifest.webmanifest', (req, res) => {
  res.setHeader('content-type', 'application/manifest+json; charset=utf-8');
  res.json({
    name: 'دارایی من',
    short_name: 'دارایی من',
    description: 'پیگیری قیمت طلا، ارز و رمزارز و مدیریت سبد دارایی',
    lang: 'fa',
    dir: 'rtl',
    start_url: '/?source=pwa',
    scope: '/',
    display: 'standalone',
    background_color: '#0b0d11',
    theme_color: '#0b0d11',
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
    ]
  });
});

app.get('/sw.js', (req, res) => {
  res.setHeader('content-type', 'text/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.send(`
self.addEventListener('install', () => {
  self.skipWaiting();
});
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
      .then(() => self.registration.unregister())
      .then(() => self.clients.claim())
  );
});
self.addEventListener('fetch', () => {
  // Pass-through to network, never cache
});
`);
});

// Serve root PWA HTML directly with anti-cache & strict hash-based CSP headers
let cachedHtmlMeta: { mtimeMs: number; html: string; hashes: string[] } | null = null;
function getServedHtmlAndHashes(htmlPath: string): { html: string; hashes: string[] } | null {
  if (!fs.existsSync(htmlPath)) return null;
  const stat = fs.statSync(htmlPath);
  if (cachedHtmlMeta && cachedHtmlMeta.mtimeMs === stat.mtimeMs) {
    return { html: cachedHtmlMeta.html, hashes: cachedHtmlMeta.hashes };
  }
  const html = fs.readFileSync(htmlPath, 'utf8');
  const hashes = extractInlineScriptBodies(html).map(
    (body) => `sha256-${crypto.createHash('sha256').update(body, 'utf8').digest('base64')}`
  );
  cachedHtmlMeta = { mtimeMs: stat.mtimeMs, html, hashes };
  return { html, hashes };
}

app.get(['/', '/index.html'], (req, res) => {
  const htmlPath = path.join(__dirname, 'src', 'index.html');
  const loaded = getServedHtmlAndHashes(htmlPath);
  if (loaded) {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Surrogate-Control', 'no-store');
    res.setHeader('Content-Security-Policy', buildHtmlCsp(isPreviewRequest(req), loaded.hashes));
    return res.send(loaded.html);
  }
  return res.status(404).send('HTML not found.');
});

// Serve public static files only (never expose /src directory)
app.use('/logos', express.static(path.join(__dirname, 'public', 'logos'), {
  maxAge: '1d',
  setHeaders: (res) => {
    res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
  }
}));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: 0, etag: false }));

// Global error handler — never expose internal stack traces
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'حجم داده‌های ارسالی بیش از حد مجاز است.' });
  }
  if (err instanceof SyntaxError) {
    return res.status(400).json({ error: 'فرمت JSON ارسالی نامعتبر است.' });
  }
  return res.status(500).json({ error: 'خطای داخلی سرور رخ داده است.' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[Darayi Server] Running on http://0.0.0.0:${PORT}`);
  startPriceRefreshScheduler();
});
