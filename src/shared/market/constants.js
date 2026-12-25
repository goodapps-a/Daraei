// ماژول ثابت‌ها و نگاشت‌های بازار دارایی (Darayi Shared Market Constants)
// مستقل از محیط اجرا (مشترک بین Cloudflare Worker و Express Preview)

export const NERKHARA_MAP = {
  usdt: 'usdt',
  usd: 'usd',
  eur: 'eur',
  gbp: 'gbp',
  aed: 'aed',
  try: 'try',
  cny: 'cny',
  cad: 'cad',
  aud: 'aud',
  chf: 'chf',
  sar: 'sar',
  qar: 'qar',
  kwd: 'kwd',
  omr: 'omr',
  iqd: 'iqd',
  afn: 'afn',
  rub: 'rub',
  inr: 'inr',
  gold18: 'gold-18k',
  gold24: 'gold-24k',
  gram: 'gold-mesghal',
  coin: 'coin-emami',
  bahar: 'coin-bahar-azadi',
  halfcoin: 'coin-half',
  quartercoin: 'coin-quarter',
  gramcoin: 'coin-gram',
  silver999: 'silver-999'
};

export const BONBAST_MAP = {
  usd: ['usd1', 1],
  eur: ['eur1', 1],
  gbp: ['gbp1', 1],
  aed: ['aed1', 1],
  try: ['try1', 1],
  cny: ['cny1', 1],
  cad: ['cad1', 1],
  aud: ['aud1', 1],
  chf: ['chf1', 1],
  sar: ['sar1', 1],
  qar: ['qar1', 1],
  kwd: ['kwd1', 1],
  omr: ['omr1', 1],
  iqd: ['iqd1', 100],
  afn: ['afn1', 1],
  rub: ['rub1', 1],
  inr: ['inr1', 1],
  gold18: ['gol18', 1],
  gram: ['mithqal', 1],
  coin: ['emami1', 1],
  bahar: ['azadi1', 1],
  halfcoin: ['azadi1_2', 1],
  quartercoin: ['azadi1_4', 1],
  gramcoin: ['azadi1g', 1]
};

export const DOMESTIC_META = {
  usd: { name: 'دلار آمریکا', sym: 'USD', cat: 'currency' },
  eur: { name: 'یورو', sym: 'EUR', cat: 'currency' },
  gbp: { name: 'پوند انگلیس', sym: 'GBP', cat: 'currency' },
  aed: { name: 'درهم امارات', sym: 'AED', cat: 'currency' },
  try: { name: 'لیر ترکیه', sym: 'TRY', cat: 'currency' },
  cny: { name: 'یوان چین', sym: 'CNY', cat: 'currency' },
  cad: { name: 'دلار کانادا', sym: 'CAD', cat: 'currency' },
  aud: { name: 'دلار استرالیا', sym: 'AUD', cat: 'currency' },
  chf: { name: 'فرانک سوئیس', sym: 'CHF', cat: 'currency' },
  sar: { name: 'ریال عربستان', sym: 'SAR', cat: 'currency' },
  qar: { name: 'ریال قطر', sym: 'QAR', cat: 'currency' },
  kwd: { name: 'دینار کویت', sym: 'KWD', cat: 'currency' },
  omr: { name: 'ریال عمان', sym: 'OMR', cat: 'currency' },
  iqd: { name: 'دینار عراق', sym: 'IQD', cat: 'currency' },
  afn: { name: 'افغانی', sym: 'AFN', cat: 'currency' },
  rub: { name: 'روبل روسیه', sym: 'RUB', cat: 'currency' },
  inr: { name: 'روپیه هند', sym: 'INR', cat: 'currency' },
  gold18: { name: 'طلای ۱۸ عیار', sym: 'Gold18', cat: 'gold' },
  gold24: { name: 'طلای ۲۴ عیار', sym: 'Gold24', cat: 'gold' },
  gram: { name: 'مثقال طلا', sym: 'Mesghal', cat: 'gold' },
  coin: { name: 'سکه امامی', sym: 'Coin', cat: 'gold' },
  bahar: { name: 'سکه بهار آزادی', sym: 'Bahar', cat: 'gold' },
  halfcoin: { name: 'نیم‌سکه', sym: 'Half', cat: 'gold' },
  quartercoin: { name: 'ربع‌سکه', sym: 'Quarter', cat: 'gold' },
  gramcoin: { name: 'سکه گرمی', sym: 'Gram', cat: 'gold' },
  silver999: { name: 'نقره ۹۹۹ (هر گرم)', sym: 'Silver', cat: 'metal' }
};

export const IRAN_MARKET_MAP = {
  usdt: ['USDT_IRR', 'تتر', 'USDT', 'currency'],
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
  silver999: ['SILVER_999_IRR', 'نقره ۹۹۹ (هر گرم)', 'Silver', 'metal']
};

export const NERKH = {
  usd: ['dollar'],
  eur: ['euro'],
  gbp: ['pound', 'gbp'],
  aed: ['aed'],
  try: ['lira', 'try'],
  gold18: ['gold'],
  gold24: ['gold24'],
  gram: ['mesghal'],
  coin: ['coin'],
  halfcoin: ['half'],
  usdt: ['tether']
};

export const DOMESTIC_EXTRA = {
  cny: ['yuan', 'یوان چین', 'CNY', 'currency'],
  cad: ['cad', 'دلار کانادا', 'CAD', 'currency'],
  aud: ['aud', 'دلار استرالیا', 'AUD', 'currency'],
  chf: ['chf', 'فرانک سوئیس', 'CHF', 'currency'],
  sar: ['sar', 'ریال عربستان', 'SAR', 'currency'],
  qar: ['qar', 'ریال قطر', 'QAR', 'currency'],
  kwd: ['kwd', 'دینار کویت', 'KWD', 'currency'],
  omr: ['omr', 'ریال عمان', 'OMR', 'currency'],
  iqd: ['iqd', 'دینار عراق', 'IQD', 'currency'],
  afn: ['afn', 'افغانی', 'AFN', 'currency'],
  rub: ['rub', 'روبل روسیه', 'RUB', 'currency'],
  inr: ['inr', 'روپیه هند', 'INR', 'currency'],
  bahar: ['bahar', 'سکه بهار آزادی', 'Bahar', 'gold'],
  quartercoin: ['quarter', 'ربع‌سکه', 'Quarter', 'gold'],
  gramcoin: ['gram', 'سکهٔ گرمی', 'Gram', 'gold'],
  silver999: ['silver', 'نقرهٔ ۹۹۹ (هر گرم)', 'Silver', 'metal']
};

export const CORE_ASSETS = {
  usd: 'دلار آمریکا',
  eur: 'یورو',
  gbp: 'پوند انگلیس',
  aed: 'درهم امارات',
  try: 'لیر ترکیه',
  cad: 'دلار کانادا',
  gold18: 'طلای ۱۸ عیار',
  gold24: 'طلای ۲۴ عیار',
  coin: 'سکه امامی',
  halfcoin: 'نیم‌سکه',
  gram: 'طلای آب‌شده',
  btc: 'بیت‌کوین',
  eth: 'اتریوم',
  usdt: 'تتر',
  sol: 'سولانا',
  bnb: 'بایننس کوین',
  xrp: 'ریپل',
  silver: 'نقره جهانی',
  sp500: 'شاخص S&P 500'
};

export const EXCLUDED_STABLES = new Set([
  'usdc', 'dai', 'fdusd', 'tusd', 'usdp', 'busd', 'pyusd', 'usdd', 'usds', 'usd1', 'usdg',
  'paxg', 'eurc', 'ustc', 'xaut', 'frax', 'usde', 'rlusd', 'lusd', 'gusd', 'crvusd',
  'fxusd', 'alusd', 'mim', 'bgt', 'usdn', 'usdx', 'ssv', 'susd', 'dola', 'deusd',
  'btcst', 'steth', 'wsteth', 'weeth', 'reth', 'cbeth', 'eeth', 'eurt', 'usdt0'
]);

export const SKIP_BASES = new Set(
  'USDT USDC FDUSD TUSD USDP BUSD DAI AEUR EUR GBP TRY BRL ARS UAH PLN RON CZK JPY MXN COP ZAR NGN RUB BIDR IDRT USD1 USDE XUSD USDS RLUSD CAD AUD CHF SAR QAR KWD OMR IQD AFN INR CNY'.split(' ')
);

export const NON_CRYPTO = new Set([
  'usd', 'eur', 'gbp', 'aed', 'try', 'gold18', 'gold24', 'coin', 'halfcoin', 'gram',
  'silver', 'sp500', 'usdt',
  ...Object.keys(DOMESTIC_EXTRA),
  ...Object.keys(IRAN_MARKET_MAP)
]);

export const ALL_DOMESTIC_IDS = Object.keys(DOMESTIC_META);
export const D1_HISTORY_ASSET_IDS = ['usdt', ...ALL_DOMESTIC_IDS];

export const KV_SNAPSHOT_KEY = 'prices:snapshot:v1';
export const KV_SNAPSHOT_VERSION = 1;

export const CHART_RANGES = {
  '1H': 3600,
  '1D': 86400,
  '3D': 259200,
  '1W': 604800,
  '1M': 2592000,
  '1Y': 31536000,
  '3Y': 94608000,
  'ALL': 315360000
};

export const CHART_KLINE_CONFIG = {
  '1H': ['1m', 60],
  '1D': ['5m', 288],
  '3D': ['1h', 72],
  '1W': ['4h', 42],
  '1M': ['8h', 90],
  '1Y': ['1d', 365],
  '3Y': ['3d', 365],
  'ALL': ['1w', 260]
};

export const PRIORITY_SPARK_CRYPTO_IDS = [
  'btc', 'eth', 'sol', 'bnb', 'xrp', 'doge', 'ada', 'trx', 'avax', 'link',
  'sui', 'ton', 'shib', 'dot', 'near', 'pepe', 'ltc', 'uni', 'atom', 'xlm',
  'bch', 'arb', 'op', 'apt', 'inj', 'kas', 'tia', 'fet', 'xmr', 'usdc'
];

export const ASSET_ID_RE = /^[a-z0-9_]{1,64}$/;

export function isValidAssetId(id) {
  return typeof id === 'string' && ASSET_ID_RE.test(id);
}

export const UNSUPPORTED_WS_STATUS_REASON =
  'اتصال WebSocket فقط برای منبع رسمی تتر نوبیتکس (f_nobitex_ws) پشتیبانی می‌شود.';

export function isSupportedWebSocketFeed(feed) {
  if (!feed || typeof feed !== 'object') return false;
  const id = String(feed.id || '').trim().toLowerCase();
  const adapterKey = String(feed.adapterKey || feed.adapter_key || '').trim().toLowerCase();
  return id === 'f_nobitex_ws' || adapterKey === 'nobitex_ws';
}

export function isWebSocketFeed(feed) {
  if (!feed || typeof feed !== 'object') return false;
  if (isSupportedWebSocketFeed(feed)) return false;
  const url = String(feed.url || '').trim().toLowerCase();
  const type = String(feed.type || feed.protocol || '').trim().toLowerCase();
  return type === 'websocket' || url.startsWith('wss://') || url.startsWith('ws://');
}

export const DEFAULT_SYSTEM_FEEDS = [
  { id: 'f_binance_rest', name: 'Binance Public REST API', url: 'https://data-api.binance.vision/api/v3/ticker/24hr', type: 'crypto', status: 'active', pingMs: 44, reliability: '99.9%', priority: 1 },
  { id: 'f_kucoin', name: 'KuCoin Tickers API', url: 'https://api.kucoin.com/api/v1/market/allTickers', type: 'crypto', status: 'active', pingMs: 48, reliability: '100%', priority: 2 },
  { id: 'f_okx', name: 'OKX Market Feed', url: 'https://www.okx.com/api/v5/market/tickers?instType=SPOT', type: 'crypto', status: 'active', pingMs: 62, reliability: '99.8%', priority: 3 },
  { id: 'f_gate', name: 'Gate.io Engine', url: 'https://api.gateio.ws/api/v4/spot/tickers', type: 'crypto', status: 'active', pingMs: 55, reliability: '100%', priority: 4 },
  { id: 'f_tabloo', name: 'Tabloo Official TGJU Feed', url: 'https://raw.githubusercontent.com/hidevs/tabloo/main/data/latest-toman.json', type: 'tabloo', status: 'active', pingMs: 95, reliability: '99.5%', priority: 5 },
  { id: 'f_nerkhara', name: 'NerkhAra Validated Feed', url: 'https://nerkhara.com/api/v1/latest.json', type: 'domestic', status: 'active', pingMs: 34, reliability: '99.9%', priority: 6 },
  { id: 'f_bonbast', name: 'Bonbast Market Rate', url: 'https://www.bonbast.com', type: 'domestic', status: 'active', pingMs: 42, reliability: '99.7%', priority: 7 },
  { id: 'f_nerkh', name: 'TGJU / IranMarket Rate', url: 'https://iran-market.github.io/data/latest-toman.json', type: 'domestic', status: 'active', pingMs: 38, reliability: '99.6%', priority: 8 },
  {
    id: 'f_nobitex_ws',
    name: 'Nobitex USDT/IRT WebSocket',
    url: 'wss://ws.nobitex.ir/connection/websocket',
    type: 'tether',
    status: 'active',
    pingMs: null,
    reliability: 'زنده',
    priority: 9,
    supported: true,
    adapterKey: 'nobitex_ws',
    statusReason: null
  },
  { id: 'f_wallex', name: 'Wallex USDT/TMN Bridge', url: 'https://api.wallex.ir/v1/markets', type: 'tether', status: 'active', pingMs: 30, reliability: '100%', priority: 10 }
];

function sanitizeFeedEntry(raw) {
  const next = { ...raw };
  if (isSupportedWebSocketFeed(next)) {
    next.type = next.type === 'websocket' ? 'tether' : (next.type || 'tether');
    next.supported = true;
    next.adapterKey = 'nobitex_ws';
    next.status = next.status === 'inactive' ? 'inactive' : 'active';
    next.statusReason = null;
    if (!next.reliability || next.reliability === 'غیرفعال') next.reliability = 'زنده';
    return next;
  }
  if (isWebSocketFeed(next)) {
    next.status = 'inactive';
    next.pingMs = null;
    next.reliability = 'غیرفعال';
    next.supported = false;
    next.statusReason = UNSUPPORTED_WS_STATUS_REASON;
  } else {
    next.status = next.status === 'inactive' ? 'inactive' : 'active';
    next.supported = next.supported !== false;
  }
  return next;
}

export function normalizeSystemFeeds(list) {
  const seen = new Set();
  const clean = [];
  for (const raw of (Array.isArray(list) ? list : [])) {
    if (!raw || !raw.id || raw.id === 'f_binance_ws' || seen.has(raw.id)) continue;
    seen.add(raw.id);
    clean.push(sanitizeFeedEntry(raw));
  }
  for (const def of DEFAULT_SYSTEM_FEEDS) {
    if (!seen.has(def.id)) {
      seen.add(def.id);
      clean.push(sanitizeFeedEntry(def));
    }
  }
  clean.sort((a, b) => (Number(a.priority) || 9999) - (Number(b.priority) || 9999));
  clean.forEach((f, idx) => { f.priority = idx + 1; });
  return clean;
}

export function formatFeed(f) {
  const supportedWs = isSupportedWebSocketFeed(f);
  const unsupported = !supportedWs && (isWebSocketFeed(f) || f?.supported === false);
  const status = unsupported ? 'inactive' : (f?.status === 'inactive' ? 'inactive' : 'active');
  return {
    ...f,
    status,
    pingMs: unsupported ? null : (f?.pingMs ?? null),
    reliability: unsupported ? 'غیرفعال' : (f?.reliability || (supportedWs ? 'زنده' : '100%')),
    active: !unsupported && status === 'active',
    supported: !unsupported,
    statusReason: unsupported ? (f?.statusReason || UNSUPPORTED_WS_STATUS_REASON) : (f?.statusReason || null),
    protocol: supportedWs ? 'wss' : (f?.type || 'api')
  };
}

/**
 * تشخیص دقیق نمادهای «حباب» سکه (بدون حذف غلط نمادهایی مثل «مثقال / بدون حباب»)
 */
export function isTablooBubbleSymbol(raw) {
  const sym = String(raw?.symbol || raw?.id || '').trim().toUpperCase();
  const nfa = String(raw?.name_fa || raw?.nameFa || '').replace(/[\u200c\s]+/g, ' ').trim();
  const nen = String(raw?.name_en || raw?.nameEn || '').toLowerCase();
  if (/(^|_)BUBBLE(_|$)|HOBAB/.test(sym)) return true;
  if (/بدون\s*حباب|no\s*bubble|ex[- ]?bubble|without\s*bubble/i.test(`${nfa} ${nen}`)) return false;
  if (nfa.includes('حباب') || /\bbubble\b/.test(nen)) return true;
  return false;
}
