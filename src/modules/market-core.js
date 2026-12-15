// Backward-compatible re-export barrel for Darayi Market Core
// Canonical shared modules now live under src/shared/{market,history,icons,sparks,providers}/
export {
  NERKHARA_MAP,
  BONBAST_MAP,
  preservePricePrecision,
  DOMESTIC_META,
  ALL_DOMESTIC_IDS,
  D1_HISTORY_ASSET_IDS,
  KV_SNAPSHOT_KEY,
  KV_SNAPSHOT_VERSION,
  parseUtcTimestamp,
  isTehranMarketOpen,
  getStaleThresholdSec,
  isPriceItemStale,
  CHART_RANGES,
  CHART_KLINE_CONFIG,
  pruneStaleCryptoItems,
  setBoundedMapEntry
} from '../shared/market/index.js';

export { parseBonbastPayload } from '../shared/providers/bonbast.js';

export {
  normalizeCandleOpenTimeSec,
  parseBinanceKlineEntry,
  filterPointsStrictlyInRange,
  computeRangeChangePct,
  resolveHistoryResolution,
  resolveHistoryDataStatus,
  buildHistoryMetadata,
  filterIsolatedHistorySpikes,
  splitHistoryGapSegments,
  normalizeHistorySourceTag,
  isLivePointCompatibleWithChart,
  selectConsistentIntradaySeries,
  isArchiveAnchorCompatible,
  resampleHistoryPointsForRange,
  hasSufficientRangeCoverage,
  STOREFRONT_HISTORY_TTL_SEC,
  getStorefrontHistoryTtlSec
} from '../shared/history/series.js';

export {
  normalizeCryptoIconName,
  resolveCryptoIconByAssetId
} from '../shared/icons/resolver.js';

export {
  SPARKS_SNAPSHOT_KEY,
  SPARKS_SNAPSHOT_VERSION,
  SPARK_MAX_POINTS,
  SPARK_WINDOW_SEC,
  downsampleSparkPoints,
  hasSparkSeriesGap,
  mergeRollingSparkPoints,
  emptySparksSnapshot,
  normalizeSparksSnapshotMeta
} from '../shared/sparks/normalize.js';
