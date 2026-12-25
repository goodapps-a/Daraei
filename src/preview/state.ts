// Explicit Preview runtime state factory — replaces top-level mutable globals with an injectable PreviewContext
import crypto from 'node:crypto';
import { CORE_ASSETS, DEFAULT_SYSTEM_FEEDS, KV_SNAPSHOT_VERSION, normalizeSystemFeeds } from '../shared/market/index.js';
import {
  createMemoryRateLimiter,
  getAdminEmails,
  getPrimaryAdminEmail,
  getConfiguredAdminPassword as getSharedAdminPassword,
  hashPassword
} from '../shared/security/index.js';
import { createFetchJson, createExchangeSources } from '../shared/providers/index.js';
import { emptySparksSnapshot } from '../shared/sparks/index.js';
import {
  resolvePreviewPaths,
  loadPricesCacheFromDisk,
  loadSparksCacheFromDisk,
  loadIntradayHistoryFromDisk,
  loadAuthSessionFromDisk
} from './storage/local-store.ts';
import type { PreviewContext, StoredUser, SystemFeed } from './types.ts';

export interface CreatePreviewContextOptions {
  rootDir: string;
  dataDir?: string;
  env?: Record<string, string | undefined>;
  loadDiskCaches?: boolean;
}

export async function createPreviewContext(opts: CreatePreviewContextOptions): Promise<PreviewContext> {
  const env = opts.env ?? process.env;
  const loadDiskCaches = opts.loadDiskCaches !== false;
  const paths = resolvePreviewPaths(opts.rootDir, opts.dataDir);

  const authSecret =
    env.AUTH_SECRET && env.AUTH_SECRET.trim().length >= 16
      ? env.AUTH_SECRET.trim()
      : crypto.randomBytes(32).toString('hex');

  const priceFreshnessSec = Math.min(90, Math.max(15, Number(env.INLINE_REFRESH_S || 60)));
  const snapshotStaleSec = Math.max(180, Number(env.PRICE_STALE_S || 360));

  const fetchJSON = createFetchJson({
    defaultHeaders: {
      accept: 'application/json',
      'user-agent': 'Darayi/1.0 (personal portfolio app)'
    },
    defaultTimeoutSec: 7
  });

  const exchangeSources: Record<string, any> = createExchangeSources({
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

  const initialAdminPass = getSharedAdminPassword(env);
  const initialAdminPassHash = initialAdminPass ? await hashPassword(initialAdminPass, env) : '';
  const configuredAdminList = getAdminEmails(env);
  const primaryAdminEmail = getPrimaryAdminEmail(env);

  const systemUsers: StoredUser[] = [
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
    {
      id: 'u_2',
      name: 'امیرحسین رضایی',
      email: 'demo-user-1@example.test',
      role: 'user',
      status: 'active',
      registeredAt: '1403/06/10',
      holdingsCount: 12,
      alertsCount: 3,
      lastLogin: '۲ ساعت قبل',
      passwordHash: ''
    },
    {
      id: 'u_3',
      name: 'سارا تهرانی',
      email: 'demo-user-2@example.test',
      role: 'user',
      status: 'active',
      registeredAt: '1403/08/22',
      holdingsCount: 5,
      alertsCount: 2,
      lastLogin: 'دیروز',
      passwordHash: ''
    },
    {
      id: 'u_4',
      name: 'رضا کریمی',
      email: 'demo-user-3@example.test',
      role: 'user',
      status: 'active',
      registeredAt: '1403/09/04',
      holdingsCount: 28,
      alertsCount: 7,
      lastLogin: '۳ روز قبل',
      passwordHash: ''
    },
    {
      id: 'u_5',
      name: 'مهدی زرگر',
      email: 'demo-user-4@example.test',
      role: 'user',
      status: 'active',
      registeredAt: '1403/10/12',
      holdingsCount: 8,
      alertsCount: 1,
      lastLogin: '۱ هفته قبل',
      passwordHash: ''
    }
  ];

  const cachedPrices = loadDiskCaches
    ? loadPricesCacheFromDisk(paths.cacheFile)
    : {
        version: KV_SNAPSHOT_VERSION,
        snapshotId: null,
        snapshotSeq: 0,
        updatedAt: 0,
        checkedAt: 0,
        items: {},
        feeds: {}
      };

  const cachedSparks = loadDiskCaches ? loadSparksCacheFromDisk(paths.cacheSparksFile) : emptySparksSnapshot();
  const domesticIntradayTicks = loadDiskCaches
    ? loadIntradayHistoryFromDisk(paths.intradayHistoryFile)
    : new Map();

  const ctx: PreviewContext = {
    paths,
    config: {
      env,
      authSecret,
      priceFreshnessSec,
      snapshotStaleSec
    },
    rateLimiter: createMemoryRateLimiter(5000),
    assets: { ...CORE_ASSETS },
    fetchJSON,
    exchangeSources,

    cachedPrices,
    cachedSparks,
    lastFetchTime: 0,
    isFetching: false,
    sparksCacheEpoch: 0,
    isWarmingSparks: false,
    sparkBackfillCooldownUntil: new Map(),

    domesticIntradayTicks,
    lastIntradayDiskFlush: 0,
    domesticPrevCloseCache: null,
    domesticPrevCloseTime: 0,
    cachedRatesArchiveText: '',
    cachedRatesArchiveTime: 0,
    archiveFetchPromise: null,
    historyMemCache: new Map(),
    dailyArchiveMemCache: new Map(),

    dynamicCryptoIconsCache: null,
    dynamicCryptoIconsTime: 0,
    dynamicCryptoIconsJob: null,

    cachedHtmlMeta: null,

    systemFeeds: normalizeSystemFeeds(DEFAULT_SYSTEM_FEEDS.map((f) => ({ ...f }))) as SystemFeed[],
    systemUsers,
    claimedPrimaryAdminEmail: '',
    userStore: {},
    pendingOtps: {},
    pendingResets: {},
    activeSessions: new Map(),
    revokedSessions: new Set(),
    broadcastMessage: '',
    systemAuditLogs: [
      { id: 1, time: 'هم‌اکنون', type: 'info', msg: 'فیدهای REST صرافی‌های رمزارز در چرخه بروزرسانی زمان‌بندی‌شده فعال هستند (بدون WebSocket).' },
      { id: 2, time: '۲ دقیقه قبل', type: 'success', msg: 'فید قیمت‌های داخلی (طلا و ارز) بدون خطا به‌روز شد.' },
      { id: 3, time: '۱۰ دقیقه قبل', type: 'auth', msg: 'بررسی امنیتی نشست‌ها و توکن‌های احراز هویت انجام شد.' },
      { id: 4, time: '۳۵ دقیقه قبل', type: 'system', msg: 'بررسی سلامت کش قیمت‌ها و ارتباط با دیتابیس با موفقیت انجام شد.' }
    ],
    previewTransferBackups: {},
    systemSettings: {
      maintenance: false,
      baseCurrency: 'toman',
      pollIntervalSec: 15,
      defaultFeePct: 0.1,
      allowNewRegistrations: true
    }
  };

  if (loadDiskCaches) {
    loadAuthSessionFromDisk(ctx);
  }

  return ctx;
}
