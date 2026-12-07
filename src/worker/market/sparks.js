// Server-side sparkline snapshot builder and persistence across DO, KV, D1, and Edge Cache
import { D1_HISTORY_ASSET_IDS, preservePricePrecision } from '../../shared/market/index.js';
import { normalizeHistorySourceTag, formatExchangePair } from '../../shared/history/index.js';
import {
  SPARKS_SNAPSHOT_KEY,
  SPARK_WINDOW_SEC,
  emptySparksSnapshot,
  buildSparksSnapshot
} from '../../shared/sparks/index.js';
import { nowS } from '../http.js';
import { hasPriceHistorySrcColumn } from '../db/migrations.js';
import { kvPut, hasPricesKv } from '../services/settings.js';
import {
  SPARKS_EDGE_CACHE_KEY,
  hasPriceCoordinator,
  getPriceCoordinatorStub,
  syncIsolateSparks,
  getSparks,
  writeSparksKvSnapshot,
  buildPublicSparksResponse
} from './snapshots.js';
import { SOURCES } from './refresh.js';
import { archiveHistory, wallexHistory } from './history.js';

export async function buildAndPersistServerSparks(env, pricesSnap, now = nowS(), opts = {}) {
  const prevSnap = await getSparks(env, { force: true });
  const prevSparks = prevSnap && prevSnap.sparks && typeof prevSnap.sparks === 'object' ? prevSnap.sparks : {};
  const items = pricesSnap && pricesSnap.items && typeof pricesSnap.items === 'object' ? pricesSnap.items : {};
  if (!Object.keys(items).length && !Object.keys(prevSparks).length) {
    return prevSnap || emptySparksSnapshot();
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
      for (const r of res?.results || []) {
        if (!r || !r.asset_id) continue;
        const ts = Math.floor(Number(r.t));
        const pr = preservePricePrecision(r.price);
        if (ts > 1500000000 && pr > 0) {
          let arr = domesticSeriesMap.get(r.asset_id);
          if (!arr) {
            arr = [];
            domesticSeriesMap.set(r.asset_id, arr);
          }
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
        for (const r of res7d?.results || []) {
          if (!r || !r.asset_id) continue;
          const ts = Math.floor(Number(r.t));
          const pr = preservePricePrecision(r.price);
          if (ts > 1500000000 && pr > 0) {
            let arr = weekMap.get(r.asset_id);
            if (!arr) {
              arr = [];
              weekMap.set(r.asset_id, arr);
            }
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

  const domCap = Math.min(12, Math.max(4, Number(opts.maxSparksBackfill ?? 12)));
  const maxCryptoBackfill = Math.max(0, Math.min(40, Number(opts.maxSparksBackfill ?? 16)));
  const builtSparks = await buildSparksSnapshot({
    prevSnap,
    items,
    nowSec: now,
    domesticSeriesMap,
    options: {
      skipSparksBackfill: Boolean(opts.skipSparksBackfill),
      sparseDomArchiveBackfill: !opts.skipSparksBackfill,
      domBackfillCap: domCap,
      sortDomByPriority: true,
      maxCryptoBackfill,
      cryptoConcurrency: 4
    },
    adapters: {
      fetchDomestic1DArchive: (id, item) => archiveHistory(id, '1D', item, env),
      fetchUsdt1DWallex: (usdtPrice) => wallexHistory('USDTTMN', '1D', usdtPrice),
      fetchCrypto1HKlines: async (id, item) => {
        const srcName = item?.src && SOURCES[item.src] ? item.src : 'kucoin';
        const src = SOURCES[srcName];
        if (!src || typeof src.klines !== 'function') return null;
        const base = String(item?.sym || id).toUpperCase();
        const pair = item?.pair ? item.pair : formatExchangePair(srcName, base, item);
        const points = await src.klines(pair, '1h', 25);
        return { srcName, points };
      }
    }
  });

  if (!builtSparks.changed) {
    return builtSparks.snapshot;
  }

  const nextSnap = builtSparks.snapshot;

  syncIsolateSparks(nextSnap);
  if (hasPriceCoordinator(env)) {
    try {
      const stub = getPriceCoordinatorStub(env);
      await stub.fetch(
        new Request('https://price-coordinator.internal/sparks', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ fromCron: true, source: opts?.source || 'cron', snapshot: nextSnap })
        })
      );
    } catch (e) {
      console.error('PriceCoordinator sparks persist error:', e?.message);
    }
  }
  if (hasPricesKv(env)) {
    await writeSparksKvSnapshot(env, nextSnap, true);
  } else if (env && env.DB) {
    try {
      await kvPut(env, SPARKS_SNAPSHOT_KEY, nextSnap, now);
    } catch {}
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
