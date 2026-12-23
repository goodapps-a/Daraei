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
import { fetchTablooLatestPrices, makeTablooInternalId } from './tabloo.js';
import { fetchNobitexWsSnapshot } from './nobitex-ws.js';
import { selectEffectiveNonCryptoSource, TABLOO_FALLBACK_AFTER_SEC } from '../market/source-policy.js';
import { isTablooBubbleSymbol } from '../catalog/names.js';

export const TABLOO_BUBBLE_TARGET_MAP = Object.freeze({
  COIN_EMAMI_BUBBLE_IRR: { assetId: 'coin', label: 'حباب سکه امامی' },
  COIN_BAHAR_BUBBLE_IRR: { assetId: 'bahar', label: 'حباب سکه بهار آزادی' },
  COIN_HALF_BUBBLE_IRR: { assetId: 'halfcoin', label: 'حباب نیم سکه' },
  COIN_QUARTER_BUBBLE_IRR: { assetId: 'quartercoin', label: 'حباب ربع سکه' },
  COIN_GRAMI_BUBBLE_IRR: { assetId: 'gramcoin', label: 'حباب سکه گرمی' },
  GOLD_17_TRANSFER: { assetId: 'gram', label: 'حباب آبشده' }
});

export function extractTablooBubbles(tablooRes, nowSec = Math.floor(Date.now() / 1000)) {
  const bubbles = {};
  const map = tablooRes?.pricesBySymbol;
  if (!(map instanceof Map)) return bubbles;
  for (const [extSym, spec] of Object.entries(TABLOO_BUBBLE_TARGET_MAP)) {
    const rec = map.get(extSym);
    if (!rec || !rec.valid) continue;
    const rawPrice = Number(rec.price);
    if (!Number.isFinite(rawPrice) || rawPrice === 0) continue;
    const ts = Number(rec.sourceTimestamp || tablooRes?.publishedTs || 0);
    if (ts > 1500000000 && ts > nowSec + 1800) continue;
    bubbles[spec.assetId] = {
      value: preservePricePrecision(rawPrice),
      label: spec.label,
      symbol: extSym,
      unit: rec.unit || 'toman',
      currency: rec.currency || 'IRT',
      updatedAt: ts > 1500000000 ? Math.floor(ts) : null
    };
  }
  return bubbles;
}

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

export function parseTablooDomesticLatest(tablooRes, nowSec = Math.floor(Date.now() / 1000)) {
  const dict = {};
  const map = tablooRes?.pricesBySymbol;
  if (!(map instanceof Map)) return dict;
  for (const [extSym, rec] of map.entries()) {
    if (!rec || !rec.valid || !(Number(rec.price) > 0)) continue;
    if (TABLOO_BUBBLE_TARGET_MAP[extSym] || isTablooBubbleSymbol({ symbol: extSym })) continue;
    const internalId = makeTablooInternalId(extSym);
    if (!internalId || internalId === 'usdt') continue;
    const ts = Number(rec.sourceTimestamp || tablooRes?.publishedTs || 0);
    if (ts > 1500000000 && ts > nowSec + 1800) continue;
    dict[internalId] = {
      ...rec,
      internalId,
      srcTs: ts > 1500000000 ? Math.floor(ts) : null
    };
  }
  return dict;
}

export function resolveDomesticFeedOrder(systemFeeds = []) {
  const list = Array.isArray(systemFeeds) ? systemFeeds : [];
  const feedActiveMap = new Map(list.map((f) => [f.id, f.status === 'active']));
  const feedPriorityMap = new Map(list.map((f, idx) => [f.id, Number(f.priority) || (idx + 1)]));
  const isFeedOn = (id) => (feedActiveMap.has(id) ? feedActiveMap.get(id) : true);
  const feedPrio = (id, fallbackPrio) => (feedPriorityMap.has(id) ? feedPriorityMap.get(id) : fallbackPrio);

  const domesticFeedOrder = [
    { key: 'tabloo', id: 'f_tabloo', prio: feedPrio('f_tabloo', 5) },
    { key: 'nerkhara', id: 'f_nerkhara', prio: feedPrio('f_nerkhara', 6) },
    { key: 'bonbast', id: 'f_bonbast', prio: feedPrio('f_bonbast', 7) },
    { key: 'iran_market', id: 'f_nerkh', prio: feedPrio('f_nerkh', 8) }
  ]
    .filter((x) => isFeedOn(x.id))
    .sort((a, b) => a.prio - b.prio)
    .map((x) => x.key);

  const tetherFeedOrder = [
    { key: 'nobitex_ws', id: 'f_nobitex_ws', prio: feedPrio('f_nobitex_ws', 9) },
    { key: 'wallex', id: 'f_wallex', prio: feedPrio('f_wallex', 10) },
    { key: 'nerkhara', id: 'f_nerkhara', prio: feedPrio('f_nerkhara', 11) },
    { key: 'nobitex', id: 'f_nerkh', prio: feedPrio('f_nerkh', 12) },
    { key: 'tetherland', id: 'f_tetherland', prio: feedPrio('f_tetherland', 13) },
    { key: 'bitpin', id: 'f_bitpin', prio: feedPrio('f_bitpin', 14) },
    { key: 'wallex_depth_mid', id: 'f_wallex_depth', prio: feedPrio('f_wallex_depth', 15) }
  ]
    .filter((x) => isFeedOn(x.id))
    .sort((a, b) => a.prio - b.prio)
    .map((x) => x.key);

  return { domesticFeedOrder, tetherFeedOrder, isFeedOn };
}

export async function fetchTetherRate({
  fetchJson = null,
  naDict = {},
  imDict = {},
  systemFeeds = [],
  tetherWsTick = null,
  fetchTetherWs = null,
  wsSnapshotTimeoutMs = 3500
} = {}) {
  const fetcher = typeof fetchJson === 'function' ? fetchJson : createFetchJson();
  const { tetherFeedOrder } = resolveDomesticFeedOrder(systemFeeds);
  const order = tetherFeedOrder.length ? tetherFeedOrder : ['nobitex_ws', 'wallex', 'nerkhara', 'nobitex', 'tetherland', 'bitpin', 'wallex_depth_mid'];
  let fallbackReason = null;

  const formatUsdtPrice = (v) => {
    const p = preservePricePrecision(v);
    return p >= 1000 ? Math.round(p * 100) / 100 : p;
  };

  for (let i = 0; i < order.length; i++) {
    const key = order[i];
    const isFallback = i > 0;
    try {
      if (key === 'nobitex_ws') {
        const wsTick = tetherWsTick && tetherWsTick.ok && Number(tetherWsTick.price) > 10000
          ? tetherWsTick
          : (typeof fetchTetherWs === 'function'
            ? await fetchTetherWs()
            : await fetchNobitexWsSnapshot({ timeoutMs: wsSnapshotTimeoutMs }));
        if (wsTick && wsTick.ok && Number(wsTick.price) > 10000) {
          const p = formatUsdtPrice(wsTick.price);
          return {
            ok: true,
            source: 'nobitex_ws',
            usedFallback: isFallback,
            fallbackReason: isFallback ? fallbackReason : null,
            record: {
              id: 'usdt',
              price: p,
              change: Number.isFinite(Number(wsTick.change)) ? Number(wsTick.change) : null,
              src: 'nobitex_ws',
              sourceTimestamp: wsTick.sourceTimestamp || null,
              unit: 'IRT',
              extra: {
                kind: 'crypto',
                name: 'تتر',
                symbol: 'USDT',
                priceType: wsTick.priceType || 'last',
                transport: wsTick.mode === 'persistent' ? 'ws_persistent' : 'ws_snapshot',
                fallbackReason: null
              }
            }
          };
        }
        if (i === 0) fallbackReason = wsTick?.error || 'ws_unavailable';
        continue;
      }

      if (key === 'wallex') {
        const wx = await fetcher('https://api.wallex.ir/v1/markets', 4);
        const u = wx?.result?.symbols?.USDTTMN;
        const lastP = Number(u?.stats?.lastPrice);
        if (lastP > 10000) {
          const chg = Number.isFinite(Number(u?.stats?.['24h_ch'])) ? Number(u?.stats?.['24h_ch']) : null;
          return {
            ok: true,
            source: 'wallex',
            usedFallback: isFallback,
            fallbackReason: isFallback ? fallbackReason : null,
            record: {
              id: 'usdt',
              price: formatUsdtPrice(lastP),
              change: chg,
              src: 'wallex',
              sourceTimestamp: null,
              unit: 'IRT',
              extra: { kind: 'crypto', name: 'تتر', symbol: 'USDT', priceType: 'last', fallbackReason: isFallback ? fallbackReason : null }
            }
          };
        }
      }

      if (key === 'nerkhara' && naDict.usdt) {
        const nu = naDict.usdt;
        return {
          ok: true,
          source: 'nerkhara',
          usedFallback: isFallback,
          fallbackReason: isFallback ? fallbackReason : null,
          record: {
            id: 'usdt',
            price: formatUsdtPrice(nu.price),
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
              spreadPct: Number.isFinite(Number(nu.spread_pct)) ? Number(nu.spread_pct) : undefined,
              fallbackReason: isFallback ? fallbackReason : null
            }
          }
        };
      }

      if (key === 'nobitex' && imDict.USDT_IRR) {
        const iu = imDict.USDT_IRR;
        return {
          ok: true,
          source: 'nobitex',
          usedFallback: isFallback,
          fallbackReason: isFallback ? fallbackReason : null,
          record: {
            id: 'usdt',
            price: formatUsdtPrice(iu.price),
            change: Number.isFinite(Number(iu.change_pct)) ? Number(iu.change_pct) : null,
            src: 'nobitex',
            sourceTimestamp: iu.srcTs,
            unit: 'IRT',
            extra: { kind: 'crypto', name: 'تتر', symbol: 'USDT', priceType: 'last', fallbackReason: isFallback ? fallbackReason : null }
          }
        };
      }

      if (key === 'tetherland') {
        const tl = await fetcher('https://api.tetherland.com/currencies', 4);
        const u = tl?.data?.currencies?.USDT;
        if (u && Number(u.price) > 10000) {
          const chg = Number.isFinite(Number(u.diff24d)) ? Number(u.diff24d) : null;
          return {
            ok: true,
            source: 'tetherland',
            usedFallback: isFallback,
            fallbackReason: isFallback ? fallbackReason : null,
            record: {
              id: 'usdt',
              price: formatUsdtPrice(u.price),
              change: chg,
              src: 'tetherland',
              sourceTimestamp: null,
              unit: 'IRT',
              extra: { kind: 'crypto', name: 'تتر', symbol: 'USDT', priceType: 'last', fallbackReason: isFallback ? fallbackReason : null }
            }
          };
        }
      }

      if (key === 'bitpin') {
        const bp = await fetcher('https://api.bitpin.ir/v1/mkt/markets/', 4);
        const m = (bp?.results || []).find((x) => x.code === 'USDT_IRT');
        if (m && Number(m.price) > 10000) {
          const chg = Number.isFinite(Number(m.price_info?.change)) ? Number(m.price_info?.change) : null;
          return {
            ok: true,
            source: 'bitpin',
            usedFallback: isFallback,
            fallbackReason: isFallback ? fallbackReason : null,
            record: {
              id: 'usdt',
              price: formatUsdtPrice(m.price),
              change: chg,
              src: 'bitpin',
              sourceTimestamp: null,
              unit: 'IRT',
              extra: { kind: 'crypto', name: 'تتر', symbol: 'USDT', priceType: 'last', fallbackReason: isFallback ? fallbackReason : null }
            }
          };
        }
      }

      if (key === 'wallex_depth_mid') {
        const wd = await fetcher('https://api.wallex.ir/v1/depth?symbol=USDTTMN', 3);
        const bestBid = Number(wd?.result?.bid?.[0]?.price);
        const bestAsk = Number(wd?.result?.ask?.[0]?.price);
        const mid = bestBid > 0 && bestAsk > 0 ? formatUsdtPrice((bestBid + bestAsk) / 2) : formatUsdtPrice(bestBid || bestAsk);
        if (mid > 10000) {
          return {
            ok: true,
            source: 'wallex_depth_mid',
            usedFallback: isFallback,
            fallbackReason: isFallback ? fallbackReason : null,
            record: {
              id: 'usdt',
              price: mid,
              change: null,
              src: 'wallex_depth_mid',
              sourceTimestamp: null,
              unit: 'IRT',
              extra: { kind: 'crypto', name: 'تتر', symbol: 'USDT', priceType: 'mid', method: 'orderbook_mid', fallbackReason: isFallback ? fallbackReason : null }
            }
          };
        }
      }
    } catch (err) {
      if (i === 0 && !fallbackReason) fallbackReason = err?.message || `${key}_error`;
    }
  }

  return { ok: false, source: null, usedFallback: false, fallbackReason, record: null };
}

export function resolvePrimaryDomesticAssets({
  tablooDict = {},
  tablooBubbles = {},
  naDict = {},
  bbDict = {},
  imDict = {},
  domesticFeedOrder = ['tabloo', 'nerkhara', 'bonbast', 'iran_market'],
  prevClosesMap = {},
  prevItems = {},
  nowSec = Math.floor(Date.now() / 1000),
  tablooFallbackAfterSec = TABLOO_FALLBACK_AFTER_SEC,
  tablooEnabled = true
}) {
  const records = [];
  const resolvedIds = new Set();
  const sourcesSummary = {};
  const fallbackReasons = {};
  const effectiveOrder = Array.isArray(domesticFeedOrder) && domesticFeedOrder.length
    ? domesticFeedOrder
    : ['tabloo', 'nerkhara', 'bonbast', 'iran_market'];

  const pickOhlcExtra = (item) => {
    const out = {};
    const h = Number(item?.high);
    const l = Number(item?.low);
    const o = Number(item?.open);
    const pc = Number(item?.prevClose ?? item?.prev_close);
    if (Number.isFinite(h) && h > 0) out.dayHigh = preservePricePrecision(h);
    if (Number.isFinite(l) && l > 0) out.dayLow = preservePricePrecision(l);
    if (Number.isFinite(o) && o > 0) out.dayOpen = preservePricePrecision(o);
    if (Number.isFinite(pc) && pc > 0) out.prevClose = preservePricePrecision(pc);
    return out;
  };

  const buildTabloo = (item) => ({
    src: 'tabloo',
    price: preservePricePrecision(item.price),
    rawChg: item.changePct,
    ts: item.srcTs,
    currency: item.currency || 'IRT',
    stale: Boolean(item.stale),
    extra: {
      priceType: 'published',
      displayUnit: item.unit || 'toman',
      unitSize: Number(item.unitSize) > 0 ? Number(item.unitSize) : 1,
      ...pickOhlcExtra(item)
    }
  });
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

  const hasCandFor = (srcKey, id) => {
    if (srcKey === 'tabloo') return Boolean(tablooEnabled && tablooDict[id]?.price > 0 && !tablooDict[id]?.stale);
    if (srcKey === 'nerkhara') return Boolean(NERKHARA_MAP[id] && naDict[NERKHARA_MAP[id]]?.price > 0);
    if (srcKey === 'bonbast') return Boolean(BONBAST_MAP[id] && bbDict[id]?.price > 0);
    if (srcKey === 'iran_market') {
      const sym = (IRAN_MARKET_MAP[id] || [])[0];
      return Boolean(sym && imDict[sym]?.price > 0);
    }
    return false;
  };
  const pairedUsdEurSrc = effectiveOrder.find((s) => hasCandFor(s, 'usd') && hasCandFor(s, 'eur')) || null;

  for (const id of ALL_DOMESTIC_IDS) {
    const meta = DOMESTIC_META[id];
    const imSym = (IRAN_MARKET_MAP[id] || [])[0];
    const naKey = NERKHARA_MAP[id];
    const tbItem = tablooDict[id] || null;
    const imItem = imSym ? imDict[imSym] : null;
    const naItem = naKey ? naDict[naKey] : null;
    const bbItem = BONBAST_MAP[id] ? bbDict[id] : null;

    const hasValidTablooUsd = Boolean(tablooEnabled && tablooDict.usd?.price > 0 && !tablooDict.usd?.stale);
    const hasValidTablooEur = Boolean(tablooEnabled && tablooDict.eur?.price > 0 && !tablooDict.eur?.stale);
    const usePairedOverride = (id === 'usd' || id === 'eur') && pairedUsdEurSrc && (
      effectiveOrder[0] !== 'tabloo' || (!hasValidTablooUsd && !hasValidTablooEur)
    );
    const itemOrder = usePairedOverride
      ? [pairedUsdEurSrc, ...effectiveOrder.filter((s) => s !== pairedUsdEurSrc)]
      : effectiveOrder;

    const decision = selectEffectiveNonCryptoSource({
      assetId: id,
      feedOrder: itemOrder,
      candidates: {
        tabloo: tbItem ? () => buildTabloo(tbItem) : null,
        nerkhara: naItem ? () => buildNerkhara(naItem) : null,
        bonbast: bbItem ? () => buildBonbast(bbItem) : null,
        iran_market: imItem ? () => buildIranMarket(imItem) : null
      },
      prevItem: prevItems?.[id] || null,
      nowSec,
      fallbackAfterSec: tablooFallbackAfterSec,
      tablooEnabled
    });

    const chosen = decision.chosen;
    if (decision.usedFallback && decision.fallbackReason) {
      fallbackReasons[id] = decision.fallbackReason;
    }

    if (chosen && chosen.price > 0) {
      const normalizedCat = meta.cat === 'gold' && id === 'silver999'
        ? 'metal'
        : (meta.cat === 'gold' ? 'gold_coin' : meta.cat);
      const chg = resolveDomesticChange(id, chosen.price, chosen.rawChg, prevClosesMap, prevItems?.[id]);
      const realBubble = (tablooBubbles && tablooBubbles[id]) || null;
      records.push({
        id,
        price: chosen.price,
        change: chg,
        src: chosen.src,
        sourceTimestamp: chosen.ts,
        unit: chosen.currency || 'IRT',
        extra: {
          kind: 'domestic',
          name: meta.name,
          sym: meta.sym,
          cat: normalizedCat,
          ...chosen.extra,
          ...(realBubble ? { bubble: realBubble } : {})
        }
      });
      resolvedIds.add(id);
      sourcesSummary[chosen.src] = (sourcesSummary[chosen.src] || 0) + 1;
    }
  }

  return { records, resolvedIds, sourcesSummary, fallbackReasons };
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
  fetchTabloo = null,
  tetherWsTick = null,
  fetchTetherWs = null,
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
  const tablooEnabled = isFeedOn('f_tabloo');
  const tablooFn = typeof fetchTabloo === 'function'
    ? fetchTabloo
    : () => fetchTablooLatestPrices({ fetchJson: fetcher, resolveAssetId: makeTablooInternalId, timeoutSec: 6 });

  const [tbResult, imResult, naResult, bbResult] = await Promise.allSettled([
    tablooEnabled ? tablooFn() : Promise.resolve(null),
    isFeedOn('f_nerkh') ? fetcher('https://iran-market.github.io/data/latest-toman.json', 5) : Promise.resolve(null),
    isFeedOn('f_nerkhara') ? fetcher('https://nerkhara.com/api/v1/latest.json', 5) : Promise.resolve(null),
    isFeedOn('f_bonbast') ? bonbastFn(nowSec) : Promise.resolve({ dict: {}, ts: null })
  ]);

  const tbData = tbResult.status === 'fulfilled' ? tbResult.value : null;
  const imData = imResult.status === 'fulfilled' ? imResult.value : null;
  const naData = naResult.status === 'fulfilled' ? naResult.value : null;
  const bbDict = (bbResult.status === 'fulfilled' && bbResult.value && bbResult.value.dict) ? bbResult.value.dict : {};

  const tablooDict = parseTablooDomesticLatest(tbData, nowSec);
  const tablooBubbles = extractTablooBubbles(tbData, nowSec);
  const naDict = parseNerkharaLatest(naData, nowSec);
  const imDict = parseIranMarketLatest(imData, nowSec);

  const tetherResult = await fetchTetherRate({
    fetchJson: fetcher,
    naDict,
    imDict,
    systemFeeds,
    tetherWsTick,
    fetchTetherWs
  });
  const prevClosesMap = await getPrevCloses();

  const primary = resolvePrimaryDomesticAssets({
    tablooDict,
    tablooBubbles,
    naDict,
    bbDict,
    imDict,
    domesticFeedOrder,
    prevClosesMap,
    prevItems,
    nowSec,
    tablooEnabled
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
    sourcesSummary,
    fallbackReasons: primary.fallbackReasons,
    tablooLatestCount: Object.keys(tablooDict).length,
    tablooPublishedTs: Number(tbData?.publishedTs || 0) || null,
    tablooBubbles
  };
}
