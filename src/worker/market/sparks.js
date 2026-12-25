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
import { resolveHistoryAndOpsDbs } from '../db/market-history-store.js';
import { kvPut, hasPricesKv } from '../services/settings.js';
import {
  getLastD1RecordedMap,
  getPrevRecordedD1TsMap,
  getDirtySparksSinceMap,
  snapshotDirtySparksTokens,
  hydrateDirtySparksSince,
  clearSparksDirtySinceIfUnchanged,
  clearDirtySparksInCoordinator
} from './d1-history.js';
import {
  SPARKS_EDGE_CACHE_KEY,
  hasPriceCoordinator,
  getPriceCoordinatorStub,
  getIsolateSparksCooldowns,
  getIsolateSparksDirtySince,
  getIsolateSparksDirtyRev,
  syncIsolateSparksDirtyState,
  syncIsolateSparks,
  getSparks,
  writeSparksKvSnapshot,
  buildPublicSparksResponse
} from './snapshots.js';
import { SOURCES } from './refresh.js';
import { archiveHistory, wallexHistory } from './history.js';

const BACKFILL_FAIL_COOLDOWN_SEC = 1800;
const SPARSE_7D_EMPTY_COOLDOWN_SEC = 1800;
const D1_RECONCILE_MAX_GAP_SEC = 21600;
const SPARK_CRON_DELTA_GAP_SEC = 420;
const USDT_SOURCE_PROBE_COOLDOWN_SEC = 1800;

const sparkBackfillCooldownUntil = new Map();
const sparse7dEmptyCooldownUntil = new Map(); // assetId -> { until, checkedTs }
const last1wProbeTs = new Map(); // assetId -> last probed item curTs
let lastUsdtSourceProbeAt = 0;

export function resetSparksBuilderState() {
  sparkBackfillCooldownUntil.clear();
  sparse7dEmptyCooldownUntil.clear();
  last1wProbeTs.clear();
  lastUsdtSourceProbeAt = 0;
}

function hydrateSparksCooldowns(rawCd, nowSec) {
  if (!rawCd || typeof rawCd !== 'object') return;
  for (const [k, v] of Object.entries(rawCd)) {
    if (k.startsWith('bf:')) {
      const bfKey = k.slice(3);
      const until = Number(v);
      if (bfKey && Number.isFinite(until) && until > nowSec) {
        const cur = sparkBackfillCooldownUntil.get(bfKey) || 0;
        if (until > cur) sparkBackfillCooldownUntil.set(bfKey, until);
      }
    } else if (k.startsWith('s7:')) {
      const assetId = k.slice(3);
      const until = Number(v && typeof v === 'object' ? v.until : 0);
      const checkedTs = Number(v && typeof v === 'object' ? v.checkedTs : 0);
      if (assetId && Number.isFinite(until) && until > nowSec) {
        const cur = sparse7dEmptyCooldownUntil.get(assetId);
        if (!cur || until > cur.until || checkedTs > cur.checkedTs) {
          sparse7dEmptyCooldownUntil.set(assetId, { until, checkedTs });
        }
      }
    } else if (k.startsWith('1w:')) {
      const assetId = k.slice(3);
      const until = Number(v && typeof v === 'object' ? v.until : 0);
      const ts = Number(v && typeof v === 'object' ? v.ts : 0);
      if (assetId && Number.isFinite(until) && until > nowSec && Number.isFinite(ts) && ts > 0) {
        const cur = last1wProbeTs.get(assetId) || 0;
        if (ts > cur) last1wProbeTs.set(assetId, ts);
      }
    } else if (k === 'usdt_src') {
      const until = Number(v);
      if (Number.isFinite(until) && until > nowSec) {
        const probeAt = until - USDT_SOURCE_PROBE_COOLDOWN_SEC;
        if (probeAt > lastUsdtSourceProbeAt) lastUsdtSourceProbeAt = probeAt;
      }
    }
  }
}

function exportSparksCooldowns(nowSec) {
  const out = {};
  for (const [bfKey, until] of sparkBackfillCooldownUntil.entries()) {
    if (Number(until) > nowSec) out[`bf:${bfKey}`] = Number(until);
    else sparkBackfillCooldownUntil.delete(bfKey);
  }
  for (const [assetId, entry] of sparse7dEmptyCooldownUntil.entries()) {
    if (entry && Number(entry.until) > nowSec) out[`s7:${assetId}`] = entry;
    else sparse7dEmptyCooldownUntil.delete(assetId);
  }
  for (const [assetId, ts] of last1wProbeTs.entries()) {
    if (Number(ts) > 0) {
      out[`1w:${assetId}`] = { until: nowSec + 86400, ts: Number(ts) };
    }
  }
  if (lastUsdtSourceProbeAt > 0 && nowSec - lastUsdtSourceProbeAt < USDT_SOURCE_PROBE_COOLDOWN_SEC) {
    out.usdt_src = lastUsdtSourceProbeAt + USDT_SOURCE_PROBE_COOLDOWN_SEC;
  }
  return out;
}

function getItemTs(item, nowSec) {
  const raw = item ? Math.floor(Number(item.sourceTimestamp || item.t || nowSec)) : nowSec;
  return raw > 1500000000 && raw <= nowSec + 60 ? raw : nowSec;
}

function countValidPointsInWindow(pts, minTs, maxTs) {
  if (!Array.isArray(pts) || !pts.length) return [];
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    const pt = pts[i];
    if (!Array.isArray(pt) || pt.length < 2) continue;
    let ts = Math.floor(Number(pt[0]));
    if (ts > 1e11) ts = Math.floor(ts / 1000);
    const val = preservePricePrecision(pt[1]);
    if (Number.isFinite(ts) && ts > 1500000000 && ts >= minTs && ts <= maxTs && Number.isFinite(val) && val > 0) {
      out.push([ts, val]);
    }
  }
  return out;
}

// برنامه‌ریز هوشمند انتخاب دارایی‌هایی که واقعاً به خواندن از D1 نیاز دارند (شروع سرد، تغییر منبع، بازگشت از 1W، نقطه دیرهنگام/اصلاح‌شده یا نقص سابقه)
export function planD1SparkHydration(prevSnap, items = {}, nowSec = nowS(), opts = {}) {
  const prevSparks = prevSnap && prevSnap.sparks && typeof prevSnap.sparks === 'object' ? prevSnap.sparks : {};
  const activeIds = D1_HISTORY_ASSET_IDS.filter((id) => items[id] && Number(items[id].price) > 0);
  const hydrate1dIds = [];
  const sparseEligibleIds = [];
  const probe1wIds = [];
  const deltaIds = [];
  const deltaLastTsByAsset = {};
  const dirtyConsumedIds = [];
  const reasons = {};

  if (!activeIds.length) {
    return {
      mode: 'incremental',
      hydrate1dIds,
      sparseEligibleIds,
      probe1wIds,
      deltaIds,
      deltaSinceTs: 0,
      deltaLastTsByAsset,
      dirtyConsumedIds,
      reasons
    };
  }

  const prevCheckedAt = Number(prevSnap?.checkedAt || prevSnap?.updatedAt || 0);
  const isColdStart = !prevSnap || !prevSnap.snapshotId || Object.keys(prevSparks).length === 0;
  const isStaleGap = prevCheckedAt > 0 && nowSec - prevCheckedAt > D1_RECONCILE_MAX_GAP_SEC;
  const hasCronGap = prevCheckedAt > 0 && nowSec - prevCheckedAt > SPARK_CRON_DELTA_GAP_SEC;
  const forceReconcile = Boolean(opts && opts.forceD1Reconcile);
  const dirtyRaw = opts.dirtySparksSince || getDirtySparksSinceMap();
  const readDirtyTs = (id) => {
    if (!dirtyRaw) return 0;
    const raw = dirtyRaw instanceof Map ? dirtyRaw.get(id) : dirtyRaw[id];
    const clean = Math.floor(Number(raw || 0));
    return Number.isFinite(clean) && clean > 1500000000 ? clean : 0;
  };

  if (isColdStart || isStaleGap || forceReconcile) {
    const mode = isColdStart ? 'cold_start' : 'reconcile';
    for (const id of activeIds) {
      hydrate1dIds.push(id);
      reasons[id] = mode;
      if (readDirtyTs(id) > 0) dirtyConsumedIds.push(id);
      if (id !== 'usdt') {
        const prevEntry = prevSparks[id];
        const prevValid1w = prevEntry?.r === '1W'
          ? countValidPointsInWindow(prevEntry.p, nowSec - 7 * 86400, nowSec + 60)
          : [];
        if (prevValid1w.length < 2) {
          sparseEligibleIds.push(id);
        }
      }
    }
    return {
      mode,
      hydrate1dIds,
      sparseEligibleIds,
      probe1wIds,
      deltaIds,
      deltaSinceTs: 0,
      deltaLastTsByAsset,
      dirtyConsumedIds,
      reasons
    };
  }

  const lastRecordedMap = opts.lastD1RecordedMap || getLastD1RecordedMap();
  const prevRecordedTsMap = opts.prevRecordedD1TsMap || getPrevRecordedD1TsMap();
  let minIntermediateLastTs = Infinity;
  let minDirtyAfterTs = Infinity;
  let minDeltaLastTs = Infinity;

  for (const id of activeIds) {
    const item = items[id];
    const curTs = getItemTs(item, nowSec);
    const curSrc = normalizeHistorySourceTag(item?.src);
    const prevEntry = prevSparks[id];
    const prevRange = prevEntry?.r === '1W' ? '1W' : '1D';
    const windowSec = prevRange === '1W' ? 7 * 86400 : SPARK_WINDOW_SEC;
    const validPts = countValidPointsInWindow(prevEntry?.p, nowSec - windowSec, nowSec + 60);
    const dirtyTs = readDirtyTs(id);

    if (validPts.length < 2) {
      const cd = sparse7dEmptyCooldownUntil.get(id);
      if (cd && nowSec < cd.until && curTs <= cd.checkedTs && !(dirtyTs > 0 && dirtyTs <= nowSec + 60)) {
        continue;
      }
      hydrate1dIds.push(id);
      reasons[id] = prevEntry ? 'sparse_window' : 'missing';
      if (dirtyTs > 0) dirtyConsumedIds.push(id);
      if (id !== 'usdt') {
        sparseEligibleIds.push(id);
      }
      continue;
    }

    const prevUpSrc = normalizeHistorySourceTag(prevEntry?.u || prevEntry?.s);
    if (prevUpSrc && curSrc && prevUpSrc !== curSrc) {
      if (id === 'usdt') {
        // برای تتر وقتی سری والکس پر و معتبر است، در قطع کوتاه‌مدت نیازی به اسکن مداوم D1 نیست
        if (prevEntry?.s === 'wallex' && validPts.length >= 6 && nowSec - lastUsdtSourceProbeAt < USDT_SOURCE_PROBE_COOLDOWN_SEC && !(dirtyTs > 0)) {
          continue;
        }
        lastUsdtSourceProbeAt = nowSec;
      }
      hydrate1dIds.push(id);
      reasons[id] = 'source_change';
      if (dirtyTs > 0) dirtyConsumedIds.push(id);
      continue;
    }

    const lastPrevTs = validPts[validPts.length - 1][0];
    if (id !== 'usdt' && prevRange === '1W') {
      const recent24hPts = countValidPointsInWindow(validPts, nowSec - SPARK_WINDOW_SEC, nowSec + 60);
      const lastProbed = last1wProbeTs.get(id) || 0;
      if (
        ((recent24hPts.length >= 1 && curTs > lastPrevTs && curTs >= nowSec - SPARK_WINDOW_SEC) || recent24hPts.length >= 2) &&
        curTs > lastProbed
      ) {
        hydrate1dIds.push(id);
        probe1wIds.push(id);
        reasons[id] = '1w_recovery';
        if (dirtyTs > 0) dirtyConsumedIds.push(id);
        continue;
      }
    }

    const hasValidDirty = dirtyTs >= nowSec - windowSec && dirtyTs <= nowSec + 60;
    const prevRecTs = Number(prevRecordedTsMap?.get(id) || 0);
    const lastRecTs = Number(lastRecordedMap?.get(id)?.t || 0);
    const hasIntermediateD1Tick =
      (prevRecTs > lastPrevTs && prevRecTs < curTs) ||
      (lastRecTs > lastPrevTs && lastRecTs < curTs);

    if (
      hasValidDirty ||
      hasIntermediateD1Tick ||
      (hasCronGap && (id === 'usdt' || prevRange !== '1W' || curTs > lastPrevTs))
    ) {
      const afterTs = hasValidDirty
        ? Math.min(lastPrevTs, Math.max(nowSec - windowSec - 1, dirtyTs - 1))
        : lastPrevTs;
      deltaIds.push(id);
      deltaLastTsByAsset[id] = afterTs;
      if (afterTs < minDeltaLastTs) minDeltaLastTs = afterTs;
      if (hasIntermediateD1Tick && afterTs < minIntermediateLastTs) {
        minIntermediateLastTs = afterTs;
      }
      if (hasValidDirty) {
        dirtyConsumedIds.push(id);
        if (afterTs < minDirtyAfterTs) minDirtyAfterTs = afterTs;
      }
      reasons[id] = hasValidDirty
        ? 'dirty_since_backfill'
        : hasIntermediateD1Tick
          ? 'missed_d1_tick'
          : 'cron_gap_delta';
    } else if (dirtyTs > 0) {
      // نقطه dirty قدیمی‌تر از بازه فعال نمودار است؛ با پاک کردن علامت، اسکن بی‌دلیل انجام نمی‌شود
      dirtyConsumedIds.push(id);
    }
  }

  let deltaSinceTs = 0;
  if (deltaIds.length > 0) {
    const floorBound = hasCronGap
      ? Math.min(prevCheckedAt - 300, minIntermediateLastTs, minDirtyAfterTs)
      : minDeltaLastTs;
    const baseTs = Number.isFinite(minDeltaLastTs) ? Math.max(floorBound, minDeltaLastTs) : floorBound;
    deltaSinceTs = Math.max(nowSec - 7 * 86400 - 1, Number.isFinite(baseTs) ? baseTs : nowSec - SPARK_WINDOW_SEC);
  }

  return {
    mode: hydrate1dIds.length > 0 || deltaIds.length > 0 ? 'selective' : 'incremental',
    hydrate1dIds,
    sparseEligibleIds,
    probe1wIds,
    deltaIds,
    deltaSinceTs,
    deltaLastTsByAsset,
    dirtyConsumedIds,
    reasons
  };
}

export async function buildAndPersistServerSparks(env, pricesSnap, now = nowS(), opts = {}) {
  const prevSnap = await getSparks(env, { force: true });
  hydrateSparksCooldowns(getIsolateSparksCooldowns(), now);
  const doDirtySnap = getIsolateSparksDirtySince() && typeof getIsolateSparksDirtySince() === 'object'
    ? { ...getIsolateSparksDirtySince() }
    : {};
  const doRevSnap = getIsolateSparksDirtyRev() && typeof getIsolateSparksDirtyRev() === 'object'
    ? { ...getIsolateSparksDirtyRev() }
    : {};
  hydrateDirtySparksSince(doDirtySnap);
  const localDirtyAtStart = snapshotDirtySparksTokens();
  const prevSparks = prevSnap && prevSnap.sparks && typeof prevSnap.sparks === 'object' ? prevSnap.sparks : {};
  const items = pricesSnap && pricesSnap.items && typeof pricesSnap.items === 'object' ? pricesSnap.items : {};
  if (!Object.keys(items).length && !Object.keys(prevSparks).length) {
    return prevSnap || emptySparksSnapshot();
  }

  // ۱. فقط در صورت نیاز واقعی (شروع سرد، کمبود نقطه در بازه، تغییر منبع، بازگشت 1W یا تیک جاافتاده/دیرهنگام) از D1 بخوان
  const plan = planD1SparkHydration(prevSnap, items, now, opts);
  const domesticSeriesMap = new Map();
  let useSrcCol = null;
  let d1QueryFailed = false;

  const histDb = resolveHistoryAndOpsDbs(env).historyDb;
  if (histDb && plan.hydrate1dIds.length > 0) {
    useSrcCol = await hasPriceHistorySrcColumn(env, histDb);
    try {
      const placeholders1d = plan.hydrate1dIds.map(() => '?').join(', ');
      const sql1d = useSrcCol
        ? `SELECT asset_id, t, price, src FROM price_history_v2 WHERE asset_id IN (${placeholders1d}) AND t >= ? ORDER BY asset_id ASC, t ASC`
        : `SELECT asset_id, t, price FROM price_history_v2 WHERE asset_id IN (${placeholders1d}) AND t >= ? ORDER BY asset_id ASC, t ASC`;
      const res = await histDb.prepare(sql1d).bind(...plan.hydrate1dIds, Math.floor(now - SPARK_WINDOW_SEC)).all();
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
      d1QueryFailed = true;
      console.error('sparks D1 1D query error:', e?.message);
    }

    for (const id of plan.probe1wIds) {
      const pts1d = domesticSeriesMap.get(id);
      if (!Array.isArray(pts1d) || pts1d.length < 2) {
        last1wProbeTs.set(id, getItemTs(items[id], now));
      } else {
        last1wProbeTs.delete(id);
      }
    }

    // برای دارایی‌های داخلی فاقد سابقه ۲۴ ساعته معتبر (که از قبل 1W معتبر هم ندارند)، فقط همان دارایی‌ها را از بازه ۷ روزه بخوان
    const sparseDomestic = plan.sparseEligibleIds.filter((id) => (domesticSeriesMap.get(id)?.length || 0) < 2);
    if (sparseDomestic.length > 0) {
      try {
        const placeholders7d = sparseDomestic.map(() => '?').join(', ');
        const sql7d = useSrcCol
          ? `SELECT asset_id, t, price, src FROM price_history_v2 WHERE asset_id IN (${placeholders7d}) AND t >= ? ORDER BY asset_id ASC, t ASC`
          : `SELECT asset_id, t, price FROM price_history_v2 WHERE asset_id IN (${placeholders7d}) AND t >= ? ORDER BY asset_id ASC, t ASC`;
        const res7d = await histDb.prepare(sql7d).bind(...sparseDomestic, Math.floor(now - 7 * 86400)).all();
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
            sparse7dEmptyCooldownUntil.delete(id);
          } else {
            sparse7dEmptyCooldownUntil.set(id, {
              until: now + SPARSE_7D_EMPTY_COOLDOWN_SEC,
              checkedTs: getItemTs(items[id], now)
            });
          }
        }
      } catch {}
    }
  }

  // جبران نقطه‌های جاافتاده، دیرهنگام یا اصلاح‌شده (فقط تیک‌های مربوط به همان دارایی‌ها از بعد از آستانه بدون اسکن کل تاریخچه)
  if (histDb && plan.deltaIds.length > 0) {
    if (useSrcCol === null) useSrcCol = await hasPriceHistorySrcColumn(env, histDb);
    try {
      const placeholdersDelta = plan.deltaIds.map(() => '?').join(', ');
      const sqlDelta = useSrcCol
        ? `SELECT asset_id, t, price, src FROM price_history_v2 WHERE asset_id IN (${placeholdersDelta}) AND t > ? ORDER BY asset_id ASC, t ASC`
        : `SELECT asset_id, t, price FROM price_history_v2 WHERE asset_id IN (${placeholdersDelta}) AND t > ? ORDER BY asset_id ASC, t ASC`;
      const resDelta = await histDb.prepare(sqlDelta).bind(...plan.deltaIds, Math.floor(plan.deltaSinceTs)).all();
      const deltaMap = new Map();
      for (const r of resDelta?.results || []) {
        if (!r || !r.asset_id) continue;
        const ts = Math.floor(Number(r.t));
        const pr = preservePricePrecision(r.price);
        const minForAsset = Number(plan.deltaLastTsByAsset[r.asset_id] || 0);
        if (ts > minForAsset && ts <= now + 60 && pr > 0) {
          let arr = deltaMap.get(r.asset_id);
          if (!arr) {
            arr = [];
            deltaMap.set(r.asset_id, arr);
          }
          const s = normalizeHistorySourceTag(r.src);
          arr.push(s ? [ts, pr, s] : [ts, pr]);
        }
      }
      for (const id of plan.deltaIds) {
        const extraPts = deltaMap.get(id);
        if (!extraPts || !extraPts.length) continue;
        const prevEntry = prevSparks[id];
        const prevPts = Array.isArray(prevEntry?.p) ? prevEntry.p : [];
        const prevUpSrc = normalizeHistorySourceTag(
          prevEntry?.u || (prevEntry?.s && prevEntry.s !== 'd1_intraday' && prevEntry.s !== 'rolling' ? prevEntry.s : '')
        );
        const extraTsSet = new Set(extraPts.map((pt) => pt[0]));
        const taggedPrev = prevPts
          .filter((pt) => !extraTsSet.has(pt[0]))
          .map((pt) => (prevUpSrc ? [pt[0], pt[1], prevUpSrc] : [pt[0], pt[1]]));
        domesticSeriesMap.set(id, {
          pts: [...taggedPrev, ...extraPts],
          range: prevEntry?.r === '1W' ? '1W' : '1D'
        });
      }
    } catch (e) {
      d1QueryFailed = true;
      console.error('sparks D1 delta query error:', e?.message);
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
      canAttemptBackfill: (key, nowSec) => nowSec >= (sparkBackfillCooldownUntil.get(key) || 0),
      onBackfillResult: (key, filled, nowSec) => {
        if (filled) sparkBackfillCooldownUntil.delete(key);
        else sparkBackfillCooldownUntil.set(key, nowSec + BACKFILL_FAIL_COOLDOWN_SEC);
      },
      fetchDomestic1DArchive: (id, item) => archiveHistory(id, '1D', item, env),
      fetchUsdt1DWallex: (usdtPrice) => wallexHistory('USDTTMN', '1D', usdtPrice),
      fetchCrypto1DKlines: async (id, item) => {
        const preferred = item?.src && SOURCES[item.src] ? item.src : 'binance';
        const order = [preferred, ...['binance', 'kucoin', 'okx', 'gate'].filter((x) => x !== preferred)];
        const base = String(item?.sym || id).toUpperCase();
        for (const srcName of order) {
          const src = SOURCES[srcName];
          if (!src || typeof src.klines !== 'function') continue;
          const pair = srcName === item?.src && item?.pair ? item.pair : formatExchangePair(srcName, base, item);
          const points = await src.klines(pair, '5m', 288);
          if (Array.isArray(points) && points.length >= 2) {
            return { srcName, points };
          }
        }
        return null;
      }
    }
  });
  if (typeof opts.onBuildStats === 'function') {
    try {
      opts.onBuildStats({
        attempted: Number(builtSparks?.attempted || 0),
        remainingCandidates: Number(builtSparks?.remainingCandidates || 0)
      });
    } catch {}
  }

  const dirtyConsumedIds = !d1QueryFailed && Array.isArray(plan.dirtyConsumedIds) ? plan.dirtyConsumedIds : [];
  const deferSet = new Set(Array.isArray(opts.deferDirtyClearForIds) ? opts.deferDirtyClearForIds : []);
  const immediateDoTokens = {};
  const immediateLocalTokens = {};
  const deferredDoTokens = {};
  const deferredLocalTokens = {};
  for (const id of dirtyConsumedIds) {
    const isDeferred = deferSet.has(id);
    if (Number(doDirtySnap[id] || 0) > 1500000000) {
      const tok = {
        ts: Math.floor(Number(doDirtySnap[id])),
        rev: Number(doRevSnap[id] || 0)
      };
      if (isDeferred) deferredDoTokens[id] = tok;
      else immediateDoTokens[id] = tok;
    }
    if (localDirtyAtStart[id]) {
      if (isDeferred) deferredLocalTokens[id] = localDirtyAtStart[id];
      else immediateLocalTokens[id] = localDirtyAtStart[id];
    }
  }

  const useCoordinator = hasPriceCoordinator(env);
  const reportDirtyOutcome = (sparksSucceeded, changed) => {
    if (typeof opts.onDirtyConsumed === 'function') {
      try {
        opts.onDirtyConsumed({
          consumedIds: sparksSucceeded ? dirtyConsumedIds : [],
          deferredDoTokens: sparksSucceeded ? deferredDoTokens : {},
          deferredLocalTokens: sparksSucceeded ? deferredLocalTokens : {},
          sparksSucceeded: Boolean(sparksSucceeded),
          changed: Boolean(changed)
        });
      } catch {}
    }
  };

  if (!builtSparks.changed) {
    if (d1QueryFailed) {
      reportDirtyOutcome(false, false);
      return builtSparks.snapshot;
    }
    let unchangedClearOk = true;
    if (useCoordinator && Object.keys(immediateDoTokens).length > 0) {
      const clearedRes = await clearDirtySparksInCoordinator(env, immediateDoTokens, { source: opts?.source || 'cron' });
      if (clearedRes && clearedRes.ok) {
        if (clearedRes.dirtySince && typeof clearedRes.dirtySince === 'object') {
          syncIsolateSparksDirtyState(clearedRes.dirtySince, clearedRes.dirtyRev || {});
          hydrateDirtySparksSince(clearedRes.dirtySince);
        }
        if (Object.keys(immediateLocalTokens).length > 0) {
          clearSparksDirtySinceIfUnchanged(immediateLocalTokens);
        }
      } else {
        unchangedClearOk = false;
      }
    } else if (Object.keys(immediateLocalTokens).length > 0) {
      clearSparksDirtySinceIfUnchanged(immediateLocalTokens);
    }
    reportDirtyOutcome(unchangedClearOk, false);
    return builtSparks.snapshot;
  }

  const nextSnap = builtSparks.snapshot;
  let doSaved = false;
  let doRejected = false;
  let canonicalFromDo = null;
  let doBodyAfter = null;
  if (useCoordinator) {
    try {
      const stub = getPriceCoordinatorStub(env);
      const coordRes = await stub.fetch(
        new Request('https://price-coordinator.internal/sparks', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            fromCron: true,
            source: opts?.source || 'cron',
            snapshot: nextSnap,
            cooldowns: exportSparksCooldowns(now),
            ...(Object.keys(immediateDoTokens).length > 0 ? { clearDirtyTokens: immediateDoTokens } : {})
          })
        })
      );
      if (coordRes) {
        try {
          doBodyAfter = await coordRes.json();
        } catch {}
        if (coordRes.status === 409 || doBodyAfter?.rejected) {
          doRejected = true;
          canonicalFromDo = doBodyAfter?.snapshot && doBodyAfter.snapshot.sparks ? doBodyAfter.snapshot : null;
        } else if (coordRes.ok && doBodyAfter?.ok !== false && doBodyAfter?.stored !== false) {
          doSaved = true;
        }
      }
    } catch (e) {
      console.error('PriceCoordinator sparks persist error:', e?.message);
    }
  }
  if (doRejected) {
    if (doBodyAfter?.dirtySince && typeof doBodyAfter.dirtySince === 'object') {
      syncIsolateSparksDirtyState(doBodyAfter.dirtySince, doBodyAfter.dirtyRev || {});
      hydrateDirtySparksSince(doBodyAfter.dirtySince);
    }
    reportDirtyOutcome(false, true);
    if (canonicalFromDo) {
      syncIsolateSparks(canonicalFromDo);
      return canonicalFromDo;
    }
    return prevSnap || emptySparksSnapshot();
  }

  if (useCoordinator && !doSaved) {
    // اگر ذخیره در Durable Object با خطا مواجه شود، dirtySince نباید پاک شود تا اجرای بعدی نقطه را از دست ندهد
    reportDirtyOutcome(false, true);
    return prevSnap || emptySparksSnapshot();
  }

  let kvSaved = false;
  if (hasPricesKv(env)) {
    kvSaved = await writeSparksKvSnapshot(
      env,
      nextSnap,
      Boolean(!useCoordinator || opts?.force || opts?.source === 'admin' || dirtyConsumedIds.length > 0)
    );
  } else if (env && env.DB) {
    try {
      await kvPut(env, SPARKS_SNAPSHOT_KEY, nextSnap, now);
      kvSaved = true;
    } catch {}
  }

  const persistedOk = useCoordinator ? doSaved : kvSaved;
  if (!persistedOk) {
    reportDirtyOutcome(false, true);
    return prevSnap || emptySparksSnapshot();
  }

  if (Object.keys(immediateLocalTokens).length > 0) {
    clearSparksDirtySinceIfUnchanged(immediateLocalTokens);
  }
  if (useCoordinator) {
    if (doBodyAfter?.dirtySince && typeof doBodyAfter.dirtySince === 'object') {
      syncIsolateSparksDirtyState(doBodyAfter.dirtySince, doBodyAfter.dirtyRev || {});
      hydrateDirtySparksSince(doBodyAfter.dirtySince);
    } else {
      syncIsolateSparksDirtyState({}, {});
    }
  }
  syncIsolateSparks(nextSnap);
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

  reportDirtyOutcome(true, true);
  return nextSnap;
}
