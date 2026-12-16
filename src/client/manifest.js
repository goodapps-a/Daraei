// Declarative manifest of modular frontend stylesheets and Vanilla JS modules.
// Modules are listed in strict topological initialization order.

export const CLIENT_STYLE_MARKER = '/* @CLIENT_STYLES */';
export const CLIENT_APP_MARKER = '/* @CLIENT_APP_BUNDLE */';
export const CLIENT_SPLASH_MARKER = '/* @CLIENT_COIN_SPLASH */';

export const CLIENT_STYLE_FILES = [
  {
    id: 'styles/tokens-base',
    path: 'src/client/styles/tokens-base.css',
    responsibility: 'CSS design tokens, resets, typography, and foundational layout primitives'
  },
  {
    id: 'styles/header-cards',
    path: 'src/client/styles/header-cards.css',
    responsibility: 'Topbar, connection status pill, price typography, and market cards'
  },
  {
    id: 'styles/portfolio-nav',
    path: 'src/client/styles/portfolio-nav.css',
    responsibility: 'Portfolio summary card, winners/losers strips, floating glass nav, icons, marquee'
  },
  {
    id: 'styles/charts-responsive',
    path: 'src/client/styles/charts-responsive.css',
    responsibility: 'Chart tooltip bubble, RTL alignment, form inputs, alert rows, responsive layout'
  },
  {
    id: 'styles/modals-forms',
    path: 'src/client/styles/modals-forms.css',
    responsibility: 'Modals, asset pickers, mobile detail/buy sheets, auth UI, broadcast banner'
  },
  {
    id: 'styles/admin-dashboard',
    path: 'src/client/styles/admin-dashboard.css',
    responsibility: 'Admin command center, responsive admin cards, unit picker, chart glow dot'
  },
  {
    id: 'styles/theme-dark',
    path: 'src/client/styles/theme-dark.css',
    responsibility: 'Dark mode matte carbon theme overrides and glassmorphic dark controls'
  }
];

export const CLIENT_APP_MODULES = [
  {
    id: 'core/dom-utils',
    path: 'src/client/core/dom-utils.js',
    responsibility: 'HTML escaping, badge colors, DOM query helpers, Persian normalization, asset sorting, seed catalog',
    depends: [],
    provides: [
      'escapeHtml',
      'getBadgeColors',
      'REAL_X_CRYPTOS_CLIENT',
      'SUN_SVG',
      'MOON_SVG',
      'normFa',
      'TOP_CURRENCIES_ORDER',
      'getAssetSortPriority',
      'sortAssetsStandard',
      'seed'
    ]
  },
  {
    id: 'core/state',
    path: 'src/client/core/state.js',
    responsibility: 'Asset store, user/guest state keys, persistence, sanitization, asset lookup, toast notifications',
    depends: ['core/dom-utils'],
    provides: [
      'assets',
      'PORTFOLIO_UNIT_IDS',
      'DEFAULT_FEATURED',
      'state',
      'sanitizeState',
      'isAdminUser',
      'saveLocalOnly',
      'persist',
      'asset',
      'toast'
    ]
  },
  {
    id: 'core/format',
    path: 'src/client/core/format.js',
    responsibility: 'Price/currency formatting, Tehran market hours & staleness, source labels, relative time, quality badge',
    depends: ['core/state'],
    provides: [
      'countDecimals',
      'formatEnPrice',
      'quoteUnit',
      'quote',
      'quoteText',
      'money',
      'moneyText',
      'quoteToman',
      'alertQuote',
      'isClientTehranMarketOpen',
      'getClientStaleThresholdSec',
      'isStale',
      'API_SOURCE_LABELS',
      'formatApiSourceName',
      'formatChartTooltipDateTime',
      'formatRelativeDate',
      'quality'
    ]
  },
  {
    id: 'charts/engine',
    path: 'src/client/charts/engine.js',
    responsibility: 'Sparkline SVG caching, source canonicalization, gap segmentation, SVG curve generation, interactive chart painting',
    depends: ['core/format'],
    provides: [
      'sparkSvgCache',
      'sparkSvgMeta',
      'normalizeClientSourceTag',
      'resolveChartCanonicalSource',
      'isDomesticMarketAsset',
      'buildCanonicalSparkMeta',
      'renderSparkFromPoints',
      'spark',
      'lineChart',
      'normalizeChartPoints',
      'getMissingLeftHistoryInfo',
      'chartGeometry',
      'getClientGapThresholdSec',
      'splitClientChartGapSegments',
      'smoothPath',
      'chartSVG',
      'paintChart'
    ]
  },
  {
    id: 'portfolio/ledger',
    path: 'src/client/portfolio/ledger.js',
    responsibility: 'Holdings ledger, cost/PnL calculations, valuation snapshots, portfolio unit conversion, portfolio history chart',
    depends: ['core/state', 'core/format', 'charts/engine'],
    provides: [
      'currentValue',
      'ledger',
      'safeLedger',
      'hasMissingPrice',
      'totalCost',
      'totalValue',
      'loadSnapshotsFor',
      'saveSnapshotsFor',
      'snapshot',
      'PORTFOLIO_UNIT_NAMES',
      'portfolioUnitInfo',
      'formatPortfolioMoney',
      'openPortfolioUnitModal',
      'computePortfolioHistoryPoints',
      'getPortfolioHistoryCached',
      'renderSnapshots',
      'renderPositions',
      'updateSummary'
    ]
  },
  {
    id: 'ui/status-alerts',
    path: 'src/client/ui/status-alerts.js',
    responsibility: 'Topbar connection status pill sizing/updates and client-side price alert evaluation',
    depends: ['core/state', 'core/format'],
    provides: [
      'fitStatusPillText',
      'updateTrust',
      'alertCurrent',
      'evaluateAlerts'
    ]
  },
  {
    id: 'icons/catalog',
    path: 'src/client/icons/catalog.js',
    responsibility: 'Offline local crypto icons, embedded SVG fiat flags (@LOCAL_ICONS), display titles, and asset icon rendering',
    depends: ['core/dom-utils', 'core/state'],
    provides: [
      'CRYPTO_SLUGS',
      'LOCAL_CRYPTO_PNG_LIST',
      'LOCAL_FLAG_CODES',
      'LOCAL_FLAG_SVGS',
      'CRYPTO_FULL_NAMES',
      'cleanDisplayName',
      'getCryptoFullName',
      'assetTitles',
      'getClientCryptoSymbolCounts',
      'getCryptoIcon',
      'cryptoCoinBadge',
      'hydrateLateCryptoIcons',
      'loadCryptoIconsOnce',
      'COUNTRY_FLAGS',
      'hasLocalFlagCode',
      'getFlagCountryCode',
      'getCountryFlag',
      'assetIcon'
    ]
  },
  {
    id: 'market/cards',
    path: 'src/client/market/cards.js',
    responsibility: 'Ticker items, market/featured cards, featured grid rendering, and progressive featured asset picker',
    depends: ['core/format', 'charts/engine', 'icons/catalog'],
    provides: [
      'ticker',
      'marketCard',
      'featCard',
      'renderFeatured',
      'PICKER_BATCH_SIZE',
      'pickerSearchKey',
      'renderFeaturedPickerRow',
      'featuredPicker'
    ]
  },
  {
    id: 'auth/sync',
    path: 'src/client/auth/sync.js',
    responsibility: 'Auth token storage, guest/account data merging, conflict resolution, remote sync, session checks',
    depends: ['core/state', 'portfolio/ledger', 'ui/status-alerts', 'market/cards'],
    provides: [
      'AUTH_TOKEN_KEY',
      'getStoredAuthToken',
      'setStoredAuthToken',
      'api',
      'dataSig',
      'hasMeaningfulData',
      'mergeAccountData',
      'switchAccountContext',
      'scheduleSync',
      'promptSyncChoice',
      'pushRemote',
      'ACCOUNT_POLL_INTERVAL_MS',
      'ACCOUNT_RESUME_MIN_GAP_MS',
      'shouldPollRemoteOnResume',
      'clearAccountPollTimer',
      'scheduleNextAccountPoll',
      'pollRemote',
      'applyRemote',
      'afterLogin',
      'checkSession'
    ]
  },
  {
    id: 'auth/modals',
    path: 'src/client/auth/modals.js',
    responsibility: 'Email/password/OTP/Google OAuth modals, forgot/reset password flows, and profile/account management modal',
    depends: ['core/state', 'auth/sync'],
    provides: [
      'authWire',
      'authCall',
      'authModal',
      'handleGoogleSignIn',
      'authForgot',
      'authOtp',
      'authNewPass',
      'loginForm'
    ]
  },
  {
    id: 'market/prices',
    path: 'src/client/market/prices.js',
    responsibility: 'Persian coin naming, price snapshot caching, /api/prices loading, live DOM price painting',
    depends: ['core/state', 'core/format', 'portfolio/ledger', 'ui/status-alerts', 'icons/catalog'],
    provides: [
      'FA_COIN',
      'FA_LET',
      'PRICE_CACHE',
      'softRender',
      'applyPrices',
      'savePriceCache',
      'loadPriceCache',
      'PRICE_CRON_INTERVAL_S',
      'computePollJitterMs',
      'computeNextPricePollDelayMs',
      'shouldFetchPricesOnResume',
      'isClientActiveForNetwork',
      'clearSparksRetryTimer',
      'clearPricePollTimer',
      'scheduleNextPricePoll',
      'onPriceFetchSuccess',
      'onPriceFetchFailure',
      'isConnectionFreshForSmartRefresh',
      'loadPrices',
      'syncCrypto',
      'paintLivePrices'
    ]
  },
  {
    id: 'charts/history',
    path: 'src/client/charts/history.js',
    responsibility: 'Client history validation, detail chart rendering, /api/sparks hydration, and icon/spark prefetching',
    depends: ['core/format', 'charts/engine', 'icons/catalog', 'market/prices'],
    provides: [
      'CLIENT_RANGES',
      'validateDomesticArchivePoints',
      'validateClientHistory',
      'RESOLUTION_LABELS',
      'DATA_STATUS_LABELS',
      'formatChartResolutionLabel',
      'renderDetailSourceMeta',
      'loadChart',
      'formatAxisTime',
      'drawDetail',
      'getHistory',
      'withCurrent',
      'hasMissingVisibleSparks',
      'applyServerSparks',
      'scheduleSparksRetry',
      'loadSparks',
      'prefetchUpcomingAssets',
      'hydrateSparks'
    ]
  },
  {
    id: 'views/home-converter',
    path: 'src/client/views/home-converter.js',
    responsibility: 'Hero font fitting, Jalali calendar utilities, Home view rendering, and interactive currency/asset converter',
    depends: ['core/format', 'icons/catalog', 'market/cards', 'charts/history'],
    provides: [
      'fitHero',
      'JALALI_MONTHS',
      'gregorianToJalali',
      'jalaliToGregorian',
      'parseIsoToJalali',
      'jalaliToIso',
      'formatShamsiDate',
      'renderHome',
      'convDisplayName',
      'convAssetData',
      'updateConverterButtonsUI',
      'openConverterAssetModal',
      'calculateConversion'
    ]
  },
  {
    id: 'views/market-portfolio',
    path: 'src/client/views/market-portfolio.js',
    responsibility: 'Market grid/list pagination, watchlist, portfolio allocation, market movers, alerts preview, and portfolio view',
    depends: ['portfolio/ledger', 'icons/catalog', 'market/cards', 'charts/history', 'views/home-converter'],
    provides: [
      'marketListRow',
      'checkMarketAutoLoad',
      'loadMoreMarket',
      'renderMarket',
      'renderWatch',
      'renderAllocation',
      'renderMarketMovers',
      'renderAlertsPreview',
      'renderPortfolio'
    ]
  },
  {
    id: 'admin/panel',
    path: 'src/client/admin/panel.js',
    responsibility: 'Admin dashboard tabs (overview, feeds, users, broadcasts, settings) and system broadcast banner',
    depends: ['core/state', 'core/format', 'auth/sync', 'market/prices'],
    provides: [
      'renderAdmin',
      'updateBroadcastBanner'
    ]
  },
  {
    id: 'ui/navigation-modals',
    path: 'src/client/ui/navigation-modals.js',
    responsibility: 'Top-level renderAll, page routing, modal lifecycle, drag-to-scroll, asset picker, buy/alert/detail modals, watchlist toggle',
    depends: ['views/home-converter', 'views/market-portfolio', 'admin/panel', 'auth/modals'],
    provides: [
      'renderAll',
      'ensureBackGuard',
      'goto',
      'openModal',
      'setupDragToScroll',
      'assetPicker',
      'wireAssetPicker',
      'buyForm',
      'groupedValue',
      'wireGroupedInputs',
      'parseValue',
      'alertForm',
      'safeColor',
      'safeImgUrl',
      'detail',
      'updateDetailWatchBtn',
      'setupFeaturedDrag',
      'toggleWatch'
    ]
  },
  {
    id: 'app/bootstrap',
    path: 'src/client/app/bootstrap.js',
    responsibility: 'Global event listeners, privacy/theme/backup controls, splash callback, initial data boot, refresh timers, back guard, pull-to-refresh',
    depends: ['ui/navigation-modals', 'charts/history', 'auth/sync', 'market/prices'],
    provides: [
      'download',
      'updatePrivacyUI',
      'togglePrivacy',
      'expandHomeStatus',
      'triggerServerStatusIntro'
    ]
  }
];

export const CLIENT_SPLASH_MODULE = {
  id: 'splash/coin-splash',
  path: 'src/client/splash/coin-splash.js',
  responsibility: 'Self-contained raw WebGL 3D CoinSplash intro animation'
};
