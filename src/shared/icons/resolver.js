// Shared cryptocurrency icon resolution and dynamic registry merging (runtime-independent)
import { LEGACY_COINCAP_ICONS, CURATED_CRYPTO_ICONS, REAL_X_CRYPTOS } from './catalog.js';
import { buildLocalCryptoIconsMap } from './local-icons.js';

export function normalizeCryptoIconName(val) {
  return String(val || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// نگاشت لوگوی رمزارز بر اساس شناسه یکتای دارایی (ID -> Slug/Name -> Symbol غیرتکراری)
export function resolveCryptoIconByAssetId(asset, maps = {}) {
  if (!asset) return '';
  const id = String(asset.id || '').toLowerCase().trim();
  const sym = String(asset.symbol || asset.sym || '').toLowerCase().trim();
  const nameNorm = normalizeCryptoIconName(asset.name || asset.en || '');
  const {
    localIcons = {},
    curatedIcons = {},
    idMap = {},
    nameMap = {},
    symbolMap = {},
    symbolCounts = {},
    realXCryptos = new Set()
  } = maps;

  // ۱. تطبیق دقیق با شناسه یکتای دارایی (ID) در فایل‌های محلی و نگاشت‌های صریح
  if (id) {
    if (localIcons[id]) return localIcons[id];
    if (curatedIcons[id]) return curatedIcons[id];
    if (idMap[id]) return idMap[id];
  }

  // ۲. تطبیق با نام یکتا / slug دارایی پیش از Symbol
  if (nameNorm) {
    if (idMap[nameNorm]) return idMap[nameNorm];
    if (nameMap[nameNorm]) return nameMap[nameNorm];
  }
  if (id) {
    const idNorm = normalizeCryptoIconName(id);
    if (idNorm && nameMap[idNorm]) return nameMap[idNorm];
  }

  // ۳. پیشوندهای ضریب‌دار (1000PEPE, 1MBABYDOGE) یا جفت‌ارزهای بایننس/اوکی‌ایکس در صورتی که نماد مقصد تکراری نباشد
  const stripped = id ? id.replace(/^(1000+|1m)/, '') : '';
  const alt = (stripped && stripped !== id) ? stripped : (id.startsWith('ok') && id.length > 3 ? id.slice(2) : '');
  const isSymAmbiguous = Boolean(sym && Number(symbolCounts[sym] || 0) > 1);

  if (alt && !isSymAmbiguous) {
    if (localIcons[alt]) return localIcons[alt];
    if (curatedIcons[alt]) return curatedIcons[alt];
    if (idMap[alt]) return idMap[alt];
    if (symbolMap[alt]) return symbolMap[alt];
  }

  // ۴. استفاده از Symbol فقط زمانی که نماد بین دارایی‌های فعال تکراری نباشد (جلوگیری از لوگوی اشتباه برای نمادهای همنام)
  if (sym && !isSymAmbiguous) {
    if (localIcons[sym] && (!id || sym === id || !id.includes('-'))) return localIcons[sym];
    if (curatedIcons[sym] && (!id || sym === id || !id.includes('-'))) return curatedIcons[sym];
    if (symbolMap[sym]) return symbolMap[sym];
  }

  // ۵. توکن‌های سهام x-stock واقعی نه رمزارزهای واقعی با حرف x
  if (id && !realXCryptos.has(id) && !isSymAmbiguous) {
    const xm = /^x([a-z]{1,6})$/.exec(id);
    if (xm) return `https://financialmodelingprep.com/image-stock/${xm[1].toUpperCase()}.png`;
  }

  return '';
}

/** @param {any} [opts] */
export async function buildDynamicCryptoIconsMap({
  pricesItems = {},
  localIcons = buildLocalCryptoIconsMap(),
  fetchJson = null,
  cmcTopLimit = 3500,
  timeouts = {}
} = {}) {
  const safeItems = (pricesItems && typeof pricesItems === 'object') ? pricesItems : {};
  const activeKeys = new Set(Object.keys(safeItems).map((k) => k.toLowerCase()));
  const symbolCounts = {};
  for (const [k, item] of Object.entries(safeItems)) {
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

  const missingActiveKeys = [...activeKeys].filter((k) => safeItems[k]?.crypto && !hasLocalCover(k));
  if (Object.keys(localIcons).length >= 1000 && activeKeys.size > 0 && missingActiveKeys.length === 0) {
    const mergedLocal = { ...LEGACY_COINCAP_ICONS, ...CURATED_CRYPTO_ICONS, ...localIcons };
    for (const [k, item] of Object.entries(safeItems)) {
      if (!item || !item.crypto) continue;
      const resolved = resolveCryptoIconByAssetId(
        { id: k, sym: item.sym, name: item.name },
        {
          localIcons,
          curatedIcons: CURATED_CRYPTO_ICONS,
          symbolMap: LEGACY_COINCAP_ICONS,
          symbolCounts,
          realXCryptos: REAL_X_CRYPTOS
        }
      );
      if (resolved) mergedLocal[k.toLowerCase()] = resolved;
    }
    return { icons: mergedLocal, usedLocalFastPath: true };
  }

  const cmcTimeout = Number(timeouts.cmc) || 6;
  const cpTimeout = Number(timeouts.cp) || 6;
  const cgTimeout = Number(timeouts.cg) || 5;

  const symbolMap = {};
  const idMap = {};
  const nameMap = {};

  const fetcher = typeof fetchJson === 'function'
    ? fetchJson
    : async (url, sec) => {
        const res = await globalThis.fetch(url, {
          headers: { accept: 'application/json', 'user-agent': 'Darayi/1.0' },
          signal: AbortSignal.timeout(sec * 1000)
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      };

  const [cmcRes, cpRes, cg1Res, cg2Res] = await Promise.allSettled([
    fetcher('https://api.coinmarketcap.com/data-api/v3/cryptocurrency/listing?start=1&limit=3500&sortBy=market_cap&sortType=desc&convert=USD', cmcTimeout),
    fetcher('https://api.coinpaprika.com/v1/coins', cpTimeout),
    fetcher('https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=250&page=1', cgTimeout),
    fetcher('https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=250&page=2', cgTimeout)
  ]);

  const cmcList = (cmcRes.status === 'fulfilled' && cmcRes.value?.data?.cryptoCurrencyList) || [];
  const cmcTopCoins = new Set();
  for (let idx = 0; idx < cmcList.length; idx++) {
    const c = cmcList[idx];
    const s = String(c?.symbol || '').toLowerCase().trim();
    if (!s || !c?.id) continue;
    const url = `https://s2.coinmarketcap.com/static/img/coins/64x64/${c.id}.png`;
    if (idx < cmcTopLimit) cmcTopCoins.add(s);
    if (!symbolMap[s]) symbolMap[s] = url;
    const slug = String(c.slug || '').toLowerCase().trim();
    if (slug && !idMap[slug]) idMap[slug] = url;
    const nn = normalizeCryptoIconName(c.name);
    if (nn && !nameMap[nn]) nameMap[nn] = url;
    const sl = normalizeCryptoIconName(c.slug);
    if (sl && !nameMap[sl]) nameMap[sl] = url;
  }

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

  const cpSymbolMap = {};
  if (cpRes.status === 'fulfilled' && Array.isArray(cpRes.value)) {
    const sortedCp = cpRes.value
      .filter((c) => c && c.is_active !== false && c.id && c.symbol)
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
    const item = safeItems[k];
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

  return { icons: out, usedLocalFastPath: false };
}
