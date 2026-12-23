// Shared sparkline normalization, rolling window merge, and snapshot schema helpers (runtime-independent)
import { preservePricePrecision } from '../market/index.js';

export const SPARKS_SNAPSHOT_KEY = 'sparks:snapshot:v1';
export const SPARKS_SNAPSHOT_VERSION = 1;
export const SPARK_MAX_POINTS = 48;
export const SPARK_WINDOW_SEC = 86400;

export function downsampleSparkPoints(rawPoints, maxPoints = SPARK_MAX_POINTS) {
  if (!Array.isArray(rawPoints) || !rawPoints.length) return [];
  const cap = Math.max(2, Math.floor(Number(maxPoints) || SPARK_MAX_POINTS));
  const cleaned = [];
  for (let i = 0; i < rawPoints.length; i++) {
    const pt = rawPoints[i];
    if (!Array.isArray(pt) || pt.length < 2) continue;
    let ts = Math.floor(Number(pt[0]));
    if (ts > 1e11) ts = Math.floor(ts / 1000);
    const val = preservePricePrecision(pt[1]);
    if (Number.isFinite(ts) && ts > 1500000000 && Number.isFinite(val) && val > 0) {
      cleaned.push([ts, val]);
    }
  }
  if (!cleaned.length) return [];
  cleaned.sort((a, b) => a[0] - b[0]);
  const deduped = [cleaned[0]];
  for (let i = 1; i < cleaned.length; i++) {
    if (cleaned[i][0] === deduped[deduped.length - 1][0]) {
      deduped[deduped.length - 1] = cleaned[i];
    } else {
      deduped.push(cleaned[i]);
    }
  }
  if (deduped.length <= cap) return deduped;

  // Time-based extrema-preserving (min/max) downsampling across interior buckets so peaks/troughs AND full time span stay balanced
  const n = deduped.length;
  const picked = new Set([0, n - 1]);
  const innerTarget = cap - 2;
  const innerStart = 1;
  const innerEnd = n - 2;
  const innerCount = n - 2;

  if (innerTarget > 0 && innerCount > 0) {
    const pairBuckets = Math.floor(innerTarget / 2);
    const tFirst = deduped[0][0];
    const tLast = deduped[n - 1][0];
    const timeSpan = tLast - tFirst;
    if (pairBuckets > 0) {
      if (tFirst > 1500000000 && timeSpan > 0) {
        let cursor = innerStart;
        for (let b = 0; b < pairBuckets; b++) {
          const bEndTs = tFirst + ((b + 1) * timeSpan) / pairBuckets;
          let bStart = cursor;
          while (cursor <= innerEnd && (b === pairBuckets - 1 || deduped[cursor][0] < bEndTs)) {
            cursor++;
          }
          const bEnd = cursor - 1;
          if (bStart > bEnd) continue;
          let minIdx = bStart;
          let maxIdx = bStart;
          let minVal = deduped[bStart][1];
          let maxVal = deduped[bStart][1];
          for (let k = bStart + 1; k <= bEnd; k++) {
            const v = deduped[k][1];
            if (v < minVal) {
              minVal = v;
              minIdx = k;
            }
            if (v > maxVal) {
              maxVal = v;
              maxIdx = k;
            }
          }
          picked.add(minIdx);
          if (maxIdx !== minIdx) {
            picked.add(maxIdx);
          } else if (bEnd > bStart) {
            picked.add(minIdx === bStart ? bEnd : bStart);
          }
        }
      } else {
        for (let b = 0; b < pairBuckets; b++) {
          const bStart = innerStart + Math.floor((b * innerCount) / pairBuckets);
          const bEnd = Math.min(innerEnd, innerStart + Math.floor(((b + 1) * innerCount) / pairBuckets) - 1);
          if (bStart > bEnd) continue;
          let minIdx = bStart;
          let maxIdx = bStart;
          let minVal = deduped[bStart][1];
          let maxVal = deduped[bStart][1];
          for (let k = bStart + 1; k <= bEnd; k++) {
            const v = deduped[k][1];
            if (v < minVal) {
              minVal = v;
              minIdx = k;
            }
            if (v > maxVal) {
              maxVal = v;
              maxIdx = k;
            }
          }
          picked.add(minIdx);
          if (maxIdx !== minIdx) {
            picked.add(maxIdx);
          } else if (bEnd > bStart) {
            picked.add(minIdx === bStart ? bEnd : bStart);
          }
        }
      }
    }

    // Fill any remaining slots evenly so output length is always exact `cap`
    if (picked.size < cap) {
      const remaining = [];
      for (let i = 1; i < n - 1; i++) {
        if (!picked.has(i)) remaining.push(i);
      }
      const need = cap - picked.size;
      for (let j = 0; j < need && remaining.length > 0; j++) {
        const rIdx = Math.min(remaining.length - 1, Math.floor(((j + 0.5) * remaining.length) / need));
        picked.add(remaining[rIdx]);
      }
      if (picked.size < cap) {
        for (let i = 1; i < n - 1 && picked.size < cap; i++) {
          picked.add(i);
        }
      }
    }
  }

  return Array.from(picked)
    .sort((a, b) => a - b)
    .slice(0, cap)
    .map((idx) => deduped[idx]);
}

export function hasSparkSeriesGap(points, nowSec = Math.floor(Date.now() / 1000), opts = {}) {
  if (!Array.isArray(points) || points.length < 6) return true;
  const maxInteriorGapSec = Math.max(1800, Number(opts.maxInteriorGapSec) || 7200);
  const maxTailGapSec = Math.max(1800, Number(opts.maxTailGapSec) || 7200);
  let maxDiff = 0;
  for (let i = 1; i < points.length; i++) {
    const prevTs = Number(points[i - 1]?.[0] || 0);
    const curTs = Number(points[i]?.[0] || 0);
    if (!(prevTs > 1500000000) || !(curTs > prevTs)) continue;
    const diff = curTs - prevTs;
    if (diff > maxDiff) maxDiff = diff;
    if (diff > maxInteriorGapSec) return true;
  }
  const firstTs = Number(points[0]?.[0] || 0);
  const lastTs = Number(points[points.length - 1]?.[0] || 0);
  if (!(firstTs > 1500000000) || !(lastTs > firstTs)) return true;
  if (nowSec > 1500000000 && nowSec - lastTs > maxTailGapSec) return true;
  const maxHeadGapSec = Math.max(3600, Number(opts.maxHeadGapSec) || 10800);
  if (nowSec > 1500000000 && firstTs - (nowSec - SPARK_WINDOW_SEC) > maxHeadGapSec) return true;
  // Detect lopsided 1-minute tail crowding when an earlier >90m gap exists
  const span = lastTs - firstTs;
  if (points.length >= 20 && span >= 21600 && maxDiff > 5400) {
    const tailCutoff = lastTs - span * 0.15;
    let tailCount = 0;
    for (let i = 0; i < points.length; i++) {
      if (Number(points[i]?.[0] || 0) >= tailCutoff) tailCount++;
    }
    if (tailCount / points.length > 0.6) return true;
  }
  return false;
}

export function mergeRollingSparkPoints(existingPoints, nowTs, livePrice, opts = {}) {
  const t = Math.floor(Number(nowTs) || 0);
  const windowSec = Math.max(3600, Math.floor(Number(opts.windowSec) || SPARK_WINDOW_SEC));
  const maxPoints = Math.max(2, Math.floor(Number(opts.maxPoints) || SPARK_MAX_POINTS));
  const minStepSec = Math.max(0, Math.floor(Number(opts.minStepSec) || 0));
  const minTs = t > 1500000000 ? (t - windowSec - 300) : 0;
  const maxTs = t > 1500000000 ? (t + 600) : Number.MAX_SAFE_INTEGER;
  const combined = [];
  if (Array.isArray(existingPoints)) {
    for (let i = 0; i < existingPoints.length; i++) {
      const pt = existingPoints[i];
      if (!Array.isArray(pt) || pt.length < 2) continue;
      let ts = Math.floor(Number(pt[0]));
      if (ts > 1e11) ts = Math.floor(ts / 1000);
      const val = preservePricePrecision(pt[1]);
      if (Number.isFinite(ts) && ts > 1500000000 && ts >= minTs && ts <= maxTs && val > 0) {
        combined.push([ts, val]);
      }
    }
  }
  combined.sort((a, b) => a[0] - b[0]);
  const cleanLive = preservePricePrecision(livePrice);
  if (t > 1500000000 && cleanLive > 0) {
    const last = combined.length ? combined[combined.length - 1] : null;
    if (
      minStepSec > 0 &&
      last &&
      t >= last[0] &&
      (t - last[0] < minStepSec || Math.floor(t / minStepSec) === Math.floor(last[0] / minStepSec))
    ) {
      if (cleanLive !== last[1]) {
        combined[combined.length - 1] = [t, cleanLive];
      }
    } else {
      combined.push([t, cleanLive]);
    }
  }
  return downsampleSparkPoints(combined, maxPoints);
}

export function emptySparksSnapshot() {
  return {
    version: SPARKS_SNAPSHOT_VERSION,
    snapshotId: null,
    snapshotSeq: 0,
    updatedAt: 0,
    checkedAt: 0,
    sparks: {}
  };
}

export function normalizeSparksSnapshotMeta(snap) {
  if (!snap || typeof snap !== 'object') return emptySparksSnapshot();
  const rawSparks = (snap.sparks && typeof snap.sparks === 'object') ? snap.sparks : {};
  const sparks = {};
  for (const [id, entry] of Object.entries(rawSparks)) {
    if (!id || !entry || typeof entry !== 'object') continue;
    const rawPts = Array.isArray(entry.p) ? entry.p : (Array.isArray(entry.points) ? entry.points : []);
    const pts = downsampleSparkPoints(rawPts, SPARK_MAX_POINTS);
    if (pts.length >= 2) {
      sparks[id] = {
        r: typeof entry.r === 'string' && entry.r ? entry.r : (typeof entry.range === 'string' && entry.range ? entry.range : '1D'),
        p: pts,
        ...(entry.s || entry.source ? { s: String(entry.s || entry.source) } : {}),
        ...(entry.u ? { u: String(entry.u) } : {})
      };
    }
  }
  const hasAny = Object.keys(sparks).length > 0;
  const updatedAt = hasAny ? (Number(snap.updatedAt) || 0) : 0;
  const checkedAt = hasAny ? (Number(snap.checkedAt || snap.updatedAt) || 0) : 0;
  const snapshotSeq = hasAny ? Math.max(1, Math.floor(Number(snap.snapshotSeq) || 1)) : 0;
  const snapshotId = hasAny
    ? (typeof snap.snapshotId === 'string' && snap.snapshotId.trim()
      ? snap.snapshotId.trim()
      : `spark_${checkedAt || updatedAt || 0}_${snapshotSeq}`)
    : null;
  return {
    version: snap.version || SPARKS_SNAPSHOT_VERSION,
    snapshotId,
    snapshotSeq,
    updatedAt,
    checkedAt,
    sparks
  };
}
