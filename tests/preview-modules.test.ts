import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createPreviewApp, startPreviewServer } from '../server.ts';
import { startPriceRefreshScheduler } from '../src/preview/scheduler.ts';
import { evaluateAllStoredAlerts } from '../src/preview/services/alerts.ts';
import { checkRateLimit } from '../src/preview/middleware/security.ts';
import { recordDomesticTick } from '../src/preview/market/refresh.ts';
import {
  savePricesCacheToDisk,
  saveSparksCacheToDisk,
  flushIntradayHistoryToDisk
} from '../src/preview/storage/local-store.ts';
import { KV_SNAPSHOT_VERSION } from '../src/shared/market/index.js';
import { SPARKS_SNAPSHOT_VERSION } from '../src/shared/sparks/index.js';
import { extractInlineScriptBodies } from '../src/shared/security/index.js';

const rootDir = process.cwd();
const previewRoot = path.join(rootDir, 'src', 'preview');
const sharedRoot = path.join(rootDir, 'src', 'shared');

function walkFiles(dir: string, exts = ['.ts', '.js', '.mjs']): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, exts));
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out.sort();
}

function extractRelativeImports(filePath: string): string[] {
  const src = fs.readFileSync(filePath, 'utf8');
  const results: string[] = [];
  const re = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    results.push(m[1]);
  }
  return results;
}

function extractCookieValue(setCookieHeaders: string[], name: string): string {
  for (const h of setCookieHeaders) {
    const part = h.split(';')[0]?.trim() || '';
    if (part.startsWith(`${name}=`)) return part;
  }
  return '';
}

async function withTempPreviewServer(
  env: Record<string, string | undefined>,
  fn: (ctx: {
    baseUrl: string;
    dataDir: string;
    instance: Awaited<ReturnType<typeof createPreviewApp>>;
    request: (
      urlPath: string,
      opts?: { method?: string; headers?: Record<string, string>; body?: any; rawBody?: string }
    ) => Promise<{ status: number; headers: Headers; setCookies: string[]; text: string; json: any }>;
  }) => Promise<void>
) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'darayi-preview-test-'));
  const instance = await createPreviewApp({
    rootDir,
    dataDir,
    env,
    loadDiskCaches: true
  });
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const srv = instance.app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  const request = async (
    urlPath: string,
    opts: { method?: string; headers?: Record<string, string>; body?: any; rawBody?: string } = {}
  ) => {
    const method = opts.method || 'GET';
    const headers: Record<string, string> = { ...(opts.headers || {}) };
    let bodyStr: string | undefined = opts.rawBody;
    if (opts.body !== undefined) {
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        headers['content-type'] = 'application/json';
      }
      bodyStr = JSON.stringify(opts.body);
    }
    const resp = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : bodyStr,
      redirect: 'manual'
    });
    const setCookies =
      typeof resp.headers.getSetCookie === 'function'
        ? resp.headers.getSetCookie()
        : resp.headers.get('set-cookie')
          ? [resp.headers.get('set-cookie') as string]
          : [];
    const text = await resp.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: resp.status, headers: resp.headers, setCookies, text, json };
  };

  try {
    await fn({ baseUrl, dataDir, instance, request });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

test('preview-modules: server.ts is a thin entrypoint and src/preview forms a strictly acyclic module DAG', () => {
  const serverSource = fs.readFileSync(path.join(rootDir, 'server.ts'), 'utf8');
  const serverLines = serverSource.trim().split('\n').length;
  assert.ok(serverLines <= 60, `server.ts must stay thin (<= 60 lines), got ${serverLines}`);
  assert.equal(typeof createPreviewApp, 'function');
  assert.equal(typeof startPreviewServer, 'function');

  const previewFiles = [path.join(rootDir, 'server.ts'), ...walkFiles(previewRoot, ['.ts'])];
  assert.ok(previewFiles.length >= 16, `Expected modular src/preview files, found ${previewFiles.length - 1}`);

  const adj = new Map<string, string[]>();
  for (const f of previewFiles) {
    const rels = extractRelativeImports(f);
    const deps: string[] = [];
    for (const spec of rels) {
      assert.doesNotMatch(
        spec,
        /(?:^|\/)worker(?:\.js|\/)/,
        `${path.relative(rootDir, f)} must not import Worker module "${spec}"`
      );
      if (spec.startsWith('.')) {
        const resolved = path.resolve(path.dirname(f), spec);
        if (previewFiles.includes(resolved)) deps.push(resolved);
      }
    }
    adj.set(f, deps);
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const dfs = (node: string, stack: string[]) => {
    if (visiting.has(node)) {
      const cycle = [...stack.slice(stack.indexOf(node)), node].map((p) => path.relative(rootDir, p));
      assert.fail(`Circular import detected in Preview modules: ${cycle.join(' -> ')}`);
    }
    if (visited.has(node)) return;
    visiting.add(node);
    for (const dep of adj.get(node) || []) {
      dfs(dep, [...stack, node]);
    }
    visiting.delete(node);
    visited.add(node);
  };
  for (const f of previewFiles) dfs(f, []);

  for (const sf of walkFiles(sharedRoot, ['.js', '.ts'])) {
    const specs = extractRelativeImports(sf);
    for (const spec of specs) {
      assert.doesNotMatch(spec, /preview|express/, `Shared module ${path.relative(rootDir, sf)} must not import "${spec}"`);
    }
  }
});

test('preview-modules: public API routes, read-only snapshots, ETag 304, history validation, and static/PWA contracts', async () => {
  await withTempPreviewServer({ ADMIN_SECRET: 'TestAdminSecret#2026' }, async ({ instance, request }) => {
    const health = await request('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json?.ok, true);
    assert.equal(typeof health.json?.time, 'number');

    const cfg = await request('/api/auth/config');
    assert.equal(cfg.status, 200);
    assert.equal(cfg.json?.ok, true);
    assert.equal(cfg.json?.google, false);
    assert.equal(cfg.json?.canClaimPrimaryAdmin, true);
    assert.match(cfg.headers.get('cache-control') || '', /no-store/i);

    const emptyPrices = await request('/api/prices');
    assert.equal(emptyPrices.status, 200);
    assert.equal(emptyPrices.json?.unavailable, true);
    assert.equal(emptyPrices.json?.snapshotStatus, 'empty');
    assert.equal(emptyPrices.headers.get('x-darayi-snapshot-status'), 'empty');

    const emptySparks = await request('/api/sparks');
    assert.equal(emptySparks.status, 200);
    assert.equal(emptySparks.json?.unavailable, true);
    assert.equal(emptySparks.headers.get('etag'), '"sparks-empty"');

    const now = Math.floor(Date.now() / 1000);
    instance.ctx.cachedPrices = {
      version: KV_SNAPSHOT_VERSION,
      snapshotId: `snap_${now}_2`,
      snapshotSeq: 2,
      updatedAt: now,
      checkedAt: now,
      items: {
        usd: {
          price: 92500,
          change: 1.2,
          t: now,
          receivedAt: now,
          checkedAt: now,
          unit: 'IRT',
          src: 'nerkh',
          kind: 'domestic',
          name: 'دلار آمریکا',
          sym: 'USD',
          cat: 'fx'
        },
        btc: {
          price: 94000,
          change: 2.5,
          t: now,
          receivedAt: now,
          checkedAt: now,
          unit: 'USDT',
          src: 'binance',
          crypto: true,
          name: 'بیت‌کوین',
          sym: 'BTC',
          vol: 1000000,
          pair: 'BTCUSDT'
        }
      },
      feeds: {}
    };
    instance.ctx.cachedSparks = {
      version: SPARKS_SNAPSHOT_VERSION,
      snapshotId: `sparks_${now}_3`,
      snapshotSeq: 3,
      updatedAt: now,
      checkedAt: now,
      sparks: {
        usd: { r: '1D', c: 'IRT', s: 'nerkh', p: [[now - 3600, 91000], [now, 92500]] },
        btc: { r: '1D', c: 'USDT', s: 'binance', p: [[now - 3600, 93000], [now, 94000]] }
      }
    };

    const freshPrices = await request('/api/prices');
    assert.equal(freshPrices.status, 200);
    assert.equal(freshPrices.json?.snapshotStatus, 'fresh');
    assert.equal(freshPrices.json?.items?.usd?.price, 92500);
    assert.equal(freshPrices.headers.get('x-darayi-snapshot-id'), `snap_${now}_2`);
    assert.equal(freshPrices.headers.get('x-darayi-snapshot-seq'), '2');
    assert.equal(freshPrices.headers.get('x-darayi-snapshot-status'), 'fresh');

    const freshSparks = await request('/api/sparks');
    assert.equal(freshSparks.status, 200);
    assert.equal(freshSparks.json?.count, 2);
    const etag = freshSparks.headers.get('etag');
    assert.equal(etag, `"sparks_${now}_3"`);

    const notMod = await request('/api/sparks', { headers: { 'if-none-match': etag! } });
    assert.equal(notMod.status, 304);

    const badHist = await request('/api/history?id=BAD_ID!&range=1D');
    assert.equal(badHist.status, 400);
    const badRange = await request('/api/history?id=usd&range=99Y');
    assert.equal(badRange.status, 400);

    recordDomesticTick(instance.ctx, 'usd', now - 1200, 91800, 'nerkh');
    recordDomesticTick(instance.ctx, 'usd', now - 600, 92100, 'nerkh');
    recordDomesticTick(instance.ctx, 'usd', now - 60, 92500, 'nerkh');
    const usdHist = await request('/api/history?id=usd&range=1H');
    assert.equal(usdHist.status, 200);
    assert.equal(usdHist.json?.id, 'usd');
    assert.equal(usdHist.json?.range, '1H');
    assert.ok(Array.isArray(usdHist.json?.points) && usdHist.json.points.length >= 2);
    assert.equal(usdHist.json?.chartSource, 'nerkh');

    const bcast = await request('/api/broadcast');
    assert.equal(bcast.status, 200);
    assert.equal(bcast.json?.message, '');

    const htmlRes = await request('/');
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type') || '', /text\/html/i);
    assert.match(htmlRes.headers.get('cache-control') || '', /no-store/i);
    const csp = htmlRes.headers.get('content-security-policy') || '';
    const inlineBodies = extractInlineScriptBodies(htmlRes.text);
    assert.equal(inlineBodies.length, 6);
    for (const body of inlineBodies) {
      const expectedHash = `'sha256-${crypto.createHash('sha256').update(body, 'utf8').digest('base64')}'`;
      assert.ok(csp.includes(expectedHash), `Preview CSP must contain script hash ${expectedHash}`);
    }

    const manifestRes = await request('/manifest.webmanifest');
    assert.equal(manifestRes.status, 200);
    assert.match(manifestRes.headers.get('content-type') || '', /application\/manifest\+json/i);
    assert.equal(manifestRes.json?.start_url, '/?source=pwa');

    const swRes = await request('/sw.js');
    assert.equal(swRes.status, 200);
    assert.match(swRes.headers.get('cache-control') || '', /no-store/i);

    const flagRes = await request('/logos/flags/us.svg');
    assert.equal(flagRes.status, 200);
    assert.match(flagRes.headers.get('content-type') || '', /image\/svg\+xml/i);
    const flagCc = flagRes.headers.get('cache-control') || '';
    assert.match(flagCc, /stale-while-revalidate=604800/);
    assert.doesNotMatch(flagCc, /immutable/i);

    const leakedWorker = await request('/src/worker.js');
    assert.equal(leakedWorker.status, 404);
  });
});

test('preview-modules: middleware ordering enforces security headers, CSRF gate, JSON error handling, and rate limiting', async () => {
  await withTempPreviewServer({ ADMIN_SECRET: 'TestAdminSecret#2026' }, async ({ instance, request }) => {
    const res = await request('/api/health');
    assert.equal(res.headers.get('x-powered-by'), null);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.match(res.headers.get('permissions-policy') || '', /camera=\(\)/);
    assert.match(res.headers.get('strict-transport-security') || '', /max-age=31536000/);

    const csrfCrossSite = await request('/api/auth/login', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'cross-site' },
      body: { email: 'a@b.com', password: 'Password123!' }
    });
    assert.equal(csrfCrossSite.status, 403);

    const csrfBadOrigin = await request('/api/auth/login', {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
      body: { email: 'a@b.com', password: 'Password123!' }
    });
    assert.equal(csrfBadOrigin.status, 403);

    const csrfNonJson = await request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      rawBody: 'email=a@b.com'
    });
    assert.equal(csrfNonJson.status, 403);

    const badJson = await request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      rawBody: '{"broken":'
    });
    assert.equal(badJson.status, 400);
    assert.ok(badJson.json?.error);
    assert.doesNotMatch(badJson.text, /SyntaxError|at\s+\w+\s+\(/);

    assert.equal(checkRateLimit(instance.ctx, 'unit:key', 2, 60), true);
    assert.equal(checkRateLimit(instance.ctx, 'unit:key', 2, 60), true);
    assert.equal(checkRateLimit(instance.ctx, 'unit:key', 2, 60), false);
  });
});

test('preview-modules: admin claim, RBAC, user auth/data revision conflicts, feed CRUD, transfer-assets, alerts, and cache clear', async () => {
  await withTempPreviewServer({ ADMIN_SECRET: 'SuperSecretAdmin#99' }, async ({ instance, request }) => {
    const now = Math.floor(Date.now() / 1000);
    instance.ctx.cachedPrices = {
      version: KV_SNAPSHOT_VERSION,
      snapshotId: `snap_${now}_1`,
      snapshotSeq: 1,
      updatedAt: now,
      checkedAt: now,
      items: {
        usd: { price: 95000, change: 0.5, t: now, unit: 'IRT', src: 'nerkh', kind: 'domestic' }
      },
      feeds: {}
    };

    assert.equal((await request('/api/admin/overview')).status, 403);
    assert.equal((await request('/api/download/worker.js')).status, 403);

    const badClaim = await request('/api/auth/claim-admin', {
      method: 'POST',
      body: { secret: 'wrong', email: 'boss@darayi.test', password: 'AdminPassword#123', name: 'مدیر' }
    });
    assert.equal(badClaim.status, 401);

    const claim = await request('/api/auth/claim-admin', {
      method: 'POST',
      body: {
        secret: 'SuperSecretAdmin#99',
        email: 'boss@darayi.test',
        password: 'AdminPassword#123',
        name: 'مدیر اصلی'
      }
    });
    assert.equal(claim.status, 200);
    assert.equal(claim.json?.user?.isAdmin, true);
    assert.equal(claim.json?.user?.isPrimaryAdmin, true);
    const adminCookie = extractCookieValue(claim.setCookies, 'sid');
    assert.ok(adminCookie.startsWith('sid='), 'Claim must set sid cookie');
    assert.ok(claim.setCookies.some((c) => /HttpOnly/i.test(c)), 'Session cookie must be HttpOnly');

    const secondClaim = await request('/api/auth/claim-admin', {
      method: 'POST',
      body: {
        secret: 'SuperSecretAdmin#99',
        email: 'other@darayi.test',
        password: 'OtherPassword#123'
      }
    });
    assert.equal(secondClaim.status, 409);

    const meAdmin = await request('/api/me', { headers: { cookie: adminCookie } });
    assert.equal(meAdmin.status, 200);
    assert.equal(meAdmin.json?.user?.email, 'boss@darayi.test');
    assert.equal(meAdmin.json?.user?.isPrimaryAdmin, true);

    const overview = await request('/api/admin/overview', { headers: { cookie: adminCookie } });
    assert.equal(overview.status, 200);
    assert.equal(overview.json?.ok, true);
    assert.equal(overview.json?.stats?.totalMarkets, 1);

    const addAlice = await request('/api/admin/users/add', {
      method: 'POST',
      headers: { cookie: adminCookie },
      body: { name: 'آلیس', email: 'alice@darayi.test', password: 'AlicePassword#123', role: 'user' }
    });
    assert.equal(addAlice.status, 200);
    const addBob = await request('/api/admin/users/add', {
      method: 'POST',
      headers: { cookie: adminCookie },
      body: { name: 'باب', email: 'bob@darayi.test', password: 'BobPassword#123', role: 'user' }
    });
    assert.equal(addBob.status, 200);

    const aliceLogin = await request('/api/auth/login', {
      method: 'POST',
      body: { email: 'alice@darayi.test', password: 'AlicePassword#123' }
    });
    assert.equal(aliceLogin.status, 200);
    const aliceCookie = extractCookieValue(aliceLogin.setCookies, 'sid');
    assert.ok(aliceCookie);
    assert.equal((await request('/api/admin/overview', { headers: { cookie: aliceCookie } })).status, 403);

    const saveRes = await request('/api/me/data', {
      method: 'PUT',
      headers: { cookie: aliceCookie },
      body: {
        baseRevision: 0,
        holdings: [{ id: 'h1', assetId: 'usd', qty: 250, buyPrice: 88000, date: '2026-01-01', type: 'buy' }],
        watch: ['usd', 'btc'],
        featured: ['usd'],
        alerts: [{ id: 'al_1', assetId: 'usd', direction: 'above', price: 90000, currency: 'IRT' }],
        settings: { unit: 'toman' }
      }
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.json?.revision, 1);
    assert.ok(saveRes.json?.data?.alerts?.[0]?.triggeredAt > 0, 'Alert crossing target must trigger');
    const rev1 = saveRes.json.updatedAt;

    const unchanged = await request(`/api/me/data?rev=${rev1}`, { headers: { cookie: aliceCookie } });
    assert.equal(unchanged.status, 200);
    assert.equal(unchanged.json?.status, 'unchanged');

    const conflict = await request('/api/me/data', {
      method: 'PUT',
      headers: { cookie: aliceCookie },
      body: { baseRevision: rev1 - 1, holdings: [], watch: [], featured: [], alerts: [], settings: {} }
    });
    assert.equal(conflict.status, 409);

    instance.ctx.cachedPrices.items.usd.price = 85000;
    const retryRes = await request('/api/me/alerts/al_1/retry', {
      method: 'POST',
      headers: { cookie: aliceCookie },
      body: {}
    });
    assert.equal(retryRes.status, 200);
    const afterRetry = await request('/api/me/data', { headers: { cookie: aliceCookie } });
    assert.equal(afterRetry.json?.data?.alerts?.[0]?.triggeredAt, null);

    instance.ctx.cachedPrices.items.usd.price = 96000;
    const revBeforeEval = afterRetry.json.revision;
    evaluateAllStoredAlerts(instance.ctx);
    const afterEval = await request('/api/me/data', { headers: { cookie: aliceCookie } });
    assert.ok(afterEval.json?.data?.alerts?.[0]?.triggeredAt > 0);
    assert.equal(afterEval.json?.revision, revBeforeEval + 1);

    const logoutRes = await request('/api/auth/logout', {
      method: 'POST',
      headers: { cookie: aliceCookie },
      body: {}
    });
    assert.equal(logoutRes.status, 200);
    const meAfterLogout = await request('/api/me', { headers: { cookie: aliceCookie } });
    assert.equal(meAfterLogout.json?.user, null);

    const dryTransfer = await request('/api/admin/users/transfer-assets', {
      method: 'POST',
      headers: { cookie: adminCookie },
      body: { source: 'alice@darayi.test', target: 'bob@darayi.test', dryRun: true }
    });
    assert.equal(dryTransfer.status, 200);
    assert.equal(dryTransfer.json?.dryRun, true);
    assert.equal(dryTransfer.json?.summary?.addedHoldings, 1);
    assert.equal(dryTransfer.json?.summary?.wouldChange, true);

    const realTransfer = await request('/api/admin/users/transfer-assets', {
      method: 'POST',
      headers: { cookie: adminCookie },
      body: { source: 'alice@darayi.test', target: 'bob@darayi.test', dryRun: false }
    });
    assert.equal(realTransfer.status, 200);
    assert.equal(realTransfer.json?.dryRun, false);
    assert.ok(realTransfer.json?.backupKey);
    assert.equal(instance.ctx.userStore['bob@darayi.test']?.data?.holdings?.length, 1);

    const unsafeFeed = await request('/api/admin/feeds/add', {
      method: 'POST',
      headers: { cookie: adminCookie },
      body: { name: 'Internal', url: 'http://127.0.0.1:9000/secret', type: 'crypto' }
    });
    assert.equal(unsafeFeed.status, 400);

    const addFeed = await request('/api/admin/feeds/add', {
      method: 'POST',
      headers: { cookie: adminCookie },
      body: { name: 'Custom Feed', url: 'https://api.example.com/v1/prices', type: 'crypto' }
    });
    assert.equal(addFeed.status, 200);
    const feedId = addFeed.json?.feed?.id;
    assert.ok(feedId);

    const toggleFeed = await request(`/api/admin/feeds/${feedId}/toggle`, {
      method: 'POST',
      headers: { cookie: adminCookie },
      body: {}
    });
    assert.equal(toggleFeed.status, 200);
    assert.equal(toggleFeed.json?.feed?.status, 'inactive');

    const moveUp = await request(`/api/admin/feeds/${feedId}/move-up`, {
      method: 'POST',
      headers: { cookie: adminCookie },
      body: {}
    });
    assert.equal(moveUp.status, 200);

    const delFeed = await request(`/api/admin/feeds/${feedId}`, {
      method: 'DELETE',
      headers: { cookie: adminCookie, 'x-requested-with': 'XMLHttpRequest' }
    });
    assert.equal(delFeed.status, 200);

    // Stage 5: f_nobitex_ws is supported domestic USDT WebSocket in Preview (toggleable), arbitrary wss:// blocked
    const feedsList = await request('/api/admin/feeds', { headers: { cookie: adminCookie } });
    assert.equal(feedsList.status, 200);
    const wsFeed = (feedsList.json?.feeds || []).find((f: any) => f.id === 'f_nobitex_ws');
    assert.ok(wsFeed, 'f_nobitex_ws must exist in admin feeds');
    assert.equal(wsFeed.active, true);
    assert.equal(wsFeed.status, 'active');
    assert.equal(wsFeed.supported, true);
    assert.equal(wsFeed.protocol, 'wss');

    const wsToggleOff = await request('/api/admin/feeds/f_nobitex_ws/toggle', {
      method: 'POST',
      headers: { cookie: adminCookie },
      body: {}
    });
    assert.equal(wsToggleOff.status, 200);
    assert.equal((wsToggleOff.json?.feeds || []).find((f: any) => f.id === 'f_nobitex_ws')?.active, false);

    const wsToggleOn = await request('/api/admin/feeds/f_nobitex_ws/toggle', {
      method: 'POST',
      headers: { cookie: adminCookie },
      body: {}
    });
    assert.equal(wsToggleOn.status, 200);
    assert.equal((wsToggleOn.json?.feeds || []).find((f: any) => f.id === 'f_nobitex_ws')?.active, true);

    const addWsFeed = await request('/api/admin/feeds/add', {
      method: 'POST',
      headers: { cookie: adminCookie },
      body: { name: 'WS Feed', url: 'wss://ws.bitpin.ir/ws', type: 'websocket' }
    });
    assert.equal(addWsFeed.status, 400);

    assert.equal(
      instance.ctx.systemAuditLogs.some((l) => /بلادرنگ|وب‌سوکت/.test(l.msg)),
      false,
      'Initial audit logs must not falsely claim active real-time WebSocket streaming'
    );

    const setRes = await request('/api/admin/settings', {
      method: 'POST',
      headers: { cookie: adminCookie },
      body: { baseCurrency: 'rial', pollIntervalSec: 30 }
    });
    assert.equal(setRes.status, 200);
    assert.equal(setRes.json?.settings?.baseCurrency, 'rial');

    const bcRes = await request('/api/admin/broadcast', {
      method: 'POST',
      headers: { cookie: adminCookie },
      body: { message: 'اطلاعیه آزمایشی سامانه' }
    });
    assert.equal(bcRes.status, 200);
    assert.equal((await request('/api/broadcast')).json?.message, 'اطلاعیه آزمایشی سامانه');

    savePricesCacheToDisk(instance.ctx);
    saveSparksCacheToDisk(instance.ctx);
    assert.equal(fs.existsSync(instance.ctx.paths.cacheFile), true);
    assert.equal(fs.existsSync(instance.ctx.paths.cacheSparksFile), true);
    const epochBefore = instance.ctx.sparksCacheEpoch;
    const clearRes = await request('/api/admin/clear-cache', {
      method: 'POST',
      headers: { cookie: adminCookie },
      body: {}
    });
    assert.equal(clearRes.status, 200);
    assert.equal(instance.ctx.sparksCacheEpoch, epochBefore + 1);
    assert.equal(Object.keys(instance.ctx.cachedPrices.items).length, 0);
    assert.equal(fs.existsSync(instance.ctx.paths.cacheFile), false);
    assert.equal(fs.existsSync(instance.ctx.paths.cacheSparksFile), false);
  });
});

test('preview-modules: local JSON disk persistence reloads prices (filtering seed_cache), sparks, intraday ticks, and auth state', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'darayi-persist-test-'));
  const env = { ADMIN_SECRET: 'PersistSecret#2026' };
  const now = Math.floor(Date.now() / 1000);

  try {
    const inst1 = await createPreviewApp({ rootDir, dataDir, env, loadDiskCaches: true });
    inst1.ctx.cachedPrices = {
      version: KV_SNAPSHOT_VERSION,
      snapshotId: `snap_${now}_9`,
      snapshotSeq: 9,
      updatedAt: now,
      checkedAt: now,
      items: {
        usd: { price: 93200, change: 0.4, t: now, unit: 'IRT', src: 'nerkh', kind: 'domestic' },
        legacy_fake: { price: 1000, change: 0, t: now, unit: 'IRT', src: 'seed_cache', kind: 'domestic' }
      },
      feeds: {}
    };
    savePricesCacheToDisk(inst1.ctx);

    inst1.ctx.cachedSparks = {
      version: SPARKS_SNAPSHOT_VERSION,
      snapshotId: `sparks_${now}_4`,
      snapshotSeq: 4,
      updatedAt: now,
      checkedAt: now,
      sparks: { usd: { r: '1D', c: 'IRT', s: 'nerkh', p: [[now - 1800, 92800], [now, 93200]] } }
    };
    saveSparksCacheToDisk(inst1.ctx);

    recordDomesticTick(inst1.ctx, 'usd', now - 600, 92800, 'nerkh');
    recordDomesticTick(inst1.ctx, 'usd', now - 60, 93200, 'nerkh');
    inst1.ctx.lastIntradayDiskFlush = 0;
    flushIntradayHistoryToDisk(inst1.ctx, now);

    const srv1 = await new Promise<import('node:http').Server>((resolve) => {
      const s = inst1.app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port1 = (srv1.address() as AddressInfo).port;
    const claimResp = await fetch(`http://127.0.0.1:${port1}/api/auth/claim-admin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        secret: 'PersistSecret#2026',
        email: 'persist-admin@darayi.test',
        password: 'PersistPassword#123'
      })
    });
    assert.equal(claimResp.status, 200);
    await new Promise<void>((resolve) => srv1.close(() => resolve()));

    assert.equal(fs.existsSync(path.join(dataDir, 'cached-prices.json')), true);
    assert.equal(fs.existsSync(path.join(dataDir, 'cached-sparks.json')), true);
    assert.equal(fs.existsSync(path.join(dataDir, 'cached-intraday-history.json')), true);
    assert.equal(fs.existsSync(path.join(dataDir, '.auth-session.json')), true);

    const inst2 = await createPreviewApp({ rootDir, dataDir, env, loadDiskCaches: true });
    assert.equal(inst2.ctx.cachedPrices.items.usd?.price, 93200);
    assert.equal(inst2.ctx.cachedPrices.items.legacy_fake, undefined, 'Legacy seed_cache items must be stripped on reload');
    assert.equal(inst2.ctx.cachedSparks.sparks.usd?.p?.length, 2);
    assert.equal(inst2.ctx.domesticIntradayTicks.get('usd')?.length, 2);
    assert.equal(inst2.ctx.claimedPrimaryAdminEmail, 'persist-admin@darayi.test');

    const srv2 = await new Promise<import('node:http').Server>((resolve) => {
      const s = inst2.app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port2 = (srv2.address() as AddressInfo).port;
    const loginResp = await fetch(`http://127.0.0.1:${port2}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'persist-admin@darayi.test', password: 'PersistPassword#123' })
    });
    assert.equal(loginResp.status, 200);
    const loginJson: any = await loginResp.json();
    assert.equal(loginJson?.user?.isPrimaryAdmin, true);
    await new Promise<void>((resolve) => srv2.close(() => resolve()));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('preview-modules: price refresh scheduler triggers initial + periodic refreshes and halts cleanly on stop()', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'darayi-sched-test-'));
  try {
    const inst = await createPreviewApp({ rootDir, dataDir, env: {}, loadDiskCaches: false });
    const calls: boolean[] = [];
    const handle = startPriceRefreshScheduler(inst.ctx, {
      refreshFn: async (_ctx, force = false) => {
        calls.push(Boolean(force));
      },
      initialDelayMs: 10,
      intervalMs: 35
    });
    assert.equal(handle.isRunning(), true);

    await new Promise((r) => setTimeout(r, 110));
    handle.stop();
    assert.equal(handle.isRunning(), false);

    assert.ok(calls.includes(true), 'Scheduler must invoke initial refresh with force=true');
    assert.ok(calls.includes(false), 'Scheduler must invoke periodic refresh with force=false');
    const countAfterStop = calls.length;
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(calls.length, countAfterStop, 'Stopped scheduler must not fire additional refreshes');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('preview-modules (Fix E): GET /api/history?id=usdt&range=1D returns valid chart without appendCompatibleUsdtLiveTail crash', async () => {
  const origFetch = globalThis.fetch;
  await withTempPreviewServer({ ADMIN_SECRET: 'TestAdminSecret#2026' }, async ({ instance, request, baseUrl }) => {
    const now = Math.floor(Date.now() / 1000);
    instance.ctx.cachedPrices = {
      version: KV_SNAPSHOT_VERSION,
      snapshotId: `snap_${now}_5`,
      snapshotSeq: 5,
      updatedAt: now,
      checkedAt: now,
      items: {
        usdt: {
          price: 92450,
          change: 0.6,
          t: now - 30,
          sourceTimestamp: now - 30,
          receivedAt: now,
          checkedAt: now,
          unit: 'IRT',
          src: 'wallex',
          kind: 'domestic',
          name: 'تتر',
          sym: 'USDT',
          cat: 'fx'
        }
      },
      feeds: {}
    };

    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : String(input?.url || '');
      if (url.startsWith(baseUrl)) {
        return origFetch(input, init);
      }
      if (url.includes('wallex.ir')) {
        return new Response(
          JSON.stringify({
            s: 'ok',
            t: [now - 14400, now - 10800, now - 7200, now - 3600, now - 600],
            c: [91800, 91950, 92100, 92250, 92380]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    try {
      const res = await request('/api/history?id=usdt&range=1D');
      assert.equal(res.status, 200, `Expected 200 for USDT 1D history, got ${res.status}: ${res.text}`);
      assert.equal(res.json?.id, 'usdt');
      assert.equal(res.json?.range, '1D');
      assert.equal(res.json?.currency, 'IRT');
      assert.equal(res.json?.chartSource, 'wallex');
      assert.ok(Array.isArray(res.json?.points) && res.json.points.length >= 5, 'Expected real Wallex points');
      const lastPt = res.json.points[res.json.points.length - 1];
      assert.equal(lastPt[1], 92450, 'Compatible Wallex live tail must be appended cleanly');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

