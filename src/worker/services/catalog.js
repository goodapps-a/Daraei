// پل اتصال Worker به سرویس مرکزی مشترک کاتالوگ (بدون تکرار منطق)
import {
  HttpError as CatalogHttpError,
  ensureCatalogSeeded as sharedEnsureCatalogSeeded,
  migrateLegacySystemFeedsToApiSources as sharedMigrateLegacy,
  syncApiSourcesToLegacyFeeds as sharedSyncLegacy,
  listApiSources as sharedListApiSources,
  getApiSourceRaw as sharedGetApiSourceRaw,
  createApiSource as sharedCreateApiSource,
  updateApiSource as sharedUpdateApiSource,
  toggleApiSource as sharedToggleApiSource,
  moveApiSourcePriority as sharedMoveApiSourcePriority,
  deleteApiSource as sharedDeleteApiSource,
  testApiSourceConnection as sharedTestApiSourceConnection,
  listCategoriesWithCounts as sharedListCategoriesWithCounts,
  listCatalogAssets as sharedListCatalogAssets,
  updateCatalogAsset as sharedUpdateCatalogAsset,
  upsertAssetMapping as sharedUpsertAssetMapping,
  removeAssetMapping as sharedRemoveAssetMapping,
  bulkAssignAssetSource as sharedBulkAssignAssetSource,
  bulkSetAssetsPublic as sharedBulkSetAssetsPublic,
  listPublicPricedCatalogAssets as sharedListPublicPricedCatalogAssets,
  annotateSourcesWithPool,
  getCatalogSummary as sharedGetCatalogSummary,
  syncTablooCatalogAndPrices as sharedSyncTabloo,
  getImportStatusSummary as sharedGetImportStatusSummary,
  startOrResumeTablooImport as sharedStartOrResumeTablooImport,
  advanceTablooHistoryImportCron as sharedAdvanceTablooHistoryImportCron,
  pauseTablooImport as sharedPauseTablooImport,
  retryFailedTablooImport as sharedRetryFailedTablooImport,
  getActiveSourceHistoryDaily as sharedGetActiveSourceHistoryDaily
} from '../../shared/catalog/service.js';
import { getSystemFeeds, saveSystemFeeds } from './settings.js';
import { resolveHistoryAndOpsDbs } from '../db/market-history-store.js';
import { HttpError } from '../http.js';

function withWorkerEnv(env) {
  if (!env) return env;
  const hasLegacy = Boolean(env.__CATALOG_LEGACY_FEEDS_ADAPTER);
  const hasHist = Boolean(env.__CATALOG_HISTORY_DB);
  if (hasLegacy && hasHist) return env;
  const { historyDb } = resolveHistoryAndOpsDbs(env);
  return {
    ...env,
    ...(hasLegacy ? {} : { __CATALOG_LEGACY_FEEDS_ADAPTER: { getSystemFeeds, saveSystemFeeds } }),
    ...(hasHist ? {} : { __CATALOG_HISTORY_DB: historyDb })
  };
}

function wrap(fn) {
  return async (env, ...args) => {
    try {
      return await fn(withWorkerEnv(env), ...args);
    } catch (err) {
      if (err instanceof CatalogHttpError) throw new HttpError(err.status, err.message);
      throw err;
    }
  };
}

export const ensureCatalogSeeded = wrap(sharedEnsureCatalogSeeded);
export const migrateLegacySystemFeedsToApiSources = wrap(sharedMigrateLegacy);
export const syncApiSourcesToLegacyFeeds = wrap(sharedSyncLegacy);
export const listApiSources = wrap(sharedListApiSources);
export const getApiSourceRaw = wrap(sharedGetApiSourceRaw);
export const createApiSource = wrap(sharedCreateApiSource);
export const updateApiSource = wrap(sharedUpdateApiSource);
export const toggleApiSource = wrap(sharedToggleApiSource);
export const moveApiSourcePriority = wrap(sharedMoveApiSourcePriority);
export const deleteApiSource = wrap(sharedDeleteApiSource);
export const testApiSourceConnection = wrap(sharedTestApiSourceConnection);
export const listCategoriesWithCounts = wrap(sharedListCategoriesWithCounts);
export const listCatalogAssets = wrap(sharedListCatalogAssets);
export const updateCatalogAsset = wrap(sharedUpdateCatalogAsset);
export const upsertAssetMapping = wrap(sharedUpsertAssetMapping);
export const removeAssetMapping = wrap(sharedRemoveAssetMapping);
export const bulkAssignAssetSource = wrap(sharedBulkAssignAssetSource);
export const bulkSetAssetsPublic = wrap(sharedBulkSetAssetsPublic);
export const listPublicPricedCatalogAssets = wrap(sharedListPublicPricedCatalogAssets);
export { annotateSourcesWithPool };
export const getCatalogSummary = wrap(sharedGetCatalogSummary);
export const syncTablooCatalogAndPrices = wrap(sharedSyncTabloo);
export const getImportStatusSummary = wrap(sharedGetImportStatusSummary);
export const startOrResumeTablooImport = wrap(sharedStartOrResumeTablooImport);
export const advanceTablooHistoryImportCron = wrap(sharedAdvanceTablooHistoryImportCron);
export const pauseTablooImport = wrap(sharedPauseTablooImport);
export const retryFailedTablooImport = wrap(sharedRetryFailedTablooImport);
export const getActiveSourceHistoryDaily = wrap(sharedGetActiveSourceHistoryDaily);
