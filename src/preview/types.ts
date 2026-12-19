// Shared TypeScript contracts for the Express Preview server
export interface SystemFeed {
  id: string;
  name: string;
  url: string;
  type: 'crypto' | 'domestic' | 'tether' | 'websocket';
  status: 'active' | 'inactive';
  pingMs: number | null;
  reliability: string;
  priority: number;
  custom?: boolean;
  supported?: boolean;
  statusReason?: string | null;
}

export interface StoredUser {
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

export interface SessionRecord {
  sidHash: string;
  userId: string;
  email: string;
  name: string;
  role: 'admin' | 'user';
  isAdmin: boolean;
  expiresAt: number;
}

export interface AuditLogEntry {
  id: number;
  time: string;
  type: string;
  msg: string;
}

export interface SystemSettings {
  maintenance: boolean;
  baseCurrency: 'toman' | 'rial';
  pollIntervalSec: number;
  defaultFeePct: number;
  allowNewRegistrations: boolean;
}

export type DomesticTickPoint = [number, number] | [number, number, string];

export interface PreviewPaths {
  rootDir: string;
  dataDir: string;
  cacheFile: string;
  cacheSparksFile: string;
  intradayHistoryFile: string;
  authSessionFile: string;
}

export interface PreviewConfig {
  env: Record<string, string | undefined>;
  authSecret: string;
  priceFreshnessSec: number;
  snapshotStaleSec: number;
}

export interface PreviewContext {
  paths: PreviewPaths;
  config: PreviewConfig;
  rateLimiter: { check: (key: string, limit: number, windowSec: number) => { allowed: boolean } };
  assets: Record<string, string>;
  fetchJSON: (url: string, timeoutSec?: number) => Promise<any>;
  exchangeSources: Record<string, any>;

  // Market & sparkline snapshot state
  cachedPrices: any;
  cachedSparks: any;
  lastFetchTime: number;
  isFetching: boolean;
  sparksCacheEpoch: number;
  isWarmingSparks: boolean;
  sparkBackfillCooldownUntil: Map<string, number>;
  tetherWsMonitor?: any;

  // Intraday & archive history caches
  domesticIntradayTicks: Map<string, DomesticTickPoint[]>;
  lastIntradayDiskFlush: number;
  domesticPrevCloseCache: Record<string, number[]> | null;
  domesticPrevCloseTime: number;
  cachedRatesArchiveText: string;
  cachedRatesArchiveTime: number;
  archiveFetchPromise: Promise<string> | null;
  historyMemCache: Map<string, { at: number; data: any }>;
  dailyArchiveMemCache: Map<string, { at: number; im?: any; na?: any }>;

  // Dynamic crypto icons cache
  dynamicCryptoIconsCache: Record<string, string> | null;
  dynamicCryptoIconsTime: number;
  dynamicCryptoIconsJob: Promise<Record<string, string>> | null;

  // HTML CSP hash cache
  cachedHtmlMeta: { mtimeMs: number; html: string; hashes: string[] } | null;

  // Auth, users, admin, feeds & settings state
  systemFeeds: SystemFeed[];
  systemUsers: StoredUser[];
  claimedPrimaryAdminEmail: string;
  userStore: Record<string, any>;
  pendingOtps: Record<string, { codeHash: string; expires: number; attempts: number; name?: string; passwordHash?: string }>;
  pendingResets: Record<string, { tokenHash: string; expires: number }>;
  activeSessions: Map<string, SessionRecord>;
  revokedSessions: Set<string>;
  broadcastMessage: string;
  systemAuditLogs: AuditLogEntry[];
  previewTransferBackups: Record<string, any>;
  systemSettings: SystemSettings;
}
