// Preview public read-only API routes: health, auth config, prices, sparks, history, crypto icons, broadcast
import type express from 'express';
import {
  DOMESTIC_META,
  IRAN_MARKET_MAP,
  NERKH,
  DOMESTIC_EXTRA,
  ALL_DOMESTIC_IDS,
  KV_SNAPSHOT_VERSION,
  CHART_RANGES as RANGES_MAP,
  isTehranMarketOpen,
  isPriceItemStale,
  setBoundedMapEntry
} from '../../shared/market/index.js';
import { getAdminSecret } from '../../shared/security/index.js';
import { CRYPTO_ICONS } from '../../shared/icons/index.js';
import {
  normalizeHistorySourceTag,
  isLivePointCompatibleWithChart,
  buildHistoryMetadata,
  validateHistoryPoints,
  hasSufficientRangeCoverage,
  appendCompatibleUsdtLiveTail,
  resolveExchangeCryptoHistory,
  getStorefrontHistoryTtlSec,
  isPayloadResolutionCurrent,
  resolveAssetDayAverage
} from '../../shared/history/index.js';
import { SPARKS_SNAPSHOT_VERSION, normalizeSparksSnapshotMeta } from '../../shared/sparks/index.js';
import { getClientIp, checkRateLimit } from '../middleware/security.ts';
import { getResolvedPrimaryAdminEmail } from '../auth/sessions.ts';
import { archiveHistory, wallexHistory } from '../market/history.ts';
import { getDynamicCryptoIcons } from '../services/icons.ts';
import { getPreviewCatalogEnv } from '../services/catalog-store.ts';
import type { PreviewContext } from '../types.ts';

export function registerPublicRoutes(app: express.Express, ctx: PreviewContext) {
  app.get('/api/health', (_req, res) => {
    const now = Math.floor(Date.now() / 1000);
    res.json({ ok: true, time: now });
  });

  app.get('/api/auth/config', (_req, res) => {
    res.json({
      ok: true,
      google: false,
      canClaimPrimaryAdmin: Boolean(!getResolvedPrimaryAdminEmail(ctx) && getAdminSecret(ctx.config.env))
    });
  });

  // مسیر کاملاً فقط‌خواندنی؛ هیچ درخواست کاربری باعث دریافت قیمت از منابع خارجی نمی‌شود
  app.get('/api/prices', (req, res) => {
    if (!checkRateLimit(ctx, 'prices_get:' + getClientIp(req), 120, 60)) {
      return res.status(429).json({ error: 'تعداد درخواست‌ها بیش از حد مجاز است. کمی صبر کنید.' });
    }
    const bypassLocalCache = req.query.refresh === '1';
    const t = Math.floor(Date.now() / 1000);
    const staleLimit = ctx.config.snapshotStaleSec;
    const marketOpen = isTehranMarketOpen(t);
    const items: Record<string, any> = {};
    const rawCheckedAt = Number(ctx.cachedPrices.checkedAt || ctx.cachedPrices.updatedAt || 0);
    for (const [id, i] of Object.entries(ctx.cachedPrices.items || {})) {
      const item: any = i;
      if (!item || !(Number(item.price) > 0)) continue;
      const sourceTimestamp = Number(item.sourceTimestamp) > 0 ? Number(item.sourceTimestamp) : null;
      const receivedAt =
        Number(item.receivedAt) > 0 ? Number(item.receivedAt) : Number(item.t) > 0 ? Number(item.t) : rawCheckedAt;
      const effectiveUpdatedAt = sourceTimestamp || (Number(item.t) > 0 ? Number(item.t) : receivedAt);
      items[id] = {
        price: item.price,
        change: item.change,
        updatedAt: effectiveUpdatedAt,
        sourceTimestamp,
        receivedAt,
        checkedAt: Number(item.checkedAt) > 0 ? Number(item.checkedAt) : rawCheckedAt,
        stale: isPriceItemStale(item, id, t),
        estimated: false,
        currency: item.unit || 'UNKNOWN',
        ...(item.displayUnit ? { displayUnit: item.displayUnit } : {}),
        ...(item.specUnitFa ? { specUnitFa: item.specUnitFa } : {}),
        ...(Number.isFinite(item.unitSize) && item.unitSize !== 1 ? { unitSize: item.unitSize } : {}),
        ...(item.icon ? { icon: item.icon } : {}),
        source: item.src || item.source || null,
        priceType: item.priceType || 'last',
        ...(item.method ? { method: item.method } : {}),
        ...(item.fallbackReason ? { fallbackReason: item.fallbackReason } : {}),
        ...(Number.isFinite(item.lastValidTablooAt) && item.lastValidTablooAt > 0 ? { lastValidTablooAt: item.lastValidTablooAt } : {}),
        ...(Number.isFinite(item.lastSwitchAt) && item.lastSwitchAt > 0 ? { lastSwitchAt: item.lastSwitchAt } : {}),
        ...(item.switchReason ? { switchReason: item.switchReason } : {}),
        ...(Number.isFinite(item.spreadPct) ? { spreadPct: item.spreadPct } : {}),
        ...(Number.isFinite(item.sourcesCount) ? { sourcesCount: item.sourcesCount } : {}),
        ...(Number.isFinite(item.dayHigh) && item.dayHigh > 0 ? { dayHigh: item.dayHigh } : {}),
        ...(Number.isFinite(item.dayLow) && item.dayLow > 0 ? { dayLow: item.dayLow } : {}),
        ...(Number.isFinite(item.dayOpen) && item.dayOpen > 0 ? { dayOpen: item.dayOpen } : {}),
        ...(Number.isFinite(item.prevClose) && item.prevClose > 0 ? { prevClose: item.prevClose } : {}),
        ...(item.bubble && Number.isFinite(Number(item.bubble.value)) ? { bubble: item.bubble } : {}),
        ...(item.crypto
          ? { kind: 'crypto', name: item.name, symbol: item.sym, volume: item.vol || 0, pair: item.pair }
          : item.kind === 'domestic'
            ? { kind: 'domestic', name: item.name, symbol: item.sym, cat: item.cat, marketOpen }
            : {})
      };
    }

    const itemCount = Object.keys(items).length;
    const checkedAt = itemCount > 0 ? rawCheckedAt : 0;
    const updatedAt = itemCount > 0 ? Number(ctx.cachedPrices.updatedAt || 0) : 0;
    const ageSec = itemCount > 0 && checkedAt > 0 ? Math.max(0, t - checkedAt) : null;
    const snapshotStatus =
      itemCount === 0 ? 'empty' : ageSec === null || ageSec > staleLimit ? 'stale' : 'fresh';
    const stale = snapshotStatus !== 'fresh';
    const unavailable = itemCount === 0;
    const snapshotSeq = itemCount > 0 ? Math.max(1, Number(ctx.cachedPrices.snapshotSeq) || 1) : 0;
    const snapshotId = itemCount > 0 ? ctx.cachedPrices.snapshotId || `snap_${checkedAt}_${snapshotSeq}` : null;

    res.setHeader('X-Darayi-Snapshot-Id', String(snapshotId || 'none'));
    res.setHeader('X-Darayi-Snapshot-Seq', String(snapshotSeq));
    res.setHeader('X-Darayi-Snapshot-At', String(checkedAt));
    res.setHeader('X-Darayi-Snapshot-Status', snapshotStatus);

    if (bypassLocalCache || stale || unavailable) {
      res.setHeader('Cache-Control', 'no-store, no-cache, private, must-revalidate');
      res.setHeader('CDN-Cache-Control', 'no-store');
    } else {
      const remainingTtl = Math.max(1, Math.min(15, staleLimit - (ageSec || 0)));
      res.setHeader(
        'Cache-Control',
        `public, max-age=${remainingTtl}, s-maxage=${remainingTtl}, stale-while-revalidate=5`
      );
      res.setHeader('CDN-Cache-Control', `public, max-age=${remainingTtl}, stale-while-revalidate=5`);
      res.setHeader('Cloudflare-CDN-Cache-Control', `public, max-age=${remainingTtl}, stale-while-revalidate=5`);
      res.setHeader('Vary', 'Accept-Encoding');
    }
    res.json({
      ok: true,
      version: KV_SNAPSHOT_VERSION,
      snapshotId,
      snapshotSeq,
      updatedAt,
      checkedAt,
      ageSec,
      stale,
      staleAfterSec: staleLimit,
      snapshotStatus,
      unavailable,
      ...(unavailable ? { reason: 'no_snapshot_yet' } : {}),
      source: 'server-snapshot',
      marketOpen,
      sparksSnapshotId: ctx.cachedSparks?.snapshotId || null,
      sparksUpdatedAt: Number(ctx.cachedSparks?.updatedAt || ctx.cachedSparks?.checkedAt || 0),
      items,
      feeds: ctx.cachedPrices.feeds || {}
    });
  });

  // مسیر کاملاً فقط‌خواندنی برای دریافت یک‌جای تمام نمودارهای کوچک پیش‌ساخته‌شده روی سرور (بدون درخواست به صرافی‌ها)
  app.get('/api/sparks', (req, res) => {
    if (!checkRateLimit(ctx, 'sparks_get:' + getClientIp(req), 120, 60)) {
      return res.status(429).json({ error: 'تعداد درخواست‌ها بیش از حد مجاز است.' });
    }
    const bypassLocalCache = req.query.refresh === '1';
    const ifNoneMatch = String(req.headers['if-none-match'] || '').replace(/^W\//i, '').trim();
    const t = Math.floor(Date.now() / 1000);
    const staleLimit = ctx.config.snapshotStaleSec;
    const normalized = normalizeSparksSnapshotMeta(ctx.cachedSparks);
    const count = Object.keys(normalized.sparks || {}).length;
    const itemsMap: Record<string, any> = (ctx.cachedPrices?.items as Record<string, any>) || {};
    const sparksMap: Record<string, any> = (normalized.sparks as Record<string, any>) || {};
    const pricedCount = Object.values(itemsMap).filter((it) => it && Number(it.price) > 0).length;
    const missingDomestic = ALL_DOMESTIC_IDS.some((did) => {
      const it = itemsMap[did];
      return it && Number(it.price) > 0 && !(sparksMap[did]?.p?.length >= 2);
    });
    const incomplete =
      count > 0 &&
      (Boolean(ctx.isWarmingSparks) ||
        missingDomestic ||
        (pricedCount > 0 && count < pricedCount - Math.max(5, Math.floor(pricedCount * 0.05))));
    const checkedAt = count > 0 ? normalized.checkedAt : 0;
    const updatedAt = count > 0 ? normalized.updatedAt : 0;
    const ageSec = count > 0 && checkedAt > 0 ? Math.max(0, t - checkedAt) : null;
    const snapshotStatus =
      count === 0 ? 'empty' : ageSec === null || ageSec > staleLimit ? 'stale' : 'fresh';
    const stale = snapshotStatus !== 'fresh';
    const unavailable = count === 0;
    const etag = normalized.snapshotId ? `"${normalized.snapshotId}"` : '"sparks-empty"';

    res.setHeader('ETag', etag);
    res.setHeader('X-Darayi-Sparks-Id', String(normalized.snapshotId || 'none'));
    res.setHeader('X-Darayi-Sparks-Seq', String(normalized.snapshotSeq || 0));
    res.setHeader('X-Darayi-Sparks-At', String(checkedAt));
    res.setHeader('X-Darayi-Sparks-Status', snapshotStatus);

    if (bypassLocalCache || stale || unavailable || incomplete) {
      res.setHeader('Cache-Control', 'no-store, no-cache, private, must-revalidate');
      res.setHeader('CDN-Cache-Control', 'no-store');
    } else {
      const remainingTtl = Math.max(1, Math.min(60, staleLimit - (ageSec || 0)));
      res.setHeader(
        'Cache-Control',
        `public, max-age=${remainingTtl}, s-maxage=${remainingTtl}, stale-while-revalidate=30`
      );
      res.setHeader('CDN-Cache-Control', `public, max-age=${remainingTtl}, stale-while-revalidate=30`);
      res.setHeader('Cloudflare-CDN-Cache-Control', `public, max-age=${remainingTtl}, stale-while-revalidate=30`);
      res.setHeader('Vary', 'Accept-Encoding');
    }

    if (ifNoneMatch && normalized.snapshotId && ifNoneMatch === etag) {
      return res.status(304).end();
    }

    res.json({
      ok: true,
      version: SPARKS_SNAPSHOT_VERSION,
      snapshotId: normalized.snapshotId,
      snapshotSeq: normalized.snapshotSeq,
      updatedAt,
      checkedAt,
      ageSec,
      stale,
      staleAfterSec: staleLimit,
      snapshotStatus,
      unavailable,
      incomplete,
      ...(pricedCount > 0 ? { expectedCount: pricedCount } : {}),
      ...(unavailable ? { reason: 'no_sparks_snapshot_yet' } : {}),
      source: 'server-sparks-snapshot',
      count,
      sparks: normalized.sparks
    });
  });

  // Fast klines & historical archive (Real verified data only — zero synthetic charts)
  app.get('/api/history', async (req, res) => {
    if (!checkRateLimit(ctx, 'hist:' + getClientIp(req), 450, 60)) {
      return res.status(429).json({ error: 'تعداد درخواست‌های نمودار بیش از حد مجاز است.' });
    }
    const id = String(req.query.id || '');
    const range = String(req.query.range || '1D');
    if (!/^[a-z0-9_]{1,64}$/.test(id) || !Object.prototype.hasOwnProperty.call(RANGES_MAP, range)) {
      return res.status(400).json({ error: 'پارامتر نامعتبر است.' });
    }
    const cacheKey = `${id}:${range}`;
    const now = Math.floor(Date.now() / 1000);
    const ttlSec = getStorefrontHistoryTtlSec(range);
    const swrSec = Math.min(ttlSec, 600);
    res.setHeader('Cache-Control', `public, max-age=${ttlSec}, stale-while-revalidate=${swrSec}`);
    const item = ctx.cachedPrices.items?.[id];
    const isDomesticAsset =
      id !== 'usdt' &&
      (Boolean((NERKH as Record<string, any>)[id]) ||
        Boolean((DOMESTIC_EXTRA as Record<string, any>)[id]) ||
        Boolean((IRAN_MARKET_MAP as Record<string, any>)[id]) ||
        Boolean((DOMESTIC_META as Record<string, any>)[id]) ||
        item?.kind === 'domestic');
    const isGlobalGoldFallbackId = id === 'paxg' || id === 'xaut';
    if (Object.keys(ctx.cachedPrices.items || {}).length > 0 && !item && id !== 'usdt' && !isDomesticAsset && !ctx.assets[id] && !isGlobalGoldFallbackId) {
      res.setHeader('Cache-Control', 'public, max-age=60');
      return res.json({ id, range, currency: 'USDT', points: [], unavailable: true, reason: 'unknown_asset' });
    }

    // Serve canonical 1D history directly from precomputed server sparks snapshot (100% parity with sparklines, 0 upstream calls)
    if (range === '1D') {
      const sparkEntry = (ctx.cachedSparks?.sparks as Record<string, any> | undefined)?.[id];
      const sparksAt = Number(ctx.cachedSparks?.checkedAt || ctx.cachedSparks?.updatedAt || 0);
      const sparkFreshLimit = Math.max(ttlSec, ctx.config.snapshotStaleSec);
      const sparkFirstTs = Number(sparkEntry?.p?.[0]?.[0] || 0);
      const usdtSparkMissingLeft = id === 'usdt' && sparkFirstTs > now - 86400 + 10800;
      if (
        sparkEntry &&
        (sparkEntry.r || '1D') === '1D' &&
        Array.isArray(sparkEntry.p) &&
        sparkEntry.p.length >= 2 &&
        !usdtSparkMissingLeft &&
        sparksAt > 0 &&
        now - sparksAt < sparkFreshLimit
      ) {
        const isDom = isDomesticAsset;
        const meta = buildHistoryMetadata({
          id,
          range: '1D',
          source: sparkEntry.s || 'server-sparks-snapshot',
          chartSource: sparkEntry.u || sparkEntry.s || null,
          points: sparkEntry.p,
          liveItem: item || null,
          nowSec: now,
          isDomestic: isDom
        });
        const payload = {
          id,
          range: '1D',
          currency: (id === 'usdt' || isDom) ? (item?.unit || 'IRT') : 'USDT',
          ...meta,
          points: sparkEntry.p
        };
        setBoundedMapEntry(ctx.historyMemCache, cacheKey, { at: sparksAt, data: payload }, 400);
        return res.json(payload);
      }
    }

    const mem = ctx.historyMemCache.get(cacheKey);
    if (mem && now - mem.at < ttlSec && mem.data?.points?.length >= 2 && isPayloadResolutionCurrent(id, range, mem.data)) {
      return res.json(mem.data);
    }

    const liveRefTs = item
      ? Number(item.sourceTimestamp) > 1500000000
        ? Math.floor(Number(item.sourceTimestamp))
        : Number(item.t) > 1500000000
          ? Math.floor(Number(item.t))
          : 0
      : 0;

    // 1. Crypto & Tether history
    if (item?.crypto || !isDomesticAsset) {
      if (id === 'usdt') {
        const refP = item && !isPriceItemStale(item, 'usdt', now) ? item.price || 0 : 0;
        let pts = await wallexHistory(ctx, 'USDTTMN', range, refP);
        let srcUsed = 'wallex';
        let archChartSource: string | null = null;
        if (pts.length < 2) {
          const archRes = await archiveHistory(ctx, 'usdt', range, item);
          pts = validateHistoryPoints(archRes.points, range, now, true, refP, false, liveRefTs);
          srcUsed = archRes.source || (range === '1H' || range === '1D' ? 'd1_intraday' : 'archive');
          archChartSource = archRes.chartSource || null;
        }
        if (pts.length >= 2) {
          if (!hasSufficientRangeCoverage(pts, range)) {
            return res.json({ id, range, currency: 'IRT', points: [], unavailable: true, reason: 'insufficient_range_history' });
          }
          const usdtChartSource =
            srcUsed === 'wallex' || srcUsed === 'wallex_cache'
              ? 'wallex'
              : normalizeHistorySourceTag(archChartSource || srcUsed) || null;
          pts = appendCompatibleUsdtLiveTail(pts, {
            chartSource: usdtChartSource,
            liveItem: item,
            refPrice: refP,
            liveRefTs,
            nowSec: now,
            compatibilityCheck: isLivePointCompatibleWithChart
          });
          const meta = buildHistoryMetadata({
            id,
            range,
            source: srcUsed,
            chartSource: usdtChartSource,
            points: pts,
            liveItem: item,
            nowSec: now,
            isDomestic: true
          });
          const payload = { id, range, currency: 'IRT', ...meta, points: pts };
          setBoundedMapEntry(ctx.historyMemCache, cacheKey, { at: now, data: payload }, 400);
          return res.json(payload);
        }
        return res.json({ id, range, currency: 'IRT', points: [], unavailable: true, reason: 'insufficient_real_points' });
      }

      let hit = await resolveExchangeCryptoHistory({
        id,
        range,
        liveItem: item,
        sources: ctx.exchangeSources,
        nowSec: now,
        liveRefTs
      });
      if (!hit && (id === 'xau' || id === 'tb_xau_usd')) {
        for (const goldProxySym of ['PAXG', 'XAUT']) {
          hit = await resolveExchangeCryptoHistory({
            id: goldProxySym.toLowerCase(),
            range,
            liveItem: { sym: goldProxySym, src: 'binance', pair: `${goldProxySym}USDT` } as any,
            sources: ctx.exchangeSources,
            nowSec: now,
            liveRefTs: 0
          });
          if (hit) break;
        }
      }
      if (hit) {
        const meta = buildHistoryMetadata({
          id,
          range,
          source: hit.name,
          chartSource: hit.name,
          points: hit.points,
          liveItem: item,
          nowSec: now,
          isDomestic: false
        });
        const payload = { id, range, currency: 'USDT', ...meta, points: hit.points };
        setBoundedMapEntry(ctx.historyMemCache, cacheKey, { at: now, data: payload }, 400);
        return res.json(payload);
      }
      return res.json({ id, range, currency: 'USDT', points: [], unavailable: true, reason: 'exchange_klines_unavailable' });
    }

    // 2. Domestic history (zero synthetic points, strict range bounds)
    try {
      const curPrice = item && !isPriceItemStale(item, id, now) ? item.price || 0 : 0;
      const isIntraday = range === '1H' || range === '1D';
      const archRes = await archiveHistory(ctx, id, range, item);
      const points = validateHistoryPoints(archRes.points, range, now, true, curPrice, false, liveRefTs);
      if (points.length < 2) {
        return res.json({
          id,
          range,
          currency: item?.unit || 'IRT',
          points: [],
          unavailable: true,
          reason: isIntraday ? 'insufficient_intraday_history' : 'archive_unavailable'
        });
      }
      if (!hasSufficientRangeCoverage(points, range)) {
        return res.json({
          id,
          range,
          currency: item?.unit || 'IRT',
          points: [],
          unavailable: true,
          reason: 'insufficient_range_history'
        });
      }

      const srcUsed = archRes.source || (isIntraday ? 'd1_intraday' : 'archive');
      const meta = buildHistoryMetadata({
        id,
        range,
        source: srcUsed,
        chartSource: archRes.chartSource || null,
        points,
        liveItem: item,
        nowSec: now,
        isDomestic: true
      });
      const payload = {
        id,
        range,
        currency: item?.unit || 'IRT',
        ...meta,
        points
      };
      setBoundedMapEntry(ctx.historyMemCache, cacheKey, { at: now, data: payload }, 400);
      return res.json(payload);
    } catch {
      return res.json({ id, range, currency: item?.unit || 'IRT', points: [], unavailable: true });
    }
  });

  app.get('/api/history/day-average', async (req, res) => {
    if (!checkRateLimit(ctx, 'histday:' + getClientIp(req), 240, 60)) {
      return res.status(429).json({ ok: false, found: false, error: 'تعداد درخواست‌ها بیش از حد مجاز است.' });
    }
    const id = String(req.query.id || '').trim();
    const date = String(req.query.date || '').trim();
    if (!/^[a-z0-9_]{1,64}$/.test(id) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ ok: false, found: false, error: 'پارامتر نامعتبر است.' });
    }
    const now = Math.floor(Date.now() / 1000);
    const item = ctx.cachedPrices.items?.[id] || null;
    const isDomesticAsset =
      id !== 'usdt' &&
      (Boolean((NERKH as Record<string, any>)[id]) ||
        Boolean((DOMESTIC_EXTRA as Record<string, any>)[id]) ||
        Boolean((IRAN_MARKET_MAP as Record<string, any>)[id]) ||
        Boolean((DOMESTIC_META as Record<string, any>)[id]) ||
        item?.kind === 'domestic');
    const isCrypto = Boolean(item?.crypto) && id !== 'usdt';
    const defaultCurrency = isCrypto ? 'USDT' : (item?.unit === 'USDT' ? 'USDT' : 'IRT');
    let catalogDb: any = null;
    try {
      const catEnv = await getPreviewCatalogEnv(ctx);
      catalogDb = catEnv?.DB || null;
    } catch {}

    const archiveFetcher = async (aid: string, range: string) => {
      const live = ctx.cachedPrices.items?.[aid] || null;
      const liveRefTs = live
        ? Number(live.sourceTimestamp) > 1500000000
          ? Math.floor(Number(live.sourceTimestamp))
          : Number(live.t) > 1500000000
            ? Math.floor(Number(live.t))
            : 0
        : 0;
      if (aid === 'usdt') {
        const refP = live && !isPriceItemStale(live, 'usdt', now) ? live.price || 0 : 0;
        const pts = await wallexHistory(ctx, 'USDTTMN', range, refP);
        if (pts.length >= 2) return { points: pts, currency: 'IRT', source: 'wallex' };
        const archRes = await archiveHistory(ctx, 'usdt', range, live);
        return archRes?.points?.length ? { points: archRes.points, currency: 'IRT', source: archRes.source || 'archive' } : null;
      }
      if (live?.crypto || (aid !== id ? false : !isDomesticAsset)) {
        const hit = await resolveExchangeCryptoHistory({
          id: aid,
          range,
          liveItem: live,
          sources: ctx.exchangeSources,
          nowSec: now,
          liveRefTs
        });
        return hit?.points?.length ? { points: hit.points, currency: 'USDT', source: hit.name || 'exchange' } : null;
      }
      const archRes = await archiveHistory(ctx, aid, range, live);
      return archRes?.points?.length ? { points: archRes.points, currency: live?.unit || 'IRT', source: archRes.source || 'archive' } : null;
    };

    const result: Record<string, any> = await resolveAssetDayAverage({
      db: catalogDb,
      assetId: id,
      dateIso: date,
      nowSec: now,
      defaultCurrency,
      archiveFetcher
    });
    if (result.ok && result.found && result.currency === 'USDT' && id !== 'usd') {
      const usdAvg = await resolveAssetDayAverage({
        db: catalogDb,
        assetId: 'usd',
        dateIso: date,
        nowSec: now,
        defaultCurrency: 'IRT',
        archiveFetcher: async (aid: string, range: string) => {
          const archRes = await archiveHistory(ctx, aid, range, ctx.cachedPrices.items?.[aid] || null);
          return archRes?.points?.length ? { points: archRes.points, currency: 'IRT', source: archRes.source || 'archive' } : null;
        }
      }).catch(() => null);
      if (usdAvg?.ok && usdAvg.found && Number(usdAvg.avgPrice) > 0) {
        result.usdRateOnDate = Number(usdAvg.avgPrice);
      }
    }
    const maxAge = result.found ? 3600 : 300;
    res.setHeader('Cache-Control', `public, max-age=${maxAge}`);
    return res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/crypto-icons', async (_req, res) => {
    try {
      const icons = await getDynamicCryptoIcons(ctx);
      const maxAge = Object.keys(icons).length >= 300 ? 43200 : 60;
      res.setHeader('Cache-Control', `public, max-age=${maxAge}`);
      res.json({ ok: true, icons });
    } catch {
      res.setHeader('Cache-Control', 'public, max-age=60');
      res.json({ ok: true, icons: CRYPTO_ICONS });
    }
  });

  app.get('/api/broadcast', (_req, res) => {
    res.json({ message: ctx.broadcastMessage });
  });
}
