// Shared Wallex UDF history parser and fetcher (runtime-independent)
import { validateHistoryPoints, resampleHistoryPointsForRange } from '../history/series.js';
import { createFetchJson } from './http.js';

export const WALLEX_HISTORY_CONFIG = {
  '1H': ['1', 3600, 60],
  '1D': ['15', 86400, 900],
  '3D': ['60', 259200, 14400],
  '1W': ['60', 604800, 21600],
  '1M': ['1D', 2592000, 86400],
  '1Y': ['1D', 31536000, 604800],
  '3Y': ['1D', 94608000, 2592000]
};

function getWallexNativeStepSec(res) {
  if (res === '1') return 60;
  if (res === '15') return 900;
  if (res === '60') return 3600;
  return 86400;
}

export function parseWallexUdfHistory(payload, { range, nowSec = Math.floor(Date.now() / 1000), refPrice = 0, skipResample = false } = {}) {
  const [res] = WALLEX_HISTORY_CONFIG[range] || ['15', 86400, 900];
  const nativeStep = getWallexNativeStepSec(res);
  if (payload?.s !== 'ok' || !Array.isArray(payload.t) || !Array.isArray(payload.c) || payload.t.length < 2) {
    return [];
  }
  const raw = [];
  for (let i = 0; i < payload.t.length; i++) {
    const ts = Number(payload.t[i]);
    const c = Number(payload.c[i]);
    if (Number.isFinite(ts) && c > 0) {
      const bTs = Math.floor(ts / nativeStep) * nativeStep;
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
  const validated = validateHistoryPoints(clean.length >= 2 ? clean : deduped, range, nowSec, true, refPrice, false);
  return skipResample ? validated : resampleHistoryPointsForRange(validated, range);
}

/** @param {any} opts */
export async function fetchWallexHistory({
  symbol,
  range,
  refPrice = 0,
  nowSec = Math.floor(Date.now() / 1000),
  fetchJson = null,
  timeoutSec = 5,
  skipResample = false
}) {
  const [res, span] = WALLEX_HISTORY_CONFIG[range] || ['15', 86400, 900];
  const nativeStep = getWallexNativeStepSec(res);
  const endTs = Math.floor(nowSec / nativeStep) * nativeStep;
  const startTs = endTs - span;
  const fetcher = typeof fetchJson === 'function' ? fetchJson : createFetchJson();
  try {
    const j = await fetcher(`https://api.wallex.ir/v1/udf/history?symbol=${symbol}&resolution=${res}&from=${startTs}&to=${endTs}`, timeoutSec);
    return parseWallexUdfHistory(j, { range, nowSec, refPrice, skipResample });
  } catch {
    return [];
  }
}
