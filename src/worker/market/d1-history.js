// Domestic intraday tick buffer and D1 price_history_v2 query/hydration helpers
import { preservePricePrecision } from '../../shared/market/index.js';
import {
  normalizeHistorySourceTag,
  selectConsistentIntradaySeries,
  upsertDomesticIntradayTick
} from '../../shared/history/index.js';
import { hasPriceHistorySrcColumn } from '../db/migrations.js';

let lastD1HistoryWriteTime = 0;
const lastD1RecordedMap = new Map(); // asset_id -> { price, t, src }
const domesticIntradayTicks = new Map();

export function getLastD1HistoryWriteTime() {
  return lastD1HistoryWriteTime;
}

export function setLastD1HistoryWriteTime(t) {
  lastD1HistoryWriteTime = Number(t) || 0;
}

export function getLastD1RecordedMap() {
  return lastD1RecordedMap;
}

export function getDomesticIntradayTicks(assetId) {
  return domesticIntradayTicks.get(assetId) || [];
}

export function recordDomesticTick(id, ts, price, src = '') {
  upsertDomesticIntradayTick(domesticIntradayTicks, id, ts, price, src, {
    minTs: 1600000000,
    retentionSec: 172800,
    maxLen: 420,
    trimTo: 360
  });
}

export function serializeLastHistoryMap(existing = {}) {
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

export function hydrateLastHistoryFromSnapshot(snap) {
  if (!snap || typeof snap !== 'object') return;
  const lh = snap.lastHistory;
  if (lh && typeof lh === 'object') {
    for (const [id, val] of Object.entries(lh)) {
      if (lastD1RecordedMap.has(id)) continue;
      if (Array.isArray(val) && Number(val[0]) > 0 && Number(val[1]) > 0) {
        lastD1RecordedMap.set(id, {
          price: preservePricePrecision(val[0]),
          t: Math.floor(Number(val[1])),
          src: normalizeHistorySourceTag(val[2])
        });
      } else if (val && typeof val === 'object' && Number(val.price) > 0 && Number(val.t) > 0) {
        lastD1RecordedMap.set(id, {
          price: preservePricePrecision(val.price),
          t: Math.floor(Number(val.t)),
          src: normalizeHistorySourceTag(val.src)
        });
      }
    }
  }
}

export async function queryD1DomesticHistoryRaw(env, id, sinceTs) {
  if (!env || !env.DB || !id) return [];
  try {
    const useSrcCol = await hasPriceHistorySrcColumn(env);
    const sql = useSrcCol
      ? 'SELECT t, price, src FROM price_history_v2 WHERE asset_id = ? AND t >= ? ORDER BY t ASC LIMIT 600'
      : 'SELECT t, price FROM price_history_v2 WHERE asset_id = ? AND t >= ? ORDER BY t ASC LIMIT 600';
    const res = await env.DB.prepare(sql).bind(id, Math.floor(sinceTs)).all();
    return (res?.results || [])
      .filter((r) => Number(r.t) > 1500000000 && Number(r.price) > 0)
      .map((r) => {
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

export async function queryD1DomesticHistory(env, id, sinceTs, preferredSource = '') {
  const raw = await queryD1DomesticHistoryRaw(env, id, sinceTs);
  return selectConsistentIntradaySeries(raw, { preferredSource, minTs: Math.floor(sinceTs) }).points;
}

export function resetD1HistoryState() {
  lastD1HistoryWriteTime = 0;
  lastD1RecordedMap.clear();
  domesticIntradayTicks.clear();
}
