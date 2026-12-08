// Cloudflare Durable Object: PriceCoordinator — single source of truth for canonical snapshots, sparks, and shared charts
import { KV_SNAPSHOT_KEY, CHART_RANGES as RANGES } from '../../shared/market/index.js';
import {
  SPARKS_SNAPSHOT_KEY,
  emptySparksSnapshot,
  normalizeSparksSnapshotMeta
} from '../../shared/sparks/index.js';
import {
  HISTORY_BUNDLE_KEY,
  emptyHistoryBundle,
  normalizeHistoryBundleMeta
} from '../../shared/history/index.js';
import { nowS, json, IN_FLIGHT_WAIT_MS, isInFlightStateActive, waitForCoordinationState } from '../http.js';
import { kvGet, hasPricesKv } from '../services/settings.js';
import {
  getPriceFreshnessS,
  emptyCanonicalSnapshot,
  normalizeSnapshotMeta,
  readPricesKvSnapshot,
  syncIsolateSnapshot,
  readSparksKvSnapshot,
  syncIsolateSparks
} from '../market/snapshots.js';
import {
  readHistoryBundleKv,
  computeSingleChartSignature,
  getSharedHistoryCacheKey,
  getSharedHistoryCacheKv,
  writeSharedHistoryCacheKv,
  resolveSingleChartPayload
} from '../market/history.js';
import { refreshPricesLocal } from '../market/refresh.js';

const MAX_DO_HISTORY_CACHE_ENTRIES = 150;

export class PriceCoordinator {
  constructor(state, env) {
    this.ctx = state;
    this.env = env;
    this.snapshot = null;
    this.loaded = false;
    this.sparksSnapshot = null;
    this.sparksLoaded = false;
    this.sparksMetaLoaded = false;
    this.sparksCooldowns = {};
    this.sparksDirtySince = {};
    this.sparksDirtyMeta = { seq: 0, revByAsset: {} };
    this.historyBundle = null;
    this.historyBundleLoaded = false;
    this.historyCache = new Map();
    this.historyCacheOrder = [];
    this.historyInFlight = new Map();
    this.historyFailState = new Map();
    this.inFlightState = null;
    this.lastFailureAt = 0;
  }

  async _ensureLoaded() {
    if (this.loaded && this.snapshot && this.snapshot.items && Object.keys(this.snapshot.items).length > 0) {
      return this.snapshot;
    }
    this.loaded = true;
    try {
      if (this.ctx && this.ctx.storage) {
        const stored = await this.ctx.storage.get(KV_SNAPSHOT_KEY);
        if (stored && stored.items && Object.keys(stored.items).length > 0) {
          this.snapshot = stored;
          syncIsolateSnapshot(stored);
          return this.snapshot;
        }
      }
    } catch (e) {
      console.error('PriceCoordinator storage read error:', e?.message);
    }
    try {
      if (hasPricesKv(this.env)) {
        const kvSnap = await readPricesKvSnapshot(this.env);
        if (kvSnap && kvSnap.items && Object.keys(kvSnap.items).length > 0) {
          this.snapshot = kvSnap;
          syncIsolateSnapshot(kvSnap);
          return this.snapshot;
        }
      } else if (this.env && this.env.DB) {
        const row = await kvGet(this.env, KV_SNAPSHOT_KEY);
        if (row && row.v) {
          const parsed = JSON.parse(row.v);
          if (parsed && parsed.items && Object.keys(parsed.items).length > 0) {
            this.snapshot = parsed;
            syncIsolateSnapshot(parsed);
            return this.snapshot;
          }
        }
      }
    } catch {}
    return this.snapshot;
  }

  async _ensureSparksLoaded() {
    if (this.sparksLoaded && this.sparksSnapshot && this.sparksSnapshot.sparks && Object.keys(this.sparksSnapshot.sparks).length > 0) {
      return this.sparksSnapshot;
    }
    this.sparksLoaded = true;
    try {
      if (this.ctx && this.ctx.storage) {
        const [stored, storedCd, storedDirty, storedDirtyMeta] = await Promise.all([
          this.ctx.storage.get(SPARKS_SNAPSHOT_KEY),
          !this.sparksMetaLoaded ? this.ctx.storage.get('sparks:cooldowns:v1') : Promise.resolve(undefined),
          !this.sparksMetaLoaded ? this.ctx.storage.get('sparks:dirty:v1') : Promise.resolve(undefined),
          !this.sparksMetaLoaded ? this.ctx.storage.get('sparks:dirty:meta:v1') : Promise.resolve(undefined)
        ]);
        if (!this.sparksMetaLoaded) {
          this.sparksMetaLoaded = true;
          if (storedCd && typeof storedCd === 'object') {
            this.sparksCooldowns = storedCd;
          }
          if (storedDirty && typeof storedDirty === 'object') {
            this.sparksDirtySince = storedDirty;
          }
          if (storedDirtyMeta && typeof storedDirtyMeta === 'object') {
            this.sparksDirtyMeta = {
              seq: Number(storedDirtyMeta.seq) || 0,
              revByAsset: storedDirtyMeta.revByAsset && typeof storedDirtyMeta.revByAsset === 'object'
                ? { ...storedDirtyMeta.revByAsset }
                : {}
            };
          }
        }
        if (stored && stored.sparks && Object.keys(stored.sparks).length > 0) {
          this.sparksSnapshot = normalizeSparksSnapshotMeta(stored);
          syncIsolateSparks(this.sparksSnapshot);
          return this.sparksSnapshot;
        }
      }
    } catch (e) {
      console.error('PriceCoordinator sparks read error:', e?.message);
    }
    try {
      if (hasPricesKv(this.env)) {
        const kvSnap = await readSparksKvSnapshot(this.env);
        if (kvSnap && kvSnap.sparks && Object.keys(kvSnap.sparks).length > 0) {
          this.sparksSnapshot = kvSnap;
          syncIsolateSparks(kvSnap);
          return this.sparksSnapshot;
        }
      } else if (this.env && this.env.DB) {
        const row = await kvGet(this.env, SPARKS_SNAPSHOT_KEY);
        if (row && row.v) {
          const parsed = JSON.parse(row.v);
          if (parsed && parsed.sparks && Object.keys(parsed.sparks).length > 0) {
            this.sparksSnapshot = normalizeSparksSnapshotMeta(parsed);
            syncIsolateSparks(this.sparksSnapshot);
            return this.sparksSnapshot;
          }
        }
      }
    } catch {}
    return this.sparksSnapshot;
  }

  async _persistSnapshot(nextSnap) {
    if (!nextSnap || !nextSnap.items || !Object.keys(nextSnap.items).length) return;
    this.snapshot = nextSnap;
    try {
      if (this.ctx && this.ctx.storage) {
        await this.ctx.storage.put(KV_SNAPSHOT_KEY, nextSnap);
      }
    } catch (e) {
      console.error('PriceCoordinator storage put error:', e?.message);
    }
  }

  async _persistSparksSnapshot(nextSnap, nextCooldowns = null, clearDirtyInput = null) {
    const normalized = normalizeSparksSnapshotMeta(nextSnap);
    if (!normalized.sparks || !Object.keys(normalized.sparks).length) {
      return {
        stored: false,
        rejected: false,
        snapshot: this.sparksSnapshot,
        dirtySince: this.sparksDirtySince || {},
        dirtyRev: this.sparksDirtyMeta?.revByAsset || {}
      };
    }
    await this._ensureSparksLoaded();
    const hasCur = Boolean(
      this.sparksSnapshot &&
      this.sparksSnapshot.sparks &&
      Object.keys(this.sparksSnapshot.sparks).length > 0
    );
    const curChecked = Number(this.sparksSnapshot?.checkedAt || this.sparksSnapshot?.updatedAt || 0);
    const curSeq = Number(this.sparksSnapshot?.snapshotSeq || 0);
    const nextChecked = Number(normalized.checkedAt || normalized.updatedAt || 0);
    const nextSeq = Number(normalized.snapshotSeq || 0);
    if (hasCur && (nextChecked < curChecked || (nextChecked === curChecked && nextSeq <= curSeq))) {
      return {
        stored: false,
        rejected: true,
        snapshot: normalizeSparksSnapshotMeta(this.sparksSnapshot),
        dirtySince: this.sparksDirtySince || {},
        dirtyRev: this.sparksDirtyMeta?.revByAsset || {}
      };
    }

    let cleanCd = null;
    let cdChanged = false;
    if (nextCooldowns && typeof nextCooldowns === 'object') {
      cleanCd = {};
      const refNow = nextChecked || nowS();
      for (const [k, v] of Object.entries(nextCooldowns)) {
        if (v && typeof v === 'object') {
          if (Number(v.until) > refNow) cleanCd[k] = v;
        } else if (Number(v) > refNow) {
          cleanCd[k] = Number(v);
        }
      }
      cdChanged = JSON.stringify(cleanCd) !== JSON.stringify(this.sparksCooldowns || {});
    }

    // ۱. ابتدا خود اسنپ‌شات (و کول‌داون‌ها) را در Storage ذخیره کن؛ اگر ذخیره شکست بخورد هیچ dirtySince پاک نمی‌شود
    try {
      if (this.ctx && this.ctx.storage) {
        const primaryPuts = [this.ctx.storage.put(SPARKS_SNAPSHOT_KEY, normalized)];
        if (cdChanged && cleanCd) {
          primaryPuts.push(this.ctx.storage.put('sparks:cooldowns:v1', cleanCd));
        }
        await Promise.all(primaryPuts);
      }
    } catch (e) {
      console.error('PriceCoordinator sparks put error:', e?.message);
      return {
        stored: false,
        rejected: false,
        error: e?.message || 'sparks_storage_put_failed',
        snapshot: this.sparksSnapshot ? normalizeSparksSnapshotMeta(this.sparksSnapshot) : emptySparksSnapshot(),
        dirtySince: this.sparksDirtySince || {},
        dirtyRev: this.sparksDirtyMeta?.revByAsset || {}
      };
    }

    this.sparksSnapshot = normalized;
    this.sparksLoaded = true;
    if (cdChanged && cleanCd) {
      this.sparksCooldowns = cleanCd;
    }

    // ۲. پاک‌کردن مشروط dirtySince فقط پس از ذخیره موفق اسنپ‌شات و تنها زمانی که ts و rev تغییر نکرده باشند
    if (clearDirtyInput && this.sparksDirtySince && Object.keys(this.sparksDirtySince).length > 0) {
      let dirtyChanged = false;
      const nextDirty = { ...this.sparksDirtySince };
      const nextRevByAsset = { ...(this.sparksDirtyMeta?.revByAsset || {}) };
      if (Array.isArray(clearDirtyInput)) {
        for (const id of clearDirtyInput) {
          if (Object.prototype.hasOwnProperty.call(nextDirty, id)) {
            delete nextDirty[id];
            delete nextRevByAsset[id];
            dirtyChanged = true;
          }
        }
      } else if (typeof clearDirtyInput === 'object') {
        for (const [id, expected] of Object.entries(clearDirtyInput)) {
          if (!Object.prototype.hasOwnProperty.call(nextDirty, id)) continue;
          const expectedTs = Math.floor(Number(expected?.ts || 0));
          const expectedRev = Number(expected?.rev || 0);
          const curTs = Math.floor(Number(nextDirty[id] || 0));
          const curRev = Number(nextRevByAsset[id] || 0);
          if (expectedTs > 0 && curTs === expectedTs && curRev === expectedRev) {
            delete nextDirty[id];
            delete nextRevByAsset[id];
            dirtyChanged = true;
          }
        }
      }
      if (dirtyChanged) {
        const nextMeta = { seq: Number(this.sparksDirtyMeta?.seq || 0), revByAsset: nextRevByAsset };
        try {
          if (this.ctx && this.ctx.storage) {
            await Promise.all([
              this.ctx.storage.put('sparks:dirty:v1', nextDirty),
              this.ctx.storage.put('sparks:dirty:meta:v1', nextMeta)
            ]);
          }
          this.sparksDirtySince = nextDirty;
          this.sparksDirtyMeta = nextMeta;
        } catch (e) {
          console.error('PriceCoordinator sparks dirty put error:', e?.message);
        }
      }
    }

    return {
      stored: true,
      rejected: false,
      snapshot: normalized,
      dirtySince: this.sparksDirtySince || {},
      dirtyRev: this.sparksDirtyMeta?.revByAsset || {}
    };
  }

  async _ensureHistoryBundleLoaded() {
    if (this.historyBundleLoaded && this.historyBundle && this.historyBundle.bundleId) {
      return this.historyBundle;
    }
    this.historyBundleLoaded = true;
    try {
      if (this.ctx && this.ctx.storage) {
        const stored = await this.ctx.storage.get(HISTORY_BUNDLE_KEY);
        if (stored && stored.assets && Object.keys(stored.assets).length > 0) {
          this.historyBundle = normalizeHistoryBundleMeta(stored);
          return this.historyBundle;
        }
      }
    } catch (e) {
      console.error('PriceCoordinator history bundle read error:', e?.message);
    }
    try {
      const kvBundle = await readHistoryBundleKv(this.env);
      if (kvBundle && kvBundle.bundleId) {
        this.historyBundle = kvBundle;
        return this.historyBundle;
      }
    } catch {}
    return this.historyBundle;
  }

  async _persistHistoryBundle(nextBundle) {
    const normalized = normalizeHistoryBundleMeta(nextBundle);
    if (!normalized.bundleId) {
      return { stored: false, rejected: false, bundle: this.historyBundle || emptyHistoryBundle() };
    }
    await this._ensureHistoryBundleLoaded();
    const hasCur = Boolean(this.historyBundle && this.historyBundle.bundleId);
    const curChecked = Number(this.historyBundle?.checkedAt || this.historyBundle?.updatedAt || 0);
    const curSeq = Number(this.historyBundle?.bundleSeq || 0);
    const nextChecked = Number(normalized.checkedAt || normalized.updatedAt || 0);
    const nextSeq = Number(normalized.bundleSeq || 0);
    if (hasCur && (nextChecked < curChecked || (nextChecked === curChecked && nextSeq <= curSeq))) {
      return { stored: false, rejected: true, bundle: this.historyBundle };
    }
    try {
      if (this.ctx && this.ctx.storage) {
        await this.ctx.storage.put(HISTORY_BUNDLE_KEY, normalized);
      }
      this.historyBundle = normalized;
      this.historyBundleLoaded = true;
      return { stored: true, rejected: false, bundle: normalized };
    } catch (e) {
      console.error('PriceCoordinator history bundle put error:', e?.message);
      return {
        stored: false,
        rejected: false,
        error: e?.message || 'history_bundle_storage_put_failed',
        bundle: this.historyBundle || emptyHistoryBundle()
      };
    }
  }

  _touchHistoryCacheKey(cacheKey) {
    const idx = this.historyCacheOrder.indexOf(cacheKey);
    if (idx !== -1) this.historyCacheOrder.splice(idx, 1);
    this.historyCacheOrder.push(cacheKey);
  }

  async _getHistoryCacheEntry(id, range) {
    const cacheKey = `${id}:${range}`;
    if (this.historyCache.has(cacheKey)) {
      this._touchHistoryCacheKey(cacheKey);
      return this.historyCache.get(cacheKey);
    }
    const storageKey = getSharedHistoryCacheKey(id, range);
    try {
      if (this.ctx && this.ctx.storage) {
        const stored = await this.ctx.storage.get(storageKey);
        if (stored && stored.payload && Array.isArray(stored.payload.points)) {
          this.historyCache.set(cacheKey, stored);
          this._touchHistoryCacheKey(cacheKey);
          return stored;
        }
      }
    } catch {}
    return null;
  }

  async _putHistoryCacheEntry(id, range, entry) {
    const cacheKey = `${id}:${range}`;
    const storageKey = getSharedHistoryCacheKey(id, range);
    this.historyCache.set(cacheKey, entry);
    this._touchHistoryCacheKey(cacheKey);
    while (this.historyCacheOrder.length > MAX_DO_HISTORY_CACHE_ENTRIES) {
      const oldest = this.historyCacheOrder.shift();
      if (oldest && oldest !== cacheKey) {
        this.historyCache.delete(oldest);
        const sep = oldest.indexOf(':');
        if (sep > 0 && this.ctx?.storage) {
          const oldStorageKey = getSharedHistoryCacheKey(oldest.slice(0, sep), oldest.slice(sep + 1));
          this.ctx.storage.delete(oldStorageKey).catch(() => {});
        }
      }
    }
    try {
      if (this.ctx && this.ctx.storage) {
        await this.ctx.storage.put(storageKey, entry);
      }
    } catch {}
  }

  async _resolveHistoryInDo({ id, range, liveItem = null, pricesItems = null, fallbackPayload = null, nowSec = nowS() }) {
    const t = Number.isFinite(nowSec) ? Math.floor(nowSec) : nowS();
    const cacheKey = `${id}:${range}`;
    const ttlSec = range === '1H' || range === '1D' ? 60 : 900;

    // ۱. بررسی کش تازه‌سازی‌شدهٔ موجود در DO (جلوگیری از کار تکراری حتی بعد از خطا/انقضای کش دیگر Isolateها)
    const cachedEntry = await this._getHistoryCacheEntry(id, range);
    if (cachedEntry?.payload?.points?.length >= 2 && Number(cachedEntry.at) > 0 && t - Number(cachedEntry.at) < ttlSec) {
      return { ok: true, cached: true, payload: cachedEntry.payload };
    }

    // ۲. ادغام تمام درخواست‌های هم‌زمان از Isolateهای مختلف روی یک کار واحد در DO
    const existing = this.historyInFlight.get(cacheKey);
    if (isInFlightStateActive(existing)) {
      const settled = await waitForCoordinationState(() => existing, IN_FLIGHT_WAIT_MS);
      if (settled?.done && settled.result) {
        return { ...settled.result, coalesced: true };
      }
      const afterWait = await this._getHistoryCacheEntry(id, range);
      if (afterWait?.payload?.points?.length >= 2) {
        return { ok: true, cached: true, coalesced: true, payload: afterWait.payload };
      }
    } else if (existing && !isInFlightStateActive(existing)) {
      this.historyInFlight.delete(cacheKey);
    }

    const jobState = { startedAt: Date.now(), done: false, result: null };
    this.historyInFlight.set(cacheKey, jobState);
    try {
      const latestEntry = await this._getHistoryCacheEntry(id, range);
      if (latestEntry?.payload?.points?.length >= 2 && Number(latestEntry.at) > 0 && t - Number(latestEntry.at) < ttlSec) {
        const hitOut = { ok: true, cached: true, payload: latestEntry.payload };
        jobState.result = hitOut;
        jobState.done = true;
        return hitOut;
      }

      let prevValid = latestEntry?.payload?.points?.length >= 2
        ? latestEntry.payload
        : (fallbackPayload?.points?.length >= 2 ? fallbackPayload : null);

      const failState = this.historyFailState.get(cacheKey);
      if (failState && t - failState.lastFailureAt < 30) {
        if (prevValid) {
          const cdOut = {
            ok: true,
            cooldown: true,
            fallback: true,
            payload: {
              ...prevValid,
              stale: true,
              cachedFallback: true,
              dataStatus: prevValid.isDomestic ? 'archived' : 'published',
              sourceError: failState.lastError || 'upstream_cooldown'
            }
          };
          jobState.result = cdOut;
          jobState.done = true;
          return cdOut;
        }
        if (t - failState.lastFailureAt < 20) {
          const emptyCdOut = {
            ok: true,
            cooldown: true,
            payload: { id, range, currency: 'USDT', points: [], unavailable: true, reason: failState.lastError || 'upstream_cooldown' }
          };
          jobState.result = emptyCdOut;
          jobState.done = true;
          return emptyCdOut;
        }
      }

      const resolved = await resolveSingleChartPayload(this.env, {
        id,
        range,
        liveItem,
        pricesItems,
        nowSec: t,
        allowLegacyUsdtKvWrite: false
      });

      if (resolved.ok && resolved.payload?.points?.length >= 2) {
        this.historyFailState.delete(cacheKey);
        const sig = computeSingleChartSignature(resolved.payload);
        const wroteKv = await writeSharedHistoryCacheKv(this.env, id, range, resolved.payload, t, {
          prevKvWrittenAt: Number(latestEntry?.kvWrittenAt || 0),
          prevKvSig: String(latestEntry?.sig || ''),
          allowDbKv: false
        }).catch(() => false);
        const nextEntry = {
          at: t,
          sig,
          kvWrittenAt: wroteKv ? t : Number(latestEntry?.kvWrittenAt || 0),
          payload: resolved.payload
        };
        await this._putHistoryCacheEntry(id, range, nextEntry);
        const okOut = { ok: true, payload: resolved.payload };
        jobState.result = okOut;
        jobState.done = true;
        return okOut;
      }

      const errReason = resolved.reason || 'upstream_unavailable';
      this.historyFailState.set(cacheKey, { lastFailureAt: t, lastError: errReason });
      if (!prevValid) {
        try {
          const kvCached = await getSharedHistoryCacheKv(this.env, id, range);
          if (kvCached?.payload?.points?.length >= 2) {
            prevValid = kvCached.payload;
          }
        } catch {}
      }
      if (prevValid) {
        const fbOut = {
          ok: true,
          fallback: true,
          payload: {
            ...prevValid,
            stale: true,
            cachedFallback: true,
            dataStatus: prevValid.isDomestic ? 'archived' : 'published',
            sourceError: errReason
          }
        };
        jobState.result = fbOut;
        jobState.done = true;
        return fbOut;
      }

      const failOut = { ok: true, payload: resolved.payload };
      jobState.result = failOut;
      jobState.done = true;
      return failOut;
    } finally {
      jobState.done = true;
      if (this.historyInFlight.get(cacheKey) === jobState) {
        this.historyInFlight.delete(cacheKey);
      }
    }
  }

  async fetch(req) {
    const url = new URL(req.url);
    const now = nowS();

    if (url.pathname === '/clear' && req.method === 'POST') {
      const oldOrder = this.historyCacheOrder.slice();
      this.snapshot = null;
      this.loaded = false;
      this.sparksSnapshot = null;
      this.sparksLoaded = false;
      this.sparksMetaLoaded = false;
      this.sparksCooldowns = {};
      this.sparksDirtySince = {};
      this.sparksDirtyMeta = { seq: 0, revByAsset: {} };
      this.historyBundle = null;
      this.historyBundleLoaded = false;
      this.historyCache.clear();
      this.historyCacheOrder = [];
      this.historyInFlight.clear();
      this.historyFailState.clear();
      this.inFlightState = null;
      this.lastFailureAt = 0;
      try {
        if (this.ctx && this.ctx.storage) {
          const delJobs = [
            this.ctx.storage.delete(KV_SNAPSHOT_KEY),
            this.ctx.storage.delete(SPARKS_SNAPSHOT_KEY),
            this.ctx.storage.delete(HISTORY_BUNDLE_KEY),
            this.ctx.storage.delete('sparks:cooldowns:v1'),
            this.ctx.storage.delete('sparks:dirty:v1'),
            this.ctx.storage.delete('sparks:dirty:meta:v1')
          ];
          for (const ck of oldOrder) {
            const sep = ck.indexOf(':');
            if (sep > 0) {
              delJobs.push(this.ctx.storage.delete(getSharedHistoryCacheKey(ck.slice(0, sep), ck.slice(sep + 1))));
            }
          }
          if (typeof this.ctx.storage.list === 'function') {
            try {
              const listed = await this.ctx.storage.list({ prefix: 'hist_cache:v1:' });
              if (listed && typeof listed.keys === 'function') {
                for (const k of listed.keys()) delJobs.push(this.ctx.storage.delete(k));
              }
            } catch {}
          }
          await Promise.allSettled(delJobs);
        }
      } catch {}
      return json({ ok: true });
    }

    if (url.pathname === '/sparks-dirty' && req.method === 'POST') {
      await this._ensureSparksLoaded();
      let body = {};
      try {
        body = await req.json();
      } catch {}
      const rawDirty = body && body.dirtySince && typeof body.dirtySince === 'object' ? body.dirtySince : {};
      const nextDirty = { ...(this.sparksDirtySince || {}) };
      const nextMeta = {
        seq: Number(this.sparksDirtyMeta?.seq || 0),
        revByAsset: { ...(this.sparksDirtyMeta?.revByAsset || {}) }
      };
      let changed = false;
      for (const [id, rawTs] of Object.entries(rawDirty)) {
        const cleanTs = Math.floor(Number(rawTs));
        if (!id || !Number.isFinite(cleanTs) || cleanTs <= 1500000000) continue;
        const curTs = Number(nextDirty[id] || 0);
        nextDirty[id] = !curTs || cleanTs < curTs ? cleanTs : curTs;
        nextMeta.seq += 1;
        nextMeta.revByAsset[id] = nextMeta.seq;
        changed = true;
      }
      if (changed) {
        try {
          if (this.ctx && this.ctx.storage) {
            await Promise.all([
              this.ctx.storage.put('sparks:dirty:v1', nextDirty),
              this.ctx.storage.put('sparks:dirty:meta:v1', nextMeta)
            ]);
          }
          this.sparksDirtySince = nextDirty;
          this.sparksDirtyMeta = nextMeta;
        } catch (e) {
          console.error('PriceCoordinator sparks dirty put error:', e?.message);
          return json(
            {
              ok: false,
              error: e?.message || 'sparks_dirty_put_failed',
              dirtySince: this.sparksDirtySince || {},
              dirtyRev: this.sparksDirtyMeta?.revByAsset || {}
            },
            500
          );
        }
      }
      return json({
        ok: true,
        dirtySince: this.sparksDirtySince || {},
        dirtyRev: this.sparksDirtyMeta?.revByAsset || {}
      });
    }

    if (url.pathname === '/sparks') {
      await this._ensureSparksLoaded();
      if (req.method === 'GET') {
        return json({
          ok: true,
          snapshot: this.sparksSnapshot ? normalizeSparksSnapshotMeta(this.sparksSnapshot) : emptySparksSnapshot(),
          cooldowns: this.sparksCooldowns || {},
          dirtySince: this.sparksDirtySince || {},
          dirtyRev: this.sparksDirtyMeta?.revByAsset || {}
        });
      }
      if (req.method === 'POST') {
        let body = {};
        try {
          body = await req.json();
        } catch {}
        const fromCron = Boolean(body && body.fromCron === true);
        const source = typeof body?.source === 'string' ? body.source : fromCron ? 'cron' : '';
        if (!(fromCron || source === 'cron' || source === 'admin')) {
          return json({ ok: false, blocked: true, error: 'server_scheduled_only' }, 403);
        }
        if (body && body.snapshot) {
          const clearArg =
            body.clearDirtyTokens && typeof body.clearDirtyTokens === 'object' && !Array.isArray(body.clearDirtyTokens)
              ? body.clearDirtyTokens
              : Array.isArray(body.clearDirtyIds)
                ? body.clearDirtyIds
                : null;
          const persisted = await this._persistSparksSnapshot(
            body.snapshot,
            body.cooldowns || null,
            clearArg
          );
          if (persisted.rejected) {
            return json(
              {
                ok: false,
                rejected: true,
                reason: 'stale_sparks_snapshot',
                snapshot: persisted.snapshot || emptySparksSnapshot(),
                dirtySince: persisted.dirtySince || this.sparksDirtySince || {},
                dirtyRev: persisted.dirtyRev || this.sparksDirtyMeta?.revByAsset || {}
              },
              409
            );
          }
          if (persisted.error) {
            return json(
              {
                ok: false,
                stored: false,
                error: persisted.error,
                snapshot: persisted.snapshot || emptySparksSnapshot(),
                dirtySince: persisted.dirtySince || this.sparksDirtySince || {},
                dirtyRev: persisted.dirtyRev || this.sparksDirtyMeta?.revByAsset || {}
              },
              500
            );
          }
        }
        return json({
          ok: true,
          stored: true,
          snapshot: this.sparksSnapshot ? normalizeSparksSnapshotMeta(this.sparksSnapshot) : emptySparksSnapshot(),
          cooldowns: this.sparksCooldowns || {},
          dirtySince: this.sparksDirtySince || {},
          dirtyRev: this.sparksDirtyMeta?.revByAsset || {}
        });
      }
      return json({ error: 'Not found' }, 404);
    }

    if (url.pathname === '/history-bundle') {
      await this._ensureHistoryBundleLoaded();
      if (req.method === 'GET') {
        return json({
          ok: true,
          bundle: this.historyBundle ? normalizeHistoryBundleMeta(this.historyBundle) : emptyHistoryBundle()
        });
      }
      if (req.method === 'POST') {
        let body = {};
        try {
          body = await req.json();
        } catch {}
        const fromCron = Boolean(body && body.fromCron === true);
        const source = typeof body?.source === 'string' ? body.source : fromCron ? 'cron' : '';
        if (!(fromCron || source === 'cron' || source === 'admin')) {
          return json({ ok: false, blocked: true, error: 'server_scheduled_only' }, 403);
        }
        if (body && body.bundle) {
          const persisted = await this._persistHistoryBundle(body.bundle);
          if (persisted.rejected) {
            return json({ ok: false, rejected: true, reason: 'stale_history_bundle', bundle: persisted.bundle }, 409);
          }
          if (persisted.error) {
            return json({ ok: false, stored: false, error: persisted.error, bundle: persisted.bundle }, 500);
          }
        }
        return json({
          ok: true,
          stored: true,
          bundle: this.historyBundle ? normalizeHistoryBundleMeta(this.historyBundle) : emptyHistoryBundle()
        });
      }
      return json({ error: 'Not found' }, 404);
    }

    if (url.pathname === '/history-resolve' && req.method === 'POST') {
      let body = {};
      try {
        body = await req.json();
      } catch {}
      const id = String(body?.id || '');
      const range = String(body?.range || '1D');
      if (!/^[a-z0-9]{1,20}$/.test(id) || !Object.hasOwn(RANGES, range)) {
        return json({ ok: false, error: 'invalid_params' }, 400);
      }
      const out = await this._resolveHistoryInDo({
        id,
        range,
        liveItem: body?.liveItem || null,
        pricesItems: body?.pricesItems || null,
        fallbackPayload: body?.fallbackPayload || null,
        nowSec: Number.isFinite(body?.nowSec) ? Number(body.nowSec) : now
      });
      return json(out);
    }

    await this._ensureLoaded();

    if (url.pathname === '/snapshot' && req.method === 'GET') {
      return json({
        ok: true,
        snapshot: this.snapshot ? normalizeSnapshotMeta(this.snapshot) : emptyCanonicalSnapshot()
      });
    }

    if (url.pathname === '/refresh' && req.method === 'POST') {
      let body = {};
      try {
        body = await req.json();
      } catch {}
      const fromCron = Boolean(body && body.fromCron === true);
      const source = typeof body?.source === 'string' ? body.source : fromCron ? 'cron' : '';
      const authorizedServerJob = fromCron || source === 'cron' || source === 'admin';
      if (!authorizedServerJob) {
        return json(
          {
            ok: false,
            blocked: true,
            error: 'server_scheduled_only',
            updated: [],
            snapshot: this.snapshot ? normalizeSnapshotMeta(this.snapshot) : emptyCanonicalSnapshot(),
            items: this.snapshot?.items || {}
          },
          403
        );
      }

      const force = Boolean(body && body.force);
      const skipSideEffects = Boolean(body && body.skipSideEffects);
      const freshnessS = getPriceFreshnessS(this.env);
      const itemsObj = this.snapshot?.items || {};
      const empty = !Object.keys(itemsObj).length;
      const hasCrypto = Object.values(itemsObj).some((i) => i.crypto && i.unit === 'USDT');
      const checkedAt = Number(this.snapshot?.checkedAt || 0);
      const age = checkedAt > 0 ? Math.max(0, now - checkedAt) : freshnessS;

      if (!force && !empty && hasCrypto && age < freshnessS) {
        return json({
          ok: true,
          cached: true,
          updated: [],
          snapshot: normalizeSnapshotMeta(this.snapshot),
          items: itemsObj
        });
      }

      if (force && !fromCron && !empty && hasCrypto && age < 10) {
        return json({
          ok: true,
          cached: true,
          cooldown: true,
          updated: [],
          snapshot: normalizeSnapshotMeta(this.snapshot),
          items: itemsObj
        });
      }

      if (!force && !empty && this.lastFailureAt > 0 && now - this.lastFailureAt < 15) {
        return json({
          ok: true,
          cached: true,
          failureCooldown: true,
          updated: [],
          snapshot: normalizeSnapshotMeta(this.snapshot),
          items: itemsObj
        });
      }

      if (isInFlightStateActive(this.inFlightState)) {
        const active = this.inFlightState;
        const settled = await waitForCoordinationState(() => active, IN_FLIGHT_WAIT_MS);
        if (settled?.done && settled.result) {
          return json({
            ok: true,
            coalesced: true,
            updated: settled.result.updated || [],
            snapshot: settled.result.snapshot || this.snapshot,
            items: settled.result.items || this.snapshot?.items || {}
          });
        }
        return json({
          ok: true,
          busy: true,
          updated: [],
          snapshot: this.snapshot ? normalizeSnapshotMeta(this.snapshot) : emptyCanonicalSnapshot(),
          items: this.snapshot?.items || {}
        });
      }

      const jobState = { startedAt: Date.now(), done: false, result: null };
      this.inFlightState = jobState;
      try {
        const result = await refreshPricesLocal(this.env, force, skipSideEffects, this.ctx, this.snapshot);
        if (result && result.snapshot && Array.isArray(result.updated) && result.updated.length > 0) {
          this.lastFailureAt = 0;
          await this._persistSnapshot(normalizeSnapshotMeta(result.snapshot));
        } else if (!result?.updated?.length) {
          this.lastFailureAt = nowS();
        }
        const canonicalSnap = this.snapshot
          ? normalizeSnapshotMeta(this.snapshot)
          : result?.snapshot
            ? normalizeSnapshotMeta(result.snapshot)
            : emptyCanonicalSnapshot();
        const out = {
          ok: true,
          updated: result?.updated || [],
          snapshot: canonicalSnap,
          items: canonicalSnap.items || {}
        };
        jobState.result = out;
        jobState.done = true;
        return json(out);
      } catch (err) {
        this.lastFailureAt = nowS();
        const errSnap = this.snapshot ? normalizeSnapshotMeta(this.snapshot) : emptyCanonicalSnapshot();
        const errOut = {
          ok: false,
          error: err?.message,
          updated: [],
          snapshot: errSnap,
          items: errSnap.items || {}
        };
        jobState.result = errOut;
        jobState.done = true;
        return json(errOut, 200);
      } finally {
        jobState.done = true;
        if (this.inFlightState === jobState) {
          this.inFlightState = null;
        }
      }
    }

    return json({ error: 'Not found' }, 404);
  }
}
