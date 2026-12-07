// Shared sparkline normalization, rolling window merge, and snapshot schema helpers (runtime-independent)
import { preservePricePrecision } from '../market/index.js';

export const SPARKS_SNAPSHOT_KEY = 'sparks:snapshot:v1';
export const SPARKS_SNAPSHOT_VERSION = 1;
export const SPARK_MAX_POINTS = 28;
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

  const out = [deduped[0]];
  const innerCount = cap - 2;
  const span = deduped.length - 1;
  let lastIdx = 0;
  for (let i = 1; i <= innerCount; i++) {
    const idx = Math.min(span - 1, Math.max(lastIdx + 1, Math.round((i * span) / (cap - 1))));
    if (idx < span && idx > lastIdx) {
      out.push(deduped[idx]);
      lastIdx = idx;
    }
  }
  out.push(deduped[span]);
  return out;
}

export function mergeRollingSparkPoints(existingPoints, nowTs, livePrice, opts = {}) {
  const t = Math.floor(Number(nowTs) || 0);
  const windowSec = Math.max(3600, Math.floor(Number(opts.windowSec) || SPARK_WINDOW_SEC));
  const maxPoints = Math.max(2, Math.floor(Number(opts.maxPoints) || SPARK_MAX_POINTS));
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
  const cleanLive = preservePricePrecision(livePrice);
  if (t > 1500000000 && cleanLive > 0) {
    combined.push([t, cleanLive]);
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
