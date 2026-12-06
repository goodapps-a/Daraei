// دارایی من (Darayi) — Cloudflare Worker (API + Cron + Static PWA)
// اصلاح‌شده و بهینه‌سازی‌شده برای پلن رایگان کلادفلر و رفع تمام باگ‌های دریافت قیمت
/*
 * ============================================================================
 * جدول متغیرهای حافظهٔ Isolate (In-Memory State) و منبع حقیقت (Source of Truth)
 * ============================================================================
 * | متغیر حافظه                   | منبع حقیقت (D1 / KV / Cache)      | TTL حافظه   | توضیح و رفتار در محیط چند-Isolate                     |
 * |-------------------------------|-----------------------------------|-------------|-------------------------------------------------------|
 * | inMemoryPrices                | DO Coordinator / KV / Cache API   | ~60s        | کش لحظه‌ای Isolate؛ انقضای ۶۰ ثانیه‌ای و جلوگیری از بازنویسی با داده قدیمی|
 * | inMemoryDynamicIcons          | KV (crypto_icons_v4)              | 12h (43200s)| نقشهٔ آیکون رمزارزها؛ خواندن تنبل با قفل Job همزمان    |
 * | inMemoryBroadcast             | D1 (kv: 'broadcast')              | 1h (3600s)  | پیام عمومی بالای برنامه                               |
 * | inMemoryAdminStats            | D1 (users / alerts / user_data)   | 60s         | آمار کلی پنل مدیریت                                   |
 * | inMemoryAdminSettings         | D1 (kv: 'admin_settings')         | 5m (300s)   | تنظیمات کلان سامانه                                   |
 * | inMemorySuspendedUsers        | D1 (kv: 'suspended_users')        | <= 60s      | لیست کاربران مسدود؛ اعمال حداکثر تا ۶۰ ثانیه          |
 * | sessionUserCache (Map)        | D1 (sessions JOIN users)          | <= 60s      | کش نشست‌های معتبر برای کاهش Read دیتابیس D1           |
 * | revokedSessionsCache (Map)    | D1 (DELETE FROM sessions)         | 60s (حداکثر)| نشست‌های باطل‌شدهٔ اخیر با پاکسازی خودکار (سقف ۱۰۰۰)  |
 * | userDataCache (Map)           | D1 (user_data + alerts)           | 15m (900s)  | کش سبد و هشدارهای کاربر؛ ابطال فوری روی PUT/DELETE    |
 * | inMemoryRateLimits (Map)      | D1 (rate_limits)                  | پنجرهٔ محدود| لایهٔ اول ضداسپم؛ مسیرهای حساس با persistDb=true در D1|
 * | historyMemCache (Map)         | D1 (price_history_v2) + Archive   | 60s–900s    | کش پاسخ نمودارها در حافظه و Cloudflare Cache API      |
 * | lastD1RecordedMap (Map)       | D1 (price_history_v2)             | طول عمر ورکر| آخرین نقطهٔ ثبت‌شدهٔ هر دارایی داخلی برای حذف Read اضافه|
 * | hasActiveAlertsCache          | D1 (alerts WHERE triggered_at NULL)| 30m (1800s) | جلوگیری از اسکن جدول هشدارها در صورت نبود هشدار فعال  |
 * ============================================================================
 */
import { NERKHARA_MAP, BONBAST_MAP, parseBonbastPayload, preservePricePrecision, DOMESTIC_META, ALL_DOMESTIC_IDS, D1_HISTORY_ASSET_IDS, KV_SNAPSHOT_KEY, KV_SNAPSHOT_VERSION, SPARKS_SNAPSHOT_KEY, SPARKS_SNAPSHOT_VERSION, SPARK_MAX_POINTS, SPARK_WINDOW_SEC, downsampleSparkPoints, mergeRollingSparkPoints, emptySparksSnapshot, normalizeSparksSnapshotMeta, normalizeHistorySourceTag, selectConsistentIntradaySeries, isArchiveAnchorCompatible, isLivePointCompatibleWithChart, parseUtcTimestamp, isTehranMarketOpen, getStaleThresholdSec, isPriceItemStale, normalizeCandleOpenTimeSec, parseBinanceKlineEntry, buildHistoryMetadata, resolveCryptoIconByAssetId, filterIsolatedHistorySpikes, pruneStaleCryptoItems, setBoundedMapEntry } from './modules/market-core.js';
import { enc, SEC_HEADERS, PROD_CSP, buildHtmlCsp, b64u, b64uDec, teq, sha256, sha256Hex, hmacB64u, isValidAndroidPackageName, parseAndroidCertFingerprints, buildAndroidAssetLinks, isValidAppExchangeCode, createSignedOAuthState, verifySignedOAuthState, encryptAppExchangeToken, decryptAppExchangeToken, createMemoryRateLimiter, cleanEmail, isEmail, okPass, normCode, getAdminEmails, getPrimaryAdminEmail, isEmailAdmin, getConfiguredAdminPassword, getAdminSecret, PBKDF2_DEFAULT, iterOf, pbkdf2, parsePbkdf2Hash, hashPassword, verifyPassword, isSafePublicUrl, cleanData, validateTransactions } from './modules/security.js';
import { buildLocalCryptoIconsMap } from './modules/local-icons.js';
export { cleanData, validateTransactions, isSafePublicUrl, hashPassword, verifyPassword, normCode, getAdminEmails, getPrimaryAdminEmail, isEmailAdmin, parseBonbastPayload, getAdminSecret };

export const ASSETS = {
  usd: 'دلار آمریکا', eur: 'یورو', gbp: 'پوند انگلیس', aed: 'درهم امارات', try: 'لیر ترکیه', cad: 'دلار کانادا',
  gold18: 'طلای ۱۸ عیار', gold24: 'طلای ۲۴ عیار', coin: 'سکه امامی', halfcoin: 'نیم‌سکه', gram: 'طلای آب‌شده',
  btc: 'بیت‌کوین', eth: 'اتریوم', usdt: 'تتر', sol: 'سولانا', bnb: 'بایننس کوین', xrp: 'ریپل',
  silver: 'نقره جهانی', sp500: 'شاخص S&P 500',
};
const LEGACY_COINCAP_ICONS = {
  btc: 'https://assets.coincap.io/assets/icons/btc@2x.png',
  eth: 'https://assets.coincap.io/assets/icons/eth@2x.png',
  usdt: 'https://assets.coincap.io/assets/icons/usdt@2x.png',
  sol: 'https://assets.coincap.io/assets/icons/sol@2x.png',
  bnb: 'https://assets.coincap.io/assets/icons/bnb@2x.png',
  xrp: 'https://assets.coincap.io/assets/icons/xrp@2x.png',
  doge: 'https://assets.coincap.io/assets/icons/doge@2x.png',
  ada: 'https://assets.coincap.io/assets/icons/ada@2x.png',
  trx: 'https://assets.coincap.io/assets/icons/trx@2x.png',
  avax: 'https://assets.coincap.io/assets/icons/avax@2x.png',
  link: 'https://assets.coincap.io/assets/icons/link@2x.png',
  sui: 'https://assets.coincap.io/assets/icons/sui@2x.png',
  ton: 'https://assets.coincap.io/assets/icons/ton@2x.png',
  shib: 'https://assets.coincap.io/assets/icons/shib@2x.png',
  dot: 'https://assets.coincap.io/assets/icons/dot@2x.png',
  near: 'https://assets.coincap.io/assets/icons/near@2x.png',
  pepe: 'https://assets.coincap.io/assets/icons/pepe@2x.png',
  ltc: 'https://assets.coincap.io/assets/icons/ltc@2x.png',
  matic: 'https://assets.coincap.io/assets/icons/matic@2x.png',
  pol: 'https://assets.coincap.io/assets/icons/matic@2x.png',
  uni: 'https://assets.coincap.io/assets/icons/uni@2x.png',
  atom: 'https://assets.coincap.io/assets/icons/atom@2x.png',
  xlm: 'https://assets.coincap.io/assets/icons/xlm@2x.png',
  bch: 'https://assets.coincap.io/assets/icons/bch@2x.png',
  etc: 'https://assets.coincap.io/assets/icons/etc@2x.png',
  fil: 'https://assets.coincap.io/assets/icons/fil@2x.png',
  arb: 'https://assets.coincap.io/assets/icons/arb@2x.png',
  op: 'https://assets.coincap.io/assets/icons/op@2x.png',
  apt: 'https://assets.coincap.io/assets/icons/apt@2x.png',
  inj: 'https://assets.coincap.io/assets/icons/inj@2x.png',
  render: 'https://assets.coincap.io/assets/icons/render@2x.png',
  rndr: 'https://assets.coincap.io/assets/icons/rndr@2x.png',
  kas: 'https://assets.coincap.io/assets/icons/kas@2x.png',
  tia: 'https://assets.coincap.io/assets/icons/tia@2x.png',
  fet: 'https://assets.coincap.io/assets/icons/fet@2x.png',
  algo: 'https://assets.coincap.io/assets/icons/algo@2x.png',
  stx: 'https://assets.coincap.io/assets/icons/stx@2x.png',
  vet: 'https://assets.coincap.io/assets/icons/vet@2x.png',
  icp: 'https://assets.coincap.io/assets/icons/icp@2x.png',
  ftm: 'https://assets.coincap.io/assets/icons/ftm@2x.png',
  dai: 'https://assets.coincap.io/assets/icons/dai@2x.png',
  usdc: 'https://assets.coincap.io/assets/icons/usdc@2x.png',
  fdusd: 'https://assets.coincap.io/assets/icons/fdusd@2x.png',
  wbtc: 'https://assets.coincap.io/assets/icons/wbtc@2x.png',
  floki: 'https://assets.coincap.io/assets/icons/floki@2x.png',
  bonk: 'https://assets.coincap.io/assets/icons/bonk@2x.png',
  wif: 'https://assets.coincap.io/assets/icons/wif@2x.png',
  not: 'https://assets.coincap.io/assets/icons/not@2x.png',
  ena: 'https://assets.coincap.io/assets/icons/ena@2x.png',
  sei: 'https://assets.coincap.io/assets/icons/sei@2x.png',
  jup: 'https://assets.coincap.io/assets/icons/jup@2x.png',
  ondo: 'https://assets.coincap.io/assets/icons/ondo@2x.png',
  pendle: 'https://assets.coincap.io/assets/icons/pendle@2x.png',
  bgb: 'https://assets.coincap.io/assets/icons/bgb@2x.png',
  hbar: 'https://assets.coincap.io/assets/icons/hbar@2x.png',
  cro: 'https://assets.coincap.io/assets/icons/cro@2x.png',
  mkr: 'https://assets.coincap.io/assets/icons/mkr@2x.png',
  aave: 'https://assets.coincap.io/assets/icons/aave@2x.png',
  tao: 'https://assets.coincap.io/assets/icons/tao@2x.png',
  sand: 'https://assets.coincap.io/assets/icons/sand@2x.png',
  mana: 'https://assets.coincap.io/assets/icons/mana@2x.png',
  cake: 'https://assets.coincap.io/assets/icons/cake@2x.png',
  gala: 'https://assets.coincap.io/assets/icons/gala@2x.png',
  chz: 'https://assets.coincap.io/assets/icons/chz@2x.png',
  axs: 'https://assets.coincap.io/assets/icons/axs@2x.png',
  eos: 'https://assets.coincap.io/assets/icons/eos@2x.png',
  xtz: 'https://assets.coincap.io/assets/icons/xtz@2x.png',
  egld: 'https://assets.coincap.io/assets/icons/egld@2x.png',
  qnt: 'https://assets.coincap.io/assets/icons/qnt@2x.png',
  flow: 'https://assets.coincap.io/assets/icons/flow@2x.png',
  neo: 'https://assets.coincap.io/assets/icons/neo@2x.png',
  iota: 'https://assets.coincap.io/assets/icons/iota@2x.png',
  mina: 'https://assets.coincap.io/assets/icons/mina@2x.png',
  crv: 'https://assets.coincap.io/assets/icons/crv@2x.png',
  snx: 'https://assets.coincap.io/assets/icons/snx@2x.png',
  enj: 'https://assets.coincap.io/assets/icons/enj@2x.png',
  bat: 'https://assets.coincap.io/assets/icons/bat@2x.png',
  comp: 'https://assets.coincap.io/assets/icons/comp@2x.png',
  '1inch': 'https://assets.coincap.io/assets/icons/1inch@2x.png',
  kava: 'https://assets.coincap.io/assets/icons/kava@2x.png',
  celo: 'https://assets.coincap.io/assets/icons/celo@2x.png',
  zil: 'https://assets.coincap.io/assets/icons/zil@2x.png',
  dydx: 'https://assets.coincap.io/assets/icons/dydx@2x.png',
  woo: 'https://assets.coincap.io/assets/icons/woo@2x.png',
  kcs: 'https://assets.coincap.io/assets/icons/kcs@2x.png',
  rsr: 'https://assets.coincap.io/assets/icons/rsr@2x.png',
  gtc: 'https://assets.coincap.io/assets/icons/gtc@2x.png',
  lsk: 'https://assets.coincap.io/assets/icons/lsk@2x.png',
};

const CURATED_CRYPTO_ICONS = {
  goat: 'https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/solana/assets/CzLSujWBLFsSjncfkh59rUFqvafWcY5tzedWJSuypump/logo.png',
  fartcoin: 'https://bin.bnbstatic.com/static/assets/logos/FARTCOIN.png',
  grass: 'https://bin.bnbstatic.com/static/assets/logos/GRASS.png',
  hype: 'https://bin.bnbstatic.com/static/assets/logos/HYPE.png',
  pengu: 'https://bin.bnbstatic.com/static/assets/logos/PENGU.png',
  moodeng: 'https://bin.bnbstatic.com/static/assets/logos/MOODENG.png',
  pnut: 'https://bin.bnbstatic.com/static/assets/logos/PNUT.png',
  neiro: 'https://bin.bnbstatic.com/static/assets/logos/NEIRO.png',
  neirocto: 'https://bin.bnbstatic.com/static/assets/logos/NEIRO.png',
  virtual: 'https://bin.bnbstatic.com/static/assets/logos/VIRTUAL.png',
  ai16z: 'https://bin.bnbstatic.com/static/assets/logos/AI16Z.png',
  popcat: 'https://bin.bnbstatic.com/static/assets/logos/POPCAT.png',
  brett: 'https://bin.bnbstatic.com/static/assets/logos/BRETT.png',
  trump: 'https://bin.bnbstatic.com/static/assets/logos/TRUMP.png',
  dogs: 'https://bin.bnbstatic.com/static/assets/logos/DOGS.png',
  hmstr: 'https://bin.bnbstatic.com/static/assets/logos/HMSTR.png',
  cats: 'https://bin.bnbstatic.com/static/assets/logos/CATS.png',
  wld: 'https://bin.bnbstatic.com/static/assets/logos/WLD.png',
  strk: 'https://bin.bnbstatic.com/static/assets/logos/STRK.png',
  morpho: 'https://bin.bnbstatic.com/static/assets/logos/MORPHO.png',
  ethfi: 'https://bin.bnbstatic.com/static/assets/logos/ETHFI.png',
  zk: 'https://bin.bnbstatic.com/static/assets/logos/ZK.png',
  w: 'https://bin.bnbstatic.com/static/assets/logos/W.png',
  jto: 'https://bin.bnbstatic.com/static/assets/logos/JTO.png',
  zro: 'https://bin.bnbstatic.com/static/assets/logos/ZRO.png',
  manta: 'https://bin.bnbstatic.com/static/assets/logos/MANTA.png',
  alt: 'https://bin.bnbstatic.com/static/assets/logos/ALT.png',
  pixel: 'https://bin.bnbstatic.com/static/assets/logos/PIXEL.png',
  portal: 'https://bin.bnbstatic.com/static/assets/logos/PORTAL.png',
  pyth: 'https://bin.bnbstatic.com/static/assets/logos/PYTH.png',
  core: 'https://bin.bnbstatic.com/static/assets/logos/CORE.png',
  beam: 'https://bin.bnbstatic.com/static/assets/logos/BEAM.png',
  jasmy: 'https://bin.bnbstatic.com/static/assets/logos/JASMY.png',
  om: 'https://bin.bnbstatic.com/static/assets/logos/OM.png',
  xmr: 'https://bin.bnbstatic.com/static/assets/logos/XMR.png',
  xdc: 'https://static.coinpaprika.com/coin/xdc-xdc-network/logo.png',
  bdx: 'https://static.coinpaprika.com/coin/bdx-beldex/logo.png',
  pump: 'https://bin.bnbstatic.com/static/assets/logos/PUMP.png',
  aster: 'https://bin.bnbstatic.com/static/assets/logos/ASTER.png',
  prom: 'https://bin.bnbstatic.com/static/assets/logos/PROM.png',
  sonic: 'https://cdn.arz.digital/cr-odin/img/assets/sonic/64x64.png',
  redstone: 'https://bin.bnbstatic.com/static/assets/logos/RED.png',
  ton: 'https://bin.bnbstatic.com/static/assets/logos/TON.png',
};

export const CRYPTO_ICONS = { ...LEGACY_COINCAP_ICONS, ...CURATED_CRYPTO_ICONS };

const DEFAULT_PRICE_FRESHNESS_S = 60;
const DEFAULT_SNAPSHOT_STALE_S = 360;
const PRICE_EDGE_CACHE_MAX_TTL_S = 15;
const COORDINATOR_READ_TTL_S = 5;
const PRICES_EDGE_CACHE_KEY = 'https://edge.darayi.local/api/prices';
const SPARKS_EDGE_CACHE_KEY = 'https://edge.darayi.local/api/sparks';
const SPARKS_EDGE_CACHE_MAX_TTL_S = 60;
const PRIORITY_SPARK_CRYPTO_IDS = ['btc', 'eth', 'sol', 'bnb', 'xrp', 'doge', 'ada', 'trx', 'avax', 'link', 'sui', 'ton', 'shib', 'dot', 'near', 'pepe', 'ltc', 'uni', 'atom', 'xlm', 'bch', 'arb', 'op', 'apt', 'inj', 'kas', 'tia', 'fet', 'xmr', 'usdc'];
let inMemoryPrices = null;
let inMemoryPricesTime = 0;
let inMemoryPricesLoadedAt = 0;
let inMemoryCoordinatorReadAt = 0;
let inMemoryRefreshFailureAt = 0;
let inMemorySparks = null;
let inMemorySparksLoadedAt = 0;
let inMemorySparksCoordReadAt = 0;
let lastSparksKvWriteTime = 0;
let lastSparksKvSig = '';
let inMemoryDynamicIcons = null;
let inMemoryDynamicIconsTime = 0;
let inMemoryDynamicIconsJob = null;
let inMemoryLastError = null;
let inMemoryLastErrorTime = 0;
let inMemoryBroadcast = null;
let inMemoryBroadcastTime = 0;
let inMemoryAdminStats = null;
let inMemoryAdminStatsTime = 0;
let inMemoryAdminSettings = null;
let inMemoryAdminSettingsTime = 0;
let lastCronCleanupTime = 0;
let inMemoryKvLoaded = false;
let inMemoryKvLoadedAt = 0;
let lastKvWriteTime = 0;
let domesticPrevCloseCache = null;
let domesticPrevCloseTime = 0;
const ADMIN_ROLE_CACHE_TTL_S = 30;
let inMemoryPrimaryAdminEmail = null;
let inMemoryPrimaryAdminLoaded = false;
let inMemorySecondaryAdmins = null;
let inMemorySecondaryAdminsTime = 0;
let adminRolesTableEnsured = false;
let appAuthCodesTableEnsured = false;
let schemaMigrationsEnsured = false;
const sessionUserCache = new Map();
const userDataCache = new Map();

const EXCLUDED_STABLES = new Set([
  'usdc','dai','fdusd','tusd','usdp','busd','pyusd','usdd','usds','usd1','usdg',
  'paxg','eurc','ustc','xaut','frax','usde','rlusd','lusd','gusd','crvusd',
  'fxusd','alusd','mim','bgt','usdn','usdx','ssv','susd','dola','deusd',
  'btcst','steth','wsteth','weeth','reth','cbeth','eeth','eurt','usdt0'
]);
const SKIP_BASES = new Set('USDT USDC FDUSD TUSD USDP BUSD DAI AEUR EUR GBP TRY BRL ARS UAH PLN RON CZK JPY MXN COP ZAR NGN RUB BIDR IDRT USD1 USDE XUSD USDS RLUSD CAD AUD CHF SAR QAR KWD OMR IQD AFN INR CNY'.split(' '));
const NON_CRYPTO = new Set(['usd', 'eur', 'gbp', 'aed', 'try', 'gold18', 'gold24', 'coin', 'halfcoin', 'gram', 'silver', 'sp500', 'usdt']);
const KL = { '1H': ['1m', 60], '1D': ['5m', 288], '3D': ['1h', 72], '1W': ['4h', 42], '1M': ['1d', 30], '1Y': ['1d', 365] };
const BINANCE = 'https://data-api.binance.vision/api/v3';

// کلیدهای نرخ‌سنج برای ارزها و مسکوکات داخلی
const NERKH = {
  usd: ['dollar'], eur: ['euro'], gbp: ['pound', 'gbp'], aed: ['aed'], try: ['lira', 'try'],
  gold18: ['gold'], gold24: ['gold24'], gram: ['mesghal'], coin: ['coin'], halfcoin: ['half'], usdt: ['tether']
};
const DOMESTIC_EXTRA = {
  cny: ['yuan', 'یوان چین', 'CNY', 'currency'], cad: ['cad', 'دلار کانادا', 'CAD', 'currency'],
  aud: ['aud', 'دلار استرالیا', 'AUD', 'currency'], chf: ['chf', 'فرانک سوئیس', 'CHF', 'currency'],
  sar: ['sar', 'ریال عربستان', 'SAR', 'currency'], qar: ['qar', 'ریال قطر', 'QAR', 'currency'],
  kwd: ['kwd', 'دینار کویت', 'KWD', 'currency'], omr: ['omr', 'ریال عمان', 'OMR', 'currency'],
  iqd: ['iqd', 'دینار عراق', 'IQD', 'currency'], afn: ['afn', 'افغانی', 'AFN', 'currency'],
  rub: ['rub', 'روبل روسیه', 'RUB', 'currency'], inr: ['inr', 'روپیه هند', 'INR', 'currency'],
  bahar: ['bahar', 'سکه بهار آزادی', 'Bahar', 'gold'], quartercoin: ['quarter', 'ربع‌سکه', 'Quarter', 'gold'],
  gramcoin: ['gram', 'سکهٔ گرمی', 'Gram', 'gold'], silver999: ['silver', 'نقرهٔ ۹۹۹ (هر گرم)', 'Silver', 'gold'],
};
const IRAN_MARKET_MAP = {
  usdt: ['USDT_IRR', 'تتر', 'USDT', 'crypto'],
  usd: ['USD_IRR_FREE', 'دلار آمریکا', 'USD', 'currency'],
  eur: ['EUR_IRR_FREE', 'یورو', 'EUR', 'currency'],
  gbp: ['GBP_IRR_FREE', 'پوند انگلیس', 'GBP', 'currency'],
  aed: ['AED_IRR_FREE', 'درهم امارات', 'AED', 'currency'],
  try: ['TRY_IRR_FREE', 'لیر ترکیه', 'TRY', 'currency'],
  cny: ['CNY_IRR_FREE', 'یوان چین', 'CNY', 'currency'],
  cad: ['CAD_IRR_FREE', 'دلار کانادا', 'CAD', 'currency'],
  aud: ['AUD_IRR_FREE', 'دلار استرالیا', 'AUD', 'currency'],
  chf: ['CHF_IRR_FREE', 'فرانک سوئیس', 'CHF', 'currency'],
  sar: ['SAR_IRR_FREE', 'ریال عربستان', 'SAR', 'currency'],
  qar: ['QAR_IRR_FREE', 'ریال قطر', 'QAR', 'currency'],
  kwd: ['KWD_IRR_FREE', 'دینار کویت', 'KWD', 'currency'],
  omr: ['OMR_IRR_FREE', 'ریال عمان', 'OMR', 'currency'],
  iqd: ['IQD_IRR_FREE', 'دینار عراق', 'IQD', 'currency'],
  afn: ['AFN_IRR_FREE', 'افغانی', 'AFN', 'currency'],
  rub: ['RUB_IRR_FREE', 'روبل روسیه', 'RUB', 'currency'],
  inr: ['INR_IRR_FREE', 'روپیه هند', 'INR', 'currency'],
  gold18: ['GOLD_18K_IRR', 'طلای ۱۸ عیار', 'Gold18', 'gold'],
  gold24: ['GOLD_24K_IRR', 'طلای ۲۴ عیار', 'Gold24', 'gold'],
  gram: ['GOLD_MESGHAL_IRR', 'مثقال طلا', 'Mesghal', 'gold'],
  coin: ['COIN_EMAMI_IRR', 'سکه امامی', 'Coin', 'gold'],
  bahar: ['COIN_BAHAR_IRR', 'سکه بهار آزادی', 'Bahar', 'gold'],
  halfcoin: ['COIN_HALF_IRR', 'نیم‌سکه', 'Half', 'gold'],
  quartercoin: ['COIN_QUARTER_IRR', 'ربع‌سکه', 'Quarter', 'gold'],
  gramcoin: ['COIN_GRAMI_IRR', 'سکه گرمی', 'Gram', 'gold'],
  silver999: ['SILVER_999_IRR', 'نقره ۹۹۹ (هر گرم)', 'Silver', 'gold']
};
for (const id of Object.keys(DOMESTIC_EXTRA)) NON_CRYPTO.add(id);
for (const id of Object.keys(IRAN_MARKET_MAP)) NON_CRYPTO.add(id);

const SESSION_S = 30 * 86400;
const APP_AUTH_CODE_TTL_S = 60;
const RANGES = { '1H': 3600, '1D': 86400, '3D': 259200, '1W': 604800, '1M': 2592000, '1Y': 31536000 };

const nowS = () => Math.floor(Date.now() / 1000);
const rand = (n = 32) => b64u(crypto.getRandomValues(new Uint8Array(n)));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const json = (o, status = 200, h = {}) => new Response(JSON.stringify(o), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store, no-cache, private, must-revalidate',
    ...SEC_HEADERS,
    ...h
  }
});
class HttpError extends Error { constructor(status, msg, extra = null) { super(msg); this.status = status; this.extra = extra; } }

const memRateLimiter = createMemoryRateLimiter(2000);
let rateLimitSchemaMode = 'standard'; // 'standard' | 'legacy_altered'

const REQUIRED_SCHEMA_COLUMNS = {
  users: ['id', 'email', 'name', 'google_sub', 'password_hash', 'created_at'],
  sessions: ['id_hash', 'user_id', 'expires_at', 'created_at'],
  otp_codes: ['email', 'purpose', 'code_hash', 'payload', 'expires_at', 'attempts', 'created_at'],
  oauth_states: ['state_hash', 'verifier', 'expires_at'],
  user_data: ['user_id', 'holdings', 'watch', 'featured', 'settings', 'updated_at'],
  alerts: ['id', 'user_id', 'asset_id', 'direction', 'price', 'triggered_at', 'attempts', 'created_at'],
  alert_units: ['alert_id', 'currency'],
  alert_delivery: ['alert_id', 'lease_until', 'retry_at'],
  alert_state: ['alert_id', 'version'],
  kv: ['k', 'v', 'updated_at'],
  price_history: ['asset_id', 't', 'price'],
  price_history_v2: ['asset_id', 't', 'price', 'src'],
  api_keys: ['key_hash', 'label', 'active', 'created_at'],
  rate_limits: ['k', 'count', 'reset_at'],
  mail_deliveries: ['delivery_id', 'status', 'updated_at'],
  admin_roles: ['user_id', 'email', 'role', 'granted_by', 'created_at'],
  schema_migrations: ['version', 'name', 'applied_at', 'status', 'details'],
  app_auth_codes: ['code_hash', 'user_id', 'session_id_hash', 'token_enc', 'expires_at', 'created_at', 'consumed_at']
};
const CURRENT_SCHEMA_FINGERPRINT = 'v6_18t_11i_72c';

async function getTableColumnsSet(env, tableName, errors = null) {
  if (!env || !env.DB || !/^[a-zA-Z0-9_]+$/.test(tableName)) return new Set();
  try {
    const res = await env.DB.prepare(`PRAGMA table_info(${tableName})`).all();
    return new Set((res?.results || []).map((c) => String(c.name || '').toLowerCase()).filter(Boolean));
  } catch (err) {
    if (Array.isArray(errors)) {
      errors.push(`pragma_${tableName}: ${String(err?.message || err)}`);
    }
    return new Set();
  }
}

async function ensureTableColumns(env, tableName, columnSpecs, errors = null) {
  const added = [];
  if (!env || !env.DB || !Array.isArray(columnSpecs) || !columnSpecs.length) return added;
  const cols = await getTableColumnsSet(env, tableName, errors);
  for (const [colName, colDef] of columnSpecs) {
    const lower = String(colName).toLowerCase();
    if (cols.size > 0 && cols.has(lower)) continue;
    try {
      await env.DB.prepare(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${colDef}`).run();
      added.push(`${tableName}.${colName}`);
      cols.add(lower);
    } catch (err) {
      const msg = String(err?.message || err);
      if (/duplicate column name/i.test(msg)) {
        cols.add(lower);
      } else if (Array.isArray(errors)) {
        errors.push(`alter_${tableName}_${colName}: ${msg}`);
      }
    }
  }
  return added;
}

async function executeRateLimitDbUpsert(env, key, resetAt, now) {
  const sqlStandard =
    'INSERT INTO rate_limits(k, count, reset_at) VALUES(?, 1, ?) ON CONFLICT(k) DO UPDATE SET count = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.count + 1 END, reset_at = CASE WHEN rate_limits.reset_at <= ? THEN excluded.reset_at ELSE rate_limits.reset_at END RETURNING count, reset_at';
  const sqlLegacyAltered =
    'INSERT INTO rate_limits(k, n, win, count, reset_at) VALUES(?, 0, 0, 1, ?) ON CONFLICT(k) DO UPDATE SET count = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.count + 1 END, reset_at = CASE WHEN rate_limits.reset_at <= ? THEN excluded.reset_at ELSE rate_limits.reset_at END RETURNING count, reset_at';

  if (rateLimitSchemaMode === 'legacy_altered') {
    return await env.DB.prepare(sqlLegacyAltered).bind(key, resetAt, now, now).first();
  }
  try {
    return await env.DB.prepare(sqlStandard).bind(key, resetAt, now, now).first();
  } catch (err) {
    const msg = String(err?.message || '');
    if (/no such table:\s*rate_limits/i.test(msg)) {
      try { await env.DB.prepare('CREATE TABLE IF NOT EXISTS rate_limits (k TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, reset_at INTEGER NOT NULL DEFAULT 0)').run(); } catch {}
      try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_rate_limits_reset ON rate_limits(reset_at)').run(); } catch {}
      return await env.DB.prepare(sqlStandard).bind(key, resetAt, now, now).first();
    }
    // اگر جدول قدیمی پروداکشن فقط ستون‌های (k, n, win) را داشته باشد، بدون حذف جدول یا حدس مقادیر، ستون‌های جدید را غیرمخرب اضافه کن
    if (msg.includes('no column named count') || msg.includes('no column named reset_at') || /no such column:\s*(?:count|reset_at)/i.test(msg)) {
      await ensureTableColumns(env, 'rate_limits', [
        ['count', 'INTEGER NOT NULL DEFAULT 0'],
        ['reset_at', 'INTEGER NOT NULL DEFAULT 0']
      ]);
      try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_rate_limits_reset ON rate_limits(reset_at)').run(); } catch {}
      rateLimitSchemaMode = 'legacy_altered';
      return await env.DB.prepare(sqlLegacyAltered).bind(key, resetAt, now, now).first();
    }
    // اگر ستون‌های count و reset_at قبلاً با ALTER اضافه شده‌اند اما ستون‌های قدیمی n و win محدودیت NOT NULL دارند
    if (msg.includes('rate_limits.n') || msg.includes('rate_limits.win')) {
      rateLimitSchemaMode = 'legacy_altered';
      return await env.DB.prepare(sqlLegacyAltered).bind(key, resetAt, now, now).first();
    }
    throw err;
  }
}

export async function rateLimit(env, key, limit, windowS, persistDb = false, opts = {}) {
  const now = nowS();
  const strictDb = Boolean(opts && opts.strict);
  if (strictDb) {
    if (!env || !env.DB) {
      throw new HttpError(503, 'دیتابیس برای بررسی محدودیت نرخ درخواست‌ها در دسترس نیست.');
    }
    const resetAt = now + windowS;
    let row;
    try {
      row = await executeRateLimitDbUpsert(env, key, resetAt, now);
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(503, 'خطا در بررسی محدودیت نرخ درخواست‌ها.');
    }
    const dbCount = Number(row?.count) || 1;
    const dbResetAt = Number(row?.reset_at) || resetAt;
    memRateLimiter.sync(key, dbCount, dbResetAt);
    if (dbCount > limit) {
      throw new HttpError(429, 'تعداد درخواست‌ها زیاد است؛ کمی بعد دوباره تلاش کن.');
    }
    return;
  }
  const mem = memRateLimiter.check(key, limit, windowS, now);
  if (!mem.allowed) {
    throw new HttpError(429, 'تعداد درخواست‌ها زیاد است؛ کمی بعد دوباره تلاش کن.');
  }
  if (persistDb && env && env.DB) {
    try {
      const resetAt = now + windowS;
      const row = await executeRateLimitDbUpsert(env, key, resetAt, now);
      if (row && Number(row.count) > limit) {
        memRateLimiter.sync(key, Number(row.count), Number(row.reset_at) || resetAt);
        throw new HttpError(429, 'تعداد درخواست‌ها زیاد است؛ کمی بعد دوباره تلاش کن.');
      }
    } catch (e) {
      if (e instanceof HttpError) throw e;
    }
  }
}

// ---------- ارسال ایمیل (Gmail Apps Script / Resend / Cloudflare) ----------
const DAILY_AUTH_EMAIL_CAP = 80; // سقف روزانه ایمیل‌های احراز هویت برای حفظ حداقل ۲۰ سهمیه از ۱۰۰ ایمیل روزانه Apps Script جهت هشدار قیمت‌ها
const DAILY_TOTAL_EMAIL_CAP = 98;
async function consumeDailyEmailQuota(env, isAlert = false) {
  const dayKey = new Date().toISOString().slice(0, 10);
  if (!isAlert) {
    await rateLimit(env, `email_auth_daily:${dayKey}`, DAILY_AUTH_EMAIL_CAP, 86400, true);
  }
  await rateLimit(env, `email_total_daily:${dayKey}`, DAILY_TOTAL_EMAIL_CAP, 86400, true);
}
export async function sendMail(env, { to, subject, html, text, deliveryId, isAlert = false }) {
  await consumeDailyEmailQuota(env, isAlert);
  const fromAddress = env.MAIL_FROM || 'دارایی من <onboarding@resend.dev>';
  if (env.MAIL_WEBHOOK_URL && env.MAIL_WEBHOOK_SECRET) {
    if (!isSafePublicUrl(env.MAIL_WEBHOOK_URL)) throw new Error('unsafe_webhook_url');
    const r = await fetch(env.MAIL_WEBHOOK_URL, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000), headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ secret: env.MAIL_WEBHOOK_SECRET, to, subject, html, text, deliveryId }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error('webhook_' + r.status + '_' + (j.error || ''));
    return;
  }
  if (env.RESEND_API_KEY) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: {
        authorization: `Bearer ${env.RESEND_API_KEY}`,
        'content-type': 'application/json',
        ...(deliveryId ? { 'Idempotency-Key': deliveryId } : {})
      },
      body: JSON.stringify({ from: fromAddress, to: [to], subject, html, text })
    });
    if (!r.ok) {
      console.error('resend send failed:', r.status);
      throw new Error('resend_' + r.status);
    }
    return;
  }
  if (env.EMAIL) {
    await env.EMAIL.send({ from: fromAddress, to, subject, html, text });
    return;
  }
  throw new Error('email_not_configured');
}
const mailShell = (title, body) => `<!doctype html><html lang="fa" dir="rtl"><body style="margin:0;background:#f5f5f0;font-family:Tahoma,Arial,sans-serif"><div style="max-width:480px;margin:0 auto;padding:24px"><div style="background:#fff;border-radius:18px;padding:24px;border:1px solid #e4e4dc"><div style="font-size:13px;color:#7357ff;font-weight:700">دارایی من</div><h1 style="font-size:19px;margin:8px 0 14px;color:#17231e">${esc(title)}</h1>${body}</div><p style="font-size:11px;color:#8a8f88;text-align:center">اگر این ایمیل را تو درخواست نکرده‌ای، نادیده‌اش بگیر.</p></div></body></html>`;
const btn = (href, label) => `<p style="margin:20px 0"><a href="${esc(href)}" style="background:#d7ff61;color:#17231e;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:12px;display:inline-block">${esc(label)}</a></p>`;

// ---------- مدیریت نشست و کوکی‌ها ----------
const cookieOpts = (url, maxAge) => `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${url.protocol === 'https:' ? '; Secure' : ''}`;
function getCookie(req, name) { const m = (req.headers.get('cookie') || '').split(/;\s*/).find((c) => c.startsWith(name + '=')); try { return m ? decodeURIComponent(m.slice(name.length + 1)) : null; } catch { return null; } }
function getAuthSecret(env) {
  if (env && typeof env.AUTH_SECRET === 'string' && env.AUTH_SECRET.trim().length >= 16) {
    return env.AUTH_SECRET.trim();
  }
  throw new HttpError(503, 'تنظیمات امنیتی سرور (AUTH_SECRET) کامل نیست.');
}
async function getResolvedPrimaryAdminEmail(env, forceFresh = false) {
  const envPrimary = getPrimaryAdminEmail(env);
  if (envPrimary) return envPrimary;
  if (!forceFresh && inMemoryPrimaryAdminLoaded) return inMemoryPrimaryAdminEmail || '';
  let found = '';
  if (env && env.DB) {
    try {
      const row = await env.DB.prepare("SELECT v FROM kv WHERE k='primary_admin_email'").first();
      if (row && row.v) {
        const parsed = cleanEmail(JSON.parse(row.v));
        if (isEmail(parsed)) found = parsed;
      }
    } catch {}
    if (!found) {
      try {
        const roleRow = await env.DB.prepare("SELECT email FROM admin_roles WHERE role='primary_admin' LIMIT 1").first();
        if (roleRow && roleRow.email) {
          const parsed = cleanEmail(roleRow.email);
          if (isEmail(parsed)) found = parsed;
        }
      } catch {}
    }
  }
  inMemoryPrimaryAdminEmail = found || null;
  inMemoryPrimaryAdminLoaded = true;
  return found;
}
async function canInheritLegacyAdminRoot(env, uid) {
  const primary = await getResolvedPrimaryAdminEmail(env);
  if (!primary || !env || !env.DB || uid === 'admin_root') return false;
  const uRow = await env.DB.prepare('SELECT email FROM users WHERE id=? LIMIT 1').bind(uid).first();
  if (!uRow || cleanEmail(uRow.email) !== primary) return false;
  const rootOwner = await env.DB.prepare("SELECT email FROM users WHERE id='admin_root' LIMIT 1").first();
  if (rootOwner && cleanEmail(rootOwner.email) !== primary) return false;
  return true;
}
const SESSION_CACHE_TTL_S = 30;
const SUSPENDED_CACHE_TTL_S = 30;
const REVOKED_CACHE_TTL_S = 60;
const revokedSessionsCache = new Map();
function markSessionRevoked(h) {
  if (!h) return;
  const now = nowS();
  if (revokedSessionsCache.size > 1000) {
    for (const [k, exp] of revokedSessionsCache) {
      if (now >= exp) revokedSessionsCache.delete(k);
    }
  }
  revokedSessionsCache.set(h, now + REVOKED_CACHE_TTL_S);
}
function isSessionRevoked(h) {
  const exp = revokedSessionsCache.get(h);
  if (!exp) return false;
  if (nowS() >= exp) {
    revokedSessionsCache.delete(h);
    return false;
  }
  return true;
}
let inMemorySuspendedUsers = null;
let inMemorySuspendedUsersTime = 0;
async function getSuspendedUsers(env, forceFresh = false) {
  if (!env || !env.DB) {
    throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  }
  const now = nowS();
  if (!forceFresh && inMemorySuspendedUsers && (now - inMemorySuspendedUsersTime < SUSPENDED_CACHE_TTL_S)) {
    return inMemorySuspendedUsers;
  }
  let list = [];
  let row;
  try {
    row = await env.DB.prepare("SELECT v FROM kv WHERE k='suspended_users'").first();
  } catch (err) {
    console.error('getSuspendedUsers D1 error:', err?.message);
    throw new HttpError(503, 'خطا در بررسی وضعیت حساب در دیتابیس.');
  }
  if (row && row.v) {
    try {
      const parsed = JSON.parse(row.v);
      if (Array.isArray(parsed)) list = parsed;
    } catch (err) {
      console.error('getSuspendedUsers JSON parse error:', err?.message);
      throw new HttpError(503, 'خطا در خواندن فهرست وضعیت کاربران.');
    }
  }
  inMemorySuspendedUsers = new Set(list.map(x => String(x).toLowerCase()));
  inMemorySuspendedUsersTime = now;
  return inMemorySuspendedUsers;
}
async function isUserSuspended(env, uid, email, forceFresh = false) {
  const set = await getSuspendedUsers(env, forceFresh);
  const uidLower = String(uid || '').toLowerCase();
  const emailLower = cleanEmail(email);
  return (uidLower && set.has(uidLower)) || (emailLower && set.has(emailLower));
}
async function ensureAdminRolesTable(env) {
  if (!env || !env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  if (adminRolesTableEnsured) return;
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS admin_roles (user_id TEXT PRIMARY KEY, email TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'secondary_admin', granted_by TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL DEFAULT 0)").run();
  await ensureTableColumns(env, 'admin_roles', [
    ['email', "TEXT NOT NULL DEFAULT ''"],
    ['role', "TEXT NOT NULL DEFAULT 'secondary_admin'"],
    ['granted_by', "TEXT NOT NULL DEFAULT ''"],
    ['created_at', 'INTEGER NOT NULL DEFAULT 0']
  ]);
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_admin_roles_email ON admin_roles(email)').run();
  adminRolesTableEnsured = true;
}
async function getSecondaryAdmins(env, forceFresh = false) {
  if (!env || !env.DB) {
    throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  }
  const now = nowS();
  if (!forceFresh && inMemorySecondaryAdmins && (now - inMemorySecondaryAdminsTime < ADMIN_ROLE_CACHE_TTL_S)) {
    return inMemorySecondaryAdmins;
  }
  const byEmail = new Map();
  const byId = new Map();
  try {
    const res = await env.DB.prepare('SELECT user_id, email, role, granted_by, created_at FROM admin_roles').all();
    for (const r of (res?.results || [])) {
      if (r.role === 'primary_admin') continue;
      const em = cleanEmail(r.email);
      const uid = String(r.user_id || '').toLowerCase();
      const entry = {
        userId: r.user_id,
        email: em,
        role: r.role || 'secondary_admin',
        grantedBy: cleanEmail(r.granted_by || ''),
        createdAt: Number(r.created_at) || 0
      };
      if (em) byEmail.set(em, entry);
      if (uid) byId.set(uid, entry);
    }
  } catch (err) {
    const msg = String(err?.message || '');
    if (/no such table:\s*admin_roles/i.test(msg)) {
      await ensureAdminRolesTable(env);
    } else {
      console.error('getSecondaryAdmins D1 error:', msg);
      throw new HttpError(503, 'خطا در بررسی نقش‌های مدیریتی در دیتابیس.');
    }
  }
  inMemorySecondaryAdmins = { byEmail, byId };
  inMemorySecondaryAdminsTime = now;
  return inMemorySecondaryAdmins;
}
async function resolveAdminStatus(env, uid, email, forceFresh = false) {
  const em = cleanEmail(email);
  const uidLower = String(uid || '').toLowerCase();
  const primaryAdm = await getResolvedPrimaryAdminEmail(env, forceFresh);
  const isPrimaryAdmin = Boolean(em && primaryAdm && em === primaryAdm);
  if (isPrimaryAdmin) {
    return { isAdmin: true, isPrimaryAdmin: true, adminTier: 'primary', envPinned: true, role: 'admin' };
  }
  const sec = await getSecondaryAdmins(env, forceFresh);
  const isDbSec = Boolean((em && sec.byEmail.has(em)) || (uidLower && sec.byId.has(uidLower)));
  if (isDbSec) {
    return { isAdmin: true, isPrimaryAdmin: false, adminTier: 'secondary', envPinned: false, role: 'admin' };
  }
  return { isAdmin: false, isPrimaryAdmin: false, adminTier: null, envPinned: false, role: 'admin' === 'user' ? 'admin' : 'user' };
}
function invalidateAdminRoleCache() {
  inMemorySecondaryAdmins = null;
  inMemorySecondaryAdminsTime = 0;
}
function evictUserSessionCache(uid, email) {
  const uidLower = String(uid || '').toLowerCase();
  const emailLower = cleanEmail(email || '');
  for (const [k, v] of sessionUserCache) {
    const cu = v?.user || v?.val;
    if ((uidLower && String(cu?.id || '').toLowerCase() === uidLower) || (emailLower && cleanEmail(cu?.email || '') === emailLower)) {
      sessionUserCache.delete(k);
    }
  }
}
async function hmacSign(env, msg) {
  return hmacB64u(getAuthSecret(env), msg);
}
async function createSignedToken(env, uid, meta = {}) {
  const sid = rand(24);
  const exp = nowS() + SESSION_S;
  const emailLower = cleanEmail(meta.email);
  const isAdm = typeof meta.isAdmin === 'boolean' ? meta.isAdmin : isEmailAdmin(env, emailLower);
  const payloadObj = {
    id: uid,
    email: emailLower,
    name: String(meta.name || ''),
    isAdmin: isAdm,
    exp
  };
  const payloadB64 = b64u(enc.encode(JSON.stringify(payloadObj)));
  const sig = await hmacSign(env, `${sid}.${payloadB64}`);
  return { sid, token: `${sid}.${payloadB64}.${sig}`, payloadObj, exp };
}
async function verifySignedToken(env, rawToken) {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const parts = rawToken.split('.');
  if (parts.length !== 3) return null;
  const [sid, payloadB64, sig] = parts;
  let expected;
  try {
    expected = await hmacSign(env, `${sid}.${payloadB64}`);
  } catch {
    return null;
  }
  if (!teq(sig, expected)) return null;
  try {
    const jsonStr = new TextDecoder().decode(b64uDec(payloadB64));
    const data = JSON.parse(jsonStr);
    if (!data || !data.email || !Number.isFinite(data.exp) || data.exp <= nowS()) return null;
    const emailLower = cleanEmail(data.email);
    const liveIsAdmin = isEmailAdmin(env, emailLower) || (inMemoryPrimaryAdminLoaded && inMemoryPrimaryAdminEmail === emailLower);
    return { sid, user: { id: data.id || ('u_' + emailLower), email: emailLower, name: data.name || emailLower.split('@')[0], isAdmin: liveIsAdmin } };
  } catch {
    return null;
  }
}
async function currentUser(req, env, opts = {}) {
  const fresh = Boolean(opts && opts.fresh);
  const authHeader = req.headers.get('authorization') || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  const cookieToken = getCookie(req, 'sid');
  const rawToken = cookieToken || bearer;
  if (!rawToken) return null;
  const now = nowS();

  // ۱. اعتبارسنجی رمزنگاری‌شده توکن الزامی است (هیچ توکن بدون امضای معتبر یا منقضی‌شده پذیرفته نمی‌شود)
  const verified = await verifySignedToken(env, rawToken);
  if (!verified || !verified.sid || !verified.user) return null;

  const h = await sha256(verified.sid);
  const hFull = rawToken !== verified.sid ? await sha256(rawToken) : h;
  if (isSessionRevoked(h) || isSessionRevoked(hFull)) return null;

  // ۲. کش کوتاه‌مدت نشست روی همین Isolate (در مسیرهای حساس مسدود است؛ سطح دسترسی مدیر و وضعیت مسدودسازی همیشه راستی‌آزمایی می‌شوند)
  if (!fresh) {
    const cached = sessionUserCache.get(h);
    if (cached && now < cached.exp) {
      try {
        if (await isUserSuspended(env, cached.user.id, cached.user.email, false)) {
          sessionUserCache.delete(h);
          markSessionRevoked(h);
          return null;
        }
        const admStatus = await resolveAdminStatus(env, cached.user.id, cached.user.email, false);
        return {
          ...cached.user,
          isAdmin: admStatus.isAdmin,
          isPrimaryAdmin: admStatus.isPrimaryAdmin,
          adminTier: admStatus.adminTier,
          role: admStatus.role
        };
      } catch {
        return null;
      }
    }
  }

  // ۳. راستی‌آزمایی اجباری در D1 (Fail-closed: خطای D1 یا نبود سشن معتبر => عدم احراز هویت)
  if (!env || !env.DB) return null;

  let sRow = null;
  let admRow = null;
  try {
    sRow = await env.DB.prepare(
      'SELECT s.user_id, s.expires_at, u.id, u.email, u.name FROM sessions s LEFT JOIN users u ON u.id=s.user_id WHERE s.id_hash IN (?,?) AND s.expires_at>? LIMIT 1'
    ).bind(h, hFull, now).first();

    if (!sRow) {
      // سشن در دیتابیس ابطال یا منقضی شده است؛ هیچ‌گونه بازگشتی به payload توکن مجاز نیست
      markSessionRevoked(h);
      if (hFull !== h) markSessionRevoked(hFull);
      sessionUserCache.delete(h);
      return null;
    }

    if (!sRow.id && sRow.user_id === 'admin_root') {
      const primaryAdm = await getResolvedPrimaryAdminEmail(env, fresh);
      if (primaryAdm && cleanEmail(verified.user.email) === primaryAdm) {
        admRow = await env.DB.prepare('SELECT id,email,name FROM users WHERE email=? LIMIT 1').bind(primaryAdm).first();
      }
    }
  } catch (err) {
    console.error('currentUser D1 check failed:', err?.message);
    return null;
  }

  let u = (sRow.id && sRow.email) ? { id: sRow.id, email: sRow.email, name: sRow.name } : null;
  if (!u && sRow.user_id === 'admin_root') {
    const primaryAdm = await getResolvedPrimaryAdminEmail(env, fresh);
    if (primaryAdm && cleanEmail(verified.user.email) === primaryAdm) {
      u = admRow || { id: 'admin_root', email: primaryAdm, name: 'مدیر کل دارایی' };
    }
  }
  if (!u) {
    markSessionRevoked(h);
    sessionUserCache.delete(h);
    return null;
  }

  let admStatus;
  try {
    if (await isUserSuspended(env, u.id, u.email, fresh)) {
      markSessionRevoked(h);
      sessionUserCache.delete(h);
      return null;
    }
    admStatus = await resolveAdminStatus(env, u.id, u.email, fresh);
  } catch {
    return null;
  }

  u.isAdmin = admStatus.isAdmin;
  u.isPrimaryAdmin = admStatus.isPrimaryAdmin;
  u.adminTier = admStatus.adminTier;
  u.role = admStatus.role;
  const sExp = Number(sRow.expires_at) || (now + SESSION_CACHE_TTL_S);
  sessionUserCache.set(h, { user: u, exp: Math.min(now + SESSION_CACHE_TTL_S, sExp) });
  return u;
}
async function sessionCookie(env, url, uid, userMeta = {}) {
  if (!env || !env.DB) {
    throw new HttpError(503, 'دیتابیس در دسترس نیست؛ ثبت نشست ممکن نیست.');
  }
  const { sid, token, payloadObj, exp } = await createSignedToken(env, uid, userMeta);
  const h = await sha256(sid);
  const created = nowS();
  try {
    await env.DB.prepare('INSERT OR REPLACE INTO sessions(id_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)').bind(h, uid, exp, created).run();
  } catch (err) {
    const msg = String(err?.message || '');
    if (/has no column named created_at|no such column:\s*created_at/i.test(msg)) {
      try { await env.DB.prepare('ALTER TABLE sessions ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0').run(); } catch {}
      try {
        await env.DB.prepare('INSERT OR REPLACE INTO sessions(id_hash,user_id,expires_at) VALUES(?,?,?)').bind(h, uid, exp).run();
      } catch (err2) {
        console.error('sessionCookie legacy D1 insert failed:', err2?.message);
        throw new HttpError(503, 'امکان ثبت نشست در دیتابیس وجود ندارد؛ دوباره تلاش کن.');
      }
    } else {
      console.error('sessionCookie D1 insert failed:', msg);
      throw new HttpError(503, 'امکان ثبت نشست در دیتابیس وجود ندارد؛ دوباره تلاش کن.');
    }
  }
  revokedSessionsCache.delete(h);
  sessionUserCache.set(h, {
    user: {
      id: uid,
      email: payloadObj.email,
      name: payloadObj.name,
      isAdmin: Boolean(payloadObj.isAdmin),
      isPrimaryAdmin: Boolean(userMeta.isPrimaryAdmin),
      adminTier: userMeta.adminTier || (payloadObj.isAdmin ? 'secondary' : null),
      role: payloadObj.isAdmin ? 'admin' : 'user'
    },
    exp: Math.min(created + SESSION_CACHE_TTL_S, exp)
  });
  return { cookie: `sid=${encodeURIComponent(token)}; ${cookieOpts(url, SESSION_S)}`, token, sidHash: h, expiresAt: exp };
}
async function upsertUser(env, { email, name, sub }) {
  email = email.toLowerCase();
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  let u = sub ? await env.DB.prepare('SELECT * FROM users WHERE google_sub=?').bind(sub).first() : null;
  if (!u) u = await env.DB.prepare('SELECT * FROM users WHERE email=?').bind(email).first();
  if (u) {
    if (sub && !u.google_sub) await env.DB.prepare('UPDATE users SET google_sub=? WHERE id=?').bind(sub, u.id).run();
    if (name && !u.name) await env.DB.prepare('UPDATE users SET name=? WHERE id=?').bind(name, u.id).run();
    return u.id;
  }
  const id = rand(12);
  await env.DB.prepare('INSERT INTO users(id,email,name,google_sub,created_at) VALUES(?,?,?,?,?)').bind(id, email, name || email.split('@')[0], sub || null, nowS()).run();
  return id;
}

// ---------- احراز هویت با رمز عبور و کد یک‌بارمصرف ----------
async function hmac(env, msg) { return hmacSign(env, msg); }
const randInt = (n) => { const max = Math.floor(2 ** 32 / n) * n; let x; do { x = crypto.getRandomValues(new Uint32Array(1))[0]; } while (x >= max); return x % n; };

async function ensureLegacyOtpSchema(env) {
  if (!env || !env.DB) return;
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS otp_codes (email TEXT NOT NULL, purpose TEXT NOT NULL, code_hash TEXT NOT NULL, payload TEXT, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (email, purpose))').run();
  } catch {}
  await ensureTableColumns(env, 'otp_codes', [
    ['payload', 'TEXT'],
    ['attempts', 'INTEGER NOT NULL DEFAULT 0'],
    ['created_at', 'INTEGER NOT NULL DEFAULT 0']
  ]);
  try {
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_otp_expires ON otp_codes(expires_at)').run();
  } catch {}
}

async function issueCode(env, email, purpose, payload) {
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  const code = String(randInt(1e6)).padStart(6, '0');
  const codeHash = await hmac(env, `${email}:${purpose}:${code}`);
  const payloadJson = payload ? JSON.stringify(payload) : null;
  const now = nowS();
  const runBatch = () =>
    env.DB.batch([
      env.DB.prepare('DELETE FROM otp_codes WHERE email=? AND purpose=?').bind(email, purpose),
      env.DB.prepare('INSERT INTO otp_codes(email,purpose,code_hash,payload,expires_at,created_at) VALUES(?,?,?,?,?,?)').bind(email, purpose, codeHash, payloadJson, now + 600, now)
    ]);
  try {
    await runBatch();
  } catch (err) {
    if (!/no such (?:column|table)|has no column/i.test(String(err?.message || ''))) throw err;
    await ensureLegacyOtpSchema(env);
    await runBatch();
  }
  return code;
}
async function checkCode(env, email, purpose, code) {
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  code = normCode(code);
  let row;
  try {
    row = await env.DB.prepare('UPDATE otp_codes SET attempts=attempts+1 WHERE email=? AND purpose=? AND expires_at>? AND attempts<5 RETURNING code_hash,payload').bind(email, purpose, nowS()).first();
  } catch (err) {
    if (!/no such (?:column|table)|has no column/i.test(String(err?.message || ''))) throw err;
    await ensureLegacyOtpSchema(env);
    row = await env.DB.prepare('UPDATE otp_codes SET attempts=attempts+1 WHERE email=? AND purpose=? AND expires_at>? AND attempts<5 RETURNING code_hash,payload').bind(email, purpose, nowS()).first();
  }
  if (!row || code.length !== 6) throw new HttpError(400, 'کد نامعتبر یا منقضی شده است؛ کد جدید بگیر.');
  if (!teq(await hmac(env, `${email}:${purpose}:${code}`), row.code_hash)) throw new HttpError(400, 'کد اشتباه است.');
  const used = await env.DB.prepare('DELETE FROM otp_codes WHERE email=? AND purpose=? AND code_hash=? RETURNING email').bind(email, purpose, row.code_hash).first();
  if (!used) throw new HttpError(400, 'این کد قبلاً استفاده شده است.');
  return row.payload ? JSON.parse(row.payload) : {};
}
const codeMail = (title, intro, code) => mailShell(title, `<p style="color:#444;line-height:1.9">${esc(intro)}</p><p style="font-size:30px;letter-spacing:8px;font-weight:800;direction:ltr;text-align:center;background:#f5f5f0;border-radius:12px;padding:14px;margin:16px 0">${esc(code)}</p><p style="font-size:12px;color:#8a8f88">این کد ۱۰ دقیقه معتبر است. آن را با کسی به اشتراک نگذار.</p>`);
const mailCode = (env, to, subject, intro, code) => sendMail(env, { to, subject, text: `${intro}\n\n${code}\n\n(۱۰ دقیقه معتبر است)`, html: codeMail(subject, intro, code), isAlert: false });
const clientIp = (req) => req.headers.get('cf-connecting-ip') || (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'local';
const limits = async (req, env, email, kind, n) => {
  await rateLimit(env, `${kind}:${email}`, n, 900, true);
  await rateLimit(env, `ip:${kind}:${clientIp(req)}`, 25, 900, true);
};
const mailFailed = (e) => {
  if (e instanceof HttpError) return e;
  console.error('mail failed', e?.message);
  if (e && e.message === 'email_not_configured') {
    return new HttpError(503, 'کلید ارسال ایمیل (RESEND_API_KEY) در تنظیمات کلادفلر ثبت نشده است. لطفاً متغیر مورد نظر را در کلادفلر اضافه کنید.');
  }
  return new HttpError(503, 'ارسال ایمیل فعال نیست یا سرویس پاسخ نداده است؛ تنظیمات ایمیل سرور را بررسی کن.');
};

async function getAdminSettingsObj(env) {
  const now = nowS();
  if (inMemoryAdminSettings && (now - inMemoryAdminSettingsTime < 300)) return inMemoryAdminSettings;
  let st = { maintenance: false, baseCurrency: 'toman', pollIntervalSec: 15, allowNewRegistrations: true };
  if (env && env.DB) {
    try {
      const row = await env.DB.prepare("SELECT v FROM kv WHERE k='admin_settings'").first();
      if (row && row.v) st = { ...st, ...JSON.parse(row.v) };
    } catch {}
  }
  inMemoryAdminSettings = st;
  inMemoryAdminSettingsTime = now;
  return st;
}

async function checkEmail(req, env) {
  const b = await readJson(req);
  const email = cleanEmail(b.email);
  if (!isEmail(email) || email.length > 120) throw new HttpError(400, 'ایمیل معتبر نیست.');
  await rateLimit(env, `chk_ip:${clientIp(req)}`, 25, 900, true);
  await rateLimit(env, `chk_em:${clientIp(req)}:${email}`, 12, 900, true);
  const primaryAdm = await getResolvedPrimaryAdminEmail(env);
  const isEnvAdminEmail = isEmailAdmin(env, email);
  const isPrimaryOrEnvAdmin = isEnvAdminEmail || Boolean(primaryAdm && email === primaryAdm);
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  let u = null;
  try {
    u = await env.DB.prepare('SELECT id,password_hash,google_sub FROM users WHERE email=?').bind(email).first();
  } catch (err) {
    console.error('checkEmail D1 error:', err?.message);
    throw new HttpError(503, 'خطا در بررسی وضعیت حساب در دیتابیس.');
  }
  const hasActiveAccount = Boolean(u && (u.password_hash || u.google_sub));
  if (hasActiveAccount || isPrimaryOrEnvAdmin) {
    return json({
      ok: true,
      exists: true,
      hasPassword: Boolean(u?.password_hash || (isEnvAdminEmail && getConfiguredAdminPassword(env))),
      hasGoogle: Boolean(u?.google_sub)
    });
  }
  const st = await getAdminSettingsObj(env);
  const secAdmins = await getSecondaryAdmins(env);
  const isPreSelectedSecAdmin = Boolean(secAdmins.byEmail.has(email));
  return json({
    ok: true,
    exists: false,
    allowRegister: isPreSelectedSecAdmin || !(st && st.allowNewRegistrations === false)
  });
}

async function registerStart(req, env) {
  getAuthSecret(env);
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  const b = await readJson(req), email = cleanEmail(b.email), name = String(b.name || '').trim();
  if (name.length < 2 || name.length > 40) throw new HttpError(400, 'نام باید بین ۲ تا ۴۰ حرف باشد.');
  if (!isEmail(email)) throw new HttpError(400, 'ایمیل معتبر نیست.');
  if (!okPass(b.password)) throw new HttpError(400, 'رمز عبور باید حداقل ۸ کاراکتر باشد.');
  if (cleanEmail(b.password) === email) throw new HttpError(400, 'رمز عبور نمی‌تواند برابر با آدرس ایمیل باشد.');
  const st = await getAdminSettingsObj(env);
  const secAdmins = await getSecondaryAdmins(env);
  if (st && st.allowNewRegistrations === false && !secAdmins.byEmail.has(email)) {
    throw new HttpError(403, 'ثبت‌نام کاربران جدید موقتاً توسط مدیر غیرفعال شده است.');
  }
  await limits(req, env, email, 'reg', 3);
  await rateLimit(env, `otp_hour:${email}`, 5, 3600, true);
  const ex = await env.DB.prepare('SELECT id, password_hash, google_sub FROM users WHERE email=?').bind(email).first();
  if (!ex || (!ex.password_hash && !ex.google_sub)) {
    try {
      await mailCode(env, email, 'کد تأیید ثبت‌نام', 'برای تکمیل ثبت‌نام در دارایی من این کد را وارد کن.', await issueCode(env, email, 'register', { name, hash: await hashPassword(b.password, env) }));
    } catch (e) { throw mailFailed(e); }
  }
  return json({ ok: true });
}
async function registerVerify(req, env, url) {
  getAuthSecret(env);
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  const b = await readJson(req), email = cleanEmail(b.email);
  if (!isEmail(email)) throw new HttpError(400, 'ایمیل معتبر نیست.');
  const st = await getAdminSettingsObj(env);
  const secAdmins = await getSecondaryAdmins(env);
  if (st && st.allowNewRegistrations === false && !secAdmins.byEmail.has(email)) {
    throw new HttpError(403, 'ثبت‌نام کاربران جدید موقتاً توسط مدیر غیرفعال شده است.');
  }
  await limits(req, env, email, 'regv', 10);
  const p = await checkCode(env, email, 'register', b.code);
  const existingUser = await env.DB.prepare('SELECT id, password_hash, google_sub FROM users WHERE email=?').bind(email).first();
  if (existingUser && (existingUser.password_hash || existingUser.google_sub)) {
    throw new HttpError(409, 'این ایمیل قبلاً ثبت شده است.');
  }
  const id = existingUser?.id || rand(12);
  if (existingUser) {
    await env.DB.prepare('UPDATE users SET name=?, password_hash=? WHERE id=?').bind(p.name, p.hash, id).run();
  } else {
    await env.DB.prepare('INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?)').bind(id, email, p.name, p.hash, nowS()).run();
  }
  const admStatus = await resolveAdminStatus(env, id, email, true);
  const userObj = { id, email, name: p.name || email.split('@')[0], isAdmin: admStatus.isAdmin, isPrimaryAdmin: admStatus.isPrimaryAdmin, adminTier: admStatus.adminTier, role: admStatus.role };
  const sess = await sessionCookie(env, url, id, userObj);
  return json({ ok: true, user: userObj, token: sess.token }, 200, { 'set-cookie': sess.cookie });
}
async function login(req, env, url) {
  getAuthSecret(env);
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  const b = await readJson(req), email = cleanEmail(b.email);
  if (!isEmail(email)) throw new HttpError(400, 'ایمیل معتبر نیست.');
  await limits(req, env, email, 'login', 10);
  const primaryAdm = await getResolvedPrimaryAdminEmail(env, true);
  const isEnvAdminEmail = isEmailAdmin(env, email);
  const rawPass = String(b.password || '').slice(0, 128);
  if (!rawPass) throw new HttpError(401, 'ایمیل یا رمز عبور اشتباه است.');
  const configuredAdminPass = getConfiguredAdminPassword(env);

  let u;
  try {
    u = await env.DB.prepare('SELECT id,email,password_hash,name FROM users WHERE email=?').bind(email).first();
  } catch (err) {
    console.error('login user lookup D1 error:', err?.message);
    throw new HttpError(503, 'خطا در ارتباط با دیتابیس.');
  }
  if (u && await isUserSuspended(env, u.id, email, true)) {
    throw new HttpError(403, 'حساب کاربری شما مسدود شده است.');
  }

  // راه‌اندازی اولیه ادمین محیطی (فقط ADMIN_EMAIL/ADMIN_EMAILS) در صورت نبود ردیف یا نداشتن رمز در DB
  if (isEnvAdminEmail && (!u || !u.password_hash) && configuredAdminPass && teq(rawPass.trim(), configuredAdminPass)) {
    let adminId = u?.id || '';
    if (!adminId) {
      if (email === primaryAdm) {
        const rootOwner = await env.DB.prepare("SELECT email FROM users WHERE id='admin_root' LIMIT 1").first();
        adminId = (!rootOwner || cleanEmail(rootOwner.email) === email) ? 'admin_root' : rand(12);
      } else {
        adminId = rand(12);
      }
    }
    let adminName = u?.name || (email === primaryAdm ? 'مدیر کل دارایی' : email.split('@')[0]);
    try {
      const passHash = await hashPassword(configuredAdminPass, env);
      await env.DB.prepare('INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?) ON CONFLICT(email) DO UPDATE SET password_hash=excluded.password_hash').bind(adminId, email, adminName, passHash, nowS()).run();
      const actual = await env.DB.prepare('SELECT id,name FROM users WHERE email=?').bind(email).first();
      if (actual?.id) adminId = actual.id;
      if (actual?.name) adminName = actual.name;
    } catch (err) {
      console.error('admin setup D1 error:', err?.message);
      throw new HttpError(503, 'خطا در ثبت اطلاعات مدیر در دیتابیس.');
    }
    const isPrim = Boolean(primaryAdm && email === primaryAdm);
    const userObj = { id: adminId, email, name: adminName, isAdmin: true, isPrimaryAdmin: isPrim, adminTier: isPrim ? 'primary' : 'secondary', role: 'admin' };
    const sess = await sessionCookie(env, url, adminId, userObj);
    return json({ ok: true, user: userObj, token: sess.token }, 200, { 'set-cookie': sess.cookie });
  }

  const dbPassValid = Boolean(u && u.password_hash && await verifyPassword(rawPass, u.password_hash, env));
  if (!dbPassValid) {
    throw new HttpError(401, 'ایمیل یا رمز عبور اشتباه است.');
  }
  if (u && u.password_hash) {
    const parsedHash = parsePbkdf2Hash(u.password_hash);
    if (parsedHash && parsedHash.iter < iterOf(env)) {
      try {
        const upgradedHash = await hashPassword(rawPass, env);
        await env.DB.prepare('UPDATE users SET password_hash=? WHERE id=?').bind(upgradedHash, u.id).run();
      } catch {}
    }
  }
  const uid = u.id;
  const admStatus = await resolveAdminStatus(env, uid, u.email || email, true);
  const userObj = {
    id: uid,
    email: u.email || email,
    name: u.name || (admStatus.isPrimaryAdmin ? 'مدیر کل دارایی' : email.split('@')[0]),
    isAdmin: admStatus.isAdmin,
    isPrimaryAdmin: admStatus.isPrimaryAdmin,
    adminTier: admStatus.adminTier,
    role: admStatus.role
  };
  const sess = await sessionCookie(env, url, uid, userObj);
  return json({ ok: true, user: userObj, token: sess.token }, 200, { 'set-cookie': sess.cookie });
}
async function claimPrimaryAdmin(req, env, url) {
  getAuthSecret(env);
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  await rateLimit(env, `ip:claim_admin:${clientIp(req)}`, 10, 900, true);
  const configuredSecret = getAdminSecret(env);
  if (!configuredSecret) {
    throw new HttpError(403, 'سیکرت مدیر کل روی سرور تنظیم نشده است.');
  }
  const b = await readJson(req);
  const secret = String(b.secret || '').trim();
  if (!secret || !teq(secret, configuredSecret)) {
    throw new HttpError(401, 'سیکرت ادمین کل نامعتبر است.');
  }
  const existingPrimary = await getResolvedPrimaryAdminEmail(env, true);
  await ensureAdminRolesTable(env);
  let rolePrimary = null;
  try {
    rolePrimary = await env.DB.prepare("SELECT email FROM admin_roles WHERE role='primary_admin' LIMIT 1").first();
  } catch {}
  if (existingPrimary || rolePrimary) {
    throw new HttpError(409, 'مدیر اصلی سیستم قبلاً انتخاب شده است. ادمین‌های بعدی فقط از داخل پنل مدیریت تعریف می‌شوند.');
  }

  const email = cleanEmail(b.email);
  if (!isEmail(email) || email.length > 120) throw new HttpError(400, 'ایمیل معتبر نیست.');
  const rawName = String(b.name || '').trim().slice(0, 40);
  if (rawName && rawName.length < 2) throw new HttpError(400, 'نام باید حداقل ۲ کاراکتر باشد.');
  const password = String(b.password || '').slice(0, 128);
  if (!okPass(password)) throw new HttpError(400, 'رمز عبور باید حداقل ۸ کاراکتر باشد.');
  if (cleanEmail(password) === email) throw new HttpError(400, 'رمز عبور نمی‌تواند برابر با آدرس ایمیل باشد.');

  const existingUser = await env.DB.prepare('SELECT id,email,name FROM users WHERE email=?').bind(email).first();
  if (existingUser && await isUserSuspended(env, existingUser.id, email, true)) {
    throw new HttpError(403, 'حساب کاربری شما مسدود شده است.');
  }
  let adminId = existingUser?.id || '';
  if (!adminId) {
    const rootOwner = await env.DB.prepare("SELECT email FROM users WHERE id='admin_root' LIMIT 1").first();
    adminId = (!rootOwner || cleanEmail(rootOwner.email) === email) ? 'admin_root' : rand(12);
  }
  const adminName = rawName || existingUser?.name || 'مدیر کل دارایی';
  const passHash = await hashPassword(password, env);
  const tNow = nowS();

  await env.DB.batch([
    env.DB.prepare('INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?) ON CONFLICT(email) DO UPDATE SET name=excluded.name, password_hash=excluded.password_hash').bind(adminId, email, adminName, passHash, tNow),
    env.DB.prepare("INSERT INTO kv(k,v,updated_at) VALUES('primary_admin_email',?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_at=excluded.updated_at").bind(JSON.stringify(email), tNow),
    env.DB.prepare("INSERT OR REPLACE INTO admin_roles(user_id,email,role,granted_by,created_at) VALUES(?,?,'primary_admin','secret_claim',?)").bind(adminId, email, tNow)
  ]);

  inMemoryPrimaryAdminEmail = email;
  inMemoryPrimaryAdminLoaded = true;
  invalidateAdminRoleCache();
  inMemoryAdminStats = null;
  inMemoryAdminStatsTime = 0;

  const userObj = { id: adminId, email, name: adminName, isAdmin: true, isPrimaryAdmin: true, adminTier: 'primary', role: 'admin' };
  const sess = await sessionCookie(env, url, adminId, userObj);
  return json({ ok: true, user: userObj, token: sess.token }, 200, { 'set-cookie': sess.cookie });
}
async function resetStart(req, env) {
  getAuthSecret(env);
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  const email = cleanEmail((await readJson(req)).email);
  if (!isEmail(email)) throw new HttpError(400, 'ایمیل معتبر نیست.');
  await limits(req, env, email, 'rst', 3);
  await rateLimit(env, `otp_hour:${email}`, 5, 3600, true);
  const u = await env.DB.prepare('SELECT id FROM users WHERE email=?').bind(email).first();
  if (!u || await isUserSuspended(env, u.id, email, true)) {
    return json({ ok: true });
  }
  try {
    await mailCode(env, email, 'کد بازیابی رمز عبور', 'برای تعیین رمز عبور جدید این کد را وارد کن.', await issueCode(env, email, 'reset', null));
  } catch (e) {
    throw mailFailed(e);
  }
  return json({ ok: true });
}
async function resetVerify(req, env) {
  getAuthSecret(env);
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  const b = await readJson(req), email = cleanEmail(b.email);
  if (!isEmail(email)) throw new HttpError(400, 'ایمیل معتبر نیست.');
  await limits(req, env, email, 'rstv', 10);
  await checkCode(env, email, 'reset', b.code);
  const u = await env.DB.prepare('SELECT id FROM users WHERE email=?').bind(email).first();
  if (!u) throw new HttpError(400, 'مرحلهٔ بازیابی منقضی شده است؛ از اول شروع کن.');
  if (await isUserSuspended(env, u.id, email, true)) {
    throw new HttpError(403, 'حساب کاربری شما مسدود شده است.');
  }
  const token = rand(24);
  await env.DB.batch([env.DB.prepare("DELETE FROM otp_codes WHERE email=? AND purpose='reset_ok'").bind(email), env.DB.prepare("INSERT INTO otp_codes(email,purpose,code_hash,expires_at,created_at) VALUES(?,'reset_ok',?,?,?)").bind(email, await sha256(token), nowS() + 600, nowS())]);
  return json({ ok: true, resetToken: token });
}
async function resetFinish(req, env, url) {
  getAuthSecret(env);
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  const b = await readJson(req), email = cleanEmail(b.email);
  if (!isEmail(email)) throw new HttpError(400, 'ایمیل معتبر نیست.');
  if (!okPass(b.password)) throw new HttpError(400, 'رمز عبور باید حداقل ۸ کاراکتر باشد.');
  if (cleanEmail(b.password) === email) throw new HttpError(400, 'رمز عبور نمی‌تواند برابر با آدرس ایمیل باشد.');
  await limits(req, env, email, 'rstf', 10);
  const row = await env.DB.prepare("UPDATE otp_codes SET attempts=attempts+1 WHERE email=? AND purpose='reset_ok' AND expires_at>? AND attempts<5 RETURNING code_hash").bind(email, nowS()).first();
  if (!row || !teq(await sha256(String(b.resetToken || '')), row.code_hash)) throw new HttpError(400, 'مرحلهٔ بازیابی منقضی شده است؛ از اول شروع کن.');
  const u = await env.DB.prepare('SELECT id,name FROM users WHERE email=?').bind(email).first();
  if (!u) throw new HttpError(400, 'مرحلهٔ بازیابی منقضی شده است؛ از اول شروع کن.');
  if (await isUserSuspended(env, u.id, email, true)) {
    throw new HttpError(403, 'حساب کاربری شما مسدود شده است.');
  }
  const used = await env.DB.prepare("DELETE FROM otp_codes WHERE email=? AND purpose='reset_ok' AND code_hash=? RETURNING email").bind(email, row.code_hash).first();
  if (!used) throw new HttpError(400, 'این درخواست قبلاً استفاده شده است.');
  await env.DB.batch([env.DB.prepare('UPDATE users SET password_hash=? WHERE id=?').bind(await hashPassword(b.password, env), u.id), env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(u.id), env.DB.prepare("DELETE FROM otp_codes WHERE email=? AND purpose='reset_ok'").bind(email)]);
  const targetUidLower = String(u.id || '').toLowerCase();
  for (const [k, v] of sessionUserCache) {
    const cu = v?.user || v?.val;
    if (String(cu?.id || '').toLowerCase() === targetUidLower || cleanEmail(cu?.email || '') === email) {
      sessionUserCache.delete(k);
      markSessionRevoked(k);
    }
  }
  const admStatus = await resolveAdminStatus(env, u.id, email, true);
  const userObj = { id: u.id, email, name: u.name || email.split('@')[0], isAdmin: admStatus.isAdmin, isPrimaryAdmin: admStatus.isPrimaryAdmin, adminTier: admStatus.adminTier, role: admStatus.role };
  const sess = await sessionCookie(env, url, u.id, userObj);
  return json({ ok: true, user: userObj, token: sess.token }, 200, { 'set-cookie': sess.cookie });
}
async function ensureAppAuthCodesTable(env) {
  if (!env || !env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  if (appAuthCodesTableEnsured) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS app_auth_codes (code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, session_id_hash TEXT NOT NULL, token_enc TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL DEFAULT 0, consumed_at INTEGER)').run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_app_auth_codes_expires ON app_auth_codes(expires_at)').run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_app_auth_codes_user ON app_auth_codes(user_id)').run();
  appAuthCodesTableEnsured = true;
}

const APP_AUTH_ERROR_MESSAGES = {
  denied: 'ورود با حساب گوگل لغو شد یا دسترسی تأیید نشد.',
  google_not_configured: 'ورود با گوگل روی سرور پیکربندی نشده است.',
  state: 'نشست ورود منقضی شده است؛ لطفاً دوباره از داخل اپلیکیشن تلاش کنید.',
  token: 'تأیید ورود با گوگل ناموفق بود؛ لطفاً دوباره تلاش کنید.',
  claims: 'اطلاعات حساب گوگل معتبر نبود.',
  invalid: 'درخواست ورود نامعتبر است؛ لطفاً دوباره تلاش کنید.'
};

function getAppCallbackBaseUrl(env, url) {
  const base = (env && typeof env.APP_URL === 'string' && env.APP_URL.trim()) ? env.APP_URL.trim().replace(/\/+$/, '') : url.origin;
  return `${base}/auth/app-callback`;
}

async function googleStart(env, url, req) {
  const secret = getAuthSecret(env);
  const rawApp = (url.searchParams.get('app') || '').trim().toLowerCase();
  if (rawApp && rawApp !== 'android') {
    return new Response(null, {
      status: 302,
      headers: {
        location: '/?auth_error=invalid',
        'cache-control': 'no-store, no-cache, private, must-revalidate',
        'referrer-policy': 'no-referrer'
      }
    });
  }
  const flow = rawApp === 'android' ? 'android' : 'web';
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.DB) {
    const loc = flow === 'android'
      ? `${getAppCallbackBaseUrl(env, url)}?error=google_not_configured`
      : '/?auth_error=google_not_configured';
    return new Response(null, {
      status: 302,
      headers: {
        location: loc,
        'cache-control': 'no-store, no-cache, private, must-revalidate',
        'referrer-policy': 'no-referrer'
      }
    });
  }
  if (req) {
    await rateLimit(env, `ip:google_start:${clientIp(req)}`, 25, 900, true, { strict: true });
  }
  const now = nowS();
  const state = await createSignedOAuthState(secret, flow, 600, now);
  const verifier = rand(48);
  await env.DB.prepare('INSERT INTO oauth_states(state_hash,verifier,expires_at) VALUES(?,?,?)').bind(await sha256(state), verifier, now + 600).run();
  const challenge = b64u(await crypto.subtle.digest('SHA-256', enc.encode(verifier)));
  const q = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: `${env.APP_URL || url.origin}/api/auth/google/callback`,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account'
  });
  return new Response(null, {
    status: 302,
    headers: {
      location: 'https://accounts.google.com/o/oauth2/v2/auth?' + q,
      'cache-control': 'no-store, no-cache, private, must-revalidate',
      'referrer-policy': 'no-referrer',
      'set-cookie': `oauth_state=${state}; ${cookieOpts(url, 600)}`
    }
  });
}

function decodeJwt(t) { const p = t.split('.')[1]; const bin = atob(p.replace(/-/g, '+').replace(/_/g, '/')); return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))); }

async function googleCallback(env, url, req) {
  const secret = getAuthSecret(env);
  if (env && env.DB) {
    await rateLimit(env, `ip:google_cb:${clientIp(req)}`, 30, 900, true, { strict: true });
  }
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const now = nowS();
  const parsedState = state ? await verifySignedOAuthState(secret, state, now) : null;
  const isAndroid = parsedState?.flow === 'android';

  const fail = (errCode) => {
    const safeCode = Object.prototype.hasOwnProperty.call(APP_AUTH_ERROR_MESSAGES, errCode) ? errCode : 'invalid';
    const loc = isAndroid
      ? `${getAppCallbackBaseUrl(env, url)}?error=${encodeURIComponent(safeCode)}`
      : `/?auth_error=${encodeURIComponent(safeCode)}`;
    const res = new Response(null, {
      status: 302,
      headers: {
        location: loc,
        'cache-control': 'no-store, no-cache, private, must-revalidate',
        'referrer-policy': 'no-referrer'
      }
    });
    res.headers.append('set-cookie', `oauth_state=; ${cookieOpts(url, 0)}`);
    return res;
  };

  if (url.searchParams.get('error')) {
    if (env.DB && state && parsedState && teq(getCookie(req, 'oauth_state'), state)) {
      try {
        await env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=?').bind(await sha256(state)).run();
      } catch {}
    }
    return fail('denied');
  }
  if (!env.DB) return fail('invalid');
  if (!code || !state || !parsedState || !teq(getCookie(req, 'oauth_state'), state)) return fail('invalid');
  const st = await env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=? AND expires_at>? RETURNING verifier').bind(await sha256(state), now).first();
  if (!st) return fail('state');
  const redirect = `${env.APP_URL || url.origin}/api/auth/google/callback`;
  let tr;
  try {
    tr = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: redirect, grant_type: 'authorization_code', code_verifier: st.verifier }),
      signal: AbortSignal.timeout(8000)
    });
  } catch {
    return fail('token');
  }
  if (!tr.ok) return fail('token');
  let claims;
  try {
    claims = decodeJwt((await tr.json()).id_token || '..');
  } catch {
    return fail('token');
  }
  const okIss = ['https://accounts.google.com', 'accounts.google.com'].includes(claims.iss);
  if (!okIss || claims.aud !== env.GOOGLE_CLIENT_ID || (!Number.isFinite(claims.exp) || claims.exp < nowS()) || claims.email_verified !== true || typeof claims.sub !== 'string' || !isEmail(claims.email)) return fail('claims');
  const uid = await upsertUser(env, { email: claims.email, name: claims.name, sub: claims.sub });
  let suspended = false;
  let admStatus = { isAdmin: false, isPrimaryAdmin: false, adminTier: null, role: 'user' };
  try {
    suspended = await isUserSuspended(env, uid, claims.email, true);
    if (!suspended) admStatus = await resolveAdminStatus(env, uid, claims.email, true);
  } catch {
    return fail('invalid');
  }
  if (suspended) return fail('denied');
  const sess = await sessionCookie(env, url, uid, { email: claims.email, name: claims.name, isAdmin: admStatus.isAdmin, isPrimaryAdmin: admStatus.isPrimaryAdmin, adminTier: admStatus.adminTier, role: admStatus.role });

  if (isAndroid) {
    const rawExchangeCode = rand(32); // 256-bit cryptographic one-time code
    const codeHash = await sha256Hex(rawExchangeCode);
    const tokenEnc = await encryptAppExchangeToken(secret, rawExchangeCode, codeHash, sess.token);
    const createdAt = nowS();
    const expiresAt = createdAt + APP_AUTH_CODE_TTL_S;
    const insertCode = () => env.DB.prepare(
      'INSERT INTO app_auth_codes(code_hash,user_id,session_id_hash,token_enc,expires_at,created_at,consumed_at) VALUES(?,?,?,?,?,?,NULL)'
    ).bind(codeHash, uid, sess.sidHash, tokenEnc, expiresAt, createdAt).run();
    try {
      await insertCode();
    } catch (err) {
      if (!/no such table:\s*app_auth_codes/i.test(String(err?.message || ''))) {
        return fail('invalid');
      }
      try {
        await ensureAppAuthCodesTable(env);
        await insertCode();
      } catch {
        return fail('invalid');
      }
    }
    const response = new Response(null, {
      status: 302,
      headers: {
        location: `${getAppCallbackBaseUrl(env, url)}?code=${encodeURIComponent(rawExchangeCode)}`,
        'cache-control': 'no-store, no-cache, private, must-revalidate',
        'referrer-policy': 'no-referrer'
      }
    });
    response.headers.append('set-cookie', `oauth_state=; ${cookieOpts(url, 0)}`);
    return response;
  }

  const response = new Response(null, { status: 302, headers: { location: `/#login_token=${encodeURIComponent(sess.token)}`, 'set-cookie': sess.cookie, 'cache-control': 'no-store' } });
  response.headers.append('set-cookie', `oauth_state=; ${cookieOpts(url, 0)}`);
  return response;
}

async function appAuthExchange(req, env) {
  const secret = getAuthSecret(env);
  if (!env || !env.DB) {
    throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  }
  await rateLimit(env, `ip:app_exchange:${clientIp(req)}`, 15, 300, true, { strict: true });

  const b = await readJson(req);
  const rawCode = typeof b.code === 'string' ? b.code.trim() : '';
  if (!isValidAppExchangeCode(rawCode)) {
    throw new HttpError(400, 'کد احراز هویت نامعتبر است.');
  }

  const codeHash = await sha256Hex(rawCode);
  const now = nowS();
  let consumed = null;
  try {
    consumed = await env.DB.prepare(
      'UPDATE app_auth_codes SET consumed_at=? WHERE code_hash=? AND consumed_at IS NULL AND expires_at>? AND created_at<=? AND (expires_at - created_at)<=? RETURNING code_hash, user_id, session_id_hash, token_enc, created_at, expires_at'
    ).bind(now, codeHash, now, now + 5, APP_AUTH_CODE_TTL_S).first();
  } catch (err) {
    if (/no such table:\s*app_auth_codes/i.test(String(err?.message || ''))) {
      throw new HttpError(401, 'کد احراز هویت نامعتبر، منقضی یا قبلاً استفاده شده است.');
    }
    throw new HttpError(503, 'خطا در بررسی کد احراز هویت.');
  }

  if (!consumed) {
    throw new HttpError(401, 'کد احراز هویت نامعتبر، منقضی یا قبلاً استفاده شده است.');
  }

  // پاک‌سازی فوری محتوای رمزنگاری‌شده پس از مصرف اتمیک کد
  try {
    await env.DB.prepare("UPDATE app_auth_codes SET token_enc='' WHERE code_hash=?").bind(codeHash).run();
  } catch {}

  const sessionIdHash = String(consumed.session_id_hash || '');
  if (!sessionIdHash || isSessionRevoked(sessionIdHash)) {
    throw new HttpError(401, 'نشست کاربری معتبر نیست یا باطل شده است.');
  }

  let sRow = null;
  try {
    sRow = await env.DB.prepare(
      'SELECT s.id_hash, s.user_id, s.expires_at, u.id, u.email, u.name FROM sessions s INNER JOIN users u ON u.id = s.user_id WHERE s.id_hash=? AND s.user_id=? AND s.expires_at>? LIMIT 1'
    ).bind(sessionIdHash, consumed.user_id, now).first();
  } catch {
    throw new HttpError(503, 'خطا در بررسی اعتبار نشست.');
  }

  if (!sRow || !sRow.id || !sRow.email) {
    markSessionRevoked(sessionIdHash);
    sessionUserCache.delete(sessionIdHash);
    throw new HttpError(401, 'نشست کاربری معتبر نیست یا باطل شده است.');
  }

  if (await isUserSuspended(env, sRow.id, sRow.email, true)) {
    markSessionRevoked(sessionIdHash);
    sessionUserCache.delete(sessionIdHash);
    try {
      await env.DB.prepare('DELETE FROM sessions WHERE id_hash=?').bind(sessionIdHash).run();
    } catch {}
    throw new HttpError(403, 'حساب کاربری شما مسدود شده است.');
  }

  const token = await decryptAppExchangeToken(secret, rawCode, codeHash, consumed.token_enc);
  if (!token) {
    throw new HttpError(401, 'نشست کاربری معتبر نیست یا باطل شده است.');
  }

  const verified = await verifySignedToken(env, token);
  if (
    !verified ||
    !verified.sid ||
    !verified.user ||
    !teq(await sha256(verified.sid), sessionIdHash) ||
    String(verified.user.id) !== String(sRow.id) ||
    cleanEmail(verified.user.email) !== cleanEmail(sRow.email)
  ) {
    markSessionRevoked(sessionIdHash);
    sessionUserCache.delete(sessionIdHash);
    throw new HttpError(401, 'نشست کاربری معتبر نیست یا باطل شده است.');
  }

  const admStatus = await resolveAdminStatus(env, sRow.id, sRow.email, true);
  return json({
    ok: true,
    token,
    expiresAt: Number(sRow.expires_at),
    user: {
      id: sRow.id,
      email: sRow.email,
      name: sRow.name || sRow.email.split('@')[0],
      isAdmin: Boolean(admStatus.isAdmin),
      isPrimaryAdmin: Boolean(admStatus.isPrimaryAdmin),
      adminTier: admStatus.adminTier || null,
      role: admStatus.isAdmin ? 'admin' : 'user'
    }
  }, 200);
}

async function appAuthCallbackPage(req, env, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: {
        ...SEC_HEADERS,
        allow: 'GET, HEAD',
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store, no-cache, private, must-revalidate',
        'referrer-policy': 'no-referrer',
        'x-frame-options': 'DENY'
      }
    });
  }
  if (env && env.DB) {
    await rateLimit(env, `ip:app_callback:${clientIp(req)}`, 30, 300, true, { strict: true });
  }

  const rawCode = (url.searchParams.get('code') || '').trim();
  const rawError = (url.searchParams.get('error') || '').trim().toLowerCase();
  const hasCode = Boolean(rawCode);
  const validCode = hasCode && isValidAppExchangeCode(rawCode);
  const hasError = !hasCode && Boolean(rawError);

  let status = 200;
  let title = 'بازگشت به اپلیکیشن دارایی من';
  let message = 'ورود با موفقیت انجام شد. اگر اپلیکیشن به‌صورت خودکار باز نشد، روی دکمه زیر بزنید یا به برنامه بازگردید.';
  let actionHtml = '';

  if (validCode) {
    const pkg = isValidAndroidPackageName(env?.ANDROID_PACKAGE_NAME) ? env.ANDROID_PACKAGE_NAME.trim() : '';
    if (pkg) {
      let targetHost = url.host;
      if (env && typeof env.APP_URL === 'string' && env.APP_URL.trim()) {
        try {
          targetHost = new URL(env.APP_URL.trim()).host;
        } catch {}
      }
      const intentUri = `intent://${targetHost}/auth/app-callback?code=${encodeURIComponent(rawCode)}#Intent;scheme=https;package=${pkg};end`;
      actionHtml = `<a class="btn" href="${esc(intentUri)}" rel="noreferrer noopener">باز کردن اپلیکیشن دارایی من</a>`;
    }
  } else if (hasError) {
    title = 'ورود تکمیل نشد';
    message = APP_AUTH_ERROR_MESSAGES[rawError] || APP_AUTH_ERROR_MESSAGES.invalid;
  } else {
    status = 400;
    title = 'درخواست نامعتبر';
    message = APP_AUTH_ERROR_MESSAGES.invalid;
  }

  const html = `<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow"><title>${esc(title)}</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0e1412;color:#f3f5f4;font-family:Tahoma,Arial,sans-serif;padding:24px;box-sizing:border-box}.card{max-width:420px;width:100%;background:#17211d;border:1px solid #263630;border-radius:18px;padding:24px;text-align:center}h1{font-size:18px;margin:0 0 12px}p{font-size:14px;line-height:1.9;color:#b9c7c1;margin:0 0 18px}.btn{display:inline-block;background:#d7ff61;color:#101a16;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:12px;font-size:14px}</style></head><body><main class="card"><h1>${esc(title)}</h1><p>${esc(message)}</p>${actionHtml}</main></body></html>`;

  return new Response(req.method === 'HEAD' ? null : html, {
    status,
    headers: {
      ...SEC_HEADERS,
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store, no-cache, private, must-revalidate',
      'cdn-cache-control': 'no-store',
      'cloudflare-cdn-cache-control': 'no-store',
      'pragma': 'no-cache',
      'expires': '0',
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex, nofollow',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'x-frame-options': 'DENY'
    }
  });
}

function androidAssetLinksResponse(req, env) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: {
        allow: 'GET, HEAD',
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        ...SEC_HEADERS
      }
    });
  }
  const links = buildAndroidAssetLinks(env);
  if (!links.configured) {
    return json({ error: 'تنظیمات Android App Links روی سرور کامل نیست.' }, 503, {
      'cache-control': 'no-store, no-cache, private, must-revalidate'
    });
  }
  const body = req.method === 'HEAD' ? null : JSON.stringify(links.statements);
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=300',
      ...SEC_HEADERS
    }
  });
}

// ---------- داده‌های کاربر و مدیریت سبد ----------
async function readJson(req) {
  const reader = req.body?.getReader(); let text = '', size = 0; const decoder = new TextDecoder();
  if (reader) while (true) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength; if (size > 262144) { await reader.cancel(); throw new HttpError(413, 'حجم داده زیاد است.'); } text += decoder.decode(value, { stream: true }); }
  text += decoder.decode();
  try { const o = JSON.parse(text || '{}'); if (!o || typeof o !== 'object' || Array.isArray(o)) throw 0; return o; } catch { throw new HttpError(400, 'درخواست نامعتبر است.'); }
}
export async function loadData(env, uid, forceDb = false) {
  if (!env || !env.DB) {
    throw new HttpError(503, 'دیتابیس موقتاً در دسترس نیست؛ همگام‌سازی متوقف شد.');
  }
  const now = nowS();
  const cached = userDataCache.get(uid);
  if (!forceDb && cached && now < cached.exp) {
    // در پنجره بسیار کوتاه ۵ ثانیه‌ای از کش حافظه بخوان؛ پس از آن فقط با ۱ خواندن PK روی updated_at تغییرات دستگاه‌های دیگر را بررسی کن
    if (now - (cached.revCheckedAt || 0) < 5) {
      return cached.val;
    }
    let revRow;
    try {
      revRow = await env.DB.prepare('SELECT updated_at FROM user_data WHERE user_id=?').bind(uid).first();
      let resolvedTargetUid = uid;
      if (!revRow && await canInheritLegacyAdminRoot(env, uid)) {
        revRow = await env.DB.prepare('SELECT updated_at FROM user_data WHERE user_id=?').bind('admin_root').first();
        if (revRow) resolvedTargetUid = 'admin_root';
      }
      cached.targetUid = resolvedTargetUid;
    } catch (err) {
      console.error('loadData revision check D1 error:', err?.message);
      throw new HttpError(503, 'خطا در بررسی نسخه اطلاعات حساب در دیتابیس.');
    }
    const dbExists = Boolean(revRow);
    const dbRev = revRow ? (Number(revRow.updated_at) || 0) : 0;
    const cachedRev = Number(cached.val?.updatedAt) || 0;
    // اگر از آخرین بررسی تغییر نکرده باشد و وضعیت وجودی یکسان باشد، بدون خواندن ستون‌های بزرگ و هشدارها پاسخ را برگردان
    if (dbExists === Boolean(cached.val?.exists) && dbRev === cachedRev) {
      cached.revCheckedAt = now;
      cached.exp = now + 900;
      return cached.val;
    }
    // در غیر این صورت (تغییر در Isolate یا دستگاه دیگر) بلافاصله کش بی‌اعتبار می‌شود
    userDataCache.delete(uid);
  }

  let usedAdminRoot = false;
  let d = null;
  try {
    d = await env.DB.prepare('SELECT holdings,watch,featured,settings,updated_at FROM user_data WHERE user_id=?').bind(uid).first();
    if (!d && await canInheritLegacyAdminRoot(env, uid)) {
      d = await env.DB.prepare('SELECT holdings,watch,featured,settings,updated_at FROM user_data WHERE user_id=?').bind('admin_root').first();
      if (d) usedAdminRoot = true;
    }
  } catch (err) {
    console.error('loadData user_data D1 error:', err?.message);
    throw new HttpError(503, 'خطا در دریافت اطلاعات حساب از دیتابیس.');
  }

  const loadAlertRowsFor = async (targetUid) => {
    try {
      const al = await env.DB.prepare(`SELECT a.id,asset_id,direction,price,triggered_at,a.attempts,COALESCE(c.currency,'IRT') AS currency FROM alerts a LEFT JOIN alert_units c ON c.alert_id=a.id WHERE user_id=? ORDER BY created_at,a.id`).bind(targetUid).all();
      return al.results || [];
    } catch (err) {
      const msg = String(err?.message || '');
      // فقط در صورت نبود جدول یا ستون اختیاری قدیمی به کوئری ساده برگرد؛ خطای واقعی دیتابیس نباید سایلنت شود
      if (/no such table:\s*alert_units|no such column/i.test(msg)) {
        try {
          const al2 = await env.DB.prepare(`SELECT id,asset_id,direction,price,triggered_at FROM alerts WHERE user_id=? ORDER BY created_at,id`).bind(targetUid).all();
          return (al2.results || []).map(r => ({ ...r, attempts: 0, currency: 'IRT' }));
        } catch (err2) {
          console.error('loadData alerts fallback D1 error:', err2?.message);
          throw new HttpError(503, 'خطا در دریافت هشدارهای حساب از دیتابیس.');
        }
      }
      console.error('loadData alerts D1 error:', err?.message);
      throw new HttpError(503, 'خطا در دریافت هشدارهای حساب از دیتابیس.');
    }
  };
  let alertRows = await loadAlertRowsFor(uid);
  let alertPrefix = uid + ':';
  if (!alertRows.length && usedAdminRoot) {
    alertRows = await loadAlertRowsFor('admin_root');
    alertPrefix = 'admin_root:';
  }
  const alerts = alertRows.map((a) => ({
    id: String(a.id || '').startsWith(alertPrefix) ? a.id.slice(alertPrefix.length) : String(a.id || ''),
    assetId: a.asset_id,
    direction: a.direction,
    price: a.price,
    currency: a.currency || 'IRT',
    attempts: a.attempts || 0,
    triggeredAt: a.triggered_at ? a.triggered_at * 1000 : null
  }));
  const safeParse = (str, def) => { try { return JSON.parse(str || '') || def; } catch { return def; } };
  const exists = Boolean(d) || alerts.length > 0;
  const res = !d
    ? {
        ok: true,
        status: exists ? 'loaded' : 'empty',
        exists,
        updatedAt: 0,
        data: { holdings: [], watch: [], featured: [], alerts, settings: {} }
      }
    : {
        ok: true,
        status: 'loaded',
        exists: true,
        updatedAt: Number(d.updated_at) || 0,
        data: {
          holdings: safeParse(d.holdings, []),
          watch: safeParse(d.watch, []),
          featured: safeParse(d.featured, []),
          alerts,
          settings: safeParse(d.settings, {})
        }
      };
  userDataCache.set(uid, { val: res, exp: now + 900, revCheckedAt: now, targetUid: usedAdminRoot ? 'admin_root' : uid });
  return res;
}
export async function saveData(env, uid, body) {
  if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  const c = cleanData(body);
  try {
    validateTransactions(c.holdings);
  } catch (e) {
    throw new HttpError(400, e?.message || 'معامله معتبر نیست.');
  }
  if (c.holdings.length !== (body.holdings || []).length || c.alerts.length !== (body.alerts || []).length) throw new HttpError(400, 'بعضی رکوردها معتبر نیستند؛ داده ذخیره نشد.');
  if (new Set(c.holdings.map(x => x.id)).size !== c.holdings.length || new Set(c.alerts.map(x => x.id)).size !== c.alerts.length) throw new HttpError(400, 'شناسه تکراری است.');

  const hasBaseRev = body.baseRevision !== undefined && body.baseRevision !== null;
  const baseRev = hasBaseRev ? Number(body.baseRevision) : null;
  const cachedEntry = userDataCache.get(uid);
  const hasWarmCache = Boolean(cachedEntry && nowS() < cachedEntry.exp);
  let prev = hasWarmCache ? cachedEntry.val : null;
  let ownRev = 0;
  let expectedRev = 0;

  if (hasBaseRev || hasWarmCache) {
    let curRow;
    try {
      curRow = await env.DB.prepare('SELECT updated_at FROM user_data WHERE user_id=?').bind(uid).first();
      ownRev = curRow ? (Number(curRow.updated_at) || 0) : 0;
      expectedRev = ownRev;
      if (!curRow && await canInheritLegacyAdminRoot(env, uid)) {
        const admRow = await env.DB.prepare('SELECT updated_at FROM user_data WHERE user_id=?').bind('admin_root').first();
        expectedRev = admRow ? (Number(admRow.updated_at) || 0) : 0;
      }
    } catch (err) {
      console.error('saveData revision check D1 error:', err?.message);
      throw new HttpError(503, 'خطا در بررسی نسخه اطلاعات در دیتابیس.');
    }
  } else {
    prev = await loadData(env, uid, true);
    const loadedTargetUid = userDataCache.get(uid)?.targetUid || uid;
    expectedRev = Number(prev.updatedAt) || 0;
    ownRev = loadedTargetUid === uid ? expectedRev : 0;
  }

  if (hasBaseRev && (!Number.isFinite(baseRev) || baseRev !== expectedRev)) {
    const latest = await loadData(env, uid, true);
    throw new HttpError(409, 'نسخه داده‌های شما قدیمی است؛ اطلاعات جدید دریافت شد.', { data: latest.data, updatedAt: latest.updatedAt });
  }

  const t = Math.max(Date.now() * 1000 + randInt(1000), expectedRev + 1);
  if (!prev || (hasWarmCache && Number(prev.updatedAt || 0) !== expectedRev)) {
    prev = await loadData(env, uid, true);
  }

  const prevAlertsSig = JSON.stringify((prev.data?.alerts || []).map(a => [a.id, a.assetId, a.direction, a.price, a.currency, Boolean(a.triggeredAt)]));
  const newAlertsSig = JSON.stringify(c.alerts.map(a => [a.id, a.assetId, a.direction, a.price, a.currency, Boolean(a.triggeredAt)]));
  const alertsChanged = prevAlertsSig !== newAlertsSig;

  const hJson = JSON.stringify(c.holdings);
  const wJson = JSON.stringify(c.watch);
  const fJson = JSON.stringify(c.featured);
  const sJson = JSON.stringify(c.settings);

  const alertStmts = [];
  const alertUnitStmts = [];
  if (alertsChanged) {
    const ids = c.alerts.map(a => uid + ':' + a.id);
    alertStmts.push(env.DB.prepare(`DELETE FROM alerts WHERE user_id=?${ids.length ? ' AND id NOT IN (' + ids.map(() => '?').join(',') + ')' : ''}`).bind(uid, ...ids));
    for (const a of c.alerts) {
      const aid = uid + ':' + a.id;
      const trigSec = a.triggeredAt ? (a.triggeredAt > 2000000000 ? Math.floor(a.triggeredAt / 1000) : Math.floor(a.triggeredAt)) : null;
      const same = 'alerts.asset_id=excluded.asset_id AND alerts.direction=excluded.direction AND alerts.price=excluded.price';
      alertStmts.push(env.DB.prepare(`INSERT INTO alerts(id,user_id,asset_id,direction,price,triggered_at,created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET triggered_at=CASE WHEN ${same} THEN COALESCE(alerts.triggered_at,excluded.triggered_at) ELSE excluded.triggered_at END,attempts=CASE WHEN ${same} THEN alerts.attempts ELSE 0 END,asset_id=excluded.asset_id,direction=excluded.direction,price=excluded.price WHERE alerts.user_id=excluded.user_id`).bind(aid, uid, a.assetId, a.direction, a.price, trigSec, nowS()));
      alertUnitStmts.push(env.DB.prepare(`INSERT INTO alert_units(alert_id,currency) VALUES(?,?) ON CONFLICT(alert_id) DO UPDATE SET currency=excluded.currency`).bind(aid, a.currency));
    }
  }

  if (hasBaseRev) {
    const wr = ownRev === 0
      ? await env.DB.prepare('INSERT OR IGNORE INTO user_data(user_id,holdings,watch,featured,settings,updated_at) VALUES(?,?,?,?,?,?)')
          .bind(uid, hJson, wJson, fJson, sJson, t).run()
      : await env.DB.prepare('UPDATE user_data SET holdings=?,watch=?,featured=?,settings=?,updated_at=? WHERE user_id=? AND updated_at=?')
          .bind(hJson, wJson, fJson, sJson, t, uid, ownRev).run();
    if (!wr || !wr.meta || wr.meta.changes !== 1) {
      const latest = await loadData(env, uid, true);
      throw new HttpError(409, 'نسخه داده‌های شما قدیمی است؛ اطلاعات جدید دریافت شد.', { data: latest.data, updatedAt: latest.updatedAt });
    }
    if (alertStmts.length) {
      try {
        await env.DB.batch([...alertStmts, ...alertUnitStmts]);
      } catch {
        try {
          await ensureLegacyAlertSchema(env);
          await env.DB.batch([...alertStmts, ...alertUnitStmts]);
        } catch {
          try { await env.DB.batch(alertStmts); } catch {}
        }
      }
    }
  } else {
    const stmts = [
      env.DB.prepare('INSERT INTO user_data(user_id,holdings,watch,featured,settings,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET holdings=excluded.holdings,watch=excluded.watch,featured=excluded.featured,settings=excluded.settings,updated_at=excluded.updated_at')
        .bind(uid, hJson, wJson, fJson, sJson, t),
      ...alertStmts
    ];
    try {
      await env.DB.batch([...stmts, ...alertUnitStmts]);
    } catch {
      try {
        await ensureLegacyAlertSchema(env);
        await env.DB.batch([...stmts, ...alertUnitStmts]);
      } catch {
        await env.DB.batch(stmts);
      }
    }
  }

  if (alertsChanged) {
    hasActiveAlertsCache = c.alerts.some(a => !a.triggeredAt) ? true : null;
    hasActiveAlertsCacheTime = nowS();
  }

  const prevAlertsMap = new Map((prev.data?.alerts || []).map(a => [a.id, a]));
  const mergedAlerts = c.alerts.map(a => {
    const old = prevAlertsMap.get(a.id);
    const same = old && old.assetId === a.assetId && old.direction === a.direction && old.price === a.price;
    const trigMs = a.triggeredAt ? (a.triggeredAt > 2000000000 ? a.triggeredAt : a.triggeredAt * 1000) : null;
    return { ...a, attempts: same ? (old.attempts || 0) : 0, triggeredAt: same ? (old.triggeredAt || trigMs || null) : (trigMs || null) };
  });
  const updatedVal = {
    ok: true,
    status: 'loaded',
    exists: true,
    updatedAt: t,
    data: { holdings: c.holdings, watch: c.watch, featured: c.featured, alerts: mergedAlerts, settings: c.settings }
  };
  userDataCache.set(uid, { val: updatedVal, exp: nowS() + 900, revCheckedAt: nowS(), targetUid: uid });
  return updatedVal;
}

export async function transferUserAssetsSafely(env, opts = {}) {
  if (!env || !env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  const rawSource = String(opts.source || '').trim();
  const rawTarget = String(opts.target || '').trim();
  const dryRun = Boolean(opts.dryRun);
  if (!rawSource || !rawTarget) {
    throw new HttpError(400, 'شناسه یا ایمیل حساب مبدا و حساب مقصد الزامی است.');
  }

  const resolveAccountRef = async (rawRef, roleLabel) => {
    const cleanRef = String(rawRef).trim();
    const lowerRef = cleanRef.toLowerCase();
    let userRow = null;
    try {
      userRow = await env.DB.prepare('SELECT id, email, name FROM users WHERE LOWER(id)=? OR LOWER(email)=? LIMIT 1')
        .bind(lowerRef, lowerRef)
        .first();
    } catch (err) {
      console.error(`transferUserAssetsSafely lookup (${roleLabel}) D1 err:`, err?.message);
      throw new HttpError(503, 'خطا در بررسی اطلاعات حساب در دیتابیس.');
    }
    if (userRow && userRow.id) {
      return { userId: String(userRow.id), email: cleanEmail(userRow.email || ''), name: userRow.name || '' };
    }
    let udCheck = null;
    try {
      udCheck = await env.DB.prepare('SELECT user_id FROM user_data WHERE LOWER(user_id)=? LIMIT 1').bind(lowerRef).first();
    } catch {}
    if (udCheck && udCheck.user_id) {
      return { userId: String(udCheck.user_id), email: isEmail(lowerRef) ? lowerRef : '', name: '' };
    }
    let alCheck = null;
    try {
      alCheck = await env.DB.prepare('SELECT user_id FROM alerts WHERE LOWER(user_id)=? LIMIT 1').bind(lowerRef).first();
    } catch {}
    if (alCheck && alCheck.user_id) {
      return { userId: String(alCheck.user_id), email: isEmail(lowerRef) ? lowerRef : '', name: '' };
    }
    throw new HttpError(404, roleLabel === 'source' ? 'حساب مبدا یافت نشد.' : 'حساب مقصد یافت نشد.');
  };

  const srcAcct = await resolveAccountRef(rawSource, 'source');
  const tgtAcct = await resolveAccountRef(rawTarget, 'target');
  if (srcAcct.userId.toLowerCase() === tgtAcct.userId.toLowerCase()) {
    throw new HttpError(400, 'حساب مبدا و مقصد نمی‌توانند یکسان باشند.');
  }

  const readUserSnapshot = async (uid) => {
    const udRow = await env.DB.prepare('SELECT holdings, watch, featured, settings, updated_at FROM user_data WHERE user_id=?')
      .bind(uid)
      .first();
    let alertRows = [];
    try {
      const al = await env.DB.prepare(
        "SELECT a.id, a.asset_id, a.direction, a.price, a.triggered_at, a.attempts, a.created_at, COALESCE(c.currency,'IRT') AS currency FROM alerts a LEFT JOIN alert_units c ON c.alert_id=a.id WHERE a.user_id=? ORDER BY a.created_at, a.id"
      ).bind(uid).all();
      alertRows = al?.results || [];
    } catch {
      try {
        const al2 = await env.DB.prepare(
          'SELECT id, asset_id, direction, price, triggered_at, attempts, created_at FROM alerts WHERE user_id=? ORDER BY created_at, id'
        ).bind(uid).all();
        alertRows = (al2?.results || []).map((r) => ({ ...r, currency: 'IRT' }));
      } catch {
        alertRows = [];
      }
    }
    const safeArr = (raw) => {
      try {
        const p = JSON.parse(raw || '[]');
        return Array.isArray(p) ? p : [];
      } catch {
        return [];
      }
    };
    const safeObj = (raw) => {
      try {
        const p = JSON.parse(raw || '{}');
        return (p && typeof p === 'object' && !Array.isArray(p)) ? p : {};
      } catch {
        return {};
      }
    };
    return {
      existsInUserData: Boolean(udRow),
      updatedAt: Number(udRow?.updated_at || 0),
      holdings: safeArr(udRow?.holdings),
      watch: safeArr(udRow?.watch),
      featured: safeArr(udRow?.featured),
      settings: safeObj(udRow?.settings),
      alerts: alertRows,
      rawRow: udRow || null
    };
  };

  const srcSnap = await readUserSnapshot(srcAcct.userId);
  const tgtSnap = await readUserSnapshot(tgtAcct.userId);

  const holdingSig = (h) => [
    String(h?.assetId || '').trim().toLowerCase(),
    String(h?.side || 'buy').trim().toLowerCase(),
    Number(h?.qty) || 0,
    Number(h?.buyPrice) || 0,
    String(h?.wallet || '').trim(),
    String(h?.date || '').trim(),
    Number(h?.fee) || 0,
    String(h?.note || '').trim()
  ].join('|');

  const seenHoldingIds = new Set(tgtSnap.holdings.map((h) => String(h?.id || '').trim()).filter(Boolean));
  const seenHoldingSigs = new Set(tgtSnap.holdings.map(holdingSig));
  const mergedHoldings = [...tgtSnap.holdings];
  let addedHoldings = 0;
  let skippedDuplicateHoldings = 0;

  for (const h of srcSnap.holdings) {
    if (!h || typeof h !== 'object') continue;
    const hId = String(h.id || '').trim();
    const sig = holdingSig(h);
    if ((hId && seenHoldingIds.has(hId)) || seenHoldingSigs.has(sig)) {
      skippedDuplicateHoldings++;
      continue;
    }
    const finalId = hId || ('tr_' + rand(8));
    seenHoldingIds.add(finalId);
    seenHoldingSigs.add(sig);
    mergedHoldings.push({ ...h, id: finalId });
    addedHoldings++;
  }

  const seenWatch = new Set(tgtSnap.watch.map((w) => String(w || '').trim().toLowerCase()).filter(Boolean));
  const mergedWatch = [...tgtSnap.watch];
  let addedWatch = 0;
  for (const w of srcSnap.watch) {
    const cleanW = String(w || '').trim();
    const lw = cleanW.toLowerCase();
    if (!cleanW || seenWatch.has(lw)) continue;
    seenWatch.add(lw);
    mergedWatch.push(cleanW);
    addedWatch++;
  }

  const adoptedFeatured = tgtSnap.featured.length === 0 && srcSnap.featured.length > 0;
  const mergedFeatured = adoptedFeatured ? [...srcSnap.featured] : [...tgtSnap.featured];

  const mergedSettings = { ...tgtSnap.settings };
  let mergedSettingsKeys = 0;
  for (const [k, v] of Object.entries(srcSnap.settings)) {
    if (!Object.hasOwn(mergedSettings, k)) {
      mergedSettings[k] = v;
      mergedSettingsKeys++;
    }
  }

  const alertSig = (a) => [
    String(a.asset_id || '').trim().toLowerCase(),
    String(a.direction || '').trim().toLowerCase(),
    Number(a.price) || 0,
    String(a.currency || 'IRT').trim().toUpperCase()
  ].join('|');
  const seenAlertSigs = new Set(tgtSnap.alerts.map(alertSig));
  const seenTargetAlertIds = new Set(tgtSnap.alerts.map((a) => String(a.id || '')));
  const alertsToInsert = [];
  let skippedDuplicateAlerts = 0;

  for (const a of srcSnap.alerts) {
    const sig = alertSig(a);
    if (seenAlertSigs.has(sig)) {
      skippedDuplicateAlerts++;
      continue;
    }
    const srcPrefix = srcAcct.userId + ':';
    const rawLocal = String(a.id || '').startsWith(srcPrefix) ? String(a.id).slice(srcPrefix.length) : String(a.id || rand(8));
    let localId = rawLocal.replace(/[^A-Za-z0-9_-]/g, '_') || rand(8);
    let targetAlertId = `${tgtAcct.userId}:${localId}`;
    while (seenTargetAlertIds.has(targetAlertId)) {
      localId = `${localId.slice(0, 24)}_${rand(4)}`;
      targetAlertId = `${tgtAcct.userId}:${localId}`;
    }
    seenTargetAlertIds.add(targetAlertId);
    seenAlertSigs.add(sig);
    alertsToInsert.push({
      id: targetAlertId,
      userId: tgtAcct.userId,
      assetId: String(a.asset_id || ''),
      direction: String(a.direction || 'above'),
      price: Number(a.price) || 0,
      triggeredAt: a.triggered_at ?? null,
      attempts: Number(a.attempts || 0),
      createdAt: Number(a.created_at || nowS()),
      currency: String(a.currency || 'IRT').toUpperCase()
    });
  }

  const wouldChange = Boolean(
    addedHoldings > 0 ||
    addedWatch > 0 ||
    adoptedFeatured ||
    mergedSettingsKeys > 0 ||
    alertsToInsert.length > 0
  );

  const summary = {
    sourceHoldings: srcSnap.holdings.length,
    targetHoldingsBefore: tgtSnap.holdings.length,
    targetHoldingsAfter: mergedHoldings.length,
    addedHoldings,
    skippedDuplicateHoldings,
    addedWatch,
    adoptedFeatured,
    mergedSettingsKeys,
    sourceAlerts: srcSnap.alerts.length,
    addedAlerts: alertsToInsert.length,
    skippedDuplicateAlerts,
    wouldChange
  };

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      backupKey: null,
      source: srcAcct,
      target: tgtAcct,
      summary
    };
  }

  const now = nowS();
  const backupKey = `backup:asset_transfer:${tgtAcct.userId}:${now}:${rand(4)}`;
  const backupPayload = {
    createdAt: now,
    actorEmail: cleanEmail(opts.actorEmail || ''),
    source: srcAcct,
    target: tgtAcct,
    summary,
    sourceSnapshot: {
      userData: srcSnap.rawRow,
      alerts: srcSnap.alerts
    },
    targetSnapshotBefore: {
      userData: tgtSnap.rawRow,
      alerts: tgtSnap.alerts
    }
  };
  const backupJson = JSON.stringify(backupPayload);

  // پشتیبان‌گیری اجباری پیش از هرگونه تغییر در حساب مقصد
  try {
    await env.DB.prepare(
      'INSERT INTO kv(k,v,updated_at) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_at=excluded.updated_at'
    ).bind(backupKey, backupJson, now).run();
  } catch (err) {
    console.error('transferUserAssetsSafely D1 backup failed:', err?.message);
    throw new HttpError(500, 'ایجاد نسخه پشتیبان پیش از انتقال ناموفق بود؛ هیچ داده‌ای تغییر نکرد.');
  }
  if (hasPricesKv(env)) {
    try {
      await env.PRICES_KV.put(backupKey, backupJson, { expirationTtl: 60 * 60 * 24 * 30 });
    } catch {}
  }

  if (wouldChange) {
    const revBump = Math.max(Date.now() * 1000 + randInt(1000), tgtSnap.updatedAt + 1);
    const stmts = [];
    if (tgtSnap.existsInUserData) {
      stmts.push(
        env.DB.prepare('UPDATE user_data SET holdings=?, watch=?, featured=?, settings=?, updated_at=? WHERE user_id=?')
          .bind(
            JSON.stringify(mergedHoldings),
            JSON.stringify(mergedWatch),
            JSON.stringify(mergedFeatured),
            JSON.stringify(mergedSettings),
            revBump,
            tgtAcct.userId
          )
      );
    } else {
      stmts.push(
        env.DB.prepare('INSERT INTO user_data(user_id, holdings, watch, featured, settings, updated_at) VALUES(?,?,?,?,?,?)')
          .bind(
            tgtAcct.userId,
            JSON.stringify(mergedHoldings),
            JSON.stringify(mergedWatch),
            JSON.stringify(mergedFeatured),
            JSON.stringify(mergedSettings),
            revBump
          )
      );
    }

    const unitStmts = [];
    for (const al of alertsToInsert) {
      stmts.push(
        env.DB.prepare(
          'INSERT OR IGNORE INTO alerts(id, user_id, asset_id, direction, price, triggered_at, attempts, created_at) VALUES(?,?,?,?,?,?,?,?)'
        ).bind(al.id, al.userId, al.assetId, al.direction, al.price, al.triggeredAt, al.attempts, al.createdAt)
      );
      unitStmts.push(
        env.DB.prepare('INSERT OR IGNORE INTO alert_units(alert_id, currency) VALUES(?,?)').bind(al.id, al.currency)
      );
    }

    try {
      await env.DB.batch([...stmts, ...unitStmts]);
    } catch {
      await env.DB.batch(stmts);
    }
  }

  userDataCache.delete(tgtAcct.userId);
  userDataCache.delete(srcAcct.userId);
  inMemoryAdminStats = null;
  inMemoryAdminStatsTime = 0;

  return {
    ok: true,
    dryRun: false,
    backupKey,
    source: srcAcct,
    target: tgtAcct,
    summary
  };
}
async function deleteAccount(env, user) {
  const emailLower = cleanEmail(user?.email || '');
  const primaryAdm = await getResolvedPrimaryAdminEmail(env, true);
  if (user && (user.isPrimaryAdmin || (primaryAdm && emailLower === primaryAdm) || String(user.id || '').toLowerCase() === 'admin_root')) {
    throw new HttpError(403, 'حساب مدیر اصلی سیستم قابل حذف نیست.');
  }
  if (!env || !env.DB) {
    throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  }
  userDataCache.delete(user.id);
  const uidLower = String(user.id || '').toLowerCase();
  for (const [k, v] of sessionUserCache) {
    const cu = v?.user || v?.val;
    if (String(cu?.id || '').toLowerCase() === uidLower || (emailLower && cleanEmail(cu?.email || '') === emailLower)) {
      sessionUserCache.delete(k);
      markSessionRevoked(k);
    }
  }
  inMemoryAdminStats = null;
  inMemoryAdminStatsTime = 0;
  hasActiveAlertsCache = null;
  hasActiveAlertsCacheTime = 0;
  invalidateAdminRoleCache();
  for (const auxSql of [
    'DELETE FROM alert_units WHERE alert_id IN (SELECT id FROM alerts WHERE user_id=?)',
    'DELETE FROM alert_state WHERE alert_id IN (SELECT id FROM alerts WHERE user_id=?)',
    'DELETE FROM alert_delivery WHERE alert_id IN (SELECT id FROM alerts WHERE user_id=?)'
  ]) {
    try { await env.DB.prepare(auxSql).bind(user.id).run(); } catch {}
  }
  try {
    await env.DB.prepare('DELETE FROM admin_roles WHERE LOWER(user_id)=? OR LOWER(email)=?').bind(uidLower, emailLower).run();
  } catch {}
  try {
    const susp = await getSuspendedUsers(env, true);
    if (susp.delete(uidLower) || (emailLower && susp.delete(emailLower))) {
      if (emailLower) susp.delete(emailLower);
      inMemorySuspendedUsers = susp;
      inMemorySuspendedUsersTime = nowS();
      await env.DB.prepare("INSERT INTO kv(k,v,updated_at) VALUES('suspended_users',?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_at=excluded.updated_at").bind(JSON.stringify([...susp]), nowS()).run();
    }
  } catch {}
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(user.id),
    env.DB.prepare('DELETE FROM user_data WHERE user_id=?').bind(user.id),
    env.DB.prepare('DELETE FROM alerts WHERE user_id=?').bind(user.id),
    env.DB.prepare('DELETE FROM otp_codes WHERE email=?').bind(emailLower || user.email),
    env.DB.prepare('DELETE FROM users WHERE id=?').bind(user.id),
  ]);
}

// ---------- خط‌لوله دریافت قیمت، کش چندلایه (Cache API + KV Snapshot) و تاریخچه واقعی ----------
const kvGet = async (env, k) => env.DB ? env.DB.prepare('SELECT v,updated_at FROM kv WHERE k=?').bind(k).first() : null;
const kvPut = async (env, k, v, t) => env.DB ? env.DB.prepare('INSERT INTO kv(k,v,updated_at) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v,updated_at=excluded.updated_at').bind(k, JSON.stringify(v), t).run() : null;

const hasPricesKv = (env) => Boolean(env && env.PRICES_KV && typeof env.PRICES_KV.get === 'function' && typeof env.PRICES_KV.put === 'function');
let lastKvSnapshotSig = '';

function serializeLastHistoryMap(existing = {}) {
  const out = { ...(existing && typeof existing === 'object' ? existing : {}) };
  for (const [id, entry] of lastD1RecordedMap.entries()) {
    if (entry && Number(entry.price) > 0 && Number(entry.t) > 0) {
      const cleanSrc = normalizeHistorySourceTag(entry.src);
      out[id] = cleanSrc
        ? [preservePricePrecision(entry.price), Math.floor(Number(entry.t)), cleanSrc]
        : [preservePricePrecision(entry.price), Math.floor(Number(entry.t))];
    }
  }
  return out;
}

function hydrateLastHistoryFromSnapshot(snap) {
  if (!snap || typeof snap !== 'object') return;
  const lh = snap.lastHistory;
  if (lh && typeof lh === 'object') {
    for (const [id, val] of Object.entries(lh)) {
      if (lastD1RecordedMap.has(id)) continue;
      if (Array.isArray(val) && Number(val[0]) > 0 && Number(val[1]) > 0) {
        lastD1RecordedMap.set(id, { price: preservePricePrecision(val[0]), t: Math.floor(Number(val[1])), src: normalizeHistorySourceTag(val[2]) });
      } else if (val && typeof val === 'object' && Number(val.price) > 0 && Number(val.t) > 0) {
        lastD1RecordedMap.set(id, { price: preservePricePrecision(val.price), t: Math.floor(Number(val.t)), src: normalizeHistorySourceTag(val.src) });
      }
    }
  }
}

function computeSnapshotSignature(items, lastHistory = {}) {
  if (!items || typeof items !== 'object') return '';
  const keys = Object.keys(items).sort();
  const parts = [];
  for (const k of keys) {
    const it = items[k];
    if (!it || !(Number(it.price) > 0)) continue;
    parts.push(`${k}:${it.price}:${it.change ?? ''}`);
  }
  const histKeys = Object.keys(lastHistory || {}).sort();
  for (const hk of histKeys) {
    const hv = lastHistory[hk];
    if (Array.isArray(hv)) parts.push(`h_${hk}:${hv[0]}:${hv[1]}:${hv[2] || ''}`);
  }
  return parts.join('|');
}

function emptyCanonicalSnapshot() {
  return {
    version: KV_SNAPSHOT_VERSION,
    snapshotId: null,
    snapshotSeq: 0,
    updatedAt: 0,
    checkedAt: 0,
    items: {},
    feeds: {}
  };
}

function normalizeSnapshotMeta(snap) {
  if (!snap || typeof snap !== 'object') return emptyCanonicalSnapshot();
  const items = (snap.items && typeof snap.items === 'object') ? snap.items : {};
  const hasItems = Object.keys(items).length > 0;
  const updatedAt = hasItems ? (Number(snap.updatedAt) || 0) : 0;
  const checkedAt = hasItems ? (Number(snap.checkedAt || snap.updatedAt) || 0) : 0;
  const snapshotSeq = hasItems ? Math.max(1, Math.floor(Number(snap.snapshotSeq) || 1)) : 0;
  const snapshotId = hasItems
    ? (typeof snap.snapshotId === 'string' && snap.snapshotId.trim()
      ? snap.snapshotId.trim()
      : `snap_${checkedAt || updatedAt || 0}_${snapshotSeq}`)
    : null;
  return {
    version: snap.version || KV_SNAPSHOT_VERSION,
    snapshotId,
    snapshotSeq,
    updatedAt,
    checkedAt,
    items,
    feeds: snap.feeds || {},
    ...(snap.lastHistory ? { lastHistory: serializeLastHistoryMap(snap.lastHistory) } : {})
  };
}

async function readPricesKvSnapshot(env) {
  if (!hasPricesKv(env)) return null;
  try {
    const snap = await env.PRICES_KV.get(KV_SNAPSHOT_KEY, { type: 'json', cacheTtl: 60 });
    if (snap && typeof snap === 'object' && snap.items && typeof snap.items === 'object' && Object.keys(snap.items).length > 0) {
      hydrateLastHistoryFromSnapshot(snap);
      return normalizeSnapshotMeta(snap);
    }
  } catch (e) {
    console.error('KV snapshot read error:', e?.message);
  }
  return null;
}

export async function writePricesKvSnapshot(env, data, forceWrite = false) {
  if (!hasPricesKv(env) || !data || !data.items || !Object.keys(data.items).length) return false;
  const now = nowS();
  const normalized = normalizeSnapshotMeta(data);
  const lastHistory = serializeLastHistoryMap(data.lastHistory);
  data.lastHistory = lastHistory;
  const sig = computeSnapshotSignature(data.items, lastHistory);

  // جلوگیری از نوشتن تکراری Snapshot بدون تغییر در KV (حتی در کران ۵ دقیقه‌ای) مگر پس از گذشت ۳۰ دقیقه برای حفظ طراوت checkedAt
  if (lastKvWriteTime > 0 && sig && sig === lastKvSnapshotSig && (now - lastKvWriteTime < 1800)) {
    return false;
  }
  // کنترل دفعات نوشتن در KV برای رعایت کامل سقف پلن رایگان Cloudflare (۱۰۰۰ نوشتن در روز؛ کران ۵ دقیقه‌ای = حداکثر ۲۸۸ نوشتن در روز)
  if (!forceWrite && lastKvWriteTime > 0 && (now - lastKvWriteTime < 280)) {
    return false;
  }
  try {
    const payload = {
      version: KV_SNAPSHOT_VERSION,
      snapshotId: normalized.snapshotId,
      snapshotSeq: normalized.snapshotSeq,
      updatedAt: normalized.updatedAt || now,
      checkedAt: normalized.checkedAt || now,
      items: data.items,
      feeds: data.feeds || {},
      lastHistory
    };
    await env.PRICES_KV.put(KV_SNAPSHOT_KEY, JSON.stringify(payload));
    lastKvWriteTime = now;
    lastKvSnapshotSig = sig;
    return true;
  } catch (e) {
    console.error('KV snapshot write error:', e?.message);
    return false;
  }
}

function computeSparksSignature(sparks) {
  if (!sparks || typeof sparks !== 'object') return '';
  const keys = Object.keys(sparks).sort();
  const parts = [];
  for (const k of keys) {
    const pts = sparks[k]?.p;
    if (!Array.isArray(pts) || !pts.length) continue;
    const last = pts[pts.length - 1];
    parts.push(`${k}:${sparks[k]?.r || '1D'}:${pts.length}:${last[0]}:${last[1]}`);
  }
  return parts.join('|');
}

async function readSparksKvSnapshot(env) {
  if (!hasPricesKv(env)) return null;
  try {
    const snap = await env.PRICES_KV.get(SPARKS_SNAPSHOT_KEY, { type: 'json', cacheTtl: 60 });
    if (snap && typeof snap === 'object' && snap.sparks && typeof snap.sparks === 'object' && Object.keys(snap.sparks).length > 0) {
      return normalizeSparksSnapshotMeta(snap);
    }
  } catch (e) {
    console.error('KV sparks snapshot read error:', e?.message);
  }
  return null;
}

export async function writeSparksKvSnapshot(env, data, forceWrite = false) {
  if (!hasPricesKv(env) || !data || !data.sparks || !Object.keys(data.sparks).length) return false;
  const now = nowS();
  const normalized = normalizeSparksSnapshotMeta(data);
  const sig = computeSparksSignature(normalized.sparks);
  if (lastSparksKvWriteTime > 0 && sig && sig === lastSparksKvSig && (now - lastSparksKvWriteTime < 1800)) {
    return false;
  }
  if (!forceWrite && lastSparksKvWriteTime > 0 && (now - lastSparksKvWriteTime < 280)) {
    return false;
  }
  try {
    await env.PRICES_KV.put(SPARKS_SNAPSHOT_KEY, JSON.stringify(normalized));
    lastSparksKvWriteTime = now;
    lastSparksKvSig = sig;
    return true;
  } catch (e) {
    console.error('KV sparks snapshot write error:', e?.message);
    return false;
  }
}

function syncIsolateSparks(snap) {
  if (!snap || typeof snap !== 'object' || !snap.sparks || !Object.keys(snap.sparks).length) {
    return inMemorySparks;
  }
  const normalized = normalizeSparksSnapshotMeta(snap);
  const hasCur = Boolean(inMemorySparks && inMemorySparks.sparks && Object.keys(inMemorySparks.sparks).length > 0);
  const curChecked = Number(inMemorySparks?.checkedAt || inMemorySparks?.updatedAt || 0);
  const curSeq = Number(inMemorySparks?.snapshotSeq || 0);
  const nextChecked = Number(normalized.checkedAt || normalized.updatedAt || 0);
  const nextSeq = Number(normalized.snapshotSeq || 0);
  if (hasCur && (nextChecked < curChecked || (nextChecked === curChecked && nextSeq < curSeq))) {
    return inMemorySparks;
  }
  inMemorySparks = normalized;
  inMemorySparksLoadedAt = nowS();
  return inMemorySparks;
}

export const getSparks = async (env, opts = {}) => {
  const t = nowS();
  const freshnessS = getPriceFreshnessS(env);
  const force = Boolean(opts && opts.force);
  const hasCur = Boolean(inMemorySparks && inMemorySparks.sparks && Object.keys(inMemorySparks.sparks).length > 0);
  const hasCoordinator = !opts.skipCoordinator && hasPriceCoordinator(env);

  if (hasCoordinator) {
    if (!force && inMemorySparksCoordReadAt > 0 && (t - inMemorySparksCoordReadAt < COORDINATOR_READ_TTL_S)) {
      return inMemorySparks || emptySparksSnapshot();
    }
    inMemorySparksCoordReadAt = t;
    try {
      const stub = getPriceCoordinatorStub(env);
      const coordRes = await stub.fetch(new Request('https://price-coordinator.internal/sparks', { method: 'GET' }));
      if (coordRes && coordRes.ok) {
        const body = await coordRes.json();
        if (body && body.snapshot && body.snapshot.sparks && Object.keys(body.snapshot.sparks).length > 0) {
          syncIsolateSparks(body.snapshot);
          return inMemorySparks;
        }
      }
    } catch {}
  } else if (!force && hasCur && inMemorySparksLoadedAt > 0 && (t - inMemorySparksLoadedAt < Math.min(freshnessS, 30))) {
    return inMemorySparks;
  }

  const kvRefreshNeeded = !inMemorySparksLoadedAt || force || !hasCur || (t - inMemorySparksLoadedAt >= Math.min(freshnessS, 30));
  if (!opts.skipKvRead && kvRefreshNeeded) {
    inMemorySparksLoadedAt = t;
    if (hasPricesKv(env)) {
      const snap = await readSparksKvSnapshot(env);
      if (snap) {
        syncIsolateSparks(snap);
      }
    } else if (env && env.DB) {
      try {
        const row = await kvGet(env, SPARKS_SNAPSHOT_KEY);
        if (row && row.v) {
          const parsed = JSON.parse(row.v);
          if (parsed && parsed.sparks && Object.keys(parsed.sparks).length > 0) {
            if (!parsed.checkedAt) parsed.checkedAt = parsed.updatedAt || row.updated_at || 0;
            syncIsolateSparks(parsed);
          }
        }
      } catch {}
    }
  }

  return inMemorySparks || emptySparksSnapshot();
};

export function publicSparks(snap, env = null, nowOverride = null, opts = {}) {
  const t = Number.isFinite(nowOverride) ? Math.floor(nowOverride) : nowS();
  const normalized = normalizeSparksSnapshotMeta(snap);
  const count = Object.keys(normalized.sparks || {}).length;
  const checkedAt = count > 0 ? normalized.checkedAt : 0;
  const updatedAt = count > 0 ? normalized.updatedAt : 0;
  const staleAfterSec = getSnapshotStaleS(env);
  const ageSec = (count > 0 && checkedAt > 0) ? Math.max(0, t - checkedAt) : null;
  const snapshotStatus = count === 0
    ? 'empty'
    : (ageSec === null || ageSec > staleAfterSec ? 'stale' : 'fresh');
  const stale = snapshotStatus !== 'fresh';
  const unavailable = count === 0;
  const expectedCount = Number(opts?.expectedCount) || 0;
  const missingDomestic = Boolean(opts?.missingDomestic);
  const incomplete = count > 0 && (
    missingDomestic ||
    (expectedCount > 0 && count < expectedCount - Math.max(5, Math.floor(expectedCount * 0.05)))
  );
  return {
    ok: true,
    version: SPARKS_SNAPSHOT_VERSION,
    snapshotId: count > 0 ? normalized.snapshotId : null,
    snapshotSeq: count > 0 ? normalized.snapshotSeq : 0,
    updatedAt,
    checkedAt,
    ageSec,
    stale,
    staleAfterSec,
    snapshotStatus,
    unavailable,
    incomplete,
    ...(expectedCount > 0 ? { expectedCount } : {}),
    ...(unavailable ? { reason: 'no_sparks_snapshot_yet' } : {}),
    source: 'server-sparks-snapshot',
    count,
    sparks: normalized.sparks
  };
}

function buildPublicSparksResponse(sparksObj, env, now = nowS(), extraHeaders = {}, options = {}) {
  const out = publicSparks(sparksObj || emptySparksSnapshot(), env, now, options);
  const count = Number(out.count) || 0;
  const staleLimit = getSnapshotStaleS(env);
  const snapCheckedAt = Number(out.checkedAt || out.updatedAt || 0);
  const snapAge = (count > 0 && snapCheckedAt > 0) ? Math.max(0, now - snapCheckedAt) : staleLimit;
  const isFreshEnough = count > 0 && !out.stale && snapCheckedAt > 0 && snapAge <= staleLimit;
  const baseTtl = isFreshEnough
    ? Math.max(1, Math.min(SPARKS_EDGE_CACHE_MAX_TTL_S, Math.max(1, staleLimit - snapAge)))
    : 0;
  const remainingTtl = out.incomplete ? Math.min(5, baseTtl || 5) : baseTtl;
  const forceNoStore = Boolean(options && options.noStore);
  const etag = out.snapshotId ? `"${out.snapshotId}"` : '"sparks-empty"';
  const snapshotHeaders = {
    'etag': etag,
    'x-darayi-cached-at': String(now),
    'x-darayi-sparks-at': String(snapCheckedAt),
    'x-darayi-sparks-id': String(out.snapshotId || 'none'),
    'x-darayi-sparks-seq': String(out.snapshotSeq || 0),
    'x-darayi-sparks-status': String(out.snapshotStatus || 'empty')
  };

  if (forceNoStore || !isFreshEnough || out.incomplete) {
    return {
      out,
      cacheable: false,
      etag,
      snapshotAt: snapCheckedAt,
      response: json(out, 200, {
        ...extraHeaders,
        'cache-control': 'no-store, no-cache, private, must-revalidate',
        'cdn-cache-control': 'no-store',
        'cloudflare-cdn-cache-control': 'no-store',
        'pragma': 'no-cache',
        ...snapshotHeaders
      })
    };
  }

  const cacheControl = `public, max-age=${remainingTtl}, s-maxage=${remainingTtl}, stale-while-revalidate=30`;
  const cdnCacheControl = `public, max-age=${remainingTtl}, stale-while-revalidate=30`;
  return {
    out,
    cacheable: true,
    etag,
    snapshotAt: snapCheckedAt,
    response: json(out, 200, {
      ...extraHeaders,
      'cache-control': cacheControl,
      'cdn-cache-control': cdnCacheControl,
      'cloudflare-cdn-cache-control': cdnCacheControl,
      'vary': extraHeaders.vary || 'Accept-Encoding',
      ...snapshotHeaders
    })
  };
}

export function getPriceFreshnessS(env) {
  return Math.min(90, Math.max(15, Number((env && env.INLINE_REFRESH_S) || DEFAULT_PRICE_FRESHNESS_S)));
}

export function getSnapshotStaleS(env) {
  const configured = Number(env && env.PRICE_STALE_S);
  if (Number.isFinite(configured) && configured >= 60) {
    return Math.min(86400, Math.floor(configured));
  }
  return DEFAULT_SNAPSHOT_STALE_S;
}

function hasPriceCoordinator(env) {
  return Boolean(
    env &&
    env.PRICE_COORDINATOR &&
    typeof env.PRICE_COORDINATOR.idFromName === 'function' &&
    typeof env.PRICE_COORDINATOR.get === 'function'
  );
}

function getPriceCoordinatorStub(env) {
  const id = env.PRICE_COORDINATOR.idFromName('global-price-coordinator-v1');
  return env.PRICE_COORDINATOR.get(id);
}

function syncIsolateSnapshot(snap) {
  if (!snap || typeof snap !== 'object' || !snap.items || !Object.keys(snap.items).length) {
    return inMemoryPrices;
  }
  const normalized = normalizeSnapshotMeta(snap);
  const hasCur = Boolean(inMemoryPrices && inMemoryPrices.items && Object.keys(inMemoryPrices.items).length > 0);
  const curChecked = Number(inMemoryPrices?.checkedAt || inMemoryPrices?.updatedAt || 0);
  const curSeq = Number(inMemoryPrices?.snapshotSeq || 0);
  const nextChecked = Number(normalized.checkedAt || normalized.updatedAt || 0);
  const nextSeq = Number(normalized.snapshotSeq || 0);
  if (hasCur && (nextChecked < curChecked || (nextChecked === curChecked && nextSeq < curSeq))) {
    return inMemoryPrices;
  }
  hydrateLastHistoryFromSnapshot(normalized);
  inMemoryPrices = {
    version: normalized.version,
    snapshotId: normalized.snapshotId,
    snapshotSeq: normalized.snapshotSeq,
    updatedAt: normalized.updatedAt,
    checkedAt: nextChecked,
    items: normalized.items,
    feeds: normalized.feeds,
    lastHistory: serializeLastHistoryMap(normalized.lastHistory)
  };
  inMemoryPricesTime = nextChecked;
  inMemoryPricesLoadedAt = nowS();
  if (normalized.lastHistory) {
    lastKvSnapshotSig = computeSnapshotSignature(normalized.items, normalized.lastHistory);
  }
  return inMemoryPrices;
}

function buildPublicPricesResponse(pricesObj, env, now = nowS(), extraHeaders = {}, options = {}) {
  const out = publicPrices(pricesObj || emptyCanonicalSnapshot(), env, now);
  const itemCount = Object.keys(out.items || {}).length;
  const staleLimit = getSnapshotStaleS(env);
  const snapCheckedAt = Number(out.checkedAt || out.updatedAt || 0);
  const snapAge = (itemCount > 0 && snapCheckedAt > 0) ? Math.max(0, now - snapCheckedAt) : staleLimit;
  const isFreshEnough = itemCount > 0 && !out.stale && snapCheckedAt > 0 && snapAge <= staleLimit;
  const remainingTtl = isFreshEnough
    ? Math.max(1, Math.min(PRICE_EDGE_CACHE_MAX_TTL_S, Math.max(1, staleLimit - snapAge)))
    : 0;
  const forceNoStore = Boolean(options && options.noStore);
  const snapshotHeaders = {
    'x-darayi-cached-at': String(now),
    'x-darayi-snapshot-at': String(snapCheckedAt),
    'x-darayi-snapshot-id': String(out.snapshotId || 'none'),
    'x-darayi-snapshot-seq': String(out.snapshotSeq || 0),
    'x-darayi-snapshot-status': String(out.snapshotStatus || 'empty')
  };

  // اسنپ‌شات خالی، قدیمی یا درخواست صریح no-store هرگز در کش PoP ذخیره نمی‌شود
  if (forceNoStore || !isFreshEnough) {
    return {
      out,
      cacheable: false,
      snapshotAt: snapCheckedAt,
      response: json(out, 200, {
        ...extraHeaders,
        'cache-control': 'no-store, no-cache, private, must-revalidate',
        'cdn-cache-control': 'no-store',
        'cloudflare-cdn-cache-control': 'no-store',
        'pragma': 'no-cache',
        ...snapshotHeaders
      })
    };
  }

  const cacheControl = `public, max-age=${remainingTtl}, s-maxage=${remainingTtl}, stale-while-revalidate=5`;
  const cdnCacheControl = `public, max-age=${remainingTtl}, stale-while-revalidate=5`;
  return {
    out,
    cacheable: true,
    snapshotAt: snapCheckedAt,
    response: json(out, 200, {
      ...extraHeaders,
      'cache-control': cacheControl,
      'cdn-cache-control': cdnCacheControl,
      'cloudflare-cdn-cache-control': cdnCacheControl,
      'vary': extraHeaders.vary || 'Accept-Encoding',
      ...snapshotHeaders
    })
  };
}

export const getPrices = async (env, opts = {}) => {
  const t = nowS();
  const freshnessS = getPriceFreshnessS(env);
  const force = Boolean(opts && opts.force);
  const hasCur = Boolean(inMemoryPrices && inMemoryPrices.items && Object.keys(inMemoryPrices.items).length > 0);
  const hasCoordinator = !opts.skipCoordinator && hasPriceCoordinator(env);

  // ۱. منبع حقیقت مرکزی با ثبات قوی: PriceCoordinator Durable Object
  if (hasCoordinator) {
    if (!force && hasCur && inMemoryCoordinatorReadAt > 0 && (t - inMemoryCoordinatorReadAt < COORDINATOR_READ_TTL_S)) {
      return inMemoryPrices;
    }
    inMemoryCoordinatorReadAt = t;
    try {
      const stub = getPriceCoordinatorStub(env);
      const coordRes = await stub.fetch('https://price-coordinator.internal/snapshot', { method: 'GET' });
      if (coordRes && coordRes.ok) {
        const body = await coordRes.json();
        if (body && body.snapshot && body.snapshot.items && Object.keys(body.snapshot.items).length > 0) {
          syncIsolateSnapshot(body.snapshot);
          return inMemoryPrices;
        }
      }
    } catch {}
  } else if (!force && hasCur && inMemoryPricesLoadedAt > 0 && (t - inMemoryPricesLoadedAt < Math.min(freshnessS, 15))) {
    return inMemoryPrices;
  }

  // ۲. مخزن مشترک پشتیبان: Cloudflare KV یا جدول kv در D1 (بدون هیچ درخواست خارجی)
  const kvRefreshNeeded = !inMemoryKvLoaded || force || !hasCur || (t - inMemoryKvLoadedAt >= Math.min(freshnessS, 30));
  if (!opts.skipKvRead && kvRefreshNeeded) {
    inMemoryKvLoaded = true;
    inMemoryKvLoadedAt = t;
    if (hasPricesKv(env)) {
      const snap = await readPricesKvSnapshot(env);
      if (snap) {
        syncIsolateSnapshot(snap);
        lastKvSnapshotSig = computeSnapshotSignature(snap.items, snap.lastHistory);
      }
    } else if (env && env.DB) {
      try {
        const row = await kvGet(env, KV_SNAPSHOT_KEY);
        if (row && row.v) {
          const parsed = JSON.parse(row.v);
          if (parsed && parsed.items && Object.keys(parsed.items).length > 0) {
            if (!parsed.checkedAt) parsed.checkedAt = parsed.updatedAt || row.updated_at || 0;
            syncIsolateSnapshot(parsed);
          }
        }
      } catch {}
    }
  }

  return inMemoryPrices || emptyCanonicalSnapshot();
};

export function publicPrices(p, env = null, nowOverride = null) {
  const t = Number.isFinite(nowOverride) ? Math.floor(nowOverride) : nowS();
  const normalized = normalizeSnapshotMeta(p);
  const items = {};
  const checkedAt = normalized.checkedAt;
  const updatedAt = normalized.updatedAt;
  const marketOpen = isTehranMarketOpen(t);
  for (const [id, i] of Object.entries(normalized.items || {})) {
    if (!i || !(Number(i.price) > 0)) continue;
    if (i.crypto && id !== 'usdt' && i.unit !== 'USDT') continue;
    const sourceTimestamp = Number(i.sourceTimestamp) > 0 ? Number(i.sourceTimestamp) : null;
    const receivedAt = Number(i.receivedAt) > 0 ? Number(i.receivedAt) : (Number(i.t) > 0 ? Number(i.t) : checkedAt);
    const effectiveUpdatedAt = sourceTimestamp || (Number(i.t) > 0 ? Number(i.t) : receivedAt);
    const itemStale = isPriceItemStale(i, id, t);
    items[id] = {
      price: i.price,
      change: i.change,
      updatedAt: effectiveUpdatedAt,
      sourceTimestamp,
      receivedAt,
      checkedAt: Number(i.checkedAt) > 0 ? Number(i.checkedAt) : checkedAt,
      stale: itemStale,
      estimated: false,
      currency: i.unit || 'IRT',
      source: i.src || i.source || null,
      priceType: i.priceType || 'last',
      ...(i.method ? { method: i.method } : {}),
      ...(Number.isFinite(i.spreadPct) ? { spreadPct: i.spreadPct } : {}),
      ...(Number.isFinite(i.sourcesCount) ? { sourcesCount: i.sourcesCount } : {}),
      ...(i.crypto ? { kind: 'crypto', name: i.name, symbol: i.sym, volume: i.vol || 0, pair: i.pair }
        : i.kind === 'domestic' ? { kind: 'domestic', name: i.name, symbol: i.sym, cat: i.cat, marketOpen }
        : {})
    };
  }
  const itemCount = Object.keys(items).length;
  const staleAfterSec = getSnapshotStaleS(env);
  const ageSec = (itemCount > 0 && checkedAt > 0) ? Math.max(0, t - checkedAt) : null;
  const snapshotStatus = itemCount === 0
    ? 'empty'
    : (ageSec === null || ageSec > staleAfterSec ? 'stale' : 'fresh');
  const stale = snapshotStatus !== 'fresh';
  const unavailable = itemCount === 0;
  return {
    ok: true,
    version: KV_SNAPSHOT_VERSION,
    snapshotId: itemCount > 0 ? normalized.snapshotId : null,
    snapshotSeq: itemCount > 0 ? normalized.snapshotSeq : 0,
    updatedAt: itemCount > 0 ? updatedAt : 0,
    checkedAt: itemCount > 0 ? checkedAt : 0,
    ageSec,
    stale,
    staleAfterSec,
    snapshotStatus,
    unavailable,
    ...(unavailable ? { reason: 'no_snapshot_yet' } : {}),
    source: 'server-snapshot',
    marketOpen,
    sparksSnapshotId: inMemorySparks?.snapshotId || null,
    sparksUpdatedAt: Number(inMemorySparks?.updatedAt || inMemorySparks?.checkedAt || 0),
    items,
    feeds: normalized.feeds || {}
  };
}

async function fetchJSON(url, seconds = 8, cfOpts = undefined) {
  const init = {
    headers: { accept: 'application/json', 'cache-control': 'no-cache', 'user-agent': 'Darayi/1.0 (personal portfolio app)' },
    signal: AbortSignal.timeout(seconds * 1000)
  };
  if (cfOpts) init.cf = cfOpts;
  const r = await fetch(url, init);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

async function binance(path) {
  let error;
  for (const host of [BINANCE, 'https://api.binance.com/api/v3']) {
    try {
      return await fetchJSON(host + path, 3);
    } catch (e) {
      error = e;
      if (e.message && e.message.includes('403')) break;
    }
  }
  throw error || new Error('Binance unreachable');
}

function jalaliToGregorian(jy, jm, jd) {
  jy += 1595; let days = -355668 + 365 * jy + ~~(jy / 33) * 8 + ~~(((jy % 33) + 3) / 4) + jd + (jm < 7 ? (jm - 1) * 31 : (jm - 7) * 30 + 186), gy = 400 * ~~(days / 146097); days %= 146097;
  if (days > 36524) { gy += 100 * ~~(--days / 36524); days %= 36524; if (days >= 365) days++; }
  gy += 4 * ~~(days / 1461); days %= 1461; if (days > 365) { gy += ~~((days - 1) / 365); days = (days - 1) % 365; }
  let gd = days + 1, gm; const sal = [0, 31, (gy % 4 === 0 && gy % 100 !== 0) || gy % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  for (gm = 0; gm < 13 && gd > sal[gm]; gm++) gd -= sal[gm]; return [gy, gm, gd];
}

export function domesticTime(j, now = Date.now()) {
  const d = /^(\d{4})\/(\d{2})\/(\d{2})$/.exec(j?.date || ''), h = /^(\d{2}):(\d{2})$/.exec(j?.time || '');
  if (!d || !h) return null;
  const [gy, gm, gd] = jalaliToGregorian(+d[1], +d[2], +d[3]), t = (Date.UTC(gy, gm - 1, gd, +h[1], +h[2]) - 12600000) / 1000;
  return (t > 1500000000 && t <= now / 1000 + 3600) ? Math.floor(t) : null;
}

// منابع صرافی‌ها: کوکوین، اوکی‌ایکس (با صفحه‌بندی کامل ۳۶۵ روزه) و گیت
const SOURCES = {
  kucoin: {
    async tickers() {
      const j = await fetchJSON('https://api.kucoin.com/api/v1/market/allTickers', 7);
      const list = j && j.data && j.data.ticker;
      if (!Array.isArray(list)) throw new Error('KuCoin bad ticker payload');
      const ts = Number(j.data.time) > 0 ? Math.floor(+j.data.time / 1000) : null;
      return list.filter(x => String(x.symbol).endsWith('-USDT')).map(x => {
        const last = +x.last, cr = Number(x.changeRate);
        return {
          base: x.symbol.slice(0, -5),
          pair: x.symbol,
          last,
          open: Number.isFinite(cr) && cr > -1 ? last / (1 + cr) : NaN,
          vol: +x.volValue,
          ts
        };
      });
    },
    async klines(pair, iv, lim) {
      const sec = { '1m': 60, '5m': 300, '1h': 3600, '4h': 14400, '1d': 86400 }[iv];
      const type = { '1m': '1min', '5m': '5min', '1h': '1hour', '4h': '4hour', '1d': '1day' }[iv];
      const end = nowS();
      const j = await fetchJSON(`https://api.kucoin.com/api/v1/market/candles?type=${type}&symbol=${encodeURIComponent(pair)}&startAt=${end - sec * lim}&endAt=${end}`, 4);
      return (j.data || []).map(c => [normalizeCandleOpenTimeSec(c[0]), +c[2]]);
    }
  },
  okx: {
    async tickers() {
      const j = await fetchJSON('https://www.okx.com/api/v5/market/tickers?instType=SPOT', 6);
      if (j.code !== '0' || !Array.isArray(j.data)) throw new Error('OKX bad response ' + (j.msg || ''));
      return j.data.filter(x => String(x.instId).endsWith('-USDT')).map(x => ({
        base: x.instId.slice(0, -5),
        pair: x.instId,
        last: +x.last,
        open: +x.open24h,
        vol: +x.volCcy24h,
        ts: Number(x.ts) > 0 ? Math.floor(+x.ts / 1000) : null
      }));
    },
    async klines(pair, iv, lim) {
      const bar = { '1m': '1m', '5m': '5m', '1h': '1H', '4h': '4H', '1d': '1D' }[iv];
      const firstLimit = Math.min(lim, 300);
      const j1 = await fetchJSON(`https://www.okx.com/api/v5/market/candles?instId=${encodeURIComponent(pair)}&bar=${bar}&limit=${firstLimit}`, 4);
      const rows1 = Array.isArray(j1?.data) ? j1.data : [];
      let all = rows1.map(c => [normalizeCandleOpenTimeSec(c[0]), +c[4]]);
      // صفحه‌بندی برای بازه‌های بلندمدت (مانند 1Y = 365 روز که از سقف 300 کندل OKX بیشتر است)
      if (lim > 300 && rows1.length >= 200) {
        const oldestMs = rows1[rows1.length - 1]?.[0];
        if (oldestMs) {
          try {
            const remLimit = Math.min(300, lim - rows1.length + 10);
            const j2 = await fetchJSON(`https://www.okx.com/api/v5/market/candles?instId=${encodeURIComponent(pair)}&bar=${bar}&after=${encodeURIComponent(oldestMs)}&limit=${remLimit}`, 4);
            if (Array.isArray(j2?.data) && j2.data.length) {
              all = all.concat(j2.data.map(c => [normalizeCandleOpenTimeSec(c[0]), +c[4]]));
            }
          } catch {}
        }
      }
      return all;
    }
  },
  gate: {
    async tickers() {
      const rows = await fetchJSON('https://api.gateio.ws/api/v4/spot/tickers', 7);
      if (!Array.isArray(rows)) throw new Error('Gate bad response');
      return rows.filter(x => String(x.currency_pair).endsWith('_USDT')).map(x => {
        const last = +x.last, ch = Number(x.change_percentage);
        return {
          base: x.currency_pair.slice(0, -5),
          pair: x.currency_pair,
          last,
          open: Number.isFinite(ch) && ch > -100 ? last / (1 + ch / 100) : NaN,
          vol: +x.quote_volume,
          ts: null // Gate spot/tickers does not include per-pair exchange event timestamp
        };
      });
    },
    async klines(pair, iv, lim) {
      const j = await fetchJSON(`https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=${encodeURIComponent(pair)}&interval=${iv}&limit=${Math.min(lim, 999)}`, 4);
      return Array.isArray(j) ? j.map(c => [normalizeCandleOpenTimeSec(c[0]), +c[2]]) : [];
    }
  },
  binance: {
    async tickers() {
      const rows = await binance('/ticker/24hr?type=MINI');
      return rows.filter(x => String(x.symbol).endsWith('USDT')).map(x => ({
        base: String(x.symbol).slice(0, -4),
        pair: x.symbol,
        last: +x.lastPrice,
        open: +x.openPrice,
        vol: +x.quoteVolume,
        ts: Number(x.closeTime) > 0 ? Math.floor(+x.closeTime / 1000) : null
      }));
    },
    async klines(pair, iv, lim) {
      const rows = await binance(`/klines?symbol=${encodeURIComponent(pair)}&interval=${iv}&limit=${Math.min(lim, 1000)}`);
      return Array.isArray(rows) ? rows.map(parseBinanceKlineEntry).filter(Boolean) : [];
    }
  }
};

async function getDomesticPrevCloses() {
  const now = nowS();
  if (domesticPrevCloseCache && (now - domesticPrevCloseTime < 1800)) {
    return domesticPrevCloseCache;
  }
  try {
    const r = await fetch('https://nerkh.jahankhahan.shop/data/rates.json', {
      headers: { accept: 'application/json', 'user-agent': 'Darayi/1.0' },
      signal: AbortSignal.timeout(7000),
      cf: { cacheTtl: 1800, cacheEverything: true }
    });
    if (!r.ok) return domesticPrevCloseCache || {};
    const text = await r.text();
    const map = {};
    const allIds = [...new Set([...Object.keys(NERKH), ...Object.keys(DOMESTIC_EXTRA)])];
    for (const id of allIds) {
      if (id === 'usdt') continue;
      const key = (NERKH[id] || [])[0] || (DOMESTIC_EXTRA[id] || [])[0];
      if (!key) continue;
      const idx = text.indexOf(`"key":"${key}"`);
      if (idx === -1) continue;
      const daysIdx = text.indexOf('"days":', idx);
      const endDaysIdx = text.indexOf(']]', daysIdx);
      if (daysIdx === -1 || endDaysIdx === -1) continue;
      const days = JSON.parse(text.slice(daysIdx + 7, endDaysIdx + 2));
      if (Array.isArray(days) && days.length >= 2) {
        map[id] = days.slice(-6).map(x => Number(x[1])).filter(v => v > 0);
      }
    }
    if (Object.keys(map).length) {
      domesticPrevCloseCache = map;
      domesticPrevCloseTime = now;
    }
    return map;
  } catch {
    return domesticPrevCloseCache || {};
  }
}

function resolveDomesticChange(id, price, rawChange, prevClosesMap, prevItem) {
  const ch = Number(rawChange);
  if (Number.isFinite(ch) && Math.abs(ch) > 0.0001) return +ch.toFixed(2);
  const recent = prevClosesMap && prevClosesMap[id];
  if (Array.isArray(recent) && recent.length) {
    for (let i = recent.length - 1; i >= 0; i--) {
      const pClose = recent[i];
      if (pClose > 0 && Math.abs(price - pClose) / pClose > 0.0001 && Math.abs(price - pClose) / pClose < 0.25) {
        return +(((price - pClose) / pClose) * 100).toFixed(2);
      }
    }
  }
  if (prevItem && prevItem.price === price && Number.isFinite(prevItem.change) && Math.abs(prevItem.change) > 0.0001) {
    return prevItem.change;
  }
  return Number.isFinite(ch) ? +ch.toFixed(2) : null;
}

const IN_FLIGHT_STALE_MS = 12000;
const IN_FLIGHT_WAIT_MS = 9000;
const isInFlightStateActive = (st) => Boolean(st && !st.done && (Date.now() - (st.startedAt || 0) < IN_FLIGHT_STALE_MS));
async function waitForCoordinationState(getStateFn, maxWaitMs = IN_FLIGHT_WAIT_MS) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const st = getStateFn();
    if (!st) return null;
    if (st.done) return st;
    if (Date.now() - (st.startedAt || 0) >= IN_FLIGHT_STALE_MS) return null;
    await new Promise((r) => setTimeout(r, 12));
  }
  return null;
}

let inMemoryRefreshLock = 0;
let inFlightRefreshJob = null;
let lastD1HistoryWriteTime = 0;
let priceHistorySrcColumnKnown = null; // null | boolean
const lastD1RecordedMap = new Map(); // asset_id -> { price, t, src }
const domesticIntradayTicks = new Map();

async function hasPriceHistorySrcColumn(env) {
  if (!env || !env.DB) return false;
  if (priceHistorySrcColumnKnown !== null) return priceHistorySrcColumnKnown;
  try {
    const cols = await getTableColumnsSet(env, 'price_history_v2');
    priceHistorySrcColumnKnown = cols.has('src');
    return priceHistorySrcColumnKnown;
  } catch {
    return false;
  }
}

function recordDomesticTick(id, ts, price, src = '') {
  if (!id || !(price > 0) || !(ts > 1600000000)) return;
  const exactPrice = preservePricePrecision(price);
  if (!(exactPrice > 0)) return;
  const cleanSrc = normalizeHistorySourceTag(src);
  let arr = domesticIntradayTicks.get(id);
  if (!arr) {
    arr = [];
    domesticIntradayTicks.set(id, arr);
  }
  const last = arr[arr.length - 1];
  if (!last || (ts - last[0] >= 180) || last[1] !== exactPrice || (cleanSrc && (last[2] || '') !== cleanSrc)) {
    if (last && last[0] === ts && (last[2] || '') === cleanSrc) {
      last[1] = exactPrice;
    } else if (!last || ts > last[0]) {
      arr.push(cleanSrc ? [ts, exactPrice, cleanSrc] : [ts, exactPrice]);
    } else {
      // اگر نقطه منبع جدید زمان قدیمی‌تری نسبت به یک نقطهٔ منبع دیگر داشت، به صورت مرتب درج شود و منبع قبلی بازنویسی نشود
      const dupIdx = arr.findIndex((p) => p[0] === ts && (p[2] || '') === cleanSrc);
      if (dupIdx >= 0) {
        arr[dupIdx][1] = exactPrice;
      } else {
        arr.push(cleanSrc ? [ts, exactPrice, cleanSrc] : [ts, exactPrice]);
        arr.sort((a, b) => a[0] - b[0]);
      }
    }
    const cutoff = ts - 172800; // 48h in memory
    if (arr.length > 420 || (arr[0] && arr[0][0] < cutoff)) {
      domesticIntradayTicks.set(id, arr.filter(p => p[0] >= cutoff).slice(-360));
    }
  }
}

// ذخیره کنترل‌شده تاریخچه کوتاه‌مدت (۱ ساعت و ۲۴ ساعت) دارایی‌های داخلی و تتر در جدول price_history_v2 دیتابیس D1
export async function recordD1DomesticHistory(env, items, now = nowS(), forceCron = false) {
  if (!env || !env.DB || !items) return 0;
  // جلوگیری از نوشتن تکراری خارج از بازه ۵ دقیقه‌ای کران
  if (!forceCron && lastD1HistoryWriteTime > 0 && (now - lastD1HistoryWriteTime < 260)) {
    return 0;
  }
  const prevWriteTime = lastD1HistoryWriteTime;
  lastD1HistoryWriteTime = now;

  try {
    // ۱. ابتدا بازیابی آخرین نقاط ثبت‌شده از حافظه و KV Snapshot برای حذف کامل ۲۷ کوئری Cold Start از D1
    if (inMemoryPrices) {
      hydrateLastHistoryFromSnapshot(inMemoryPrices);
    }
    if (lastD1RecordedMap.size === 0 && !inMemoryKvLoaded && hasPricesKv(env)) {
      try {
        const snap = await readPricesKvSnapshot(env);
        if (snap && !inMemoryPrices) {
          inMemoryPrices = snap;
          inMemoryPricesTime = snap.checkedAt || snap.updatedAt || 0;
          inMemoryKvLoaded = true;
        }
      } catch {}
    }

    // ۲. فقط برای دارایی‌هایی که در KV Snapshot نیز سابقهٔ ثبت‌شده ندارند و در items فعلی قیمت معتبر دارند، با PK از D1 استعلام بگیر
    const missingIds = D1_HISTORY_ASSET_IDS.filter(
      (id) => !lastD1RecordedMap.has(id) && items[id] && Number(items[id].price) > 0
    );
    let useSrcCol = null;
    if (missingIds.length > 0) {
      useSrcCol = await hasPriceHistorySrcColumn(env);
      try {
        const sqlSelect = useSrcCol
          ? 'SELECT asset_id,t,price,src FROM price_history_v2 WHERE asset_id=? ORDER BY t DESC LIMIT 1'
          : 'SELECT asset_id,t,price FROM price_history_v2 WHERE asset_id=? ORDER BY t DESC LIMIT 1';
        const batchRes = await env.DB.batch(
          missingIds.map((id) => env.DB.prepare(sqlSelect).bind(id))
        );
        for (const res of (batchRes || [])) {
          const r = res && res.results && res.results[0];
          if (r && r.asset_id && Number(r.price) > 0) {
            lastD1RecordedMap.set(r.asset_id, {
              price: Number(r.price),
              t: Number(r.t),
              src: normalizeHistorySourceTag(r.src)
            });
          }
        }
      } catch {}
    }

    const pendingRecorded = [];
    for (const id of D1_HISTORY_ASSET_IDS) {
      const it = items[id];
      if (!it || !(Number(it.price) > 0)) continue;
      if (isPriceItemStale(it, id, now)) continue;
      const price = preservePricePrecision(it.price);
      if (!(price > 0)) continue;
      const srcTag = normalizeHistorySourceTag(it.src);
      const srcTs = Number(it.sourceTimestamp) > 0 ? Math.floor(Number(it.sourceTimestamp)) : 0;
      const itemT = Number(it.t) > 1500000000 ? Math.floor(Number(it.t)) : 0;
      // هرگز قیمت قدیمی یا بدون تغییر را با زمان فعلی (now) ثبت نکن؛ زمان معتبر منبع یا t واقعی داده حفظ می‌شود
      const effectiveTs = srcTs > 0 ? srcTs : (itemT > 0 ? itemT : now);
      const prev = lastD1RecordedMap.get(id);
      const priceChanged = !prev || prev.price !== price;
      const sourceChanged = Boolean(prev && srcTag && prev.src && prev.src !== srcTag && effectiveTs > prev.t);
      const hasNewerTimestampHeartbeat = Boolean(prev && effectiveTs > prev.t && (effectiveTs - prev.t >= 900) && (now - effectiveTs <= 900));
      if (priceChanged || sourceChanged || hasNewerTimestampHeartbeat) {
        pendingRecorded.push({ id, price, t: effectiveTs, src: srcTag });
      }
    }

    const stmts = [];
    if (pendingRecorded.length > 0) {
      if (useSrcCol === null) useSrcCol = await hasPriceHistorySrcColumn(env);
      for (const rec of pendingRecorded) {
        if (useSrcCol) {
          stmts.push(
            env.DB.prepare('INSERT OR IGNORE INTO price_history_v2 (asset_id, t, price, src) VALUES (?, ?, ?, ?)').bind(rec.id, rec.t, rec.price, rec.src)
          );
        } else {
          stmts.push(
            env.DB.prepare('INSERT OR IGNORE INTO price_history_v2 (asset_id, t, price) VALUES (?, ?, ?)').bind(rec.id, rec.t, rec.price)
          );
        }
      }
      await env.DB.batch(stmts);
    }

    for (const rec of pendingRecorded) {
      lastD1RecordedMap.set(rec.id, { price: rec.price, t: rec.t, src: rec.src });
    }
    if (inMemoryPrices && (pendingRecorded.length > 0 || missingIds.length > 0)) {
      inMemoryPrices.lastHistory = serializeLastHistoryMap(inMemoryPrices.lastHistory);
    }
    return stmts.length;
  } catch (e) {
    lastD1HistoryWriteTime = prevWriteTime;
    console.error('recordD1DomesticHistory error:', e?.message);
    return 0;
  }
}

async function queryD1DomesticHistoryRaw(env, id, sinceTs) {
  if (!env || !env.DB || !id) return [];
  try {
    const useSrcCol = await hasPriceHistorySrcColumn(env);
    const sql = useSrcCol
      ? 'SELECT t, price, src FROM price_history_v2 WHERE asset_id = ? AND t >= ? ORDER BY t ASC LIMIT 600'
      : 'SELECT t, price FROM price_history_v2 WHERE asset_id = ? AND t >= ? ORDER BY t ASC LIMIT 600';
    const res = await env.DB.prepare(sql).bind(id, Math.floor(sinceTs)).all();
    return (res?.results || [])
      .filter(r => Number(r.t) > 1500000000 && Number(r.price) > 0)
      .map(r => {
        const s = normalizeHistorySourceTag(r.src);
        return s
          ? [Math.floor(Number(r.t)), preservePricePrecision(r.price), s]
          : [Math.floor(Number(r.t)), preservePricePrecision(r.price)];
      });
  } catch (e) {
    console.error('queryD1DomesticHistory error:', e?.message);
    return [];
  }
}

async function queryD1DomesticHistory(env, id, sinceTs, preferredSource = '') {
  const raw = await queryD1DomesticHistoryRaw(env, id, sinceTs);
  return selectConsistentIntradaySeries(raw, { preferredSource, minTs: Math.floor(sinceTs) }).points;
}

async function fetchBonbastData(nowSec = nowS()) {
  try {
    const pageRes = await fetch('https://www.bonbast.com/', {
      headers: {
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
      },
      signal: AbortSignal.timeout(5000)
    });
    if (!pageRes.ok) return { dict: {}, ts: null };
    const html = await pageRes.text();
    const paramMatch = /param\s*:\s*["']([^"']+)["']/.exec(html) || /param\s*=\s*["']([^"']+)["']/.exec(html);
    const param = paramMatch && paramMatch[1];
    if (!param) return { dict: {}, ts: null };

    const setCookies = typeof pageRes.headers.getSetCookie === 'function'
      ? pageRes.headers.getSetCookie()
      : (pageRes.headers.get('set-cookie') ? [pageRes.headers.get('set-cookie')] : []);
    const cookieHeader = setCookies
      .map((c) => String(c).split(';')[0].trim())
      .filter(Boolean)
      .join('; ');

    const postRes = await fetch('https://www.bonbast.com/json', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
        origin: 'https://www.bonbast.com',
        referer: 'https://www.bonbast.com/',
        'x-requested-with': 'XMLHttpRequest',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        ...(cookieHeader ? { cookie: cookieHeader } : {})
      },
      body: 'param=' + encodeURIComponent(param),
      signal: AbortSignal.timeout(5000)
    });
    if (!postRes.ok) return { dict: {}, ts: null };
    const data = await postRes.json();
    return parseBonbastPayload(data, nowSec);
  } catch {
    return { dict: {}, ts: null };
  }
}

async function refreshPricesLocal(env, force = false, skipSideEffects = false, ctx = null, seedSnapshot = null) {
  if (isInFlightStateActive(inFlightRefreshJob)) {
    const activeState = inFlightRefreshJob;
    const settled = await waitForCoordinationState(() => activeState, IN_FLIGHT_WAIT_MS);
    if (settled?.done && settled.result) {
      return {
        items: { ...(settled.result.items || {}) },
        updated: [...(settled.result.updated || [])],
        snapshot: settled.result.snapshot || inMemoryPrices,
        coalesced: true
      };
    }
    if (inMemoryPrices?.items && Object.keys(inMemoryPrices.items).length) {
      return { items: { ...inMemoryPrices.items }, updated: [], snapshot: inMemoryPrices, busy: true };
    }
  }
  if (inFlightRefreshJob && !isInFlightStateActive(inFlightRefreshJob)) {
    inFlightRefreshJob = null;
  }

  const t = nowS();
  const jobState = { startedAt: Date.now(), done: false, result: null };
  inFlightRefreshJob = jobState;
  try {
    const current = (seedSnapshot && seedSnapshot.items && Object.keys(seedSnapshot.items).length)
      ? syncIsolateSnapshot(seedSnapshot)
      : await getPrices(env, { skipCoordinator: true });
    const hasCryptoNow = Object.values(current.items || {}).some(i => i.crypto && i.unit === 'USDT');
    if (!force && hasCryptoNow && (t - inMemoryRefreshLock < 14)) {
      const busyOutcome = { items: current.items || {}, updated: [], snapshot: current, busy: true };
      jobState.result = busyOutcome;
      jobState.done = true;
      return busyOutcome;
    }
    if (!force && hasCryptoNow && inMemoryRefreshFailureAt > 0 && (t - inMemoryRefreshFailureAt < 15)) {
      const failCooldownOutcome = { items: current.items || {}, updated: [], snapshot: current, failureCooldown: true };
      jobState.result = failCooldownOutcome;
      jobState.done = true;
      return failCooldownOutcome;
    }
    inMemoryRefreshLock = t;
    const prev = current;
    const items = { ...prev.items }, fresh = new Set(), feeds = { ...(prev.feeds || {}) };

    const put = (id, price, change, src, sourceTimestamp, unit = 'IRT', extra = {}) => {
      if (!(price > 0) || !Number.isFinite(price)) return false;
      const old = items[id];
      const validSrcTs = (Number(sourceTimestamp) > 1500000000 && Number(sourceTimestamp) <= t + 600)
        ? Math.floor(Number(sourceTimestamp))
        : null;
      const finalChange = Number.isFinite(change)
        ? +Number(change).toFixed(2)
        : (old && old.price === price && Number.isFinite(old.change) ? old.change : null);
      // اگر قیمت بدون تغییر مانده و منبع زمان جدیدتری نداده‌است، زمان قبلی داده حفظ می‌شود تا قیمت قدیمی با زمان اکنون ثبت نشود
      const sameUnchangedPrice = Boolean(!validSrcTs && old && old.price === price && Number(old.t) > 1500000000);
      const effectiveT = validSrcTs || (sameUnchangedPrice ? Math.floor(Number(old.t)) : t);
      const preservedSrcTs = validSrcTs || (sameUnchangedPrice && Number(old?.sourceTimestamp) > 1500000000 ? Math.floor(Number(old.sourceTimestamp)) : null);
      items[id] = {
        price,
        change: finalChange,
        t: effectiveT,
        sourceTimestamp: preservedSrcTs,
        receivedAt: sameUnchangedPrice && Number(old?.receivedAt) > 1500000000 ? Math.floor(Number(old.receivedAt)) : t,
        checkedAt: t,
        src,
        unit,
        priceType: extra.priceType || 'last',
        upstreamStale: false,
        ...extra
      };
      if (unit === 'IRT') recordDomesticTick(id, effectiveT, price, src);
      fresh.add(id);
      return true;
    };

    // ۱. دریافت مستقل نرخ تتر به تومان (USDT/IRT) و تصمیم‌گیری مستقل به ازای هر دارایی داخلی
    const domestic = async () => {
      if (!force && t - (feeds.domestic?.checkedAt || 0) < 15 && feeds.domestic?.ok && feeds.tether?.ok) return;

      let sysFeeds = [];
      let feedActiveMap = new Map();
      let feedPriorityMap = new Map();
      try {
        sysFeeds = await getSystemFeeds(env, true);
        feedActiveMap = new Map(sysFeeds.map((f) => [f.id, f.status === 'active']));
        feedPriorityMap = new Map(sysFeeds.map((f, idx) => [f.id, Number(f.priority) || (idx + 1)]));
      } catch {}
      const isFeedOn = (id) => (feedActiveMap.has(id) ? feedActiveMap.get(id) : true);
      const feedPrio = (id, fallbackPrio) => (feedPriorityMap.has(id) ? feedPriorityMap.get(id) : fallbackPrio);

      // واکشی هم‌زمان منابع داخلی فعال بر اساس اولویت مدیریت
      const domesticFeedOrder = [
        { key: 'nerkhara', id: 'f_nerkhara', prio: feedPrio('f_nerkhara', 5) },
        { key: 'bonbast', id: 'f_bonbast', prio: feedPrio('f_bonbast', 6) },
        { key: 'iran_market', id: 'f_nerkh', prio: feedPrio('f_nerkh', 7) }
      ]
        .filter((x) => isFeedOn(x.id))
        .sort((a, b) => a.prio - b.prio)
        .map((x) => x.key);

      const [imResult, naResult, bbResult] = await Promise.allSettled([
        isFeedOn('f_nerkh') ? fetchJSON('https://iran-market.github.io/data/latest-toman.json', 5) : Promise.resolve(null),
        isFeedOn('f_nerkhara') ? fetchJSON('https://nerkhara.com/api/v1/latest.json', 5) : Promise.resolve(null),
        isFeedOn('f_bonbast') ? fetchBonbastData(t) : Promise.resolve({ dict: {}, ts: null })
      ]);

      const imData = imResult.status === 'fulfilled' ? imResult.value : null;
      const naData = naResult.status === 'fulfilled' ? naResult.value : null;
      const bbDict = (bbResult.status === 'fulfilled' && bbResult.value && bbResult.value.dict) ? bbResult.value.dict : {};

      // دیکشنری نرخ‌آرا با بررسی دقیق stale، unit و updated_utc
      const naDict = {};
      if (naData && naData.stale !== true && Array.isArray(naData.items)) {
        for (const it of naData.items) {
          if (it && it.id && it.stale !== true && it.unit === 'IRT' && Number(it.price) > 0) {
            const srcTs = parseUtcTimestamp(it.updated_utc || naData.generated_utc, t);
            if (!srcTs || (t - srcTs <= 72 * 3600)) {
              naDict[it.id] = { ...it, srcTs };
            }
          }
        }
      }

      // دیکشنری ایران‌مارکت
      const imDict = {};
      let imGenTs = null;
      if (imData && imData.data && imData.data.categories) {
        imGenTs = parseUtcTimestamp(imData.data.generated_at, t);
        const cats = imData.data.categories;
        const allList = [
          ...(cats.gold || []),
          ...(cats.coin || []),
          ...(cats.currency || []),
          ...(cats.crypto || []),
          ...(cats.precious_metal || [])
        ];
        for (const x of allList) {
          if (x && x.symbol && Number(x.price) > 0) {
            const itemTs = parseUtcTimestamp(x.timestamp, t) || imGenTs;
            imDict[x.symbol] = { ...x, srcTs: itemTs };
          }
        }
      }

      // --- الف) مدیریت مستقل تتر به تومان (USDT/IRT) ---
      let usdtResolved = false;
      let usdtSourceUsed = null;

      // اولویت ۱: والکس (آخرین معامله واقعی بازار USDTTMN)
      try {
        const wx = await fetchJSON('https://api.wallex.ir/v1/markets', 4);
        const u = wx?.result?.symbols?.USDTTMN;
        const lastP = Number(u?.stats?.lastPrice);
        if (lastP > 10000) {
          const chg = Number.isFinite(Number(u?.stats?.['24h_ch'])) ? Number(u?.stats?.['24h_ch']) : null;
          put('usdt', Math.round(lastP), chg, 'wallex', null, 'IRT', {
            kind: 'crypto', name: 'تتر', symbol: 'USDT', priceType: 'last'
          });
          usdtResolved = true;
          usdtSourceUsed = 'wallex';
        }
      } catch {}

      // اولویت ۲: نرخ‌آرا (Volume-Weighted از صرافی‌های داخلی با زمان انتشار دقیق)
      if (!usdtResolved && naDict.usdt) {
        const nu = naDict.usdt;
        put('usdt', Math.round(Number(nu.price)), Number.isFinite(Number(nu.change_pct)) ? Number(nu.change_pct) : null, 'nerkhara', nu.srcTs, 'IRT', {
          kind: 'crypto', name: 'تتر', symbol: 'USDT',
          priceType: nu.method || 'volume-weighted',
          method: nu.method || 'volume-weighted',
          sourcesCount: Number(nu.sources) || undefined,
          spreadPct: Number.isFinite(Number(nu.spread_pct)) ? Number(nu.spread_pct) : undefined
        });
        usdtResolved = true;
        usdtSourceUsed = 'nerkhara';
      }

      // اولویت ۳: ایران‌مارکت (نوبیتکس USDT_IRR)
      if (!usdtResolved && imDict.USDT_IRR) {
        const iu = imDict.USDT_IRR;
        put('usdt', Math.round(Number(iu.price)), Number.isFinite(Number(iu.change_pct)) ? Number(iu.change_pct) : null, 'nobitex', iu.srcTs, 'IRT', {
          kind: 'crypto', name: 'تتر', symbol: 'USDT', priceType: 'last'
        });
        usdtResolved = true;
        usdtSourceUsed = 'nobitex';
      }

      // اولویت ۴: تترلند
      if (!usdtResolved) {
        try {
          const tl = await fetchJSON('https://api.tetherland.com/currencies', 4);
          const u = tl?.data?.currencies?.USDT;
          if (u && Number(u.price) > 10000) {
            const chg = Number.isFinite(Number(u.diff24d)) ? Number(u.diff24d) : null;
            put('usdt', Math.round(Number(u.price)), chg, 'tetherland', null, 'IRT', {
              kind: 'crypto', name: 'تتر', symbol: 'USDT', priceType: 'last'
            });
            usdtResolved = true;
            usdtSourceUsed = 'tetherland';
          }
        } catch {}
      }

      // اولویت ۵: بیت‌پین
      if (!usdtResolved) {
        try {
          const bp = await fetchJSON('https://api.bitpin.ir/v1/mkt/markets/', 4);
          const m = (bp?.results || []).find(x => x.code === 'USDT_IRT');
          if (m && Number(m.price) > 10000) {
            const chg = Number.isFinite(Number(m.price_info?.change)) ? Number(m.price_info?.change) : null;
            put('usdt', Math.round(Number(m.price)), chg, 'bitpin', null, 'IRT', {
              kind: 'crypto', name: 'تتر', symbol: 'USDT', priceType: 'last'
            });
            usdtResolved = true;
            usdtSourceUsed = 'bitpin';
          }
        } catch {}
      }

      // اولویت ۶: میانگین اردربوک والکس (با برچسب صریح priceType: 'mid' تا با قیمت معامله اشتباه گرفته نشود)
      if (!usdtResolved) {
        try {
          const wd = await fetchJSON('https://api.wallex.ir/v1/depth?symbol=USDTTMN', 3);
          const bestBid = Number(wd?.result?.bid?.[0]?.price);
          const bestAsk = Number(wd?.result?.ask?.[0]?.price);
          const mid = bestBid > 0 && bestAsk > 0 ? Math.round((bestBid + bestAsk) / 2) : (bestBid || bestAsk);
          if (mid > 10000) {
            put('usdt', mid, null, 'wallex_depth_mid', null, 'IRT', {
              kind: 'crypto', name: 'تتر', symbol: 'USDT', priceType: 'mid', method: 'orderbook_mid'
            });
            usdtResolved = true;
            usdtSourceUsed = 'wallex_depth_mid';
          }
        } catch {}
      }

      feeds.tether = {
        ok: usdtResolved,
        checkedAt: t,
        source: usdtSourceUsed || feeds.tether?.source || null
      };

      // --- ب) تصمیم‌گیری مستقل برای تک‌تک دارایی‌های داخلی (نرخ‌آرا -> بن‌بست -> ایران‌مارکت -> نرخ‌سنج -> پرشین‌تولباکس) ---
      const prevClosesMap = await getDomesticPrevCloses();
      const resolvedDomesticIds = new Set();
      const sourcesSummary = {};
      const nerkharaHasUsdEur = Boolean(naDict.usd && naDict.eur);
      const bonbastHasUsdEur = Boolean(bbDict.usd && bbDict.eur);
      const iranMarketHasUsdEur = Boolean(imDict.USD_IRR_FREE && imDict.EUR_IRR_FREE);

      for (const id of ALL_DOMESTIC_IDS) {
        const meta = DOMESTIC_META[id];
        const imSym = (IRAN_MARKET_MAP[id] || [])[0];
        const naKey = NERKHARA_MAP[id];

        const imItem = imSym ? imDict[imSym] : null;
        const naItem = naKey ? naDict[naKey] : null;
        const bbItem = BONBAST_MAP[id] ? bbDict[id] : null;

        let chosen = null;
        const buildNerkhara = (item) => ({
          src: 'nerkhara',
          price: preservePricePrecision(item.price),
          rawChg: item.change_pct,
          ts: item.srcTs,
          extra: {
            priceType: item.method || 'average',
            method: item.method,
            sourcesCount: Number(item.sources) || undefined,
            spreadPct: Number.isFinite(Number(item.spread_pct)) ? Number(item.spread_pct) : undefined
          }
        });
        const buildBonbast = (item) => ({
          src: 'bonbast',
          price: preservePricePrecision(item.price),
          rawChg: null,
          ts: item.srcTs,
          extra: { priceType: 'sell' }
        });
        const buildIranMarket = (item) => ({
          src: 'iran_market',
          price: preservePricePrecision(item.price),
          rawChg: item.change_pct,
          ts: item.srcTs,
          extra: { priceType: 'last' }
        });

        const builders = {
          nerkhara: naItem ? () => buildNerkhara(naItem) : null,
          bonbast: bbItem ? () => buildBonbast(bbItem) : null,
          iran_market: imItem ? () => buildIranMarket(imItem) : null
        };
        const usdEurReady = {
          nerkhara: nerkharaHasUsdEur,
          bonbast: bonbastHasUsdEur,
          iran_market: iranMarketHasUsdEur
        };
        const effectiveOrder = domesticFeedOrder.length ? domesticFeedOrder : ['nerkhara', 'bonbast', 'iran_market'];

        if (id === 'usd' || id === 'eur') {
          for (const srcKey of effectiveOrder) {
            if (usdEurReady[srcKey] && builders[srcKey]) {
              chosen = builders[srcKey]();
              break;
            }
          }
          if (!chosen) {
            for (const srcKey of effectiveOrder) {
              if (builders[srcKey]) {
                chosen = builders[srcKey]();
                break;
              }
            }
          }
        } else {
          for (const srcKey of effectiveOrder) {
            if (builders[srcKey]) {
              chosen = builders[srcKey]();
              break;
            }
          }
        }

        if (chosen && chosen.price > 0) {
          const chg = resolveDomesticChange(id, chosen.price, chosen.rawChg, prevClosesMap, prev.items?.[id]);
          if (put(id, chosen.price, chg, chosen.src, chosen.ts, 'IRT', {
            kind: 'domestic', name: meta.name, sym: meta.sym, cat: meta.cat, ...chosen.extra
          })) {
            resolvedDomesticIds.add(id);
            sourcesSummary[chosen.src] = (sourcesSummary[chosen.src] || 0) + 1;
          }
        }
      }

      // اگر هر یک از دارایی‌های داخلی در منابع اول موجود نبود، فقط برای همان دارایی‌های جاافتاده به سراغ Nerkhsanj و PersianToolbox برو
      const missingIds = ALL_DOMESTIC_IDS.filter(id => !resolvedDomesticIds.has(id));
      if (missingIds.length > 0) {
        try {
          const j = await fetchJSON('https://nerkh.jahankhahan.shop/data/live.json', 5);
          const nsTs = domesticTime(j);
          for (const id of missingIds) {
            if (resolvedDomesticIds.has(id)) continue;
            const meta = DOMESTIC_META[id];
            const keys = NERKH[id] || (DOMESTIC_EXTRA[id] ? [DOMESTIC_EXTRA[id][0]] : []);
            const k = keys.find(key => Number(j?.rates?.[key]) > 0);
            if (k) {
              const v = preservePricePrecision(j.rates[k]);
              const chg = resolveDomesticChange(id, v, j?.change?.[k], prevClosesMap, prev.items?.[id]);
              if (put(id, v, chg, 'nerkhsanj', nsTs, 'IRT', {
                kind: 'domestic', name: meta.name, sym: meta.sym, cat: meta.cat, priceType: 'published'
              })) {
                resolvedDomesticIds.add(id);
                sourcesSummary.nerkhsanj = (sourcesSummary.nerkhsanj || 0) + 1;
              }
            }
          }
        } catch {}
      }

      // پشتیبان نهایی برای طلای ۱۸ عیار و دلار آزاد در صورت عدم دریافت از هر ۳ منبع بالا
      if (!resolvedDomesticIds.has('gold18') || !resolvedDomesticIds.has('usd')) {
        try {
          const pt = await fetchJSON('https://persiantoolbox.ir/api/market', 4);
          if (pt?.ok && pt?.data) {
            const d = pt.data;
            const ptTs = parseUtcTimestamp(d.timestamp, t);
            if (!resolvedDomesticIds.has('gold18') && d.gold?.pricePerGram > 0) {
              const gold18P = Math.round(d.gold.pricePerGram / 10);
              const chg = resolveDomesticChange('gold18', gold18P, d.gold.change24h, prevClosesMap, prev.items?.gold18);
              if (put('gold18', gold18P, chg, 'persiantoolbox', ptTs, 'IRT', { kind: 'domestic', name: 'طلای ۱۸ عیار', sym: 'Gold18', cat: 'gold', priceType: 'published' })) {
                resolvedDomesticIds.add('gold18');
                sourcesSummary.persiantoolbox = (sourcesSummary.persiantoolbox || 0) + 1;
              }
            }
            if (!resolvedDomesticIds.has('usd') && d.currencies?.IRR?.rate > 0) {
              const usdP = Math.round(d.currencies.IRR.rate / 10);
              if (usdP > 10000) {
                const chg = resolveDomesticChange('usd', usdP, d.currencies.IRR?.change24h, prevClosesMap, prev.items?.usd);
                if (put('usd', usdP, chg, 'persiantoolbox', ptTs, 'IRT', { kind: 'domestic', name: 'دلار آمریکا', sym: 'USD', cat: 'currency', priceType: 'published' })) {
                  resolvedDomesticIds.add('usd');
                  sourcesSummary.persiantoolbox = (sourcesSummary.persiantoolbox || 0) + 1;
                }
              }
            }
          }
        } catch {}
      }

      if (resolvedDomesticIds.size > 0) {
        const primarySrc = Object.entries(sourcesSummary).sort((a, b) => b[1] - a[1])[0]?.[0] || 'multi';
        feeds.domestic = {
          ok: true,
          checkedAt: t,
          count: resolvedDomesticIds.size,
          source: primarySrc,
          sources: sourcesSummary
        };
      } else {
        feeds.domestic = {
          ok: false,
          checkedAt: t,
          error: 'no_fresh_domestic_source',
          fallback: 'cached_values_preserved'
        };
      }
    };

    // ۲. دریافت رمزارزها بر اساس اولویت و وضعیت فعال فیدهای تنظیم‌شده در پنل مدیریت
    const cryptoFeed = async () => {
      if (!force && t - (feeds.crypto?.checkedAt || 0) < 15 && feeds.crypto?.ok && hasCryptoNow) return;
      let order = [];
      try {
        const sysFeeds = await getSystemFeeds(env, true);
        const mapFeedToSource = (fid) => {
          if (fid === 'f_kucoin') return 'kucoin';
          if (fid === 'f_okx') return 'okx';
          if (fid === 'f_gate') return 'gate';
          if (fid === 'f_binance_rest' || fid === 'f_binance') return 'binance';
          const stripped = String(fid || '').replace(/^f_/, '');
          return SOURCES[stripped] ? stripped : null;
        };
        order = sysFeeds
          .filter((f) => f && f.type === 'crypto' && f.status === 'active')
          .sort((a, b) => (Number(a.priority) || 999) - (Number(b.priority) || 999))
          .map((f) => mapFeedToSource(f.id))
          .filter(Boolean);
      } catch {}
      if (!order.length) {
        order = ['kucoin', 'okx', 'gate', 'binance'];
      } else {
        order = [...new Set(order)];
      }
      const errors = [], cap = Math.max(50, Number(env && env.MAX_COINS) || 350);
      for (const name of order) {
        if (!SOURCES[name]) continue;
        try {
          const rows = (await SOURCES[name].tickers()).filter(x =>
            x.last > 0 &&
            (x.vol || 0) >= 2000 &&
            /^[\p{L}\p{N}]{1,30}$/u.test(String(x.base)) &&
            !SKIP_BASES.has(String(x.base).toUpperCase()) &&
            !NON_CRYPTO.has(String(x.base).toLowerCase()) &&
            !EXCLUDED_STABLES.has(String(x.base).toLowerCase()) &&
            !/(?:3L|3S|2L|2S|5L|5S|UP|DOWN|BEAR|BULL)$/i.test(String(x.base))
          ).sort((x, y) => y.vol - x.vol).slice(0, cap);
          if (rows.length < 15) throw new Error('insufficient pairs: ' + rows.length);
          const freshCryptoIds = new Set();
          for (const x of rows) {
            const base = String(x.base);
            const id = base.toLowerCase();
            freshCryptoIds.add(id);
            const srcTs = (Number.isFinite(x.ts) && x.ts > 1500000000 && x.ts <= t + 300) ? Math.floor(x.ts) : null;
            put(id, x.last, x.open > 0 ? (x.last / x.open - 1) * 100 : NaN, name, srcTs, 'USDT', {
              crypto: 1,
              name: ASSETS[id] || base,
              sym: base,
              pair: x.pair,
              vol: x.vol || 0,
              priceType: 'last'
            });
          }
          pruneStaleCryptoItems(items, freshCryptoIds);
          feeds.crypto = { ok: true, checkedAt: t, count: rows.length, source: name };
          return;
        } catch (e) {
          errors.push(name + ': ' + String(e.message).slice(0, 60));
        }
      }
      feeds.crypto = { ...feeds.crypto, ok: false, checkedAt: t, error: errors.join(' | ').slice(0, 220), fallback: 'cached_values_preserved' };
    };

    await Promise.allSettled([domestic(), cryptoFeed()]);

    const hasFreshUpdates = fresh.size > 0;
    if (hasFreshUpdates) {
      inMemoryRefreshFailureAt = 0;
    } else {
      inMemoryRefreshFailureAt = t;
    }

    const prevHadItems = Object.keys(prev.items || {}).length > 0;
    const prevSeq = Number(prev.snapshotSeq) || (prevHadItems ? 1 : 0);
    const nextSeq = hasFreshUpdates ? (prevSeq + 1) : prevSeq;
    const nextUpdatedAt = hasFreshUpdates ? t : (prev.updatedAt || 0);
    const nextCheckedAt = hasFreshUpdates ? t : (prev.checkedAt || 0);
    const nextSnapshotId = hasFreshUpdates
      ? `snap_${nextCheckedAt}_${nextSeq}`
      : (prevHadItems ? (prev.snapshotId || `snap_${nextCheckedAt}_${prevSeq}`) : null);

    const data = {
      version: KV_SNAPSHOT_VERSION,
      snapshotId: nextSnapshotId,
      snapshotSeq: nextSeq,
      items,
      feeds,
      updatedAt: nextUpdatedAt,
      // تنها زمانی که دادهٔ معتبر تازه دریافت شد checkedAt و snapshotId به‌روز می‌شوند تا آخرین اسنپ‌شات معتبر حفظ شود
      checkedAt: nextCheckedAt,
      lastHistory: serializeLastHistoryMap(prev.lastHistory)
    };
    if (hasFreshUpdates || prevHadItems) {
      inMemoryPrices = data;
      inMemoryPricesTime = data.checkedAt || 0;
      inMemoryPricesLoadedAt = t;
    }

    if (!skipSideEffects && hasFreshUpdates) {
      // ذخیره کنترل‌شده تاریخچه کوتاه‌مدت دارایی‌های داخلی در D1 و سپس Snapshot در KV با آخرین وضعیت تاریخچه
      const sideEffectWork = (async () => {
        if (env && env.DB) {
          try { await recordD1DomesticHistory(env, items, t, false); } catch {}
          checkAlerts(env, items).catch(() => {});
        }
        if (hasPricesKv(env)) {
          try { await writePricesKvSnapshot(env, data, false); } catch {}
        }
      })();
      if (ctx && typeof ctx.waitUntil === 'function') {
        try { ctx.waitUntil(sideEffectWork); } catch {}
      }
    }

    const outcome = { items, updated: [...fresh], snapshot: data };
    jobState.result = outcome;
    jobState.done = true;
    return outcome;
  } catch (err) {
    console.error('refreshPricesLocal failed:', err?.message);
    inMemoryRefreshFailureAt = nowS();
    const errOutcome = { items: inMemoryPrices?.items || {}, updated: [], snapshot: inMemoryPrices || null, error: err?.message };
    jobState.result = errOutcome;
    jobState.done = true;
    return errOutcome;
  } finally {
    jobState.done = true;
    if (inFlightRefreshJob === jobState) {
      inFlightRefreshJob = null;
    }
  }
}

export class PriceCoordinator {
  constructor(state, env) {
    this.ctx = state;
    this.env = env;
    this.snapshot = null;
    this.loaded = false;
    this.sparksSnapshot = null;
    this.sparksLoaded = false;
    this.inFlightState = null;
    this.lastFailureAt = 0;
  }

  async _ensureLoaded() {
    if (this.loaded && this.snapshot && this.snapshot.items && Object.keys(this.snapshot.items).length > 0) {
      return this.snapshot;
    }
    this.loaded = true;
    try {
      if (this.ctx && this.ctx.storage) {
        const stored = await this.ctx.storage.get(KV_SNAPSHOT_KEY);
        if (stored && stored.items && Object.keys(stored.items).length > 0) {
          this.snapshot = stored;
          syncIsolateSnapshot(stored);
          return this.snapshot;
        }
      }
    } catch (e) {
      console.error('PriceCoordinator storage read error:', e?.message);
    }
    try {
      if (hasPricesKv(this.env)) {
        const kvSnap = await readPricesKvSnapshot(this.env);
        if (kvSnap && kvSnap.items && Object.keys(kvSnap.items).length > 0) {
          this.snapshot = kvSnap;
          syncIsolateSnapshot(kvSnap);
          return this.snapshot;
        }
      } else if (this.env && this.env.DB) {
        const row = await kvGet(this.env, KV_SNAPSHOT_KEY);
        if (row && row.v) {
          const parsed = JSON.parse(row.v);
          if (parsed && parsed.items && Object.keys(parsed.items).length > 0) {
            this.snapshot = parsed;
            syncIsolateSnapshot(parsed);
            return this.snapshot;
          }
        }
      }
    } catch {}
    return this.snapshot;
  }

  async _ensureSparksLoaded() {
    if (this.sparksLoaded && this.sparksSnapshot && this.sparksSnapshot.sparks && Object.keys(this.sparksSnapshot.sparks).length > 0) {
      return this.sparksSnapshot;
    }
    this.sparksLoaded = true;
    try {
      if (this.ctx && this.ctx.storage) {
        const stored = await this.ctx.storage.get(SPARKS_SNAPSHOT_KEY);
        if (stored && stored.sparks && Object.keys(stored.sparks).length > 0) {
          this.sparksSnapshot = normalizeSparksSnapshotMeta(stored);
          syncIsolateSparks(this.sparksSnapshot);
          return this.sparksSnapshot;
        }
      }
    } catch (e) {
      console.error('PriceCoordinator sparks read error:', e?.message);
    }
    try {
      if (hasPricesKv(this.env)) {
        const kvSnap = await readSparksKvSnapshot(this.env);
        if (kvSnap && kvSnap.sparks && Object.keys(kvSnap.sparks).length > 0) {
          this.sparksSnapshot = kvSnap;
          syncIsolateSparks(kvSnap);
          return this.sparksSnapshot;
        }
      } else if (this.env && this.env.DB) {
        const row = await kvGet(this.env, SPARKS_SNAPSHOT_KEY);
        if (row && row.v) {
          const parsed = JSON.parse(row.v);
          if (parsed && parsed.sparks && Object.keys(parsed.sparks).length > 0) {
            this.sparksSnapshot = normalizeSparksSnapshotMeta(parsed);
            syncIsolateSparks(this.sparksSnapshot);
            return this.sparksSnapshot;
          }
        }
      }
    } catch {}
    return this.sparksSnapshot;
  }

  async _persistSnapshot(nextSnap) {
    if (!nextSnap || !nextSnap.items || !Object.keys(nextSnap.items).length) return;
    this.snapshot = nextSnap;
    try {
      if (this.ctx && this.ctx.storage) {
        await this.ctx.storage.put(KV_SNAPSHOT_KEY, nextSnap);
      }
    } catch (e) {
      console.error('PriceCoordinator storage put error:', e?.message);
    }
  }

  async _persistSparksSnapshot(nextSnap) {
    const normalized = normalizeSparksSnapshotMeta(nextSnap);
    if (!normalized.sparks || !Object.keys(normalized.sparks).length) return;
    this.sparksSnapshot = normalized;
    this.sparksLoaded = true;
    try {
      if (this.ctx && this.ctx.storage) {
        await this.ctx.storage.put(SPARKS_SNAPSHOT_KEY, normalized);
      }
    } catch (e) {
      console.error('PriceCoordinator sparks put error:', e?.message);
    }
  }

  async fetch(req) {
    const url = new URL(req.url);
    const now = nowS();

    if (url.pathname === '/clear' && req.method === 'POST') {
      this.snapshot = null;
      this.loaded = false;
      this.sparksSnapshot = null;
      this.sparksLoaded = false;
      this.inFlightState = null;
      this.lastFailureAt = 0;
      try {
        if (this.ctx && this.ctx.storage) {
          await Promise.allSettled([
            this.ctx.storage.delete(KV_SNAPSHOT_KEY),
            this.ctx.storage.delete(SPARKS_SNAPSHOT_KEY)
          ]);
        }
      } catch {}
      return json({ ok: true });
    }

    if (url.pathname === '/sparks') {
      await this._ensureSparksLoaded();
      if (req.method === 'GET') {
        return json({
          ok: true,
          snapshot: this.sparksSnapshot ? normalizeSparksSnapshotMeta(this.sparksSnapshot) : emptySparksSnapshot()
        });
      }
      if (req.method === 'POST') {
        let body = {};
        try { body = await req.json(); } catch {}
        const fromCron = Boolean(body && body.fromCron === true);
        const source = typeof body?.source === 'string' ? body.source : (fromCron ? 'cron' : '');
        if (!(fromCron || source === 'cron' || source === 'admin')) {
          return json({ ok: false, blocked: true, error: 'server_scheduled_only' }, 403);
        }
        if (body && body.snapshot) {
          await this._persistSparksSnapshot(body.snapshot);
        }
        return json({
          ok: true,
          snapshot: this.sparksSnapshot ? normalizeSparksSnapshotMeta(this.sparksSnapshot) : emptySparksSnapshot()
        });
      }
      return json({ error: 'Not found' }, 404);
    }

    await this._ensureLoaded();

    if (url.pathname === '/snapshot' && req.method === 'GET') {
      return json({
        ok: true,
        snapshot: this.snapshot ? normalizeSnapshotMeta(this.snapshot) : emptyCanonicalSnapshot()
      });
    }

    if (url.pathname === '/refresh' && req.method === 'POST') {
      let body = {};
      try { body = await req.json(); } catch {}
      const fromCron = Boolean(body && body.fromCron === true);
      const source = typeof body?.source === 'string' ? body.source : (fromCron ? 'cron' : '');
      const authorizedServerJob = fromCron || source === 'cron' || source === 'admin';
      if (!authorizedServerJob) {
        return json({
          ok: false,
          blocked: true,
          error: 'server_scheduled_only',
          updated: [],
          snapshot: this.snapshot ? normalizeSnapshotMeta(this.snapshot) : emptyCanonicalSnapshot(),
          items: this.snapshot?.items || {}
        }, 403);
      }

      const force = Boolean(body && body.force);
      const skipSideEffects = Boolean(body && body.skipSideEffects);
      const freshnessS = getPriceFreshnessS(this.env);
      const itemsObj = this.snapshot?.items || {};
      const empty = !Object.keys(itemsObj).length;
      const hasCrypto = Object.values(itemsObj).some(i => i.crypto && i.unit === 'USDT');
      const checkedAt = Number(this.snapshot?.checkedAt || 0);
      const age = checkedAt > 0 ? Math.max(0, now - checkedAt) : freshnessS;

      if (!force && !empty && hasCrypto && age < freshnessS) {
        return json({
          ok: true,
          cached: true,
          updated: [],
          snapshot: normalizeSnapshotMeta(this.snapshot),
          items: itemsObj
        });
      }

      if (force && !fromCron && !empty && hasCrypto && age < 10) {
        return json({
          ok: true,
          cached: true,
          cooldown: true,
          updated: [],
          snapshot: normalizeSnapshotMeta(this.snapshot),
          items: itemsObj
        });
      }

      if (!force && !empty && this.lastFailureAt > 0 && (now - this.lastFailureAt < 15)) {
        return json({
          ok: true,
          cached: true,
          failureCooldown: true,
          updated: [],
          snapshot: normalizeSnapshotMeta(this.snapshot),
          items: itemsObj
        });
      }

      if (isInFlightStateActive(this.inFlightState)) {
        const active = this.inFlightState;
        const settled = await waitForCoordinationState(() => active, IN_FLIGHT_WAIT_MS);
        if (settled?.done && settled.result) {
          return json({
            ok: true,
            coalesced: true,
            updated: settled.result.updated || [],
            snapshot: settled.result.snapshot || this.snapshot,
            items: settled.result.items || this.snapshot?.items || {}
          });
        }
        return json({
          ok: true,
          busy: true,
          updated: [],
          snapshot: this.snapshot ? normalizeSnapshotMeta(this.snapshot) : emptyCanonicalSnapshot(),
          items: this.snapshot?.items || {}
        });
      }

      const jobState = { startedAt: Date.now(), done: false, result: null };
      this.inFlightState = jobState;
      try {
        const result = await refreshPricesLocal(this.env, force, skipSideEffects, this.ctx, this.snapshot);
        if (result && result.snapshot && Array.isArray(result.updated) && result.updated.length > 0) {
          this.lastFailureAt = 0;
          await this._persistSnapshot(normalizeSnapshotMeta(result.snapshot));
        } else if (!result?.updated?.length) {
          this.lastFailureAt = nowS();
        }
        const canonicalSnap = this.snapshot
          ? normalizeSnapshotMeta(this.snapshot)
          : (result?.snapshot ? normalizeSnapshotMeta(result.snapshot) : emptyCanonicalSnapshot());
        const out = {
          ok: true,
          updated: result?.updated || [],
          snapshot: canonicalSnap,
          items: canonicalSnap.items || {}
        };
        jobState.result = out;
        jobState.done = true;
        return json(out);
      } catch (err) {
        this.lastFailureAt = nowS();
        const errSnap = this.snapshot ? normalizeSnapshotMeta(this.snapshot) : emptyCanonicalSnapshot();
        const errOut = {
          ok: false,
          error: err?.message,
          updated: [],
          snapshot: errSnap,
          items: errSnap.items || {}
        };
        jobState.result = errOut;
        jobState.done = true;
        return json(errOut, 200);
      } finally {
        jobState.done = true;
        if (this.inFlightState === jobState) {
          this.inFlightState = null;
        }
      }
    }

    return json({ error: 'Not found' }, 404);
  }
}

export async function refreshPrices(env, force = false, skipSideEffects = false, ctx = null, opts = {}) {
  const fromCron = Boolean(opts && opts.fromCron === true);
  const source = typeof opts?.source === 'string' ? opts.source : (fromCron ? 'cron' : '');
  const authorizedServerJob = fromCron || source === 'cron' || source === 'admin';
  if (!authorizedServerJob) {
    const current = inMemoryPrices ? normalizeSnapshotMeta(inMemoryPrices) : emptyCanonicalSnapshot();
    return {
      ok: false,
      blocked: true,
      error: 'server_scheduled_only',
      items: current.items || {},
      updated: [],
      snapshot: current
    };
  }

  if (hasPriceCoordinator(env)) {
    try {
      const stub = getPriceCoordinatorStub(env);
      const res = await stub.fetch('https://price-coordinator.internal/refresh', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          force: Boolean(force),
          skipSideEffects: Boolean(skipSideEffects),
          fromCron,
          source: source || 'cron'
        })
      });
      if (res && res.ok) {
        const data = await res.json();
        if (data && data.snapshot && data.snapshot.items && Object.keys(data.snapshot.items).length > 0) {
          syncIsolateSnapshot(data.snapshot);
        }
        return {
          items: data?.items || data?.snapshot?.items || inMemoryPrices?.items || {},
          updated: Array.isArray(data?.updated) ? data.updated : [],
          snapshot: data?.snapshot || inMemoryPrices || emptyCanonicalSnapshot(),
          coordinated: true,
          cached: Boolean(data?.cached),
          coalesced: Boolean(data?.coalesced)
        };
      }
    } catch (err) {
      console.error('PriceCoordinator refresh fallback:', err?.message);
    }
  }
  return refreshPricesLocal(env, force, skipSideEffects, ctx);
}

// پالایش و اعتبارسنجی نقاط نمودار از API صرافی‌ها و آرشیوها بدون حذف نوسانات واقعی بازار، بدون نقاط خارج از بازه و بدون برچسب زمان مصنوعی
function validateHistoryPoints(rawPoints, range, now, isDomestic, refPrice = 0, allowLiveAppend = true, refTs = 0) {
  const span = RANGES[range];
  if (!span || !Array.isArray(rawPoints) || rawPoints.length < 2) return [];

  const cleaned = [];
  for (const p of rawPoints) {
    if (!Array.isArray(p) || p.length < 2) continue;
    let ts = Math.floor(Number(p[0]));
    if (ts > 100000000000) ts = Math.floor(ts / 1000);
    const val = Number(p[1]);
    if (Number.isFinite(ts) && ts > 1500000000 && ts <= now + 86400 && Number.isFinite(val) && val > 0) {
      cleaned.push([ts, val]);
    }
  }
  if (cleaned.length < 2) return [];
  cleaned.sort((a, b) => a[0] - b[0]);

  const deduped = [];
  for (const pt of cleaned) {
    if (deduped.length && deduped[deduped.length - 1][0] === pt[0]) {
      deduped[deduped.length - 1][1] = pt[1];
    } else {
      deduped.push(pt);
    }
  }
  if (deduped.length < 2) return [];

  // فیلتر خطای واحد (مانند پرش ۱۰ برابری ریال/تومان در داده‌های داخلی) بدون حذف نوسانات واقعی رمزارزها
  const minRatio = isDomestic ? 0.35 : 0.05;
  const maxRatio = isDomestic ? 2.85 : 20.0;
  const filtered = [deduped[0]];
  for (let i = 1; i < deduped.length; i++) {
    const prev = filtered[filtered.length - 1][1];
    const cur = deduped[i][1];
    const ratio = cur / prev;
    if (ratio >= minRatio && ratio <= maxRatio) {
      filtered.push(deduped[i]);
    }
  }
  const despiked = filterIsolatedHistorySpikes(filtered, isDomestic);
  if (despiked.length < 2) return [];

  const isIntraday = range === '1H' || range === '1D';
  // برای طلا و ارز بازه کاملاً سخت‌گیرانه [now - span, now + maxLead] اعمال می‌شود تا هیچ نقطه‌ای خارج از بازه وارد نمودار و درصد تغییر نشود
  const cryptoBucketLead = isIntraday ? 300 : 86400;
  const minTs = isDomestic ? (now - span) : (now - span - cryptoBucketLead);
  const maxTs = now + (isIntraday ? 60 : 3600);
  const pts = despiked.filter(p => p[0] >= minTs && p[0] <= maxTs);
  if (pts.length < 2) return [];

  // اتصال نقطه فعلی بازار فقط با زمان واقعی منبع و در محدوده بازه مجاز (هرگز زمان now را به داده قدیمی الصاق نکن)
  const validRefTs = Number(refTs) > 1500000000 ? Math.floor(Number(refTs)) : 0;
  if (allowLiveAppend && refPrice > 0 && validRefTs >= minTs && validRefTs <= now + 60) {
    const lastPt = pts[pts.length - 1];
    const diffRatio = Math.abs(lastPt[1] - refPrice) / refPrice;
    if (diffRatio <= 0.35 && validRefTs > lastPt[0]) {
      pts.push([validRefTs, refPrice]);
    }
  }

  return pts;
}

const dailyArchiveMemCache = new Map();

async function fetchIranMarketDailyRaw(sym) {
  const now = nowS();
  const hit = dailyArchiveMemCache.get('im:' + sym);
  if (hit && now - hit.at < 900) return hit.im;
  try {
    const r = await fetch(`https://iran-market.github.io/data/history/${encodeURIComponent(sym)}.json`, {
      headers: { accept: 'application/json', 'user-agent': 'Darayi/1.0' },
      signal: AbortSignal.timeout(4500),
      cf: { cacheTtl: 900, cacheEverything: true }
    });
    if (r.ok) {
      const j = await r.json();
      if (j) {
        setBoundedMapEntry(dailyArchiveMemCache, 'im:' + sym, { at: now, im: j }, 120);
        return j;
      }
    }
  } catch {}
  return hit?.im || null;
}

async function fetchNerkharaDailyRaw(naId) {
  const now = nowS();
  const hit = dailyArchiveMemCache.get('na:' + naId);
  if (hit && now - hit.at < 900) return hit.na;
  try {
    const r = await fetch(`https://nerkhara.com/api/v1/history/${encodeURIComponent(naId)}.json`, {
      headers: { accept: 'application/json', 'user-agent': 'Darayi/1.0' },
      signal: AbortSignal.timeout(4500),
      cf: { cacheTtl: 900, cacheEverything: true }
    });
    if (r.ok) {
      const j = await r.json();
      if (j) {
        setBoundedMapEntry(dailyArchiveMemCache, 'na:' + naId, { at: now, na: j }, 120);
        return j;
      }
    }
  } catch {}
  return hit?.na || null;
}

function parseArchiveRecTs(rec) {
  if (!rec) return 0;
  if (typeof rec.t === 'number' && Number.isFinite(rec.t)) {
    return rec.t > 1e12 ? Math.floor(rec.t / 1000) : Math.floor(rec.t);
  }
  if (typeof rec.t === 'string' && rec.t.trim()) {
    const ms = Date.parse(rec.t);
    if (Number.isFinite(ms) && ms > 1500000000000) return Math.floor(ms / 1000);
  }
  if (typeof rec.date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(rec.date)) {
    const ms = Date.parse(rec.date.slice(0, 10) + 'T12:00:00Z');
    if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  }
  return 0;
}

// استخراج تاریخچه واقعی طلا، سکه و ارز بدون هیچ‌گونه نقطه مصنوعی، خط فرضی، یا ترکیب منابع ناسازگار
async function archiveHistory(id, range, liveItem = null, env = null) {
  const now = nowS();
  const span = RANGES[range] || 86400;
  const minTs = now - span;
  const maxSlice = range === '3D' ? 10 : range === '1W' ? 18 : range === '1M' ? 45 : 400;
  const liveSrc = normalizeHistorySourceTag(liveItem?.src);
  const curPrice = (liveItem && Number(liveItem.price) > 0 && !isPriceItemStale(liveItem, id, now))
    ? preservePricePrecision(liveItem.price)
    : 0;
  const curTs = Number(liveItem?.sourceTimestamp) > 0
    ? Math.floor(Number(liveItem.sourceTimestamp))
    : (Number(liveItem?.t) > 1500000000 ? Math.floor(Number(liveItem.t)) : (Number(liveItem?.receivedAt) > 1500000000 ? Math.floor(Number(liveItem.receivedAt)) : 0));

  // ۱. برای بازه‌های کوتاه‌مدت (1H و 1D): نقاط واقعی یک منبع واحد در D1 + پر کردن هم‌منبع و کنترل‌شده ابتدای ۲۴ ساعت
  if (range === '1H' || range === '1D') {
    const windowStart = now - span;
    const d1Pts = await queryD1DomesticHistoryRaw(env, id, windowStart);
    const memPts = (id === 'usdt' && d1Pts.length >= 4)
      ? []
      : (domesticIntradayTicks.get(id) || []).filter(p => p[0] >= windowStart && p[0] <= now + 60);
    const livePoint = (curPrice > 0 && curTs >= windowStart && curTs <= now + 60)
      ? [curTs, curPrice, liveSrc]
      : null;

    const consistent = selectConsistentIntradaySeries([...d1Pts, ...memPts], {
      preferredSource: liveSrc,
      minTs: windowStart,
      maxTs: now + 60,
      livePoint
    });
    const deduped = consistent.points;
    const canonicalSrc = consistent.canonicalSource || '';

    if (range === '1D' && (!deduped.length || deduped[0][0] > windowStart + 3600)) {
      const sym = id === 'usdt' ? 'USDT_IRR' : (IRAN_MARKET_MAP[id] || [])[0];
      const naId = NERKHARA_MAP[id];
      const targetAnchorSrc = canonicalSrc || liveSrc;

      // انتخاب هدفمند انکر روزانه مطابق منبع پیوسته دارایی؛ تنها در حالت Cold Start (< 2 نقطه) منبع جایگزین یکتا واکشی می‌شود
      const needColdFallback = deduped.length < 2;
      const shouldFetchIm = Boolean(sym) && (targetAnchorSrc === 'iran_market' || targetAnchorSrc === '' || needColdFallback);
      const shouldFetchNa = Boolean(naId) && (targetAnchorSrc === 'nerkhara' || targetAnchorSrc === '' || needColdFallback);

      const [imAnchorSettled, naAnchorSettled] = await Promise.allSettled([
        shouldFetchIm ? fetchIranMarketDailyRaw(sym) : Promise.resolve(null),
        shouldFetchNa ? fetchNerkharaDailyRaw(naId) : Promise.resolve(null)
      ]);
      const jIm = imAnchorSettled.status === 'fulfilled' ? imAnchorSettled.value : null;
      const nj = naAnchorSettled.status === 'fulfilled' ? naAnchorSettled.value : null;

      const upperBoundTs = deduped.length ? (deduped[0][0] - 300) : ((curTs > windowStart ? curTs : now) + 1);

      const extractImAnchors = () => {
        if (!jIm) return [];
        const ptsOut = [];
        const records = Array.isArray(jIm?.data) ? jIm.data : jIm?.data?.records;
        const isToman = jIm?.meta?.unit === 'toman' || jIm?.meta?.currency === 'IRT';
        const div = isToman ? 1 : 10;
        if (Array.isArray(records) && records.length) {
          const recent = records.slice(-5);
          let prevCloseForWindow = null;
          for (const rec of recent) {
            const startTs = parseArchiveRecTs(rec);
            if (!startTs) continue;
            const openVal = Number(rec.open) > 0 ? preservePricePrecision(Number(rec.open) / div) : 0;
            const closeVal = Number(rec.close) > 0 ? preservePricePrecision(Number(rec.close) / div) : 0;
            if (startTs >= windowStart - 2 * 86400 && startTs <= windowStart && (closeVal > 0 || openVal > 0)) {
              prevCloseForWindow = closeVal || openVal;
            }
            if (openVal > 0 && startTs >= windowStart && startTs < upperBoundTs) {
              ptsOut.push([startTs, openVal]);
            }
            if (closeVal > 0) {
              const pubMs = typeof jIm?.meta?.published_at === 'string' ? Date.parse(jIm.meta.published_at) : NaN;
              const recEndTs = (rec === recent[recent.length - 1] && Number.isFinite(pubMs))
                ? Math.floor(pubMs / 1000)
                : (startTs + 45000);
              if (recEndTs >= windowStart && recEndTs <= now && recEndTs < upperBoundTs) {
                ptsOut.push([recEndTs, closeVal]);
              }
            }
          }
          if (prevCloseForWindow && prevCloseForWindow > 0 && windowStart < upperBoundTs) {
            ptsOut.unshift([windowStart, prevCloseForWindow]);
          }
        }
        return ptsOut;
      };

      const extractNaAnchors = () => {
        if (!nj) return [];
        const ptsOut = [];
        const pts = nj?.points;
        if (Array.isArray(pts) && pts.length) {
          const recentNa = pts.slice(-4);
          let bestVal = 0;
          for (const row of recentNa) {
            if (!Array.isArray(row) || row.length < 2) continue;
            const dStr = String(row[0] || '').trim();
            const v = preservePricePrecision(row[1]);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(dStr) || !(v > 0)) continue;
            const ts = Math.floor(Date.parse(`${dStr}T12:00:00Z`) / 1000);
            if (ts >= windowStart - 2 * 86400 && ts <= windowStart + 43200) bestVal = v;
            if (ts >= windowStart && ts <= now && ts < upperBoundTs) {
              ptsOut.push([ts, v]);
            }
          }
          if (bestVal > 0 && windowStart < upperBoundTs) {
            if (ptsOut.length && ptsOut[0][1] === bestVal) {
              ptsOut[0] = [windowStart, bestVal];
            } else if (!ptsOut.length || ptsOut[0][0] > windowStart + 3600) {
              ptsOut.unshift([windowStart, bestVal]);
            }
          }
        }
        return ptsOut;
      };

      const anchorCandidates = targetAnchorSrc === 'iran_market'
        ? [{ src: 'iran_market', pts: extractImAnchors() }, { src: 'nerkhara', pts: extractNaAnchors() }]
        : [{ src: 'nerkhara', pts: extractNaAnchors() }, { src: 'iran_market', pts: extractImAnchors() }];

      if (deduped.length >= 2) {
        // انکر فقط زمانی به ابتدای نقاط درون‌روزی اضافه می‌شود که با منبع سری اصلی هم‌خوان یا در مرز کاملاً پیوسته باشد
        const compatibleAnchor = anchorCandidates.find(
          (cand) => cand.pts.length > 0 && isArchiveAnchorCompatible(cand.src, canonicalSrc, cand.pts[cand.pts.length - 1][1], deduped[0][1])
        );
        if (compatibleAnchor) {
          const merged = [...compatibleAnchor.pts, ...deduped];
          merged.sort((a, b) => a[0] - b[0]);
          const finalOut = [];
          for (const pt of merged) {
            if (finalOut.length && finalOut[finalOut.length - 1][0] === pt[0]) {
              finalOut[finalOut.length - 1][1] = pt[1];
            } else {
              finalOut.push(pt);
            }
          }
          if (finalOut.length >= 2) return { points: finalOut, source: 'd1_intraday', chartSource: canonicalSrc || compatibleAnchor.src || null };
        }
      } else {
        // در حالت Cold Start (کمتر از ۲ نقطه درون‌روزی)، تنها از یک منبع آرشیو یکدست استفاده کن
        const singleArchive = anchorCandidates.find((cand) => cand.pts.length > 0);
        if (singleArchive) {
          const merged = [...singleArchive.pts];
          for (const pt of deduped) {
            if (pt[0] > (merged[merged.length - 1]?.[0] || 0)) {
              const lastP = merged[merged.length - 1]?.[1] || 0;
              const sameSrcOrContinuous = (canonicalSrc === singleArchive.src) || (!canonicalSrc && lastP > 0 && Math.abs(pt[1] - lastP) / lastP <= 0.015);
              if (sameSrcOrContinuous) merged.push(pt);
            }
          }
          if (curPrice > 0 && curTs >= windowStart && curTs <= now + 60 && curTs > (merged.at(-1)?.[0] || 0)) {
            const lastP = merged.at(-1)?.[1] || 0;
            if (isLivePointCompatibleWithChart(singleArchive.src, liveSrc, lastP, curPrice, 0.015)) merged.push([curTs, curPrice]);
          }
          merged.sort((a, b) => a[0] - b[0]);
          const finalOut = [];
          for (const pt of merged) {
            if (finalOut.length && finalOut[finalOut.length - 1][0] === pt[0]) {
              finalOut[finalOut.length - 1][1] = pt[1];
            } else {
              finalOut.push(pt);
            }
          }
          if (finalOut.length >= 2) return { points: finalOut, source: 'd1_intraday', chartSource: singleArchive.src || null };
        }
      }
    }

    return { points: deduped.length >= 2 ? deduped : [], source: 'd1_intraday', chartSource: canonicalSrc || null };
  }

  // ۲. برای بازه‌های چندروزه و بلندمدت (3D, 1W, 1M, 1Y): واکشی هم‌زمان آرشیو iran-market و NerkhAra با اولویت هماهنگ با منبع زنده
  const sym = id === 'usdt' ? 'USDT_IRR' : (IRAN_MARKET_MAP[id] || [])[0];
  const naId = NERKHARA_MAP[id];
  const [imMultiSettled, naMultiSettled] = await Promise.allSettled([
    sym ? fetchIranMarketDailyRaw(sym) : Promise.resolve(null),
    naId ? fetchNerkharaDailyRaw(naId) : Promise.resolve(null)
  ]);

  const appendCompatibleMultiLiveTail = (out, archSource) => {
    if (!(curPrice > 0) || curTs < minTs || curTs > now + 3600 || curTs <= (out.at(-1)?.[0] || 0)) return;
    const lastP = out.at(-1)?.[1] || 0;
    if (isLivePointCompatibleWithChart(archSource, liveSrc, lastP, curPrice, 0.015)) {
      out.push([curTs, curPrice]);
    }
  };

  const tryImMulti = () => {
    if (!sym || imMultiSettled.status !== 'fulfilled' || !imMultiSettled.value) return null;
    try {
      const j = imMultiSettled.value;
      const records = Array.isArray(j?.data) ? j.data : j?.data?.records;
      const isToman = j?.meta?.unit === 'toman' || j?.meta?.currency === 'IRT';
      const div = isToman ? 1 : 10;
      if (Array.isArray(records) && records.length >= 2) {
        const parsedOut = [];
        for (const rec of records) {
          const closeRaw = Number(rec.close);
          if (!(closeRaw > 0)) continue;
          const closeToman = preservePricePrecision(closeRaw / div);
          const baseTs = parseArchiveRecTs(rec);
          if (baseTs >= minTs && baseTs <= now + 3600) {
            parsedOut.push([baseTs, closeToman]);
          }
        }
        parsedOut.sort((a, b) => a[0] - b[0]);
        const out = parsedOut.slice(-maxSlice);
        appendCompatibleMultiLiveTail(out, 'iran_market');
        if (out.length >= 2) return { points: out, source: 'iran_market', chartSource: 'iran_market' };
      }
    } catch {}
    return null;
  };

  const tryNaMulti = () => {
    if (!naId || naMultiSettled.status !== 'fulfilled' || !naMultiSettled.value) return null;
    try {
      const j = naMultiSettled.value;
      const pts = j?.points;
      if (Array.isArray(pts) && pts.length >= 2) {
        const parsedOut = [];
        for (const row of pts) {
          if (!Array.isArray(row) || row.length < 2) continue;
          const dateStr = String(row[0] || '').trim();
          const val = preservePricePrecision(row[1]);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !(val > 0)) continue;
          const ts = Math.floor(Date.parse(`${dateStr}T12:00:00Z`) / 1000);
          if (Number.isFinite(ts) && ts >= minTs && ts <= now + 3600) {
            parsedOut.push([ts, val]);
          }
        }
        parsedOut.sort((a, b) => a[0] - b[0]);
        const out = parsedOut.slice(-maxSlice);
        appendCompatibleMultiLiveTail(out, 'nerkhara');
        if (out.length >= 2) return { points: out, source: 'nerkhara', chartSource: 'nerkhara' };
      }
    } catch {}
    return null;
  };

  const multiOrder = liveSrc === 'nerkhara' ? [tryNaMulti, tryImMulti] : [tryImMulti, tryNaMulti];
  for (const fn of multiOrder) {
    const hit = fn();
    if (hit) return hit;
  }

  // منبع سوم تاریخچه روزانه (پشتیبان): آرشیو نرخ‌سنج (rates.json)
  const key = (NERKH[id] || [])[0] || (DOMESTIC_EXTRA[id] || [])[0];
  if (key) {
    try {
      const r = await fetch('https://nerkh.jahankhahan.shop/data/rates.json', {
        headers: { accept: 'application/json', 'user-agent': 'Darayi/1.0 (personal portfolio app)' },
        signal: AbortSignal.timeout(10000),
        cf: { cacheTtl: 3600, cacheEverything: true }
      });
      if (r.ok) {
        const text = await r.text();
        const marker = '"key":"' + key + '"';
        const idx = text.indexOf(marker);
        if (idx !== -1) {
          const daysIdx = text.indexOf('"days":', idx);
          const endDaysIdx = text.indexOf(']]', daysIdx);
          if (daysIdx !== -1 && endDaysIdx !== -1) {
            const days = JSON.parse(text.slice(daysIdx + 7, endDaysIdx + 2));
            const parsedOut = [];
            for (const [d, v] of days) {
              const m = /^(\d{4})\/(\d{2})\/(\d{2})$/.exec(d);
              if (!m || !(v > 0)) continue;
              const [gy, gm, gd] = jalaliToGregorian(+m[1], +m[2], +m[3]);
              const ts = Math.floor(Date.UTC(gy, gm - 1, gd, 12) / 1000) - 12600;
              if (ts >= minTs && ts <= now + 3600) {
                parsedOut.push([ts, Number(v)]);
              }
            }
            parsedOut.sort((a, b) => a[0] - b[0]);
            const out = parsedOut.slice(-maxSlice);
            appendCompatibleMultiLiveTail(out, 'nerkhsanj');
            if (out.length >= 2) return { points: out, source: 'nerkhsanj', chartSource: 'nerkhsanj' };
          }
        }
      }
    } catch {}
  }

  // فقط در صورتی که هر سه آرشیو روزانه برای بازه 3D یا 1W در دسترس نباشند، به تاریخچه D1 (یک منبع پیوسته) مراجعه کن
  if (range === '3D' || range === '1W') {
    const d1RawFallback = await queryD1DomesticHistoryRaw(env, id, minTs);
    const livePtFallback = (curPrice > 0 && curTs >= minTs && curTs <= now + 3600) ? [curTs, curPrice, liveSrc] : null;
    const consistentObjFallback = selectConsistentIntradaySeries(d1RawFallback, {
      preferredSource: liveSrc,
      minTs,
      maxTs: now + 3600,
      livePoint: livePtFallback
    });
    if (consistentObjFallback.points.length >= 2) {
      return { points: consistentObjFallback.points, source: 'd1_intraday', chartSource: consistentObjFallback.canonicalSource || null };
    }
  }
  return { points: [], source: 'archive', chartSource: null };
}

const historyMemCache = new Map();
const historyInFlight = new Map();
const histKvWriteAt = new Map();

async function saveUsdtHistoryCache(env, cacheKey, payload, now) {
  if (hasPricesKv(env)) {
    await env.PRICES_KV.put(cacheKey, JSON.stringify(payload), { expirationTtl: 21600 });
    return;
  }
  if (env && env.DB) {
    await kvPut(env, cacheKey, payload, now);
  }
}

async function loadUsdtHistoryCache(env, cacheKey) {
  if (hasPricesKv(env)) {
    try {
      const saved = await env.PRICES_KV.get(cacheKey, { type: 'json', cacheTtl: 300 });
      if (saved && Array.isArray(saved.points)) return saved;
    } catch {}
  }
  if (env && env.DB) {
    try {
      const row = await kvGet(env, cacheKey);
      if (row && row.v) {
        const parsed = typeof row.v === 'string' ? JSON.parse(row.v) : row.v;
        if (parsed && Array.isArray(parsed.points)) return parsed;
      }
    } catch {}
  }
  return null;
}

async function wallexHistory(symbol, range, refPrice = 0) {
  const now = nowS();
  const cfg = {
    '1H': ['1', 3600, 60],
    '1D': ['15', 86400, 900],
    '3D': ['60', 259200, 3600],
    '1W': ['60', 604800, 3600],
    '1M': ['1D', 2592000, 86400],
    '1Y': ['1D', 31536000, 86400]
  }[range] || ['15', 86400, 900];
  const [res, span, bucket] = cfg;
  const endTs = Math.floor(now / bucket) * bucket;
  const startTs = endTs - span;
  try {
    const j = await fetchJSON(`https://api.wallex.ir/v1/udf/history?symbol=${symbol}&resolution=${res}&from=${startTs}&to=${endTs}`, 5);
    if (j?.s === 'ok' && Array.isArray(j.t) && Array.isArray(j.c) && j.t.length >= 2) {
      const raw = [];
      for (let i = 0; i < j.t.length; i++) {
        const ts = Number(j.t[i]), c = Number(j.c[i]);
        if (Number.isFinite(ts) && c > 0) {
          const bTs = Math.floor(ts / bucket) * bucket;
          raw.push([bTs, Math.round(c)]);
        }
      }
      const deduped = [];
      for (const pt of raw) {
        if (deduped.length && deduped[deduped.length - 1][0] === pt[0]) {
          deduped[deduped.length - 1][1] = pt[1];
        } else {
          deduped.push(pt);
        }
      }
      // حذف جهش‌های تک‌تیکی لحظه‌ای بدون تغییر واقعی روند
      let clean = deduped;
      if (deduped.length >= 5) {
        const vals = deduped.map(p => p[1]).slice().sort((a, b) => a - b);
        const med = vals[Math.floor(vals.length / 2)] || 0;
        if (med > 0) {
          clean = deduped.filter((p, idx) => {
            if (Math.abs(p[1] - med) / med <= 0.15) return true;
            const prev = idx > 0 ? deduped[idx - 1][1] : p[1];
            const next = idx < deduped.length - 1 ? deduped[idx + 1][1] : p[1];
            return Math.abs(p[1] - prev) / (prev || med) <= 0.04 && Math.abs(p[1] - next) / (next || med) <= 0.04;
          });
        }
      }
      return validateHistoryPoints(clean.length >= 2 ? clean : deduped, range, now, true, refPrice, false);
    }
  } catch {}
  return [];
}

export async function history(env, url, ctx = null) {
  const id = url.searchParams.get('id') || '', range = url.searchParams.get('range') || '1D';
  if (!/^[a-z0-9]{1,20}$/.test(id) || !Object.hasOwn(RANGES, range)) throw new HttpError(400, 'پارامتر نامعتبر است.');

  const cacheKey = `${id}:${range}`;
  const t = nowS();
  const ttlSec = (range === '1H' || range === '1D') ? 60 : 900;

  // ۱. بررسی کش حافظه Worker
  const mem = historyMemCache.get(cacheKey);
  if (mem && (t - mem.at < ttlSec) && mem.data?.points?.length >= 2) {
    return json(mem.data, 200, { 'cache-control': `public, max-age=${ttlSec}` });
  }

  // ۲. بررسی Cloudflare Cache API با کلید مجزا برای هر دارایی و بازه (بدون اطلاعات کاربر)
  let edgeCache = null;
  const edgeHistoryUrl = `https://edge.darayi.local/api/history?id=${encodeURIComponent(id)}&range=${encodeURIComponent(range)}`;
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      edgeCache = caches.default;
      const cachedRes = await edgeCache.match(edgeHistoryUrl);
      if (cachedRes) {
        const cachedAt = Number(cachedRes.headers.get('x-darayi-cached-at') || 0);
        if (cachedAt > 0 && (t - cachedAt <= ttlSec)) {
          return cachedRes;
        }
      }
    }
  } catch {}

  // ۳. ادغام درخواست‌های هم‌زمان (In-Flight Request Coalescing) بدون اشتراک‌گذاری Promise بین درخواست‌ها
  const existingHistState = historyInFlight.get(cacheKey);
  if (isInFlightStateActive(existingHistState)) {
    const settled = await waitForCoordinationState(() => existingHistState, IN_FLIGHT_WAIT_MS);
    if (settled?.done && settled.result) {
      return json(settled.result.body, 200, settled.result.headers);
    }
    const memAfterWait = historyMemCache.get(cacheKey);
    if (memAfterWait && memAfterWait.data?.points?.length >= 2) {
      return json(memAfterWait.data, 200, { 'cache-control': `public, max-age=${ttlSec}` });
    }
  } else if (existingHistState && !isInFlightStateActive(existingHistState)) {
    historyInFlight.delete(cacheKey);
  }

  const histState = { startedAt: Date.now(), done: false, result: null };
  historyInFlight.set(cacheKey, histState);
  let resPayload = null;
  try {
    // مسیر نمودارها هرگز نباید به‌صورت غیرمستقیم فرایند دریافت قیمت لحظه‌ای از صرافی‌ها را آغاز کند
    const prices = await getPrices(env);
    const it = prices.items?.[id];
    const isDomesticAsset = id !== 'usdt' && (Boolean(NERKH[id]) || Boolean(DOMESTIC_EXTRA[id]) || Boolean(IRAN_MARKET_MAP[id]) || Boolean(DOMESTIC_META[id]) || it?.kind === 'domestic');
    if (Object.keys(prices.items || {}).length > 0 && !it && id !== 'usdt' && !isDomesticAsset && !ASSETS[id]) {
      resPayload = {
        body: { id, range, currency: 'USDT', points: [], unavailable: true, reason: 'unknown_asset' },
        headers: { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=60' }
      };
      return json(resPayload.body, 200, resPayload.headers);
    }

    const buildCachedResult = (payload) => {
      setBoundedMapEntry(historyMemCache, cacheKey, { at: t, data: payload }, 400);
      const headers = {
        'access-control-allow-origin': '*',
        'cache-control': `public, max-age=${ttlSec}`,
        'x-darayi-cached-at': String(t)
      };
      if (edgeCache && ctx && ctx.waitUntil && payload.points?.length >= 2) {
        try { ctx.waitUntil(edgeCache.put(edgeHistoryUrl, json(payload, 200, headers))); } catch {}
      }
      return { body: payload, headers };
    };

    const liveRefTs = it ? (Number(it.sourceTimestamp) > 1500000000 ? Math.floor(Number(it.sourceTimestamp)) : (Number(it.t) > 1500000000 ? Math.floor(Number(it.t)) : 0)) : 0;

    // ۱. تاریخچه رمزارزها و تتر (مستقیم از کندل‌های واقعی صرافی)
    if (it?.crypto || !isDomesticAsset) {
      if (id === 'usdt') {
        const refP = (it && !isPriceItemStale(it, 'usdt', t)) ? (it.price || 0) : 0;
        const usdtCacheKey = `hist_cache:usdt:${range}`;
        let pts = await wallexHistory('USDTTMN', range, refP);
        let srcUsed = 'wallex';
        if (pts.length >= 2) {
          const lastW = histKvWriteAt.get(usdtCacheKey) || 0;
          if (t - lastW >= 180) {
            histKvWriteAt.set(usdtCacheKey, t);
            const saveJob = saveUsdtHistoryCache(env, usdtCacheKey, { t, points: pts }, t).catch(() => {});
            if (ctx?.waitUntil) ctx.waitUntil(saveJob);
          }
        } else {
          try {
            const saved = await loadUsdtHistoryCache(env, usdtCacheKey);
            const maxAge = 21600;
            if (saved && Array.isArray(saved.points) && saved.points.length >= 2 && (t - (saved.t || 0) <= maxAge)) {
              pts = validateHistoryPoints(saved.points, range, t, true, refP, false, liveRefTs);
              srcUsed = 'wallex_cache';
            }
          } catch {}
        }
        let archChartSource = null;
        if (pts.length < 2) {
          const archRes = await archiveHistory('usdt', range, it, env);
          pts = validateHistoryPoints(archRes.points, range, t, true, refP, false, liveRefTs);
          srcUsed = archRes.source || ((range === '1H' || range === '1D') ? 'd1_intraday' : 'archive');
          archChartSource = archRes.chartSource || null;
        }
        if (pts.length >= 2) {
          const usdtChartSource = (srcUsed === 'wallex' || srcUsed === 'wallex_cache')
            ? 'wallex'
            : (normalizeHistorySourceTag(archChartSource || srcUsed) || null);
          const itSrc = normalizeHistorySourceTag(it?.src);
          if (refP > 0 && liveRefTs > 1500000000 && liveRefTs <= t + 60) {
            const lastPt = pts[pts.length - 1];
            const roundedRef = Math.round(refP);
            if (lastPt && isLivePointCompatibleWithChart(usdtChartSource, itSrc, lastPt[1], roundedRef, 0.015)) {
              if (liveRefTs > lastPt[0]) {
                pts = [...pts, [liveRefTs, roundedRef]];
              } else if (liveRefTs === lastPt[0]) {
                pts = pts.slice();
                pts[pts.length - 1] = [lastPt[0], roundedRef];
              }
            }
          }
          const meta = buildHistoryMetadata({ id, range, source: srcUsed, chartSource: usdtChartSource, points: pts, liveItem: it, nowSec: t, isDomestic: true });
          resPayload = buildCachedResult({ id, range, currency: 'IRT', ...meta, points: pts });
          return json(resPayload.body, 200, resPayload.headers);
        }
        resPayload = { body: { id, range, currency: 'IRT', points: [], unavailable: true, reason: 'insufficient_real_points' }, headers: {} };
        return json(resPayload.body, 200, resPayload.headers);
      }

      const [iv, lim] = KL[range], base = (it?.sym || id).toUpperCase();
      const refP = (it && !isPriceItemStale(it, id, t)) ? (it.price || 0) : 0;
      const exchangeOrder = range === '1Y'
        ? [...new Set([it?.src !== 'okx' ? it?.src : null, 'kucoin', 'gate', 'okx', 'binance'].filter(Boolean))]
        : [...new Set([it?.src, 'kucoin', 'okx', 'gate', 'binance'].filter(Boolean))];
      const tryExchangeKlines = async (name) => {
        const src = SOURCES[name];
        if (!src) throw new Error('missing_source');
        const pair = (it && name === it.src && it.pair)
          ? it.pair
          : name === 'gate' ? `${base}_USDT` : name === 'binance' ? `${base}USDT` : `${base}-USDT`;
        const rawPts = await src.klines(pair, iv, lim);
        const allowCryptoLiveAppend = !it?.src || normalizeHistorySourceTag(it.src) === normalizeHistorySourceTag(name);
        const points = validateHistoryPoints(rawPts, range, t, false, refP, allowCryptoLiveAppend, liveRefTs);
        if (points.length >= 2) return { name, points };
        throw new Error('insufficient_points');
      };
      if (exchangeOrder.length) {
        try {
          const firstHit = await tryExchangeKlines(exchangeOrder[0]);
          const meta = buildHistoryMetadata({ id, range, source: firstHit.name, chartSource: firstHit.name, points: firstHit.points, liveItem: it, nowSec: t, isDomestic: false });
          resPayload = buildCachedResult({ id, range, currency: 'USDT', ...meta, points: firstHit.points });
          return json(resPayload.body, 200, resPayload.headers);
        } catch {}
        if (exchangeOrder.length > 1) {
          try {
            const raceHit = await Promise.any(exchangeOrder.slice(1).map((name) => tryExchangeKlines(name)));
            const meta = buildHistoryMetadata({ id, range, source: raceHit.name, chartSource: raceHit.name, points: raceHit.points, liveItem: it, nowSec: t, isDomestic: false });
            resPayload = buildCachedResult({ id, range, currency: 'USDT', ...meta, points: raceHit.points });
            return json(resPayload.body, 200, resPayload.headers);
          } catch {}
        }
      }
      resPayload = { body: { id, range, currency: 'USDT', points: [], unavailable: true, reason: 'exchange_klines_unavailable' }, headers: {} };
      return json(resPayload.body, 200, resPayload.headers);
    }

    // ۲. تاریخچه واقعی طلا، سکه و ارزهای داخلی (بدون هیچ نقطه مصنوعی و با فیلتر سخت‌گیرانه بازه)
    let archRes = { points: [], source: 'archive', chartSource: null };
    try {
      archRes = await archiveHistory(id, range, it, env);
    } catch {}

    const curPrice = (it && !isPriceItemStale(it, id, t)) ? (it.price || 0) : 0;
    const isIntraday = range === '1H' || range === '1D';
    // appendCompatibleMultiLiveTail و selectConsistentIntradaySeries کنترل هم‌منبعی را انجام داده‌اند؛ از الحاق بدون بررسی منبع در validateHistoryPoints جلوگیری می‌شود
    const points = validateHistoryPoints(archRes.points, range, t, true, curPrice, false, liveRefTs);
    if (points.length < 2) {
      resPayload = {
        body: {
          id,
          range,
          currency: it?.unit || 'IRT',
          points: [],
          unavailable: true,
          reason: isIntraday ? 'insufficient_intraday_history' : 'archive_unavailable'
        },
        headers: {}
      };
      return json(resPayload.body, 200, resPayload.headers);
    }

    const srcUsed = archRes.source || (isIntraday ? 'd1_intraday' : 'archive');
    const meta = buildHistoryMetadata({ id, range, source: srcUsed, chartSource: archRes.chartSource || null, points, liveItem: it, nowSec: t, isDomestic: true });
    resPayload = buildCachedResult({
      id,
      range,
      currency: it?.unit || 'IRT',
      ...meta,
      points
    });
    return json(resPayload.body, 200, resPayload.headers);
  } finally {
    if (!resPayload) {
      const memFallback = historyMemCache.get(cacheKey);
      if (memFallback?.data) {
        resPayload = { body: memFallback.data, headers: { 'cache-control': `public, max-age=${ttlSec}` } };
      }
    }
    histState.result = resPayload;
    histState.done = true;
    if (historyInFlight.get(cacheKey) === histState) {
      historyInFlight.delete(cacheKey);
    }
  }
}

let lastAlertCheckTime = 0;
let hasActiveAlertsCache = null;
let hasActiveAlertsCacheTime = 0;

async function ensureLegacyAlertSchema(env) {
  if (!env || !env.DB) return;
  const createStmts = [
    "CREATE TABLE IF NOT EXISTS alert_units (alert_id TEXT PRIMARY KEY, currency TEXT NOT NULL DEFAULT 'IRT')",
    "CREATE TABLE IF NOT EXISTS alert_state (alert_id TEXT PRIMARY KEY, version TEXT NOT NULL DEFAULT 'legacy')",
    'CREATE TABLE IF NOT EXISTS alert_delivery (alert_id TEXT PRIMARY KEY, lease_until INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0)'
  ];
  for (const sql of createStmts) {
    try { await env.DB.prepare(sql).run(); } catch {}
  }
  await ensureTableColumns(env, 'alerts', [
    ['triggered_at', 'INTEGER'],
    ['attempts', 'INTEGER NOT NULL DEFAULT 0'],
    ['created_at', 'INTEGER NOT NULL DEFAULT 0']
  ]);
  await ensureTableColumns(env, 'alert_units', [['currency', "TEXT NOT NULL DEFAULT 'IRT'"]]);
  await ensureTableColumns(env, 'alert_state', [['version', "TEXT NOT NULL DEFAULT 'legacy'"]]);
  await ensureTableColumns(env, 'alert_delivery', [
    ['lease_until', 'INTEGER NOT NULL DEFAULT 0'],
    ['retry_at', 'INTEGER NOT NULL DEFAULT 0']
  ]);
  try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_alerts_user ON alerts(user_id)').run(); } catch {}
  try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_alerts_active ON alerts(triggered_at)').run(); } catch {}
}

export async function checkAlerts(env, items) {
  if (!env.DB) return 0;
  const t = nowS();
  if (t - lastAlertCheckTime < 60) return 0;
  lastAlertCheckTime = t;

  if (hasActiveAlertsCache === false && (t - hasActiveAlertsCacheTime < 1800)) {
    return 0;
  }

  try {
    const alertExists = await env.DB.prepare('SELECT 1 FROM alerts WHERE triggered_at IS NULL LIMIT 1').first();
    if (!alertExists) {
      hasActiveAlertsCache = false;
      hasActiveAlertsCacheTime = t;
      return 0;
    }
    hasActiveAlertsCache = true;
    hasActiveAlertsCacheTime = t;
  } catch { return 0; }

  const canSendMail = Boolean(env.MAIL_WEBHOOK_URL && env.MAIL_WEBHOOK_SECRET || env.RESEND_API_KEY || env.EMAIL);
  let sent = 0;
  const alertQuery = `SELECT a.id,a.user_id,a.asset_id,a.direction,a.price,a.attempts,COALESCE(c.currency,'IRT') AS currency,COALESCE(g.version,'legacy') AS version,u.email,u.name FROM alerts a LEFT JOIN alert_units c ON c.alert_id=a.id LEFT JOIN alert_state g ON g.alert_id=a.id JOIN users u ON u.id=a.user_id LEFT JOIN alert_delivery d ON d.alert_id=a.id WHERE a.triggered_at IS NULL AND a.attempts<5 AND COALESCE(d.retry_at,0)<=? AND COALESCE(d.lease_until,0)<=?`;
  let rows;
  try {
    rows = (await env.DB.prepare(alertQuery).bind(t, t).all()).results;
  } catch (err) {
    if (!/no such (column|table)/i.test(String(err?.message || ''))) throw err;
    await ensureLegacyAlertSchema(env);
    rows = (await env.DB.prepare(alertQuery).bind(t, t).all()).results;
  }
  for (const a of rows) {
    let cur = items[a.asset_id];
    if (!cur || (cur.crypto && a.asset_id !== 'usdt' && cur.unit !== 'USDT') || isPriceItemStale(cur, a.asset_id, t)) continue;
    if (a.currency === 'IRT' && cur.crypto && a.asset_id !== 'usdt') {
      const fx = items.usdt;
      if (!fx || isPriceItemStale(fx, 'usdt', t)) continue;
      cur = { ...cur, price: cur.price * fx.price, crypto: false, unit: 'IRT' };
    }
    if (!(a.direction === 'above' ? cur.price >= a.price : cur.price <= a.price)) continue;

    const bumpAlertRev = async (uidTarget) => {
      if (!uidTarget) return;
      userDataCache.delete(uidTarget);
      const revTs = Date.now() * 1000 + randInt(1000);
      try {
        await env.DB.prepare('UPDATE user_data SET updated_at=CASE WHEN updated_at>=? THEN updated_at+1 ELSE ? END WHERE user_id=?').bind(revTs, revTs, uidTarget).run();
      } catch {}
    };

    if (!canSendMail) {
      await env.DB.prepare("UPDATE alerts SET triggered_at=? WHERE id=? AND triggered_at IS NULL").bind(t, a.id).run();
      await bumpAlertRev(a.user_id);
      sent++;
      continue;
    }

    const claim = await env.DB.prepare('INSERT INTO alert_delivery(alert_id,lease_until,retry_at) VALUES(?,?,0) ON CONFLICT(alert_id) DO UPDATE SET lease_until=excluded.lease_until WHERE alert_delivery.lease_until<? AND alert_delivery.retry_at<=?').bind(a.id, t + 120, t, t).run();
    if (claim.meta.changes !== 1) continue;
    const unit = a.currency === 'USDT' ? 'USDT' : a.currency === 'USD' ? 'دلار' : 'تومان';
    const name = items[a.asset_id]?.name || ASSETS[a.asset_id] || a.asset_id.toUpperCase();
    const fa = (n) => Number(n).toLocaleString('fa-IR', { maximumSignificantDigits: 8 });
    const dir = a.direction === 'above' ? 'بالاتر از' : 'پایین‌تر از';
    try {
      await sendMail(env, {
        deliveryId: 'alert-' + await sha256(a.id + ':' + a.price + ':' + a.direction + ':' + a.currency + ':' + a.version),
        to: a.email,
        subject: `هشدار قیمت: ${name}`,
        text: `${name} به ${dir} ${fa(a.price)} ${unit} رسید. قیمت فعلی: ${fa(cur.price)} ${unit}.`,
        html: mailShell(`هشدار قیمت ${name}`, `<p style="color:#444;line-height:1.9">${esc(name)} <b>${dir} ${fa(a.price)} ${unit}</b> رسید.</p><p style="font-size:22px;font-weight:800;color:#17231e;margin:6px 0">${fa(cur.price)} <span style="font-size:13px">${unit}</span></p><p style="font-size:12px;color:#8a8f88">این هشدار فقط یک بار ارسال می‌شود. برای فعال‌سازی دوباره، آن را در برنامه ویرایش کن.</p>${btn(env.APP_URL || '#', 'باز کردن دارایی من')}`),
        isAlert: true
      });
      await env.DB.prepare("UPDATE alerts SET triggered_at=? WHERE id=? AND triggered_at IS NULL AND asset_id=? AND price=? AND direction=? AND COALESCE((SELECT version FROM alert_state WHERE alert_id=alerts.id),'legacy')=?").bind(t, a.id, a.asset_id, a.price, a.direction, a.version).run();
      await bumpAlertRev(a.user_id);
      sent++;
    } catch (e) {
      console.error('alert mail failed', e.message);
      await env.DB.batch([
        env.DB.prepare("UPDATE alerts SET attempts=attempts+1,triggered_at=CASE WHEN attempts+1>=5 THEN ? ELSE triggered_at END WHERE id=?").bind(t, a.id),
        env.DB.prepare('UPDATE alert_delivery SET lease_until=0,retry_at=? WHERE alert_id=?').bind(t + Math.min(3600, 60 * 2 ** a.attempts), a.id)
      ]);
      await bumpAlertRev(a.user_id);
    }
  }
  return sent;
}

export async function buildAndPersistServerSparks(env, pricesSnap, now = nowS(), opts = {}) {
  const prevSnap = await getSparks(env, { force: true });
  const prevSparks = (prevSnap && prevSnap.sparks && typeof prevSnap.sparks === 'object') ? prevSnap.sparks : {};
  const items = (pricesSnap && pricesSnap.items && typeof pricesSnap.items === 'object') ? pricesSnap.items : {};
  if (!Object.keys(items).length && !Object.keys(prevSparks).length) {
    return prevSnap || emptySparksSnapshot();
  }

  const nextSparks = {};
  for (const [id, entry] of Object.entries(prevSparks)) {
    if (items[id] || ALL_DOMESTIC_IDS.includes(id)) {
      nextSparks[id] = {
        r: entry?.r || '1D',
        p: Array.isArray(entry?.p) ? entry.p.slice() : [],
        ...(entry?.s ? { s: entry.s } : {}),
        ...(entry?.u ? { u: entry.u } : {})
      };
    }
  }

  // ۱. دریافت یک‌جای تاریخچه ۲۴ ساعته تمام دارایی‌های داخلی و تتر از D1 با تنها یک کوئری (همراه با اطلاعات منبع هر نقطه)
  const domesticSeriesMap = new Map();
  if (env && env.DB) {
    const useSrcCol = await hasPriceHistorySrcColumn(env);
    try {
      const sql1d = useSrcCol
        ? 'SELECT asset_id, t, price, src FROM price_history_v2 WHERE t >= ? ORDER BY asset_id ASC, t ASC'
        : 'SELECT asset_id, t, price FROM price_history_v2 WHERE t >= ? ORDER BY asset_id ASC, t ASC';
      const res = await env.DB.prepare(sql1d).bind(Math.floor(now - SPARK_WINDOW_SEC)).all();
      for (const r of (res?.results || [])) {
        if (!r || !r.asset_id) continue;
        const ts = Math.floor(Number(r.t));
        const pr = preservePricePrecision(r.price);
        if (ts > 1500000000 && pr > 0) {
          let arr = domesticSeriesMap.get(r.asset_id);
          if (!arr) { arr = []; domesticSeriesMap.set(r.asset_id, arr); }
          const s = normalizeHistorySourceTag(r.src);
          arr.push(s ? [ts, pr, s] : [ts, pr]);
        }
      }
    } catch (e) {
      console.error('sparks D1 1D query error:', e?.message);
    }

    // برای دارایی‌های داخلی کم‌تراکنش یا روزهای تعطیل که در ۲۴ ساعت اخیر کمتر از ۲ نقطه دارند، تنها یک کوئری پشتیبان ۷ روزه بزن
    const sparseDomestic = D1_HISTORY_ASSET_IDS.filter(
      (id) => id !== 'usdt' && items[id] && Number(items[id].price) > 0 && (domesticSeriesMap.get(id)?.length || 0) < 2
    );
    if (sparseDomestic.length > 0) {
      try {
        const sql7d = useSrcCol
          ? 'SELECT asset_id, t, price, src FROM price_history_v2 WHERE t >= ? ORDER BY asset_id ASC, t ASC'
          : 'SELECT asset_id, t, price FROM price_history_v2 WHERE t >= ? ORDER BY asset_id ASC, t ASC';
        const res7d = await env.DB.prepare(sql7d).bind(Math.floor(now - 7 * 86400)).all();
        const weekMap = new Map();
        for (const r of (res7d?.results || [])) {
          if (!r || !r.asset_id) continue;
          const ts = Math.floor(Number(r.t));
          const pr = preservePricePrecision(r.price);
          if (ts > 1500000000 && pr > 0) {
            let arr = weekMap.get(r.asset_id);
            if (!arr) { arr = []; weekMap.set(r.asset_id, arr); }
            const s = normalizeHistorySourceTag(r.src);
            arr.push(s ? [ts, pr, s] : [ts, pr]);
          }
        }
        for (const id of sparseDomestic) {
          const pts7 = weekMap.get(id);
          if (pts7 && pts7.length >= 2) {
            domesticSeriesMap.set(id, { pts: pts7, range: '1W' });
          }
        }
      } catch {}
    }
  }

  const sparseDomArchiveBackfill = [];
  for (const id of ALL_DOMESTIC_IDS) {
    if (id === 'usdt') continue;
    const item = items[id];
    const curSrc = normalizeHistorySourceTag(item?.src);
    const d1Entry = domesticSeriesMap.get(id);
    const rawD1Pts = Array.isArray(d1Entry) ? d1Entry : (Array.isArray(d1Entry?.pts) ? d1Entry.pts : []);
    const rangeUsed = (!Array.isArray(d1Entry) && d1Entry?.range) ? d1Entry.range : '1D';
    const windowSec = rangeUsed === '1W' ? 7 * 86400 : SPARK_WINDOW_SEC;
    const curPrice = item && Number(item.price) > 0 ? preservePricePrecision(item.price) : 0;
    const rawTs = item ? Math.floor(Number(item.sourceTimestamp || item.t || now)) : now;
    const curTs = (rawTs > 1500000000 && rawTs <= now + 60) ? rawTs : now;
    const livePt = curPrice > 0 ? [curTs, curPrice, curSrc] : null;

    if (rawD1Pts.length >= 2) {
      const consistent = selectConsistentIntradaySeries(rawD1Pts, {
        preferredSource: curSrc,
        minTs: now - windowSec,
        maxTs: now + 60,
        livePoint: livePt
      });
      const merged = downsampleSparkPoints(consistent.points, SPARK_MAX_POINTS);
      if (merged.length >= 2) {
        nextSparks[id] = {
          r: rangeUsed,
          p: merged,
          s: 'd1_intraday',
          ...(consistent.canonicalSource ? { u: consistent.canonicalSource } : {})
        };
        if (rangeUsed === '1D' && merged[0][0] > now - SPARK_WINDOW_SEC + 7200 && curPrice > 0 && !opts.skipSparksBackfill) {
          sparseDomArchiveBackfill.push(id);
        }
      } else if (curPrice > 0 && !opts.skipSparksBackfill) {
        sparseDomArchiveBackfill.push(id);
      }
    } else if (Array.isArray(nextSparks[id]?.p) && nextSparks[id].p.length >= 2) {
      const prevUpSrc = normalizeHistorySourceTag(nextSparks[id]?.u);
      const taggedPrev = nextSparks[id].p.map((pt) => (prevUpSrc ? [pt[0], pt[1], prevUpSrc] : pt));
      const consistent = selectConsistentIntradaySeries(taggedPrev, {
        preferredSource: prevUpSrc || curSrc,
        minTs: now - windowSec,
        maxTs: now + 60,
        livePoint: livePt
      });
      const merged = downsampleSparkPoints(consistent.points, SPARK_MAX_POINTS);
      if (merged.length >= 2) {
        nextSparks[id] = {
          r: nextSparks[id]?.r || '1D',
          p: merged,
          s: nextSparks[id]?.s || 'rolling',
          ...(consistent.canonicalSource ? { u: consistent.canonicalSource } : {})
        };
        if ((nextSparks[id].r === '1D') && merged[0][0] > now - SPARK_WINDOW_SEC + 7200 && curPrice > 0 && !opts.skipSparksBackfill) {
          sparseDomArchiveBackfill.push(id);
        }
      } else if (curPrice > 0 && !opts.skipSparksBackfill) {
        sparseDomArchiveBackfill.push(id);
      }
    } else if (curPrice > 0 && !opts.skipSparksBackfill) {
      sparseDomArchiveBackfill.push(id);
    }
  }

  // تکمیل کنترل‌شده نمودارهای کوچک دارایی‌های داخلی در شروع سرد یا بازار کم‌تیک از آرشیو هم‌منبع ۱ روزه
  if (sparseDomArchiveBackfill.length > 0 && !opts.skipSparksBackfill) {
    const domPriority = ['usd', 'eur', 'gbp', 'aed', 'try', 'gold18', 'gold24', 'coin', 'gram', 'silver999', 'bahar', 'halfcoin', 'quartercoin', 'gramcoin'];
    sparseDomArchiveBackfill.sort((a, b) => {
      const ia = domPriority.indexOf(a);
      const ib = domPriority.indexOf(b);
      return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
    });
    const domCap = Math.min(12, Math.max(4, Number(opts.maxSparksBackfill ?? 12)));
    const domBatch = sparseDomArchiveBackfill.slice(0, domCap);
    for (let i = 0; i < domBatch.length; i += 4) {
      const chunk = domBatch.slice(i, i + 4);
      await Promise.allSettled(chunk.map(async (id) => {
        const item = items[id];
        if (!item || !(Number(item.price) > 0)) return;
        const archRes = await archiveHistory(id, '1D', item, env);
        const pts = downsampleSparkPoints(archRes?.points || [], SPARK_MAX_POINTS);
        if (pts.length >= 2 && (!nextSparks[id] || pts[0][0] <= (nextSparks[id]?.p?.[0]?.[0] || Infinity) - 1800 || (nextSparks[id]?.p?.length || 0) < 2)) {
          nextSparks[id] = {
            r: '1D',
            p: pts,
            s: archRes.source || 'd1_intraday',
            ...(archRes.chartSource ? { u: archRes.chartSource } : {})
          };
        }
      }));
    }
  }

  // ۲. اسپارک‌لاین تتر (ترکیب هم‌منبع سابقه قبلی + D1 + در صورت کمبود نقطه، دریافت تک‌درخواست Wallex 1D)
  if (items.usdt && Number(items.usdt.price) > 0) {
    const usdtPrice = preservePricePrecision(items.usdt.price);
    const usdtLiveSrc = normalizeHistorySourceTag(items.usdt.src);
    const rawUsdtTs = Math.floor(Number(items.usdt.sourceTimestamp || items.usdt.t || now));
    const usdtTs = (rawUsdtTs > 1500000000 && rawUsdtTs <= now + 60) ? rawUsdtTs : now;
    const d1UsdtRaw = Array.isArray(domesticSeriesMap.get('usdt')) ? domesticSeriesMap.get('usdt') : [];
    const d1Consistent = selectConsistentIntradaySeries(d1UsdtRaw, {
      preferredSource: usdtLiveSrc,
      minTs: now - SPARK_WINDOW_SEC,
      maxTs: now + 60,
      livePoint: [usdtTs, usdtPrice, usdtLiveSrc]
    });
    let usdtPts = downsampleSparkPoints(
      d1Consistent.points.length >= (nextSparks.usdt?.p?.length || 0)
        ? d1Consistent.points
        : selectConsistentIntradaySeries(
            (nextSparks.usdt?.p || []).map((pt) => (nextSparks.usdt?.u ? [pt[0], pt[1], nextSparks.usdt.u] : pt)),
            {
              preferredSource: normalizeHistorySourceTag(nextSparks.usdt?.u) || usdtLiveSrc,
              minTs: now - SPARK_WINDOW_SEC,
              maxTs: now + 60,
              livePoint: [usdtTs, usdtPrice, usdtLiveSrc]
            }
          ).points,
      SPARK_MAX_POINTS
    );
    let usdtSrc = nextSparks.usdt?.s || (d1Consistent.points.length ? 'd1_intraday' : 'rolling');
    let usdtUpSrc = d1Consistent.points.length >= (nextSparks.usdt?.p?.length || 0)
      ? (d1Consistent.canonicalSource || usdtLiveSrc)
      : (normalizeHistorySourceTag(nextSparks.usdt?.u) || usdtLiveSrc);

    if (usdtPts.length < 6 && !opts.skipSparksBackfill) {
      try {
        const wPts = await wallexHistory('USDTTMN', '1D', usdtPrice);
        if (Array.isArray(wPts) && wPts.length >= 2) {
          const liveWallexPrice = (!usdtLiveSrc || usdtLiveSrc === 'wallex' || usdtLiveSrc === 'wallex_depth_mid') ? usdtPrice : 0;
          usdtPts = liveWallexPrice > 0
            ? mergeRollingSparkPoints(wPts, usdtTs, liveWallexPrice, { windowSec: SPARK_WINDOW_SEC, maxPoints: SPARK_MAX_POINTS })
            : downsampleSparkPoints(wPts, SPARK_MAX_POINTS);
          usdtSrc = 'wallex';
          usdtUpSrc = 'wallex';
        }
      } catch {}
    }
    if (usdtPts.length >= 2) {
      nextSparks.usdt = {
        r: '1D',
        p: usdtPts,
        s: usdtSrc,
        ...(usdtUpSrc ? { u: usdtUpSrc } : {})
      };
    }
  }

  // ۳. به‌روزرسانی غلتان (Rolling 24h) تمام رمزارزها با قیمت لحظه‌ای جدید بدون هیچ درخواست خارجی اضافه
  const backfillCandidates = [];
  for (const [id, item] of Object.entries(items)) {
    if (id === 'usdt' || !item || !item.crypto || item.unit !== 'USDT' || !(Number(item.price) > 0)) continue;
    const curPrice = preservePricePrecision(item.price);
    const rawTs = Math.floor(Number(item.sourceTimestamp || item.t || now));
    const curTs = (rawTs > 1500000000 && rawTs <= now + 60) ? rawTs : now;
    const prevArr = Array.isArray(nextSparks[id]?.p) ? nextSparks[id].p : [];
    const prevUpSrc = normalizeHistorySourceTag(nextSparks[id]?.u || nextSparks[id]?.s);
    const liveCryptoSrc = normalizeHistorySourceTag(item.src);
    const lastPrevPrice = prevArr.length ? Number(prevArr[prevArr.length - 1]?.[1] || 0) : 0;
    const canAppendLive = !prevArr.length || isLivePointCompatibleWithChart(prevUpSrc, liveCryptoSrc, lastPrevPrice, curPrice, 0.025);
    const merged = canAppendLive
      ? mergeRollingSparkPoints(prevArr, curTs, curPrice, { windowSec: SPARK_WINDOW_SEC, maxPoints: SPARK_MAX_POINTS })
      : downsampleSparkPoints(prevArr, SPARK_MAX_POINTS);
    if (merged.length >= 1) {
      nextSparks[id] = {
        r: '1D',
        p: merged,
        s: nextSparks[id]?.s || 'rolling',
        ...(prevUpSrc || liveCryptoSrc ? { u: prevUpSrc || liveCryptoSrc } : {})
      };
    }
    if ((merged.length < 6) && !opts.skipSparksBackfill) {
      backfillCandidates.push(id);
    }
  }

  // ۴. تکمیل تدریجی رمزارزهای بدون سابقه با سقف محدود (سازگار با محدودیت ۵۰ subrequest پلن رایگان Cloudflare)
  const maxBackfill = Math.max(0, Math.min(40, Number(opts.maxSparksBackfill ?? 16)));
  if (backfillCandidates.length > 0 && maxBackfill > 0 && !opts.skipSparksBackfill) {
    const priorityRank = new Map();
    const assignRank = (id) => {
      if (id && !priorityRank.has(id)) priorityRank.set(id, priorityRank.size);
    };
    PRIORITY_SPARK_CRYPTO_IDS.slice(0, 8).forEach(assignRank);
    const cryptoRows = Object.entries(items)
      .filter(([id, it]) => id !== 'usdt' && it && it.crypto && it.unit === 'USDT' && Number(it.price) > 0);
    const topGainers = cryptoRows
      .filter(([, it]) => Number(it.change) > 0)
      .sort((a, b) => (Number(b[1].change) || 0) - (Number(a[1].change) || 0))
      .slice(0, 8);
    const topLosers = cryptoRows
      .filter(([, it]) => Number(it.change) < 0)
      .sort((a, b) => (Number(a[1].change) || 0) - (Number(b[1].change) || 0))
      .slice(0, 8);
    for (let k = 0; k < 8; k++) {
      if (topGainers[k]) assignRank(topGainers[k][0]);
      if (topLosers[k]) assignRank(topLosers[k][0]);
    }
    PRIORITY_SPARK_CRYPTO_IDS.slice(8).forEach(assignRank);
    backfillCandidates.sort((a, b) => {
      const ra = priorityRank.has(a) ? priorityRank.get(a) : 9999;
      const rb = priorityRank.has(b) ? priorityRank.get(b) : 9999;
      if (ra !== rb) return ra - rb;
      return (Number(items[b]?.vol) || 0) - (Number(items[a]?.vol) || 0);
    });
    const batch = backfillCandidates.slice(0, maxBackfill);
    const concurrency = 4;
    for (let i = 0; i < batch.length; i += concurrency) {
      const chunk = batch.slice(i, i + concurrency);
      await Promise.allSettled(chunk.map(async (id) => {
        const item = items[id];
        const srcName = (item?.src && SOURCES[item.src]) ? item.src : 'kucoin';
        const src = SOURCES[srcName];
        if (!src || typeof src.klines !== 'function') return;
        const base = String(item?.sym || id).toUpperCase();
        const pair = (item?.pair)
          ? item.pair
          : (srcName === 'gate' ? `${base}_USDT` : srcName === 'binance' ? `${base}USDT` : `${base}-USDT`);
        const rawTs = Math.floor(Number(item?.sourceTimestamp || item?.t || now));
        const curTs = (rawTs > 1500000000 && rawTs <= now + 60) ? rawTs : now;
        try {
          const rawPts = await src.klines(pair, '1h', 25);
          const allowCryptoLive = !item?.src || normalizeHistorySourceTag(item.src) === normalizeHistorySourceTag(srcName);
          const validated = validateHistoryPoints(rawPts, '1D', now, false, Number(item.price) || 0, allowCryptoLive, curTs);
          if (validated.length >= 2) {
            const merged = allowCryptoLive
              ? mergeRollingSparkPoints(validated, curTs, item.price, { windowSec: SPARK_WINDOW_SEC, maxPoints: SPARK_MAX_POINTS })
              : downsampleSparkPoints(validated, SPARK_MAX_POINTS);
            if (merged.length >= 2) {
              nextSparks[id] = { r: '1D', p: merged, s: srcName, u: srcName };
            }
          }
        } catch {}
      }));
    }
  }

  // حذف دارایی‌هایی که هنوز کمتر از ۲ نقطه دارند (نمودار نامعتبر هرگز نمایش داده نمی‌شود)
  for (const [id, entry] of Object.entries(nextSparks)) {
    if (!entry || !Array.isArray(entry.p) || entry.p.length < 2) {
      delete nextSparks[id];
    }
  }

  if (!Object.keys(nextSparks).length) {
    return prevSnap || emptySparksSnapshot();
  }

  const nextSeq = (Number(prevSnap?.snapshotSeq) || 0) + 1;
  const nextSnap = normalizeSparksSnapshotMeta({
    version: SPARKS_SNAPSHOT_VERSION,
    snapshotId: `spark_${now}_${nextSeq}`,
    snapshotSeq: nextSeq,
    updatedAt: now,
    checkedAt: now,
    sparks: nextSparks
  });

  syncIsolateSparks(nextSnap);
  if (hasPriceCoordinator(env)) {
    try {
      const stub = getPriceCoordinatorStub(env);
      await stub.fetch(new Request('https://price-coordinator.internal/sparks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fromCron: true, source: opts?.source || 'cron', snapshot: nextSnap })
      }));
    } catch (e) {
      console.error('PriceCoordinator sparks persist error:', e?.message);
    }
  }
  if (hasPricesKv(env)) {
    await writeSparksKvSnapshot(env, nextSnap, true);
  } else if (env && env.DB) {
    try { await kvPut(env, SPARKS_SNAPSHOT_KEY, nextSnap, now); } catch {}
  }
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const built = buildPublicSparksResponse(nextSnap, env, nowS());
      if (built.cacheable) {
        await caches.default.put(SPARKS_EDGE_CACHE_KEY, built.response);
      } else {
        await caches.default.delete(SPARKS_EDGE_CACHE_KEY);
      }
    }
  } catch {}

  return nextSnap;
}

export async function runCron(env, opts = {}) {
  const t = nowS();
  if (env && env.DB && !schemaMigrationsEnsured) {
    try {
      await ensureDatabaseMigrations(env);
    } catch {}
  }
  const source = opts && opts.source === 'admin' ? 'admin' : 'cron';
  // تنها فرایند مستقل سمت سرور که مجاز به دریافت قیمت از منابع خارجی و انتشار اسنپ‌شات مرکزی است
  const refreshed = await refreshPrices(env, true, true, null, { fromCron: true, source });
  const updatedCount = Array.isArray(refreshed?.updated) ? refreshed.updated.length : 0;
  const items = refreshed?.items || {};
  const snap = refreshed?.snapshot || inMemoryPrices;
  if (snap && Object.keys(snap.items || {}).length) syncIsolateSnapshot(snap);
  // ۱. ثبت نقاط واقعی قیمت دارایی‌های داخلی و تتر در جدول price_history_v2 دیتابیس D1 (فقط در صورت دریافت داده تازه)
  if (updatedCount > 0 && env && env.DB && items && Object.keys(items).length) {
    await recordD1DomesticHistory(env, items, t, true);
  }
  // ۲. آماده‌سازی و ذخیره مرکزی نمودارهای کوچک (Sparklines) تمام ارزها روی سرور قبل از انتشار متادیتای اسنپ‌شات قیمت‌ها
  let sparksSnap = null;
  if (updatedCount > 0 && inMemoryPrices && Object.keys(inMemoryPrices.items || {}).length) {
    try {
      sparksSnap = await buildAndPersistServerSparks(env, inMemoryPrices, t, opts);
    } catch (e) {
      console.error('buildAndPersistServerSparks error:', e?.message);
    }
  }
  // ۳. ذخیره Snapshot مرکزی معتبر قیمت‌ها در Cloudflare KV یا D1 (در صورت خطا، آخرین اسنپ‌شات معتبر قبلی دست‌نخورده می‌ماند)
  if (updatedCount > 0 && inMemoryPrices && Object.keys(inMemoryPrices.items || {}).length) {
    if (hasPricesKv(env)) {
      await writePricesKvSnapshot(env, inMemoryPrices, true);
    } else if (env && env.DB) {
      inMemoryPrices.lastHistory = serializeLastHistoryMap(inMemoryPrices.lastHistory);
      await kvPut(env, KV_SNAPSHOT_KEY, inMemoryPrices, t);
    }
  }
  // ۴. همگام‌سازی کش محلی PoP با همان اسنپ‌شات مرکزی جدید
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      if (inMemoryPrices && Object.keys(inMemoryPrices.items || {}).length) {
        const built = buildPublicPricesResponse(inMemoryPrices, env, nowS());
        if (built.cacheable) {
          await caches.default.put(PRICES_EDGE_CACHE_KEY, built.response);
        } else {
          await caches.default.delete(PRICES_EDGE_CACHE_KEY);
        }
      } else {
        await caches.default.delete(PRICES_EDGE_CACHE_KEY);
      }
    }
  } catch {}
  const sent = updatedCount > 0 ? await checkAlerts(env, items) : 0;
  return {
    sent,
    updated: refreshed?.updated || [],
    snapshotId: inMemoryPrices?.snapshotId || null,
    snapshotSeq: inMemoryPrices?.snapshotSeq || 0,
    sparksSnapshotId: sparksSnap?.snapshotId || inMemorySparks?.snapshotId || null,
    sparksCount: sparksSnap ? Object.keys(sparksSnap.sparks || {}).length : Object.keys(inMemorySparks?.sparks || {}).length
  };
}

export async function ensureDatabaseMigrations(env, opts = {}) {
  if (!env || !env.DB) {
    return { ok: false, healthy: false, reason: 'no_db', errors: ['no_db'], addedColumns: [], appliedMigrations: [] };
  }
  const force = Boolean(opts && opts.force);
  if (!force && schemaMigrationsEnsured) {
    return {
      ok: true,
      healthy: true,
      cached: true,
      fastPath: false,
      errors: [],
      addedColumns: [],
      missingTables: [],
      missingColumns: [],
      missingIndexes: [],
      rateLimitSchemaMode,
      appliedMigrations: ['001_fix', '002_admin_roles', '003_legacy_columns', '004_schema_reconcile', '005_android_app_auth', '006_price_history_source']
    };
  }

  // مسیر سریع (Cold Start Fast-Path): در شروع مجدد محیط اجرایی جدید، فقط با ۱ کوئری PK وضعیت مهاجرت تاییدشده را بررسی کن
  if (!force) {
    try {
      const migRow = await env.DB.prepare(
        "SELECT version, status, details FROM schema_migrations WHERE version = '006_price_history_source' LIMIT 1"
      ).first();
      if (migRow && migRow.status === 'applied' && migRow.details) {
        const parsed = JSON.parse(migRow.details);
        if (parsed && parsed.verified === true && parsed.fingerprint === CURRENT_SCHEMA_FINGERPRINT) {
          if (parsed.rateLimitSchemaMode === 'legacy_altered' || parsed.rateLimitSchemaMode === 'standard') {
            rateLimitSchemaMode = parsed.rateLimitSchemaMode;
          }
          schemaMigrationsEnsured = true;
          priceHistorySrcColumnKnown = true;
          adminRolesTableEnsured = true;
          appAuthCodesTableEnsured = true;
          return {
            ok: true,
            healthy: true,
            cached: false,
            fastPath: true,
            errors: [],
            addedColumns: [],
            missingTables: [],
            missingColumns: [],
            missingIndexes: [],
            rateLimitSchemaMode,
            appliedMigrations: ['001_fix', '002_admin_roles', '003_legacy_columns', '004_schema_reconcile', '005_android_app_auth', '006_price_history_source']
          };
        }
      }
    } catch {
      // اگر جدول schema_migrations هنوز وجود ندارد یا نیاز به بررسی کامل است، ادامه بده
    }
  }

  const now = nowS();
  const errors = [];
  const tableDdls = [
    "CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'applied', details TEXT NOT NULL DEFAULT '{}')",
    'CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, google_sub TEXT UNIQUE, password_hash TEXT, created_at INTEGER NOT NULL DEFAULT 0)',
    'CREATE TABLE IF NOT EXISTS sessions (id_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL DEFAULT 0)',
    'CREATE TABLE IF NOT EXISTS otp_codes (email TEXT NOT NULL, purpose TEXT NOT NULL, code_hash TEXT NOT NULL, payload TEXT, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (email, purpose))',
    'CREATE TABLE IF NOT EXISTS oauth_states (state_hash TEXT PRIMARY KEY, verifier TEXT NOT NULL, expires_at INTEGER NOT NULL)',
    "CREATE TABLE IF NOT EXISTS user_data (user_id TEXT PRIMARY KEY, holdings TEXT NOT NULL DEFAULT '[]', watch TEXT NOT NULL DEFAULT '[]', featured TEXT NOT NULL DEFAULT '[]', settings TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL DEFAULT 0)",
    'CREATE TABLE IF NOT EXISTS alerts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, asset_id TEXT NOT NULL, direction TEXT NOT NULL, price REAL NOT NULL, triggered_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0)',
    "CREATE TABLE IF NOT EXISTS alert_units (alert_id TEXT PRIMARY KEY, currency TEXT NOT NULL DEFAULT 'IRT' CHECK(currency IN ('IRT','USD','USDT')))",
    'CREATE TABLE IF NOT EXISTS alert_delivery (alert_id TEXT PRIMARY KEY, lease_until INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0)',
    "CREATE TABLE IF NOT EXISTS alert_state (alert_id TEXT PRIMARY KEY, version TEXT NOT NULL DEFAULT 'legacy')",
    'CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0)',
    'CREATE TABLE IF NOT EXISTS price_history (asset_id TEXT NOT NULL, t INTEGER NOT NULL, price REAL NOT NULL, PRIMARY KEY (asset_id, t))',
    'CREATE TABLE IF NOT EXISTS price_history_v2 (asset_id TEXT NOT NULL, t INTEGER NOT NULL, price REAL NOT NULL, PRIMARY KEY (asset_id, t))',
    'CREATE TABLE IF NOT EXISTS api_keys (key_hash TEXT PRIMARY KEY, label TEXT, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL DEFAULT 0)',
    'CREATE TABLE IF NOT EXISTS rate_limits (k TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, reset_at INTEGER NOT NULL DEFAULT 0)',
    'CREATE TABLE IF NOT EXISTS mail_deliveries (delivery_id TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0)',
    "CREATE TABLE IF NOT EXISTS admin_roles (user_id TEXT PRIMARY KEY, email TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'secondary_admin', granted_by TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL DEFAULT 0)",
    'CREATE TABLE IF NOT EXISTS app_auth_codes (code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, session_id_hash TEXT NOT NULL, token_enc TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL DEFAULT 0, consumed_at INTEGER)'
  ];

  for (const sql of tableDdls) {
    try {
      await env.DB.prepare(sql).run();
    } catch (err) {
      errors.push(`table_ddl: ${String(err?.message || err)}`);
    }
  }

  const columnMatrix = [
    ['users', [['name', 'TEXT'], ['google_sub', 'TEXT'], ['password_hash', 'TEXT'], ['created_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['sessions', [['created_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['otp_codes', [['payload', 'TEXT'], ['attempts', 'INTEGER NOT NULL DEFAULT 0'], ['created_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['oauth_states', [['verifier', "TEXT NOT NULL DEFAULT ''"], ['expires_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['user_data', [['holdings', "TEXT NOT NULL DEFAULT '[]'"], ['watch', "TEXT NOT NULL DEFAULT '[]'"], ['featured', "TEXT NOT NULL DEFAULT '[]'"], ['settings', "TEXT NOT NULL DEFAULT '{}'"], ['updated_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['alerts', [['user_id', "TEXT NOT NULL DEFAULT ''"], ['asset_id', "TEXT NOT NULL DEFAULT ''"], ['direction', "TEXT NOT NULL DEFAULT 'above'"], ['price', 'REAL NOT NULL DEFAULT 0'], ['triggered_at', 'INTEGER'], ['attempts', 'INTEGER NOT NULL DEFAULT 0'], ['created_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['alert_units', [['currency', "TEXT NOT NULL DEFAULT 'IRT'"]]],
    ['alert_delivery', [['lease_until', 'INTEGER NOT NULL DEFAULT 0'], ['retry_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['alert_state', [['version', "TEXT NOT NULL DEFAULT 'legacy'"]]],
    ['kv', [['v', "TEXT NOT NULL DEFAULT ''"], ['updated_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['price_history', [['price', 'REAL NOT NULL DEFAULT 0']]],
    ['price_history_v2', [['price', 'REAL NOT NULL DEFAULT 0'], ['src', "TEXT NOT NULL DEFAULT ''"]]],
    ['api_keys', [['label', 'TEXT'], ['active', 'INTEGER NOT NULL DEFAULT 1'], ['created_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['rate_limits', [['count', 'INTEGER NOT NULL DEFAULT 0'], ['reset_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['mail_deliveries', [['status', "TEXT NOT NULL DEFAULT ''"], ['updated_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['admin_roles', [['email', "TEXT NOT NULL DEFAULT ''"], ['role', "TEXT NOT NULL DEFAULT 'secondary_admin'"], ['granted_by', "TEXT NOT NULL DEFAULT ''"], ['created_at', 'INTEGER NOT NULL DEFAULT 0']]],
    ['schema_migrations', [['name', "TEXT NOT NULL DEFAULT ''"], ['applied_at', 'INTEGER NOT NULL DEFAULT 0'], ['status', "TEXT NOT NULL DEFAULT 'applied'"], ['details', "TEXT NOT NULL DEFAULT '{}'"]]],
    ['app_auth_codes', [['user_id', "TEXT NOT NULL DEFAULT ''"], ['session_id_hash', "TEXT NOT NULL DEFAULT ''"], ['token_enc', "TEXT NOT NULL DEFAULT ''"], ['expires_at', 'INTEGER NOT NULL DEFAULT 0'], ['created_at', 'INTEGER NOT NULL DEFAULT 0'], ['consumed_at', 'INTEGER']]]
  ];

  const addedColumns = [];
  for (const [tbl, specs] of columnMatrix) {
    const newlyAdded = await ensureTableColumns(env, tbl, specs, errors);
    addedColumns.push(...newlyAdded);
  }

  if (addedColumns.includes('users.google_sub')) {
    try {
      await env.DB.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub) WHERE google_sub IS NOT NULL').run();
    } catch (err) {
      errors.push(`idx_users_google_sub: ${String(err?.message || err)}`);
    }
  }

  const rlCols = await getTableColumnsSet(env, 'rate_limits', errors);
  if (rlCols.has('n') || rlCols.has('win')) {
    rateLimitSchemaMode = 'legacy_altered';
  }

  const indexDdls = [
    'CREATE INDEX IF NOT EXISTS idx_ph2_t ON price_history_v2(t)',
    'CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)',
    'CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at)',
    'CREATE INDEX IF NOT EXISTS idx_otp_expires ON otp_codes(expires_at)',
    'CREATE INDEX IF NOT EXISTS idx_oauth_expires ON oauth_states(expires_at)',
    'CREATE INDEX IF NOT EXISTS idx_alerts_user ON alerts(user_id)',
    'CREATE INDEX IF NOT EXISTS idx_alerts_active ON alerts(triggered_at)',
    'CREATE INDEX IF NOT EXISTS idx_rate_limits_reset ON rate_limits(reset_at)',
    'CREATE INDEX IF NOT EXISTS idx_admin_roles_email ON admin_roles(email)',
    'CREATE INDEX IF NOT EXISTS idx_app_auth_codes_expires ON app_auth_codes(expires_at)',
    'CREATE INDEX IF NOT EXISTS idx_app_auth_codes_user ON app_auth_codes(user_id)'
  ];
  for (const sql of indexDdls) {
    try {
      await env.DB.prepare(sql).run();
    } catch (err) {
      errors.push(`index_ddl: ${String(err?.message || err)}`);
    }
  }

  const postStatus = await getDatabaseMigrationStatus(env);
  if (Array.isArray(postStatus.errors) && postStatus.errors.length) {
    errors.push(...postStatus.errors);
  }
  const isHealthy = errors.length === 0 && Boolean(postStatus.healthy);
  const migStatusLabel = isHealthy ? 'applied' : 'failed';

  const migrationsToRecord = [
    ['001_fix', 'Base tables, alert auxiliary tables, and core indexes', JSON.stringify({ file: '001_fix.sql', verified: isHealthy })],
    ['002_admin_roles', 'Secondary and primary admin RBAC table and email index', JSON.stringify({ file: '002_admin_roles.sql', verified: isHealthy })],
    ['003_legacy_columns', 'Non-destructive legacy column additions for rate_limits, sessions, and alerts', JSON.stringify({ file: '003_legacy_columns.sql', addedColumns, verified: isHealthy })],
    ['004_schema_reconcile', 'Idempotent schema, index, and migration tracking reconciliation', JSON.stringify({
      file: '004_schema_reconcile.sql',
      verified: isHealthy,
      destructive: false
    })],
    ['005_android_app_auth', 'Android OAuth one-time SHA-256 exchange codes table and indexes', JSON.stringify({
      file: '005_android_app_auth.sql',
      verified: isHealthy,
      destructive: false
    })],
    ['006_price_history_source', 'Add source (src) column to price_history_v2 for domestic chart source continuity', JSON.stringify({
      file: '006_price_history_source.sql',
      fingerprint: CURRENT_SCHEMA_FINGERPRINT,
      verified: isHealthy,
      addedColumns,
      rateLimitSchemaMode,
      missingTables: postStatus.missingTables,
      missingColumns: postStatus.missingColumns,
      missingIndexes: postStatus.missingIndexes,
      errors,
      destructive: false
    })]
  ];
  for (const [ver, name, details] of migrationsToRecord) {
    try {
      await env.DB.prepare(
        "INSERT INTO schema_migrations(version, name, applied_at, status, details) VALUES(?, ?, ?, ?, ?) ON CONFLICT(version) DO UPDATE SET name=excluded.name, status=excluded.status, details=excluded.details, applied_at=CASE WHEN schema_migrations.applied_at > 0 THEN schema_migrations.applied_at ELSE excluded.applied_at END"
      ).bind(ver, name, now, migStatusLabel, details).run();
    } catch (err) {
      errors.push(`record_migration_${ver}: ${String(err?.message || err)}`);
    }
  }

  const finalOk = errors.length === 0 && isHealthy;
  schemaMigrationsEnsured = finalOk;
  if (finalOk) {
    priceHistorySrcColumnKnown = true;
    adminRolesTableEnsured = true;
    appAuthCodesTableEnsured = true;
  }
  return {
    ok: finalOk,
    healthy: finalOk,
    cached: false,
    fastPath: false,
    errors,
    addedColumns,
    missingTables: postStatus.missingTables,
    missingColumns: postStatus.missingColumns,
    missingIndexes: postStatus.missingIndexes,
    rateLimitSchemaMode,
    appliedMigrations: finalOk ? migrationsToRecord.map((m) => m[0]) : []
  };
}

export async function getDatabaseMigrationStatus(env) {
  if (!env || !env.DB) {
    throw new HttpError(503, 'دیتابیس در دسترس نیست.');
  }
  const requiredTables = Object.keys(REQUIRED_SCHEMA_COLUMNS);
  const requiredIndexes = [
    'idx_ph2_t', 'idx_sessions_user', 'idx_sessions_expires', 'idx_otp_expires',
    'idx_oauth_expires', 'idx_alerts_user', 'idx_alerts_active', 'idx_rate_limits_reset',
    'idx_admin_roles_email', 'idx_app_auth_codes_expires', 'idx_app_auth_codes_user'
  ];

  const errors = [];
  let masterRows = [];
  try {
    const res = await env.DB.prepare("SELECT type, name, tbl_name FROM sqlite_master WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
    masterRows = res?.results || [];
  } catch (err) {
    errors.push(`sqlite_master: ${String(err?.message || err)}`);
  }

  const existingTables = new Set(masterRows.filter((r) => r.type === 'table').map((r) => r.name));
  const existingIndexes = new Set(masterRows.filter((r) => r.type === 'index').map((r) => r.name));
  const missingTables = requiredTables.filter((t) => !existingTables.has(t));
  const missingIndexes = requiredIndexes.filter((idx) => !existingIndexes.has(idx));

  const tableColumns = {};
  const missingColumns = [];
  for (const tbl of requiredTables) {
    const reqCols = REQUIRED_SCHEMA_COLUMNS[tbl] || [];
    if (!existingTables.has(tbl)) {
      tableColumns[tbl] = [];
      for (const rc of reqCols) {
        missingColumns.push(`${tbl}.${rc}`);
      }
      continue;
    }
    const colsSet = await getTableColumnsSet(env, tbl, errors);
    tableColumns[tbl] = [...colsSet];
    for (const rc of reqCols) {
      if (!colsSet.has(rc.toLowerCase())) {
        missingColumns.push(`${tbl}.${rc}`);
      }
    }
  }

  const rateLimitsColumns = tableColumns.rate_limits || [];
  const adminRolesColumns = tableColumns.admin_roles || [];
  if (rateLimitsColumns.includes('n') || rateLimitsColumns.includes('win')) {
    rateLimitSchemaMode = 'legacy_altered';
  }

  let migrations = [];
  if (existingTables.has('schema_migrations')) {
    try {
      const mRes = await env.DB.prepare('SELECT version, name, applied_at, status, details FROM schema_migrations ORDER BY version ASC').all();
      migrations = mRes?.results || [];
    } catch (err) {
      errors.push(`schema_migrations_read: ${String(err?.message || err)}`);
    }
  }

  const healthy =
    errors.length === 0 &&
    missingTables.length === 0 &&
    missingColumns.length === 0 &&
    missingIndexes.length === 0 &&
    rateLimitsColumns.includes('count') &&
    rateLimitsColumns.includes('reset_at');

  return {
    ok: errors.length === 0,
    healthy,
    errors,
    missingTables,
    missingColumns,
    missingIndexes,
    tableColumns,
    rateLimitsColumns,
    adminRolesColumns,
    rateLimitSchemaMode,
    migrations
  };
}

export async function refreshMeta(env) {
  if (env && env.DB) {
    try {
      await ensureDatabaseMigrations(env);
    } catch {}
    const t = nowS();
    const keepDays = Math.max(3, Math.min(14, Number(env.PRICE_HISTORY_DAYS) || 7));
    const cutoffTs = t - keepDays * 86400;
    const cleanups = [
      () => env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(t).run(),
      () => env.DB.prepare('DELETE FROM otp_codes WHERE expires_at < ?').bind(t).run(),
      () => env.DB.prepare('DELETE FROM oauth_states WHERE expires_at < ?').bind(t).run(),
      () => env.DB.prepare('DELETE FROM app_auth_codes WHERE expires_at < ? OR (consumed_at IS NOT NULL AND consumed_at < ?)').bind(t, t - 3600).run(),
      async () => {
        try {
          await env.DB.prepare('DELETE FROM rate_limits WHERE reset_at > 0 AND reset_at < ?').bind(t).run();
        } catch (err) {
          if (!/no such column:\s*reset_at/i.test(String(err?.message || ''))) throw err;
          await ensureTableColumns(env, 'rate_limits', [
            ['count', 'INTEGER NOT NULL DEFAULT 0'],
            ['reset_at', 'INTEGER NOT NULL DEFAULT 0']
          ]);
          try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_rate_limits_reset ON rate_limits(reset_at)').run(); } catch {}
        }
      },
      () => env.DB.prepare("DELETE FROM kv WHERE k LIKE 'h:%' AND updated_at < ?").bind(t - 86400).run(),
      async () => {
        try {
          await env.DB.prepare('DELETE FROM price_history_v2 WHERE rowid IN (SELECT rowid FROM price_history_v2 WHERE t < ? LIMIT 5000)').bind(cutoffTs).run();
        } catch (err) {
          if (!/no such column:\s*rowid/i.test(String(err?.message || ''))) throw err;
          // سازگاری با جداول قدیمی که با WITHOUT ROWID ساخته شده‌اند (با استفاده از ایندکس idx_ph2_t و حذف با PK)
          const oldRows = await env.DB.prepare('SELECT asset_id, t FROM price_history_v2 WHERE t < ? ORDER BY t ASC LIMIT 500').bind(cutoffTs).all();
          const list = oldRows?.results || [];
          for (let i = 0; i < list.length; i += 100) {
            const chunk = list.slice(i, i + 100);
            await env.DB.batch(chunk.map(r => env.DB.prepare('DELETE FROM price_history_v2 WHERE asset_id=? AND t=?').bind(r.asset_id, r.t)));
          }
        }
      }
    ];
    for (const runCleanup of cleanups) {
      try {
        await runCleanup();
      } catch (e) {
        console.error('cleanup failed', e?.message);
      }
    }
  }
}

export function __resetWorkerStateForTests() {
  inMemoryPrices = null;
  inMemoryPricesTime = 0;
  inMemoryPricesLoadedAt = 0;
  inMemoryCoordinatorReadAt = 0;
  inMemoryRefreshFailureAt = 0;
  inMemorySparks = null;
  inMemorySparksLoadedAt = 0;
  inMemorySparksCoordReadAt = 0;
  lastSparksKvWriteTime = 0;
  lastSparksKvSig = '';
  inMemoryKvLoaded = false;
  inMemoryKvLoadedAt = 0;
  lastKvWriteTime = 0;
  lastKvSnapshotSig = '';
  inMemoryRefreshLock = 0;
  inFlightRefreshJob = null;
  inMemoryDynamicIcons = null;
  inMemoryDynamicIconsTime = 0;
  inMemoryDynamicIconsJob = null;
  lastD1HistoryWriteTime = 0;
  priceHistorySrcColumnKnown = null;
  lastD1RecordedMap.clear();
  domesticIntradayTicks.clear();
  dailyArchiveMemCache.clear();
  domesticPrevCloseCache = null;
  domesticPrevCloseTime = 0;
  memRateLimiter.clear();
  rateLimitSchemaMode = 'standard';
  historyMemCache.clear();
  historyInFlight.clear();
  histKvWriteAt.clear();
  lastAlertCheckTime = 0;
  hasActiveAlertsCache = null;
  hasActiveAlertsCacheTime = 0;
  userDataCache.clear();
  sessionUserCache.clear();
  revokedSessionsCache.clear();
  inMemoryAdminStats = null;
  inMemoryAdminStatsTime = 0;
  inMemoryAdminSettings = null;
  inMemoryAdminSettingsTime = 0;
  inMemorySuspendedUsers = null;
  inMemorySuspendedUsersTime = 0;
  inMemorySecondaryAdmins = null;
  inMemorySecondaryAdminsTime = 0;
  inMemoryPrimaryAdminEmail = null;
  inMemoryPrimaryAdminLoaded = false;
  inMemorySystemFeeds = null;
  adminRolesTableEnsured = false;
  appAuthCodesTableEnsured = false;
  schemaMigrationsEnsured = false;
}

export function __ageUserDataCacheForTests(secondsAgo = 10) {
  const shift = Math.max(0, Number(secondsAgo) || 0);
  for (const entry of userDataCache.values()) {
    entry.revCheckedAt = (entry.revCheckedAt || nowS()) - shift;
  }
}

const DEFAULT_SYSTEM_FEEDS = [
  { id: 'f_kucoin', name: 'KuCoin Tickers API', url: 'https://api.kucoin.com/api/v1/market/allTickers', type: 'crypto', status: 'active', pingMs: 48, reliability: '100%', priority: 1 },
  { id: 'f_okx', name: 'OKX Market Feed', url: 'https://www.okx.com/api/v5/market/tickers?instType=SPOT', type: 'crypto', status: 'active', pingMs: 62, reliability: '99.8%', priority: 2 },
  { id: 'f_gate', name: 'Gate.io Engine', url: 'https://api.gateio.ws/api/v4/spot/tickers', type: 'crypto', status: 'active', pingMs: 55, reliability: '100%', priority: 3 },
  { id: 'f_binance_rest', name: 'Binance Public REST API', url: 'https://data-api.binance.vision/api/v3/ticker/24hr', type: 'crypto', status: 'active', pingMs: 44, reliability: '99.9%', priority: 4 },
  { id: 'f_nerkhara', name: 'NerkhAra Validated Feed', url: 'https://nerkhara.com/api/v1/latest.json', type: 'domestic', status: 'active', pingMs: 34, reliability: '99.9%', priority: 5 },
  { id: 'f_bonbast', name: 'Bonbast Market Rate', url: 'https://www.bonbast.com', type: 'domestic', status: 'active', pingMs: 42, reliability: '99.7%', priority: 6 },
  { id: 'f_nerkh', name: 'TGJU / IranMarket Rate', url: 'https://iran-market.github.io/data/latest-toman.json', type: 'domestic', status: 'active', pingMs: 38, reliability: '99.6%', priority: 7 },
  { id: 'f_wallex', name: 'Wallex USDT/TMN Bridge', url: 'https://api.wallex.ir/v1/markets', type: 'tether', status: 'active', pingMs: 30, reliability: '100%', priority: 8 },
  { id: 'f_nobitex_ws', name: 'Nobitex USDT/IRT WebSocket', url: 'wss://ws.nobitex.ir/connection/websocket', type: 'tether', status: 'active', pingMs: 24, reliability: '99.9%', priority: 9 }
];

let inMemorySystemFeeds = null;
let inMemorySystemFeedsTime = 0;

function normalizeSystemFeeds(list) {
  const seen = new Set();
  const clean = [];
  for (const raw of (Array.isArray(list) ? list : [])) {
    if (!raw || !raw.id || raw.id === 'f_binance_ws' || seen.has(raw.id)) continue;
    seen.add(raw.id);
    clean.push({ ...raw });
  }
  for (const def of DEFAULT_SYSTEM_FEEDS) {
    if (!seen.has(def.id)) {
      seen.add(def.id);
      clean.push({ ...def });
    }
  }
  clean.sort((a, b) => (Number(a.priority) || 9999) - (Number(b.priority) || 9999));
  clean.forEach((f, idx) => { f.priority = idx + 1; });
  return clean;
}

async function getSystemFeeds(env, forceDb = false) {
  const t = nowS();
  if (!forceDb && inMemorySystemFeeds && inMemorySystemFeeds.length && (t - inMemorySystemFeedsTime < 5)) {
    return inMemorySystemFeeds;
  }
  if (env && env.DB) {
    try {
      const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'system_feeds'").first();
      if (row && row.v) {
        const parsed = JSON.parse(row.v);
        if (Array.isArray(parsed) && parsed.length) {
          inMemorySystemFeeds = normalizeSystemFeeds(parsed);
          inMemorySystemFeedsTime = t;
          return inMemorySystemFeeds;
        }
      }
    } catch {}
  }
  if (inMemorySystemFeeds && inMemorySystemFeeds.length) {
    inMemorySystemFeeds = normalizeSystemFeeds(inMemorySystemFeeds);
    inMemorySystemFeedsTime = t;
    return inMemorySystemFeeds;
  }
  inMemorySystemFeeds = normalizeSystemFeeds(DEFAULT_SYSTEM_FEEDS.map(f => ({ ...f })));
  inMemorySystemFeedsTime = t;
  return inMemorySystemFeeds;
}

async function saveSystemFeeds(env, feeds) {
  const normalized = normalizeSystemFeeds(feeds);
  inMemorySystemFeeds = normalized;
  inMemorySystemFeedsTime = nowS();
  if (env && env.DB) {
    try {
      await env.DB.prepare("INSERT INTO kv(k,v,updated_at) VALUES('system_feeds',?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_at=excluded.updated_at").bind(JSON.stringify(normalized), nowS()).run();
    } catch {}
  }
  return normalized;
}

async function invalidatePricesCacheForFeeds(env, ctx) {
  inMemoryPricesTime = 0;
  inMemoryPricesLoadedAt = 0;
  if (inMemoryPrices) {
    inMemoryPrices.checkedAt = 0;
  }
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const p = caches.default.delete(PRICES_EDGE_CACHE_KEY);
      if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(p);
      else await p;
    }
  } catch {}
}

function formatFeed(f) {
  return {
    ...f,
    active: f.status === 'active',
    protocol: f.type
  };
}

// ---------- مسیریابی درخواست‌ها ----------
function getAllowedOrigin(req, env, url) {
  const reqOrigin = req.headers.get('origin');
  if (!reqOrigin) return null;
  if (reqOrigin === url.origin) return reqOrigin;
  if (env && env.APP_URL) {
    try {
      const appOrigin = new URL(env.APP_URL).origin;
      if (reqOrigin === appOrigin) return reqOrigin;
    } catch {}
  }
  return null;
}

function verifyCsrf(req, env, url) {
  const secFetchSite = req.headers.get('sec-fetch-site');
  if (secFetchSite === 'cross-site') {
    throw new HttpError(403, 'درخواست از مبدا غیرمجاز مسدود شد (CSRF).');
  }
  const allowedOrigin = new Set([url.origin]);
  if (env && env.APP_URL) {
    try { allowedOrigin.add(new URL(env.APP_URL).origin); } catch {}
  }
  const origin = req.headers.get('origin');
  if (origin) {
    if (!allowedOrigin.has(origin)) {
      throw new HttpError(403, 'مبدا درخواست غیرمجاز است (Origin Mismatch).');
    }
  } else {
    const referer = req.headers.get('referer');
    if (referer) {
      try {
        if (!allowedOrigin.has(new URL(referer).origin)) {
          throw new HttpError(403, 'مبدا ارجاع غیرمجاز است (Referer Mismatch).');
        }
      } catch {
        throw new HttpError(403, 'هدر ارجاع نامعتبر است.');
      }
    }
  }
  const ct = (req.headers.get('content-type') || '').toLowerCase();
  const xrw = req.headers.get('x-requested-with') || '';
  if (!ct.includes('application/json') && xrw !== 'XMLHttpRequest') {
    throw new HttpError(403, 'فرمت درخواست نامعتبر است (CSRF Header Check).');
  }
}

const REAL_X_CRYPTOS = new Set(['xrp','xlm','xmr','xdc','xtz','xch','xaut','xai','xem','xvg','xno','xec','xpl','xvs']);

async function getDynamicCryptoIcons(env) {
  const now = nowS();
  const memTtl = (inMemoryDynamicIcons && Object.keys(inMemoryDynamicIcons).length >= 300) ? 43200 : 60;
  if (inMemoryDynamicIcons && (now - inMemoryDynamicIconsTime < memTtl)) {
    return inMemoryDynamicIcons;
  }
  if (isInFlightStateActive(inMemoryDynamicIconsJob)) {
    const activeJob = inMemoryDynamicIconsJob;
    const settled = await waitForCoordinationState(() => activeJob, IN_FLIGHT_WAIT_MS);
    if (settled?.done && settled.icons) {
      return settled.icons;
    }
    if (inMemoryDynamicIcons) return inMemoryDynamicIcons;
  }
  if (inMemoryDynamicIconsJob && !isInFlightStateActive(inMemoryDynamicIconsJob)) {
    inMemoryDynamicIconsJob = null;
  }

  const iconsState = { startedAt: Date.now(), done: false, icons: null };
  inMemoryDynamicIconsJob = iconsState;
  try {
    const localIcons = buildLocalCryptoIconsMap();
    const kvKey = 'darayi_dynamic_icons_v5';
    try {
      const kv = env && (env.KV || env.PRICES_KV);
      if (kv) {
        const saved = await kv.get(kvKey, { type: 'json' });
        if (saved && saved.icons && Object.keys(saved.icons).length >= 300 && (now - (saved.t || 0) < 86400)) {
          inMemoryDynamicIcons = { ...saved.icons, ...localIcons };
          inMemoryDynamicIconsTime = saved.t || now;
          iconsState.icons = inMemoryDynamicIcons;
          return inMemoryDynamicIcons;
        }
      }
    } catch {}

    let pricesItems = inMemoryPrices?.items || {};
    if (!Object.keys(pricesItems).length) {
      try {
        const p = await getPrices(env);
        pricesItems = p?.items || {};
      } catch {}
    }

    const activeKeys = new Set(Object.keys(pricesItems).map(k => k.toLowerCase()));
    const symbolCounts = {};
    for (const [k, item] of Object.entries(pricesItems)) {
      if (!item || !item.crypto) continue;
      const sym = String(item.sym || item.symbol || k).toLowerCase().trim();
      if (sym) symbolCounts[sym] = (symbolCounts[sym] || 0) + 1;
    }

    const hasLocalCover = (k) => {
      if (localIcons[k]) return true;
      const stripped = k.replace(/^(1000+|1m)/, '');
      if (stripped && stripped !== k && localIcons[stripped]) return true;
      if (k.startsWith('ok') && k.length > 3 && localIcons[k.slice(2)]) return true;
      return Boolean(CURATED_CRYPTO_ICONS[k]);
    };
    const missingActiveKeys = [...activeKeys].filter(k => pricesItems[k]?.crypto && !hasLocalCover(k));
    if (Object.keys(localIcons).length >= 1000 && activeKeys.size > 0 && missingActiveKeys.length === 0) {
      const mergedLocal = { ...LEGACY_COINCAP_ICONS, ...CURATED_CRYPTO_ICONS, ...localIcons };
      for (const [k, item] of Object.entries(pricesItems)) {
        if (!item || !item.crypto) continue;
        const resolved = resolveCryptoIconByAssetId(
          { id: k, sym: item.sym, name: item.name },
          { localIcons, curatedIcons: CURATED_CRYPTO_ICONS, symbolMap: LEGACY_COINCAP_ICONS, symbolCounts, realXCryptos: REAL_X_CRYPTOS }
        );
        if (resolved) mergedLocal[k.toLowerCase()] = resolved;
      }
      inMemoryDynamicIcons = mergedLocal;
      inMemoryDynamicIconsTime = now;
      iconsState.icons = mergedLocal;
      iconsState.done = true;
      return mergedLocal;
    }

    const symbolMap = {};
    const idMap = {};
    const nameMap = {};
    const [cmcRes, cpRes, cg1Res, cg2Res] = await Promise.allSettled([
      fetchJSON('https://api.coinmarketcap.com/data-api/v3/cryptocurrency/listing?start=1&limit=3500&sortBy=market_cap&sortType=desc&convert=USD', 6),
      fetchJSON('https://api.coinpaprika.com/v1/coins', 6),
      fetchJSON('https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=250&page=1', 5),
      fetchJSON('https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=250&page=2', 5)
    ]);

    // ۱. CoinMarketCap بر اساس رتبه Market Cap (اول شناسه‌های یکتای slug و name، سپس نماد غیرتکراری)
    const cmcList = (cmcRes.status === 'fulfilled' && cmcRes.value?.data?.cryptoCurrencyList) || [];
    const cmcTopCoins = new Set();
    for (let idx = 0; idx < cmcList.length; idx++) {
      const c = cmcList[idx];
      const s = String(c?.symbol || '').toLowerCase().trim();
      if (!s || !c?.id) continue;
      const url = `https://s2.coinmarketcap.com/static/img/coins/64x64/${c.id}.png`;
      if (idx < 3500) cmcTopCoins.add(s);
      if (!symbolMap[s]) symbolMap[s] = url;
      const slug = String(c.slug || '').toLowerCase().trim();
      if (slug && !idMap[slug]) idMap[slug] = url;
      const nn = normalizeCryptoIconName(c.name);
      if (nn && !nameMap[nn]) nameMap[nn] = url;
      const sl = normalizeCryptoIconName(c.slug);
      if (sl && !nameMap[sl]) nameMap[sl] = url;
    }

    // ۲. CoinGecko top 500: اولویت نگاشت بر پایه c.id و نام یکتا (بدون بازنویسی کورکورانه نمادهای با ارزش بازار بالاتر)
    for (const cgRes of [cg1Res, cg2Res]) {
      if (cgRes.status === 'fulfilled' && Array.isArray(cgRes.value)) {
        for (const c of cgRes.value) {
          const s = String(c?.symbol || '').toLowerCase().trim();
          if (!c?.image) continue;
          const cgId = String(c.id || '').toLowerCase().trim();
          if (cgId && !idMap[cgId]) idMap[cgId] = c.image;
          const nn = normalizeCryptoIconName(c.name);
          if (nn && !nameMap[nn]) nameMap[nn] = c.image;
          const idn = normalizeCryptoIconName(c.id);
          if (idn && !nameMap[idn]) nameMap[idn] = c.image;
          if (s && !symbolMap[s]) symbolMap[s] = c.image;
        }
      }
    }

    // ۳. CoinPaprika active ranked coins (شناسه یکتا c.id و نام پیش از نماد)
    const cpSymbolMap = {};
    if (cpRes.status === 'fulfilled' && Array.isArray(cpRes.value)) {
      const sortedCp = cpRes.value
        .filter(c => c && c.is_active !== false && c.id && c.symbol)
        .sort((a, b) => ((a.rank > 0 ? a.rank : 999999) - (b.rank > 0 ? b.rank : 999999)));
      for (const c of sortedCp) {
        const s = String(c.symbol).toLowerCase().trim();
        const url = `https://static.coinpaprika.com/coin/${c.id}/logo.png`;
        const cpId = String(c.id).toLowerCase().trim();
        if (cpId && !idMap[cpId]) idMap[cpId] = url;
        const nn = normalizeCryptoIconName(c.name);
        if (nn && !nameMap[nn]) nameMap[nn] = url;
        const slugPart = normalizeCryptoIconName(String(c.id).split('-').slice(1).join(''));
        if (slugPart && !nameMap[slugPart]) nameMap[slugPart] = url;
        if (s && !cpSymbolMap[s]) cpSymbolMap[s] = url;
      }
    }

    const fullSymbolMap = { ...LEGACY_COINCAP_ICONS, ...cpSymbolMap, ...symbolMap };
    const out = {};
    for (const k of cmcTopCoins) {
      if (symbolMap[k] && !(symbolCounts[k] > 1)) out[k] = symbolMap[k];
    }
    for (const k of activeKeys) {
      const item = pricesItems[k];
      const found = resolveCryptoIconByAssetId(
        { id: k, sym: item?.sym, name: item?.name },
        {
          localIcons,
          curatedIcons: CURATED_CRYPTO_ICONS,
          idMap,
          nameMap,
          symbolMap: fullSymbolMap,
          symbolCounts,
          realXCryptos: REAL_X_CRYPTOS
        }
      );
      if (found) out[k] = found;
    }
    for (const [k, u] of Object.entries(idMap)) {
      if (!out[k]) out[k] = u;
    }
    for (const [k, u] of Object.entries(symbolMap)) {
      if (!out[k] && !(symbolCounts[k] > 1)) out[k] = u;
    }
    let cpAdded = 0;
    for (const [k, u] of Object.entries(cpSymbolMap)) {
      if (!out[k] && !(symbolCounts[k] > 1) && (activeKeys.has(k) || cpAdded < 2500)) {
        out[k] = u;
        cpAdded++;
      }
    }
    for (const [k, u] of Object.entries(LEGACY_COINCAP_ICONS)) {
      if (!out[k] && !(symbolCounts[k] > 1)) out[k] = u;
    }
    Object.assign(out, CURATED_CRYPTO_ICONS, localIcons);

    inMemoryDynamicIcons = out;
    inMemoryDynamicIconsTime = now;
    try {
      const kv = env && (env.KV || env.PRICES_KV);
      if (kv && Object.keys(out).length >= 300) {
        await kv.put(kvKey, JSON.stringify({ t: now, icons: out }), { expirationTtl: 86400 });
      }
    } catch {}
    iconsState.icons = out;
    iconsState.done = true;
    return out;
  } finally {
    if (!iconsState.icons && inMemoryDynamicIcons) {
      iconsState.icons = inMemoryDynamicIcons;
    }
    iconsState.done = true;
    if (inMemoryDynamicIconsJob === iconsState) {
      inMemoryDynamicIconsJob = null;
    }
  }
}

async function route(req, env, url, ctx) {
  const p = url.pathname, m = req.method;
  const corsOrig = getAllowedOrigin(req, env, url);
  const corsHeaders = corsOrig ? { 'access-control-allow-origin': corsOrig, 'vary': 'Origin' } : {};

  if (m === 'OPTIONS') {
    if (!corsOrig) return new Response(null, { status: 403, headers: SEC_HEADERS });
    return new Response(null, {
      status: 204,
      headers: {
        ...SEC_HEADERS,
        'access-control-allow-origin': corsOrig,
        'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'access-control-allow-headers': 'Content-Type, X-Requested-With, Authorization',
        'access-control-max-age': '86400',
        'vary': 'Origin'
      }
    });
  }

  if (p === '/api/health' && m === 'GET') {
    return json({ ok: true, time: nowS() }, 200, corsHeaders);
  }

  if (p === '/api/auth/config' && m === 'GET') {
    const primaryAdm = await getResolvedPrimaryAdminEmail(env);
    return json({
      ok: true,
      google: !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
      canClaimPrimaryAdmin: Boolean(!primaryAdm && getAdminSecret(env))
    }, 200, corsHeaders);
  }

  // تحویل کاملاً فقط‌خواندنی آخرین Snapshot مرکزی سرور: هیچ درخواست کاربری (حتی با ?refresh=1 یا داده قدیمی/خالی) هرگز باعث فراخوانی API صرافی‌ها نمی‌شود
  if (p === '/api/prices' && m === 'GET') {
    await rateLimit(env, 'prices_get:' + clientIp(req), 120, 60);
    const bypassLocalCache = url.searchParams.get('refresh') === '1';
    const now = nowS();
    const staleLimit = getSnapshotStaleS(env);
    const hasCrossOriginHeader = Boolean(corsOrig && corsOrig !== url.origin);
    let edgeCache = null;
    try {
      if (typeof caches !== 'undefined' && caches.default) {
        edgeCache = caches.default;
      }
    } catch {}

    if (!bypassLocalCache && edgeCache) {
      try {
        const cachedRes = await edgeCache.match(PRICES_EDGE_CACHE_KEY);
        if (cachedRes) {
          const cachedAt = Number(cachedRes.headers.get('x-darayi-cached-at') || 0);
          const snapTs = Number(cachedRes.headers.get('x-darayi-snapshot-at') || 0);
          const snapStatus = cachedRes.headers.get('x-darayi-snapshot-status') || '';
          const cacheAge = cachedAt > 0 ? Math.max(0, now - cachedAt) : PRICE_EDGE_CACHE_MAX_TTL_S;
          const snapAge = snapTs > 0 ? Math.max(0, now - snapTs) : staleLimit + 1;
          if (snapStatus === 'fresh' && cacheAge < PRICE_EDGE_CACHE_MAX_TTL_S && snapAge <= staleLimit) {
            const remainingTtl = Math.max(1, Math.min(PRICE_EDGE_CACHE_MAX_TTL_S - cacheAge, Math.max(1, staleLimit - snapAge)));
            const h = new Headers(cachedRes.headers);
            h.set('cache-control', `public, max-age=${remainingTtl}, s-maxage=${remainingTtl}, stale-while-revalidate=5`);
            h.set('cdn-cache-control', `public, max-age=${remainingTtl}, stale-while-revalidate=5`);
            h.set('cloudflare-cdn-cache-control', `public, max-age=${remainingTtl}, stale-while-revalidate=5`);
            if (hasCrossOriginHeader) {
              h.set('access-control-allow-origin', corsOrig);
              h.set('vary', 'Origin, Accept-Encoding');
            }
            return new Response(cachedRes.body, { status: cachedRes.status, headers: h });
          }
        }
      } catch (e) {
        console.error('edge cache match error:', e?.message);
      }
    }

    let prices = emptyCanonicalSnapshot();
    try {
      prices = await getPrices(env, { force: bypassLocalCache });
    } catch (e) {
      console.error('getPrices error:', e?.message);
    }
    if (!inMemorySparks?.snapshotId) {
      try { await getSparks(env); } catch {}
    }

    const responseNow = nowS();
    const canonicalBuilt = buildPublicPricesResponse(prices, env, responseNow, {}, { noStore: bypassLocalCache });
    if (canonicalBuilt.cacheable && edgeCache && Object.keys(canonicalBuilt.out.items || {}).length > 0) {
      // ذخیره کوتاه‌مدت همان نسخه مرکزی متعارف در کش محلی PoP (فقط برای اسنپ‌شات تازه و معتبر)
      const cacheSnapshot = bypassLocalCache
        ? buildPublicPricesResponse(prices, env, responseNow).response
        : canonicalBuilt.response.clone();
      if (ctx && typeof ctx.waitUntil === 'function') {
        try { ctx.waitUntil(edgeCache.put(PRICES_EDGE_CACHE_KEY, cacheSnapshot)); } catch {}
      } else {
        try { await edgeCache.put(PRICES_EDGE_CACHE_KEY, cacheSnapshot); } catch {}
      }
    }
    if (hasCrossOriginHeader) {
      const h = new Headers(canonicalBuilt.response.headers);
      h.set('access-control-allow-origin', corsOrig);
      h.set('vary', 'Origin, Accept-Encoding');
      return new Response(canonicalBuilt.response.body, { status: canonicalBuilt.response.status, headers: h });
    }
    return canonicalBuilt.response;
  }

  // تحویل کاملاً فقط‌خواندنی و متعارف تمام نمودارهای کوچک از پیش آماده‌شده توسط سرور؛ صفر درخواست به صرافی‌ها
  if (p === '/api/sparks' && m === 'GET') {
    await rateLimit(env, 'sparks_get:' + clientIp(req), 120, 60);
    const bypassLocalCache = url.searchParams.get('refresh') === '1';
    const ifNoneMatch = String(req.headers.get('if-none-match') || '').replace(/^W\//i, '').trim();
    const now = nowS();
    const staleLimit = getSnapshotStaleS(env);
    const hasCrossOriginHeader = Boolean(corsOrig && corsOrig !== url.origin);
    let edgeCache = null;
    try {
      if (typeof caches !== 'undefined' && caches.default) {
        edgeCache = caches.default;
      }
    } catch {}

    if (!bypassLocalCache && edgeCache) {
      try {
        const cachedRes = await edgeCache.match(SPARKS_EDGE_CACHE_KEY);
        if (cachedRes) {
          const cachedAt = Number(cachedRes.headers.get('x-darayi-cached-at') || 0);
          const snapTs = Number(cachedRes.headers.get('x-darayi-sparks-at') || 0);
          const snapStatus = cachedRes.headers.get('x-darayi-sparks-status') || '';
          const cachedEtag = String(cachedRes.headers.get('etag') || '').replace(/^W\//i, '').trim();
          const cacheAge = cachedAt > 0 ? Math.max(0, now - cachedAt) : SPARKS_EDGE_CACHE_MAX_TTL_S;
          const snapAge = snapTs > 0 ? Math.max(0, now - snapTs) : staleLimit + 1;
          if (snapStatus === 'fresh' && cacheAge < SPARKS_EDGE_CACHE_MAX_TTL_S && snapAge <= staleLimit) {
            const remainingTtl = Math.max(1, Math.min(SPARKS_EDGE_CACHE_MAX_TTL_S - cacheAge, Math.max(1, staleLimit - snapAge)));
            const h = new Headers(cachedRes.headers);
            h.set('cache-control', `public, max-age=${remainingTtl}, s-maxage=${remainingTtl}, stale-while-revalidate=30`);
            h.set('cdn-cache-control', `public, max-age=${remainingTtl}, stale-while-revalidate=30`);
            h.set('cloudflare-cdn-cache-control', `public, max-age=${remainingTtl}, stale-while-revalidate=30`);
            if (hasCrossOriginHeader) {
              h.set('access-control-allow-origin', corsOrig);
              h.set('vary', 'Origin, Accept-Encoding');
            }
            if (ifNoneMatch && cachedEtag && cachedEtag !== '"sparks-empty"' && ifNoneMatch === cachedEtag) {
              return new Response(null, { status: 304, headers: h });
            }
            return new Response(cachedRes.body, { status: cachedRes.status, headers: h });
          }
        }
      } catch (e) {
        console.error('sparks edge cache match error:', e?.message);
      }
    }

    let sparksSnap = emptySparksSnapshot();
    try {
      sparksSnap = await getSparks(env, { force: bypassLocalCache });
    } catch (e) {
      console.error('getSparks error:', e?.message);
    }

    const responseNow = nowS();
    const pricedItems = Object.entries(inMemoryPrices?.items || {}).filter(([, it]) => it && Number(it.price) > 0);
    const missingDomestic = ALL_DOMESTIC_IDS.some((did) => {
      const it = inMemoryPrices?.items?.[did];
      return it && Number(it.price) > 0 && !(sparksSnap?.sparks?.[did]?.p?.length >= 2);
    });
    const canonicalBuilt = buildPublicSparksResponse(sparksSnap, env, responseNow, {}, {
      noStore: bypassLocalCache,
      expectedCount: pricedItems.length,
      missingDomestic
    });
    if (canonicalBuilt.cacheable && edgeCache && Object.keys(canonicalBuilt.out.sparks || {}).length > 0) {
      const cacheSnapshot = bypassLocalCache
        ? buildPublicSparksResponse(sparksSnap, env, responseNow, {}, { expectedCount: pricedItems.length, missingDomestic }).response
        : canonicalBuilt.response.clone();
      if (ctx && typeof ctx.waitUntil === 'function') {
        try { ctx.waitUntil(edgeCache.put(SPARKS_EDGE_CACHE_KEY, cacheSnapshot)); } catch {}
      } else {
        try { await edgeCache.put(SPARKS_EDGE_CACHE_KEY, cacheSnapshot); } catch {}
      }
    }
    if (ifNoneMatch && canonicalBuilt.out.snapshotId && ifNoneMatch === canonicalBuilt.etag) {
      const h = new Headers(canonicalBuilt.response.headers);
      if (hasCrossOriginHeader) {
        h.set('access-control-allow-origin', corsOrig);
        h.set('vary', 'Origin, Accept-Encoding');
      }
      return new Response(null, { status: 304, headers: h });
    }
    if (hasCrossOriginHeader) {
      const h = new Headers(canonicalBuilt.response.headers);
      h.set('access-control-allow-origin', corsOrig);
      h.set('vary', 'Origin, Accept-Encoding');
      return new Response(canonicalBuilt.response.body, { status: canonicalBuilt.response.status, headers: h });
    }
    return canonicalBuilt.response;
  }

  if (p === '/api/crypto-icons' && m === 'GET') {
    const icons = await getDynamicCryptoIcons(env);
    const maxAge = Object.keys(icons).length >= 300 ? 43200 : 60;
    return json({ ok: true, icons }, 200, {
      ...corsHeaders,
      'cache-control': `public, max-age=${maxAge}`
    });
  }

  if (p === '/api/history' && m === 'GET') {
    await rateLimit(env, 'hist:' + clientIp(req), 450, 60);
    return await history(env, url, ctx);
  }

  // حفاظت سخت‌گیرانه در برابر CSRF برای تمام متدهای تغییر وضعیت
  if (m !== 'GET' && m !== 'HEAD') {
    verifyCsrf(req, env, url);
  }

  const ensureNotMaintenance = async (allowUser = null) => {
    if (allowUser && (allowUser.isAdmin || isEmailAdmin(env, allowUser.email))) return;
    const admSt = await getAdminSettingsObj(env);
    if (admSt && admSt.maintenance) {
      throw new HttpError(503, 'سامانه موقتاً در حال بروزرسانی و نگهداری است.');
    }
  };

  if (p === '/api/auth/check-email' && m === 'POST') return checkEmail(req, env);
  if (p === '/api/auth/register/start' && m === 'POST') { await ensureNotMaintenance(); return registerStart(req, env); }
  if (p === '/api/auth/register/verify' && m === 'POST') {
    await ensureNotMaintenance();
    return registerVerify(req, env, url);
  }
  if (p === '/api/auth/login' && m === 'POST') return login(req, env, url);
  if (p === '/api/auth/claim-admin' && m === 'POST') return claimPrimaryAdmin(req, env, url);
  if (p === '/api/auth/reset/start' && m === 'POST') { await ensureNotMaintenance(); return resetStart(req, env); }
  if (p === '/api/auth/reset/verify' && m === 'POST') { await ensureNotMaintenance(); return resetVerify(req, env); }
  if (p === '/api/auth/reset/finish' && m === 'POST') { await ensureNotMaintenance(); return resetFinish(req, env, url); }
  if (p === '/api/auth/google/start' && m === 'GET') return googleStart(env, url, req);
  if (p === '/api/auth/google/callback' && m === 'GET') return googleCallback(env, url, req);
  if (p === '/api/auth/app/exchange' && m === 'POST') return appAuthExchange(req, env);
  if (p === '/api/auth/logout' && m === 'POST') {
    const authHeader = req.headers.get('authorization') || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    const rawToken = getCookie(req, 'sid') || bearer;
    if (rawToken) {
      const baseSid = rawToken.split('.')[0];
      const h = await sha256(baseSid);
      const hFull = await sha256(rawToken);
      markSessionRevoked(h);
      markSessionRevoked(hFull);
      sessionUserCache.delete(h);
      sessionUserCache.delete(hFull);
      if (env.DB) {
        try {
          await env.DB.prepare('DELETE FROM sessions WHERE id_hash IN (?, ?)').bind(h, hFull).run();
        } catch {}
      }
    }
    return json({ ok: true }, 200, { 'set-cookie': `sid=; ${cookieOpts(url, 0)}` });
  }

  function requireAdmin(user) {
    if (!user) throw new HttpError(401, 'لطفاً ابتدا به حساب مدیریت وارد شوید.');
    if (!user.isAdmin) {
      throw new HttpError(403, 'دسترسی فقط برای مدیر کل دارایی مجاز است.');
    }
  }
  function requirePrimaryAdmin(user) {
    requireAdmin(user);
    if (!user.isPrimaryAdmin) {
      throw new HttpError(403, 'این عملیات فقط برای مدیر اصلی سیستم مجاز است.');
    }
  }

  if (p === '/api/broadcast' && m === 'GET') {
    const now = nowS();
    if (inMemoryBroadcast && (now - inMemoryBroadcastTime < 3600)) {
      return json({ ok: true, message: inMemoryBroadcast.msg }, 200, { 'cache-control': 'public, max-age=300' });
    }
    const edgeBroadcastUrl = 'https://edge.darayi.local/api/broadcast';
    let edgeCache = null;
    try {
      if (typeof caches !== 'undefined' && caches.default) {
        edgeCache = caches.default;
        const cachedRes = await edgeCache.match(edgeBroadcastUrl);
        if (cachedRes) return cachedRes;
      }
    } catch {}
    let msg = '';
    if (hasPricesKv(env)) {
      try {
        const kvVal = await env.PRICES_KV.get('broadcast:v1', { type: 'json', cacheTtl: 600 });
        if (kvVal && typeof kvVal.message === 'string') {
          msg = kvVal.message;
          inMemoryBroadcast = { msg };
          inMemoryBroadcastTime = now;
          const res = json({ ok: true, message: msg }, 200, { 'cache-control': 'public, max-age=300' });
          if (edgeCache && ctx?.waitUntil) {
            try { ctx.waitUntil(edgeCache.put(edgeBroadcastUrl, res.clone())); } catch {}
          }
          return res;
        }
      } catch {}
    }
    if (env.DB) {
      try {
        const row = await env.DB.prepare("SELECT v FROM kv WHERE k='broadcast'").first();
        if (row && row.v) msg = JSON.parse(row.v).message || '';
      } catch {}
    }
    inMemoryBroadcast = { msg };
    inMemoryBroadcastTime = now;
    if (hasPricesKv(env) && ctx?.waitUntil) {
      try { ctx.waitUntil(env.PRICES_KV.put('broadcast:v1', JSON.stringify({ message: msg, t: now }))); } catch {}
    }
    const res = json({ ok: true, message: msg }, 200, { 'cache-control': 'public, max-age=300' });
    if (edgeCache && ctx?.waitUntil) {
      try { ctx.waitUntil(edgeCache.put(edgeBroadcastUrl, res.clone())); } catch {}
    }
    return res;
  }

  const needsFreshAuth = p === '/api/me' || p.startsWith('/api/admin/') || (p === '/api/me/data' && m === 'PUT') || (p.startsWith('/api/me/alerts/') && p.endsWith('/retry') && m === 'POST');
  const user = await currentUser(req, env, { fresh: needsFreshAuth });
  if (p === '/api/me' && m === 'GET') {
    return json({
      user: user ? {
        email: user.email,
        name: user.name,
        isAdmin: Boolean(user.isAdmin),
        isPrimaryAdmin: Boolean(user.isPrimaryAdmin),
        adminTier: user.adminTier || null,
        role: user.isAdmin ? 'admin' : 'user'
      } : null
    });
  }

  // ---------- ایندپوینت‌های پنل مدیریت (Admin) ----------
  if (p.startsWith('/api/admin/')) {
    await rateLimit(env, 'admin:' + clientIp(req), 60, 60);
    requireAdmin(user);
    if (env.DB && !schemaMigrationsEnsured && p !== '/api/admin/migrations/run') {
      try {
        await ensureDatabaseMigrations(env);
      } catch {}
    }
    if (p === '/api/admin/overview' && m === 'GET') {
      const now = nowS();
      let totalUsers = 0, activeUsers = 0, trackedHoldings = 0, totalAlerts = 0;
      if (inMemoryAdminStats && inMemoryAdminStats.db === env.DB && (now - inMemoryAdminStatsTime < 60)) {
        ({ totalUsers, activeUsers, trackedHoldings, totalAlerts } = inMemoryAdminStats);
      } else if (env.DB) {
        try {
          const susp = await getSuspendedUsers(env, true);
          let batchRes;
          try {
            batchRes = await env.DB.batch([
              env.DB.prepare('SELECT COUNT(*) AS c FROM users'),
              env.DB.prepare('SELECT COUNT(*) AS c FROM alerts'),
              env.DB.prepare("SELECT COALESCE(SUM(CASE WHEN json_valid(holdings) AND json_type(holdings)='array' THEN json_array_length(holdings) ELSE 0 END), 0) AS c FROM user_data")
            ]);
            if (batchRes?.[0]?.results) {
              totalUsers = Number(batchRes[0]?.results?.[0]?.c || 0);
              totalAlerts = Number(batchRes[1]?.results?.[0]?.c || 0);
              trackedHoldings = Number(batchRes[2]?.results?.[0]?.c || 0);
            } else {
              const uRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first();
              const aRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM alerts').first();
              const hRes = await env.DB.prepare('SELECT holdings FROM user_data').all();
              totalUsers = Number(uRow?.c || 0);
              totalAlerts = Number(aRow?.c || 0);
              for (const r of (hRes?.results || [])) {
                try { trackedHoldings += JSON.parse(r.holdings || '[]').length; } catch {}
              }
            }
          } catch {
            const uRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first();
            const aRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM alerts').first();
            const hRes = await env.DB.prepare('SELECT holdings FROM user_data').all();
            totalUsers = Number(uRow?.c || 0);
            totalAlerts = Number(aRow?.c || 0);
            for (const r of (hRes?.results || [])) {
              try { trackedHoldings += JSON.parse(r.holdings || '[]').length; } catch {}
            }
          }
          const primOverview = await getResolvedPrimaryAdminEmail(env);
          const secAdminsOverview = await getSecondaryAdmins(env);
          const minAdminUsers = (primOverview ? 1 : 0) + (secAdminsOverview?.byEmail?.size || 0);
          totalUsers = Math.max(totalUsers, getAdminEmails(env).length || 0, minAdminUsers);
          activeUsers = Math.max(0, totalUsers - susp.size);
          inMemoryAdminStats = { totalUsers, activeUsers, trackedHoldings, totalAlerts, db: env.DB };
          inMemoryAdminStatsTime = now;
        } catch (e) {
          if (e instanceof HttpError) throw e;
          console.error('admin overview db err:', e?.message);
          throw new HttpError(503, 'خطا در دریافت آمار سیستم از دیتابیس.');
        }
      }
      let bMsg = '';
      if (inMemoryBroadcast && (now - inMemoryBroadcastTime < 3600)) {
        bMsg = inMemoryBroadcast.msg || '';
      } else {
        let loadedBroadcast = false;
        if (hasPricesKv(env)) {
          try {
            const kvVal = await env.PRICES_KV.get('broadcast:v1', { type: 'json', cacheTtl: 600 });
            if (kvVal && typeof kvVal.message === 'string') {
              bMsg = kvVal.message;
              loadedBroadcast = true;
            }
          } catch {}
        }
        if (!loadedBroadcast && env.DB) {
          try {
            const r = await env.DB.prepare("SELECT v FROM kv WHERE k='broadcast'").first();
            if (r && r.v) bMsg = JSON.parse(r.v).message || '';
            loadedBroadcast = true;
          } catch {}
        }
        if (loadedBroadcast) {
          inMemoryBroadcast = { msg: bMsg };
          inMemoryBroadcastTime = now;
        }
      }
      const sysFeeds = await getSystemFeeds(env, true);
      const curItems = inMemoryPrices?.items || {};
      const totalCrypto = Object.values(curItems).filter(i => i.crypto).length;
      const totalDomestic = Object.values(curItems).filter(i => i.kind === 'domestic').length;
      return json({
        ok: true,
        system: {
          database: !!env.DB,
          kv: hasPricesKv(env) ? 'bound' : 'unbound_optional',
          google: !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
          email: !!(env.MAIL_WEBHOOK_URL && env.MAIL_WEBHOOK_SECRET || env.RESEND_API_KEY || env.EMAIL),
          marketOpen: isTehranMarketOpen(now)
        },
        stats: {
          totalUsers,
          activeUsers,
          trackedHoldings,
          totalAlerts,
          uptimeSeconds: null,
          memoryMb: null,
          totalMarkets: Object.keys(curItems).length,
          totalCrypto,
          totalDomestic,
          lastSyncTime: inMemoryPrices?.updatedAt ? new Date(inMemoryPrices.updatedAt * 1000).toLocaleTimeString('fa-IR') : '—'
        },
        feeds: [...sysFeeds].sort((a, b) => (a.priority || 0) - (b.priority || 0)).map(formatFeed),
        broadcast: bMsg
      });
    }

    if (p === '/api/admin/migrations' && m === 'GET') {
      const status = await getDatabaseMigrationStatus(env);
      return json(status);
    }

    if (p === '/api/admin/migrations/run' && m === 'POST') {
      requirePrimaryAdmin(user);
      const runResult = await ensureDatabaseMigrations(env, { force: true });
      const status = await getDatabaseMigrationStatus(env);
      const overallOk = Boolean(runResult.ok && status.healthy);
      return json({ ok: overallOk, runResult, status }, overallOk ? 200 : 500);
    }

    if (p === '/api/admin/refresh-prices' && m === 'POST') {
      let result = null;
      try {
        result = await runCron(env, { source: 'admin' });
      } catch (err) {
        console.error('admin refresh prices err:', err?.message);
      }
      return json({
        ok: true,
        snapshotId: result?.snapshotId || inMemoryPrices?.snapshotId || null,
        snapshotSeq: result?.snapshotSeq || inMemoryPrices?.snapshotSeq || 0
      });
    }

    if (p === '/api/admin/clear-cache' && m === 'POST') {
      inMemoryPrices = null;
      inMemoryPricesTime = 0;
      inMemoryPricesLoadedAt = 0;
      inMemoryCoordinatorReadAt = 0;
      inMemoryRefreshFailureAt = 0;
      inMemorySparks = null;
      inMemorySparksLoadedAt = 0;
      inMemorySparksCoordReadAt = 0;
      lastSparksKvWriteTime = 0;
      lastSparksKvSig = '';
      inMemoryRefreshLock = 0;
      inFlightRefreshJob = null;
      inMemoryKvLoaded = false;
      inMemoryKvLoadedAt = 0;
      lastKvWriteTime = 0;
      lastKvSnapshotSig = '';
      lastD1HistoryWriteTime = 0;
      lastD1RecordedMap.clear();
      domesticIntradayTicks.clear();
      dailyArchiveMemCache.clear();
      historyMemCache.clear();
      histKvWriteAt.clear();
      domesticPrevCloseCache = null;
      domesticPrevCloseTime = 0;
      inMemoryDynamicIcons = null;
      inMemoryDynamicIconsTime = 0;
      inMemoryDynamicIconsJob = null;
      inMemorySystemFeeds = null;
      try {
        if (typeof caches !== 'undefined' && caches.default) {
          const edgeDeleteJobs = [
            caches.default.delete(PRICES_EDGE_CACHE_KEY),
            caches.default.delete(SPARKS_EDGE_CACHE_KEY)
          ];
          const histIds = ['usdt', 'btc', 'eth', 'sol', 'bnb', 'xrp', 'ada', 'doge', 'trx', 'ton', ...ALL_DOMESTIC_IDS];
          for (const hid of histIds) {
            for (const r of Object.keys(RANGES)) {
              edgeDeleteJobs.push(caches.default.delete(`https://edge.darayi.local/api/history?id=${encodeURIComponent(hid)}&range=${encodeURIComponent(r)}`));
            }
          }
          await Promise.allSettled(edgeDeleteJobs);
        }
      } catch {}
      if (hasPricesKv(env) && typeof env.PRICES_KV.delete === 'function') {
        try {
          await Promise.allSettled([
            env.PRICES_KV.delete(KV_SNAPSHOT_KEY),
            env.PRICES_KV.delete(SPARKS_SNAPSHOT_KEY),
            ...Object.keys(RANGES).map((r) => env.PRICES_KV.delete(`hist_cache:usdt:${r}`))
          ]);
        } catch {}
      }
      if (hasPriceCoordinator(env)) {
        try {
          const stub = getPriceCoordinatorStub(env);
          await stub.fetch('https://price-coordinator.internal/clear', { method: 'POST' });
        } catch {}
      }
      if (env.DB) {
        try {
          await env.DB.prepare("DELETE FROM kv WHERE k IN ('prices','prices_checked', ?, ?) OR k LIKE 'hist_cache:%'").bind(KV_SNAPSHOT_KEY, SPARKS_SNAPSHOT_KEY).run();
        } catch {}
      }
      return json({ ok: true });
    }

    if (p === '/api/admin/feeds' && m === 'GET') {
      const feeds = await getSystemFeeds(env, true);
      const sorted = [...feeds].sort((a, b) => (a.priority || 0) - (b.priority || 0)).map(formatFeed);
      return json({ ok: true, feeds: sorted });
    }

    if (p.startsWith('/api/admin/feeds/') && p.endsWith('/test') && m === 'POST') {
      const id = decodeURIComponent(p.split('/')[4] || '');
      const feeds = await getSystemFeeds(env, true);
      const f = feeds.find(x => x.id === id);
      if (!f) return json({ ok: false, error: 'فید یافت نشد.' }, 404);
      const getNowMs = () => (typeof performance !== 'undefined' && typeof performance.now === 'function') ? performance.now() : Date.now();
      const start = getNowMs();
      let ok = false, httpStatus = 0;
      const pingUrlSafe = async (targetUrl) => {
        let cur = targetUrl;
        for (let hop = 0; hop < 4; hop++) {
          if (!isSafePublicUrl(cur)) return { ok: false, status: 0 };
          const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
          const tid = ctrl ? setTimeout(() => ctrl.abort(), 5000) : 0;
          try {
            const resp = await fetch(cur, {
              method: 'GET',
              cf: { cacheTtl: 0, cacheEverything: false },
              headers: {
                'cache-control': 'no-cache',
                'pragma': 'no-cache',
                'user-agent': 'Mozilla/5.0 (compatible; Darayi/1.0)',
                'accept': 'application/json, text/plain, text/html;q=0.9, */*;q=0.8'
              },
              ...(ctrl ? { signal: ctrl.signal } : {}),
              redirect: 'manual'
            });
            if (resp.status >= 300 && resp.status < 400) {
              const loc = resp.headers.get('location');
              try { await resp.body?.cancel?.(); } catch {}
              if (!loc) return { ok: false, status: resp.status };
              cur = new URL(loc, cur).href;
              continue;
            }
            const status = resp.status;
            const isOk = resp.ok;
            try {
              const reader = resp.body?.getReader?.();
              if (reader) {
                await reader.read();
                await reader.cancel().catch(() => {});
              }
            } catch {}
            return { ok: isOk, status };
          } finally {
            if (tid) clearTimeout(tid);
          }
        }
        return { ok: false, status: 0 };
      };
      if (f.url && f.url.startsWith('https://') && isSafePublicUrl(f.url)) {
        try {
          const r = await pingUrlSafe(f.url);
          ok = r.ok;
          httpStatus = r.status;
        } catch {
          ok = false;
          httpStatus = 0;
        }
      } else if (f.url && f.url.startsWith('wss://') && isSafePublicUrl(f.url)) {
        try {
          const probeHttps = 'https://' + new URL(f.url).host + '/';
          const r = await pingUrlSafe(probeHttps);
          httpStatus = r.status > 0 ? r.status : 101;
          ok = r.status > 0 && r.status < 500;
        } catch {
          ok = false;
          httpStatus = 0;
        }
      }
      const rawElapsed = Math.round(getNowMs() - start);
      const timerLimited = rawElapsed <= 0;
      const measuredPing = rawElapsed > 0 ? rawElapsed : null;
      if (measuredPing !== null) {
        f.pingMs = measuredPing;
        await saveSystemFeeds(env, feeds);
      }
      return json({ ok, pingMs: measuredPing, timerLimited, httpStatus });
    }
    if (p.startsWith('/api/admin/feeds/') && p.endsWith('/toggle') && m === 'POST') {
      const id = decodeURIComponent(p.split('/')[4] || '');
      const feeds = await getSystemFeeds(env, true);
      const f = feeds.find(x => x.id === id);
      if (f) {
        f.status = f.status === 'active' ? 'inactive' : 'active';
        const saved = await saveSystemFeeds(env, feeds);
        await invalidatePricesCacheForFeeds(env, ctx);
        return json({ ok: true, feed: formatFeed(f), feeds: saved.map(formatFeed) });
      }
      return json({ ok: false, error: 'Feed not found' }, 404);
    }
    if (p.startsWith('/api/admin/feeds/') && p.endsWith('/move-up') && m === 'POST') {
      const id = decodeURIComponent(p.split('/')[4] || '');
      const feeds = [...(await getSystemFeeds(env, true))].sort((a, b) => (a.priority || 0) - (b.priority || 0));
      const idx = feeds.findIndex(x => x.id === id);
      if (idx > 0) {
        [feeds[idx - 1], feeds[idx]] = [feeds[idx], feeds[idx - 1]];
        feeds.forEach((item, i) => { item.priority = i + 1; });
        const saved = await saveSystemFeeds(env, feeds);
        await invalidatePricesCacheForFeeds(env, ctx);
        return json({ ok: true, feeds: saved.map(formatFeed) });
      }
      return json({ ok: true, feeds: feeds.map(formatFeed) });
    }
    if (p.startsWith('/api/admin/feeds/') && p.endsWith('/move-down') && m === 'POST') {
      const id = decodeURIComponent(p.split('/')[4] || '');
      const feeds = [...(await getSystemFeeds(env, true))].sort((a, b) => (a.priority || 0) - (b.priority || 0));
      const idx = feeds.findIndex(x => x.id === id);
      if (idx !== -1 && idx < feeds.length - 1) {
        [feeds[idx], feeds[idx + 1]] = [feeds[idx + 1], feeds[idx]];
        feeds.forEach((item, i) => { item.priority = i + 1; });
        const saved = await saveSystemFeeds(env, feeds);
        await invalidatePricesCacheForFeeds(env, ctx);
        return json({ ok: true, feeds: saved.map(formatFeed) });
      }
      return json({ ok: true, feeds: feeds.map(formatFeed) });
    }
    if (p.startsWith('/api/admin/feeds/') && m === 'DELETE') {
      const id = decodeURIComponent(p.split('/')[4] || '');
      let feeds = await getSystemFeeds(env, true);
      feeds = feeds.filter(x => x.id !== id);
      const saved = await saveSystemFeeds(env, feeds);
      await invalidatePricesCacheForFeeds(env, ctx);
      return json({ ok: true, feeds: saved.map(formatFeed) });
    }
    if (p === '/api/admin/feeds/add' && m === 'POST') {
      const b = await readJson(req);
      const feedName = String(b.name || '').trim().slice(0, 80);
      const feedUrl = String(b.url || '').trim().slice(0, 300);
      if (!feedName || !feedUrl) throw new HttpError(400, 'نام و آدرس ایندپوینت الزامی است.');
      if (!isSafePublicUrl(feedUrl)) throw new HttpError(400, 'فقط آدرس‌های عمومی و امن (https:// یا wss:// روی پورت استاندارد) مجاز هستند.');
      const feeds = await getSystemFeeds(env, true);
      if (feeds.length >= 30) throw new HttpError(400, 'حداکثر تعداد مجاز فیدها تکمیل شده است.');
      const maxPriority = feeds.reduce((max, f) => Math.max(max, f.priority || 0), 0);
      const newFeed = {
        id: 'f_' + nowS(),
        name: feedName,
        url: feedUrl,
        type: ['crypto', 'domestic', 'tether', 'websocket'].includes(b.type || b.protocol) ? (b.type || b.protocol) : 'crypto',
        status: 'active',
        pingMs: 0,
        reliability: '100%',
        priority: maxPriority + 1,
        custom: true
      };
      feeds.push(newFeed);
      const saved = await saveSystemFeeds(env, feeds);
      return json({ ok: true, feed: formatFeed(newFeed), feeds: saved.map(formatFeed) });
    }

    if (p === '/api/admin/users' && m === 'GET') {
      if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
      let usersList = [];
      const suspendedSet = await getSuspendedUsers(env, true);
      const secAdmins = await getSecondaryAdmins(env, true);
      const adminEmails = getAdminEmails(env);
      const primaryAdm = await getResolvedPrimaryAdminEmail(env, true);
      try {
        let rows;
        try {
          rows = await env.DB.prepare("SELECT u.id, u.email, u.name, u.created_at, (SELECT COUNT(*) FROM alerts a WHERE a.user_id = u.id) AS alertCount, (SELECT CASE WHEN json_valid(ud.holdings) AND json_type(ud.holdings)='array' THEN json_array_length(ud.holdings) ELSE 0 END FROM user_data ud WHERE ud.user_id = u.id) AS holdingsCount FROM users u ORDER BY u.created_at DESC LIMIT 100").all();
        } catch {
          rows = await env.DB.prepare('SELECT u.id, u.email, u.name, u.created_at, (SELECT COUNT(*) FROM alerts a WHERE a.user_id = u.id) AS alertCount, (SELECT holdings FROM user_data ud WHERE ud.user_id = u.id) AS rawHoldings FROM users u ORDER BY u.created_at DESC LIMIT 100').all();
        }
        if (rows && rows.results) {
          usersList = rows.results.map((r) => {
            let hCount = Number(r.holdingsCount);
            if (!Number.isFinite(hCount)) {
              hCount = 0;
              try { hCount = JSON.parse(r.rawHoldings || '[]').length; } catch {}
            }
            const emLower = cleanEmail(r.email);
            const idLower = String(r.id || '').toLowerCase();
            const isPrimary = Boolean(primaryAdm && emLower === primaryAdm);
            const isDbSecAdm = !isPrimary && Boolean(secAdmins.byEmail.has(emLower) || secAdmins.byId.has(idLower));
            const isAdm = isPrimary || isDbSecAdm;
            const isSusp = !isPrimary && (suspendedSet.has(idLower) || suspendedSet.has(emLower));
            return {
              id: r.id,
              email: r.email,
              name: r.name || r.email.split('@')[0],
              role: isAdm ? 'admin' : 'user',
              isPrimaryAdmin: isPrimary,
              adminTier: isAdm ? (isPrimary ? 'primary' : 'secondary') : null,
              envPinned: isPrimary,
              status: isSusp ? 'suspended' : 'active',
              holdingsCount: hCount,
              alertsCount: Number(r.alertCount || 0),
              lastLogin: isSusp ? 'مسدود' : 'فعال'
            };
          });
        }
      } catch (e) {
        console.error('admin users list err:', e?.message);
        throw new HttpError(503, 'خطا در دریافت فهرست کاربران از دیتابیس.');
      }
      const listedEmails = new Set(usersList.map((u) => cleanEmail(u.email)));
      for (const [secEm, secEntry] of secAdmins.byEmail.entries()) {
        if (!secEm || listedEmails.has(secEm) || (primaryAdm && secEm === primaryAdm)) continue;
        listedEmails.add(secEm);
        const isSusp = suspendedSet.has(secEm) || (secEntry.userId && suspendedSet.has(String(secEntry.userId).toLowerCase()));
        usersList.push({
          id: secEntry.userId || `adm_${secEm}`,
          email: secEm,
          name: secEm.split('@')[0],
          role: 'admin',
          isPrimaryAdmin: false,
          adminTier: 'secondary',
          envPinned: false,
          status: isSusp ? 'suspended' : 'active',
          holdingsCount: 0,
          alertsCount: 0,
          lastLogin: isSusp ? 'مسدود' : 'انتخاب‌شده در پنل'
        });
      }
      if (primaryAdm && !listedEmails.has(primaryAdm)) {
        usersList.unshift({
          id: 'admin_root',
          email: primaryAdm,
          name: 'مدیر کل دارایی',
          role: 'admin',
          isPrimaryAdmin: true,
          adminTier: 'primary',
          envPinned: true,
          status: 'active',
          holdingsCount: 0,
          alertsCount: 0,
          lastLogin: 'هم‌اکنون'
        });
      }
      return json({ ok: true, users: usersList });
    }

    if (p === '/api/admin/users/add' && m === 'POST') {
      if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
      const b = await readJson(req);
      const email = cleanEmail(b.email), name = String(b.name || '').trim().slice(0, 40);
      if (!isEmail(email)) throw new HttpError(400, 'ایمیل معتبر نیست.');
      const requestedAdmin = b.role === 'admin';
      if (requestedAdmin && !user.isPrimaryAdmin) {
        throw new HttpError(403, 'فقط مدیر اصلی سیستم می‌تواند ادمین جدید در داشبورد انتخاب کند.');
      }
      const pass = String(b.password || '').trim();
      if (!requestedAdmin && !okPass(pass)) {
        throw new HttpError(400, 'رمز عبور باید حداقل ۸ کاراکتر باشد.');
      }
      if (pass && !okPass(pass)) {
        throw new HttpError(400, 'در صورت وارد کردن رمز عبور، طول آن باید حداقل ۸ کاراکتر باشد.');
      }
      if (pass && cleanEmail(pass) === email) {
        throw new HttpError(400, 'رمز عبور نمی‌تواند برابر با ایمیل باشد.');
      }
      const existing = await env.DB.prepare('SELECT id, email, name, password_hash FROM users WHERE email=?').bind(email).first();
      if (existing && !requestedAdmin) {
        throw new HttpError(409, 'این ایمیل قبلاً ثبت شده است.');
      }
      const id = existing?.id || rand(12);
      const finalName = name || existing?.name || email.split('@')[0];
      const passHash = pass ? await hashPassword(pass, env) : (existing?.password_hash || null);
      if (existing) {
        await env.DB.prepare('UPDATE users SET name=?, password_hash=? WHERE id=?').bind(finalName, passHash, id).run();
      } else {
        await env.DB.prepare('INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?)').bind(id, email, finalName, passHash, nowS()).run();
      }
      const primaryAdm = await getResolvedPrimaryAdminEmail(env, true);
      if (requestedAdmin && email !== primaryAdm) {
        await ensureAdminRolesTable(env);
        await env.DB.prepare(
          "INSERT INTO admin_roles(user_id,email,role,granted_by,created_at) VALUES(?,?,'secondary_admin',?,?) ON CONFLICT(user_id) DO UPDATE SET email=excluded.email, role='secondary_admin', granted_by=excluded.granted_by"
        ).bind(id, email, cleanEmail(user.email), nowS()).run();
        invalidateAdminRoleCache();
        evictUserSessionCache(id, email);
      }
      inMemoryAdminStats = null;
      inMemoryAdminStatsTime = 0;
      const admStatus = await resolveAdminStatus(env, id, email, true);
      return json({
        ok: true,
        user: {
          id,
          email,
          name: finalName,
          role: admStatus.role,
          isPrimaryAdmin: admStatus.isPrimaryAdmin,
          adminTier: admStatus.adminTier,
          envPinned: admStatus.envPinned,
          status: 'active'
        }
      });
    }

    if (p === '/api/admin/users/transfer-assets' && m === 'POST') {
      requirePrimaryAdmin(user);
      const b = await readJson(req);
      const result = await transferUserAssetsSafely(env, {
        source: b.source,
        target: b.target,
        dryRun: Boolean(b.dryRun),
        actorEmail: user.email
      });
      return json(result);
    }

    if (p.startsWith('/api/admin/users/') && p.endsWith('/role') && m === 'POST') {
      requirePrimaryAdmin(user);
      if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
      const rawTarget = decodeURIComponent(p.split('/')[4] || '').trim();
      const lowerParam = rawTarget.toLowerCase();
      if (!lowerParam) throw new HttpError(400, 'شناسه کاربر نامعتبر است.');
      const b = await readJson(req);
      const nextRole = b.role === 'admin' ? 'admin' : b.role === 'user' ? 'user' : '';
      if (!nextRole) throw new HttpError(400, 'نقش درخواستی نامعتبر است.');

      await ensureAdminRolesTable(env);
      let targetUser = null;
      try {
        targetUser = await env.DB.prepare('SELECT id, email, name FROM users WHERE LOWER(id)=? OR LOWER(email)=? LIMIT 1').bind(lowerParam, lowerParam).first();
      } catch (err) {
        console.error('admin role lookup D1 err:', err?.message);
        throw new HttpError(503, 'خطا در بررسی حساب کاربر در دیتابیس.');
      }
      if (!targetUser) {
        const roleRow = await env.DB.prepare('SELECT user_id, email FROM admin_roles WHERE LOWER(user_id)=? OR LOWER(email)=? LIMIT 1').bind(lowerParam, lowerParam).first();
        if (roleRow) {
          targetUser = { id: roleRow.user_id, email: roleRow.email, name: String(roleRow.email || '').split('@')[0] };
        } else if (nextRole === 'admin' && isEmail(lowerParam)) {
          const newId = rand(12);
          const defaultName = lowerParam.split('@')[0];
          await env.DB.prepare('INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?)').bind(newId, lowerParam, defaultName, null, nowS()).run();
          targetUser = { id: newId, email: lowerParam, name: defaultName };
        }
      }
      if (!targetUser) throw new HttpError(404, 'کاربر مورد نظر در دیتابیس یافت نشد.');

      const targetIdLower = String(targetUser.id || '').toLowerCase();
      const targetEmailLower = cleanEmail(targetUser.email || '');
      const primaryAdm = await getResolvedPrimaryAdminEmail(env, true);

      if (
        (primaryAdm && targetEmailLower === primaryAdm) ||
        targetIdLower === 'admin_root' ||
        targetIdLower === String(user.id || '').toLowerCase()
      ) {
        throw new HttpError(400, 'نقش مدیر اصلی سیستم قابل تغییر نیست.');
      }
      if (nextRole === 'admin' && await isUserSuspended(env, targetUser.id, targetEmailLower, true)) {
        throw new HttpError(400, 'امکان ارتقای کاربر مسدود وجود ندارد؛ ابتدا حساب را فعال کنید.');
      }

      if (nextRole === 'admin') {
        await env.DB.prepare(
          "INSERT INTO admin_roles(user_id,email,role,granted_by,created_at) VALUES(?,?,'secondary_admin',?,?) ON CONFLICT(user_id) DO UPDATE SET email=excluded.email, role='secondary_admin', granted_by=excluded.granted_by"
        ).bind(targetUser.id, targetEmailLower, cleanEmail(user.email), nowS()).run();
      } else {
        await env.DB.prepare('DELETE FROM admin_roles WHERE LOWER(user_id)=? OR LOWER(email)=?').bind(targetIdLower, targetEmailLower).run();
      }
      invalidateAdminRoleCache();
      evictUserSessionCache(targetUser.id, targetEmailLower);
      const admStatus = await resolveAdminStatus(env, targetUser.id, targetEmailLower, true);
      return json({
        ok: true,
        user: {
          id: targetUser.id,
          email: targetUser.email,
          name: targetUser.name || targetEmailLower.split('@')[0],
          role: admStatus.role,
          isPrimaryAdmin: admStatus.isPrimaryAdmin,
          adminTier: admStatus.adminTier,
          envPinned: admStatus.envPinned
        }
      });
    }

    if (p === '/api/admin/password' && m === 'POST') {
      if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
      const b = await readJson(req);
      const newPass = String(b.newPassword || b.password || '').trim();
      const targetEmail = cleanEmail(user.email);
      if (!targetEmail || !user.isAdmin) throw new HttpError(403, 'دسترسی فقط برای مدیر کل دارایی مجاز است.');
      if (!okPass(newPass)) throw new HttpError(400, 'رمز عبور جدید باید حداقل ۸ کاراکتر باشد.');
      if (cleanEmail(newPass) === targetEmail) throw new HttpError(400, 'رمز عبور مدیر نمی‌تواند برابر با ایمیل باشد.');
      const passHash = await hashPassword(newPass, env);
      const existingAdmin = await env.DB.prepare('SELECT id, name FROM users WHERE email=?').bind(targetEmail).first();
      let adminId = existingAdmin?.id;
      const primaryAdm = await getResolvedPrimaryAdminEmail(env, true);
      if (!adminId) {
        if (targetEmail === primaryAdm) {
          const rootOwner = await env.DB.prepare("SELECT email FROM users WHERE id='admin_root' LIMIT 1").first();
          adminId = (!rootOwner || cleanEmail(rootOwner.email) === targetEmail) ? 'admin_root' : rand(12);
        } else {
          adminId = rand(12);
        }
      }
      const adminName = existingAdmin?.name || user.name || (targetEmail === primaryAdm ? 'مدیر کل دارایی' : targetEmail.split('@')[0]);
      await env.DB.batch([
        env.DB.prepare('INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?) ON CONFLICT(email) DO UPDATE SET password_hash=excluded.password_hash').bind(adminId, targetEmail, adminName, passHash, nowS()),
        env.DB.prepare('DELETE FROM sessions WHERE user_id IN (?, ?)').bind(adminId, user.id || adminId)
      ]);
      for (const [k, v] of sessionUserCache) {
        const cu = v?.user || v?.val;
        if (cu?.id === adminId || cu?.id === user.id || cleanEmail(cu?.email || '') === targetEmail) {
          sessionUserCache.delete(k);
          markSessionRevoked(k);
        }
      }
      const sess = await sessionCookie(env, url, adminId, {
        email: targetEmail,
        name: adminName,
        isAdmin: true,
        isPrimaryAdmin: Boolean(user.isPrimaryAdmin),
        adminTier: user.adminTier || (user.isPrimaryAdmin ? 'primary' : 'secondary'),
        role: 'admin'
      });
      return json({ ok: true, token: sess.token }, 200, { 'set-cookie': sess.cookie });
    }

    if (p.startsWith('/api/admin/users/') && p.endsWith('/toggle') && m === 'POST') {
      if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
      const rawTarget = decodeURIComponent(p.split('/')[4] || '').trim();
      const lowerParam = rawTarget.toLowerCase();
      if (!lowerParam) throw new HttpError(400, 'شناسه کاربر نامعتبر است.');
      let targetUser = null;
      try {
        targetUser = await env.DB.prepare('SELECT id,email FROM users WHERE LOWER(id)=? OR LOWER(email)=? LIMIT 1').bind(lowerParam, lowerParam).first();
      } catch (err) {
        console.error('admin user toggle lookup D1 err:', err?.message);
        throw new HttpError(503, 'خطا در بررسی حساب کاربر در دیتابیس.');
      }
      const exactId = targetUser?.id || rawTarget;
      const canonicalIdLower = String(exactId).toLowerCase();
      const targetEmailLower = cleanEmail(targetUser?.email || '');
      const primaryAdm = await getResolvedPrimaryAdminEmail(env, true);
      const secAdmins = await getSecondaryAdmins(env, true);
      const targetIsDbSecAdmin = Boolean(secAdmins.byId.has(canonicalIdLower) || secAdmins.byId.has(lowerParam) || (targetEmailLower && secAdmins.byEmail.has(targetEmailLower)));

      if (
        (canonicalIdLower === 'admin_root' && (!targetEmailLower || targetEmailLower === primaryAdm || isEmailAdmin(env, targetEmailLower))) ||
        (primaryAdm && (targetEmailLower === primaryAdm || lowerParam === primaryAdm)) ||
        isEmailAdmin(env, lowerParam) ||
        (targetEmailLower && isEmailAdmin(env, targetEmailLower)) ||
        canonicalIdLower === String(user.id || '').toLowerCase()
      ) {
        throw new HttpError(400, 'امکان مسدودسازی حساب مدیر کل یا ادمین‌های ثابت وجود ندارد.');
      }
      if (targetIsDbSecAdmin && !user.isPrimaryAdmin) {
        throw new HttpError(403, 'فقط مدیر اصلی سیستم می‌تواند وضعیت ادمین‌های ثانویه را تغییر دهد.');
      }
      const susp = await getSuspendedUsers(env, true);
      const wasSuspended = susp.has(canonicalIdLower) || susp.has(lowerParam) || (targetEmailLower && susp.has(targetEmailLower));
      let newStatus = 'active';
      if (wasSuspended) {
        susp.delete(canonicalIdLower);
        susp.delete(lowerParam);
        if (targetEmailLower) susp.delete(targetEmailLower);
        newStatus = 'active';
      } else {
        susp.delete(lowerParam);
        if (targetEmailLower) susp.delete(targetEmailLower);
        susp.add(canonicalIdLower);
        newStatus = 'suspended';
        await env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(exactId).run();
        for (const [k, v] of sessionUserCache) {
          const cu = v?.user || v?.val;
          const cuId = String(cu?.id || '').toLowerCase();
          const cuEmail = cleanEmail(cu?.email || '');
          if (cuId === canonicalIdLower || cuId === lowerParam || (targetEmailLower && cuEmail === targetEmailLower)) {
            sessionUserCache.delete(k);
            markSessionRevoked(k);
          }
        }
      }
      inMemorySuspendedUsers = susp;
      inMemorySuspendedUsersTime = nowS();
      inMemoryAdminStats = null;
      inMemoryAdminStatsTime = 0;
      await env.DB.prepare("INSERT INTO kv(k,v,updated_at) VALUES('suspended_users',?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_at=excluded.updated_at").bind(JSON.stringify([...susp]), nowS()).run();
      return json({ ok: true, status: newStatus });
    }

    if (p === '/api/admin/broadcast' && m === 'POST') {
      const b = await readJson(req);
      const message = String(b.message || '').trim().slice(0, 500);
      const now = nowS();
      inMemoryBroadcast = { msg: message };
      inMemoryBroadcastTime = now;
      if (hasPricesKv(env)) {
        try { await env.PRICES_KV.put('broadcast:v1', JSON.stringify({ message, t: now })); } catch {}
      }
      if (env.DB) {
        try {
          await env.DB.prepare("INSERT INTO kv(k,v,updated_at) VALUES('broadcast',?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_at=excluded.updated_at").bind(JSON.stringify({ message }), now).run();
        } catch {}
      }
      try {
        if (typeof caches !== 'undefined' && caches.default) {
          await caches.default.delete('https://edge.darayi.local/api/broadcast');
        }
      } catch {}
      return json({ ok: true, message });
    }

    if (p === '/api/admin/logs' && m === 'GET') {
      return json({
        ok: true,
        logs: []
      });
    }

    if (p === '/api/admin/logs/clear' && m === 'POST') {
      return json({ ok: true });
    }

    if (p === '/api/admin/settings' && m === 'GET') {
      const st = await getAdminSettingsObj(env);
      return json({ ok: true, settings: st });
    }

    if (p === '/api/admin/settings' && m === 'POST') {
      const b = await readJson(req);
      const prev = await getAdminSettingsObj(env);
      inMemoryAdminSettings = {
        maintenance: typeof b.maintenance === 'boolean' ? b.maintenance : !!prev.maintenance,
        baseCurrency: b.baseCurrency === 'rial' ? 'rial' : 'toman',
        pollIntervalSec: Math.min(300, Math.max(5, Number(b.pollIntervalSec) || 15)),
        allowNewRegistrations: typeof b.allowNewRegistrations === 'boolean' ? b.allowNewRegistrations : prev.allowNewRegistrations !== false
      };
      inMemoryAdminSettingsTime = nowS();
      if (env.DB) {
        try {
          await env.DB.prepare("INSERT INTO kv(k,v,updated_at) VALUES('admin_settings',?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_at=excluded.updated_at").bind(JSON.stringify(inMemoryAdminSettings), nowS()).run();
        } catch {}
      }
      return json({ ok: true, settings: inMemoryAdminSettings });
    }
  }

  if (!user) throw new HttpError(401, 'برای ادامه وارد شو.');
  if (p === '/api/me' && m === 'DELETE') { await ensureNotMaintenance(user); await deleteAccount(env, user); return json({ ok: true }, 200, { 'set-cookie': `sid=; ${cookieOpts(url, 0)}` }); }
  if (p.startsWith('/api/me/alerts/') && p.endsWith('/retry') && m === 'POST') {
    await ensureNotMaintenance(user);
    await rateLimit(env, 'retry:' + user.id, 10, 900);
    const localId = p.slice('/api/me/alerts/'.length, -'/retry'.length);
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(localId)) throw new HttpError(400, 'شناسه نامعتبر است.');
    if (!env.DB) throw new HttpError(503, 'دیتابیس در دسترس نیست.');
    let targetId = user.id + ':' + localId;
    let row = await env.DB.prepare('SELECT id,user_id FROM alerts WHERE id=? AND user_id=?').bind(targetId, user.id).first();
    if (!row && await canInheritLegacyAdminRoot(env, user.id)) {
      const legacyId = 'admin_root:' + localId;
      row = await env.DB.prepare('SELECT id,user_id FROM alerts WHERE id=? AND user_id=?').bind(legacyId, 'admin_root').first();
      if (row) targetId = legacyId;
    }
    if (!row) throw new HttpError(404, 'هشدار پیدا نشد.');
    const targetOwnerId = row.user_id || user.id;
    const revBump = Date.now() * 1000 + randInt(1000);
    await env.DB.batch([
      env.DB.prepare('UPDATE alerts SET triggered_at=NULL,attempts=0 WHERE id=? AND user_id=?').bind(targetId, targetOwnerId),
      env.DB.prepare('UPDATE user_data SET updated_at=CASE WHEN updated_at>=? THEN updated_at+1 ELSE ? END WHERE user_id=?').bind(revBump, revBump, targetOwnerId)
    ]);
    try { await env.DB.prepare('DELETE FROM alert_delivery WHERE alert_id=?').bind(targetId).run(); } catch {}
    try { await env.DB.prepare('INSERT INTO alert_state(alert_id,version) VALUES(?,?) ON CONFLICT(alert_id) DO UPDATE SET version=excluded.version').bind(targetId, rand(16)).run(); } catch {}
    userDataCache.delete(user.id);
    if (targetOwnerId !== user.id) userDataCache.delete(targetOwnerId);
    hasActiveAlertsCache = true;
    hasActiveAlertsCacheTime = nowS();
    return json({ ok: true });
  }
  if (p === '/api/me/data' && m === 'GET') {
    const forceDb = url.searchParams.get('fresh') === '1';
    const clientRevParam = url.searchParams.get('rev');
    const res = await loadData(env, user.id, forceDb);
    if (clientRevParam !== null && res.exists && Number(res.updatedAt) > 0 && String(res.updatedAt) === String(clientRevParam)) {
      return json({ ok: true, status: 'unchanged', unchanged: true, exists: true, updatedAt: res.updatedAt });
    }
    return json(res);
  }
  if (p === '/api/me/data' && m === 'PUT') { await ensureNotMaintenance(user); await rateLimit(env, 'put:' + user.id, 120, 60); return json(await saveData(env, user.id, await readJson(req))); }
  throw new HttpError(404, 'Not found');
}

// آیکون‌های استاندارد PWA
const ICON192 = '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';
const ICON512 = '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';
const ICONM = 'iVBORw0KGgoAAAANSUhEUgAAAgAAAAIACAYAAAD0eNT6AAAACXBIWXMAAAsTAAALEwEAmpwYAAAgAElEQVR4nOxdB5hU1dle6vbee6eD2BAVKxpFsccSS+waIzH2EmNQo9h/NfZeYkyiscSuKCCC0lSsoKDYkKawsHun777/833nnHvvzM4SlJV7Yb/7POeZsrO7M2fec973fDXFslogQ+ZAMCAYEAwIBgQDLT1qDlK8fgMyZA4EA4IBwYBgQDDQIgJAQCAbgWBAMCAYEAwIBlrEAiAgkI1AMCAYEAwIBgQDLeICEBDIRiAYEAwIBgQDgoEWiQEQEMhGIBgQDAgGBAOCgRYJAhQQyEYgGBAMCAYEA4KBFskCEBDIRiAYEAwIBgQDgoEWSQMUEMhGIBgQDAgGBAOWzIHUARAQyEYgGBAMCAYEA1YPnAMpBOSDL0GGzIFgQDAgGBAMWCIABASyEQgGBAOCAcGAYMASC4CAQDYCwYBgQDAgGBAMWOICEBDIRiAYEAwIBgQDggFLYgAEBLIRCAYEA4IBwYBgwJIgQAGBbASCAcGAYEAwIBiwJAtAQCAbgWBAMCAYEAwIBixJAxQQyEYgGBAMCAYEAy09fg6kDoCAoMcvAsGAYEAwIBiweuAciADwwZcgQ+ZAMCAYEAwIBiwRAAIC2QgEA4IBwYBgQDBgiQVAQCAbgWBAMCAYEAwIBixxAQgIZCMQDAgGBAOCAcGAJTEAAgLZCAQDggHBgGBAMGBJEKCAQDYCwYBgQDAgGBAMWJIFICCQjUAwIBgQDAgGBAOWpAEKCGQjEAwIBgQDgoGWHj8HUgdAQNDjF4FgQDAgGBAMWD1wDkQA+OBLkCFzIBgQDAgGBAOWCAABgWwEggHBgGBAMCAYsMQCICCQjUAwIBgQDAgGBAOWuAAEBLIRCAYEA4IBwYBgQGIABASyEQgGBAOCAcGAYAASBCggkI1AMCAYEAwIBgQDkCwAAYFsBIIBwYBgQDAgGICkAQoIZCMQDAgGBAOCAUvmQOoACAhkIxAMCAYEA4IBq+fNgQgAH3wJMmQOBAOCAcGAYMASASAgkI1AMCAYEAwIBgQDllgABASyEQgGBAOCAcGAYMASF4CAQDYCwYBgQDAgGBAMWBIDICCQjUAwIBgQDAgGBAOWBAEKCGQjEAwIBgQDggHBgCVZAAIC2QgEA4IBwYBgQDBgSRqggEA2AsGAYEAwIBho6fFzIHUABAQ9fhEIBgQDggHBgNUD50AEgA++BBkyB4IBwYBgQDBgiQAQEMhGIBgQDAgGBAOCAbEACAhkIxAMCAYEA4IBwQDEBSAgkI1AMCAYEAwIBgQDkBgAAYFsBIIBwYBgQDAgGECPDgJMkYsvAL0A9AXQD0CfxGnRPytaEwzWh8MYFoxG9wpGIqcHw9FJgVD0vkA48nQwFJ0eDEcXBMORb4PhyKpAKLIuEIoEQpEYZMgcCAb8iQFao7RWac2qtRv9NBiKvklrmta2FQ5PikRipwWD0b1aw+FhAOpoL6A9Ick+0UfvIbRf9JLtVV1bFGd6/QZEAHQr6ffWi9ZerHR/RVtbWSAQ2CUcjh0diMT+bIUijwXD0bnBUPTH9nZ0ujoA0NPRdiAS60A42m4Przc4GTIHgoGuMeBeq7R2aQ236zWdeMXagWA4+kMwHJ1DewLtDYFA+OhAJDKmtbW1NHEf0XtL754uBiwfcJ0IgB5uAXARftwipdu1360ttKzQgcFw9PJgJPZkMBJ7LxCKtCZuABG1AbQHw9FoMByN6ftmdLiHbLpCvIKBzQcDies3YW3H9Jpvpz0g8QqSBSEUfS8YjjwZCEUmhkLR8QAK3HtMV3tQT7gsHxC3CIAeKgC0Cu9k1g8EArVWMHJaIBx5KhiOfhUIRS33oo7GOqAXfdgsfiF37zdqGTIHPhAJ7e69gfaKOEEQjlqBcHSJFQq/HAhFLgiFQoM3dF/aEi/LB8QtAqBnCQDj07f9dACyQsCgtmD4lGAo/E4wHI1EYu32yo22dySe7uUUL2QjgkMwsKHCwLYS0F7i7CssCCKBUHh2KBI5OxwODwWQ6dqX4vapLfGyfEDcIgB6iADQJrbe+n6vtaHQgGAwMsEKhV+lBUqLktYn+fv04rVN+LLZCeEJBgQD3WQp4H2FHodjHbznaHdBNBCOvGwFIxNWt7aOeEJbAdz71pZ2WT4gbhEAW7AASPSrfd7xeWpbW2h8IBJ9IBiJfmVi9fTilNO9bPJC9IIBL9wHMbpvYgxD0dj3VijycDQaHQegv2tH6zVx4pYjBiwfELcIgC1QACSq5o7PO1IDgfDxwXB0djAUCfJpX5n2o3rIKV82fiF/wYDXcQTRQCgajdHmpGIGApxZYEXOXLZsme0eIOvAlmAVsHxA3CIAtiABoIm/H5Svv9cPllUVCkXOC4YjX0UoV4ci9mPtTPyhiFLdMmQOBAOCAX9hQMUNmD1LpRlGvgqFYhcDqGSrJtBrnqotsNkKAcsHxC0CYAsRAO5TfyCAmkAgdHE4GvueFxDAPjfx6Xu9scmQORAM/ESrAO9dtIexeyASWxoIhS4OBoMNifve5nZZPiBuEQCbsQDQ+bM86DEV6mkLRC4LR2OfqpS99vZASAL5hHSEdAQDm78YoL0sonMLw9HYZ22hyKWtrShJthduDpflA+IWAbCZCoCEqP7egXDsuEA4srC9HVSUryMQjnDqjdcLV4bMgWBAMNCNQoCyCCIUMNje3t4ejMQWBoPhk554YvPLGrB8QNwiADZDATBV58dSwYxAADtZ4dhkk04TisTIfyYR/bLpCvEKBrZMDDiZA5w6QHufFYy+HQhEdjHkP3XqVN/XEPCatEUAdDEJKT69TB1tut/a2loSCIX+FmtvD2nil1K7Xm9MMmQOBAObFAM6g4mPP7H29mBbMHxrG9rKaY984okn4vqZ+O2yfEDcYgHYTASAG8itrYHDgxHl56eI2YCk8QnxCPEIBnowBtQeGGWLQDgaXdgWCP822d7pp8vyAXGLAPC5ADCd+ej+8tbWUuq2FY7EwpQqSz11JYff+81HhsyBYMA3gYKxWDs6wtFYO+2VZCnV+6jvagdYPiBuEQA+FgBU8GKiBm0wGNzTCkYWcC5/tCNG5O/1gpMhcyAYEAz4DQOBcDQWjrazNSAQjnzZFgrtl3iY8sNl+YC4RQD4VACYkpfUrKc1GL0qEo1xLw3J5fd+g5EhcyAY8DcG2DIajnJNwXAk2tFqBa9ZppsN+cUSYPmAuEUA+EwAuAP9gsFgYyAYeUmC/LzfUGTIHAgGNu8gwWA48tLa0NqBep/1PEDQ8gFxiwDwkQDQ5M/qtLU1unsgHF2syT8ivn7vNxMZMgeCgc0PA2rv5NoB5B5Y0toaHZusWdqmviwfELcIAJ8IAHcBi3VW8PRIJMpNe4Jhzuv3fBHJkDkQDAgGNl8MRLnjKZkCKHFqnRU8LXHf3dSX5QPiFgHgAwFgTv7z5s3rFwxHLyeQksM/EIpIlz7PNw4ZMgeCgS0FA7SncjAVqHhQeNLSpUszzB68qfd9ywfELQLAYwFg1GdLS0tBIBJ5kEr5hiJSv9/rjUKGzIFgYMvEgHanxjq4gmDo8Ra0FLj34k11WT4gbhEAHgoAE+wHoMgKRKboJhfi7/fBJiFD5kAwsGWLgHAkpuMCYq+vw7oi2otNT4FNcVk+IG4RAB4JAKM2LQuV4WhshsvfL2Z/H2wQMmQOBAM9od2w6icQCkdnBQKBGvfe/Etflg+IWwSABwLAACwYRGMwEntXkX+0nZpceL0oZMgcCAYEAz0HA6rNMFsCQpEPgsFgk3uP/iUvywfELQJgEwsAO8cfqLNCkY81+UtVP883AhkyB4KBnooB2oNZBESiHweBevde/Utdlg+IWwTAJhQARlW2tbWVhaOxuZr8o16DX4bMgWBAMNDTMUDl1WlPjsba37Usq8J0FPyl+MDyAXGLANhEAsAp8NNaGgpH39Ymp3avQS9D5kAwIBgQDNgigN0BoXBsZmsrSn5Jd4DlA+IWAbAJBMDEiRN1Xf/VuYFQ5HVdkapdAv5k45WNVzAgGPBbYKCOCQhHXluzZk3eLyUCLB8QtwiAX1gAmAITHR0dqVYo8ndd2ld8/j5Y7DJkDgQDgoHkGFAxAcFQ5FEA/dx7eXddlg+IWwTALy8AVLpfMHq1Jv+onPxl0xHiEQwIBnxeJyAai6qKgdFJei8XAWAlFw1blprpPvLnABIrGPwd16COtUuevw8WtwyZA8GAYGBDRADt2bR3twXDp7r39O64LB9wnVgAfiEBYAf9BaN7BEPRIHmV5OQvm44Qj2BAMLD5YID2bNq7A6FIuDXodBHsDo6wfEDcIgB+AQFgABIKoTkUji7SviQp8uODBS1D5kAwIBj4iSKAgwLDkdjnwSAauksEWD4gbhEA3SwAjJ9o6VJkBELhlyXXXzYbIRzBgGBgM8dAOMrxAIFQ5OUVK1Zk0R4/ceLGiQDLB8QtAqD7BYAO+mu/ypB/MBz1HsAyZA4EA4IBwcDPwgDt4eFoOzcPag1G/+re63/u5TVpiwDoYhI29vTfFgqNC0ViZPKnnFIx/cumI8QjGBAMbOYY0Hs5jfa2tuiv3Hv+z7m8Jm0RAN0rAHqZSn8B4/cX8vd80cqQORAMCAa6UwTovX1ha2srVwr8uZfXpC0CoBsFgN3hL6KK/XB3P1l4svkKBgQDgoEtMigwGIk+4t77f+rlNWmLAOgmATBPV4oKBGJHR2Pt3NxHTv/eL1QZMgeCAcHALyAA2K0bbW8PB8LhI2nvB9BXBMAWMn7KF2nU34+BQHWsvf1Dae8rG46QjmBAMNAz2gdHY7EPv/vxx2o3F2zo5TXPiQVgIwWAOwAkEAzfosk/4jU4ZcgcCAYEA4KBX1wEcFZAMBz+PxcpbHBQoNekLQKgmwTAugB2JbeQ7iQlUf+y+crmKxgQDGzhGDD7fTAcRSAQ2TnxUCgCoGe4AHqFwrE3JfDP+wUpQ+ZAMCAY2MQigAMCQ5HY66btuwiAHiAAjL8nEI4d397BAJAhcyAYEAwIBnogBto7gGAweKKbG8QCsIUKAGPmaWlpKQiGowvk9O/9ApQhcyAYEAx4aQUIBCML1qxZk7ehroAtijN7mADQaX+Rvwj5y6YjxCMYEAz0bAwEHVfAn9wcIQJgCxMAxrzT0tLSGI62L5S0P+8XnwyZA8GAYMAPaYHhaOzTYDBYtyGugC2KM3uaAIhEYhdJ2p9sOkI8ggHBgGAg5EoLDIUiF4kA2AIFgPHrrA4EaoLh6PIYBX5IyV/ZAGUDFAwIBno8BoLhaLvihMhSKgzn5gyxAGwhFgA+/cdwvpj+ZcHLpi8YEAwIBkJJXAGRWMfZIgC2QAGwbBkyg+HI10rpCfhlAxQMCAYEA4KBmBEAHcQNoXB0CYCM9XHJFsWZW7oAML5/Kxj5HcV7CuBl0xMMCAYEA4KBUJI54ANiMHba+mIBvOY5EQAbKADIj2N8OcFQdLak/smil41fMCAYEAysLyUwGI7OTuQPEQCboQVg6lTV6tEKhQ4MR9st+nql5r8sfiEAwYBgQDAQ6iwAOogjwtH2trZQaLzikKmd2gV7zXNiAdhwCwB/eYFI9AGt7KKy8GXhCwYEA4IBwUAouRUgqgoDtT/g5hARAJuZBQBAH7oNhzEsFIl91aEEQLssfFn4ggHBgGBAMBDqwg1AXBGKRJe0hsND3VwiFoDNUABYwcgEpeiiEVn0sugFA4IBwYBgYEMKA1nByJkiADZDAWACN1asWJEVisRe5oYPoUhMFr4sfMGAYEAwIBjYEDdAMBx7YdmyZZluTpEYgM1DAHD6RjgcHhoIRdopuEOC/2TRy8YvGBAMCAY2oD9AhxqRdpcbwE4J3KI4c0sUAPYXFQqdo0//4vuXhS+bv2BAMCAY+ElNgoKRyASxAGymMQDBUHSODv7rEODL5icYEAwIBgQDGygAOjR3vJ1YEGiL4swtTQAYXw2ARgrmiMQ6ZNHLohcMCAYEA4KBn4SBSKwDgXAk0tLS0uDmFq95TgTA+gUAq7VgMHKmkL9serLpCQYEA4KBn4uBSKwDwWDkd25u8Zq0RQCsXwBw+l8gHHleF/8R879sAEICggHBgGDgJ2EgGI6SF4AEwLNxqeU+IO7uGlvUh3GZ//MjsfYvpPa/bHqy6QkGBAOCgY3pDRCJtS9evXp1rnEDeM1zIgC6mARTtzkUjR4YDEel9r8sfNn8BQOCAcHARvUGCIajraFodD9jBfCatEUAdG0B6McmmnD0Cjn9y8YnG59gQDAgGOgOK0AgFPmLFgD9vCZtEQBdCwD20QTDsSel+Y8sfNn8BQOCAcFAN1UFfEIsAD4fKkDDqghGou9rASDlf2UDEBIQDAgGBAMbWRAo+m5bW1uZBAH6XACsCwR2CYai6zh9Q7r/ycYnG59gQDAgGNgIF0CkvQPBUHTtukBgjAgAnwuAQDh8tJj/ZcHLpi8YEAwIBrrTDRAIh48WAeB3ARCKXaYFgLT/lQ1ASEAwIBgQDGykAIhwe+BAJHapCAAfj3nz0C8YivxDLACy6cmmJxgQDAgGutMCEIxEHwWm9t2iDs1ev4HuHOvWrSsKhWNz6MsKSQCgbICyAQoGBAOCge4KBAzHZq1di0KveU4EQBeTEAwG64Ph6A86AFBKAMvmJ5ufYEAwIBjonoJAocjKYDBY5zVpiwDoYhJaW8PDpQCQbHiy4QkGBAOCge7OBmgH0BoOD/OatEUAdDEJ0Sj20lWbJP9fNgAhAcGAYEAw0D0CIBRRboAgxnpN2iIAupqEYPB0KQAkm55seoIBwYBgoJstADHilrZw7BSvSVsEQFeTEA5PEheALHzZ/AUDggHBQHe7AADACkev8pq0RQB0MQmBQOR+EQCy8GXzFwwIBgQDv4QACEWi93hN2iIAupiEYCTyTIcqAiQZALIBCAkIBgQDgoFuFQCBcOQpr0lbBEBXkxCKzqBvSQSAbHyy8QkGBAOCgW60AHRobpnmNWmLAOjKBRCOLuB8TbEAyOYnm59gQDAgGOhGARBtJwtA9BOvSVsEQFcugHBkqRQBkkUvG79gQDAgGOjmGIAOxS2Rb70mbREAXQqA6Cr6kmTxy+IXDAgGBAOCge7EQIS4JRxZ4TVpiwDoSgCEImspVkMWvix8wYBgQDAgGOhODISj7QiGoi1ek7YIgC4mIRCKhEQAyKKXjV8wIBgQDHQ3BsLRduKYoNekLQKgaxdAuyx8WfiCAcGAYEAw8EtgIBiOtntN2iIAupgEWfSy6AUDggHBgGDgl8SA5QPi7q6R4vUb6M4hC18WvmBAMCAYEAyIAGgRASAbgWwEggHBgGBAMCAWgBaxAMhGIBuBYEAwIBgQDIgLoEVcALIRyEYgGBAMCAYEAyGJAfDehy8xALIQZTMWDAgGBAN+xoDlA67rriFBgD4AlAyZA8GAYEAwsHlgwPIBcYsAkCwAzxeCDJkDwYBgoKdhwPIBcYsAEAHg+UKQIXMgGBAM9DQMWD4gbhEAIgA8XwgyZA4EA4KBnoYBywfELQJABIDnC0GGzIFgQDDQ0zBg+YC4RQCIAPB8IciQORAMCAZ6GgYsHxC3CAARAJ4vBBkyB4IBwUBPw4DlA+IWASACwPOFIEPmQDAgGOhpGLB8QNwiAEQAeL4QZMgcCAYEAz0NA5YPiFsEgAgAzxeCDJkDwYBgoKdhwPIBcYsAEAHg+UKQIXMgGBAM9DQMWD4gbhEAIgA8XwgyZA4EA4KBnoYBywfELQJABIDnC0GGzIFgQDDQ0zDgNWmLAOhiErwGhgyZA8GAYEAwsGVjwPIBcYsFQASA5wtBhsyBYEAw0NMwYPmAuEUAiADwfCHIkDkQDAgGehoGLB8QtwgAEQCeLwQZMgeCAcFAT8OA5QPiFgEgAsDzhSBD5kAwIBjoaRiwfEDcIgBEAHi+EGTIHAgGBAM9DQOWD4hbBIAIAM8XggyZA8GAYKCnYcDyAXGLABAB4PlCkCFzIBgQDPQ0DFg+IG4RACIAPF8IMmQOBAOCgZ6GAcsHxC0CQASA5wtBhsyBYEAw0NMwYPmAuEUAiADwfCHIkDkQDAgGehoGLB8QtwgAEQCeLwQZMgeCAcFAT8OA5QPiFgEgAsDzhSBD5kAwIBjoaRiwfEDcIgBEAHi+EGTIHAgGBAM9DQOWD4hbBIAIAM8XggyZA8GAYKCnYcDyAXGLABAB4PlCkCFzIBgQDPQ0DHhN2iIAupgEr4EhQ+ZAMCAYEAxs2RiwfEDcYgEQAeD5QpAhcyAYEAz0NAxYPiBuEQAiADxfCDJkDgQDgoGehgHLB8QtAkAEgOcLQYbMgWBAMNDTMGD5gLhFAIgA8HwhyPDPHATDUXuYx4FQBEEeUQTCEQToNhRZzzCviyCob2kk+/syZA56KgYsHxC3CAARAJ4vBBmblti7Guq17QhH2xGJtTNpR9vb0QEg1gHE9G07/vfg1+uhHnfACkX4b5vxv96X+bngQ9bIlogBywfELQJABIDnC0HGL0fs5nWRWAePDmLzJBcRdEtrG77+dhne//BTvD71LbzwyuuYPnM2ps+chSlvzsTkqdMx+Y3peHXyNLzy2hS8+OobePHlyfZ44ZU38PJrU/Dq5Kl47Y3pmDxlOt6YNgNvzngHM2fNxYuvvM6vmT1vPhZ9+TV+XLMW4XaSB50vep/R9g4eRiy4P29Xn12wJOtpc8GA5QPiFgEgAsDzhSBj48iefhaOxBCNKbJs1yRvTuP0mkVffIXXp87AM8+9jMf//TQe/vu/cN9Df8ed9zyAO+95ENff/Dece9GlOOb4UzHuwF9jl7HjMHLUGDQOGom65mGobRyKitqBKKttRmllA4or6lFQXoOC4ioUlKhRWFqN4oo6FFU2oKymGRW1A1DdMBi1zcPQMHAEhm+zI3bYZSzGjjsIhx31W0w4+0Jcde0NuO2ue3Hn3ffjznsfwAOP/AOPPf4knnzmeTz/0mS8/+EnLEyMJYHFAaCtFMnFgYgCWVObw55i+YC4RQCIAPB8IcjYcMK3TegxRXyRaAeTvxUM4/MvvsKzz7+CB//+T9xy29244urrcNkVk3DuBZfikCOOxVbb7YTC8nqk55WhX0YB+qRmo09/PVKz0TcjD2nZRcgqKENOcTnySyqRX1KN/FIaNSgsq0FheS2KymuZ6Esq61BSVY/iSjWI+On5wopa9dqyGhSUViOvtEr/rSrkFlUiM78UablF6JeRr99DJvr0zURvuk3NQWp2MXKKqtA4eCvsvf+BOGPCObj0L3/F5Vdeg+v+7zbcff8j+NeTz+L9Dz7GurYAf34aMbIYxKDmpAthIFiT9eYXDFg+IG4RACIAPF8IMpITFZFYtB1MaqFwjAPrWta1Yc3aNixcvAQPPvxPnHPhn3H8yWfgiKNPwJ77jEfDoBFIyy1FSr8spKSkIiWlP1J6paNvRj6yC8tQUE6k3YDymkZU1DahvJZO6k36fiPKaptQVqNHdSNKq5pQSrc1TWrQ/epG9TN+voFvS6rocRNK+PkG/h+lVc5tGY1K+j16vRrl1fR/Gvm98P+ublK/U1nH4iG7qAz9MvP5/aek9EZKSh+k9OqPvmn5qKwbiNG7jsWhhx+NY44/BaeccRYuu+IaPPfia/h+xQ9Y2xpAWyCIda0WzyXNI1kMkgkrwZ+sQREALRslBlK8ViDdOWRDkA1hU2DARNiraPkoE5QxdbcFwlj5YwuWLl+BDz9ZgLvuewQnnXEW9jngUOyy1zhsP2YPlNcOQO9+OYroe6WhT0YusgsrUFhRx0ROJFlZPxAVdFs3QJG7Jm8mWx6ayJnsFXkTCfN9fky35rkGlPDPG13k7vq5/t0S+3WOAFCjXhO885gsCHxb2dBpsHCoUSJFCZVmlFU1oqisFtlF5eiTkYeUXv2UMEhJRZ+0PNQ1DcVOu+2FPfbeH+MPOQrnXHAppkybgW+WLsOylT+iLRCyXSMkCkhkub8DEQSy9sUC0CICQESAbAS/FOmTuZ4GEb47CG/Fyh+x8PPFePf9D3HXfQ9h/8N+gyEjd0DzkJF8su6fU4Q+6blISc1B/+wCNstX1A1AbdNg1DQNQVUDkb0iy/IaGgmneZv4nVO8fZLvNJyTuhEHfMqnWyMKDMnrx0z8CSd/8xyTOj1XSaRP9zXpm/tmVMY/X1ptRIJLSFQ38Pumz1dVNwCVDYN4Hkqq6ti90Kt/FlL6ZrAVJDO/HLVNQ9A8ZBtstd0YnHPBJZg2fSY+/HgBu0zIUuD+DkgI0HdjBIHsA7IPiAugRSwAshHIRrBxpK+IhdLsDO2TqZoi5Ce/MRUPPvwPHPTrYzjgjsgvv6wGabklSM0qRGZuKfvimfDqB6G6cTCTXlntACZ6m+R5GFJvsgk/nvQ3LwFA9ym+oMQ1ivXr+HmKQXD9LZoDshSQEKJARHIlZOQUo296Hvqm5yI9u5DjEei9DRk5GudfdBmee+Flzm5Y+PkXiMba7SwEI9ZMDQMZMgcSA9AiLgDZCGQj2FDip0Gm5g6df/flN0vxj38/hVtvvwe/Oe5klNcNRFZBOdJzipGRV8Im/NziSg62Kyczfv0AjqanoUz42oxfo/3yhsT5lG/M+koImOd4aHHAr69JRv7kf3cTuxEBLveAIXtD+Oz7d16v7hsxQELBbf7XgoCJup4zCZQYcJ3uK9XzDtnr+y4XQZwY0KLBBCEqUUDBie77JAroM6t5K6LYgoIyZOaXICO3BP0z8tE/swA5RdXYfe/9cfX1N+H+h/+O6TNmc/EjZRlA3Pcp61/Wf3dgwPKBu1uCACUGQDa0bjLtq0GR+e0ckU4p7kQei5d8jTvvewiXXTkJBx9xDJ/ue6flISOvFEUVRFRk0m5Svvp6GorwSQAwifNwmfTjSF0H5zGpawuAuZ9w2lfCIN7vrwL9XGLA5fsnf3u8NcDt73fEgrIMuE/8JpZAiQDbCtApJiDRQlCf/HGiKOBTv3kuiYWAb+ucW57jer6ln6vgRVLmiTsAACAASURBVPX56PkCna1AAiwlNZuzEwYP3w6/P+tcTLr+Zkx5cwZ/t/RdJgsmFEEge0hIBID3KkSCAGUhburNOKAD+eg+EQRV0KNAsy+//hY33XIHjj/599hlz3Gc/tY7LQfpeSVMWuV1A1CuA/TIf01mawrqMyfVeLO+InMlAJo7iYA4c7/t708mANTfdQf/mUj/eAGg/ezuIMAEAeB2A9j33SSfRAA4rgEV+Kceu0jeZcpnS4AdNFjfpQAoXq8A0EOnLNKtshbo5+hxhfPZlJCpR1EFxRKUIKV/Bn9nTYNH4IjfHIdLLvsrZs2bj5Z1FhM/OQtMxUSJGZC9RywAPiBvyQKQhbgpI/i5uh6AdVYQ3y1bgWeeewlHH38att9xNzbn90rNRnpOERNsdcMgHZU/gIc61Ts+fEPwdBsXwGcIn2+bkzwXbxFwk739M33q5ZNvghVAiYUk/n9bAHS+Len02sTsgM6nfUcg6Mh/Q+6JlgDOAFBkH+8ScASA+T0mdDt2wHEFcI0ClxXALQicv6VFAQsD/VrzfzmeQH2ejNxipPROR++0XAwYMhL77n8QrrrmRny8YBFWt7Ty908uHtP3QKwCsgeFxAWw+Q4x6ckCTk76jtmXTPx0rVy1msvcXnjpFdhm+zGorG1Gn/R8pGYWoKS6CTVNQzlojwifovP5BO/Otefn3GTf7BIG5mfu+539+nG3bkuA9vmbPH77ZyZGwC0OEgIE44g9aYBggsXAZSVQLgA14s3/Ok4gwSXQ2eyvyD1peqBtJdDEb4sIRwC4YwLs57QboMS+JQuAjhOoSBADFS4LQWUdzw99f/T/0rIo9TANaTmFGDBgMI485kQ899JrWLR4Cbt+6KLUQnEPyB4SkhgA78lcBIAsxO7y79N9lT/egY8/+Qz/evJpHHz4MSivbEJadjH6pOUgp6gCVQ2DUd00VJn0uZCOInomdUP4OrfdiAJO26NiPDrvnUSCsQQ4YkD9bnl1syqi47IG2CZ/fcrnYQIG7UBB59YEA8YV9XG91hEFSTICbJO/KfqTYCGI8/srQRBXG8AVHBgnCHQQoDH/u4MA7efjsghMVgBZAuKFQHwgoHPfHR9gfqbEgYoVMELA7Uogl0BRRS0PmjMSA1TVsG//TKT0y0R+YSmGjtgO195wK96ZM4+LD9FF1iEpOCT7T0iCAL0ndbEAyEL8yf597dulEx2d9yPRGObN/wi33H4Ptt5hN6TlFCM1uwiZeaVMfHUDh6GqaYgi/moXwdv+fZW2Z5638/W5Cp8x/zu/k8wawORvnnOb/RNGpzRA2yLgBAo6p36XgIhzCSSzCCRYA/RjUwHQCSJ0xwy4AwYTCgbZsQCuVME4q4BjDbDdBu6UQVfgYHEya0CCZSDenRDvEjDWAFscaEHAP9fWACqDTIPeY2X9IP6/mXmUZpjDArCiphlnn3cx/vvCq1jxw2otBJRFQNIJZQ8KSRaA9wQvLgBZiBtC/ob4qaTs5DfexPmX/AWDt9oBfdPzuV5+YVkdnwbJzE++fYfYBzi3NoHTc5TKp0ndJQDYJcAnfiUGVDxAomsgyfNM5vGvY9KOcwk46YHxQYPulMJEV4Ah98RYARU5T2V9E4VASZIsgaQxAJ1qBrhjAFyETtaAuPoACS4AOzbAiQOwLQEsBlx1AmwBkOD/N5kBdkCgSxzYgYMJMQQkELSLgCwDlLqovscmtgpk5BShV980jhs4+Ne/waP/+DcXeDIBohIjIHtPSNIA/T0kBqBn+/iNqZ8265defQO/Pfl0Pu1RIFhWXilKKho4ep+K8pTXEvGbcrVONL8if0X4cZYAc8KPM+sbUeBYARw3geMCMM/HBwgmCADbHaBP9ybwz67n79QQcFsG3C6CuIyALosEdU4PtEsDx0X+x5cUtsneiIYEMeB2ByTLAugcPOh6bIQAiQJjFXCJgPggwfhYAHXCd4mBuPRBdzaBeUzNj+JjBozIKaBSxYUV3LcgPSsfv9r/EFz/f7fh6+++V5YkbRGQYMGePSwfcF13DekF4ANAydgY8ifiV0FcwVAYr74xHb89+QzUDxiBXum5yCup0Tn6VFefSN+QuyZ7rlXv3E86dAyA4xYwQYGOVYDvG9LXgsAOFnQ/7/5ZYmBg4qnfZdI3j01sgSkZzOLDFY9Apmx6jm8T3RZdfDbHnWHec4JYsbMRnGyFxJ4EySsJuusDuCoFuosEJcQFxNcOSKgc6MoMiHcPuNIENdG7XQVxYsAWCK4sAm0VsMVKZT3yi6vQq286Bw2O2XMf3PfQY1j14xptEXBiBGTt9rz9y/IBcYsAEAtAjx7GJEsns0AojFlz3sOpE85BTeMQpOVQCd4a7mlPgX3UUIdKzHJlPq65P2A9AiBBDDA56tS/BAFggv/iAgRdGQDmZ7aFwEXWcXUBdEc++7FuoKPerxrmPbj/HlkAzGmcC+OU1iCvpJK7B2bmlSAjrxhpOUVIzS7kQW2DqRFP7/Rc9ErL4VTHPuk5nDNPvQq47G5mAfpnFyItqwDpuUU8qE4/BUkWlFZxy2BjsucKgDqOgN0L2qqQmA7pDjDk3zVk6xYKLteATfZuYRAnADrHB8TdGquAK1bArimQIADIGuBYBFS7ZAoapDmlz1BYVsVzk1dShTF77ItH/v4vrG5Zx4IzFFHxASIEvN8PRAC0iAXAa2DI2DRzQHXeY+3Kzz/v/Q8x4dwL2dSfllfCjXboflXDIC7Xy4V7DKnTfZ3WlygCuhIA6gT/P4IAbeKPTwG0Tf+uU39chUCufa8IXlkoDNk3o7SmWafT1aO4vJ4JiIiYgheJyIm0e6Vlo3dGPnqn5aNfViG/hlwczYO3xohtd8RW24/BdjvujtG77qU67e2zP/bc5wDsvf+hGHfAERh/yJEYd8Cvse/4QzF23wOx56/GY5ex+2L0rntj1E57YOR2u2D4tjthwPBtUVE/mAVGWnYJUtLy0Cs1F73TnfdBVfjSc4u5219+WTWXRC4yREzFiXRsgxNb4Uo3TAzySyYAkgQD2mmCrhgAtwBw6gfEpwfGnfzjBIDJHHDEgKpA2ICconLuSZCZW4LxBx+B5158lTs/0iUioGftfZYPTu5iARALQI8bxuxK1xdffYMbbrkDg7Yahb6Z+Uw47N+nDnO1A3kY8rdP0vpkTc8b4lWPXUGA2lLQ2USuYgOcx/EmdtsiYEzpdkaAEwTIRG8IX/+MyCe/tBp5xZXIKSxHRn4p0rILmVCJ7OnknlVQgfqBIzB6t1/hwF8fjeNPORNnnnUBBzdOvOpaXHnVdbj6mv/D3+68D4/8/d949rlX8Pq0tzDlzZmYMWsu5rz7Ad6b/xEWfL4Yny9ewn0Nvlu6HMtXrMK3S5ezj3vRl19jwedf4MOPF2Luex/inTnvYcr0tzF52gy88PLreOyf/8Gd9z6E6268HZdfdT2uvPo6/PmKq/GHcy/Eyaf/AUcccwLX5B8wbFvkFlehX2YBfy+9U3NYsNDnIIsE1fPPLSxnsVJUXsfkyhYDVwyD2xWgggSTnfgNycdnAcSJADszwO0ecLsDHJEQ5yKodESAEQQUP8KugZJK9E3NQU5hFX434VyeW5MxQNUlvV4jMkQAWBIDIAthS9oInCI+QDAS46p9ZI5Nyy1lkzd12GPiN+V57ZO+IwDs07/bImB+pgVCcstAYoaAsQy4MwUcwnf86EpIUNwBtfslYUAd7qi0MGUiUD8BqmFPt1mFlcgtqWWS323v8TjulDNw8Z+vxC233YO7738IDz76Dz5xzpn3AZZ8vRSr167jeIdYzOlQuKEXV79D91ztHR0IhSJYt64N3y9fhQ8/WoBXJ0/lCPq7738Yt911Ly6/8lqccsYfsd+Bv8aQkdsjv7SW0y/TWNwUIY3cDHlFyMgv4VN2UUWNU0OBBEFcBcH4wMD4qoGu59yFgrSFwDb7J1gA4ob753HxAbVxFgEaucUVSOmficZBI3DN9Tfx51duAScgVcaWOQeWD07uYgEQC0CPGJyDHY0xaX2ycBFO/f05nKtPvm0iba7W5yrTa0SAInWnZr+b8N2P1+8KcKUEdhIARP6qRgCf/slyQO+HxEijKh1M5m3qEEim+2zyoXOnwGZUNw7F0JE74ZAjjsOll1+Ff/zrKbz02hS8Of1tfLrwc/zw42qEIyq+4adcsVgHwtwKN4TWtgDWrm1Dy9pWtKxdhzUt65is6YrG9LyGnVgKJvR2YF1rG9a0tKJl3TqsXdeK1laL/x6Vy6WKebo54gZf1KaX/v+XS77B7Dnv4uVX38DzL76Cex98DGf88QLsuOveqGkaxiKOCJbEEX235E4giwiRrbHclNWYAENXGqGdJugIgeSPnaJBDrkniALXUBaAePcAj3JlGTCxC+k5Beifno9d9tgHL7w8mTNSqOCUuAW83ztEALRIFoDXYJHx8+ZA9XSPcNQ1EdBj/3oKW48ag/TcUg5Eq2kawr5+pymPEQEJVgDb1O+yBGhTvxouUaBdARX/Uwjo5/ixOuFXNQxgIskoKENqZiHSc0rYLdE4ZCS2Gb07DjvyeHZZvPrGVLz3/odYsHARln6/guMZOp+sqSwtiZ54tuWAx0AQP/ywGt8tXYqvv/0Wn3+xBNNmzGIRcdOtd+FPl0/C6RPOx+FHn4R9xh+GsfsciD32PgC7jt0fF1x8Od6f/zFisRgTcyAURYhJvQNLly7Hvfc/inEHHo5d9twXe/7qAOw97hAcesTxOOG0P+C8SyZi0g1/42j4116fho8//QxfffMtvvluKVasWIV1ra0cl5F4kWggQky86Jk169Zh0Rdf4aNPFmLmO3Px4CP/YHfCqJ32xKDh2/H8pueWcJwBuRByi8vZHcDdFt0phEncA3Flgo0YMGmDXVkA/ufPVFVBe+hyw0VltezqIIFy7kV/xrffL+fPqHoMiDVgS9sDLR+c3MUCIBaALd7kTySx5Nul+ON5f0JRWT0y88o4h59Oi86p33XKt8nfJQpsck8iBLTZP84i4HIF8MnTfuwarr9VWF7HJNU/q5Aj3EeO2gV77nsQjjz6RFxz/S2YPnM2vv7mW6xY+QPCkUgXZN/Org3uUBiO2oRJp/FPFnyG2XPfw7TpM/DAI4/h/Esm4uBfH4tRO++JoVuPxpCtR6Nh8FZMilS6t7C8hq0OJEQ4AyBLjf5ZBcgtqUJd8whcc90tCAQCPL9kDXj2+Zew8+77oLiMTrTqtfR5yEyfkVvKWQXKZ1+PkppGzqxoHjwSQ0aOxtY77I5f7X8YTjvzbNx8xz149fWpeGfOu5j/4cdYtkKZxen/8OfTZBiM0im5szWBHq5esxZff/MdFn6+GE8/+yLO/OOF2O/AwzF6zF7sTlEBkLnIyitBcUUNZx8kBhI6JYGTpQc6VgDnvrtugLvEcKJVQLkBissdl4BdWKi6EdlFZeidls3BlBR7Qd8jCTlxCXi/p4gAaEkqGqQOgA8AJaNzJT86+b8xbQZ2Gbsf+mcV8cZc1UCn/kRzv6s1r47672QJYGIfaI9OhO8K/HMEghMUWFmv/7aO5KeTfWY+EWwJ6gduhfGH/AanTTgPt95xLwfQrfzhB7S0rEUkErWJLdbRgbDpRhiMwuJyxUroqEJG9PnV65cuX4n/PPM8/nj+nzB611+xy4D+N4mNnGJK86vg/09+c5OiR9XsCst0uVuOujcVCk2cQzOKq+uRnl/CJusrrrqe/9e06TPROHgb9M0qQEFZDSqogY47loGD8xo4YE+lGVZxpD+13aWqeel5xezTz84v4+A/Kh5E/3PYNjvi6BNOw+33PIgPP1nI/4vIMMCfU8+DLrNrBj1PzZrcdoS2Novn8vNFS/DoP57AORf+CceddBp2GDMWWfllHGhIgYX0udn/b0ocu1IGnRRARyDEBQR2GvFpgnEioFJnN7hiAzhQkMsMU0viWvRJy+Uqk9f/3+1Ys7aVsSzlhLecfc7ywcldLABiAdjiBm2SRABtVgD3PvgoR5Rn5JepJj0N2tfPAoBuOwsAN8HH+/+1MODqf26R4M4GcAsB9ftkbeBucpX1yCuuRiaZ93OKMWDYdjjh9D/gsisncXQ8RdKT+ZuC4sypnorF8GYRiqAtGEaAfegdoMZz0Rg4oNEIAkOGdH322SIce+LvkF9Ove3LuJ5BflkNn+zpfTDB1jSr4EJT4MiIIu2m4PiExIJCNSo/n1wnWYVlqG0ahsefeBqHH30CsosqUV7TyBkKdqVAV9lgU/jHpD66aypwXQVKWSRTeEUdpwDmFVexGMgqKGeXzagxY/HK5Cn8+fh7dn3uaKyD54LmheeMXD+BMNoCEZ4TFoPtyhnCQqq9HYFgCDPenotrb7wFv5twHltDyOXSN6MAWfmlyCuq4Pni9811B4xbwFQFTDjpJ4sHSBowmHjyV64AExtAIoC/I7IGFJRzkOOpZ56N5StXKfdNkESOuAS83mdEALSIBcBrEMlIUNXk728Hflzdgj+eewmfcgtLa1DbOESZ/Jn0VTW/xBN+okWgsxVApwS6YgPiiF9bAugxkT4F8hH55RUpIssurETjwK1wxoRzccdd9+PlyVOwri2gTvcdipzI3EupYFwchuMXwkrQ0IfSooCIq60twALHsgIsGEgzmJP/l199hb3HH8I59uxf1oRbWe/UCzDxB/HNgEzzIKd0sPtxXOU+uzBPM4aM3EGZ9akuvj7ts/VAl/8tS9onwFT9c0oL03Om3oESCLqBkS76QyfiqrpBeOnlyVoEOG4OymbgOWmzeE7MfJHFhHzoZh7pd8iCQCLBHVJAr589933c99DfccEll2PkqDFsEaAMi/ScYuQUVbJvvrzG5SYwgsA1nN4BCWWEkwQJuusE8GNT88AlCGjuyKKS0i8L48YfyjET9Mno84hLYPPe/ywfnNzFAiAWgC1mGH//suUr8ZvjTuZNk4iFTv2VdSbQz33yN4VzzHNdiQFD8kYUuGIF3KmAmvgr6gchr7SazeqF5fWoahyKfQ/8Ne6+72G8PWsuR7M7vnvy77ZzEJ37FG9Orca/TX5/OgE+89zLOP3Mc3DksafgN789FceddDoe+vu/sGqV7jwXieEvV16L3un5KCivQRW9X1cnQaeJkC4qlNAJ0OkIqMWAq2ug8xo1iOyJvCnivohPrI6Q4PtE6CQEXMQf1yvAiAJX10CnL0B8bwG2PNQ2IqV3KkbtuAcWLvpSiYBQGG+9PRvnXfRnHHnsSTjq2JNw9HGn4I67H+IaDxTsaC6Oqtdza5fg1XNPQsFcJBLmf/gRnnnuBfz+rAvRNHhrVbwopxAZuUWKmGsoVqIhrkeA201gdxVMcAUYQWDM/51jA2qVFcCIAG0NIKtDSq9UDBqxHV59fZqKh5Aywp7vOSIAWiQGwGsgyVBmf7rIT7zvQYejb0a+SqdrGuIi/kE22ccTv4vs3ffjrAHxsQDuAEASDmRGp9dRsR2qpkfkuv1Oe+JPE6/GzDlzsXTZcrTr6HY6eQaN356Ei8uUTT58sgAoqwCwcuUqvD//Q1xxzf9h170PQMOgrdA/swApfbOQ0j8LvdPyUFozAAceejQ++/wLfPbZYozYdgwH3ZFZPb6ToFNJMLHMbrwwSGgs5O41kCAE6Oc0J1T3391J0LYiuMz/9mnf3SDINAmKcxnQY5d1QIsBsgpQ3nxadjGeeOpZBIJBXPLnv6JpyNYcqJjSNwMpfTOR0icTJVVN2H7MWJz8u7O4k+M33y5FOBx2WQVcc66/A05nDEbYnWASJ1rXteHjTxfi9rsewK5j9+PvmeafWv9SSWMVJ6DdA7qxUJf9AtZXKyDRMlAeLwSoeBDNYe/+mahtGIzH/vkUoibwU+oFbJZ7oOWDk7tYAMQCsMWQ/6y572G7nXbn5j1k7q9uHOL4+5mgVV697f9PMmxRkDQ4MP45siqYNsDkakjPK8PArUbh0KN+yxs0RaHTCdWdymZMt3bAniYiOpUa4iehsGjxF/j3U//lHP8Bw7dDQVk9UlJzkV1QwT52rhNAg6wNxVVISUnD+IOPxMQrr2WCJpdDZe3ATmWFFZknbzVsiJ47CHZqLqS7CGqrgOMKaNABgwltg12kb3cXdHcYtAWAWxBoKwBZCIwYcAkAej2VaC4oqcaZZ5+P3/3hXGTklXFEP7sfONtCBR5SBgP1KOiXmccWoJ13H4cbb74dH3zwEUJBZRXgOABziraDCtX30aaDK8k1o1wEMSxfsRKvT30TJ58+ASNH7cxBk/0y8lBQWq07F7qCAU2sgOklkIzoXQ2E3Ld2qqDtEnBiDijGgj4TZWLcdMudOvNDBUF6vQ5lxEQAbAlDgLz5LGYOAGsH3pwxG9vuSOSfr4voqGA/J8dfB7nFBQAmMf/HiYPkIoB7BNQrcs0rqUZOcTW223kszjznQrwxdTpCoZBj4qegLfLlc8GchMAtTTYUxGcIacFni3DP/Y9gl732Q3FlI9Kp2l1OCRMJNyXSAYVOlULKLqDMgia2PlAEv51ymNAquHMLYd1oKLGjoCF5M9zEbiwDuo1wRU0Tv6diJvp4y4BN9G7Sd53q4x67LQQuIWDHDbjcAvSeiXRTc4tQRBkHHMvgWBPM75vASzLd06mdggkHb7U9Jl45CTPfnoN1loq/4Pa8keRd+YhY6bujege2KyEaxcLPv8CkG27BnvuM54yG1JwiFJRV6zbEjevJDIgPClR9DsxztQnNhIwFwGUVYPdDIzda6p+Rj0k33sIxDWYteL0eZcQ2eA685jmxAIgA2CJ8/tOmv43h2+2EtNwSPvVzOV/Xid+OcKfcf3PKZ/LXFoFOMQAJlgH9PL2eyI4D+0qqkFVYwWbmy668hmve26dFit6PqgI5XW3KblM/XVTU54b/+xt23mMcB5xxSl5pDbsbTHlid+GgxMZB5LogM3yh9k8nCgDH/J9A+l25AbQlwE34NqkT6TcMRk5hBUqrmvCXK6/DDrv+iuvaU9YAWxjs9sPxlgFF+hQXkGgJ0IRvn/wThEFce+AGO5vBBBo67YKdkr/md1TdhSaOy6B4BUo3bBy8Nc6/5HK89sY0WFbQjhFgV0AX35cqeKRSDM13/cXX3+DW2+/B+EOOQk5xFdc9oDLNRNQmeNFuJuSOB0hSSji+b4ArM8CVJmiLgOpGZOYVc6XDa264Vch/MxyWD4hbXABiAdgsB52qiT7fff8jbDt6Nz4RVTdR214idSMAXCd+TfjxFgBFrE4KXHxcgFsskEWBiI2Jv6ACo3YeywV65rz7vstM7BTi6ZpIdHCfdjJTXvq1N96K7XbaA30zC7nUL5mG2Zxdb0jfRehxbYATmgjVNXFsguohYCLqXd0IXX7/8k5iwPQeUL/jbiFsrA1Ux4BrGdQ3c72AlH7ZOH3CubACIfzziac5FoFiD4i03U2STD0AHsb9UKXdCobc3cRvtwR2WwL083YnQCVGnFbA7sBB1XDHLuyjnzcthSmqnhoJUdviqoZh3BBpxszZiJIpSbtquhRuJl4jElNVFvV3/913y3DvA4+yECCXDFkd8kor1XupMELAXUbYVSMggeyL4jIDkrgFtAiguAlqjJSaXYxb77iPLWFdWTJk+G8OLB8QtwgAEQCb38IJhpn8F3/5Ffbe/xA+ddUQ+bvM/jyY8N0uACUA7EBAlwXALQKMuZ9eRz0CKhsGsM+Vmu0M3mo0R9nPfU91b6NoMfbDuoL61idaTHraj2tauLjN7nuNZ9M01QagUzc3/tFxBaopkLuCoE7d66KTIAf21Q7gkrL5pVXaJ64yF4xwcJcnpvumqyB/Zk36RJZ02qTIdzrNZhfS+yvl0yZ34+OeBJU44fQJnJnAWQrhCHcRrB0wgk/Z9Lq0nGJOo6PHJGxoDol86W9zFgGl+tH7MB0QbYuFy+2gRYGpP5DP5Fqk4w5UJL5N+glWAudnTktgthrozAYiYHpvvfvnYPi2O+LCSy/Hgs8W29kZbMEJdf198vfN37sjBL7+7js88NBj2Hn3fZGeV8KuB0pDTQwW/F+thJPdj7cSqEHzlJpTyELhqWde4MBR6R/g/R4VEgGw+Q6vgSFj/ZsunXRW/diCI487icmfzP52Mx9N/IrQlQAwJ3n7OZcLwLxeCQcd8c/d9yjIbjBXzUvNLUZ5zUBMOOcirjVPPmDjOzabbfB/ve8IdSFU5D95ynQcdvQJyC2uRv/MQt3YR4mW+N4BXfUNcMjfsQSoZkJE2NTud+c99kVqVjEKdEyAKbjj/J0mJmNKVaSWu31Sc5HSPwcpabnon13MhJ1fWofSmmaOPahrHoYBw7ZB87BtsPs+B+D+hx7D6tVr+PNw7QUuvhPG61Om46TTJmDwVqMwZOQoNA7aiq0ypaYCYVElu2qoDC+laab0z0afjFw+MdN7J5JmAVCrChWRRcKc3CkfP7+kmjvnOV39EgIF4ywBhvi1a4DdA9pFQEF7rpgGqkbYLz0f2+64B8dgmPRBhbn1fa9OECfdN8mEn362CNfceCsGDt8OvdJyuDWzSYeMbyT0vzICTNEgp0ZA4vMkAvqm52LQiG0we9779nci+4i/91LLB1wnFgARAJvVoNN2IBjGH86+GCmpOUzcKtpfk7nt/zcnfG0F0FYBc2uTvnYFOHUCqICPahCUlk0lcstx0JHH4vkXX0NrW5tj6v8JOdjcgrijg0v6UpnfyrrB6J2eh/zSase/r6PX43oLxDUPShAFLguAOtkPREl5PWcJ3HnfQ5g5ax72+NVB6JdZiBRNQHRS7J2Rz8Tbq382VyWkEsQjtt2RG/fstd/BGHfwETjptD/gzxMn4ebb78Gj/3wSz7/8Kt586228+/6HXJt/yVff2GmKpiIdkZ8JlKMmQx9/sgAffPQJ3pk9F6+8+gYe//fTuO2uBzDxqutx5tkX4JAjjsXe+x6EXceO46I71OyoqKIefVLzkNIng5viUC+BnUchJwAAIABJREFUtJwC9E7PRa9+WahrHoqbb7sTM9+Zgx3H7IV+abk8B0ldADoeQLkDOosCbg+s3QMcJ1CtBEqvPhnIyFGV977Un5P8/huKT/quI1SikWsyRHnOqFshvZc+qdkoKKligeOUEl5/cSAnGNDtLjDuAF01sELFO6T0Tefv8atvl7KFTFwB3u9XIREA3qsTsQBsWUF/d93zMPplFqOoqgE1zUMVkbPvX5v/XfcNybsD/2yB4AoMVI8Hc+11iuQmf/zA4aNw7U23YeWqH5y0MQoEW8+JMDn5U+R4DDfcfIdqkpORz9YFep+q/a9uFmREgO2Djzf9m1r8jitAnfrpc1Q3D2FipyI5i79Ywu+XGuFQnjwVIRq10+7cYGjsuAO5gBB1y7v6+pvx3xcm4735H+Gb777n3gM//Pgj1q1r5fRFU7cg2UUkR+bv+M9KmQ30HSXv9Utm8lA4gtY2Cz/+uBqrVv2A75etwCcLPscrk6fhb3fejzPPOh/HnHA69jvoCBYGQ7beAbvuNQ6/Pfn3eP6l17jpEF1nnn0hUlL6qUyEJCIg0fyvRIEmfGM9oEBBO2hQuRpozrPzSpGSkooDDv0Nvlu6jP8fnfA3/DtXAYPmvZI14alnX8Tu+4xnIZOZW6ysHDpI0K4imOAG4FEZ3yxIPXZlBmgxYD4Pzckxx5+Kta2Wym6QeADfDssHXCcWALEAbFa5/u/O/xhNg0Yiq6BS9X/Xp/w4AeCOA0gYdkCgcQ1olwBF99c0DmUTda+MfBx42NGY/vYszv+my+Ra/y9TfxwRkMVCn4qf/u9L7OOnuu61A4drP7+rmZDpNug299sme5dFgElfmcU5HZEtCAOQnp2PtIwC3HH3g0y05hRK758qI86eNx8z3pmHL778Gm1tbQiGQknb7qqoBtVjgILiKEWRSJ16EJBZ2Yz1BckR+dmvDdOcqeh5IiQSQ13JCnrfVKyHCvwsXbYCb89+F69Pm4HPFi1GIKhT9qIx9s+/OfMdDB4xCim905g4TQyBae/rFgJuy0BifIARAY5FoJ5TPKkPQJ/+2TjvksvY4sTFm34imVLDIsKMEVJUovmscy9CXkkt1ygoqVLme8oOUDUDkqcMJloA4l+jXQLlFGfQgHyqf9AvC3fe86AWLuIK8HrvCokA2LyG18CQ0Zn8qTrbilWrmZj7ZORxhb+qeh31ryP/4wdZBRLrALjTAo1rQAX6VTUO5EyC8rpB+PMV12Dp9+rkx/3uN8DHn5wAVKzA6jVrsP9BR6JPWj5qGodwI6G4boF2EyGnq6DTStj0GHCi/sknT++5uLKBfeIUnJdbUMF56ZGIaoRkhbRPOvlhnC8iNfp86sSq8t2JvE25XFUkp3vw6G5TbAb9PxrKbK6aIK3n7bL7x9JZFHS98NJr3OiJXEHU4pny8Dl+g2s0NKkiPHGZAfGiwBYEdnyAjheoauAskP4ZeahrHo457863ReDPxQFlDNBlBQL45xPPYJvRuyKlV39+z2QN2NCYADfpxxUR0u4A+ltUnKiuaQjmvjtfNQ+SIkG+3FMtH3CdWABEAHi+ENZLHNrXTmR13U1/4xr3RITVTUOdk38nATAw6fN2YSAtAojsFSE3s298m9G7c619c3qmU+vGECD9Ll0UWb7NDrtyQR+KV4gjdxOglxikZ4r5uJoMkduATvt5xZXIyCvlOgRFlU045Mjj8dRzL3OTIK4R7/r/5tRKBMQ9B+LKDv88QvtFvuck74u+B3eRG/NZTA0F+qxz5s3HhD9exLEM1MGPUuKoIiP1JuA51DX7O53+TVyAHUzokD/dJwFB1iAKorz1rvv4FB/lEsI/L8XOlBsmcUbXhx99iv0OOJzjAqi8MccFuCsJrqdnQHJBoGMDdCMisowccMhRWPXjGtUDQUSA74blA+IWASACwNeDTJh03pv/8adc852Ir2HgCPbXGxM4me9pVJJf3RA+BwM6t3YQIAf7qaA/siAUU3R5fjn2P+gIfPDhx/ap3y7V+1Per92bnk63UQSCSgBMfXMmBg/fnlu7VjbqSP9kPQVsP79zv0pbLqgoT2Y+pdSVszVju5325AI8b0x9C99+970y91Mhm246sf8kcvPAz6wEgrIErGlpwZx57+PO+x7EXvseiJqGIcguLEO/zHyuGGjS/hwR4JC+HSSoLQAmPoDM6VRsKLOgHGecdQHWrmtlCwW5NTbKOhJWooYuii8467yLuZpkWm4xxyjQ/09sHGSGIXh36WD3MK6AssomdmGkZuTiwUcfV64AEQC+G5YPiFsEgAgAzxfC+oiFTnoU0HT8qRPQh1L+GqjSXzzRVyYKAHP6N0WBSATYBYLM65UJvbi6GSeedhaWLPlamXl/Zoc1kwrmbjFrcsPnf/gJhm09Gpl5JahuGuQy/ye0EbZN/iqwj0QO+bWJ9LOLKzBs251w3Eln4L8vvoKvvvnWTlXj4Dptat6U309A/09qrWs+vxcYMZ38KD2TXDez57yL8y++DNvsuJvq4pddxBH+XOTIVTzIHRio3ABO7AD700uphXM5/nz51Z3jFXTXwJ/zmVlchpR7iNoXU/2EugHDkZFdZActJmsclEwAJGsixPUBahrRJy0LI7cdjc8WLVFtpBOCNmV4OweWD4hbBIAIAN/n/L80eSoTd05JFWqbh7sC/+KFgKkCyPfdLgFbDKjTNBUMItMuVa67dOIk/PCDymcP8Ib+894nkQFdP65ei5mz5mLKmzPwxrS3MPe9+XhzxtvcpChdlyo2AX/uzoJcwY+FgHJPlOkGQ7kl1GdgT/zhvEsw770P4qLzKS4iaOoQbGryd/m1jVmbbje1CLBbKIcitkWAgwkjESz5+ltcd9Nt2HvcQSz2qF4/neqdMsSd0wZNbQESCtlcnKkZN916F97/4CNOhZwy7S3+Pr9btlwFJcZ+vvBi8cJz14En//MsBg3blq0WyhJhSgcn6SGQxAVg6gKYNEEnIDADf73mRs/XsoxYpznwmrRFAHQxCQJWfyxY1eo0ggMOPRr9sgpQN2CY7d93k73t61/fra4PwMV9KsjHOwATr7yeT2AqWvrnnvyVKZrC196c8Q6OPfF0VDUMQUFpPYrKyQ89EDvuvg8Hq1FQGrkfuGiPMffbgX+qyRCJAgrs65dVhOHb7ISJf70W8z/61LYmEF+oefHI9K7984b03541D1dcfSP+9eQzaFm7TgfLGWLexO/N9X/JX28uyii4/e778avxh3JzJeoFQGRq+g9wFD537avndr6mSBDXaagbhN3G7o+moVtzh0Hqf0BigoJRn/jPfxEIhX5WhoAZhDvy0dP14iuTGSdUopgLBlWZssGdmwh1jhFwGgiZxxQ42j8tC00Dh2HB519wBoakBfpnWD4gbrEAiADwfCF0RTR0nnvptSlMmLml1ahtHsYESiRu3ABGCMTfDk4SAKgsBqp8bBMuveI6tFkBXTr15wXDqXrw6tT5n6dfYLKnAj/FFQ0oLKvjQQ19iDjoJEnpZRzMp+sN1DQO5oh+vm0czASUllOK2qYRuODiK/D2O/PY78wnTQqG84j0bbLS88Sm60AADz/2L674R1X96HNSgZ9FugaB3QxJFwryAj/sb4/E0K4JliwCt952F0bvuhdSs4qQU1iuyyebMsqqNDGl5pFYYxKupOJK5cgqLENOUTkLAGq1TLUcUtNzceWkG7jgD31NP1dABkIxhHXGyAsvT0bzkG1ZpJRW654BXQT/OeWDE7sIKksA4amwtBp9+2fj4kuvsINAZfhjDiwfELcIABEAni+EZJu3yfs/5oTTkNI/F42DRzKJK/J3Eb77pK99+0YAuN0AxvROrXvPPPtirsVPmzYF6/1sQtSb9utT3kLDwJFIpSh/LU44tdAlVLjYEKeoKfdDZn4Zsosr7a6CmfkV7Os/+Ihj8NKrr7vKDTvpcz+lAFH3fh+K/E0fg88+X4zTJpyH4qom/hwUMU8+dgqYGzvuYG6JbEzx6rv0TrQ4sQmqiBRH4H/8Cc698E9cCZHqMlAaJWUQZBWUIi23CBkFpap5kKuZUFl1gy0SSCBQ/4Ls3BL0zyjA3Q88orJGuBHPz8SSniO6Hv3HE5ydkpVfxhaKzhaA+oR4AMf0H9dGuFx1k+zTLwNDhm2Nb5etUG4jKQ7ki2H5gLhFAIgA8HwhdN4MI2yufO+DjzFi+52QWVDBaV7KlD/YGVQHwB0A6HIHsBAwGQL6Z5SGd8BhR9tR8xtDTPS7RCjffb8cBx52DJcNrm0eyv/PNBNytxbmID9qylM3gMUI1cg3mQwV9YOx7c5jccvt92LZipXKv6+rDnq9WTOBBpUYi0VjeOW1Kdhxt33QO72AewmoKoo6nqGmiRsAUZzGpOtvxgpdQZGq//nhc5hOjOymCAXxzyefxt77H8okaSLwGwaNwPCtd0TDgBEoLFOn6PieAk6rYSq/TAGGJE6pv4NxJW0MpqinAhVomnTNjVzWOa+0SlkC7C6CyUoHd/2Y3nd+WSWXVL75trslI8BHw/IBcYsAEAHgv4URDPNGdfW1N6FvRgFX/KPAPdv3rwldWQL0SdsO+DPmfydAkE7ltJnvvPs++ODjT2zy3zgftSlL/CA39TFd/OxWwxzMZ0QARfUr33/fzAKcff4l+GzxF3hr5jt4afIUzJpNFfq+4nLB6iTpranfJiSeH0WY3363FJdcdhXPNTVgIjKq1KbzsoRB6YrpuWU4+PBj8c6suWwJMN31TO8Ar4aJEWC3QEcHvv9+Oea++x7++/yrePq/L+LTBZ/h748/yXEcFISpuviZUsLugkHqFE7dFPuk5eDoE07Dj6tbVLT9Rnx3JjtgzZoWHH/yGeifXWCb890WgPgMAZf/vzKhLkB5DeMwJaU3Djr41zobwHtBJiPmOWmLAOhiEgScXm/Qymx8+pnnoE96PuoGjrBP8U7wnyZ9d8pfYkogm+KH8KZd0zgM/3n2JX0i3bgCOJQLTtfCzxaxqCCfsOlG6JyI6b5jAWABUDOAq9ZdctmVSHZR2WA/lG4180+BfkTeVFHukCOO4wI75LKgKnmqF4EifFsEVKtBhEMCoV9GAYaMGIX7H34Ma02AoHYnePr5jMCKOt37OMBSZ1f884mn2TWQz417mpwAQdM/wGURIFFApvaCsjo8+fR/u6UTH80PXQs+W4TtdtqDsxG4PkCybIBOmQG1ShC44gPKaxvRPzMPw0Zuj7nvfcjWNakL4L0IsXxA3GIBEAHg+UJIJB/alF95fRoah2yLkuom9oe6BYBt1neXArZP/toqwOl+qksg+ab/eN4laF3XttEnNE5/o5r27R247c77UFJFzWgosM/dXVALALo1vQeo8U/NAPTJLOB68BREx/5Y3WPAlMT1ev5N2WN1Cl3LHfxGbLcLt+ItrmxEVQP1MIg/8bNv3G0FqFYZDpTpQDECFHT5+7MvxKIvvrQDGumk60XRok6fN27uFfHede+DHImvigglCgBdO0CXDy7V8QHUVpma8CxfuWqj3UvsqtDfwcOP/ov/D1ULpP+bLBvAbfanZkGcEmhbAlSGA/0udVkkq5oSKWHP576nD8sHxC0CQASAr4YJ/rvvwb+jb0YhapqHOcF0xtxvP3b8+05cgGMdINN/QXkdth8zlvO4lY92IxetPv1/8+1S7LT7Pigsr3f8/sb87751NR/iksPp+bjs8ms8rdzX1aCaAibQj6L5Tzr9D8jIL0NWYbmuTEg19pOb/Ts9V62i68n9QUGP/XOKMWbPcXjuxddU1PxGFF36ZXCnbul65LEnkFNUwRaAUl1K2FQQtLsHutwBVHSHigZRfYHXJk/pHiuAFsIUrHr8KWdypUBu/Vu5fgGQtHwwlUWubWY3wNnnX2zHAfhl7nvqsHxA3CIARAD4Mv3v2htvRf+cItQMGIpK9v87AsC5nxj9bywDjgjIzCvH1dfdzD5fSk3bGNM/kbUpfkPpWrUDhrMFgOMT7NO/NvlrV4BpNUyvoViB/NJ6PPr4E7bJ3y9zTrfsHgmF8OQzL2DXsfuhb1YBV9KjU78K8jNmf92syCZ/3ajILQiqKZ2Ohk6tq2nk2IGK+iFcN2D5ilWussv+6UlA1wcffYoxe+zLVgBTFdBpHORyAZjH1Y1MulQ34PyL/4JWV3ppd7gCXnx5MooqGliUcCwABQOyEHAsAqpVcHyJYCclUNU86JORi30POBRLvv5OsgF8gDXLB8QtAkAEgOcLwU1EZBZfvORb7DP+MEU+jUM6nfyTWQSMO8DcJ588FfzZatRumPnOXNv/vLEbMp3KqJ3usSedwX/fDvxjAeBqOGREgKk+2DAY/bIK8ZvfnowfflSVBz0nPZ0iRyRM1/IVK/HniVejsLIR/bOL2IRPn8Em/bjbxNGc/LGOC+Dfq6c0zEoWAgccehRXTCS/O4mzn1uIqXvxF7OL8tx4y+3on1nEMQ/sBrCrBsaf/o0QMM2Dhm69AxYtXtItVgAjhlf9+CN+e+LvkJpVoMoEc5VAV42ArioEJsQKFJRXI6ewEv/+j4pVkDgAb9ef5QPiFgEgAsBbEkrY8ChAadqMWahqGKoi6xtIAOgYgMb/LQBMnEBN0xD0zyrGORdcxmlolFbXHQKAru+Xr2C3QmZhhTr96/K9dtOhungBQDEMdHobMHw7TJvxjh2I6DXZMcFownvjzbcw/tCj0T+riE3+9Lm4UqHr1L9hty4BYMjfFgEUIDiQ0wdTUrPRNGw73H7Pg7CsgLaIOMWGvMQgXcuWrcCBhx6FlNRcft+cDWBO/Lb/34kLoM9HTX3I6kTlgrtDcKpgRWWVeODhx7iUcXFlTZwA4HLB6wkQdNcGoHRCigO4+35Vt0AEgLf7neUD4hYBIALA00WQTAC8NuVNFFU26rr9Q9RI6gKITwc0mQB0+qeUu7yyOtxx94N2al13DLpmz5mPEduOYd82/W9F9q5b4wbQ7gkiUcoUOOfCy7hlL6fEeSgAOMhMEwt1ubvj7gdQN3ArLj9MRFHtJn829dNtkxqG3Gsd03/nGADX6T/RUlClRADFBpiWxhPOvhCff/6F7RKwPHQJmP9L17//8yyKqxqRXaQqBtpthO22wa4mQtUN2txej79ecxNiUQoU3fjSuxQkStf0t2dj+HY7ISu/RAcl6jx/4xLoolwwuQVMnwAKVkzpnYq77ntIBIAP9jvLB8QtAkAEgK8GdZZ7/qVXkVtSGX/Cp9suLACJwoAK0WQXVWCn3ffFnHc/6JYTt+lBT9ft9zzEbXrZ/69jDrjFsM4EsFP/yPffMJgj4UdsuwvmzVeBiNTfwAuCMy2OozFFcB9+sgCnnXku57sT+atshoFM7Ib8FZmrx0zyJAgM+btSAe3X1SZmBui/lWANoJ/R/yLLSK+0XOy8x7548pnnOUBQzZF3LgETiLrqh9UYf8iR6JuWx9X/nGBAp4mQcQFQmh5VDszOL8P+Bx2J1drNs7FxAGyl6QDHFZx65h/RmywSLDwUySsLgBED5vTfuYQwvY6+l5R+mbjmhpt1PwkJAvRyr7N8QNwiAEQA+E4APPfSa8qcakjfDHYHqPs26TcmWgCGoG7gcG4edOyJp6G1zdLNWjaSFMLUAAcIh8OYcN5FyC2pYiuDiQFQ5n5TBVBbA7QYyMgrw5HHnsJpdWRw96ptLuW9c757rB3/efp5bDdmTy5MRHNtLBUmqM8etgVA3beD/kgEmJ+ZErlaMMS5DRKtANUJNQNqB6C4vJ7jI4qqGnH5Vddh+fIVcS6BTT1XKi6ig60R1998BwrLalBAUf41jXz656JAlZ2DAunnGTkl2HHnvbBsuaro2B3v31Qv/MtfJyGlXxZbG8jy4FgA3L7/+i4zBej99s3Mw+8mnIOWdW3SG8Djvc7yAXGLABAB4KvRGghxida80hpU1w/hQj5KACg3gFsUdAoObKTUv0GoHTAMfTIKcPrvz+ETJUf/byTpEilwAZVAAMeccCoXxTFNhty+f9Ny2Jz+C9kM24hb7riXU+woyGxTn7zI2kC59+zbXr4Sf732RhZTqTnFKK81KYq6HbGL7BXhGzeAPtnXGvJ3n/pdRYFMY5242ACXq6C6GeXV5FNXg0iTsgTIGsAVBHNKcehRx2PmbBW4GaUGNp50FVRWgNnvzsewbXZAWk5RvBvAlRVgrAEkaNLzSrDjLmOxdNmybhQAMS7IdOXV16FPWq5tcYgnfFWrIK5kcEIMAP08M68YY/c9EF998z232hYrgHd7neUD4hYBIALAswUQt+lqgv1k4SL8iSLRy5UvuloHAMYJAPv0nxAMaAuA4Vyrnk46sWg3CwDLwhHHnoi03BL+v06uvyv4T1sE6P2TpaCyYSBefk3lh2/qUrhMZpEooh3A1DdnYv+Dj+ITf1aBEjD0XtVJn6r7mQp/mtTjhooBMMLAmPcdAZCQBhhnCVDFgWxXApE/B9a53AK1qoIgdRWkpkpDt9kRDz76OEKhMDdE2tREZdwAX3/zHXbcdW/0y8iPEwDxbgB1S58rPbcEW48ag6++/rp7BQDAsQX9M/PtToV2AKAtANwugCQ1ASrrkVdSidqmoZgxax5IEooA8G7Ps3xA3CIARAB4tgCSbbhUAfCI405BcVWDDgBU5M/d9eJiAFzCwC0EGoewAOiTXoDTJ5zDXfW6VwAEcORxJ7EAUP0HHMJXcQDaFVCrBUBxJb+3qW/OsH3bm3RedSrZ6rWtOHXCBVwMJreoHDXNQ7hBkSJzTfyuk7+T2++KB0jw/8ef/I0LwHX6t60BSVIGdWqg+3kSBSoGoQkpKSnYavSeWPDZ4m4j0p+0OWs8frf0e+y8+6/QNyOP35fpCeAepiogfaaM3GIM32YHfKHbIm9s4ak4ATDpJvRLz2eiJ9Fhk7/dEyAhI8DEBbhek19WzbEr06a/w3gWAeDdnmf5gLhFAIgA8GwBxBGV3nApBfDE0/9gB9i5/f9Oi11jDYi3ClRqC0AdWQAyCnDGH87lDnbdbgE45gQ2nysLgAn+M+Sv6wDUq65/FP1PP6Muet2ZjfCThu4DP3vOe1y/gKr7pecVo4pKFddSaV9D/Kp8L7sC9GM7DoDvm58nEQjuOgFGCLhKBicrFhRfJ6CJRRRF3PdKzcXWo3fHY48/iTYrwHEhm7piosHjtywA9mXfOX2e5IGAatDnyMwrwtajx+Drr7/pdgvAFVffgD7p5AJIsADoU79KDYwXA/waV2AgVTek73H6zNkiADze8ywfELcIABEAvhim6MmHHy/EBX+6AoVlddr8r9MA7ZO+fq4h8bESAUS6dQOGsQD4RSwAgSCOOeE0pOWV2r0HbAFgUgD1oPfHMQAVdbjxlrs56IrK/27qIMCgK5CsZe063PK3u1E3YCT6ZRYw8VY3kuvCuAFM8N+AOBN/J0uAy/TvdgN0igmIswC4MgKMW4BLBquKiZl5JUgvKMOpZ5yDDz5QXRtpvjY5FvlWZSNQp8ahW49Gel4RCwD71J9ECFCmAMUA7MAxAMu7PQZg4l+v5foJqjJhvWP2T4gBINK3swNMpoCOAcgvqURN41C89c4cEQAe73mWD4hbBIAIAE8Xgb3paoL9bPESTLz6Bq7hzz5+m/yNyT+R9BMEQeNgtgBQEaCjjjsFLS3ruiUfm0y5FMBHQYWUz59XWs1EZ/zoRgg4LgHncWZ+OQ4+4jgsX/mDNgt7kH6lc+upRG1HO/Dq69Ow74GHc1U+8rurdMaBcS4BRwzEBwUmPmfHBJhYAbdp38QQuDIM7BgBmr+GgUxeqVlFaBiyNW654x60trapLACPUtU4C6CjA+FIFFdcfT3yiqtQUEaNgeJTAW3/v44JoM9FMQA77bYPV1Xs7iyAy664Gin9s1lo0P+2Tf6Jww4OdCwCJBRINOQWVaBh8Nb44OOFLLjFBeDdnmf5gLhFAIgA8JUA+PyLr3DFpBtZAHAQIPv/HZK3swJchG/HAFDZYIoBaB7Gvnc6ic2cNc9uPNNddQDuefBRNv+76wA4IkDFA5geAPR+qeDN9jvvgUWLv/C2AltC6d+vv12Ki/40EYXlDZzVwBH5dSQCXALATf7uOIHE076JD7CDCF2xAQmlhI04oBTA/JJqTkUcf/BReH3KdK5RQKddL+sAGP//ypU/YNwBh7P/n8sBa+Itqe4cAKh6BjRyzYeDDjsGa1rWdlsdABJtLWtbceJpZ6JvWi7/n2Ldmtgx9xuid+IC2CXgqgxIroOconJss8Mu+ODjBWIB8HjPs3xA3CIARAB4ugiSCoCrb0R+WV0cuce5AzpZANzFgYaguomeG8TR7jffcW+3VwKcN/8DbDVqF+SX1roEgIkDiO8HQO+XSusO325HzH13vm/KAJt2s8FgCI//+ymM2mUvpOeWctMZ7m7ojg1wWQQ6CQB3waBOGQImGyC+YyA1FuIWugWlKK8ZiD9ffjWWLl1mp/15eSql/22E3r33P4LCsnrO5CirjSd/Q/xu8jdEe/3Nt3O1x+5I+TSlgF+f8haXks4uovbK6vSvzP/xef9u079JEWSXgE5XzC4sx657jsM7s99l14LX674nD8sHxC0CQASA5wuhswVAuQD49E+EbhO/6+SfNAbAEQPUC4AI7YyzLsC6tgAXA9pY07vpBbB8xQrsvOe+3N2PixPZ5n+3G0AJAXqPdCrcavud7ZbE1Ivd6zbA5A4I6B4JdH306UKcePpZyCup5c9lKhp2NvUncQkkPG+f8nXGgLsmAPcCKK9FanYRdhm7H5589kVO9WMxEvG+IZD5jhd/8RV232s8+qRTFUBKWVRdAcnq4xB/o+P/r2niALu65mEcYNdtmQu6N8Fd9z6I1KxCXQbY+P81wev7jkXA3SgovmwwpX/SvM+a+z6LQK/XfU8elg+IWwSACAAfCwC3C0B1+HPS/0zuvzs+wBEC1U2DUVLdhEEjd8DrU01zlo0PBCQhYVkK0Tn/AAAgAElEQVRB/O6sC1Bc2dAF8ZuhBEBaTil222t/TikzFgAuB+yDUqwsinSRoDarDbfcfg+ahmzLufhEHpUmVTAZ+btdA50yAhICA/nvNCGroBx5pbU4+Yyz8OVXKlKeihT5oT+9Rd0eueyuhQnnXMSNkaiOvmP+N8Oc/rUAqG5k90lecSW22WFXLP6ie7oB0nfDmQjffY9Dj/otB0kq338i4bsDAV1xAe5KgcYCwAJgHN4RAeD52rN8QNwiAEQA+DYGoNIlAKrtYj86FkCLgE4WAm4frKwD1IUvLa8M5130FzZ1b6xJlk7tZlN+8613UNc8gvO/KebAfeo3AoDcEEQOFGT3xwsuxbLlq7jzHbXANRHufOr1wdyrmvMULdGBd+a8y9X4KF2Qgh0pUM8pGJQgBrrKFHC5AKhvAs0DEepW24/B/Y88jnXrTKDfpi/yk2zQaZ1LRgeDuPTya5CeW8bBf5z7z6d/Tf7GBcCR+E7wH5FsQWk1rpx0Ews8zvboBv8/Xf984mlkF1SyhcEIACcGIF4EqNO+SyC43AIUAyACwD/D8gFxiwAQAeD5QkgmACgNsIpb/GqSd1UCdCoEugIBbQuB63HTUPZpNw3ZBm+9PatbAvAMUVB++lnnXoKM3DK2BNQ0D+VB/7OmaagiTRIAVdTVcCAOPfK3mHDOhTjrvItxzY234KVX34AVCGrTtz9I0KLYAO3/XrZiBS657K9cE4BS2+j0ToImvh6AkzaYeOqnW6qFUFHfzCfjzIIqHHDYMZg1513l6+/o0F3/vP/cJsWT+jxcdd3NimxLa/jzGLM/m/6Z9N0uAOUWIJFA5E8YnT5T4awtGN647yKoAhEpc+QwOv3nFsWZ/w2h24F/pgGQtgLwSCwVXNUgLgAf7HUh8x37gLhFAIgA8KUAyCcLQEN8FoCqBuic+I1VgG6VJcCxENj9A+oHcce50yacy5HUbMLvppPZipWrcOKpZ3LqF52UyXdOxJFfRmbjZrs9cUXdYH4+Pb+UMwLoJFxZPwTnXXwZvvteuwUi0Y1+X931PZgo+EAojCeeeg6jdtoT/TJVq2D6PPEFguIDA81jyoKgkzE1ZSJryCV/mYRvdaAfuT+IdL22fJjPSx4QKhh16+33cPBpbnEFByq6T/12DIAWAcr338iPqZdBak4RTjp9An5Y3bLRDZ+UGGxnd8Ttdz2AglJqRlSNMvp/uv2wMfW7/f/m+TiRYHcFrOd0RWUB2E9cAD7AnuUD4hYBIALA84XQZRqgJn0TC2BM/PGpgU4BoLhYAB0vQMGAVGK2pKoZ9z30mDI7d8OJ2/RpJxFw8+33cBS9OhGrNDr6v1WNuiOgbrZjUgNp5JZUcxvcAw4/Gu++r4IDKT2PyNcPxEiWDhMg+MmnC3Hsib9HTmE1i6kKEjaudEF3YSB6jsr5ElFl5JRh2x33xDPPv4wo1SBg8vemw19Xw2RDzJw1BwOGb8t1Eej7sf39tvlfn/5NICC1B65W1f9UjYBmvPjya8r3vxFWJvrujQCb+958DBm+Pbdrpr4JNskb87/LDdBZABhXgFMJ0MQA7CpBgL4Ylg+IWwSACADPF8L/qgNgAv3c9x0xoE3/cQGC8Z0DyTRfVFmPrUfvxpuq2qTJ772x71kX1unowILPFmH6jFlsAv73k89g+533RE5xFZvN7SBBfk+DVOxC81De1FOzS7Dt6D3wzyeeZbeCI1DU8O77UN+JKUJDrYxvveMBDBiqSJKIkNwc7jTBCl1BMCO/lK0gp5x5Djd3suMdPMztT/oZtTuHqjueesYf+RRvE34c6RsxEO8GIEKl4Ma+Gfk486zzXGWLoxudhbBy5Sr8+jfHIzW7QFscdBEiJn7ThTA+GyC+FoAJBHSEARUCUlkA4yQLwAf4s3xA3CIARAB4vhCSxgCU18cRf1xbYJMe6MoEUO4A5+TvLh7EP28aiqz8Mow7+Ah8uUR1agt2gw+aCwTpKHoSAnxymzcfdQO2QlZBBb9Hu0HQ/7P3HVBSltf7xkSkbmF778vSBBREsWLBghpNLLGgqLFFY9fYYi+xm9iisRsNdmMvsVfs2FBBkW1sLyyz7MLC8z/3vu2+38wgan7/GeO357xnZr7e9nue+9xWZhQBFTDI80prMCKzgK3OU047F18u+IaD8WhTFJ2faMA0RMQc0+tvzMWOu+6F4VmFXGeBgZ/UgNJqBpoRGQUYPWEq/v6PO7CsVxEa3k6Cff3yOhKnIeA3NfY5rXOrHbjVLrmMGPg16FO9Aj/636kAdO7UU2GDyZvhjbdU++IfJf330XUGepcvx6mnn4MhKZmuAqFN96N9G1A37oBoN4AhACYOgD5zrAIQEoBkGJEkAO6QAIQEIOH/CLEVgLIA+AcUANkh0KoCskaAXzCI1iXwpYp3+x9yJJqaVKnW/wbAGr85EYHlfX249MpruQkQ+czVfoOFgkzrYPWbewbklWBYWi4233Ym7vznHDS3tnm18BNpPXPNgD7qqaCs04bGJi6RS8GVdJ7k6yc/NcnhvzvgMLw9VwX6rTJWf4KfK/qkfhCKnilCQrUYlLahWv5uvNk2bMmT+0ISAGvxG0VAf1KMABXVScsswu13/ou33fcjFBt6fohk9S7vw6VXXcsuBQqepLK/DPhmCBeA6QjoBwc6N0CwToAhAGEaYOLfd30hAUjekegH4+c4vqsUcDT4u9oAjiA42V8FBvq9A4qqKEVwFLLyK3DYH05Cs6nN/18ozWsqtnV0deMPx//J+m3peAzws/VvXQJaCdANhOhYyZJOzy5GVmElZh9xDB5/5nm2BhlMVzsikKh7xIF7WqIeGFiFfz/+DLbafhc+15LqDXDRpVehtb3T1jr4Mb7wH3sv+DrpdDyjznz82Xzcdte/cNFfrsJZ516MK/96I5567gXMffcjbLrV9pYAkGXtYgBIBVDDuAYo6I8I27qD03DKaedgxQoC7x9GJhW5WsFkiQjW9Tfews16KAUxt5BiV4ylr9MPA8Bvovst+Au3gGsO5OaZGICwDkDi33mRJMC6UAEICUDC/xHiKQBU0pdHHBXAuQVcu2CbKeDFBrg2wkVVCmip/v2hRx2PJU3Nzh3Q/+PjAXoivfjTWRciJatA9AoQfQIClQKla4DVgDLVhW9oeh7XMzj+pNPx9LP/wbJlEQ1kOnc+UffJlBLWsQEfzvsUF192DR54+AkOYuRAv//PRIX3R9818JMSo3GfgZVcMhf+5UpsNn0HzmagLojrj8jgtsOZ+WXYabc9MXr8Rrrkb5UH9t4g2Z8CSvPL8Ishadhtz/1RW6eyOH4o+Jvnpr9/Ba77+20oqhjLfnoOMhSWvh2e9K/cAXHBX6QJhgpA8o1IEgB3SABCApDwfwR+GbK1FiAAAbCXJMBlBYgYgCj3gN8nwLkDVADesJEFmH3Y0ahraLBFaXp/VLMgpQLcM+dBDM8sYBWDagIQ4YhNAvzKgQVllClAufMUG1CN9NxirDskHRWjJ2HWIUfggYcfQ3f3UmWBU8OcRN4zTQKMrG7cFdQ18f/XcTFh0y4GGqqQkfqLRCJ47c13cMKpZ2HilC0444JSEm1QnAbU9Jwi/GpIGn+a1D/by4BKAHMcQIXuYVCF7LwyDBqSgRm77ImPP/3cuhR+0LHrDATqfnjhX65m5WcI5fuz3C87Dfqyv40DsLEABPSkAsj4gBilgoUCEJYCTvw7L5IEwB0SgJAAJPwfIX4aYLQLwCMFugqgN0/UCHAkQKQMatVAAXM1hmcU4td7z8KXC752ZWl/sPW60tbVr5kwFesNTUdJ9ThVD4DAnmoCBAiAHxfgftOyRuHglMH1U1FQPha77zMLTz79Hwys1BHstn+9syjl+L+8Z73CLUAy9v+PNsdG3qehSjM70O/r60NtfSMeeexp7Dv7MIzaYGP8anAaW/yctcDliKtZwpcljQtKVM0CZemrjob53NnQNTEi8Kdc/HXWHYrNt94JH3z4sc7YoOZF3/O69TlXSkdnF04+4xwmo1QmOa+4QoG+kfx5KPC2ZMDEAWj3gF8V0I8J8AICwyDApBqRJADukACEBCDh/whxswA4l15V12PgNr85ql+mBAoSIHoF+HECMkuAugaq9MC80lFYZ/1UbLndTLz59rssGROoUCW27wtoBMCkAlD6/D9u+yeGp+VyI6DS6vG8PxcL4HcOtNkBHBRovqvp3NioYiyXNSa3wjq/HMYd9K65/maWjUkJYBAWwCiHmmfm//etc7ff/+Png/dF90SdswX9FSuxYME3eO31t3DmuRdhyrTpXIthnfWGY72hacgvpjgMla5I9SBypV+fwJZAn8G/Evkl1ewGWOcX62Pd9YcjJSuPQT8lI4+3R0rB9rv8Fm+/896PAn9Smujvm2/rMOvgo/CrYekYMTJfVx6kiH8F1jla5qdP/i7jAbTV71n8okwwkwLPJaDSAE0hoFABSPw7L5IEwB0SgJAAJPwfIcoFcAkpAOUKsCsVASDZPooAUHyA6QUQUAKCsQDSJSB7BxRXjUNeWTV+OTQNo8ZvjBtuvhM92t/OL+zvCZqmoQyBM2UDpOWWYmharioTrDMCJBHwUgQ16PN0chvookH8vWwUkwBSNn41ZCQy8ytx/4OPWf+zAZVYf+Sbt53fWDaPVgoSVXdgbfavpP4BG9BH15ZiD55+9gVcftV1LGlTvMTQjHz8YtBwTp8jMCWXCnchtH58sugDBIDAv5h+V2JkdjHGTJyCWbN/j61nzGQikZJRwM8KtdA994LLsGhxnXo2vqdSZNMpV6kKf6+89iamb78b1llnMNIyC1BQUmWlfwJq225YR++r4YM9W/+BmADl95dkwRABRwDCNMDEv+/6QgKQvCPRD8bPccQMAmSgVta/nwVA08bGLBKk1hHVAIMNg7ygQN06uGo8E4phI/ORVVSFE/90ln3RD3Bhl+/xstcWMakI/StWshKQWzoag0ZkccQ/7UeqAUYBUL+de8BNE2pBKaUMUnXDsfjl4DTsvtcsNDe3K5BfOYC5736AW++4B3f8817ccdc9HDPw8WdfcI374B9Z0dQcaeXAavblW0mf5Xw3/hv3lZWIwHZZBtfXlPZPBXRo8HHQvMB26K+1vQP3PfQozj7/Emy69Qyu7kglloemZmNwahYy8kts4yLTjEgBvAJ+JgLmu5b8CfjzyPqngj6DU7HvrIPR2d2NBV8vwm133ovLr74ed957PxZ8swgrB5Rs/32CMIMFlZb2LMMNN92GsROnYt1BKcjILUJeaZXrLSA/o3z60jUQcAtIi5+UAFstUJMEWrYorAOQTCOSBFgXKgAhAUjOIMB8HQRoLH1t9ZMSwINVgThVAgPZATYNULQLDrYTpm2Svz6zsJyJwPYzf4MHH3kSfRo8yYLmdMH+73E+urHOo489iQ2mbIH1U3L55UxqAO1fugNcNoAP+kQafBJAKYNjkEEWXXEVnn7uRc5kOOeCv3Cw2/CRBUjJppK9BcgtruY0PcokuOCSK3DjP+7gSoVNLa22aFG8v9Uyjz8OEVBAvsIb0v3Qp10iBOx0KciAX/Ne3b6N+8KU6p373ofYZ9ahSM0u5uI75C+n9MOROSUs7xuZnwCdrX62/NVgy99M16Cv1AD1SQSgoKwK666fgt8dcAgiuoARXSMugGSUlO9T14BLHqtrYq71R/M+wSGH/5FjOoi0EMjTMduAvxhDFvuxCoD4NGqB5/cPBAfassEhAUj4e64vJACJZyuhApD4h3+tggArVUc/MwxQMyHQMQCxAgSjPq2bQPYMkEGDJmZAxQXklFRhRGYhykdPwsmnnY2FX3/LL3AOujPW61qcExfP0fX0P/zoUxxxzMlIzyvD8Iw8F4ioGwY5l0AwTsCRAqMYUDlhsljTcorx+6OOw8GH/xHDMvIxLCOP09poZFB72twSpGTkc0rhsPQ85JSMwkbTpuO3+xyII44+AcefciYuu+o6bvhDANvQ1MzphjSobfFKndWwYmCVZ7GzVdu3Yo1uB/lHsjfluBOZoroGyyJqHy3tHZj32Rd4/KnnuU/DXffcj08//5Jb8qp0R5Vl8Mmn87H1DrthnUEjkJ5dxCBHgXl8bXTToViDrf0A8LvfhgAoVwC5DAan5OD3Rx3PXRrpWaRzJRJEx2EIyXcRQGPxUwwJuV7oj1JDb7jpdkzZdGusPzyD+ylwpoEtNxyw/KMsfDEt5m/pGghUBQy4DUIXQPKMSBJgXagAhApAksYABFwAVgVQ8r+MBYiXKRCzeJBUCKQaIFwDJuaAagWMzCvBltvvglvvvBddXZSCp6xC45dem/MypYIJVP9+8x0Yt9E0rkhIYMblgHWWQD7L1358QFScgCwiRAWEKsYgp6gK2UUVvB0XAKn6DnAwoY52JzmYrE8q10uEYHhGPnJLqzFq/BRM2Xw6Zuy8B/bY6wD8dt+DsP/Bh+Oiy6/GRx9/iv6+flXpjkkNSfbqfFauXIklS5q4tPL8rxbik8++xLsfzsNb77yPV9+Yi+deeA0PPfoUrr/pDpx/0RU48dSzcNDhx2Dv/Q7Gb/Y+EDN22xObbrkdxk6YipKqcagYPRFTNpuOAw85Eq+89hYGBlSO/FHHnoxfDc9QdRU4QNK0IXZR+jFJgAR8SQYMIdC+f7L+UzOp7sJoPPr4Mza40JCe75PjT2pJvyZO5Hp5/Y23+Vpm5JZxQCgBMR2vqjAY7DsgCUD0cDEBASIg4wAsMYiRERASgIS/5/pCApB4thIqAMlOAC5XLgBTCMhK/0HA19OihmsRHLM2QCBl0HMHCFLAFnoZ1eqnsr7l2Gf/Q/HMcy+gvaPTNbhZi6I3KrhNxQWsWr0KH3z4CY469hQUVYzDkNQclmk5wM8rG2xA35QM1gGBNluA3APVDPwsgWv3gFredR30axA4NwKBKH2qXPhiJgMUrDgkJRvrj8ji4yJ3yOgNpuD0sy5AQ6Nq5dvfr6zapuYW3HjTbdh2h10xaeqWGL/RNIyeNBU1E6Zg1PiNUD12Q1SNmYiyqvEcTEdZHamZhUx8aPvUEnlwSjaGpecgNaOApXxumZyahcEjMjFq3BQ8+MgTeOGl1zBmwhS2mgvLRlsAd6CvfP1ycGdCM12CfoAIsIrARaFKOBPk0COPRc+yZVi96vvV9DduAYqn4OdiYBXeffcDHHviaSir3oBdFqlZBcgrqladBOOA/doQgCjLPxArQIqByQCQhYI4m6CoAiMydBDgOx+6wNBwhAQg8uMwc51Eg3ZIAP730gCppW6xdQEYC15/N2mAwj3A3w24k/vAZgLIwkGiYZBtJCQLBznCwN37+BjGMEinZRfz9AMPPQYvvPy67d6nOt0pn++ayAAH1elgMJLAH3niGfx239nIKajE4NRsZHPKmiIesoSwrRTI/QOonoBOZSxVrXdNyqAP+jqTgIoLlSmwNxkFBvw9cqBVCO5WqKV1AqthI3MxeEQWZh92DJpbVcDh/C8W4rf7HsxqAlWtI8t2WHo+hmm//IjMfKRmFnDaIhXYIXcEgRKBNQW8ueOstsMcFx0DERoiI5M32xbTZ+yKgvJqJeeTj5+AXXwy0NuWxPHBXroETPMissKHpmVzVb99DzoMdQ26qt9aBD+qwEaVKmraJpMi8vGn83HlNTegZtxkDEnLwfAMsvpV22DXSVB0FzQNhky3P88dUBFNDEyKoF0mKPf7ioBKFTSkgFwAeWEhoCQZkSTAutAFELoAkk4BOP+SK9iPzQQgYPlb6V/UBXCZAo4oBEsIS6vfKARRDYVkh0FROZDmk0RN65PFnZpZjMoxG+FPfz4f/3npFRsoyEFiK0TefZzzpHx2Wpb+Wtvaccvt/+SgwyHpuRiSms0WG4E9kx8mIqqVMJ1TSeU4ZBdVMrikZheIdsNSIdAZBFIJCM4PTKcc+OB02i/FRCjLPBs33nwbevv6sf/sI7HukDRk5pWy8mBdJ9zqWA1ViMlXHbjKoZHvDWhrEFcWuxoEznScGXmlXA2RAZyXV1Z7nreeKtjD29O/rRIg/fws9at9Z+aVMPCvOyQFYzecinMuuBSNS5oU+K/Fc2oGBTeaP6oKePk11+s20ER+8pCVr4oPqTREssDL+fkxwG/UgGwzPUodcG2H/cwAFxzoqwLCPeD5/9X8MAsg8e+5vpAAJJ6thC6A5FYAzicFIF8VAiJQZ3m8Un8acBeEwMUICAKwBr9/VJ0AmyaoiYEBfjlMoGDlGAZLKilLFm/luMk4/tQz8cTTz3PwmAoWXG3zxLkQT4zz5Qh38nFrAPl6US2uu/FW7L7PAUjPKWEfPV2DHG01s8VaXMl56Wk5Jdjx13thxsw9eJqx+J2FLz5tyeFYSgGVHZaWuPueJz6JZJBlP27Spjhg9hEMquk5haqBUYmqrqeGBma28v2Ke245B/4eASipdr8DFj2vKyR//m7mG1Ig5wnrn90jpJxQx8I8cnXkYf0RmZiy6Tbc0fCtue/Z3Py4dQisxa+UAVJ8zH179/2PcO6Fl2LTrbbjVERSREYa0lKk0vsU+GsrXxMBZd0bAmBaDCvQj+cO8H/LksZO/o8qF6xrBdgYgAytAIQugIS/8yJJgHWhAhAqAMkZBJhfboP+TMqf/W2BXhcHMi4AkyUgagR4sQEW3GX3wGAsgHQV+MSBis3ICoMEWpkFJCPnoWrMhph1yFG49Y5/obml1aazkaEvyUDwnFWQIAGQghQqZfvAQ//G/rOPQH7ZGLaCqRodWcJpWUXILRmFM865iFvyXn71dey7JxKgmg65QEGKE/DjCEatxZAqgCYFXDq3ms+bAiLXT81SAYdlNRb4vWV1uV1DWmTJXTXkNAJ2RwIYwCUxYKveROoLK59BXykCLgZAfZrtKXdCDQMfZUJQ9DulRm613S7cdOeDeZ9yhD8rNwOrXEOhAPCbKov0bBrQp0JEL7/+Fk4+7RxM3nQ6BqVksquE2j+bvgG+zO8UAKsCCNnfuQFcu2FJEOx6Guyl1W8sflsoyAQKBuoFMEEI0wAT/p7rCwlA4tlKqAAkOwG4nK3f6BgA4w4Q1QEN0Js0QVEiOBgcGNVYyJQJDpYPtkrB6ChSQFK88cHbgMOK0cgoKseQlBwO7Ntxlz3xl8v/ii8XfsMpYKZePfd7121yZXS5K9mrot7pb0lTC1569TVccc31nJp21LEnsULw2ptz0bm0h5f555wH2b9OQWy2yqCtJhiw9m37YfqUMQEB6d9TAnwiQOuyy8GCvAN8+2lIgacMGNCXn9VrJASGBBAQUhwBgRjv1/r+RRCgdgGw66BcVf8zln56dglKqsZjj30OxN3/egBfLfyasws4vXHlKlsqOejbp3tE6Y/mr3d5H+rrG3H3vQ9i71kHY8ykjTlQkuoRcCVBTVBMVL+rPlgeIAIBqV9kAHjBgFQSmEE/TtCgBv1gvwBPFfAaCCniEAYBJs+IJAHWhQpAqAAkIQHQhYAqfbB3NQGkGuB/ymqBRZXjtO/ekYWgS8DVB3BxAV6woIgJMMDvNRcyREAHC9KLmwLYsgsrMXHjLbHfwUfgkceewsKvF6GrZ5kFlH7Krdf9Brza/VxjYKVbbsVKtLd3oaOzGwM62IyAib61tLdj9uFHY2h6NlfA42P2UgijswEkEZDBgXKw5S6+GyKgAgRH6/maABgiIMDeyf/uMxr0g+qA/5u2QcBVUj2eAxDHTNyEMwYorsAdlyIlNEgVILcEWeMUnDh6g03Y2r/k8r9y456W5lZ3TQn4RYqfIWBc6GkFlXJWLGzFipWsyLz+1jtcM2HDqVvxtaUmT3Qsyj1hsg38tsEW7OVvjwA4655lf+EGMOs58DdljElZMMDvBwPKuICo6oE2PoCyAEIXQKLfdX0hAUjukegH4+c44gYBikJAUcMAeTDwj9cbh6yCCqRzQSGRKRAkAbZZkCAEsnlQID2wwCszHB0rQMdcUjWGAZQay6TlFLHrYOKULXHCaX/G08+/iIVcVlaB+WoN6P3C18yFZLgC3wAHC64WyxlXAg36e+fdD7Hdjnuw/zktW7W0ZZDXgYOWvMgYASYAuvVwlPQfHaFvgJaCAWnklwiioK19GTfgqQA6HkD+jiIDgRgAs7/BI7Kxx94HYnFdI5fkzSutwXrDMzAiK18XOipmQFtveCYXQpo4dQvs9pv9cNxJZ+Cll99CZ0enLWZk6hhQr4ag1U91DWSFwoYlzXjrnfdw0613qyyEihqkZlEKYxarEaQ68DmZlsES/E2fgSAJkGRAugU8C99XBjheoLCcgZ+yKihwMYvcDMJ1ECQBsnCQqyToFIOQACTPiCQB1oUKQEgAko4AnHfJlRiZX2GBm0iAiYiXWQH83boCjAtATSNA2WzrGdh8+gyuiEcWFKfXeTEBjgR4fn9bOlimBsa2/uVwgEuR8KO5tDBtI7OgjAP7qHJfdlEVtt15D1xy+TW4/8F/Y/6XX3P3QFs1bzV0XXyqz68UAZKjVRU6P4agf6WCrfc/+gTHnXQaajaYwvn17JPOyONqimxZUqU7HeVPRIBl/PJYSoGzqB34k6+/ioFlwpTNMGmTrWyOPRMBrQBQrr9xC0iXgAJ8EwQYJw5AAD9vs2wU0rILkZJZhDn3P6LSJiMRPPDw4zjw0CMxebNteH9036dN3wEHHf4HnH3eX/Dq63PR3bOMffQG9JW1ryR9FblPVQlXex0FGfQbm/D4E8/iuhv/gb33m833mAhVSmYepzUSoBaWq3OyIG/8/fJ3gBDY7oOFwi3gffeLATlAV4WKKNiUqgdWj5mI7XbaFcWVo7lmgowfcDUBTAyAIwKui6COASAFYLuwG2Ci33d9IQFIPGsJFYDkJQAZ+RUc3FfsEYCxgbRAN90QAKUYjMPQ9Hyc+efzMHfuu9hj7/2RxdZVpUcmDAGQvv6oUsE/iACo6n4UfEeSOXUcJFcEgRuRkRGZBVx2NqwTaiMAACAASURBVD2nDDN22ROnnX0BrrvpVo7M7u1dbqPSDSGg62KAjEsRC9naVp1bsQIvvvIaLr7savzpzPOw0657oqCMWggXYURmHlKyCjEyp5RT92hQVUBlyaqWw+p6UuthIlYutoHmUW+EwrIx+Pfjz+Chx57ia0lBdSWVY1HAakB8ApBfWqXVBueGUMGYiogodcLV8Sflh8B/eGYBjj/5THR0dCtSpMlOX/8KLltMZYPnPPAoPvp0Ppb39fE1M3EWpKZQKd5ly/tVyuWAuobmj6L4qXnSF18txG1338uK0177zUZ+SQ1+NXQkxw6Qb58b9VDsA6cPKvndAb1sKWxKDUdb/IYABNUAjwBIl4DZR3EVBxVSVsHYSRvjwYcfweNPPsWFmYaOzOOshnhFg6IIgEkZDAlAwt9zfSEBSDzAhwQguQkAvZBNGqAlAAbsta9dpgWq344QFFeNwdD0XJxy2p+powsWfv0Nzjr3ApTXbIDUrCK2fMk693sJOMBzbgJf7nedBk21QOUSYLdAUE0QpEARA8rr1wSlYgxyS0cxCFNaH8naKdmFmDZ9Rxx1zIn487kX4977HsGCr7/l7nG9kYj1S5vMAgpgo2u2bPkKRJb3YeUqvy7/Fwu+waOPP40775mDv1z5N8w+/BhsuuX2qpZBcZXKsc8pYlWC5GWqVEckgaxeyjigeTSNrN+c4hpcec2NDJpEUE445SysNywTwzPzOQCPSI5JoeTSxhyLoOoIECEwVjJF5GcWUG5/EYM87ZfIEBOUzAKk5RJZKWAl45Irr0VTa5sKwBPplLF6GBGgs0VFvQb6+pksEN7bqP0VK7nw0pKmVjz+9Au46NKr8McT/4QZu/4GGfnl+MXgNAwansHHk5lXZmsGEGGRdQRUN0HTQlg2GlIkQI34aoCfEWBIgGj+oxUFmk7BenRv9j/wULz2+ht8Ho8+9jgqR0/ga0RBkJ4bwAQF2toAOjvA1ADQxEK5AGaGaYBJ8M6LJAHWhS6A0AWQpApAeXQQYEVADRAuApMaqOar1r7Hn3waIssiWL1qNTo6OnDHXf/EZtN34CqDZMUGUwW9ZkE2bdDV1ndBgi5rwBIAvX5BIFOA5wtVwLkb9HFTXEF5DVt8FC9A/mzqGlhaMwHTd9gN+xzwexxz/Kn41wOP4utFi7hgTWdnl+00aP9YKaC2uqsYEL1Zq6l0byve//Bj/OfFV/D4U8/ihlvuwClnnId9Zv0e07acweV7K8dM4mMia970RJi5xz546JEnsHLFCpbNactd3Utx8unnoLB8HFJ1kSCqZDg4hUoIZ2FoWo6uDqgqBKZkFiI9u5itewJAciHQtawYPQmV4zbCxKlbYrc998Pxp56FW26/G2/NfZfJBncF5MJKLj6CLHtTcZEaLQUJAf2kCo1NTS1cvpjUAgoEpBTNmXv8DqPIgk7L49K/Q3QLYa4XoP365KqwlQM9C59A34C2A33bZthY9oGAQPPdKgTWJVCu4wScCyCvuAIZucUYkpKF3JIKnHH2eairq1ckpr8f9865n8srm2ZCMnYgKjvAFgxS4E9KAO0zjAFI/LuuLyQAiWcsoQsgyRWAgnJb5tfGAmifvwF5rxeAVgFIbqflqJDOiaeegd5lEbS3taOnpwerVg3g8/nzcfRxJ3OFOyqoQzK9DTSU1n5QDfACAoPBgQbkfQVAKQMBNcBUziuj7+43BQpaIlFWo3Pus/HLIekqvbB8LDaatjWm77gbDjniOG7t+8qrb+KTz+fjywUL0dDYzPL42v6RokApipRu+NXCRfjks88x75PP8Ppb7+KJZ/6DF195A++9Pw8NDUt4WQpaZCu8T1nh1LHvtTfewXEnn8kW5RbTd8Lm2+yELbfZifsD7LDLb7HTbnvjN3sfhEOPOA6nnnEeKxG33HEPHnr0Sbz82pv4cN6n+OSz+fjiywWoa1iCpT2kdKjjo7r61HiIaiiYQMhY59C1tAeLa+sw/8uvOHDvn3MewEmnnYMZM3+LTbaagTEbbsqqzy/WT8W6Q9NZUqfyuCr2wBUPMlUD/d4B2vL3Ogxqv7+dp1QB13o4CPqBDAFbFVCBv9w21RIgErjrr/fEXffMYaJFxKutrQ29vb247/4HUTl6IjdzouVVxkAgCyButUDhAggLASXFiCQB1oUKQKgAJGUaICkAKgZgnB4+CYidFWBcAGO5Sh8RAFIAOjs60NLSgo7ODs4Bb25uxm133s0gRWV103JLGJzJpy1bCPuuAFMAKBgPICoFGlUgSASEG8CpAU4RUKV+afiphaVV41BaRX0BaliyJ1JDzXRSORK9EuWjJqBmg405MG/v/Q/BZVdfy9b9q2+8hXfe+wCfz1+A+sZmLFvehx/zR1HyZIVz8xjqecB+dQXJkd5etLS0oaWlVX+2cXnjtvZ2tLd3sFqxdGkPuw4orc64Mr7PH7n/O7p7sOjbOnw07zO89c4HePnVN3DnvffhpNPO5vs4etImKBk1nq1ySgMkNYJkfVOgp7CMihmp8sg28DCqcqBfVMim3nndBX2At64AvZyLBzDyv+8WkLEAKu6hgt0s5AYhX//Z512EhQu/xooVK7C0eylaW1rQ3t6Ovr7lTACqRk/kwkYmJkGSABlEqIoCicBArTiEQYCJf9f1hQQg8YwlVAB+AmmAVcqip6A+K/XHkP2lq4AVgMpxWgE4HZFly1j+JyuKQIqq9PX0LMXqVQP8oj3p1DMxeoPJ3OiH4g4IeE3tAEkErEtAZAl43+MECMZSAUymABMAUgFEqp5SCYRSoNeneIfSaiIE43gedSekzALynZNPmEjByNwilSZWVI3y6gmYtuUO2PuAQ3Han8/DdX+/FXffez/m3P8wly0ma3n+lwtR19DENQao0A3J7lwdj6R+Pf6v/oyqQKoFRe43NrVxzMOHH3yC5194Bfc/9CjunfMgbrvrHlxyxV9x1HGnYKfd9sHYDTdjFwVFydM9o4I/FJBI7gYqV0xpimT1kg+f7hcVBqJARNM+2JQR9psGxSADUg2QbYUN2JtpOi4glt/fDwx00/P1vijOgiorUpbI3vsdhJdefhWriGwtX46Ojna0trbyc0sEgKbd98CDqByjFIC8UtdSWBUMkql/CvijCweFdQAS/Z7rCwlA4gE+JAA/gRiAAp0GWGVAX5GAuATAiwEwBOA0jwC0t7ehjazT1lZ0d3ZiYOUKdHV34oUXX8Yhh/2BwZd82lTel4kA7VNkA3gEINA50FUMlApBNAFww8QDGOufyIAmAOwioBQ94zbQv8UyxvVhggoJ5LILqSpgMdJyCpGWWciASAVryNe9fko2qwcEHoWV4zB5822xw25743ezfo/Djz4BJ5x6Fs658BJcdtW1uPzqa3Hl327Ajf+4E3f+S0XbUzGjp597iV0Db859H2+98z7eePs9vDH3PZby33nvIy6Y8/rb7+CNt97Dy6+9jWdeeAWPPv4M5tz/KO669wHcfNvduOraG1ipuOLqa3H+xZfjlNPPwZF/PBn7zT4Cu/zmd5i29Y6oHL0R0rJLVFxBag6nNq6fkqm6643MZyuWzo0IABFFAnDTwZBTGnXjIFslMAjsPM/vLWCbETGoO4LgAgC1S0AHATqFYM0EwAE/VQp0zYiGZ+ZykOX2O++GO+/6J1qaWjiAYenSpWhrbbPAbwYTAOECoHO0RYRsEGEMAiAqA+aGLoCEv+f6QgKQeIAPCcBPIwtASfoa+KuMAqDcATIA0GQJ8PJV2gVABOAUqQCQNaVfqG3KumppbUGPrs5H6sC/7n9IpQwWUBvcfKTnlTAJMCBrSIBtLRzMCpCuAC8rgAL91LJRsj+Dux8kqIDf5erb6n7WhSDz+E0b31E2I8JkS/Ay3EKYOtJVshWoovBLOPuAAHV9ksqHjcS6Q9Ow3rB0rMff0zFoRCb7znO4D8AYlNdMxJiJUzFh480xZbNtsfHm22LK5ttg6hbbYsvtZmLaVjPstI032xYbbrI1xm04jS1WznoorkZqTgkGpWRxJ8FfDRmJXw5Jwy/WT+FP2i/J9kRYKBo/I7eESxxn5pcogONaBlWuZbG+BvlRkn6wl4BrPCSbBdmSw+Z7LAVAxwE4Cz5aEeB5OibAZAiYGAEVL6COm4ILKfuBznG9oRnYaJMtcM21N2DhgoWsuPT39aGVVKrWVrQT+Gs3CpEBIq7Ll0dw3/06CJAUAJsGGN08KLq0sOkXUIGUkXnYimIA3v1QuXTCERKAyI/HzHUSDdohAfgfKwSUV66Bf5wC9YDEz8RAZAIoMkAuA60AjMzHCRwDsAwd7R3qRSqsKrKw6AXb3NLC4N+3XHXyq62rxR13/hMzdt6dy/kOTsvhgjpUkta0BHbBgbKTYLCVsOwkqFMGY9QLcMGBoz1Q5za7TAyEW8BTCTR5CBABU/efKhGqVr2iOqJWDIp1VoOpVcBVAst1dT8NhgRkBB4EwiSrU3AaWayUHz8sTUnuFFBHgE2W+tDUbAzXkf+UBUB1GEZkFHIFPQI+BealtsCNiZhXlQtdNUGrhpRTS2FTK0Cfm64a6ALyhOUuAN8uIzsGCkXAuQCCoF+lggGLxDaEGiBdAPJTDgZ+juhXygPdA6paSAoGkapR4zfEcSecildeeZWftxUrVzIxpedQWv1GsSIiQIMVgPvIBTABI7Ly+Fqo7oKypbAB/OhKgSYLICUMAkyaEUkCrPtvjZAAJMED9T8VA1BQbuV8A/qGAFh3QDAVMEAAjj/ldCyLLENHZyda21qdC4BesOYlS0SgrQ3NrS1oa2/DwIAqsVtbV4+b/3EHttlxNwZRavxCx0T1A2QxIen3d5UFhfWv0wCNK6BAThO+fwXWOg5AZwhIcDff3TRBCGT9fw2WRjEwtf9V6V5TjMc0DXKKgiMkitBQzX2VwliDItpvhTlGQ0x0YyC5fz2NBlUQVOelZHkb8yDXMcvyMSoiYMoEOyAPdhOk6a58sN88SK3ngN25AOT6HjmwCoBsK+ymBWMFooIDhezP3/VxkDuC6h5QFgfVeagaOwknnHQaXnzpZfT0dAOrBtDd1WWBn549C/xaAWAVgAcpADoI0KQBlioXgOsVIIMBg1UFVT0AcgEQAdgqrAOQ8PddX0gAknck+sH4OQ6fAKg6AATmpAAY2Z/VAAv2ghRIl4BWDKg2/AlEAJYtQ3tHJ1q1lEovWgv8khDQ79Y2NDerbIFVAwNY0d+PxYtrcdMtt3FlvczCCvxyWAYH3zFY2vgDXwFwKYRmKFJg0vz8ioGxPp3VH5VFYIIDDZCKoEEzqA8AWfQGlHnotsCqIVBNVG8Ar09AmXEduM6CPDR5kCWEPfVBLGv7Cch2wSzXu+leyWDZRMirJug3E3LNhcSnkfDFNCP7O6nfWfVqmo4FsC2FnZvAtRaW7YZjBAYGyYDe3sicYvxiUCq7VyZvugW7op568jl0tLdzxUIipSootZllfyv5a7CPGuQC4DTAB1A1ehIHfioXgMv/9zMCTCOhoBIQZgEk+j3XFxKAxAN8SAB+ClkA5Siu0PI/BwIaEhAAfCYBgggwARjDtfBPOPU09PZE2AVAPn+rAARets7aUvNJLWhtaUZ3VzeTgP6+ftTW1eGmf9yOfQ44BKPGbYTBKblIzS7maHOyjl0xofiNgqRa4CkAMb+bWAFXM8BY357/X5TVlZa1WYbAPj8I0mydj4oL3LKtsPcpWwvLpkH82wd6Ux6Yv4tPViFk86BA22AKZvRbCwf7BUQrAhRfYJSCoP/f5vprMmBJgbHwzXQD+iJWQLobYroDxDI5JZVc3XC9oWlIzy7E9jN3x/kXXYp5H3/CRXzIx79sWQ9b+c0c3U++fgn44rt+TuV8JgD3PYCqMZOQkuViAFzwn+kgaFoIu2ZCliSYSoBhL4CkGJEkwLrQBRAqAMmrAOiWvm4EYgBipAbaNMCRigAs61ExACalKnqQAuCUATlonabmZnR2dnKMAOVmUyW+fz/+BI457mRsPG0bDqijgMVcCpYrH8txAio+IVAsKEZrYa9aYEV8MiAD/wqjrH5BFgz4e1a6JAIS9I1Mb4BfEoRAK2GzTFmwm2B0K2G/u6DsMui3DyYiwP0DNGmwn6aNsFUGolsFRzcT8ufbmICAVW9/83LGLWBSA51bwAG/cCUIMmCIDjdJonTErEIO7iN5fr9ZB+P6G2/GFwu+Qn9/H/qW93ERKgJ+Jpbt4jlsj/0MGreUHIoAPIiqsRMVAdBZAF4zIdNCWNYFsKQgJACJfsf1hQQg8UwlVAB+OoWAuP4/W/TS+vfdAI4EjOP5DMBV4zCcXACnno5lPT0svcYnAN89aF12DbR3cJpWpHcZ6upq8fLLr+Gv192I3+w9i4GeCtCMzCtGFteSr0GpPlavPoApFKQJQRDwXRZAIDNAWPkyC8BTBGxMgKs6KAmABXtvunEPKBLARECQAQv+QZCPNc0AfllsAuDcAIGGQV7zINdQyHUIjEcAgi4C3y0grXtn5Qu3AIO/yB4wQYIB657LBPOxqGOnYEbukzAyF6mZhZg0dXMc9odj8a8593PfCXI7kbVPsSdce6K55Uc9f54CMHaSIABG4pcxAO67/S0IAAcBhgpAUoxIEmBdqACECkByEoACXQhIWPYxiwFJRYDdBfQ5jmMATtQEgK2vGC9gigvwp7WylWZ/03y9DPlqqX5Aa4tKJ+zq7mZZl0q0fv75F1yn/biT/oQNN92KLeOMXGq2U8w9BwjwDYmxZX913wCpAEgCIOMBbEyASAO0wXgimM4RAakQRPvqnXsgQAY0+PO0WEAf8zt1yzOugFgEIOAWMC6BgP/fIwUBAkABb7y8iQHQ0+x6OiDQ+fxpmv4dTA8UKYCuKJCw8C15oHbHzr1BxXqo9gBlOhABGDV2EvY78BD8/aZb8ebbc1Hf0MAtiznmRD9vBP6tweeMniH9rKnnS3/K51I8i61xCYBOAxRthKMi/wMVAilIkYMAQwKQ8PddX0gAknck+sH4OY6gCyCzoMKW9bVpgCIIUNYEiHIBGAWAgwC1AkDAHUUCon+bFy69lOXLm17o/F28rFtbqUxrG3ojvZynTcRg3ief4N777scRR5/AOfOUNZDKve0LVU/5itEoMcWNqNqgV0tAyv7Cl29A30r8AuCjUgdFHEAwQ0BY+9FuAhkL4JMAdgnIgEEZNBjHyo+apuMAlNQvYwPMfOEekORAzDNKgAkE9GMERGaAmSZ8/5IEuMp/TgUw5IJcG2bfBPTUVZJS+CjIr2aDydhh51/jyqv/irnvvI+GhkYs713GcSLd3UtV/Ih5RoLPjQb2WPPNc8mAL55RRQBaLQGYI10AlKpprH0v6l+nBoqsAFsKOIwBSPh7ri8kAIkH+JAA/ITSAI0LQCgAUhEwVQItIdDLchaAUACo6I+1vDxrX1hi/N3NVy9p8YLWL276tIoAuweauddAd3cXlvctZyuQ6uG//+GHuOX2O3DAwYdh8rTp7J7gev6p1PSlxHbd47bGpBJUuvRBWShIgr5yA8SpAyBrBnjgX/Md7gD3nd0A9rvMDBAxAIFhiUAwODCGAuDA3pAA9d0CugV+PxbAkgAbSxBL+g/EAmglwKUPOreA25ZSFDivvlgF8lH0/i8Hp3G2x4SNpmHmbnvi4r9cjtfffAsN9Q3o7urk2vwUX0IkkOJEiGBa8Dagzta+fs5iWvk+QVDPllYN9LNp5vf2RgIxAK4UsG0zbAIBjQtA1wdwLoBK7iNAhZvCQkCJf+dFkgDrQhdAqAD8JAiAs/6DAYGBrIBqowAUWAWACUBLi30Rq5esAHppbekXrgF4Qw4s4AurzGxHWXYk+SowoHmRnh70L1+Ovr5eLO3pwUfzPsYdd9+Dw486DjvM3AMbbLQZl3SlanwpWYXIKaxUefvlNTr2YaxrTiT8+bahkIkTsMDuYgFMvn4U+ItYAd/yFy4AExCoiUAwHVBlCawhBoDlf00GymIFAso0QJkWKAICLdgroHbZAc5SX1NwIAE/Dy7ta7IHlKvCFBVSRKOKOwOSWjRoWAbWG5bJ0fybbz0D+x5wCK665lq888673NCor6+P7+Xy3uUcFNrc3ITmpmZNCp3UbwBbPUMawAWQK5Kgn0NDLr3nyBFLt02lMs257wFu2ezSAEUGgCUAMWICrAKgCMBWIQFI+PuuLyQAiWctoQsgOQnABeQCyKd6/MLiF35+NZzV79UEoOnV41UMwMmkACzlqGoCZ2lxmRetIQT206gDxtoXQO9UAWm9GcvPveCpnCsDhO5AGIks4yyCgRUr0bN0Kb766is8++wLuOTSqzD7sKOw3cxfswtgKNXqzyzkGvf04mbg0+2KyW2gCI+uN1ARSAO0bYZ9sJdlc21dAC890BGBKOnfuAs06LsMAF8V8L5bRSCaHLgUQDHNkAA9lH9fKgEyc8B8J6vdkYNgQKAiILpEsv4kMpBVWM69A9Kyirha4fojMvn75E23xF77HIAjjjoWN99yO97/4EN0dnRyLYj+/l5EIhF0dXXzfV3SpNQeA9Ce1W6fJQn6vqpknxmPjLrtRBNL2pdqBzxHFwJKzaJugMYF4ABeBgEGUwF52eIKpGSGMQCJftf1hQQg8SAfEoBkjwEQCgADvwB6O03XCLDugHEuC4BKARMBoOYqmgBIoPessyCYB75LoiBf7J615/127gTaL5EBJiCtbejq6uRuhCv6+xhgGpc04r0P3sd9Dz6Miy+7AkcfdyK23Wk35BRXIS2nGCOyiviTggoJvKg8MVl/BM7qnF2pYZciGKtMcIAE8AhUCwwqAh6w+8WBfPm/JoY7QAQHisHpf1b6d2TAWP/O4vcLBgV9/4YI0P6o2qDLYqC+BxV8rVQZ4yKunEe+fHomqM9AzfiNsNe+B+K4E0/F1X+7Hq+98Qa+WbSI7xulehLY0n2itDxyHTU1NbGbR8rzcZ8Xae1bRSm4fPBZEoF/lhz46/ZGIhwDwAoANQNidaPCTwM01n5Q/tdlginIMVQAEv+u6wsJQOJBPiQASa4AUEc+WQrYRPt77YFdoaCgAsAugJNPZ4tbEoC4IwrY47/k4w+pMPjWn0klNPECpunL0u5uDvCihjAUTEZg8/Enn+LxJ57CVX+9Dn847kRsud1OKKsez+4AspZJts7MK0Nmru71TtXoqPws1fjXbgPbIInjClxKoRc8yEP4/4UKECQBnvwfUARMvICdHtc9ECNDwEj/DOiSCDj3gd2eDITUgy37gnKut5+eW4w0SsXkRkKlbPHT/AlTNsesQ47ABRdfivsfeAivvfYGp+uRa4ikfQJ9ek7IyqdAPkXamtFMlfo460NY+j/42Yj1nKz9MAQgmAaopH5XB8CvCWCCAjUZoCyAzDAGINHvur6QACQe5EMC8BNSAESqnyn1q6oDCuA3dQJ4/njVDOjkPzkCQLnYOlDLDErT4lSt4AvXTlOkgcDa/TZD/SYL0c2PP2iZFrFtKgNryQDnilPsQDuD0PLeCAZWrkT30qVoaKjH55/Px7vvf4BH//0E/nb9jTjrnAuw+577YsLkaagetxHKajZgkMzIK+NaBBS8RgCYkVfOaYhkNRMJMNUKXdVC2dmQ6v1r1aDCrx7okQJqGmTldaUiRJUL5mVipw5ad4LnelDdDE0dA+WyUPPpN4EdSdqUijcyRzUn4syKrAJkFZbx8hU1EzBu0lRM3WIbzDrk97j8yqtx86238zWjzIzaxbXobG/HyhUrsHJFP3qWLUUnWfmaHNLzQQRNEkV5v7znwns+5HMlnw2xrHzOPCLqPzv2GfkOAkA1CFQ7YBf4Fz1kgKBWBdgFEMYAJPpd1xcSgMSDfEgAfmIEwGQBeGqAiA+oci6AkiqtAJxyGnqW9iirThMAzgYwL2V6ARtA1u2BJfB7L3O22mMBviMFHqHQ+/CJht6e3XeL2G8zWogQkOXZpMgBgVNXZyciyyLsMiDXAaU00rnU1TXggw8/wmNPPIlb77wLZ517Afbc90DMmLk7tt1xV0yethXGT9oEo8ZvxFY/tfalPHYCToozoN9cuCiXuvSVsRVNbgfPCifwZVnfEQAF5qZwULTPP/p7dB8AU5qXlItMbb1T/XzqHDiCOg5m5DNQUTVHioug4yMXR/WYiRg7cWNupUu57Dvvuif+ePzJuP6mf2DOAw/h7bnvYtGib1FfX8/Xia4dZWT09vVyWWdz7ZpJ0m8x5MuAuHsWJEFUz4a77/I54XXNfW0R27DPl14mihyI50AutwaVqndZD+bMeQCVAQUgN1AK2LkEZHaAms8ugJAAJPxd1xcSgMSDfEgAkp0AVHryvyqxK7sDykZBbhrl3ZfoIMDjtQugXTf5aZEvav1SN1aYenEHrD+zjAbqKFCPB/QWVHzC4cDfgIghAQ5Q7PKtLWimZdkybVJ+6NYWdHR0oKuri4vO9PZFOECNAh3JlUCV59o6OlBbW8vR6y+89AoefPhRXHHNdTj2xFNwwOxDsfPue2H7nX+NrWfsgs2n74Apm03H+Mmbonz0RCYAqZnU9reQrWyqXTA8s4CzFGgaWZ4p4jfNp99EJFIy1aDKeORn5+UyCxjQKduBi+hk5LNEz9NH5nMJZQpupPz6SVO3wKZbboetttsJ2+64C3bc9TfYZ9bBOOwPx+HMs8/HDTfdjAcefgT/efElzJ07F98uXszR+dRRj+I8KNCyd3kEfcsjXHqXrpNK/1QBmS1NdG1Nup65n5LMGQB2QOwTNEPw3HdptbtnSBJAQwpaAtMcMXDPh3z2HJk0zwSdH2cBMAEoFAQgCPYBJcDEAnAMQBgEmOj3XF9IABIP8CEBSGYCsNgWAiqxFr2IA5BDpgBql4BRAIZlFuD4U0+zLgC2+KQka4HdWW3GKncvZvHitpagAHBt8Tky4JMFuz39gvcBXoBGgAzI9Qz4qGMhZYBSDZuwpEmRgiad3tjZ9Z5VgAAAIABJREFU0YHu7m4GxJ6l3YiQ5RuJcIEisoD7+vt5mS+/XIDPvpjP6sGbb83Fcy+8hIcefQy33n4nLr3iapx93sU4/czzcPhRx+KAg3+PWQcfhv0OPBS/m3UI9trvIPz2d7Pwm30OwK/32s+O3fZUn7vr33vsvT/2/N0sHvseMBv7HngI9j/oMOw/+1AccvgfcOoZZ7Mb44JLLseNN9+Cf91/P55+9jm8/tqb+OD9D/DpZ5/j8/lfMOGh47YpeMt7EVlOpGcZlvZ0o2tptwrW4+ZNKlhvyZIlCvCND9+T2H0SaK14Qeg8EmfIggVjd+/devKZkG4hB/ROCXD31D0jklDqZyD4TLS08P1UBGBCIAZAgT4RgSg1wGYI6GUoDTDMAkiaEUkCrPtvjXUSfQAhAfhfIwCqHbDx/ROo86eMAzDWv80M0ASAgwBJAfgTAwUBJPvbJUhb8JcvegP4/svbvbj1NCH3mt9O0g98yiFcCdYyFIBgfweIiVsnGpA4sFDHExD4NS1ZgiVLKEe9iYkCxRqYiPKOjnb0dC9lC5kAhUlCby83rVk5sJJb1a5evRoDAwO8vyWNDVjS2Ii6+gYsrqtjef3rhV9jwddf48uvvsIXX+ohv3/5FRYsXMDLffP116hdvJgl+cbGJWhoXMJpdOSHp6DHVatoDKB/RT+W9/UyYaHCTdRvoadb1dI3KXXKT9/M52TOVZ2v+s3uE5b1A/dIyOtB0udAV4B31PUX98m77wLshRtAuhQk8fPJogN6++kRC58IOgIQDAJU7YhZCTBqAAO96AcgXAOqFHAYA5Dod11fSACSeyT6wfg5jpguAAZ1Av7x7rvIBvAyBCwBGM9uAIoBIBfA0qWaAGhwkL5aZ51LIBcvZe/lHQCOIMgLAPDWkYARsPB9AAoShsBxeb+lNSt81FGAo4LblBtBBx3qwENrBRvAMhHt7W1c3pjUBCIKBMhU8Y4KKpE/3UjtZI0TeaAhv/PvXuWaYPcEr6dGT88yjslQbZlddoTpsWAIkjpOd8yG4Kgh7528Z9KFIq3nwLX1rrPwvQemSQLh30s3T15rX+6XMQU+sQwSwvjkwD8WdgHc/wBGmUJAIghQAb74DCoAdrkwBiDR77m+kAAkHuBDApCkBGA18MXCRTj34suRxb0ANOBXfYcrQBQFKq5WgYLDRxbg+FNOUwTA+IGJBOhI7+8azfHmcbCeD65RgK+nUd93BxjGQl3L/Yp9xD2WOISDlud1mlUMAY9YioTZPgceqsp2ZGEbK7vZgLFxN+h8eBpqOW2R66BFOY/jFrgYkgZwvvb0abazRH2yUkHrxDrPaKt+jYPjJuS6a3Ov9XmadWJdJ3MNo56dNR3XWtxvuj9RpCR6HTq2HlIA5jyAqnETkJJNBKDaWv9mKDeAcwmYYMBsSQCoFPC2O+Otdz5EfxL83/+cRyQJsO6/NUIXQBI8UD91ArByFbDw28W46LKruBIgl8Ml6Z9HNOg7d4AMFiQFYDyGjszHH48/lQlAOxEAE/ltU+8MUOoXtbYuLVgFgYFf2CZSX303FqkCSjfNrKsAT+/LWq9mu062dta5ARkJmG7fLnJdZAzoaZI4qHXFPvQ5u2WNha3PKQg4IiXOLCvJgj2flmY0tRCIxwJVAvkAIQkSj8D1ddfIv072GKwqII7RHpNTDdQ19Y/d3h89T56ru456nnd/3f7s/TLn5F0LOU0eu3lufIC390JsWy1ryJu7vzSflBjqOEmVANOyCjkNUFn8PgkIEgJZFlgFAeZzlsi7H8xD/8pVCf+//zmPSBIAd0gAQhdA0hCAFQOr0dregb/fcicy88o5QtwQgJLvIgD6O4F/Wc0EDE7NwVHHnMi+0/a2VrYyLdhbAmAkZgfSFnwFyPmgbV7a5gUtXtgmt99azwJIA8Bs9u0IRUsMEiLB3h2vJAQGQKOOWe7HHL8FLEFWPALjQMwpAD5YS4D1CIIEY0NiPGA0wC/Ih11XAKa9JgZ4BaDbayCPyydS9tqYeXa7Yj/esYj15fkGzt+SrMA990ldDDLibce/L/aZE8t518Oefyu7AG659XYUlY3GyNxi1fMgGANgwV+TgigCUInhGXnYfa/98fkXCxL+P/9zH5EkAO6QAIQEILn+KZb34/6HH0dGfoUt6qMIgCQCMi7Ajwmg+WWjJmBoWh4O+v2RLDNTxT0iAO5F7nzL1kKVll7wRS5AxL7oYwCIpxB41qUPHkYeti98QQg869YDAWExBtQJCY7OzSH85wLUHVAGrV4JQgHS4IG7AH+hLjirPahsSAIUTXLsMtLCDlrgUlIXxMGz8D2lRoC2uC6SqAXVElkISMYceOBuCUpg++aYBNmSJEZu0+4zeE+84xH7JPdKSwtWrOjDXy67AsNG5iKnQIE5V4AsDvj/g6oABf/pOAFSDYamZXFVxEW1DQn/X/+5j0gSAHdIAEICkFSDVIDHn3qWK9l5Fj/l92vwjx8PoCoEltdsgBGZ+dj1N7/Dp59+zvng7G/2QFZYmBKwgp8ieE5+xh7CevYkXB984y0vgTnucpK8yOOxboz42/bUARloF2d/XiCeVAXiXCMH3D6IRm1bqhrB85LXWhCg2NcjxvWLc8386UECIpSSqG3Fugbx77FP4uIcq6ek+ARNLkfnT88tBbFSXYNjjz8F6w0byZY/9YMwYK+sf/qs5Gp/6rtUBJQKQC2EB40YiWNPPh1tHV2hCyAkAAgJQEgAkmqsHFiNp555ngkAV/bjwj7aty+LAkk1wBYKUvOpNG5aXgmmbrEdXnjxZU4riw/aP3y0fM9lW370PtYMRmu1re+xfNR+vte6ccD7h+4/uO21Pp6W73eOP+JZWBvC8H2fDyIAlJHx1YKF+O0++2NwahZySyoF4FfGt/4Dg6ow/mLQCFx5zXUccEtut0T/v/+cRyQJLPeQAIQEIOkyAZ574VXkFo9SUf02CFBL/tV+ZoCrEyDiAKrGc+nYnJJqXPO3GzgtjYIAqXhOrJcvxwd4I3q5JhvpriLc473IaTkTRa+i21VpX4qkV5Hxbp9yv8Hfqvpf4FiaxKc4Hl43uOx3nmNgm962VHS+vBbm+GyWgHcMclsyUyB4rAYM9TXU86LPfU3DZA3EuVextheVpRD7+pjshfjPgX9u333cIqPCLB/rmsn7GphOdR2olfSz/3kBE6ZM42qMZMkb4I+29iv97yYOoFgRgHV+NRx/v+UO0F9v34qE/8//nEckCYA7JAAhAUgqArAKwNz3PkLl2MnILx9jLX9T4c9G+gvL3ykDulhQ1TiUVo/HiMwiHHjoUaivq0N3V6euEmdesC6tzYCel+YmXspN4mUuX+BqHbms214QnC1AG4AS06KWEal1anrwuPTvKEIjz8cHS7sNu38DdiJlzx6fJir23A0gSYA0AG6ONTBdly/2z1MTC536Z4oVOQB027f3xByHGYJoBAHVgq0lFgHyYsHWnKu+5+aYvO27fZj59pyCZMLeW3e+al+SAASeFXts4rkSxMsSrZZmdHcvxfkXXoJh6bkuwl9G+9t4ABcQGFyGSAC1EF53cBpuvfPekAAkwfsukgTAHRKAkAAkFQGgGIDm1g7sP/sIrhVfWrOBCAaU0r+K+Hf+f0cKTOXAnKIqjNtwEzz82BNcoGZJI+Weuxe8ffkKMGuKGma6AHxTm18SB/2yl+va+QL8LKB4wC/WMd+tJe7IhgU1c1wCOByZcccSzOt3wORbpJYMeAAcOA8Lfmaa+O1dP0c2HLgaEBfnJ4iIvNYScIPn4AiYOG95nOZaCjIgCYQkaPIaeyTJU2qC+3HXStZAkCBvlzXz5LnJ6+I9O4JQimersaGBCyh9tXABdpi5O4akZHOjJgZ6UgDI36+DAHPkd28oRYBiBjJyS5BXUoMnnn5eE4DQBRASgK7/CgkI6wAkAYD+L6kAf7vhH1g/NRsVNRMVsFcLnz8Bf3VsNcC6A6rGo7R6HNJzS3DkH0/kl2xnJ6kAjT6gS9D0XtaSEDhp37cY44C9nRZ8+Qd+y+WEdemRBAlskmgIQPKG2IcjE4KAeCTDKQlyHekKMBarB1b22sWyoAV4xyBEQWC3Vm8UmEeTrOhrIV0l/jX2rfUYBCNgeQevn7tWAStdPiuBZd1+BbGKSSr9Y/QVJXGOSxqwYkU//nXfA8guLOfOjZz+x/K/ywBwgX86LkCqA3oatVxeb2g69t5/Nppa2zkAMIwBSOy7LpIElnuoAIQKQFIN8kvS35333IehI/M4pa9UF/exvn8iA99JANRyWYWVqJk4FY89+TR6eyNoalqyRjB2L2Bp0QYBL6gWOGCJsmg9shGbYEh5PDYBiAZuaWF6hKQ5nnUtrWqffHhgF4MIBUmK3a93fELq977HB295LWMpKDEJgLeMdGXEuWfBex0kCMH7HTgnj5xF7T9AygLXwhIQ7/7HI5z+9V3StISDV999733ssMse3EXRyPxRKYBa+jeA78cCqOWLy2uwzjqDcMqZZ/P/F6Xb9q0IFYCQAHSFCkCQBCQaBH/OwygA77z/EaZuuT2yiyq5sI9SAWRZYOcS8D+jR3peKfbabzYWfbuIuwPW1zdEy/VxvkdZ2Qw0ikREyfdR4BALUKPBNRZAKgswDgEIWsmxLM0YQBXPao27/wCImvNbsobr5KsmTd8xlEsmaro+75jHGQ+AvX3698d2Tow7ou9F3LGm6xoAdtrvEqnUxCUA/rYbGxs5dbW7swunnXUOUrLykVVQZhsASReAD/oyE8AFA9J6WYXlWD8lC3+78RZBABL///5zHpEksNxDBSBUAJKOAJAKQNkAx550Gn45JB1V4zZE6ShZElgXBaoOxgaMj1kWOK+shknE366/Cb3LItyMpqGhUQCFeWGL30v0C5y/m+lL/MHLUIc7M80HSOrK528n1j78Y/C2odcNgqLp+hcfVNWxedvTv+2xyOX1captqm6C5rx5ebMtcy7iuOSnOWZ7Lcx2g9fWu5ZxjiXqevv7iyIM8lrJayCvf4zrEnXNA8+Dd73suZnpS+Kerztntax/HwLPk72fqsMhEYC+5X145tnnsMFGmyDdVP6Livz30wCVK8DPDMguKkdRxWj8ckgqpm6xDRYtbuCS22EGQOLfdZEkAO6QAIQEIPn+MZb3s5Vy/U23IT2nRLf4nWBB3nT884sCaTeArhmguggqIkAZAXmlozBuw03x0COPYUV/HzdgoRctAwQDnXxZCyD0AEMtZ4HdDAsWbn0LoEviEQa5bbWcXdYDkQAAaVB2oC0A0CMM+jglgArwUecslzMAaY5DLCuPxYJqgIREkRVzTvLameN319cHwOA+gsAcuE9m/5agBK6NR1rkPgShMPffHnM0SfLvWQC0dUtiuy97THI5SUz0PHFc9pipZXJ9A/r7+vDhRx9j6+13xoiMvIDfXygAXuEf99tzBxRWoKhyDNb5xWDse8AhNvo/9P8nwXsuknjgDglASACSMxtg5SrU1i/BltvvjKHpeagau5FuDuTHAJgKga5pUFApcGpAWk4JNtliO7z00ivoXtrNKoACdD0CQOmmB0HVveyD1r0kE8EXvSUBwhp3gOjAw7e6A9asACi7vAYiO8/sI2j9BkHMgJsBfUGGLDAGiYAESwvkPjGyQCwseLNP7zp4oO3Ih0eEAtuSFrQ5RkmifDIht+GuvTs/uV23jCVK9ryEhe6pFWadIClw98qpBZKwuOOS6lJ9XT2WLu1BW1s7Dj/6WAxOy7bSv1/4x5AAsvo1KdAxAV5dgMJy5JeOQnp2IUbmFuHe+x9m91oY/Z/4d1xfSACSdyT6wfi5D+MGoL/jTz0Dg1JyUFEzSVv0WurnTAA/CNBVBfQbCJm6AEWV45GRW4aZu++FD+fNw6qBFaivr8cScgdYi969yKW87yxFX66VL38Jcs66czK6A0lBDiywOItZEg8HruaY/OOQZCMI3hbQLVEJzhegKPbj9iePTwCanOft1wGi/Qyei3V7BEiHVBWCJMSztsU2A8fqnUvAwnbrRN9jt65P2jxyEyAx7rtPKLzlvfWF0mRIiSAC9fW16OnpQVdnN8467yIUltUgK79UW/962Ch/CfouKJDIgAoKVIGB5Pdn+X/QcEyZtjU6upaG0f9JNCJJgHWhAhASgKQlARQHMO+Tz1GzwcZIyS5CxZhJKKpUHQIZ3EUMACsCOlVQxgI494AiCgUVY5BVVIHZhx2Fxd8uRn/fckUCYoBK/CGBJta86OkS8OOvGwDztTqWNR2jsz7jLudtP0Auoo5/TcfkE4JY6wevn7Swv+v6rfX9kWQpzn2Ity+rogS+f6/jCR7bd9y/xiUNDP5d3V1Y2rMUF158GXJLqnTHv2rkCZCXw2UEaKtf1wGQ5YALSquRll2IlIw87rBJNTYS/X8djoGQACSarYQKwE/nH3HFwCoc+ceTMTgtR2QDOOu/2LoDTHyACAAMBA0aolBYMRY5xVU46NCjsOjbb9G7PMKZARQTQMWCol7Selqj+R5jGZpG86nOgPottsXrNKLRzLPL/BBgb3THIva9dtuidc0xiHV5W42xzz/OucptetfEXAfxaY7XgZ7/e037i7vcGs9L/451L+2nuBd0rPJ47b1cu3thzzt4j+l6xlrW3MNGsvxJ9u9Ga2srLrzkMo5VIdC2fn8eQgGQJMCoAKIlsHQJFJbX4FdDUjB5063RsKQ5rP+fZCOSBFgXKgChApD0KsAH8z5F1bjJSMkqRuW4SQ702eIX4B90CXiVAl3QILkDCsvHcKnhfWcdihdeegVLe7rQ3tbCQVgKAOhlroHC/NbA4ABPvfAdqASAUANqrHWYEMQACLWsW8+sY9c12zFAxdsRRMXuI0AOzHbkvJgWafTxxzpXH9Qc2NprZM5DkCh3rG5b3v4MobAAaa6VuR9iXvAae+coiVuQ8DjyZe5DkDDY4zfT4pEDcQ8NgbL7tMsKciLWb2xo1JX+lqGluRXnnHshisprkJZTzG17DfBz1z89YqoB1h0gSv8WV7ILgWoHDEnNwe1334uVA2Hhn0S/z/pCApB4phIqAD+9sXLValx21fVYPzUHhRWjUT56ggZ3nwAYl0CQAHi9BETzIFICKDBw4823waOPPYneyDK0tbWiob4ejY1EBIxVrMHHfFpQktasAHULhhpwNTC43xLcYpAEnifBzQdCadnabRtAssdp1pPkRIClBL0gwOvzMMdjz9uCp7gmnuVu1jPblb/lNfD3YZZxhMHs279WUqWQx6SWcds2v6WlbbZlAd9ec3PO8rd/fhbEPRIm7ok9P3f9vGfA3g81r6GhAc1NLdzl7625c3HwYUdxtH46g3818orXggCYyP8o14Dy/1Plv3UGjcDMX++NlrYOTv0LI/+Ta0SSAOtCBSBUAH4SKkBtQyM232ZnDEnLQ8WYDVUmgLX6o7sGOiUgON2vE0AdB0dkFWHClM1w1933oKOtDct6etgX39BQ74NhgARIC9kDJDtPWOfWepVAK6xQAYIWwAxhENt1wOPvx1j2UqXwtxWYFiQKHmlwoOUfV/BayOMXrhJ5jeR5e9sUgC3XEce3JIo0yXX8ayLJhwHtaBJhro+vRHhgH7gObns+EYvenyBhwWfEbLuhEQ2NDejoaMeypT148qlnMH2HXbB+SjZG5payz56BvqTKkgD1KV0A0jUg4gBsDACBfw2GZ+QhM68Uz7/4Slj4JwneY30hAUg8SwkVgJ/mMBkBDz36JNLzy5FVVOn1CDAuAUUKNMhbhUAHC3pFg9z30uoN2CVA9QbKaybg/AsuxcKvFqCnZyn7ZRsa632r01rfQetVzPcsQkkGfKCPAssYFrEHIhLcpMzsgWfsfcUEtiDp8FSCGPOFpB1vX+7cBYkR23d+8uCxxbieUlaPUhSEBC+JkifNx7jmgXOJut7id9QxWrUm+v7I8/XICv1uaNSBpk1Y3rsc3V1duO2Of2L8pKkYPCKTQVtZ/hLgDfATCVBDWf6mJkAMIqC3k11QjnXWG47jTj4Tff0D6OtfGVr/STgiSYB1oQIQKgBJP4x0SZ/Hn3oWBqVks4xPfQJMcyCfAGhlIBboS2IQqBiYWVCBtNwS7LTbnnj8yac5LYvqsZNkW1tby59R1vqawDvGiAWYsZeLt62AZB7n+9qMKBme/dLRIL5224hHLOIc+w+4ZrGv+RrOWwC8p96scXvBc459Dby4kDUce119Perq6tDR3s5VKD/++BOcesaf2dofROBfWsnfpaXvZH9HAqwbIAY5kPPzS6vwi8EjsNX2u+DbukZWz8K8/8S/w/pCApB4lhIqAD/d0UuugFVAQ2MzZszck4ObykZt4GUC/FACYNoHl9VswNkBFGswaeoWuOqv1+HLrxZgeW8EnZ3t/CKn0WBe8A0NCjT5d4Obzn5eNU3JvmpQvYElNE0ux6NBrx89z26ft6PARu1HrWPBj7atAVzNU75ms5w6Hn+bDjj1sQsCoJZV65njd+dkjtPfvwlss+fVQOuL69IQXI62ZaRxc9387dtrQsvwtsw1d+fkXyP/OOiTlwsSAH3v5HnbayWP11wHcS184mKusdmmufaNqK+rQ0tzCyK9ESzv7cVjjz2BrbfbCYOGZ3GkPxXpoRGU+n8IAaDAv4LyGgwfmctttP/z8musmi3vW5Hw/91wDIQEINGgHhKAn/4/Ir3M6O+lV99EQeU4jMwvQ8Xoic7HbwFfBgYKcmCrBrq4Af6uAwOJDJSPmsi/advZRVXYZ/+D8fobb2L58l5+idMLvZZIAKUNGnDR4GR+O+DTnzxNLKNBRoGPWcatI4HLAKlaz2y7MQp01DJi33aanO+OxQMsuW0N8G7feghQj96mO097fua72Z8B5TVcGzfNgHNwO+76xbpulmyIc3XnIsiVvU4+mQqeuyEkhqQFr49PShz419Upq58aTw0MDODz+V/grHPOR82EjbHe8Exk5JVykB7l+TPgs89fgzl951EphppmiIIXGKiJQGHZKK77v86gFJx30WXoH1jF0n+i/2fDMRD3GiQa50IXQJyLED60yR8UeN1Nt2F4ZiEKOCtgkpXxPbDXioAsCiRrA8QKHuS4gKrxHBtAJCA1qwgbbroVzvjzuSzfUtpWV2cX+5rrauu1le1brx5YSmCxy/ig5ixMAeKSHBjr01rXxqp361pglJazAGbveIRl7oGbATWxb28b1moXy0Qdpw+QElx9guCOxSopHjAHlpHnbFUFpw6odeW5uGP1r4OZJxQOQaqs0hE4b7uOt6xTJIgQ1tU3cHEpaja1cuVKfPP1N7jpH7di2xm7YkhaNoam5yK3pNqT/G2lvxIN/p717wDeBAdGKwEk+9M2R2GdwSOw/yFHcMU/qp8RRv0n94gkAXD/t8Y6iT6A/+ZI9IMRjjUTAP7nWd6Pk/90Noak5zHQl+ugQJsWaAiA/fTLBHMhIVs3QAYGOiJQRg2IKsYiNbsYI3NLMGOXPXDNtTfis8/mo7tnKdra2pRboL6eg7wIBDyLOQDuDfEsdAHY1vqXAG7lbmH9W0Ih1QcJtr7F78iGPIaAVB8TjAPWriUpwWWcq8FTOrzvAVXAO06pYMRWRqKunbhWUSQlsG3vWkcpF0HVwVc1/PMT162Rqvipe794cR2am1vQ378crW1teObZ57H/Qb9nOX5IahYyC5TVTzn+xqJna158KvlfAL9n9RtyoMiCIQoE/lTwZ931hmO7nXdHbcMSrGK/fyj9J/t7NJIEWBcSgJAA/OQGvdxWDqxGV3cPjjr2ZO4VQMBdRiSAI/5NimAgFdD8ltP18s5tIAsHuSyBgvLRSM8rQX7ZaOyx9yzc+I9b8e23i7FyRT+ndVFQmCUCDQ2o18MBCU138xrijDXNW/OyatvfOQjE9DF+v2FIRD0a4+xLTW+Mfaz15pjdutHXKDjcNYsHyvVRJOuHje8+luD51HPzHiJ9VOKZXESUNfL8f17CSaeeicoxE7kQj2rlW83gz4DO0f7VqsyvdgFYN4CV+qVLwBEAVgmEC4CWpZS/XwxKwaZbbIP5Xy603f4S/T8ajoGQACSalYQKwP++K6CjsxuzDj0K643IYrAmJUApANEEQHUSFIBvYgZ0aWFbXjhAAkwJYepDQKVaU7NLeF+HHHE07r33fsz//AuWfTs7OnR5VxUs6MhAvQU+AsIg2Jj5arr6tGATC6yt2uADJa8nCIhaVg0LwLyuWIani31488Wx2OnuXIKERn3Kdcz23aeymCW4++dnr409b584yWtkzinWfuISCXG+7poErpe3HXNf1G8VCKrWb25uRiQSQVtrG55+5lmccMrpGDNxY6RmFyItuxjZxeUoKDNgryx6CfSKCAglQDb+MUAfLAlcIsC/vBqDhqVjwuRpmPvehyrorz8E/5/KiCQB1oUKQKgA/KQzA0jubGxqxe8OPAzrDctUgXxeYKDpEeAqBHoBgF4r4WDWgP6tAwQNsSiqGMOWV0ZBOSrHbIi99jsIN9z0D8z/fD6WdnWjZ2kXWltbFGDUajJgrF8PWDQYamC1QwCaIREM4sL6pHUcUdC/JWgGAdS6KYQFHiQDHij6pEUdkyMq8jwMwbDHZa39IDnwj12t41vVfF3sOUtSY/at5geJlCME9TGurSQJ5rpJMqPPwSNXjqiQsrO4tpbvY1NzM1fwW9rdha+/+QYPP/o4jj3pT5w1kppdhMy8Em7GoyL8naWvAD746WR/6wYwFr8pBiSDALUCkF9Gln81V/qjAlavvTk3rPSXBO+jvpAAJJ6JhArAz9AdsGo1mtvaMfvwY7DukHSu7kfZASWVrlGQiwvQnQMNwFcH0wZlwKDOELDpgooMGPcCrUuSbnpeGXcq3PnXe+LSK67BO+++j46ODvT0dKOrs5MLwFBwWF1tLeoblDJghmcVa/BxACc+DQnwCIGwhO08AcjCGpcKgwFpA3joCfi6AAAgAElEQVQOBOX29HQR3+AA2hCEAGha4JTHEA3ujlA4H7rdl1RDxLEZsuBt256v2Ya8Lv41tfsSRMvNl+qMIxm1dbX4dvG3/L2zs4MrRHZ3d+GLL7/A7XfehX32m43qcRtiRFYBRuaVMjgTMVS+/mpV3Ke0Sn0Grf+oQe4AXymw/n7xm4gF+fx/MWgExm64Cd54+z2sCmX/hL+H+kICkHjgDgnAz5cEkDugs7sbhx55HH45JBOF5aNtYKDn3zcxAl6GgAP0qKyBWARAD16GSEblOK5OOCJD5XZvvPm2OPakU/HAQ4/g408+RWdXB5b3LkNne4eyJhcTGXDBg9LaNoAkAdyBm1AQgta4sMCd5B/wtwuiIS1mz7IOWP+eFS6A0ncjCJCV6oMAekkOpFvB7de38p0K0RCTABhFwhGXGARAuhLk8UmXgjxnTt8ja1/dn+aWZvQsU6DfWF+PN998E+df/Bdsvs1OKCwbjWFpuRiekc8V+AjA6d7nldKnAn0T8KcIgFACpM/fk/81AYihABApIEWBBln+m265Pd794GPr81/enxz/i+EYWOtrkGicC10AcS5C+BD/VN0Bq9HdswzHnXImhmUUILu4igMDyV9vmgV5rgBbRthVBIxZKCgqhVDXDagcG9VsiACAAr8y88u4UNEue+yDv91wE96a+zYDP1UXpHoCrS2tDGi1taQIKDeBIwTCMg4Oa0X/gNGwtttaw/6/Y1jy8kOP8UcMqwSscYhj0/n6VLCnrq6Wf7c0tdh7RI2hPpr3Ee66+14ceOjhGD1hCsv7w9LzVNc+Sr8rq7HAbK1+YdUzCSj1p/lDxwJYF4AfC2CyAfLLVJ+AdX45DDvM3AMLvl6kwT/M9f+pjkgSAPd/a4RpgEnwQP3cBwUGrhhYzQWDLrvyWqTnlnKTlfIxk5gEGMnf9A/w4gGMayBKBQg2EQqQAO/7WN4GAX9R+Rhk5lcgo6CCMwc2mDwNBx16FG665Ta8PfddBpsVfcu5A2FLS4uWnOtQW1vPpEApBIocOMBywYW0vgQymucDnV7WLmdIhlqOPu22AuvZfRJABvfhbVMch17WHLMqgRt9nGoZsz013VNCxPa5oE68Ywtsw27H+22WdeuYao58bHp5iuLvWtqNvj4C/RbM+/hj3HPvfTj1tLOw+dbbMyBT5b4RmflcZ59a7VLrXgv6BPB6WNmfhwJ4IgFquosBcKpAkBj4bgEO9qsYzY191h2cxvEmDY1NWA0g0tef8P+5cPzwa5Bo0A4JQKgA/M/9A5NF1L9SNUC5d87D2GjTrTkiu2zURJTV6N4BUZK/31LYgL3KGpAVBAMBgpIACBJgiEPpKFp+LFtwpAgQIckpqsK0rWfgsKOOx5V/vRbPPvccvv56EXrJRdDZybnklG/OYFlLhGAxS9JMDhi0A2ApLVlDEjQY+gTCfZfgFzUkwDKQu+06cJYkwScLhnS4/QtAFsfmtiH2Ibcnl/P26ZQSR3DEdG99dcx8Db+l61jLcRiURkgR/G2trYgs6+GmTETKbr3jDhx70inYbqdfM3iTvD8iswAjc4tVtb1y5d9XQK6G8/U7AmAUAaMAEBng5Q1B0KQgGBjIKYLS319Wg+LK0UjJyENOQQXOPPcitLR3KPBfHoL/T31EkgC4QwUgdAH8D5IAlQo1AOCDeZ9h19/si8FpOSgoH8MNhExgoHUBeOAvyIAMEoyXHijVgYAiUFRFQ+2HaglQcCKpAdnFlRw4mFVYjqlbbIMDDj4SF/zlcvz7iSfx4UfzuNwwRZq3t7dzillzc5MmBbWoXVyrCQFFpdcqS95ayxoQ9XdVktb5thXw+5a/Wt/I4Aa8BZiadfVyZrtqOwb0Bdhbq92Bu92e3o9VCATIG0XCThfHakrryuOTgG/OjbdRS9enVsVZUMnmujpOzaSsDJL0KSiTPj+fPx8vv/warr3h7zj8D8diux12Q3HlGAzPKODqj1kFZS7ormyUCuyzAK9q+FuQl/J/qZH9lfTvpjnCECsbwMn/aj5V9qPtDhqegZpxG+HuOQ+q1NdVq8I8/yR4x4QEoCt0AST6AQrHmq8BvTDpr66+CcefchZbWBn55Vzhr3SUcgn4TYMCFQRFAyH7WwcCRqULGvCnuADxvchOG4sSUgf0vogMUKAiNR9KzSnm46JUMqo2eOgRR+Pa627CE08/h4/mfYym5ia0tjajva2NSQEFp5mqdEQETFAhqQTqMwbQB6Y5KVwCr5kvQNWLTTC/DWEQFr/nnpDkwJEGD8ij9hU4Hgv40fvnT+MmYbCvtd0aqblQc1Mz2trb0NHehvbWVr5+TU1NeP/9D3HvnPtwyulnYafdfotNttwG+RWjMHRkHufuZxdV2GA+Anwq2WuA3oA+1YGwkr+R/0u0KmCUARETINUCM88GBhplgIsDqVgAFVcwChl5JVh/eAa22/HXePud9znS3zzT4f/9/8a7L5IElnuoAIQKwP/0oMIo1EWwJ9KHOQ/9Gxtvvh1GZBShqGKsyhIY5XcSDBYMCmYFqLoAKvI/GCgYMy7ABAuSIqCDBm3woCUKRAbGIKugnMsOEyGgeeM32hxbbT8Thxx5NP563Q14/Mmn8PEnnzDgUylbUga4AFFnB8cRkKXL0e2sFNShdvFiXlblsCuQVMqBBFkHzE4FEOBsrXA5T1jcgW2ZdaOHtOIlaYheR8VCqOPkT23R0zAuEdr3EroGS5Zwq11KuyTlhLoTEkH49LPP8Ozzz2POffdz+92Zv94Tm261ParGTuJmPMMz8pCSVcCgz6l7LO8b+d5Y+M7Sl1Y+EwGjBFhQp2nOPeAs/mAWgCQCfkxAUfloVgGGpmbz5xlnX4j6xmbd1a8/BP8keJ+EBKArDAJM9IMTjh/iElBqwKeff4U99zsY2UXVSMspQTGV+tVuAa9MsP0Uvv9AgGBQBfBSBmOSAq0OaEWAVAAasrYAKRP0SWBChIDyyzMLK1BaPRajJ26MaVvvgMOOPAZXXP033HLbnXj62efwwbx5WLBgARob65kUECBSzjoRg9aWZrZ+aRjFwIKqHrXeINBVwBtrsNshLshLEI+9vptOBEW5NOLOr63jY6YgPTp+ku4pJS8SoXgJKr/cgEXfLMInn3yK/7z4Im67425c87frccLJp2PrGTNRs8FklI/agCP3R2QUICW7EJl5ZQy4RZWjUVQxmgP6bO6+bqqj5PdRyC9zVr+y/EfF9PXLGABp/fuFgKJ/G/Cn/VFQIakQQ1KzsfHm2+DRJ57Wkv9qRCjNL/y//59770WSwHIPFYBQAfhZDHqZ0qAAqs6ly3DXvQ9gk612wJCR+cgvqUHFKOUW8DoKRjUKilU5MKgQxIkH0L+LBAng7zRNEwKjGJhlTYwCZRSQqyCzoIIDCTMLylS1ubLRPH/K5tMxa/ZhOOOcc3HRZVfgpltux9PPPo+3356LTz/7FAu//hqLvv2WUw8pva17aRc62ju4mRHVryeXAgEskQcqWlRXp0reKp89kQVtlRtgJ5BfXIfFusohDWqGs9gsQ5Y6A7nyw6tt1XqWP/nmmxsVsDe1NKOlpZUBnvoqkJ9+2bIerq/f0tqCb7/9lgnOhx9+hJdefhX/fvxJ3HDTLfjzuRfg8D8cgy2m78CKDQXqZTJpKkNqdgHSsoq4iRNdK7qGZGEXSMDXAG/AnoG/LI7177kCqqMUgPwS+u4HCHq+f0schO+/TDXyySuqwHrD0vm4Tj/7AixaXM9k1ZHXxP//hCMkAJE1EIYwDTD8J/lJvCSMD5X+vljwDU46/WxWAIaNzGcgpiBBGiZN0A8MNH0EYgUBRpMFWSvAAr0mAcry94GfFAJapshTCPQy3JhoPEqrxqGgbDRyi6qQVViJjNxypOeWcF46Ba/R90yKc6iZgK2335nTxqhnwdHHnYxzzr8Ef7/5Vtz3wEN44aWXMfeddzjP/bPPP8eXX36FBV8txDcLF3E2QqRnGTo7Olla7+xoR1t7O9rb2tHe0sqgTMTBGy302cKR9eqTgu7aGNBp/a7OdnR1dKC7q5Mt+K7ODixcuBBffPEFPp//BebN+xjvvvseXn71VTzy7ydw8623c4DeuRdcjKP+eAIOOvRwzNx9Ty59m1lYzuebllWM4ZkUtFeowJ7UkvxyzrQgMKWSzYU0yn2L3vj4FejXuOlB8CeXQFksEiC+E/BrIqCGCBYMkAAT7Gf8/PQ5lNoEj8zFb393IJ594WUmqNTKl+paJPp/JRz/t9cgkgSWe6gAhArAz5IEkKxK8mpf/wo89+Ir2Gv/Q5CSqfzvBLCUy19a41cMtC2FbR0B10/ADwSM7SKQcQCKBASsfg36TARMECEv74gBjRJDBkYplwGnG1aO43xxJgclNcguquRWtOk5JUjJKuTzSs0tYYIwatxkbLHNTthxt99i9732w177z8b+Bx2GWQcdjt8f8Uf86axzcMFFl3Lr41vuvBv//Nd9uP+BR/DoY0/g6WefwQsvvIgXXnwR/3nhJfznhRfxymuv4eWXX+HvJMU//+LL7H9//Mmn8eDDj+Ke++7D7Xfeg+v/fjMuvORSnH3ehTjtzPNw8GFHY98DD8a+s2Zjj733Yz/99BkzMX7yNGQXVmDoyHyOiaBUPErJo1r75L/PKqjg86OgTgLo4ooxKKoksB+tPrWlLwFeFexxIM9Sf0xCYAIAgwpArGEq//lxAtLHLwMBKaiQjpHI24iMfAxJycbkqdNx823/RHtnt27mszK0+n8mI5IEwB0SgJAA/GwHy6v9A2x1tXcuxT33PYxtd94DWUUVDDwEthWjJynXgGf9B2IDjAJAGQIa6F3AoFMJHKi7egGWEFgFQJMDjwAI8kDTKsaiuEJ9FlaOYUuX5hMpMC4K3n/FOGUBU/MiDYocW1BYwfEPI7IK2YIeRmA0Mg9D03MZdCllkiLjs4uq+Nyrxm3IVfDGT94UG22yBTbebBtsvPl0TN5sOjbebGtM22o7TN1yW0zZbGseNH2jTbfCxMmbcXe8ynGTmFAVltYgNbMQg0ZkYnAKWb55GEL7pEE59wzyhUjPK+VUyVwptWsQ53MlwOcx2ubmU848WewKwOm7Gv+vvXMBt6uq7n0gBEhiyPudQN4kxAiUUukV1AJVwFKLchXEZ0WscJFWrfKhGK9g0fZC77XeXlAeDRStUbTlNr7g8hKQQCw+witCCtEQCqmcnHPmesy19hn3G3OttffcO/sASXay1tn7t75vcvbZ54TkzPObY/znGGOOObd+hG95I7+v77eE/ps+f8l0QPN7TacCiq976QAVAFpcqP9W/X/qzzh+ymzXx/+vr/yyPLl5i+tgqbt+cv3l2wQEQN9uiQJSABUAirH7tQFqgFUIPPf8f8r1a74ub/zDP5bpc5fK+GlzZd4SPTHQqBFom/Nv6RXgRwVaowS+AKinCHwBUNQH1NMBwwgA97k6Qv+93DkW31dPMzRSCfXoQ/7/cEcS8z/nds/a5W7h4TLTy6k30gyHurPyKhxco5ypmYBw7+nHaZkj18818qB/Rv+sRiO0i546zCwHv6xRfb8o3707h67/hky0uM+L99zrolrfH4e3/Txz/i0CYOEwAqDF4e+KAKjXBNRz/Hk6IBcVTqAsWi4TJs+R8ZNnyfIjj5VPfvpz8sjjmyRJa+4Oi4JB1m9v2TBTgZ07EQAiAKUvhKoMNcJ6s6Aa5ae3bJWr/u5qOfm0M2TSzAXu4hd1REWlftFHoOj653cUbJwKaC0UbPQIyHb6jdB//ahgXRgUzYQyMTBcJMBPDTQ+L0RBngPPh4sY5CPbQRdDIwkqCHIR4CIK+vdlH+e3/gy+cGn7uiEssu8vBMkRMs9V32tBnkYlMsFRHwuXO4eZ7eqziIVeutMQCrlTz0VK8XnD2Tccft3RF6H9IipQhP+9XX+WHihSBl5KIM/Vu34A7ohgq9MvUgBekZ+G+fO/Sy8JOnjiDHdD5cqjjpM//8QlsuHhX2TV/UPiulXi+Mtf9wiAvj0WAkQAKgAUozMiwAmBdMiJgV9vfU7+z9fWyB+97SwZN3mOjJ00y+We1dktWnGUiww03Ruw01HBooFQa38Af0deDG+37znTJofqfaxHAbyIQF0E5HnxupMv3vOjBN5wAmGJigN9rR9XuKp5FT3qrBsiIt+V+zvzRcV7uUPXcLdz0g3n3vq6+Nz/6F7nDt45/kII1AWB5/ibvvbyw+3m66mC4mP+9daiQDe8GgGvPqD1NEDxWkWLRmP03zNj3kIZN2mWjDpwohz5eyfIJasvl4f+7eeu3kSjTFGSXV7Feu1tm2UqsHMnAkAEoPSFUMWRXbGaRQRqQyJbtj4n1974DXnvuefL3EUrXa586pwFMmvB4U4ILD7i6LzDX/MNgY3UQJuCQe84oF8c2BT69z+vv/bqA7wwf10AeDv7RoTAFwS5o6+nC3IHX/++1ghBJgacIMh3742wfCEQCiFQvPZqD4qvea+bBEC+w8/C5cX72e4/iwgUHzOH7d53zts/x98+NVA4/MKx17/m7/ybnHxL6sB9zAr46iLCK/DTqIkeQcwuDJovBx8yTQ46ZJq8/uTT5K//9ivy8C8edbt9ZSiyNdfDn11/+eu7CsNUwHEjABAApS+Eqg4/N2sTbcYq8uKOfvnebXfKBX9xsRy67EiZMG2+vErFwOwF7ujd0lcf44rxCufeLALa3Rvgtw5u7gPgpwWaigL9CIK/8/d291mKIHfmTa9b32sWBTtFBYqPeSSg7df8VIOXw3cCQKMBXpSgIQCKcH9jV1/kyxvOvzi37wmA/GuFoy9EQaObn3/O3ysQdEWARajfD/kXpwSK72vUDLQrEiyKEjMxt9L1GTh4wjTXs3/KjMPk9LefLdevuVk2bX7a8aIFfrrjJ89f/nqu2jAVcNwIAARA6QthpN00qE/fwKA88ODDcu2am+UNbz5dZh26TA7JK+o1RaCnB/QaYr9osG2HwKZdflED0Aj5NxUB5mKh6CDoNxWqRxNad/z14aUACmddTxk0pwo0MlB8fScHX48GFBGAonDPL+DLv976fv7a7fKbhICfFmh8ntUEFAKh+J5cONTTAflJgHp9gC8IchGw6PD8dV4w6Of7PQfvO/5GhKARHdB5WLhslXutBX1jxk91PQiWrjhaPv7JS+X2O+6RrdtecHxo5EjD/Oz2y1+3VR2mAo4bAYAAKH0hjKRRnNOO82ZC2ktgy9Zt8r0f3iHvet95suKo41zXvoMnzpRDps93jlrTA+7eARcJyI8U7iQC2nzuiQP/qGBr0WCjk6DfRKhxVLC5LsBPB7SmDFpGIQSaCgmbowD1uoCmSv7sY/G6IRR8x99cF+CH+bOCQD9K0HDqflGgH/6v/1mvYHDOMLUAjfB+kRZoTgHM8f4uFTLuXojFK2Ti9LkyetwkGTt5pisCPeHEt8g1190kj296Snb0D2aOX5v45OmjslllVHsOTAUcNwIAAVD6QhixzYTC2Bl7ze+mQ0Oy/cV++dVTz8g1190oZ7zjPXLkscfLxBmHyZgJ02TCjHnOoaoQ0DPxrsFQcbOgJwDquf6dKu69UwL+BUNNNQNeLUDTMb/ifa8gsBAAra/92gEvRdD+9ECRFmg4/LrT95x9swDIjxr6qYF2xYJ52L++88+LAIvcf6MwsJE+cBEDv1BQHXzbY4PF0cHmToCZkNBowQpX0KcnFibPOlRGHzxJDhw/VZYccZS8/qRT5cKPfUrWb3hYtv3HdnfHhCvsU4NOfr/0dTmShqmA40YAIABKXwgjeYSx30sgO0KoaQJ1Br985An5wpf+p5z7kYvkpFPPkKlzFsuBr5rm+vmrg12gFxEtzY4UulHUDviOv/VGwZ0uFGouDGwSAO1eez0COicAChHgFwQ2UgZ15+8JgJ3eb3NaoEkAeCmC+jFA/xRA3dH7/f7bCQCvd4CKhvq/Q51/9nPMmLvYNSvaf9wkWbbqGDnrnA/Ixz/5Gbn9rnulr38wu2FyKAvzKwPs+MtfhyNxmAo4bgQAAqD0hdAto7XQS48SFo/eQvi/r7lBPvv5K+T0M98lU9TJHDLdNcqZpc1j8uNvrqPf8lWyYLmmCl6zc47fPzHgnwZocvZZF8CmJkFLtINe5uyz8/5+7r84/lc4eu8UQf5ec8GffwywxeEXRwf91EBrNKDu4JvrAZodf+OoX71HgNcDoH4SoCgUHObIYJE+KIRAPbWxaIWr5tdmR9paWCv4VZztf9BkWbL8aDn3/I/KZV+8Sn5w2x3Owbt0z9CQxEmt6XdNqL/8dTdSh6mA40YAIABKXwjdOrQITJ2Hazmc1GQo1wObnnpGvv0v6+TLV18rZ77r/TJ/ySqXKtBw89R5i2TKnAUyJe+at/DwVa7XQNaJ0Gs05KUFsrsDiihA3klwmNF0OsA/LeAVABYRgex1c5GgKxCsRwWaIwGNkwB5NKAuCFoKAYvTAm2jAF4dgHc00D//Xy8MLE4BeAWCfq8ALVbUSn0d7oz+wuXutIZemqQFm64t76TZMnnWQnn9yW+RL3zpKrnhxq/LbXfcIzsGTF7jIa740/0eVdyR2y99XXXLMBVw3AgABEDpC6Gbh79T1LSADt1FZkfERH7z7PMun3zXj38ia276J3nbWe+TZa/5PTns8FVOAGgh4YSp81wL3hmHLnXOf8kRR7uxeMVRLo2gRWpNTYR6TAAU/Qi0uFLrK1Q0LXBn85e5uwXGTZ4pY7Uoc9o8d3Zff7bfOe6NrkHP9390h9z/wEOudkPz+e73UuT0gzjrz89Ov/R11I3DVMBxIwAQAKUvhN48SdDoOFhkCnR3+cyvt8ljm56Uhx7+uXzxyi/LiW8+Q475/RPlNb97vCsg1EuKxkyYLge8aqqMnTRbZs5b6moHFmuUYMXRsnD5Ue56Y3cxkCcGmo8IthwXLHL7ufNvezxwp+OAbU4DeE69qR6g9ahgvZugJxDa1APUz/177xX3H7hOjMtWOYevKY1Zhy51/RhGj50ko8dNljHjp7id/tKVvyNHHXu8HPf6N8lHLvyE3HbnPbLxsSfkV089Lf2DgSvg09B+4hr1NPL5hPbLXyfdPkwFHDcCAAFQ+kLo5dGcS84uJXKd47TXQL+RZ7c979oRP75ps9z8T9+Rj33qs3LWez8kb3nrO1y3uXmLX+0EwX5jJ8mogw6R/cfqMbXZMm3eIrdD1vC3NihyQ6MF3hHDw9q2Dm7UA/hHBP0agXZioOHQ/Z1+a21Ao73wTs7eixwUfQj036fRDVccuXSly+PrhUJ6LfBBE2fIqAMmyKjR42TUgZPchUPHHPcGefPpb5c/OuOdcs77Piyfv+JKuff+B2XLb7bJ1ueelx2DgZvbrIAvc/jk8stfA706TAUcNwIAAVD6QmA05qDVIbmTBbXMaWnUYMBEMmBC6esfkKc2PyM3r/2uXHrZl+Sjf3Gx/NmFH5P3fugCOeX0t8uyVce63LbeXXDA+KkyRiMGk2fJ5BnzZfrcRS4U7i79WZqFzt2xROdssz4FrmdB6/XCLp/e6GbYfPth3vWwqaeB/r+z3br7c/U2yY3/X9HN0HUNdNcVL5Xpcxe6SMe4STPdbn7/gyfKmFdNcxEP/Z7M0Z8p7z/vAjn/z/9SLv7MZfJ3f3+t67f/2x0DrlJf58hdupNf7tTO4Yewx9pDAEgnRACXAWFMMCZ7qelQvZAwf19rCFQYaPpAiws1aqCNiXT0m1AefeJJ+Zd1P5Tr13xDrvry1XLZFVfKZy+7Qj50/kXyh6eeIa894WSXLpg+b6k7kjhBOxhOmSPjJs92ImH81FnuPXXCk2ce6u48UNEwc/4SmTF/sauanz5vsTsuV3ycMW+JzJinny9y0Yfp+Xv6WgvvJs88TCbO1HoG/btmZ3l5HVNmukuW9O+aOmeRExDq4I8/8VR557s/KJd89jL53Be+JJd/8Ur5ytXXy41f/5b84Pa7ZNOTT8tgEOVzkVXm63zYfBTV+v78EdZnjVbJTpsK7NyJABABKH0hMHZNFLQNWyeFMKi58+n6WvPbxdCCw/98sV9++rON8n/X3S633Po9+fY/r5Obv3mLXP+P35Brrl8jX73+Jvn7r90gl13xN3L+RZ+Ud3/gw/K2d75HTnvrO+XkU/9ETjjpNJdLP/LYE1zHw+VHHicrdOSvs/FaWXXM6+S1J7xJXvcHp8iJp/yxnHr6mfLW//puOfOcD8iffuRC+fTqL8j/+so18rUbbpKvXn+ja6d80ze+Jd/6zq1yyz+vk29/d53cfe96+fWzz7sdvP9zNH7OhpMfbm5w+KytKtsWUwHHjQBAAJS+EBidmwPf8bVzhsUOWdMKwz02SeWF7X2y+ZnfyMbHfiUbHt4o9/5kg9x2x4/l+z+6U+5b/5Dc+5OH5O57H5R77n9Q7rnvQbn7vvVy9336+UNy3wMb5Ae33eXGPfevl/Ubfia/eOQJefxXm+XZ556vn6tv99TycH2SO/h2PwMOnjXTDTbDVMBxIwAQAKUvBMa+mYNWZ+qHx/W4mwmzj0VBov6ZIqrgUg417XJYczfc6TPUZhTH6PT79Pv9kHw9LJ//3fr3+f8GvwKfHTzrotvtgqmA40YAIABKXwiMas1Bu1D6cMJhuPFy/4+yf0YGc1A2A6YCjhsBgAAofSEwmAMYgIFeY8BUwHEjABAApS8EBnMAAzDQawyYCjhuBAACoPSFwGAOYAAGeo0BUwHHjQBAAJS+EBjMAQzAQK8xYCrguBEACIDSFwKDOYABGOg1BkwFHDcCAAFQ+kJgMAcwAAO9xoCpgONGALSZhDBOamXDwWAOYAAGYKA7GQjjpFa200YADDMJQWSj1jajDOYABmAABmBgTxmIk5r6mLBsp40AGE4AhLYfAcBCx9jDAAzAQKcZiLXFdZT0le20EQDDTEIYJy9o+1IWP4sfBmAABmCgkwzYdEjCyD5ftrcL38oAABLYSURBVNNGAAwrAOxv3C8pToZY/Cx+GIABGICBDuX+h3LfsqVsp40AGC4FECeP6kUmCAAWPYYfBmAABjpY/DeUDokEUbKxbKeNABg2ApDeozeaIQBY+Bh/GIABGOikAKiJSBTbO8t22giA4VMA39FrTSPLcUCMH8YPBmAABjomAGrqW4I4vqVsp40AGC4FECVf018S/QAwfBg+GIABGOi0AIji5OqynTYCYNgIQPxXCAAWPYYfBmAABvaGADBxcnnZThsBMNwkhPbDuQBIMQAYABiAARiAgQ4JgFR9y2Ccnlu200YADBcBCJOTMwFgEQAsfIw/DMAADHSEgUD/o74lkT8o22kjAIaZhDiOX00KAKOH0YMBGICBTqcAaiIyEMcry3baCIBhIwDhwjBOttMMiMWPA4ABGICBDjn/IddfJrLPh2G4oGynjQAYZhL6+/unhXHyIHUALHyMPwzAAAx0Mv8fxskDO3bsmFq200YADDMJInKAiaJ/zH9ZCQYAAwADMAADMLCHAiBxJwAiu0ZERpfttBEAw0zCqFGjRgU2/UwuACwLn4UPAzAAAzCwhwIgdk2AbHqJ+piynTYC4KUEQBC/iwgACx6jDwMwAAOdjAAMxPHZCIDKCwB7fBgnO/JCwBpGACMAAzAAAzCwu9X/SXbBXF8Q2NchACouAAYHB2eHNvk3CgFZ8Bh9GIABGOhIAaBNNgwMDMxEAFR4aIGG/oLCOF1LGoCFj/GHARiAgU6E/8Mo+ab6FooAqy0Axrg0QGRX0xCIhY/xhwEYgIFO3AEwGNlLcwEwpmw/18nRlREAE0Wnh3EymOduhjACGAEYgAEYgIHdbAA0EEXRqUQAqi8A9tNfUl9f32Sb1J4iCsCCx+jDAAzAwJ7s/m1Se3Jo+/ZDcgGwX9l+rpOjqyIAhUJzaYDQ3poLACIAGACcAAzAAAzscgRAssvlvuv7lrL9HALgpQXA/q4Q0Kbn61FAoMfwwQAMwAAM7A4DVo+Th/bDvm8p22kjAF5aALg0QBiGi7UbICKAhY/xhwEYgIHdcv5xEr/44osLfd9SttNGALyEACietWvXjtbLGzSGQxqAxY8DgAEYgIFdCf/XsuN/9xU7/+Ip22kjAF5GANSVmrUfpSEQix7DDwMwAAO71wAoPd/3KQiAkSEAnGIbiOOVQWRTVXNEATAAOAEYgAEYeCW7/yj7aPv7oyN8n4IAGEERABEZH9t0HV0BWfQYfhiAARjYpe5/cXrr1q1bxxEBGGECoOnIRmgv0F9mZLkeGAOIAYQBGICBVyYAjLUf8X0JEYARKADiWFZGNv33vBiQ2wExgBhAGIABGJD2zt+65j+RTZ+KoqEVCIARKgDyX9wB+d0A15EGwOhh9GAABmDglez+o8he5/sQIgAjUADceeedBxR3A0Q2NdwNwOLHAcAADMDAcMV/Sc3t/gcHB6O3tNv9UwQ4siIA+xUFgUGUrOduABY+xh8GYAAGhhEAtdxHrG/1HwiAESgA/OMbYWjPS4ecumMwBzAAAzAAA9I6By5KHMbnth79QwCMUAFQPHqcQws7VASEccLiZ/HDAAzAAAxIEf7PNojJZhE5+KV8SVf5zF4QAI00gP04nQExehg9GIABGIjadP6LInuR7zMQAN0kAIJgfhgnz+ZRAI4EYgRwBDAAAz3OQBgntTw9vMUYMw8B0GUCwM/nBEH0qTwKYMsGj8EcwAAMwEDpAsDmu/9P+L6CCEAXCoC+vr5FcVJ7jFQAhhfDCwMw0NsMhHno36a1jb8NgsMQAF0qAPJf7Ji8FuASjgSWv/gYzAEMwEB5DCT1o3/qE3wfQQSgOwWAqwV48UWZFNr0EUQAxgcHBAMw0JsMhHXnn2zcvn37IS+X+y+ervKZvSQA/FRAHKfvqdEXoPRFyGAOYAAGymKgNjQkA0F8ju8bEABdLAD8aEBk0/9HFADjgwOCARjozd1/ZNMfjho16mV3/UQAukgANI4Fyn/RpkDaBEJH2VAymAMYgAEY2OvO39n6IE5qO8zQcb5PQAD0kADQZzCM/5ZjgRhdjC4MwEBvHfsL4+R/5A6BCEAvCQA/37N9+/a5SZr+jGOB5S9MBnMAAzCwL479JWnt59u315v+vKLcf/F0lc/sVQGgz4YNG7JjgXF6VpLWXGMgUgEYIJwQDMBA9zGgtj1OUr3yNxoI4nfkzt9dGY8A6EEB0HRboLVrKAgsf5EymAMYgIG9et1vZP/Bt/27+nSVz+x1AVA8W/v7pwVx8kQuAigIxAjhiGAABrqEAbXpuW1/rF/6p++JrzAV8HUIgA4KgKIocDAM3xTZNI1syqmACixaBnMAAzDQCeevNj3Q015JcrJv83fnKdtpIwD2QgRAZLULB5mw9vn8fGiiRwQxQBggGIABGBiZDOQ2PFGbbsLkv+9J6L94ynbaCIC9IgAyRSgiY4PYrsvDRUnZADOYAxiAARjYXQYS5/yD0K7btm3beLXxq1dnm73dfcp22giAvSAAmgoCQ1kc2jSrB4gs9QAYYAwwDMDASO31H9pNYSgLfBu/J4+pgOPu1OiuH6YDTwFIYO0bwjgJFCGKAstfzAzmAAZgYBecvx730w1cNDCQnNgp569P2X4OAbAXBYA+IjJaP/ab8DwtHY2TtIYIwPjggGAABqrPQBC58/413f73D8Yf9G16Jx7TTZvmrvphOvg00gHJZRpGihNXFEg6oAILnMEcwAAMDLfzV1vt0rcdKvprfcr2cwiAfSMAiqLAA8Mo+Yf8ZIAeEcT4MAcwAAMwUEkGsla/2uxHu/ypHd+TI3/tnrKdNgJgHwgAfQpwtm/ffkhg7Q9dQUmc1CIiARVY6AzmAAZgoLHzrxf9xfYHv/2tTPRteCcfUwHH3anRXT/MXniK8FF/f//0OEnvdoBFtsbCw/jCAAzAQDUYUJvsorRxeq+ITN8bof/iKdvPIQD2oQDwQRoYkJlJWltPj4DyFzyDOYABGHC7/yg765+ktZ8aY+aorV67tnNFf61P2U4bAbCPBYBfRarnSQOb/JLrgzE+OCAYgIFqXO8b2vSXochC31bvrcdUwHF3anTXD7OXnyISICILozh9oH57IDUBGEKcIQzAQCk5/zBOHuoLw0W+jd6bj6mAr0MAlCAAfMDMC2ZOFCc/zgBMU44I4gBwADAAA/vK+adu5x/F6f3GyFzfNu/tx1TAcSMAShIAfohJRKaaIL497xNgEQE4ABwADMDA3nX+sU2tu9wnin8kIlN8m7wvHlMBx40AKFEA+Gqzr69vcmDtdWmtpmDSMRAHgAOAARjYS85fe7Fod1YT2ZtFZLJvi/fVYyrguBEAJQsAffImE/vLhg1jgiBarQmppDakR1LoGIgTwAnAAAx0iAG1qWpb85z/5Vu3yrjCBu9ru28q4LgRABUQAPo4AZAr0MEwPDe2ifHqAjAAOAEYgAEY2G0GElfpr67fJqnpD8MPttrdff2YCjhuBEBFBIAfCdDXO6z9/SBOHstaBydWL6bAAGIAYQAGYGB3Qv6Jy/dHcfJkYOV4z/nv851/8ZTttBEAw0zCqBKfXAS4QpQgCA4LYntrVhxY0+MqiAAcAA4ABmBgV4r98ph/ENt/3RFFh+d2dnSZzl+fsp02AqCCAqB4VueRgJ9t2zZ+MEgvtTaNlGI9s4oQwADiBGEABl7miJ9Nnee3SRobk3xOZMvYUaNG7bd69epSQv6tT9lOGwFQYQHQmp8Kw/CNQZg8qkrWpkNpEFluFMQJ4ARgAAZ2KvRLUpvW3Pn+ILabB8PwFM+e7rNjfi/3lO20EQAVFwCt0G4bGJhhIrsmsklUy04J0DgIB4ADgAEYyHf9ahPVNup1vnqVb39//zQv5F+JnX/xlO20EQAjQAAUj5+v6u83fxLa9JG8QDANqA3AAOIEYaCHGchsYNHPP3l8IIjPbmc7q/SYCjjuTo3u+mEq+vgFgnqt8GAYX1UbGgoyIZBSJFgBQ8RgDmBg3zGQ10O5Ir9arRaEYXLlgMjMqhT6vdRTtp9DAIwwAdCmhfBoY+R3gzBel/e20EWhaQFSAzgiHBEMdPMFPloD5Xb8avvCKLnLGPta76K1yuT6h3vKdtoIgBEqAFoLBFXlDgTBOSa2j9Zqoo0EVRXbMLa1shcrgzmAARjooPPXU1B6pn8o1S1/bB8Lw/j9ni0srbHPrj5lO20EwAgWAF5KwA39vF9kehBFF4c2+aU7LZCkQ0HEsUEcEA4IBrqhwC+pqU3LL017Iojsxf0i09rZwpHwmAo47k6N7vphRuDjK19jzNzI2k+ENtmqiyUVcZEAegiUb8gYzAEMvHKnrzZLX6sNy1Ocvw4C+5dhX7io1e6NtMdUwNchALpEABTNg0RkTKGEjTFzTGgvNHGyKRfOYtOaLqxEK2YxRDgjGICByjGQ1TAleW2fpDV3nv/fI2s/Njg4ONvb7Y+pSlOf3XnKdtoIgC6KAPiPKuK1a9fWi2CGhoYOCoL0vWGUPBDaxJ0a0LOyusjyQYvhso0egznoYQby3X4SREniDvJnXU9NGKfrB4y9YNs2Ge/Zt8qd6d+dp2ynjQDoUgFQPK2XXYjIgYOD0WlBZK81cfJ0dm7AFQy6m7IQAuUbQgZz0KMV/c4WuTB/kj4bRPaGwSQ5ZePGjQe2uyytGx5TAcdNCqCLBcBLnRrYEUXLQpueH4T2e1GcxMVxGg27xUmtqLbl3oEKGEkGc9BNOf0ir6+2pji+HFobB2H8ryYMLxiI49cUEcyRnON/uadsp40A6PIIQLtHRA7QUXy+bdu28f1RdITWCgRR/JMoTiObuHob9+hFWvmi1VQBUYIKGFIGczCSdve57ajll/LltUhqV6wN4+Q+E9r/FkXRChEZN5yd6sbHVMBxEwHoMQHQkkdrapahkYEXXpA5YZy+PwjtLVGcbA7jZLCxbEW0mDBf0LH2GsgbD9GFsAIGl8EclOjoNZWooXx16rHaiKLwuIjthzYdUJsSxPb7JoouCsNw8SuxS936mAo4bgRAjwqA1rxaS62Ae93X1zclihKtGbg0jO3a0CY/DSLb7+mBPEogrVGCmp9C8AdOCicFAyOHgdb127K2vd19q1UQrebvC6Pkp2GUfHMwspdGUXJqX1/fZN/GDGeDeuExFXDcCIAeFwCtj7cYW/to7/fcc8/NDILg+DhOzw5s+ukwsjeGcfJAENkXEj2r0/Ko6td3U6+2oBhlGzYGcwADwzPgr1Vdu7qGXYvRnf286NpXG6C2QG1CYNNLgiA+W22F3mDaxr6M7kWH3/qU7bQRAMNMwk6/qR598sV6QN5bYKewXP61KWEoCwbieGUYJieZ0J5nkuTywCZfDWN7SxgndwVx8kho7ZYotv8RhHF/EFmD8cUBw0B1GdA1qmtV16yuXbeG3Vq2twSR/WoYJ5cPDsYfGgiTk2K39mWB2oJ2efvc4Y/J7UVPO33/KdtpIwAqMHEM5gAGYAAGYMCM4DnoKjXDYA5gAAZgAAZgoA8BAAQYAhiAARiAARjoIwIABBgCGIABGIABGOgjBQAEGAIYgAEYgAHTo3NADUAFfgkM5gAGYAAGYMAgAIAAQwADMAADMAADhggAEGAIYAAGYAAGYMCQAgACDAEMwAAMwAAMGGoAgABDAAMwAAMwAAOGIkAgwBDAAAzAAAzAgOEUABBgCGAABmAABmDAcAwQCDAEMAADMAADfT0/B/QBAIKeXwQwAAMwAAOmB+cAAVCBXwKDOYABGIABGDAIACDAEMAADMAADMCAIQIABBgCGIABGIABGDCkAIAAQwADMAADMAADhhoAIMAQwAAMwAAMwIChCBAIMAQwAAMwAAMwYDgFAAQYAhiAARiAARgwHAMEAgwBDMAADMBAX8/PAX0AgKDnFwEMwAAMwIDpwTlAAFTgl8BgDmAABmAABgwCAAgwBDAAAzAAAzBgiAAAAYYABmAABmAABgwpACDAEMAADMAADMCAoQYACDAEMAADMAADMGAoAgQCDAEMwAAMwAAMGE4BAAGGAAZgAAZgAAYMxwCBAEMAAzAAAzDQ1/NzQB8AIOj5RQADMAADMGB6cA4QABX4JTCYAxiAARiAAYMAAAIMAQzAAAzAAAwYIgBAgCGAARiAARiAAUMKAAgwBDAAAzAAAzBgqAEAAgwBDMAADMAADBiKAIEAQwADMAADMAADhlMAQIAhgAEYgAEYgAHDMUAgwBDAAAzAAAz09fwc0AcACHp+EcAADMAADJgenAMEQAV+CQzmAAZgAAZgwCAAgABDAAMwAAMwAAOGCAAQYAhgAAZgAAZgwJACAAIMAQzAAAzAAAwYagCAAEMAAzAAAzAAA4YiQCDAEMAADMAADMCA4RQAEGAIYAAGYAAGYMBwDBAIMAQwAAMwAAN9PT8H9AEAgp5fBDAAAzAAA6YH5wABUIFfAoM5gAEYgAEYMPt4Dv4/GRXhp213AxAAAAAASUVORK5CYII=';
const ICON180 = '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';
const MANIFEST = {
  id: '/',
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
};
const SW_JS = `const V='darayi-shell-v18';
self.addEventListener('install',e=>{self.skipWaiting();e.waitUntil(caches.open(V).then(c=>c.addAll(['/','/manifest.webmanifest','/icons/icon-192.png','/icons/icon-512.png','/coin-face.png','/coin-splash.js'])).catch(()=>{}))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==V).map(x=>caches.delete(x)))).then(()=>self.clients.claim()))});
self.addEventListener('message',e=>{if(e.data&&(e.data.type==='SKIP_WAITING'||e.data==='skipWaiting')){self.skipWaiting()}else if(e.data&&e.data.type==='CLEAR_RUNTIME_CACHE'){e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x.startsWith('darayi-shell-')).map(x=>caches.delete(x)))).catch(()=>{}))}});
self.addEventListener('fetch',e=>{
  const r=e.request,u=new URL(r.url);
  if(r.method!=='GET'||u.origin!==location.origin||u.pathname.startsWith('/api/')||u.pathname.startsWith('/v1/')||u.pathname.startsWith('/auth/')||u.pathname.startsWith('/.well-known/'))return;
  if(r.mode==='navigate'||u.pathname==='/'||u.pathname.endsWith('.html')){
    e.respondWith(fetch(r).then(res=>{if(res&&res.status===200){const c=res.clone();caches.open(V).then(x=>x.put('/',c))}return res}).catch(()=>caches.match('/').then(m=>m||caches.match(r)).then(m=>m||new Response('Offline',{status:503,headers:{'content-type':'text/plain; charset=utf-8'}}))));
    return;
  }
  e.respondWith(caches.match(r).then(cached=>{const fp=fetch(r).then(res=>{const ct=(res&&res.headers&&res.headers.get('content-type'))||'';if(res&&res.status===200&&!ct.toLowerCase().includes('text/html')){const c=res.clone();caches.open(V).then(x=>x.put(r,c))}return res}).catch(()=>cached||new Response('',{status:503}));return cached||fp;}));
});`;

const b64bytes = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
function staticResponse(path) {
  if (path === '/manifest.webmanifest') return new Response(JSON.stringify(MANIFEST), { headers: { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'public, max-age=3600' } });
  if (path === '/sw.js') return new Response(SW_JS, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', 'service-worker-allowed': '/' } });
  if (path === '/coin-splash.js' && typeof COIN_SPLASH_JS === 'string') return new Response(COIN_SPLASH_JS, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=604800, immutable' } });
  if (path.startsWith('/logos/flags/') && path.endsWith('.svg') && typeof FLAG_SVGS === 'object' && FLAG_SVGS) {
    const code = path.slice('/logos/flags/'.length, -4).toLowerCase();
    if (/^[a-z]{2,4}$/.test(code) && Object.prototype.hasOwnProperty.call(FLAG_SVGS, code)) {
      return new Response(FLAG_SVGS[code], {
        headers: {
          'content-type': 'image/svg+xml; charset=utf-8',
          'cache-control': 'public, max-age=604800, immutable',
          'x-content-type-options': 'nosniff'
        }
      });
    }
  }
  const iconMap = {
    '/icons/icon-192.png': ICON192,
    '/icons/icon-512.png': ICON512,
    '/icons/icon-maskable-512.png': ICONM,
    '/icons/maskable-512.png': ICONM,
    '/apple-touch-icon.png': ICON180,
    '/favicon.ico': ICON192,
    '/coin-face.png': typeof COIN_FACE_PNG === 'string' ? COIN_FACE_PNG : null
  };
  const icon = iconMap[path];
  return icon ? new Response(b64bytes(icon), { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=604800, immutable' } }) : null;
}

const SENSITIVE_PRIVATE_PREFIXES = ['/api/auth/', '/api/admin/', '/api/me', '/v1/', '/auth/'];

function withIsolatedPrivateHeaders(res) {
  if (!res) return res;
  const h = new Headers(res.headers);
  h.set('cache-control', 'no-store, no-cache, private, must-revalidate');
  h.set('cdn-cache-control', 'no-store');
  h.set('cloudflare-cdn-cache-control', 'no-store');
  h.set('pragma', 'no-cache');
  h.set('expires', '0');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);

    // مسیر Verified App Links اندروید
    if (url.pathname === '/.well-known/assetlinks.json') {
      return androidAssetLinksResponse(req, env);
    }

    // مسیر بازگشت امن اپلیکیشن اندروید (با هدرهای no-store و بدون نشت اطلاعات حساس)
    if (url.pathname === '/auth/app-callback') {
      try {
        return withIsolatedPrivateHeaders(await appAuthCallbackPage(req, env, url));
      } catch (e) {
        const errRes = (e instanceof HttpError)
          ? json({ error: e.message }, e.status, { 'referrer-policy': 'no-referrer' })
          : (console.error('unhandled app-callback error:', e?.name || 'Error'), json({ error: 'خطای داخلی سرور رخ داده است.' }, 500, { 'referrer-policy': 'no-referrer' }));
        return withIsolatedPrivateHeaders(errRes);
      }
    }

    // پاسخ‌دهی به فایل‌های استاتیک PWA
    const st = staticResponse(url.pathname);
    if (st) return st;

    // مسیرهای API
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/v1/')) {
      const isPrivateRoute = SENSITIVE_PRIVATE_PREFIXES.some((prefix) => url.pathname === prefix || url.pathname.startsWith(prefix));
      try {
        const res = await route(req, env, url, ctx);
        return isPrivateRoute ? withIsolatedPrivateHeaders(res) : res;
      } catch (e) {
        const errRes = (e instanceof HttpError)
          ? json({ error: e.message, ...(e.extra && typeof e.extra === 'object' ? e.extra : {}) }, e.status)
          : (console.error('unhandled route error:', isPrivateRoute ? (e?.name || 'Error') : (e && e.stack || e)), json({ error: 'خطای داخلی سرور رخ داده است.' }, 500));
        return isPrivateRoute ? withIsolatedPrivateHeaders(errRes) : errRes;
      }
    }

    const isAssetPath = url.pathname.startsWith('/logos/') || url.pathname.startsWith('/icons/');

    // سرو فایل‌های استاتیک از بایندینگ ASSETS کلادفلر در صورت اتصال
    if (env.ASSETS) {
      try {
        const assetRes = await env.ASSETS.fetch(req);
        const ct = (assetRes?.headers?.get('content-type') || '').toLowerCase();
        if (assetRes && assetRes.status < 400 && (!isAssetPath || !ct.includes('text/html'))) {
          return assetRes;
        }
      } catch {}
    }

    if (isAssetPath) {
      return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }

    // سرو صفحه اصلی PWA
    if (typeof APP_HTML === 'string') {
      const cspHeader = typeof APP_SCRIPT_HASHES !== 'undefined'
        ? buildHtmlCsp(false, APP_SCRIPT_HASHES)
        : PROD_CSP;
      return new Response(APP_HTML, {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-cache, no-store, must-revalidate, max-age=0',
          'pragma': 'no-cache',
          'expires': '0',
          ...SEC_HEADERS,
          'content-security-policy': cspHeader
        }
      });
    }

    return new Response('سایت بارگذاری نشد. فایل worker.js ساخته‌شده را استفاده کنید.', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  },
  scheduled(event, env, ctx) {
    ctx.waitUntil(event.cron === '17 3 * * *' ? refreshMeta(env) : runCron(env));
  }
};
