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
  normalizeHistoryBundleMeta,
  getStorefrontHistoryTtlSec,
  isPayloadResolutionCurrent
} from '../../shared/history/index.js';
import { nowS, json, IN_FLIGHT_WAIT_MS, isInFlightStateActive, waitForCoordinationState } from '../http.js';
import { kvGet, hasPricesKv } from '../services/settings.js';
import {
  CACHE_VERSION_KEY,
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

export const MAX_DO_HISTORY_CACHE_ENTRIES = 150;
export const HISTORY_CACHE_LRU_KEY = 'hist_cache:lru:v1';
const HISTORY_CACHE_PREFIX = 'hist_cache:v1:';
const HISTORY_BUNDLE_CHUNK_PREFIX = 'charts:bundle:asset:v1:';
const HISTORY_BUNDLE_CHUNK_THRESHOLD_BYTES = 92 * 1024;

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
    this.historyLruLoaded = false;
    this._historyLruLoadPromise = null;
    this._historyLruQueue = Promise.resolve();
    this.historyInFlight = new Map();
    this.historyFailState = new Map();
    this.inFlightState = null;
    this.lastFailureAt = 0;
    this.cacheVersion = 0;
    this.cacheVersionLoaded = false;
  }

  async _ensureCacheVersionLoaded() {
    if (this.cacheVersionLoaded) return this.cacheVersion;
    this.cacheVersionLoaded = true;
    try {
      if (this.ctx && this.ctx.storage) {
        const stored = await this.ctx.storage.get(CACHE_VERSION_KEY);
        const n = typeof stored === 'number' ? stored : Number(stored?.v ?? stored?.version ?? 0);
        if (Number.isFinite(n) && n > this.cacheVersion) {
          this.cacheVersion = Math.floor(n);
        }
      }
    } catch {}
    return this.cacheVersion;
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
    if (clearDirtyInput) {
      await this._applyClearDirtyTokens(clearDirtyInput);
    }

    return {
      stored: true,
      rejected: false,
      snapshot: normalized,
      dirtySince: this.sparksDirtySince || {},
      dirtyRev: this.sparksDirtyMeta?.revByAsset || {}
    };
  }

  async _applyClearDirtyTokens(clearDirtyInput) {
    if (!clearDirtyInput || !this.sparksDirtySince || Object.keys(this.sparksDirtySince).length === 0) {
      return {
        ok: true,
        cleared: [],
        dirtySince: this.sparksDirtySince || {},
        dirtyRev: this.sparksDirtyMeta?.revByAsset || {}
      };
    }
    const cleared = [];
    const nextDirty = { ...this.sparksDirtySince };
    const nextRevByAsset = { ...(this.sparksDirtyMeta?.revByAsset || {}) };
    if (Array.isArray(clearDirtyInput)) {
      for (const id of clearDirtyInput) {
        if (Object.prototype.hasOwnProperty.call(nextDirty, id)) {
          delete nextDirty[id];
          delete nextRevByAsset[id];
          cleared.push(id);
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
          cleared.push(id);
        }
      }
    }
    if (cleared.length === 0) {
      return {
        ok: true,
        cleared: [],
        dirtySince: this.sparksDirtySince || {},
        dirtyRev: this.sparksDirtyMeta?.revByAsset || {}
      };
    }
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
      return {
        ok: true,
        cleared,
        dirtySince: this.sparksDirtySince || {},
        dirtyRev: this.sparksDirtyMeta?.revByAsset || {}
      };
    } catch (e) {
      console.error('PriceCoordinator sparks dirty put error:', e?.message);
      return {
        ok: false,
        cleared: [],
        error: e?.message || 'sparks_dirty_clear_failed',
        dirtySince: this.sparksDirtySince || {},
        dirtyRev: this.sparksDirtyMeta?.revByAsset || {}
      };
    }
  }

  async _ensureHistoryBundleLoaded() {
    if (this.historyBundleLoaded && this.historyBundle && this.historyBundle.bundleId) {
      return this.historyBundle;
    }
    this.historyBundleLoaded = true;
    try {
      if (this.ctx && this.ctx.storage) {
        const stored = await this.ctx.storage.get(HISTORY_BUNDLE_KEY);
        if (stored && stored.assets && typeof stored.assets === 'object') {
          let mergedAssets = { ...stored.assets };
          const chunkedIds = Array.isArray(stored._chunkedAssetIds) ? stored._chunkedAssetIds : [];
          if (chunkedIds.length > 0) {
            const loadedChunks = await Promise.all(
              chunkedIds.map(async (aid) => {
                try {
                  const data = await this.ctx.storage.get(`${HISTORY_BUNDLE_CHUNK_PREFIX}${aid}`);
                  return [aid, data];
                } catch {
                  return [aid, null];
                }
              })
            );
            for (const [aid, data] of loadedChunks) {
              if (data && typeof data === 'object' && Object.keys(data).length > 0) {
                mergedAssets[aid] = data;
              }
            }
          }
          if (Object.keys(mergedAssets).length > 0) {
            const cleanStored = { ...stored, assets: mergedAssets };
            delete cleanStored._chunkedAssetIds;
            this.historyBundle = normalizeHistoryBundleMeta(cleanStored);
            return this.historyBundle;
          }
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
        const prevChunkedIds = new Set(Object.keys(this.historyBundle?.assets || {}));
        const serializedLen = JSON.stringify(normalized).length;
        if (serializedLen <= HISTORY_BUNDLE_CHUNK_THRESHOLD_BYTES) {
          await this.ctx.storage.put(HISTORY_BUNDLE_KEY, normalized);
          if (typeof this.ctx.storage.list === 'function') {
            try {
              const oldChunks = await this.ctx.storage.list({ prefix: HISTORY_BUNDLE_CHUNK_PREFIX });
              if (oldChunks && typeof oldChunks.keys === 'function') {
                const delKeys = Array.from(oldChunks.keys());
                if (delKeys.length > 0) {
                  await Promise.allSettled(delKeys.map((k) => this.ctx.storage.delete(k)));
                }
              }
            } catch {}
          }
        } else {
          const coreAssets = {};
          const chunkedIds = [];
          const chunkPuts = [];
          for (const [aid, rangesObj] of Object.entries(normalized.assets || {})) {
            if (aid === 'usd' || aid === 'usdt') {
              coreAssets[aid] = rangesObj;
            } else {
              chunkedIds.push(aid);
              chunkPuts.push(this.ctx.storage.put(`${HISTORY_BUNDLE_CHUNK_PREFIX}${aid}`, rangesObj));
            }
          }
          const manifest = {
            ...normalized,
            assets: coreAssets,
            _chunkedAssetIds: chunkedIds
          };
          await Promise.all([this.ctx.storage.put(HISTORY_BUNDLE_KEY, manifest), ...chunkPuts]);
          const nextChunkSet = new Set(chunkedIds);
          const staleChunkKeys = [];
          for (const prevAid of prevChunkedIds) {
            if (prevAid !== 'usd' && prevAid !== 'usdt' && !nextChunkSet.has(prevAid)) {
              staleChunkKeys.push(`${HISTORY_BUNDLE_CHUNK_PREFIX}${prevAid}`);
            }
          }
          if (staleChunkKeys.length > 0) {
            await Promise.allSettled(staleChunkKeys.map((k) => this.ctx.storage.delete(k)));
          }
        }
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

  _enqueueHistoryLruOp(fn) {
    const next = this._historyLruQueue.then(fn, fn);
    this._historyLruQueue = next.catch(() => {});
    return next;
  }

  async _ensureHistoryLruLoaded() {
    if (this.historyLruLoaded) return this.historyCacheOrder;
    if (this._historyLruLoadPromise) return this._historyLruLoadPromise;
    this._historyLruLoadPromise = (async () => {
      try {
        if (this.ctx && this.ctx.storage) {
          const storedLru = await this.ctx.storage.get(HISTORY_CACHE_LRU_KEY);
          if (Array.isArray(storedLru)) {
            const seen = new Set();
            const deduped = [];
            for (let i = storedLru.length - 1; i >= 0; i--) {
              const k = storedLru[i];
              if (typeof k === 'string' && k.includes(':') && !seen.has(k)) {
                seen.add(k);
                deduped.push(k);
              }
            }
            deduped.reverse();
            this.historyCacheOrder = deduped;
            this.historyLruLoaded = true;
            return this.historyCacheOrder;
          }
          // ارتقای یک‌باره از وضعیت قدیمی: اگر شاخص LRU هنوز ذخیره نشده بود، ترتیب کلیدهای موجود را از prefix بازسازی کن
          if (typeof this.ctx.storage.list === 'function') {
            const listed = await this.ctx.storage.list({ prefix: HISTORY_CACHE_PREFIX });
            const items = [];
            if (listed && typeof listed.entries === 'function') {
              for (const [storageKey, val] of listed.entries()) {
                if (typeof storageKey === 'string' && storageKey.startsWith(HISTORY_CACHE_PREFIX)) {
                  const cacheKey = storageKey.slice(HISTORY_CACHE_PREFIX.length);
                  if (cacheKey.includes(':')) {
                    items.push({ cacheKey, at: Number(val?.at || 0) });
                  }
                }
              }
            }
            items.sort((a, b) => a.at - b.at || a.cacheKey.localeCompare(b.cacheKey));
            this.historyCacheOrder = items.map((x) => x.cacheKey);
            if (this.historyCacheOrder.length > 0) {
              try {
                await this.ctx.storage.put(HISTORY_CACHE_LRU_KEY, this.historyCacheOrder.slice());
              } catch {}
            }
          }
        }
      } catch (e) {
        console.error('PriceCoordinator history LRU load error:', e?.message);
      } finally {
        this.historyLruLoaded = true;
        this._historyLruLoadPromise = null;
      }
      return this.historyCacheOrder;
    })();
    return this._historyLruLoadPromise;
  }

  _touchHistoryCacheKey(cacheKey) {
    const idx = this.historyCacheOrder.indexOf(cacheKey);
    if (idx !== -1) this.historyCacheOrder.splice(idx, 1);
    this.historyCacheOrder.push(cacheKey);
  }

  async _getHistoryCacheEntry(id, range) {
    await this._ensureHistoryLruLoaded();
    const cacheKey = `${id}:${range}`;
    let found = null;
    if (this.historyCache.has(cacheKey)) {
      found = this.historyCache.get(cacheKey);
    } else {
      const storageKey = getSharedHistoryCacheKey(id, range);
      try {
        if (this.ctx && this.ctx.storage) {
          const stored = await this.ctx.storage.get(storageKey);
          if (stored && stored.payload && Array.isArray(stored.payload.points)) {
            this.historyCache.set(cacheKey, stored);
            found = stored;
          }
        }
      } catch {}
    }
    if (!found) return null;
    const alreadyTail =
      this.historyCacheOrder.length > 0 &&
      this.historyCacheOrder[this.historyCacheOrder.length - 1] === cacheKey;
    if (!alreadyTail) {
      await this._enqueueHistoryLruOp(async () => {
        await this._ensureHistoryLruLoaded();
        if (
          this.historyCacheOrder.length > 0 &&
          this.historyCacheOrder[this.historyCacheOrder.length - 1] === cacheKey
        ) {
          return;
        }
        this._touchHistoryCacheKey(cacheKey);
        try {
          if (this.ctx && this.ctx.storage) {
            await this.ctx.storage.put(HISTORY_CACHE_LRU_KEY, this.historyCacheOrder.slice());
          }
        } catch {}
      });
    }
    return found;
  }

  async _putHistoryCacheEntry(id, range, entry) {
    return this._enqueueHistoryLruOp(async () => {
      await this._ensureHistoryLruLoaded();
      const cacheKey = `${id}:${range}`;
      const storageKey = getSharedHistoryCacheKey(id, range);
      this.historyCache.set(cacheKey, entry);
      this._touchHistoryCacheKey(cacheKey);

      const evictedStorageKeys = [];
      while (this.historyCacheOrder.length > MAX_DO_HISTORY_CACHE_ENTRIES) {
        const oldest = this.historyCacheOrder.shift();
        if (oldest && oldest !== cacheKey) {
          this.historyCache.delete(oldest);
          const sep = oldest.indexOf(':');
          if (sep > 0) {
            const oldStorageKey = getSharedHistoryCacheKey(oldest.slice(0, sep), oldest.slice(sep + 1));
            if (oldStorageKey !== storageKey) {
              evictedStorageKeys.push(oldStorageKey);
            }
          }
        }
      }

      try {
        if (this.ctx && this.ctx.storage) {
          await this.ctx.storage.put(storageKey, entry);
          if (evictedStorageKeys.length > 0) {
            await Promise.allSettled(evictedStorageKeys.map((k) => this.ctx.storage.delete(k)));
          }
          await this.ctx.storage.put(HISTORY_CACHE_LRU_KEY, this.historyCacheOrder.slice());
        }
      } catch {}
    });
  }

  async _resolveHistoryInDo({ id, range, liveItem = null, pricesItems = null, fallbackPayload = null, nowSec = nowS() }) {
    await this._ensureCacheVersionLoaded();
    const t = Number.isFinite(nowSec) ? Math.floor(nowSec) : nowS();
    const cacheKey = `${id}:${range}`;
    const ttlSec = getStorefrontHistoryTtlSec(range);

    // ۱. بررسی کش تازه‌سازی‌شدهٔ موجود در DO (جلوگیری از کار تکراری حتی بعد از خطا/انقضای کش دیگر Isolateها)
    const cachedEntry = await this._getHistoryCacheEntry(id, range);
    if (
      cachedEntry?.payload?.points?.length >= 2 &&
      isPayloadResolutionCurrent(id, range, cachedEntry.payload) &&
      Number(cachedEntry.at) > 0 &&
      t - Number(cachedEntry.at) < ttlSec
    ) {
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
      if (afterWait?.payload?.points?.length >= 2 && isPayloadResolutionCurrent(id, range, afterWait.payload)) {
        return { ok: true, cached: true, coalesced: true, payload: afterWait.payload };
      }
    } else if (existing && !isInFlightStateActive(existing)) {
      this.historyInFlight.delete(cacheKey);
    }

    const jobState = { startedAt: Date.now(), done: false, result: null };
    this.historyInFlight.set(cacheKey, jobState);
    try {
      const latestEntry = await this._getHistoryCacheEntry(id, range);
      if (
        latestEntry?.payload?.points?.length >= 2 &&
        isPayloadResolutionCurrent(id, range, latestEntry.payload) &&
        Number(latestEntry.at) > 0 &&
        t - Number(latestEntry.at) < ttlSec
      ) {
        const hitOut = { ok: true, cached: true, payload: latestEntry.payload };
        jobState.result = hitOut;
        jobState.done = true;
        return hitOut;
      }

      let prevValid = (latestEntry?.payload?.points?.length >= 2 && isPayloadResolutionCurrent(id, range, latestEntry.payload))
        ? latestEntry.payload
        : ((fallbackPayload?.points?.length >= 2 && isPayloadResolutionCurrent(id, range, fallbackPayload)) ? fallbackPayload : null);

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
          cacheVersion: this.cacheVersion,
          allowDbKv: false
        }).catch(() => false);
        const nextEntry = {
          at: t,
          sig,
          cacheVersion: this.cacheVersion,
          kvWrittenAt: wroteKv ? t : Number(latestEntry?.kvWrittenAt || 0),
          payload: resolved.payload
        };
        await this._putHistoryCacheEntry(id, range, nextEntry);
        const okOut = { ok: true, cacheVersion: this.cacheVersion, payload: resolved.payload };
        jobState.result = okOut;
        jobState.done = true;
        return okOut;
      }

      const errReason = resolved.reason || 'upstream_unavailable';
      this.historyFailState.set(cacheKey, { lastFailureAt: t, lastError: errReason });
      if (!prevValid) {
        try {
          const kvCached = await getSharedHistoryCacheKv(this.env, id, range);
          if (kvCached?.payload?.points?.length >= 2 && isPayloadResolutionCurrent(id, range, kvCached.payload)) {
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
      await this._ensureCacheVersionLoaded();
      let body = {};
      try {
        body = await req.json();
      } catch {}
      const requestedMin = Math.floor(Number(body?.minCacheVersion || 0));
      const nextCacheVersion = Math.max(this.cacheVersion + 1, requestedMin);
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
      this.historyLruLoaded = false;
      this._historyLruLoadPromise = null;
      this.historyInFlight.clear();
      this.historyFailState.clear();
      this.inFlightState = null;
      this.lastFailureAt = 0;
      const failedOps = [];
      let deletedCount = 0;
      let versionPersisted = true;
      try {
        await this._enqueueHistoryLruOp(async () => {
          this.historyCache.clear();
          this.historyCacheOrder = [];
          this.historyLruLoaded = false;
          this._historyLruLoadPromise = null;
        });
        if (this.ctx && this.ctx.storage) {
          const keysToDelete = new Set([
            KV_SNAPSHOT_KEY,
            SPARKS_SNAPSHOT_KEY,
            HISTORY_BUNDLE_KEY,
            'sparks:cooldowns:v1',
            'sparks:dirty:v1',
            'sparks:dirty:meta:v1',
            HISTORY_CACHE_LRU_KEY
          ]);
          for (const ck of oldOrder) {
            const sep = ck.indexOf(':');
            if (sep > 0) {
              keysToDelete.add(getSharedHistoryCacheKey(ck.slice(0, sep), ck.slice(sep + 1)));
            }
          }
          if (typeof this.ctx.storage.list === 'function') {
            try {
              const listed = await this.ctx.storage.list({ prefix: HISTORY_CACHE_PREFIX });
              if (listed && typeof listed.keys === 'function') {
                for (const k of listed.keys()) keysToDelete.add(k);
              }
            } catch (e) {
              failedOps.push({ op: 'list_hist_cache', error: e?.message || 'list_failed' });
            }
            try {
              const listedChunks = await this.ctx.storage.list({ prefix: HISTORY_BUNDLE_CHUNK_PREFIX });
              if (listedChunks && typeof listedChunks.keys === 'function') {
                for (const k of listedChunks.keys()) keysToDelete.add(k);
              }
            } catch (e) {
              failedOps.push({ op: 'list_bundle_chunks', error: e?.message || 'list_failed' });
            }
          }
          const keyList = Array.from(keysToDelete);
          const delResults = await Promise.allSettled(keyList.map((k) => this.ctx.storage.delete(k)));
          for (let i = 0; i < delResults.length; i++) {
            if (delResults[i].status === 'rejected') {
              failedOps.push({ op: 'delete', key: keyList[i], error: delResults[i].reason?.message || 'delete_failed' });
            } else {
              deletedCount++;
            }
          }
          try {
            await this.ctx.storage.put(CACHE_VERSION_KEY, { v: nextCacheVersion, updatedAt: now });
            this.cacheVersion = nextCacheVersion;
          } catch (e) {
            versionPersisted = false;
            failedOps.push({ op: 'put_cache_version', error: e?.message || 'put_failed' });
          }
        } else {
          this.cacheVersion = nextCacheVersion;
        }
      } catch (e) {
        versionPersisted = false;
        failedOps.push({ op: 'clear_storage', error: e?.message || 'clear_failed' });
      }
      if (!versionPersisted || failedOps.length > 0) {
        return json(
          {
            ok: false,
            partialFailure: true,
            cacheVersion: this.cacheVersion,
            deletedCount,
            failedCount: failedOps.length,
            errors: failedOps
          },
          500
        );
      }
      return json({ ok: true, cacheVersion: this.cacheVersion, deletedCount });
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

    if (url.pathname === '/sparks-dirty-clear' && req.method === 'POST') {
      await this._ensureSparksLoaded();
      let body = {};
      try {
        body = await req.json();
      } catch {}
      const fromCron = Boolean(body && body.fromCron === true);
      const source = typeof body?.source === 'string' ? body.source : fromCron ? 'cron' : '';
      if (!(fromCron || source === 'cron' || source === 'admin')) {
        return json({ ok: false, blocked: true, error: 'server_scheduled_only' }, 403);
      }
      const clearArg =
        body.clearDirtyTokens && typeof body.clearDirtyTokens === 'object' && !Array.isArray(body.clearDirtyTokens)
          ? body.clearDirtyTokens
          : Array.isArray(body.clearDirtyIds)
            ? body.clearDirtyIds
            : null;
      const result = await this._applyClearDirtyTokens(clearArg);
      if (!result.ok) {
        return json(result, 500);
      }
      return json(result);
    }

    if (url.pathname === '/sparks') {
      await Promise.all([this._ensureSparksLoaded(), this._ensureCacheVersionLoaded()]);
      if (req.method === 'GET') {
        return json({
          ok: true,
          cacheVersion: this.cacheVersion,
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
      await Promise.all([this._ensureHistoryBundleLoaded(), this._ensureCacheVersionLoaded()]);
      if (req.method === 'GET') {
        return json({
          ok: true,
          cacheVersion: this.cacheVersion,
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
      if (!/^[a-z0-9_]{1,64}$/.test(id) || !Object.hasOwn(RANGES, range)) {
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

    await Promise.all([this._ensureLoaded(), this._ensureCacheVersionLoaded()]);

    if (url.pathname === '/snapshot' && req.method === 'GET') {
      return json({
        ok: true,
        cacheVersion: this.cacheVersion,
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
