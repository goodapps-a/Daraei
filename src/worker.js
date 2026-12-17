// دارایی من — Cloudflare Worker thin entrypoint
// Modules live under ./worker/* and shared domain logic lives under ./shared/*
import { handleFetch } from './worker/routes/index.js';
import { handleScheduled } from './worker/cron/scheduled.js';
import { resetSnapshotsState } from './worker/market/snapshots.js';
import { resetRefreshState } from './worker/market/refresh.js';
import { resetD1HistoryState } from './worker/market/d1-history.js';
import { resetHistoryState } from './worker/market/history.js';
import { resetDynamicIconsState } from './worker/services/icons.js';
import { resetRateLimitState } from './worker/db/rate-limit.js';
import { resetAlertsState } from './worker/services/alerts.js';
import { resetUserDataState, ageUserDataCacheForTests } from './worker/services/user-data.js';
import { resetSessionState } from './worker/auth/session.js';
import { resetOAuthState } from './worker/auth/oauth.js';
import { resetSettingsState } from './worker/services/settings.js';
import { resetMigrationState } from './worker/db/migrations.js';
import { resetSparksBuilderState } from './worker/market/sparks.js';
import { resetRollupState } from './worker/market/history-rollup.js';

export { PriceCoordinator } from './worker/coordinator/price-coordinator.js';
export {
  ASSETS,
  getPriceFreshnessS,
  getSnapshotStaleS,
  writePricesKvSnapshot,
  writeSparksKvSnapshot,
  getPrices,
  publicPrices,
  getSparks,
  publicSparks,
  recordD1DomesticHistory
} from './worker/market/snapshots.js';
export { CRYPTO_ICONS } from './worker/services/icons.js';
export { refreshPrices, domesticTime } from './worker/market/refresh.js';
export { history, buildAndPersistServerHistoryBundle, HISTORY_BUNDLE_KEY } from './worker/market/history.js';
export { rollupAndPrunePriceHistory, runHourlyIncrementalRollup } from './worker/market/history-rollup.js';
export { upsertD1HistoricalPoint, markSparksDirtySince } from './worker/market/d1-history.js';
export { buildAndPersistServerSparks, planD1SparkHydration } from './worker/market/sparks.js';
export { loadData, saveData, transferUserAssetsSafely } from './worker/services/user-data.js';
export { checkAlerts } from './worker/services/alerts.js';
export { rateLimit } from './worker/db/rate-limit.js';
export { sendMail } from './worker/services/mail.js';
export { ensureDatabaseMigrations, getDatabaseMigrationStatus } from './worker/db/migrations.js';
export { getKvMetrics, resetKvMetrics } from './worker/services/settings.js';
export { runCron, refreshMeta } from './worker/cron/scheduled.js';
export {
  cleanData,
  validateTransactions,
  isSafePublicUrl,
  hashPassword,
  verifyPassword,
  normCode,
  getAdminEmails,
  getPrimaryAdminEmail,
  isEmailAdmin,
  getAdminSecret
} from './shared/security/index.js';
export { parseBonbastPayload } from './shared/providers/index.js';

function getBundleAssets() {
  return {
    appHtml: typeof APP_HTML === 'string' ? APP_HTML : undefined,
    appScriptHashes: typeof APP_SCRIPT_HASHES !== 'undefined' ? APP_SCRIPT_HASHES : undefined,
    coinSplashJs: typeof COIN_SPLASH_JS === 'string' ? COIN_SPLASH_JS : undefined,
    coinFacePng: typeof COIN_FACE_PNG === 'string' ? COIN_FACE_PNG : undefined,
    flagSvgs: typeof FLAG_SVGS === 'object' && FLAG_SVGS ? FLAG_SVGS : undefined
  };
}

export function __resetWorkerStateForTests() {
  resetSnapshotsState();
  resetRefreshState();
  resetD1HistoryState();
  resetHistoryState();
  resetDynamicIconsState();
  resetRateLimitState();
  resetAlertsState();
  resetUserDataState();
  resetSessionState();
  resetOAuthState();
  resetSettingsState();
  resetMigrationState();
  resetSparksBuilderState();
  resetRollupState();
}

export function __ageUserDataCacheForTests(email, ageMs = 60000) {
  return ageUserDataCacheForTests(email, ageMs);
}

export default {
  async fetch(req, env, ctx) {
    return handleFetch(req, env, ctx, getBundleAssets());
  },
  scheduled(event, env, ctx) {
    handleScheduled(event, env, ctx);
  }
};
