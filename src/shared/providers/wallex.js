// Shared Wallex UDF history parser and fetcher (runtime-independent)
import { validateHistoryPoints } from '../history/series.js';
import { createFetchJson } from './http.js';

export const WALLEX_HISTORY_CONFIG = {
  '1H': ['1', 3600, 60],
  '1D': ['15', 86400, 900],
  '3D': ['60', 259200, 3600],
  '1W': ['60', 604800, 3600],
  '1M': ['1D', 2592000, 86400],
  '1Y': ['1D', 31536000, 86400]
};

export function parseWallexUdfHistory(payload, { range, nowSec = Math.floor(Date.now() / 1000), refPrice = 0 } = {}) {
  const [, , bucket] = WALLEX_HISTORY_CONFIG[range] || ['15', 86400, 900];
  if (payload?.s !== 'ok' || !Array.isArray(payload.t) || !Array.isArray(payload.c) || payload.t.length < 2) {
    return [];
  }
  const raw = [];
  for (let i = 0; i < payload.t.length; i++) {
    const ts = Number(payload.t[i]);
    const c = Number(payload.c[i]);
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
    const vals = deduped.map((p) => p[1]).slice().sort((a, b) => a - b);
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
  return validateHistoryPoints(clean.length >= 2 ? clean : deduped, range, nowSec, true, refPrice, false);
}

/** @param {any} opts */
export async function fetchWallexHistory({
  symbol,
  range,
  refPrice = 0,
  nowSec = Math.floor(Date.now() / 1000),
  fetchJson = null,
  timeoutSec = 5
}) {
  const [res, span, bucket] = WALLEX_HISTORY_CONFIG[range] || ['15', 86400, 900];
  const endTs = Math.floor(nowSec / bucket) * bucket;
  const startTs = endTs - span;
  const fetcher = typeof fetchJson === 'function' ? fetchJson : createFetchJson();
  try {
    const j = await fetcher(`https://api.wallex.ir/v1/udf/history?symbol=${symbol}&resolution=${res}&from=${startTs}&to=${endTs}`, timeoutSec);
    return parseWallexUdfHistory(j, { range, nowSec, refPrice });
  } catch {
    return [];
  }
}
