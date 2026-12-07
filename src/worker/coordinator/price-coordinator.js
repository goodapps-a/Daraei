// Cloudflare Durable Object: PriceCoordinator — single source of truth for canonical snapshots and sparks
import { KV_SNAPSHOT_KEY } from '../../shared/market/index.js';
import {
  SPARKS_SNAPSHOT_KEY,
  emptySparksSnapshot,
  normalizeSparksSnapshotMeta
} from '../../shared/sparks/index.js';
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
import { refreshPricesLocal } from '../market/refresh.js';

export class PriceCoordinator {
  constructor(state, env) {
    this.ctx = state;
    this.env = env;
    this.snapshot = null;
    this.loaded = false;
    this.sparksSnapshot = null;
    this.sparksLoaded = false;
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
        const stored = await this.ctx.storage.get(SPARKS_SNAPSHOT_KEY);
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

  async _persistSparksSnapshot(nextSnap) {
    const normalized = normalizeSparksSnapshotMeta(nextSnap);
    if (!normalized.sparks || !Object.keys(normalized.sparks).length) return;
    this.sparksSnapshot = normalized;
    this.sparksLoaded = true;
    try {
      if (this.ctx && this.ctx.storage) {
        await this.ctx.storage.put(SPARKS_SNAPSHOT_KEY, normalized);
      }
    } catch (e) {
      console.error('PriceCoordinator sparks put error:', e?.message);
    }
  }

  async fetch(req) {
    const url = new URL(req.url);
    const now = nowS();

    if (url.pathname === '/clear' && req.method === 'POST') {
      this.snapshot = null;
      this.loaded = false;
      this.sparksSnapshot = null;
      this.sparksLoaded = false;
      this.inFlightState = null;
      this.lastFailureAt = 0;
      try {
        if (this.ctx && this.ctx.storage) {
          await Promise.allSettled([
            this.ctx.storage.delete(KV_SNAPSHOT_KEY),
            this.ctx.storage.delete(SPARKS_SNAPSHOT_KEY)
          ]);
        }
      } catch {}
      return json({ ok: true });
    }

    if (url.pathname === '/sparks') {
      await this._ensureSparksLoaded();
      if (req.method === 'GET') {
        return json({
          ok: true,
          snapshot: this.sparksSnapshot ? normalizeSparksSnapshotMeta(this.sparksSnapshot) : emptySparksSnapshot()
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
          await this._persistSparksSnapshot(body.snapshot);
        }
        return json({
          ok: true,
          snapshot: this.sparksSnapshot ? normalizeSparksSnapshotMeta(this.sparksSnapshot) : emptySparksSnapshot()
        });
      }
      return json({ error: 'Not found' }, 404);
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
