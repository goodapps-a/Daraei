// Shared domestic currency/gold/coin and Tether (USDT/IRT) provider parsing & fallback orchestration (runtime-independent)
import {
  NERKHARA_MAP,
  BONBAST_MAP,
  DOMESTIC_META,
  IRAN_MARKET_MAP,
  NERKH,
  DOMESTIC_EXTRA,
  ALL_DOMESTIC_IDS,
  preservePricePrecision,
  parseUtcTimestamp,
  domesticTime,
  resolveDomesticChange
} from '../market/index.js';
import { fetchBonbastData } from './bonbast.js';
import { createFetchJson } from './http.js';

export function parseNerkharaLatest(naData, nowSec = Math.floor(Date.now() / 1000)) {
  const naDict = {};
  if (naData && naData.stale !== true && Array.isArray(naData.items)) {
    for (const it of naData.items) {
      if (it && it.id && it.stale !== true && it.unit === 'IRT' && Number(it.price) > 0) {
        const srcTs = parseUtcTimestamp(it.updated_utc || naData.generated_utc, nowSec);
        if (!srcTs || (nowSec - srcTs <= 72 * 3600)) {
          naDict[it.id] = { ...it, srcTs };
        }
      }
    }
  }
  return naDict;
}

export function parseIranMarketLatest(imData, nowSec = Math.floor(Date.now() / 1000)) {
  const imDict = {};
  if (imData && imData.data && imData.data.categories) {
    const imGenTs = parseUtcTimestamp(imData.data.generated_at, nowSec);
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
        const itemTs = parseUtcTimestamp(x.timestamp, nowSec) || imGenTs;
        imDict[x.symbol] = { ...x, srcTs: itemTs };
      }
    }
  }
  return imDict;
}

export function resolveDomesticFeedOrder(systemFeeds = []) {
  const list = Array.isArray(systemFeeds) ? systemFeeds : [];
  const feedActiveMap = new Map(list.map((f) => [f.id, f.status === 'active']));
  const feedPriorityMap = new Map(list.map((f, idx) => [f.id, Number(f.priority) || (idx + 1)]));
  const isFeedOn = (id) => (feedActiveMap.has(id) ? feedActiveMap.get(id) : true);
  const feedPrio = (id, fallbackPrio) => (feedPriorityMap.has(id) ? feedPriorityMap.get(id) : fallbackPrio);

  const domesticFeedOrder = [
    { key: 'nerkhara', id: 'f_nerkhara', prio: feedPrio('f_nerkhara', 5) },
    { key: 'bonbast', id: 'f_bonbast', prio: feedPrio('f_bonbast', 6) },
    { key: 'iran_market', id: 'f_nerkh', prio: feedPrio('f_nerkh', 7) }
  ]
    .filter((x) => isFeedOn(x.id))
    .sort((a, b) => a.prio - b.prio)
    .map((x) => x.key);

  return { domesticFeedOrder, isFeedOn };
}

export async function fetchTetherRate({ fetchJson = null, naDict = {}, imDict = {} } = {}) {
  const fetcher = typeof fetchJson === 'function' ? fetchJson : createFetchJson();

  // اولویت ۱: والکس (آخرین معامله واقعی بازار USDTTMN)
  try {
    const wx = await fetcher('https://api.wallex.ir/v1/markets', 4);
    const u = wx?.result?.symbols?.USDTTMN;
    const lastP = Number(u?.stats?.lastPrice);
    if (lastP > 10000) {
      const chg = Number.isFinite(Number(u?.stats?.['24h_ch'])) ? Number(u?.stats?.['24h_ch']) : null;
      return {
        ok: true,
        source: 'wallex',
        record: {
          id: 'usdt',
          price: Math.round(lastP),
          change: chg,
          src: 'wallex',
          sourceTimestamp: null,
          unit: 'IRT',
          extra: { kind: 'crypto', name: 'تتر', symbol: 'USDT', priceType: 'last' }
        }
      };
    }
  } catch {}

  // اولویت ۲: نرخ‌آرا (Volume-Weighted از صرافی‌های داخلی با زمان انتشار دقیق)
  if (naDict.usdt) {
    const nu = naDict.usdt;
    return {
      ok: true,
      source: 'nerkhara',
      record: {
        id: 'usdt',
        price: Math.round(Number(nu.price)),
        change: Number.isFinite(Number(nu.change_pct)) ? Number(nu.change_pct) : null,
        src: 'nerkhara',
        sourceTimestamp: nu.srcTs,
        unit: 'IRT',
        extra: {
          kind: 'crypto',
          name: 'تتر',
          symbol: 'USDT',
          priceType: nu.method || 'volume-weighted',
          method: nu.method || 'volume-weighted',
          sourcesCount: Number(nu.sources) || undefined,
          spreadPct: Number.isFinite(Number(nu.spread_pct)) ? Number(nu.spread_pct) : undefined
        }
      }
    };
  }

  // اولویت ۳: ایران‌مارکت (نوبیتکس USDT_IRR)
  if (imDict.USDT_IRR) {
    const iu = imDict.USDT_IRR;
    return {
      ok: true,
      source: 'nobitex',
      record: {
        id: 'usdt',
        price: Math.round(Number(iu.price)),
        change: Number.isFinite(Number(iu.change_pct)) ? Number(iu.change_pct) : null,
        src: 'nobitex',
        sourceTimestamp: iu.srcTs,
        unit: 'IRT',
        extra: { kind: 'crypto', name: 'تتر', symbol: 'USDT', priceType: 'last' }
      }
    };
  }

  // اولویت ۴: تترلند
  try {
    const tl = await fetcher('https://api.tetherland.com/currencies', 4);
    const u = tl?.data?.currencies?.USDT;
    if (u && Number(u.price) > 10000) {
      const chg = Number.isFinite(Number(u.diff24d)) ? Number(u.diff24d) : null;
      return {
        ok: true,
        source: 'tetherland',
        record: {
          id: 'usdt',
          price: Math.round(Number(u.price)),
          change: chg,
          src: 'tetherland',
          sourceTimestamp: null,
          unit: 'IRT',
          extra: { kind: 'crypto', name: 'تتر', symbol: 'USDT', priceType: 'last' }
        }
      };
    }
  } catch {}

  // اولویت ۵: بیت‌پین
  try {
    const bp = await fetcher('https://api.bitpin.ir/v1/mkt/markets/', 4);
    const m = (bp?.results || []).find((x) => x.code === 'USDT_IRT');
    if (m && Number(m.price) > 10000) {
      const chg = Number.isFinite(Number(m.price_info?.change)) ? Number(m.price_info?.change) : null;
      return {
        ok: true,
        source: 'bitpin',
        record: {
          id: 'usdt',
          price: Math.round(Number(m.price)),
          change: chg,
          src: 'bitpin',
          sourceTimestamp: null,
          unit: 'IRT',
          extra: { kind: 'crypto', name: 'تتر', symbol: 'USDT', priceType: 'last' }
        }
      };
    }
  } catch {}

  // اولویت ۶: میانگین اردربوک والکس (با برچسب صریح priceType: 'mid')
  try {
    const wd = await fetcher('https://api.wallex.ir/v1/depth?symbol=USDTTMN', 3);
    const bestBid = Number(wd?.result?.bid?.[0]?.price);
    const bestAsk = Number(wd?.result?.ask?.[0]?.price);
    const mid = bestBid > 0 && bestAsk > 0 ? Math.round((bestBid + bestAsk) / 2) : (bestBid || bestAsk);
    if (mid > 10000) {
      return {
        ok: true,
        source: 'wallex_depth_mid',
        record: {
          id: 'usdt',
          price: mid,
          change: null,
          src: 'wallex_depth_mid',
          sourceTimestamp: null,
          unit: 'IRT',
          extra: { kind: 'crypto', name: 'تتر', symbol: 'USDT', priceType: 'mid', method: 'orderbook_mid' }
        }
      };
    }
  } catch {}

  return { ok: false, source: null, record: null };
}

export function resolvePrimaryDomesticAssets({
  naDict = {},
  bbDict = {},
  imDict = {},
  domesticFeedOrder = ['nerkhara', 'bonbast', 'iran_market'],
  prevClosesMap = {},
  prevItems = {}
}) {
  const records = [];
  const resolvedIds = new Set();
  const sourcesSummary = {};
  const nerkharaHasUsdEur = Boolean(naDict.usd && naDict.eur);
  const bonbastHasUsdEur = Boolean(bbDict.usd && bbDict.eur);
  const iranMarketHasUsdEur = Boolean(imDict.USD_IRR_FREE && imDict.EUR_IRR_FREE);
  const effectiveOrder = Array.isArray(domesticFeedOrder) && domesticFeedOrder.length
    ? domesticFeedOrder
    : ['nerkhara', 'bonbast', 'iran_market'];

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

  const usdEurReady = {
    nerkhara: nerkharaHasUsdEur,
    bonbast: bonbastHasUsdEur,
    iran_market: iranMarketHasUsdEur
  };

  for (const id of ALL_DOMESTIC_IDS) {
    const meta = DOMESTIC_META[id];
    const imSym = (IRAN_MARKET_MAP[id] || [])[0];
    const naKey = NERKHARA_MAP[id];
    const imItem = imSym ? imDict[imSym] : null;
    const naItem = naKey ? naDict[naKey] : null;
    const bbItem = BONBAST_MAP[id] ? bbDict[id] : null;

    const builders = {
      nerkhara: naItem ? () => buildNerkhara(naItem) : null,
      bonbast: bbItem ? () => buildBonbast(bbItem) : null,
      iran_market: imItem ? () => buildIranMarket(imItem) : null
    };

    let chosen = null;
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
      const chg = resolveDomesticChange(id, chosen.price, chosen.rawChg, prevClosesMap, prevItems?.[id]);
      records.push({
        id,
        price: chosen.price,
        change: chg,
        src: chosen.src,
        sourceTimestamp: chosen.ts,
        unit: 'IRT',
        extra: { kind: 'domestic', name: meta.name, sym: meta.sym, cat: meta.cat, ...chosen.extra }
      });
      resolvedIds.add(id);
      sourcesSummary[chosen.src] = (sourcesSummary[chosen.src] || 0) + 1;
    }
  }

  return { records, resolvedIds, sourcesSummary };
}

export async function fetchDomesticFallbackAssets({
  fetchJson = null,
  resolvedIds = new Set(),
  prevClosesMap = {},
  prevItems = {},
  nowSec = Math.floor(Date.now() / 1000)
}) {
  const fetcher = typeof fetchJson === 'function' ? fetchJson : createFetchJson();
  const records = [];
  const sourcesSummary = {};

  // اگر هر یک از دارایی‌های داخلی در منابع اول موجود نبود، فقط برای همان دارایی‌های جاافتاده به سراغ Nerkhsanj برو
  const missingIds = ALL_DOMESTIC_IDS.filter((id) => !resolvedIds.has(id));
  if (missingIds.length > 0) {
    try {
      const j = await fetcher('https://nerkh.jahankhahan.shop/data/live.json', 5);
      const nsTs = domesticTime(j, nowSec * 1000);
      for (const id of missingIds) {
        if (resolvedIds.has(id)) continue;
        const meta = DOMESTIC_META[id];
        const keys = NERKH[id] || (DOMESTIC_EXTRA[id] ? [DOMESTIC_EXTRA[id][0]] : []);
        const k = keys.find((key) => Number(j?.rates?.[key]) > 0);
        if (k) {
          const v = preservePricePrecision(j.rates[k]);
          if (v > 0) {
            const chg = resolveDomesticChange(id, v, j?.change?.[k], prevClosesMap, prevItems?.[id]);
            records.push({
              id,
              price: v,
              change: chg,
              src: 'nerkhsanj',
              sourceTimestamp: nsTs,
              unit: 'IRT',
              extra: { kind: 'domestic', name: meta.name, sym: meta.sym, cat: meta.cat, priceType: 'published' }
            });
            resolvedIds.add(id);
            sourcesSummary.nerkhsanj = (sourcesSummary.nerkhsanj || 0) + 1;
          }
        }
      }
    } catch {}
  }

  // پشتیبان نهایی برای طلای ۱۸ عیار و دلار آزاد
  if (!resolvedIds.has('gold18') || !resolvedIds.has('usd')) {
    try {
      const pt = await fetcher('https://persiantoolbox.ir/api/market', 4);
      if (pt?.ok && pt?.data) {
        const d = pt.data;
        const ptTs = parseUtcTimestamp(d.timestamp, nowSec);
        if (!resolvedIds.has('gold18') && d.gold?.pricePerGram > 0) {
          const gold18P = Math.round(d.gold.pricePerGram / 10);
          if (gold18P > 0) {
            const chg = resolveDomesticChange('gold18', gold18P, d.gold.change24h, prevClosesMap, prevItems?.gold18);
            records.push({
              id: 'gold18',
              price: gold18P,
              change: chg,
              src: 'persiantoolbox',
              sourceTimestamp: ptTs,
              unit: 'IRT',
              extra: { kind: 'domestic', name: 'طلای ۱۸ عیار', sym: 'Gold18', cat: 'gold', priceType: 'published' }
            });
            resolvedIds.add('gold18');
            sourcesSummary.persiantoolbox = (sourcesSummary.persiantoolbox || 0) + 1;
          }
        }
        if (!resolvedIds.has('usd') && d.currencies?.IRR?.rate > 0) {
          const usdP = Math.round(d.currencies.IRR.rate / 10);
          if (usdP > 10000) {
            const chg = resolveDomesticChange('usd', usdP, d.currencies.IRR?.change24h, prevClosesMap, prevItems?.usd);
            records.push({
              id: 'usd',
              price: usdP,
              change: chg,
              src: 'persiantoolbox',
              sourceTimestamp: ptTs,
              unit: 'IRT',
              extra: { kind: 'domestic', name: 'دلار آمریکا', sym: 'USD', cat: 'currency', priceType: 'published' }
            });
            resolvedIds.add('usd');
            sourcesSummary.persiantoolbox = (sourcesSummary.persiantoolbox || 0) + 1;
          }
        }
      }
    } catch {}
  }

  return { records, resolvedIds, sourcesSummary };
}

/** @param {any} [opts] */
export async function fetchDomesticAndTetherBatch({
  fetchJson = null,
  fetchBonbast = null,
  getPrevCloses = async () => ({}),
  systemFeeds = [],
  prevItems = {},
  nowSec = Math.floor(Date.now() / 1000)
} = {}) {
  const fetcher = typeof fetchJson === 'function' ? fetchJson : createFetchJson();
  const bonbastFn = typeof fetchBonbast === 'function'
    ? fetchBonbast
    : (t) => fetchBonbastData({ nowSec: t });

  const { domesticFeedOrder, isFeedOn } = resolveDomesticFeedOrder(systemFeeds);

  const [imResult, naResult, bbResult] = await Promise.allSettled([
    isFeedOn('f_nerkh') ? fetcher('https://iran-market.github.io/data/latest-toman.json', 5) : Promise.resolve(null),
    isFeedOn('f_nerkhara') ? fetcher('https://nerkhara.com/api/v1/latest.json', 5) : Promise.resolve(null),
    isFeedOn('f_bonbast') ? bonbastFn(nowSec) : Promise.resolve({ dict: {}, ts: null })
  ]);

  const imData = imResult.status === 'fulfilled' ? imResult.value : null;
  const naData = naResult.status === 'fulfilled' ? naResult.value : null;
  const bbDict = (bbResult.status === 'fulfilled' && bbResult.value && bbResult.value.dict) ? bbResult.value.dict : {};

  const naDict = parseNerkharaLatest(naData, nowSec);
  const imDict = parseIranMarketLatest(imData, nowSec);

  const tetherResult = await fetchTetherRate({ fetchJson: fetcher, naDict, imDict });
  const prevClosesMap = await getPrevCloses();

  const primary = resolvePrimaryDomesticAssets({
    naDict,
    bbDict,
    imDict,
    domesticFeedOrder,
    prevClosesMap,
    prevItems
  });

  const fallback = await fetchDomesticFallbackAssets({
    fetchJson: fetcher,
    resolvedIds: primary.resolvedIds,
    prevClosesMap,
    prevItems,
    nowSec
  });

  const sourcesSummary = { ...primary.sourcesSummary };
  for (const [k, v] of Object.entries(fallback.sourcesSummary)) {
    sourcesSummary[k] = (sourcesSummary[k] || 0) + v;
  }

  return {
    tetherResult,
    domesticRecords: [...primary.records, ...fallback.records],
    resolvedDomesticIds: primary.resolvedIds,
    sourcesSummary
  };
}
