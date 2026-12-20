// مسیرهای پنل مدیریت Preview برای کاتالوگ دارایی‌ها، ۷ دسته‌بندی، مدیریت مرکزی APIها و تاریخچه Tabloo
import type express from 'express';
import {
  HttpError,
  listApiSources,
  createApiSource,
  updateApiSource,
  toggleApiSource,
  moveApiSourcePriority,
  deleteApiSource,
  testApiSourceConnection,
  listCategoriesWithCounts,
  listCatalogAssets,
  updateCatalogAsset,
  upsertAssetMapping,
  removeAssetMapping,
  bulkAssignAssetSource,
  bulkSetAssetsPublic,
  annotateSourcesWithPool,
  getCatalogSummary,
  syncTablooCatalogAndPrices,
  getImportStatusSummary,
  startOrResumeTablooImport,
  pauseTablooImport,
  retryFailedTablooImport
} from '../../shared/catalog/service.js';
import { getPreviewCatalogEnv } from '../services/catalog-store.ts';
import type { PreviewContext } from '../types.ts';

function buildLiveEngineStatus(ctx: PreviewContext) {
  const feeds = ctx.cachedPrices?.feeds || {};
  const tetherWs = ctx.tetherWsMonitor?.getStatus?.() || feeds.tetherWs || null;
  const tetherFeed = feeds.tether || null;
  const domesticFeed = feeds.domestic || null;
  const cryptoFeed = feeds.crypto || null;
  return {
    tetherWs: tetherWs || {
      mode: 'persistent_monitor',
      state: 'idle',
      connected: false,
      lastPrice: null,
      lastTickAt: null,
      reconnectCount: 0,
      effectiveSource: tetherFeed?.source || null,
      usedFallback: Boolean(tetherFeed?.usedFallback),
      fallbackReason: tetherFeed?.fallbackReason || null
    },
    tether: tetherFeed,
    domestic: domesticFeed,
    cryptoEngine: {
      ok: Boolean(cryptoFeed?.ok),
      source: cryptoFeed?.source || null,
      count: Number(cryptoFeed?.count || 0),
      checkedAt: Number(cryptoFeed?.checkedAt || 0),
      error: cryptoFeed?.error || null,
      independentFromTabloo: true
    }
  };
}

function sendError(res: express.Response, err: unknown) {
  if (err instanceof HttpError) {
    return res.status(err.status).json({ ok: false, error: err.message });
  }
  const e = err as { status?: number; message?: string };
  const status = typeof e?.status === 'number' && e.status >= 400 && e.status < 600 ? e.status : 500;
  return res.status(status).json({ ok: false, error: e?.message || 'خطای داخلی سرور.' });
}

export function registerAdminCatalogRoutes(app: express.Express, ctx: PreviewContext) {
  app.get('/api/admin/catalog/summary', async (_req, res) => {
    try {
      const env = await getPreviewCatalogEnv(ctx);
      const summary = await getCatalogSummary(env);
      res.json({ ok: true, localPreview: true, ...summary, liveStatus: buildLiveEngineStatus(ctx) });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/admin/categories', async (_req, res) => {
    try {
      const env = await getPreviewCatalogEnv(ctx);
      const categories = await listCategoriesWithCounts(env);
      res.json({ ok: true, categories });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/admin/sources', async (_req, res) => {
    try {
      const env = await getPreviewCatalogEnv(ctx);
      const [sources, summary] = await Promise.all([listApiSources(env), getCatalogSummary(env)]);
      res.json({
        ok: true,
        sources: annotateSourcesWithPool(sources),
        adapters: summary.adapters,
        summary,
        liveStatus: buildLiveEngineStatus(ctx)
      });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/admin/sources', async (req, res) => {
    try {
      const env = await getPreviewCatalogEnv(ctx);
      const source = await createApiSource(env, req.body || {});
      const sources = await listApiSources(env);
      res.status(201).json({ ok: true, source, sources });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/admin/sources/:id/toggle', async (req, res) => {
    try {
      const env = await getPreviewCatalogEnv(ctx);
      const source = await toggleApiSource(env, decodeURIComponent(req.params.id));
      const sources = await listApiSources(env);
      res.json({ ok: true, source, sources });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/admin/sources/:id/test', async (req, res) => {
    try {
      const env = await getPreviewCatalogEnv(ctx);
      const result = await testApiSourceConnection(env, decodeURIComponent(req.params.id));
      const sources = await listApiSources(env);
      res.json({ ...result, sources });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/admin/sources/:id/move-up', async (req, res) => {
    try {
      const env = await getPreviewCatalogEnv(ctx);
      const sources = await moveApiSourcePriority(env, decodeURIComponent(req.params.id), 'up');
      res.json({ ok: true, sources });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/admin/sources/:id/move-down', async (req, res) => {
    try {
      const env = await getPreviewCatalogEnv(ctx);
      const sources = await moveApiSourcePriority(env, decodeURIComponent(req.params.id), 'down');
      res.json({ ok: true, sources });
    } catch (err) {
      sendError(res, err);
    }
  });

  const handleUpdateSource: express.RequestHandler = async (req, res) => {
    try {
      const env = await getPreviewCatalogEnv(ctx);
      const source = await updateApiSource(env, decodeURIComponent(req.params.id), req.body || {});
      const sources = await listApiSources(env);
      res.json({ ok: true, source, sources });
    } catch (err) {
      sendError(res, err);
    }
  };
  app.put('/api/admin/sources/:id', handleUpdateSource);
  app.patch('/api/admin/sources/:id', handleUpdateSource);

  app.delete('/api/admin/sources/:id', async (req, res) => {
    try {
      const env = await getPreviewCatalogEnv(ctx);
      const result = await deleteApiSource(env, decodeURIComponent(req.params.id));
      const sources = await listApiSources(env);
      res.json({ ...result, sources });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/admin/catalog/assets', async (req, res) => {
    try {
      const env = await getPreviewCatalogEnv(ctx);
      const result = await listCatalogAssets(env, {
        categoryId: String(req.query.categoryId || 'all'),
        search: String(req.query.search || ''),
        status: String(req.query.status || ''),
        needsReview: String(req.query.needsReview || ''),
        isPublic: req.query.isPublic !== undefined ? String(req.query.isPublic) : undefined,
        limit: req.query.limit || 50,
        offset: req.query.offset || 0
      });
      res.json(result);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/admin/catalog/assets/bulk-visibility', async (req, res) => {
    try {
      const env = await getPreviewCatalogEnv(ctx);
      const result = await bulkSetAssetsPublic(env, {
        assetIds: req.body?.assetIds,
        categoryId: req.body?.categoryId || null,
        search: req.body?.search || '',
        status: req.body?.status || '',
        isPublic: Boolean(req.body?.isPublic)
      });
      ctx.lastFetchTime = 0;
      if (ctx.cachedPrices) ctx.cachedPrices.checkedAt = 0;
      res.json(result);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/admin/catalog/bulk-map', async (req, res) => {
    try {
      const env = await getPreviewCatalogEnv(ctx);
      const result = await bulkAssignAssetSource(env, {
        assetIds: req.body?.assetIds,
        apiSourceId: req.body?.apiSourceId,
        isPrimary: Boolean(req.body?.isPrimary)
      });
      res.json(result);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/admin/catalog/sync-tabloo', async (req, res) => {
    try {
      const env = await getPreviewCatalogEnv(ctx);
      const result = await syncTablooCatalogAndPrices(env, {
        force: req.body?.force !== false,
        includeHistoryIndex: req.body?.includeHistoryIndex !== false
      });
      const [summary, categories, sources] = await Promise.all([
        getCatalogSummary(env),
        listCategoriesWithCounts(env),
        listApiSources(env)
      ]);
      res.json({ ...result, summary, categories, sources });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/admin/catalog/assets/:id/mappings', async (req, res) => {
    try {
      const env = await getPreviewCatalogEnv(ctx);
      const asset = await upsertAssetMapping(env, decodeURIComponent(req.params.id), req.body || {});
      res.json({ ok: true, asset });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.delete('/api/admin/catalog/assets/:id/mappings/:mappingId', async (req, res) => {
    try {
      const env = await getPreviewCatalogEnv(ctx);
      const result = await removeAssetMapping(env, decodeURIComponent(req.params.id), decodeURIComponent(req.params.mappingId));
      res.json(result);
    } catch (err) {
      sendError(res, err);
    }
  });

  const handleUpdateAsset: express.RequestHandler = async (req, res) => {
    try {
      const env = await getPreviewCatalogEnv(ctx);
      const asset = await updateCatalogAsset(env, decodeURIComponent(req.params.id), req.body || {});
      const categories = await listCategoriesWithCounts(env);
      res.json({ ok: true, asset, categories });
    } catch (err) {
      sendError(res, err);
    }
  };
  app.put('/api/admin/catalog/assets/:id', handleUpdateAsset);
  app.patch('/api/admin/catalog/assets/:id', handleUpdateAsset);

  app.get('/api/admin/imports/status', async (_req, res) => {
    try {
      const env = await getPreviewCatalogEnv(ctx);
      const status = await getImportStatusSummary(env);
      res.json(status);
    } catch (err) {
      sendError(res, err);
    }
  });

  const invalidateImportedHistory = (touchedIds: unknown) => {
    if (!Array.isArray(touchedIds) || !touchedIds.length || !ctx.historyMemCache) return;
    for (const rawId of touchedIds) {
      const id = String(rawId || '');
      if (!id) continue;
      for (const key of Array.from(ctx.historyMemCache.keys())) {
        if (key.startsWith(`${id}:`)) ctx.historyMemCache.delete(key);
      }
    }
  };

  app.post('/api/admin/imports/tabloo/start', async (req, res) => {
    try {
      const env = await getPreviewCatalogEnv(ctx);
      const result = await startOrResumeTablooImport(env, {
        jobId: req.body?.jobId || null,
        maxSymbols: req.body?.maxSymbols || 5,
        batchSize: req.body?.batchSize || 200,
        maxWritesPerRun: req.body?.maxWritesPerRun,
        dailyWriteBudget: req.body?.dailyWriteBudget
      });
      invalidateImportedHistory(result?.stepResult?.touchedAssetIds);
      res.json(result);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/admin/imports/tabloo/pause', async (req, res) => {
    try {
      const env = await getPreviewCatalogEnv(ctx);
      const result = await pauseTablooImport(env, req.body?.jobId || null);
      res.json(result);
    } catch (err) {
      sendError(res, err);
    }
  });

  app.post('/api/admin/imports/tabloo/retry', async (req, res) => {
    try {
      const env = await getPreviewCatalogEnv(ctx);
      const result = await retryFailedTablooImport(env, req.body?.jobId || null, {
        maxSymbols: req.body?.maxSymbols || 10,
        batchSize: req.body?.batchSize || 200,
        maxWritesPerRun: req.body?.maxWritesPerRun,
        dailyWriteBudget: req.body?.dailyWriteBudget
      });
      invalidateImportedHistory(result?.stepResult?.touchedAssetIds);
      res.json(result);
    } catch (err) {
      sendError(res, err);
    }
  });
}
