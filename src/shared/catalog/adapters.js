// رجیستری مرکزی Adapterهای منابع قیمت، فهرست کامل APIهای واقعی پروژه و اعتبارسنجی امن REST سفارشی
import { UNSUPPORTED_WS_STATUS_REASON, isWebSocketFeed } from '../market/constants.js';
import { isSafePublicUrl } from '../security/validation.js';

export const ADAPTER_REGISTRY = {
  binance_rest: {
    key: 'binance_rest',
    label: 'Binance Spot REST',
    sourceType: 'crypto',
    protocol: 'https',
    supported: true,
    managesCryptoEngine: true,
    description: 'موتور فعلی رمزارزها (تیکر و کندل از Binance Public REST API)'
  },
  kucoin_rest: {
    key: 'kucoin_rest',
    label: 'KuCoin Spot REST',
    sourceType: 'crypto',
    protocol: 'https',
    supported: true,
    managesCryptoEngine: true,
    description: 'موتور فعلی رمزارزها (تیکر و کندل از KuCoin)'
  },
  okx_rest: {
    key: 'okx_rest',
    label: 'OKX Spot REST',
    sourceType: 'crypto',
    protocol: 'https',
    supported: true,
    managesCryptoEngine: true,
    description: 'موتور فعلی رمزارزها (تیکر و تاریخچه صفحه‌بندی‌شده OKX)'
  },
  gate_rest: {
    key: 'gate_rest',
    label: 'Gate.io Spot REST',
    sourceType: 'crypto',
    protocol: 'https',
    supported: true,
    managesCryptoEngine: true,
    description: 'موتور فعلی رمزارزها (تیکر و کندل از Gate.io)'
  },
  nerkhara_rest: {
    key: 'nerkhara_rest',
    label: 'NerkhAra Domestic REST',
    sourceType: 'domestic',
    protocol: 'https',
    supported: true,
    managesCryptoEngine: false,
    description: 'نرخ ارز، طلا، سکه، نقره و تتر وزن‌دار حجمی از NerkhAra'
  },
  bonbast_html: {
    key: 'bonbast_html',
    label: 'Bonbast HTML/POST Adapter',
    sourceType: 'domestic',
    protocol: 'https',
    supported: true,
    managesCryptoEngine: false,
    description: 'دریافت نرخ ارز و طلا/سکه داخلی از Bonbast'
  },
  iran_market_tgju: {
    key: 'iran_market_tgju',
    label: 'IranMarket / TGJU JSON',
    sourceType: 'domestic',
    protocol: 'https',
    supported: true,
    managesCryptoEngine: false,
    description: 'آینه TGJU (ایران‌مارکت) برای قیمت و تاریخچه روزانه'
  },
  tabloo_tgju: {
    key: 'tabloo_tgju',
    label: 'Tabloo TGJU Catalog & History',
    sourceType: 'tabloo',
    protocol: 'https',
    supported: true,
    managesCryptoEngine: false,
    description: 'کاتالوگ ۱۳۶۷ نماد غیررمزارزی، قیمت‌های ۳۰ دقیقه‌ای و تاریخچه روزانه OHLC (بدون رمزارز)'
  },
  wallex_tether_rest: {
    key: 'wallex_tether_rest',
    label: 'Wallex USDT/TMN REST',
    sourceType: 'tether',
    protocol: 'https',
    supported: true,
    managesCryptoEngine: false,
    description: 'منبع اصلی فعلی قیمت زنده تتر (آخرین معامله USDTTMN)'
  },
  tetherland_rest: {
    key: 'tetherland_rest',
    label: 'Tetherland USDT Fallback',
    sourceType: 'tether',
    protocol: 'https',
    supported: true,
    managesCryptoEngine: false,
    description: 'پشتیبان تتر در زنجیره دریافت نرخ USDT/IRT'
  },
  bitpin_rest: {
    key: 'bitpin_rest',
    label: 'Bitpin USDT Fallback',
    sourceType: 'tether',
    protocol: 'https',
    supported: true,
    managesCryptoEngine: false,
    description: 'پشتیبان تتر در زنجیره دریافت نرخ USDT/IRT'
  },
  wallex_depth_rest: {
    key: 'wallex_depth_rest',
    label: 'Wallex Depth Mid Fallback',
    sourceType: 'tether',
    protocol: 'https',
    supported: true,
    managesCryptoEngine: false,
    description: 'میانگین اردربوک USDTTMN والکس (با برچسب priceType: mid)'
  },
  nerkhsanj_rest: {
    key: 'nerkhsanj_rest',
    label: 'NerkhSanj Fallback & Prev-Close',
    sourceType: 'domestic',
    protocol: 'https',
    supported: true,
    managesCryptoEngine: false,
    description: 'پشتیبان دارایی‌های داخلی جاافتاده و آرشیو قیمت بسته روز قبل'
  },
  persiantoolbox_rest: {
    key: 'persiantoolbox_rest',
    label: 'PersianToolbox Fallback',
    sourceType: 'domestic',
    protocol: 'https',
    supported: true,
    managesCryptoEngine: false,
    description: 'پشتیبان نهایی طلای ۱۸ عیار و دلار آزاد'
  },
  custom_json_rest: {
    key: 'custom_json_rest',
    label: 'Custom JSON REST Adapter',
    sourceType: 'custom',
    protocol: 'https',
    supported: true,
    managesCryptoEngine: false,
    description: 'آداپتور عمومی REST با نگاشت امن مسیرهای JSON (بدون اجرای کد دلخواه)'
  },
  nobitex_ws: {
    key: 'nobitex_ws',
    label: 'Nobitex USDT/IRT WebSocket',
    sourceType: 'tether',
    protocol: 'wss',
    supported: true,
    managesCryptoEngine: false,
    description: 'اتصال واقعی WebSocket داخلی نوبیتکس برای نرخ زنده تتر به تومان (با تبدیل ریال به تومان و پشتیبان REST)'
  },
  websocket_unsupported: {
    key: 'websocket_unsupported',
    label: 'WebSocket (پشتیبانی‌نشده)',
    sourceType: 'websocket',
    protocol: 'wss',
    supported: false,
    managesCryptoEngine: false,
    description: UNSUPPORTED_WS_STATUS_REASON
  },
  unsupported: {
    key: 'unsupported',
    label: 'بدون Adapter معتبر',
    sourceType: 'custom',
    protocol: 'https',
    supported: false,
    managesCryptoEngine: false,
    description: 'این منبع دارای Adapter معتبر نیست و تا تعریف Adapter اختصاصی قابل فعال‌سازی نخواهد بود.'
  }
};

export const DEFAULT_API_SOURCES = [
  {
    id: 'f_binance_rest',
    name: 'Binance Public REST API',
    sourceType: 'crypto',
    adapterKey: 'binance_rest',
    baseUrl: 'https://data-api.binance.vision',
    endpoint: '/api/v3/ticker/24hr',
    httpMethod: 'GET',
    authType: 'none',
    authSecretName: '',
    config: { fallbackHost: 'https://api.binance.com/api/v3', engineManaged: true },
    rateLimitRpm: 60,
    priority: 1,
    isEnabled: true,
    supported: true,
    statusReason: '',
    isCustom: false
  },
  {
    id: 'f_kucoin',
    name: 'KuCoin Tickers API',
    sourceType: 'crypto',
    adapterKey: 'kucoin_rest',
    baseUrl: 'https://api.kucoin.com',
    endpoint: '/api/v1/market/allTickers',
    httpMethod: 'GET',
    authType: 'none',
    authSecretName: '',
    config: { engineManaged: true },
    rateLimitRpm: 60,
    priority: 2,
    isEnabled: true,
    supported: true,
    statusReason: '',
    isCustom: false
  },
  {
    id: 'f_okx',
    name: 'OKX Market Feed',
    sourceType: 'crypto',
    adapterKey: 'okx_rest',
    baseUrl: 'https://www.okx.com',
    endpoint: '/api/v5/market/tickers?instType=SPOT',
    httpMethod: 'GET',
    authType: 'none',
    authSecretName: '',
    config: { engineManaged: true },
    rateLimitRpm: 60,
    priority: 3,
    isEnabled: true,
    supported: true,
    statusReason: '',
    isCustom: false
  },
  {
    id: 'f_gate',
    name: 'Gate.io Engine',
    sourceType: 'crypto',
    adapterKey: 'gate_rest',
    baseUrl: 'https://api.gateio.ws',
    endpoint: '/api/v4/spot/tickers',
    httpMethod: 'GET',
    authType: 'none',
    authSecretName: '',
    config: { engineManaged: true },
    rateLimitRpm: 60,
    priority: 4,
    isEnabled: true,
    supported: true,
    statusReason: '',
    isCustom: false
  },
  {
    id: 'f_tabloo',
    name: 'Tabloo Official TGJU Feed',
    sourceType: 'tabloo',
    adapterKey: 'tabloo_tgju',
    baseUrl: 'https://raw.githubusercontent.com/hidevs/tabloo/main/data',
    endpoint: '/latest-toman.json',
    httpMethod: 'GET',
    authType: 'none',
    authSecretName: '',
    config: {
      upstream: 'TGJU',
      mirrorBaseUrl: 'https://cdn.jsdelivr.net/gh/hidevs/tabloo@main/data',
      syncIntervalSec: 1800,
      fallbackAfterSec: 21600,
      excludeCrypto: true,
      files: ['symbols.json', 'latest-toman.json', 'latest.json', 'manifest.json', 'history/index.json']
    },
    rateLimitRpm: 10,
    priority: 5,
    isEnabled: true,
    supported: true,
    statusReason: '',
    isCustom: false
  },
  {
    id: 'f_nerkhara',
    name: 'NerkhAra Validated Feed',
    sourceType: 'domestic',
    adapterKey: 'nerkhara_rest',
    baseUrl: 'https://nerkhara.com',
    endpoint: '/api/v1/latest.json',
    httpMethod: 'GET',
    authType: 'none',
    authSecretName: '',
    config: { historyTemplate: '/api/v1/history/{id}.json', unit: 'IRT' },
    rateLimitRpm: 30,
    priority: 6,
    isEnabled: true,
    supported: true,
    statusReason: '',
    isCustom: false
  },
  {
    id: 'f_bonbast',
    name: 'Bonbast Market Rate',
    sourceType: 'domestic',
    adapterKey: 'bonbast_html',
    baseUrl: 'https://www.bonbast.com',
    endpoint: '/json',
    httpMethod: 'POST',
    authType: 'none',
    authSecretName: '',
    config: { htmlBootstrap: true, unit: 'IRT' },
    rateLimitRpm: 20,
    priority: 7,
    isEnabled: true,
    supported: true,
    statusReason: '',
    isCustom: false
  },
  {
    id: 'f_nerkh',
    name: 'TGJU / IranMarket Rate',
    sourceType: 'domestic',
    adapterKey: 'iran_market_tgju',
    baseUrl: 'https://iran-market.github.io',
    endpoint: '/data/latest-toman.json',
    httpMethod: 'GET',
    authType: 'none',
    authSecretName: '',
    config: { upstream: 'TGJU', historyTemplate: '/data/history/{symbol}.json' },
    rateLimitRpm: 20,
    priority: 8,
    isEnabled: true,
    supported: true,
    statusReason: '',
    isCustom: false
  },
  {
    id: 'f_wallex',
    name: 'Wallex USDT/TMN Bridge',
    sourceType: 'tether',
    adapterKey: 'wallex_tether_rest',
    baseUrl: 'https://api.wallex.ir',
    endpoint: '/v1/markets',
    httpMethod: 'GET',
    authType: 'none',
    authSecretName: '',
    config: { role: 'usdt_fallback', symbol: 'USDTTMN', unit: 'IRT' },
    rateLimitRpm: 30,
    priority: 10,
    isEnabled: true,
    supported: true,
    statusReason: '',
    isCustom: false
  },
  {
    id: 'f_tetherland',
    name: 'Tetherland USDT Fallback',
    sourceType: 'tether',
    adapterKey: 'tetherland_rest',
    baseUrl: 'https://api.tetherland.com',
    endpoint: '/currencies',
    httpMethod: 'GET',
    authType: 'none',
    authSecretName: '',
    config: { role: 'usdt_fallback', unit: 'IRT' },
    rateLimitRpm: 20,
    priority: 10,
    isEnabled: true,
    supported: true,
    statusReason: '',
    isCustom: false
  },
  {
    id: 'f_bitpin',
    name: 'Bitpin USDT Fallback',
    sourceType: 'tether',
    adapterKey: 'bitpin_rest',
    baseUrl: 'https://api.bitpin.ir',
    endpoint: '/v1/mkt/markets/',
    httpMethod: 'GET',
    authType: 'none',
    authSecretName: '',
    config: { role: 'usdt_fallback', symbol: 'USDT_IRT', unit: 'IRT' },
    rateLimitRpm: 20,
    priority: 11,
    isEnabled: true,
    supported: true,
    statusReason: '',
    isCustom: false
  },
  {
    id: 'f_wallex_depth',
    name: 'Wallex Depth Mid Fallback',
    sourceType: 'tether',
    adapterKey: 'wallex_depth_rest',
    baseUrl: 'https://api.wallex.ir',
    endpoint: '/v1/depth?symbol=USDTTMN',
    httpMethod: 'GET',
    authType: 'none',
    authSecretName: '',
    config: { role: 'usdt_fallback', priceType: 'mid', unit: 'IRT' },
    rateLimitRpm: 20,
    priority: 12,
    isEnabled: true,
    supported: true,
    statusReason: '',
    isCustom: false
  },
  {
    id: 'f_nerkhsanj',
    name: 'NerkhSanj Fallback & Archive',
    sourceType: 'domestic',
    adapterKey: 'nerkhsanj_rest',
    baseUrl: 'https://nerkh.jahankhahan.shop',
    endpoint: '/data/live.json',
    httpMethod: 'GET',
    authType: 'none',
    authSecretName: '',
    config: { role: 'domestic_fallback', prevCloseEndpoint: '/data/rates.json', unit: 'IRT' },
    rateLimitRpm: 20,
    priority: 13,
    isEnabled: true,
    supported: true,
    statusReason: '',
    isCustom: false
  },
  {
    id: 'f_persiantoolbox',
    name: 'PersianToolbox Fallback',
    sourceType: 'domestic',
    adapterKey: 'persiantoolbox_rest',
    baseUrl: 'https://persiantoolbox.ir',
    endpoint: '/api/market',
    httpMethod: 'GET',
    authType: 'none',
    authSecretName: '',
    config: { role: 'domestic_fallback', covers: ['gold18', 'usd'], unit: 'IRT' },
    rateLimitRpm: 15,
    priority: 14,
    isEnabled: true,
    supported: true,
    statusReason: '',
    isCustom: false
  },
  {
    id: 'f_nobitex_ws',
    name: 'Nobitex USDT/IRT WebSocket',
    sourceType: 'tether',
    adapterKey: 'nobitex_ws',
    baseUrl: 'wss://ws.nobitex.ir',
    endpoint: '/connection/websocket',
    httpMethod: 'GET',
    authType: 'none',
    authSecretName: '',
    config: { role: 'usdt_primary', symbol: 'USDTIRT', unit: 'IRT' },
    rateLimitRpm: 0,
    priority: 9,
    isEnabled: true,
    supported: true,
    statusReason: '',
    isCustom: false
  }
];

export function resolveAdapterSpec(adapterKey) {
  const key = String(adapterKey || '').trim().toLowerCase();
  if (key && Object.prototype.hasOwnProperty.call(ADAPTER_REGISTRY, key)) {
    return ADAPTER_REGISTRY[key];
  }
  return ADAPTER_REGISTRY.unsupported;
}

export function inferAdapterKeyFromLegacyFeed(feed) {
  if (!feed || typeof feed !== 'object') return 'unsupported';
  if (isWebSocketFeed(feed)) return 'websocket_unsupported';
  const id = String(feed.id || '');
  const match = DEFAULT_API_SOURCES.find((s) => s.id === id);
  if (match) return match.adapterKey;
  if (feed.adapterKey && ADAPTER_REGISTRY[feed.adapterKey]) return feed.adapterKey;
  return 'unsupported';
}

export function splitFullUrl(fullUrl) {
  try {
    const u = new URL(String(fullUrl || '').trim());
    return {
      baseUrl: `${u.protocol}//${u.host}`,
      endpoint: `${u.pathname}${u.search}` || '/'
    };
  } catch {
    return { baseUrl: String(fullUrl || '').trim(), endpoint: '' };
  }
}

export function composeSourceUrl(baseUrl, endpoint) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  const ep = String(endpoint || '').trim();
  if (!base) return ep;
  if (!ep) return base;
  if (/^https?:\/\//i.test(ep) || /^wss?:\/\//i.test(ep)) return ep;
  return ep.startsWith('/') || ep.startsWith('?') ? `${base}${ep}` : `${base}/${ep}`;
}

export function validateSourceInput(input = {}, { isEdit = false } = {}) {
  const name = String(input.name || '').trim().slice(0, 100);
  const fullUrl = input.url
    ? String(input.url).trim()
    : composeSourceUrl(input.baseUrl, input.endpoint);
  const rawMethod = String(input.httpMethod || 'GET').toUpperCase();
  const httpMethod = ['GET', 'POST', 'HEAD'].includes(rawMethod) ? rawMethod : 'GET';
  const rawAuthType = String(input.authType || 'none').toLowerCase();
  const AUTH_ALIAS = {
    none: 'none',
    bearer_env: 'bearer_env',
    bearer_secret: 'bearer_env',
    header_env: 'header_env',
    header_secret: 'header_env',
    basic_env: 'basic_env',
    query_env: 'query_env',
    query_secret: 'query_env'
  };
  const authType = AUTH_ALIAS[rawAuthType] || 'none';
  const rawSecretInput = String(input.authSecretName || '').trim();
  if (authType !== 'none' && rawSecretInput && !/^[A-Z][A-Z0-9_]{2,63}$/.test(rawSecretInput)) {
    return { ok: false, error: 'نام متغیر محیطی (Secret Name) فقط می‌تواند شامل حروف بزرگ انگلیسی، عدد و زیرخط باشد؛ هرگز مقدار واقعی کلید را وارد نکنید.' };
  }
  const rawSecretName = authType === 'none' ? '' : rawSecretInput;
  const sourceType = ['crypto', 'domestic', 'tether', 'tabloo', 'custom', 'websocket'].includes(String(input.sourceType || input.type || 'custom'))
    ? String(input.sourceType || input.type || 'custom')
    : 'custom';
  const adapterKeyRaw = String(input.adapterKey || (sourceType === 'websocket' ? 'websocket_unsupported' : 'unsupported')).trim();
  const adapter = resolveAdapterSpec(adapterKeyRaw);
  const rateLimitRpm = Math.min(600, Math.max(0, Math.floor(Number(input.rateLimitRpm ?? 30) || 0)));

  if (!name && !isEdit) {
    return { ok: false, error: 'نام منبع API الزامی است.' };
  }
  if (!fullUrl && !isEdit) {
    return { ok: false, error: 'آدرس پایه یا Endpoint الزامی است.' };
  }
  if (fullUrl) {
    const isNobitexOfficialWs = adapter.key === 'nobitex_ws' && /^wss:\/\/ws\.nobitex\.ir(\/|$)/i.test(fullUrl);
    if (!isNobitexOfficialWs && isWebSocketFeed({ url: fullUrl, type: sourceType, adapterKey: adapter.key })) {
      return {
        ok: false,
        error: UNSUPPORTED_WS_STATUS_REASON
      };
    }
    if (!isNobitexOfficialWs && (!fullUrl.startsWith('https://') || !isSafePublicUrl(fullUrl))) {
      return { ok: false, error: 'فقط آدرس‌های عمومی و امن (https:// روی پورت استاندارد) مجاز هستند؛ localhost و IP داخلی رد می‌شوند.' };
    }
  }

  // رد کردن هرگونه کلید محرمانه آشکار در config
  const rawConfig = input.config && typeof input.config === 'object' && !Array.isArray(input.config) ? { ...input.config } : {};
  const sanitizedConfig = sanitizeSourceConfig(rawConfig);

  // فقط اگر Adapter معتبر باشد و در صورت نیاز به Secret، نام متغیر محیطی تنظیم شده باشد
  let supported = Boolean(adapter.supported);
  let statusReason = supported ? '' : (adapter.description || 'این منبع دارای Adapter معتبر نیست.');
  let isEnabled = input.isEnabled !== undefined ? Boolean(input.isEnabled) : (input.status !== 'inactive');

  if (!supported) {
    isEnabled = false;
  }
  if (adapter.key === 'custom_json_rest') {
    const hasPath = Boolean(sanitizedConfig.pricePath && typeof sanitizedConfig.pricePath === 'string');
    if (!hasPath) {
      supported = true;
      isEnabled = false;
      statusReason = 'برای فعال‌سازی REST سفارشی، مسیر JSON قیمت (pricePath) باید تنظیم و آزمایش شود.';
    }
  }

  if (authType !== 'none' && !rawSecretName) {
    isEnabled = false;
    statusReason = 'نام متغیر محرمانه (Secret Env Name) برای احراز هویت تنظیم نشده است.';
  }

  const split = fullUrl ? splitFullUrl(fullUrl) : { baseUrl: '', endpoint: '' };
  return {
    ok: true,
    value: {
      name,
      sourceType,
      adapterKey: adapter.key,
      baseUrl: split.baseUrl,
      endpoint: split.endpoint,
      url: fullUrl,
      httpMethod,
      authType,
      authSecretName: authType === 'none' ? '' : rawSecretName,
      config: sanitizedConfig,
      rateLimitRpm,
      supported,
      isEnabled,
      statusReason
    }
  };
}

const FORBIDDEN_CONFIG_KEY_RE = /(api[_-]?key|secret|token|password|authorization|bearer|cookie|private)/i;
const ALLOWED_CONFIG_KEYS = new Set([
  'pricePath', 'changePath', 'timestampPath', 'symbolPath', 'itemsPath',
  'currency', 'unit', 'unitSize', 'headerName', 'queryParam',
  'syncIntervalSec', 'upstream', 'mirrorBaseUrl', 'excludeCrypto',
  'role', 'symbol', 'priceType', 'engineManaged', 'fallbackHost',
  'historyTemplate', 'prevCloseEndpoint', 'covers', 'htmlBootstrap', 'files'
]);

export function sanitizeSourceConfig(rawConfig) {
  const out = {};
  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) return out;
  for (const [k, v] of Object.entries(rawConfig)) {
    if (!ALLOWED_CONFIG_KEYS.has(k)) continue;
    if (FORBIDDEN_CONFIG_KEY_RE.test(k)) continue;
    if (typeof v === 'string') {
      out[k] = v.trim().slice(0, 200);
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
    } else if (typeof v === 'boolean') {
      out[k] = v;
    } else if (Array.isArray(v)) {
      out[k] = v.slice(0, 20).map((x) => String(x || '').slice(0, 80)).filter(Boolean);
    }
  }
  return out;
}

// استخراج امن مقدار با مسیر نقطه‌ای ساده از JSON (بدون eval و بدون Prototype Pollution)
export function readSafeJsonPath(obj, dotPath) {
  if (!obj || typeof dotPath !== 'string' || !dotPath.trim()) return undefined;
  const parts = dotPath.split('.').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0 || parts.length > 10) return undefined;
  let cur = obj;
  for (const key of parts) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
    if (cur === null || typeof cur !== 'object') return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, key)) return undefined;
    cur = cur[key];
  }
  return cur;
}

export function formatApiSourceForAdmin(src, { env = {}, connectedAssetsCount = 0 } = {}) {
  const adapter = resolveAdapterSpec(src.adapterKey || src.adapter_key);
  const authSecretName = String(src.authSecretName ?? src.auth_secret_name ?? '').trim();
  const authType = String(src.authType ?? src.auth_type ?? 'none');
  const authConfigured = authType === 'none'
    ? true
    : Boolean(authSecretName && env && typeof env[authSecretName] === 'string' && env[authSecretName].trim().length > 0);
  const supported = Boolean(adapter.supported && src.supported !== false && src.supported !== 0);
  const isEnabled = supported && Boolean(src.isEnabled ?? (src.is_enabled === 1 || src.status === 'active'));
  let configObj = {};
  if (src.config && typeof src.config === 'object') {
    configObj = sanitizeSourceConfig(src.config);
  } else if (typeof src.config_json === 'string' && src.config_json) {
    try { configObj = sanitizeSourceConfig(JSON.parse(src.config_json)); } catch {}
  }
  const baseUrl = String(src.baseUrl ?? src.base_url ?? '');
  const endpoint = String(src.endpoint ?? '');
  const fullUrl = src.url || composeSourceUrl(baseUrl, endpoint);
  return {
    id: src.id,
    name: src.name,
    sourceType: src.sourceType || src.source_type || src.type || adapter.sourceType,
    type: src.sourceType || src.source_type || src.type || adapter.sourceType,
    protocol: adapter.protocol,
    adapterKey: adapter.key,
    adapterLabel: adapter.label,
    managesCryptoEngine: Boolean(adapter.managesCryptoEngine),
    baseUrl,
    endpoint,
    url: fullUrl,
    httpMethod: src.httpMethod || src.http_method || 'GET',
    authType,
    authSecretName,
    authConfigured,
    config: configObj,
    rateLimitRpm: Number(src.rateLimitRpm ?? src.rate_limit_rpm ?? 30) || 0,
    priority: Number(src.priority) || 999,
    isEnabled,
    status: isEnabled ? 'active' : 'inactive',
    active: isEnabled,
    supported,
    statusReason: src.statusReason || src.status_reason || (!supported ? adapter.description : (!authConfigured ? 'مقدار Secret این منبع در سرور تنظیم نشده است.' : '')),
    isCustom: Boolean(src.isCustom ?? src.is_custom),
    connectedAssetsCount: Number(connectedAssetsCount || src.connectedAssetsCount || 0),
    lastRequestAt: src.lastRequestAt ?? src.last_request_at ?? null,
    lastSuccessAt: src.lastSuccessAt ?? src.last_success_at ?? null,
    lastError: String(src.lastError ?? src.last_error ?? ''),
    lastErrorAt: src.lastErrorAt ?? src.last_error_at ?? null,
    pingMs: unsupportedValue(supported, src.pingMs ?? src.last_ping_ms ?? null)
  };
}

function unsupportedValue(supported, val) {
  return supported ? (val ?? null) : null;
}
