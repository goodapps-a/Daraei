// Shared multi-exchange crypto provider adapters & fallback orchestration (runtime-independent)
import { EXCLUDED_STABLES, SKIP_BASES, NON_CRYPTO } from '../market/index.js';
import { normalizeCandleOpenTimeSec, parseBinanceKlineEntry } from '../history/series.js';
import { createFetchJson } from './http.js';

export const DEFAULT_CRYPTO_FEED_ORDER = ['binance', 'kucoin', 'okx', 'gate'];

/** @param {any} [opts] */
export function createExchangeSources({
  fetchJson = null,
  nowSec = () => Math.floor(Date.now() / 1000),
  timeouts = {},
  binanceHosts = ['https://data-api.binance.vision/api/v3'],
  breakOnBinance403 = true
} = {}) {
  const fetcher = typeof fetchJson === 'function' ? fetchJson : createFetchJson();
  const kucoinTickerT = Number(timeouts.kucoinTicker) || 6;
  const kucoinKlineT = Number(timeouts.kucoinKline) || 5;
  const okxTickerT = Number(timeouts.okxTicker) || 6;
  const okxKlineT = Number(timeouts.okxKline) || 5;
  const gateTickerT = Number(timeouts.gateTicker) || 6;
  const gateKlineT = Number(timeouts.gateKline) || 5;
  const binanceT = Number(timeouts.binance) || 5;
  const hosts = Array.isArray(binanceHosts) && binanceHosts.length
    ? binanceHosts
    : ['https://data-api.binance.vision/api/v3'];

  const fetchBinance = async (path) => {
    let error;
    for (const host of hosts) {
      try {
        return await fetcher(host + path, binanceT);
      } catch (e) {
        error = e;
        if (breakOnBinance403 && e && e.message && String(e.message).includes('403')) break;
      }
    }
    throw error || new Error('Binance unreachable');
  };

  return {
    kucoin: {
      async tickers() {
        const j = await fetcher('https://api.kucoin.com/api/v1/market/allTickers', kucoinTickerT);
        const list = j && j.data && j.data.ticker;
        if (!Array.isArray(list)) throw new Error('KuCoin bad ticker payload');
        const ts = Number(j.data.time) > 0 ? Math.floor(+j.data.time / 1000) : null;
        return list.filter((x) => String(x.symbol).endsWith('-USDT')).map((x) => {
          const last = +x.last;
          const cr = Number(x.changeRate);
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
        const effIv = iv === '1mo' ? '1w' : (iv === '3d' ? '1d' : iv);
        const effLim = iv === '1mo'
          ? Math.min(Math.max(lim * 5, 160), 200)
          : (iv === '3d' ? Math.min(lim * 3, 1500) : lim);
        const sec = { '1m': 60, '5m': 300, '15m': 900, '30m': 1800, '1h': 3600, '4h': 14400, '6h': 21600, '8h': 28800, '1d': 86400, '1w': 604800 }[effIv] || 300;
        const type = { '1m': '1min', '5m': '5min', '15m': '15min', '30m': '30min', '1h': '1hour', '4h': '4hour', '6h': '6hour', '8h': '8hour', '1d': '1day', '1w': '1week' }[effIv] || '5min';
        const end = nowSec();
        const j = await fetcher(`https://api.kucoin.com/api/v1/market/candles?type=${type}&symbol=${encodeURIComponent(pair)}&startAt=${end - sec * effLim}&endAt=${end}`, kucoinKlineT);
        return (j.data || []).map((c) => [normalizeCandleOpenTimeSec(c[0]), +c[2]]);
      }
    },
    okx: {
      async tickers() {
        const j = await fetcher('https://www.okx.com/api/v5/market/tickers?instType=SPOT', okxTickerT);
        if (j.code !== '0' || !Array.isArray(j.data)) throw new Error('OKX bad response ' + (j.msg || ''));
        return j.data.filter((x) => String(x.instId).endsWith('-USDT')).map((x) => ({
          base: x.instId.slice(0, -5),
          pair: x.instId,
          last: +x.last,
          open: +x.open24h,
          vol: +x.volCcy24h,
          ts: Number(x.ts) > 0 ? Math.floor(+x.ts / 1000) : null
        }));
      },
      async klines(pair, iv, lim) {
        const effIv = iv === '8h' ? '4h' : (iv === '3d' ? '1d' : iv);
        const effLim = iv === '8h' ? lim * 2 : (iv === '3d' ? lim * 3 : lim);
        const bar = { '1m': '1m', '5m': '5m', '15m': '15m', '30m': '30m', '1h': '1H', '4h': '4H', '6h': '6H', '1d': '1D', '1w': '1W', '1mo': '1M' }[effIv] || '5m';
        const firstLimit = Math.min(effLim, 300);
        const j1 = await fetcher(`https://www.okx.com/api/v5/market/candles?instId=${encodeURIComponent(pair)}&bar=${bar}&limit=${firstLimit}`, okxKlineT);
        const rows1 = Array.isArray(j1?.data) ? j1.data : [];
        let all = rows1.map((c) => [normalizeCandleOpenTimeSec(c[0]), +c[4]]);
        // صفحه‌بندی برای بازه‌های بلندمدت یا بازه‌های تجمیع‌شده (مانند 1Y/3Y که از سقف 300 کندل OKX بیشتر است)
        let lastRows = rows1;
        for (let page = 0; page < 3 && all.length < effLim && lastRows.length >= 200; page++) {
          const oldestMs = lastRows[lastRows.length - 1]?.[0];
          if (!oldestMs) break;
          try {
            const remLimit = Math.min(300, effLim - all.length + 10);
            const jNext = await fetcher(`https://www.okx.com/api/v5/market/candles?instId=${encodeURIComponent(pair)}&bar=${bar}&after=${encodeURIComponent(oldestMs)}&limit=${remLimit}`, okxKlineT);
            const nextRows = Array.isArray(jNext?.data) ? jNext.data : [];
            if (!nextRows.length) break;
            all = all.concat(nextRows.map((c) => [normalizeCandleOpenTimeSec(c[0]), +c[4]]));
            lastRows = nextRows;
          } catch {
            break;
          }
        }
        return all;
      }
    },
    gate: {
      async tickers() {
        const rows = await fetcher('https://api.gateio.ws/api/v4/spot/tickers', gateTickerT);
        if (!Array.isArray(rows)) throw new Error('Gate bad response');
        return rows.filter((x) => String(x.currency_pair).endsWith('_USDT')).map((x) => {
          const last = +x.last;
          const ch = Number(x.change_percentage);
          return {
            base: x.currency_pair.slice(0, -5),
            pair: x.currency_pair,
            last,
            open: Number.isFinite(ch) && ch > -100 ? last / (1 + ch / 100) : NaN,
            vol: +x.quote_volume,
            ts: null
          };
        });
      },
      async klines(pair, iv, lim) {
        const gateIv = iv === '6h' ? '1h' : (iv === '3d' ? '1d' : (iv === '1w' ? '7d' : (iv === '1mo' ? '30d' : iv)));
        const gateLim = iv === '6h' ? Math.min(lim * 6, 999) : (iv === '3d' ? Math.min(lim * 3, 999) : Math.min(lim, 999));
        const j = await fetcher(`https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=${encodeURIComponent(pair)}&interval=${gateIv}&limit=${gateLim}`, gateKlineT);
        return Array.isArray(j) ? j.map((c) => [normalizeCandleOpenTimeSec(c[0]), +c[2]]) : [];
      }
    },
    binance: {
      async tickers() {
        const rows = await fetchBinance('/ticker/24hr?type=MINI');
        if (!Array.isArray(rows)) throw new Error('Binance bad response');
        const usdtRows = rows.filter((x) => x && String(x.symbol).endsWith('USDT'));
        let maxCloseTs = 0;
        for (const x of usdtRows) {
          const ts = Number(x.closeTime) > 0 ? Math.floor(+x.closeTime / 1000) : 0;
          if (ts > maxCloseTs) maxCloseTs = ts;
        }
        const activeCutoff = maxCloseTs > 1500000000 ? maxCloseTs - 3600 : 0;
        return usdtRows
          .filter((x) => {
            if (x.count !== undefined && Number(x.count) <= 0) return false;
            const ts = Number(x.closeTime) > 0 ? Math.floor(+x.closeTime / 1000) : 0;
            if (activeCutoff > 0 && ts > 0 && ts < activeCutoff) return false;
            return true;
          })
          .map((x) => ({
            base: String(x.symbol).slice(0, -4),
            pair: x.symbol,
            last: +x.lastPrice,
            open: +x.openPrice,
            vol: +x.quoteVolume,
            ts: Number(x.closeTime) > 0 ? Math.floor(+x.closeTime / 1000) : null
          }));
      },
      async klines(pair, iv, lim) {
        const binanceIv = iv === '1mo' ? '1M' : iv;
        const rows = await fetchBinance(`/klines?symbol=${encodeURIComponent(pair)}&interval=${binanceIv}&limit=${Math.min(lim, 1000)}`);
        return Array.isArray(rows) ? rows.map(parseBinanceKlineEntry).filter(Boolean) : [];
      }
    }
  };
}

export function mapFeedIdToExchange(fid, availableSources = null) {
  if (fid === 'f_kucoin') return 'kucoin';
  if (fid === 'f_okx') return 'okx';
  if (fid === 'f_gate') return 'gate';
  if (fid === 'f_binance_rest' || fid === 'f_binance') return 'binance';
  const stripped = String(fid || '').replace(/^f_/, '');
  if (!availableSources) return stripped || null;
  return availableSources[stripped] ? stripped : null;
}

export function resolveCryptoFeedOrder(systemFeeds = [], availableSources = null) {
  const order = (Array.isArray(systemFeeds) ? systemFeeds : [])
    .filter((f) => f && f.type === 'crypto' && f.status === 'active')
    .sort((a, b) => (Number(a.priority) || 999) - (Number(b.priority) || 999))
    .map((f) => mapFeedIdToExchange(f.id, availableSources))
    .filter((id) => Boolean(id) && (!availableSources || Boolean(availableSources[id])));
  return order.length ? [...new Set(order)] : [...DEFAULT_CRYPTO_FEED_ORDER];
}

export function filterAndRankCryptoTickers(rows, { cap = 350, minVol = 2000, requireUnicodeAlnumBase = true } = {}) {
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((x) =>
      x &&
      x.last > 0 &&
      (x.vol || 0) >= minVol &&
      (!requireUnicodeAlnumBase || /^[\p{L}\p{N}]{1,30}$/u.test(String(x.base))) &&
      !SKIP_BASES.has(String(x.base).toUpperCase()) &&
      !NON_CRYPTO.has(String(x.base).toLowerCase()) &&
      !EXCLUDED_STABLES.has(String(x.base).toLowerCase()) &&
      !/(?:3L|3S|2L|2S|5L|5S|UP|DOWN|BEAR|BULL)$/i.test(String(x.base))
    )
    .sort((a, b) => (b.vol || 0) - (a.vol || 0))
    .slice(0, cap);
}

/** @param {any} opts */
export async function fetchCryptoTickersWithFallback({
  sources,
  systemFeeds = [],
  cap = 350,
  requireUnicodeAlnumBase = true,
  maxErrorLen = 60,
  maxJoinedErrorLen = 220
}) {
  const order = resolveCryptoFeedOrder(systemFeeds, sources);
  const errors = [];
  for (const name of order) {
    if (!sources || !sources[name]) continue;
    try {
      const rawRows = await sources[name].tickers();
      const rows = filterAndRankCryptoTickers(rawRows, { cap, requireUnicodeAlnumBase });
      if (rows.length < 15) throw new Error('insufficient pairs: ' + rows.length);
      return { ok: true, source: name, rows, errors };
    } catch (e) {
      errors.push(name + ': ' + String(e?.message || e).slice(0, maxErrorLen));
    }
  }
  return {
    ok: false,
    source: null,
    rows: [],
    errors,
    error: errors.join(' | ').slice(0, maxJoinedErrorLen)
  };
}
