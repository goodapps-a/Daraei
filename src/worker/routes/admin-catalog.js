// مسیرهای پنل مدیریت برای کاتالوگ دارایی‌ها، ۷ دسته، مدیریت مرکزی APIها و ایمپورت قابل ادامه Tabloo
import { json, readJson, HttpError } from '../http.js';
import {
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
  getCatalogSummary,
  syncTablooCatalogAndPrices,
  getImportStatusSummary,
  startOrResumeTablooImport,
  pauseTablooImport,
  retryFailedTablooImport
} from '../services/catalog.js';
import { invalidatePricesCacheForFeeds } from '../market/snapshots.js';

export async function handleAdminCatalogRoute(req, env, url, ctx) {
  const p = url.pathname;
  const m = req.method;

  if (!env?.DB) {
    if (
      p.startsWith('/api/admin/sources') ||
      p.startsWith('/api/admin/categories') ||
      p.startsWith('/api/admin/catalog') ||
      p.startsWith('/api/admin/imports')
    ) {
      throw new HttpError(503, 'دیتابیس در دسترس نیست.');
    }
    return null;
  }

  // ---- خلاصه کاتالوگ و دسته‌ها ----
  if (p === '/api/admin/catalog/summary' && m === 'GET') {
    const summary = await getCatalogSummary(env);
    return json({ ok: true, ...summary });
  }

  if (p === '/api/admin/categories' && m === 'GET') {
    const categories = await listCategoriesWithCounts(env);
    return json({ ok: true, categories });
  }

  // ---- مدیریت مرکزی منابع API ----
  if (p === '/api/admin/sources' && m === 'GET') {
    const [sources, summary] = await Promise.all([listApiSources(env), getCatalogSummary(env)]);
    return json({ ok: true, sources, adapters: summary.adapters, summary });
  }

  if (p === '/api/admin/sources' && m === 'POST') {
    const body = await readJson(req);
    const source = await createApiSource(env, body);
    const sources = await listApiSources(env);
    return json({ ok: true, source, sources }, 201);
  }

  if (p.startsWith('/api/admin/sources/') && p.endsWith('/toggle') && m === 'POST') {
    const id = decodeURIComponent(p.split('/')[4] || '');
    const source = await toggleApiSource(env, id);
    await invalidatePricesCacheForFeeds(env, ctx);
    const sources = await listApiSources(env);
    return json({ ok: true, source, sources });
  }

  if (p.startsWith('/api/admin/sources/') && p.endsWith('/test') && m === 'POST') {
    const id = decodeURIComponent(p.split('/')[4] || '');
    const result = await testApiSourceConnection(env, id);
    const sources = await listApiSources(env);
    return json({ ...result, sources });
  }

  if (p.startsWith('/api/admin/sources/') && p.endsWith('/move-up') && m === 'POST') {
    const id = decodeURIComponent(p.split('/')[4] || '');
    const sources = await moveApiSourcePriority(env, id, 'up');
    await invalidatePricesCacheForFeeds(env, ctx);
    return json({ ok: true, sources });
  }

  if (p.startsWith('/api/admin/sources/') && p.endsWith('/move-down') && m === 'POST') {
    const id = decodeURIComponent(p.split('/')[4] || '');
    const sources = await moveApiSourcePriority(env, id, 'down');
    await invalidatePricesCacheForFeeds(env, ctx);
    return json({ ok: true, sources });
  }

  if (p.startsWith('/api/admin/sources/') && (m === 'PUT' || m === 'PATCH')) {
    const id = decodeURIComponent(p.split('/')[4] || '');
    const body = await readJson(req);
    const source = await updateApiSource(env, id, body);
    await invalidatePricesCacheForFeeds(env, ctx);
    const sources = await listApiSources(env);
    return json({ ok: true, source, sources });
  }

  if (p.startsWith('/api/admin/sources/') && m === 'DELETE') {
    const id = decodeURIComponent(p.split('/')[4] || '');
    const result = await deleteApiSource(env, id);
    await invalidatePricesCacheForFeeds(env, ctx);
    const sources = await listApiSources(env);
    return json({ ...result, sources });
  }

  // ---- کاتالوگ دارایی‌ها و اتصال چندبه‌چند ----
  if (p === '/api/admin/catalog/assets' && m === 'GET') {
    const result = await listCatalogAssets(env, {
      categoryId: url.searchParams.get('categoryId') || 'all',
      search: url.searchParams.get('search') || '',
      status: url.searchParams.get('status') || '',
      needsReview: url.searchParams.get('needsReview') || '',
      limit: url.searchParams.get('limit') || 50,
      offset: url.searchParams.get('offset') || 0
    });
    return json(result);
  }

  if (p === '/api/admin/catalog/bulk-map' && m === 'POST') {
    const body = await readJson(req);
    const result = await bulkAssignAssetSource(env, {
      assetIds: body.assetIds,
      apiSourceId: body.apiSourceId,
      isPrimary: Boolean(body.isPrimary)
    });
    return json(result);
  }

  if (p === '/api/admin/catalog/sync-tabloo' && m === 'POST') {
    const body = await readJson(req).catch(() => ({}));
    const result = await syncTablooCatalogAndPrices(env, {
      force: Boolean(body?.force !== false),
      includeHistoryIndex: body?.includeHistoryIndex !== false
    });
    const [summary, categories, sources] = await Promise.all([
      getCatalogSummary(env),
      listCategoriesWithCounts(env),
      listApiSources(env)
    ]);
    return json({ ...result, summary, categories, sources });
  }

  if (p.startsWith('/api/admin/catalog/assets/') && p.endsWith('/mappings') && m === 'POST') {
    const assetId = decodeURIComponent(p.split('/')[5] || '');
    const body = await readJson(req);
    const asset = await upsertAssetMapping(env, assetId, body);
    return json({ ok: true, asset });
  }

  if (p.startsWith('/api/admin/catalog/assets/') && p.includes('/mappings/') && m === 'DELETE') {
    const parts = p.split('/');
    const assetId = decodeURIComponent(parts[5] || '');
    const mappingId = decodeURIComponent(parts[7] || '');
    const result = await removeAssetMapping(env, assetId, mappingId);
    return json(result);
  }

  if (p.startsWith('/api/admin/catalog/assets/') && (m === 'PUT' || m === 'PATCH')) {
    const assetId = decodeURIComponent(p.split('/')[5] || '');
    const body = await readJson(req);
    const asset = await updateCatalogAsset(env, assetId, body);
    const categories = await listCategoriesWithCounts(env);
    return json({ ok: true, asset, categories });
  }

  // ---- مدیریت ایمپورت قابل ادامه تاریخچه Tabloo ----
  if (p === '/api/admin/imports/status' && m === 'GET') {
    const status = await getImportStatusSummary(env);
    return json(status);
  }

  if (p === '/api/admin/imports/tabloo/start' && m === 'POST') {
    const body = await readJson(req).catch(() => ({}));
    const result = await startOrResumeTablooImport(env, {
      jobId: body?.jobId || null,
      maxSymbols: body?.maxSymbols || 5,
      batchSize: body?.batchSize || 200,
      dailyWriteBudget: body?.dailyWriteBudget
    });
    return json(result);
  }

  if (p === '/api/admin/imports/tabloo/pause' && m === 'POST') {
    const body = await readJson(req).catch(() => ({}));
    const result = await pauseTablooImport(env, body?.jobId || null);
    return json(result);
  }

  if (p === '/api/admin/imports/tabloo/retry' && m === 'POST') {
    const body = await readJson(req).catch(() => ({}));
    const result = await retryFailedTablooImport(env, body?.jobId || null, {
      maxSymbols: body?.maxSymbols || 10,
      batchSize: body?.batchSize || 200,
      dailyWriteBudget: body?.dailyWriteBudget
    });
    return json(result);
  }

  return null;
}
