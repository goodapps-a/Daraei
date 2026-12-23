// Preview PWA manifest, service worker, HTML shell with hash-based CSP, and public static file mounts
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { buildHtmlCsp, extractInlineScriptBodies } from '../../shared/security/index.js';
import { buildSitemapXml, renderAssetSeoHtml, renderCalculatorSeoHtml } from '../../shared/seo.js';
import { isValidAssetId } from '../../shared/market/index.js';
import { assembleFrontendHtml, getFrontendLatestMtimeMs } from '../../client/assemble.js';
import { isPreviewRequest } from '../middleware/security.ts';
import type { PreviewContext } from '../types.ts';

function getServedHtmlAndHashes(
  ctx: PreviewContext,
  htmlPath: string
): { html: string; hashes: string[] } | null {
  if (!fs.existsSync(htmlPath)) return null;
  const latestMtimeMs = getFrontendLatestMtimeMs(ctx.paths.rootDir);
  if (ctx.cachedHtmlMeta && ctx.cachedHtmlMeta.mtimeMs === latestMtimeMs) {
    return { html: ctx.cachedHtmlMeta.html, hashes: ctx.cachedHtmlMeta.hashes };
  }
  const html = assembleFrontendHtml(ctx.paths.rootDir);
  const hashes = extractInlineScriptBodies(html).map(
    (body) => `sha256-${crypto.createHash('sha256').update(body, 'utf8').digest('base64')}`
  );
  ctx.cachedHtmlMeta = { mtimeMs: latestMtimeMs, html, hashes };
  return { html, hashes };
}

export function registerStaticRoutes(app: express.Express, ctx: PreviewContext) {
  app.get('/manifest.webmanifest', (_req, res) => {
    res.setHeader('content-type', 'application/manifest+json; charset=utf-8');
    res.json({
      name: 'Malet',
      short_name: 'Malet',
      description: 'مالِت (malet.ir) — پیگیری قیمت طلا، ارز و رمزارز و مدیریت سبد سرمایه‌گذاری',
      lang: 'fa',
      dir: 'rtl',
      start_url: '/?source=pwa',
      scope: '/',
      display: 'standalone',
      background_color: '#0B0E11',
      theme_color: '#0B0E11',
      icons: [
        { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
      ]
    });
  });

  app.get('/sw.js', (_req, res) => {
    res.setHeader('content-type', 'text/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.send(`
self.addEventListener('install', () => {
  self.skipWaiting();
});
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
      .then(() => self.registration.unregister())
      .then(() => self.clients.claim())
  );
});
self.addEventListener('fetch', () => {
  // Pass-through to network, never cache
});
`);
  });

  app.get('/sitemap.xml', (req, res) => {
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.get('host') || 'localhost:3000').split(',')[0].trim();
    const origin = `${proto}://${host}`;
    const items = ctx.cachedPrices?.items || {};
    res.setHeader('content-type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=600');
    return res.send(buildSitemapXml(origin, items));
  });

  app.get('/price/:id', (req, res) => {
    const rawId = String(req.params.id || '').trim().toLowerCase();
    const htmlPath = path.join(ctx.paths.rootDir, 'src', 'index.html');
    const loaded = getServedHtmlAndHashes(ctx, htmlPath);
    if (!loaded) return res.status(404).send('HTML not found.');
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.get('host') || 'localhost:3000').split(',')[0].trim();
    const origin = `${proto}://${host}`;
    let outHtml = loaded.html;
    if (isValidAssetId(rawId)) {
      const items = ctx.cachedPrices?.items;
      const item = Array.isArray(items)
        ? (items.find((x: any) => x && String(x.id || '').toLowerCase() === rawId) || null)
        : (items && typeof items === 'object' ? (items[rawId] || null) : null);
      outHtml = renderAssetSeoHtml(loaded.html, rawId, item, origin);
    }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Surrogate-Control', 'no-store');
    res.setHeader('Content-Security-Policy', buildHtmlCsp(isPreviewRequest(req), loaded.hashes));
    return res.send(outHtml);
  });

  app.get(['/calculator', '/converter'], (req, res) => {
    const htmlPath = path.join(ctx.paths.rootDir, 'src', 'index.html');
    const loaded = getServedHtmlAndHashes(ctx, htmlPath);
    if (!loaded) return res.status(404).send('HTML not found.');
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.get('host') || 'localhost:3000').split(',')[0].trim();
    const origin = `${proto}://${host}`;
    const outHtml = renderCalculatorSeoHtml(loaded.html, origin);
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Surrogate-Control', 'no-store');
    res.setHeader('Content-Security-Policy', buildHtmlCsp(isPreviewRequest(req), loaded.hashes));
    return res.send(outHtml);
  });

  // Serve root PWA HTML directly with anti-cache & strict hash-based CSP headers
  app.get(['/', '/index.html'], (req, res) => {
    const htmlPath = path.join(ctx.paths.rootDir, 'src', 'index.html');
    const loaded = getServedHtmlAndHashes(ctx, htmlPath);
    if (loaded) {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.setHeader('Surrogate-Control', 'no-store');
      res.setHeader('Content-Security-Policy', buildHtmlCsp(isPreviewRequest(req), loaded.hashes));
      return res.send(loaded.html);
    }
    return res.status(404).send('HTML not found.');
  });

  // Serve public static files only (never expose /src directory)
  app.use(
    '/logos',
    express.static(path.join(ctx.paths.rootDir, 'public', 'logos'), {
      maxAge: '1d',
      setHeaders: (res) => {
        res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
      }
    })
  );
  app.use(express.static(path.join(ctx.paths.rootDir, 'public'), { maxAge: 0, etag: false }));
}
