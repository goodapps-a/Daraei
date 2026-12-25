import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createPreviewApp } from '../src/preview/app.ts';
import { recordDomesticTick } from '../src/preview/market/refresh.ts';
import { KV_SNAPSHOT_VERSION } from '../src/shared/market/index.js';
import { SPARKS_SNAPSHOT_VERSION } from '../src/shared/sparks/index.js';

const ROOT_DIR = process.cwd();

function findHeadlessBrowserBinary(): string {
  const candidates: string[] = [];
  if (process.env.CHROME_BIN) candidates.push(process.env.CHROME_BIN);

  // Container preinstalled Playwright headless shell (without requiring playwright npm dependency)
  if (fs.existsSync('/ms-playwright')) {
    for (const entry of fs.readdirSync('/ms-playwright')) {
      if (entry.startsWith('chromium')) {
        candidates.push(
          path.join('/ms-playwright', entry, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
          path.join('/ms-playwright', entry, 'chrome-linux', 'chrome')
        );
      }
    }
  }

  candidates.push(
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/local/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  );

  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  throw new Error(`No Chromium/Chrome binary found for automated UI tests. Checked: ${candidates.join(', ')}`);
}

interface PendingRpc {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
}

class MiniCdpClient {
  private proc: ChildProcess;
  private ws: WebSocket;
  private userDataDir: string;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private listeners = new Map<string, Array<(params: any) => void>>();

  private constructor(proc: ChildProcess, ws: WebSocket, userDataDir: string) {
    this.proc = proc;
    this.ws = ws;
    this.userDataDir = userDataDir;

    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (typeof msg.id === 'number') {
        const slot = this.pending.get(msg.id);
        if (!slot) return;
        this.pending.delete(msg.id);
        if (msg.error) {
          slot.reject(new Error(`CDP error ${msg.error.code}: ${msg.error.message}`));
        } else {
          slot.resolve(msg.result);
        }
      } else if (msg.method) {
        const list = this.listeners.get(msg.method);
        if (list) {
          for (const fn of list) fn(msg.params);
        }
      }
    });
  }

  static async launch(browserBin: string): Promise<MiniCdpClient> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'darayi-chrome-'));
    const proc = spawn(
      browserBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--no-first-run',
        '--no-default-browser-check',
        `--user-data-dir=${userDataDir}`,
        '--remote-debugging-port=0',
        'about:blank'
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );

    const browserWsUrl = await new Promise<string>((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => {
        proc.kill('SIGKILL');
        reject(new Error(`Timed out waiting for Chromium DevTools endpoint. Output:\n${buf}`));
      }, 15000);
      const onChunk = (chunk: Buffer) => {
        buf += chunk.toString();
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      };
      proc.stderr?.on('data', onChunk);
      proc.stdout?.on('data', onChunk);
      proc.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Chromium exited early (${code}). Output:\n${buf}`));
      });
    });

    const parsed = new URL(browserWsUrl);
    const listRes = await fetch(`http://${parsed.host}/json/list`);
    const targets = (await listRes.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
    const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) || targets[0];
    if (!pageTarget?.webSocketDebuggerUrl) {
      proc.kill('SIGKILL');
      throw new Error('Could not discover DevTools page WebSocket URL');
    }

    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket open timeout')), 10000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`WebSocket connection failed: ${String(err)}`));
      });
    });

    const client = new MiniCdpClient(proc, ws, userDataDir);
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await client.send('Network.enable');
    await client.send('DOM.enable');
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false
    });
    return client;
  }

  on(method: string, fn: (params: any) => void) {
    const arr = this.listeners.get(method) || [];
    arr.push(fn);
    this.listeners.set(method, arr);
  }

  send(method: string, params: Record<string, any> = {}): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, 15000);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = any>(fnOrExpression: string | (() => T | Promise<T>)): Promise<T> {
    const expr = typeof fnOrExpression === 'function' ? fnOrExpression.toString() : fnOrExpression;
    const res = await this.send('Runtime.evaluate', {
      expression: `(${expr})()`,
      awaitPromise: true,
      returnByValue: true
    });
    if (res.exceptionDetails) {
      throw new Error(
        `Browser eval exception: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`
      );
    }
    return res.result?.value as T;
  }

  async waitFor<T>(fnExpr: string, timeoutMs = 10000, label = 'condition'): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    let lastVal: any = null;
    while (Date.now() < deadline) {
      lastVal = await this.eval(fnExpr);
      if (lastVal) return lastVal as T;
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}. Last value: ${JSON.stringify(lastVal)}`);
  }

  async navigate(url: string) {
    const loadPromise = new Promise<void>((resolve) => {
      const handler = () => resolve();
      this.on('Page.loadEventFired', handler);
    });
    await this.send('Page.navigate', { url });
    await Promise.race([
      loadPromise,
      new Promise<void>((resolve) => setTimeout(resolve, 6000))
    ]);
  }

  async close() {
    try {
      this.ws.close();
    } catch {}
    try {
      this.proc.kill('SIGKILL');
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
    try {
      fs.rmSync(this.userDataDir, { recursive: true, force: true });
    } catch {}
  }
}

function buildSeedMarketData(nowSec: number) {
  const items: Record<string, any> = {
    usd: { price: 293210, change: -0.64, unit: 'IRT', kind: 'domestic', name: 'دلار آمریکا', sym: 'USD', cat: 'currency', src: 'nerkhara', t: nowSec, sourceTimestamp: nowSec, receivedAt: nowSec, checkedAt: nowSec },
    usdt: { price: 299390, change: -0.2, unit: 'IRT', kind: 'domestic', name: 'تتر', sym: 'USDT', cat: 'crypto', src: 'wallex', t: nowSec, sourceTimestamp: nowSec, receivedAt: nowSec, checkedAt: nowSec },
    gold18: { price: 26012756, change: -0.3, unit: 'IRT', kind: 'domestic', name: 'طلای ۱۸ عیار', sym: '۱۸ عیار', cat: 'gold', src: 'nerkhara', t: nowSec, sourceTimestamp: nowSec, receivedAt: nowSec, checkedAt: nowSec },
    btc: { price: 47550.5, change: 1.84, unit: 'USDT', crypto: true, name: 'Bitcoin', sym: 'BTC', vol: 1250000000, pair: 'BTC-USDT', src: 'kucoin', t: nowSec, sourceTimestamp: nowSec, receivedAt: nowSec, checkedAt: nowSec },
    eth: { price: 2480.25, change: 2.15, unit: 'USDT', crypto: true, name: 'Ethereum', sym: 'ETH', vol: 840000000, pair: 'ETH-USDT', src: 'kucoin', t: nowSec, sourceTimestamp: nowSec, receivedAt: nowSec, checkedAt: nowSec },
    eur: { price: 317293, change: -0.66, unit: 'IRT', kind: 'domestic', name: 'یورو', sym: 'EUR', cat: 'currency', src: 'nerkhara', t: nowSec, sourceTimestamp: nowSec, receivedAt: nowSec, checkedAt: nowSec },
    gbp: { price: 380644, change: -0.58, unit: 'IRT', kind: 'domestic', name: 'پوند انگلیس', sym: 'GBP', cat: 'currency', src: 'nerkhara', t: nowSec, sourceTimestamp: nowSec, receivedAt: nowSec, checkedAt: nowSec },
    try: { price: 5750, change: -0.69, unit: 'IRT', kind: 'domestic', name: 'لیر ترکیه', sym: 'TRY', cat: 'currency', src: 'nerkhara', t: nowSec, sourceTimestamp: nowSec, receivedAt: nowSec, checkedAt: nowSec },
    cad: { price: 206051, change: -0.65, unit: 'IRT', kind: 'domestic', name: 'دلار کانادا', sym: 'CAD', cat: 'currency', src: 'nerkhara', t: nowSec, sourceTimestamp: nowSec, receivedAt: nowSec, checkedAt: nowSec },
    coin: { price: 262687500, change: -0.21, unit: 'IRT', kind: 'domestic', name: 'سکه امامی', sym: 'سکه', cat: 'gold', src: 'nerkhara', t: nowSec, sourceTimestamp: nowSec, receivedAt: nowSec, checkedAt: nowSec }
  };

  const makePoints = (base: number, delta = 0.01) =>
    Array.from({ length: 12 }, (_, idx) => [
      nowSec - (11 - idx) * 1800,
      Number((base * (1 + (idx - 5) * delta * 0.15)).toFixed(base > 100 ? 0 : 2))
    ]);

  const sparks: Record<string, any> = {};
  for (const [id, it] of Object.entries(items)) {
    sparks[id] = {
      p: makePoints(it.price, it.change >= 0 ? 0.015 : -0.01),
      r: '1D',
      s: it.src,
      u: it.unit || 'IRT',
      chg: it.change
    };
  }

  return { items, sparks, makePoints };
}

test('ui-e2e: interactive Vanilla JS frontend journeys execute end-to-end in headless Chromium with zero runtime errors', async () => {
  const browserBin = findHeadlessBrowserBinary();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'darayi-ui-e2e-data-'));
  const nowSec = Math.floor(Date.now() / 1000);
  const { items, sparks, makePoints } = buildSeedMarketData(nowSec);

  const cachedPrices = {
    version: KV_SNAPSHOT_VERSION,
    snapshotId: `ui_snap_${nowSec}`,
    snapshotSeq: 1,
    updatedAt: nowSec,
    checkedAt: nowSec,
    items,
    feeds: {
      nerkhara: { ok: true, pingMs: 110, at: nowSec },
      kucoin: { ok: true, pingMs: 95, at: nowSec }
    }
  };
  const cachedSparks = {
    version: SPARKS_SNAPSHOT_VERSION,
    snapshotId: `ui_sparks_${nowSec}`,
    snapshotSeq: 1,
    updatedAt: nowSec,
    checkedAt: nowSec,
    sparks
  };

  const instance = await createPreviewApp({
    rootDir: ROOT_DIR,
    dataDir,
    env: {},
    loadDiskCaches: false
  });
  instance.ctx.cachedPrices = cachedPrices;
  instance.ctx.cachedSparks = cachedSparks;

  // Populate intraday ticks & history cache so /api/history works 100% offline/deterministically
  for (let i = 0; i < 6; i++) {
    recordDomesticTick(instance.ctx, 'usd', nowSec - (5 - i) * 300, 292000 + i * 240, 'nerkhara');
    recordDomesticTick(instance.ctx, 'gold18', nowSec - (5 - i) * 300, 25950000 + i * 12000, 'nerkhara');
  }
  const usd1D = makePoints(293210, -0.01);
  const usd1W = Array.from({ length: 14 }, (_, idx) => [
    nowSec - (13 - idx) * 43200,
    290000 + idx * 250
  ]);
  instance.ctx.historyMemCache.set('usd:1D', {
    at: nowSec,
    data: {
      id: 'usd',
      range: '1D',
      currency: 'IRT',
      source: 'd1_intraday',
      chartSource: 'nerkhara',
      canonicalSource: 'nerkhara',
      lastRealPointTs: nowSec,
      resolution: '5m',
      dataStatus: 'ok',
      points: usd1D
    }
  });
  instance.ctx.historyMemCache.set('usd:1W', {
    at: nowSec,
    data: {
      id: 'usd',
      range: '1W',
      currency: 'IRT',
      source: 'archive',
      chartSource: 'nerkhara',
      canonicalSource: 'nerkhara',
      lastRealPointTs: nowSec,
      resolution: '1d',
      dataStatus: 'ok',
      points: usd1W
    }
  });

  const server = await new Promise<import('node:http').Server>((resolve) => {
    const srv = instance.app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  const cdp = await MiniCdpClient.launch(browserBin);
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const failedRequests: Array<{ url: string; status?: number; reason?: string }> = [];
  const requestUrlById = new Map<string, string>();
  const apiHistoryUrls: string[] = [];

  cdp.on('Runtime.exceptionThrown', (params) => {
    const desc =
      params?.exceptionDetails?.exception?.description ||
      params?.exceptionDetails?.text ||
      'Unknown runtime exception';
    pageErrors.push(desc);
  });
  cdp.on('Runtime.consoleAPICalled', (params) => {
    if (params?.type === 'error') {
      const msg = (params.args || []).map((a: any) => a.value ?? a.description ?? '').join(' ');
      consoleErrors.push(msg);
    }
  });
  cdp.on('Network.requestWillBeSent', (params) => {
    const url = String(params?.request?.url || '');
    if (params?.requestId && url) requestUrlById.set(params.requestId, url);
    if (url.includes('/api/history')) apiHistoryUrls.push(url);
  });
  cdp.on('Network.responseReceived', (params) => {
    const url = String(params?.response?.url || '');
    const status = Number(params?.response?.status || 0);
    if (url.startsWith(baseUrl) && !url.includes('favicon.ico') && status >= 400) {
      failedRequests.push({ url, status });
    }
  });
  cdp.on('Network.loadingFailed', (params) => {
    const url = requestUrlById.get(params?.requestId) || '';
    // Ignore aborted requests from page reload/navigation or non-local fonts
    if (url.startsWith(baseUrl) && !params?.canceled) {
      failedRequests.push({ url, reason: params?.errorText || 'loadingFailed' });
    }
  });

  try {
    // Skip intro animation deterministically via sessionStorage before loading app
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'try { sessionStorage.setItem("darayi_splashed", "1"); } catch (e) {}'
    });

    // 1. Open Home page and verify currency/price list + flags + sparklines
    await cdp.navigate(`${baseUrl}/`);
    await cdp.waitFor(
      `() => {
        const home = document.getElementById('home');
        const cards = document.querySelectorAll('#featuredGrid article');
        const firstPrice = cards[0]?.textContent || '';
        const sparksRendered = document.querySelectorAll('#featuredGrid svg path').length;
        return home?.classList.contains('active') && cards.length >= 9 && firstPrice.includes('293,210') && sparksRendered >= 9;
      }`,
      12000,
      'Home view with 9 priced featured cards and sparklines'
    );

    const homeState = await cdp.eval(() => {
      const cards = [...document.querySelectorAll('#featuredGrid article')];
      const flagImgs = [...document.querySelectorAll('#featuredGrid img')] as HTMLImageElement[];
      const brokenImgs = flagImgs.filter((img) => img.complete && img.naturalWidth === 0).length;
      const usdCard = cards.find((el) => el.getAttribute('data-detail') === 'usd');
      const btcCard = cards.find((el) => el.getAttribute('data-detail') === 'btc');
      return {
        title: document.title,
        brandTitle: document.querySelector('#homeTopbar .brand-title')?.textContent?.trim() || '',
        cardCount: cards.length,
        usdText: usdCard?.textContent || '',
        btcText: btcCard?.textContent || '',
        flagImgCount: flagImgs.length,
        brokenImgs,
        sparkPathCount: document.querySelectorAll('#featuredGrid svg path').length,
        statusConnected: document.getElementById('homeServerStatus')?.classList.contains('is-online') || false,
        overflowX: document.documentElement.scrollWidth > window.innerWidth
      };
    });

    assert.match(homeState.title, /مالِت|Malet/);
    assert.equal(homeState.brandTitle.replace(/\s+/g, ' ').trim(), 'Malet | مالِت');
    assert.equal(homeState.cardCount, 16);
    assert.ok(homeState.usdText.includes('293,210'), `USD card must show formatted 293,210, got: ${homeState.usdText}`);
    assert.ok(homeState.btcText.includes('47,550.5'), `BTC card must show formatted 47,550.5, got: ${homeState.btcText}`);
    assert.ok(homeState.flagImgCount >= 7, 'Expected flag/crypto icons rendered in featured grid');
    assert.equal(homeState.brokenImgs, 0, 'Expected zero broken icon images on Home');
    assert.ok(homeState.sparkPathCount >= 9, 'Expected SVG sparklines rendered on featured cards');
    assert.equal(homeState.statusConnected, true, 'Server status pill must report connected');
    assert.equal(homeState.overflowX, false, 'Desktop home view must have zero horizontal overflow');

    // 2. Open Asset Detail modal + verify chart SVG & interactive range switch
    await cdp.eval(() => {
      const card = document.querySelector('#featuredGrid article[data-detail="usd"]') as HTMLElement | null;
      card?.click();
    });
    await cdp.waitFor(
      `() => {
        const modal = document.getElementById('modalBackdrop');
        const chartPaths = document.querySelectorAll('#detailChart svg path');
        return modal?.classList.contains('open') && chartPaths.length > 0;
      }`,
      10000,
      'USD detail modal and SVG chart'
    );

    const detail1D = await cdp.eval(() => ({
      title: document.getElementById('modalTitle')?.textContent?.trim() || '',
      metaText: document.getElementById('detailSourceMeta')?.textContent || '',
      pathCount: document.querySelectorAll('#detailChart svg path').length,
      buyText: document.getElementById('detailBuy')?.textContent?.trim() || '',
      alertLabel: document.getElementById('detailAlert')?.getAttribute('aria-label') || '',
      watchLabel: document.getElementById('detailWatch')?.getAttribute('aria-label') || ''
    }));
    assert.equal(detail1D.title, 'دلار آمریکا');
    assert.ok(detail1D.metaText.includes('منبع قیمت'), 'Detail modal must render source metadata');
    assert.ok(detail1D.pathCount >= 1, 'Detail modal 1D chart must draw SVG path(s)');
    assert.equal(detail1D.buyText, 'خرید');
    assert.ok(detail1D.alertLabel.includes('هشدار'));
    assert.ok(detail1D.watchLabel.includes('واچ‌لیست'));

    // Switch detail chart range to 1W and confirm /api/history?id=usd&range=1W is fetched & rendered
    const historyCountBefore1W = apiHistoryUrls.length;
    await cdp.eval(() => {
      const btn = document.querySelector('#detailRanges [data-detail-range="1W"]') as HTMLButtonElement | null;
      btn?.click();
    });
    await cdp.waitFor(
      `() => {
        const activeBtn = document.querySelector('#detailRanges button.active');
        const note = document.getElementById('detailNote')?.textContent || '';
        return activeBtn?.getAttribute('data-detail-range') === '1W' && document.querySelectorAll('#detailChart svg path').length > 0 && !note.includes('در حال بارگذاری');
      }`,
      10000,
      '1W detail chart update'
    );
    assert.ok(
      apiHistoryUrls.slice(historyCountBefore1W).some((u) => u.includes('id=usd') && u.includes('range=1W')),
      'Switching to 1W range must request /api/history?id=usd&range=1W'
    );

    // Close modal via close button
    await cdp.eval(() => (document.getElementById('closeModal') as HTMLElement | null)?.click());
    await cdp.waitFor(
      `() => !document.getElementById('modalBackdrop')?.classList.contains('open')`,
      5000,
      'Detail modal close'
    );

    // 3. Navigate to Market page + verify list, filter, and search behavior
    await cdp.eval(() => (document.querySelector('button[data-page="market"]') as HTMLElement | null)?.click());
    await cdp.waitFor(
      `() => document.getElementById('market')?.classList.contains('active') && document.querySelectorAll('#marketGrid article').length >= 10`,
      8000,
      'Market view populated'
    );

    const initialMarketCount = await cdp.eval(() => document.querySelectorAll('#marketGrid article').length);

    // Category filter: Crypto only
    await cdp.eval(() => (document.querySelector('#marketFilters [data-filter="crypto"]') as HTMLElement | null)?.click());
    const cryptoOnly = await cdp.eval(() => ({
      count: document.querySelectorAll('#marketGrid article').length,
      ids: [...document.querySelectorAll('#marketGrid article')].map((el) => el.getAttribute('data-detail'))
    }));
    assert.ok(cryptoOnly.count > 0 && cryptoOnly.count < initialMarketCount, 'Crypto filter must narrow market items');
    assert.ok(cryptoOnly.ids.includes('btc'), 'Crypto filter must include BTC');
    assert.equal(cryptoOnly.ids.includes('usd'), false, 'Crypto filter must exclude fiat USD');

    // Reset filter to All
    await cdp.eval(() => (document.querySelector('#marketFilters [data-filter="all"]') as HTMLElement | null)?.click());

    // Live Search: type "BTC" into #marketSearch
    await cdp.eval(() => {
      const inp = document.getElementById('marketSearch') as HTMLInputElement;
      inp.value = 'BTC';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const searchBtc = await cdp.eval(() => ({
      count: document.querySelectorAll('#marketGrid article').length,
      ids: [...document.querySelectorAll('#marketGrid article')].map((el) => el.getAttribute('data-detail'))
    }));
    assert.ok(searchBtc.count >= 1 && searchBtc.count < initialMarketCount, 'Search "BTC" must filter market grid');
    assert.ok(searchBtc.ids.includes('btc'), 'Search "BTC" must include BTC card');

    // Clear search
    await cdp.eval(() => {
      const inp = document.getElementById('marketSearch') as HTMLInputElement;
      inp.value = '';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // 4. Currency Converter interactive calculation & swap
    const convInitial = await cdp.eval(() => ({
      from: document.getElementById('convFromBtn')?.textContent?.trim() || '',
      to: document.getElementById('convToBtn')?.textContent?.trim() || '',
      val: document.getElementById('convValue')?.textContent?.trim() || ''
    }));
    assert.ok(convInitial.val && convInitial.val !== '—', 'Converter must compute initial value');

    await cdp.eval(() => {
      const inp = document.getElementById('convAmount') as HTMLInputElement;
      inp.value = '10';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const convTen = await cdp.eval(() => ({
      val: document.getElementById('convValue')?.textContent?.trim() || ''
    }));
    const parseGrouped = (s: string) => Number(s.replace(/,/g, ''));
    const v1 = parseGrouped(convInitial.val);
    const v10 = parseGrouped(convTen.val);
    assert.ok(v1 > 0 && Math.abs(v10 - v1 * 10) < 0.01, `Converter 10x amount mismatch: 1x=${v1}, 10x=${v10}`);

    // Swap currencies and verify inverse calculation updates
    await cdp.eval(() => (document.getElementById('convSwapBtn') as HTMLElement | null)?.click());
    const convSwapped = await cdp.eval(() => ({
      from: document.getElementById('convFromBtn')?.textContent?.trim() || '',
      to: document.getElementById('convToBtn')?.textContent?.trim() || '',
      val: document.getElementById('convValue')?.textContent?.trim() || ''
    }));
    assert.equal(convSwapped.from, convInitial.to, 'Swap button must swap source asset');
    assert.equal(convSwapped.to, convInitial.from, 'Swap button must swap destination asset');
    assert.notEqual(convSwapped.val, convTen.val, 'Swap button must recalculate converted value');

    // 5. Portfolio view: add holding, verify total value & transaction count, verify persistence across reload
    await cdp.eval(() => (document.querySelector('button[data-page="portfolio"]') as HTMLElement | null)?.click());
    await cdp.waitFor(
      `() => document.getElementById('portfolio')?.classList.contains('active')`,
      5000,
      'Portfolio view active'
    );

    await cdp.eval(() => (document.getElementById('addHolding') as HTMLElement | null)?.click());
    await cdp.waitFor(
      `() => document.getElementById('modalBackdrop')?.classList.contains('open') && !!document.getElementById('buyQty')`,
      5000,
      'Buy modal open'
    );

    // Select USD asset option via full asset sheet, test interactive Jalali calendar, Use Current Price, and live total with native input
    const buyV2Check = await cdp.eval(() => {
      const watchFilterExists = Boolean(document.querySelector('#marketFilters [data-filter="watch"]'));
      const modalEl = document.querySelector('#modalBackdrop .modal') as HTMLElement | null;
      const modalHeight = modalEl ? modalEl.getBoundingClientRect().height : 0;
      const viewportH = window.innerHeight || 0;
      const keypadExists = Boolean(document.getElementById('buyKeypad'));

      const pickerBtn = document.getElementById('assetPickerBtn') as HTMLElement | null;
      const assetSheet = document.getElementById('buyAssetSheet') as HTMLElement | null;
      pickerBtn?.click();
      const assetSheetOpened = Boolean(assetSheet && !assetSheet.hidden);
      const usdOpt = document.querySelector('#assetPickerList [data-pick-asset="usd"]') as HTMLElement | null;
      usdOpt?.click();
      const assetSheetClosed = Boolean(assetSheet && assetSheet.hidden);

      // Test interactive Jalali calendar sheet
      const dateTrigger = document.getElementById('buyDateTrigger') as HTMLElement | null;
      const calSheet = document.getElementById('buyCalendarSheet') as HTMLElement | null;
      dateTrigger?.click();
      const calOpened = Boolean(calSheet && !calSheet.hidden && document.querySelectorAll('#calDaysGrid [data-cal-day]').length >= 29);
      const day10 = document.querySelector('#calDaysGrid [data-cal-day="10"]') as HTMLElement | null;
      day10?.click();
      const calClosedAfterPick = Boolean(calSheet && calSheet.hidden);
      const pickedDisplay = document.getElementById('buyDateDisplay')?.textContent?.trim() || '';
      dateTrigger?.click();
      (document.getElementById('calTodayBtn') as HTMLElement | null)?.click();

      // Test Use Current Price button & native input live calculation
      (document.getElementById('priceNow') as HTMLElement | null)?.click();
      const currentPriceApplied = (document.getElementById('buyPrice') as HTMLInputElement).value;
      const qtyInp = document.getElementById('buyQty') as HTMLInputElement;
      const priceInp = document.getElementById('buyPrice') as HTMLInputElement;
      qtyInp.value = '25';
      qtyInp.dispatchEvent(new Event('input', { bubbles: true }));
      const liveQty = qtyInp.value;
      const totalPaidLive = document.getElementById('buyTotalPaid')?.textContent?.trim() || '';

      // Set final test values qty=100, buyPrice=250000 and submit
      qtyInp.value = '100';
      qtyInp.dispatchEvent(new Event('input', { bubbles: true }));
      priceInp.value = '250000';
      priceInp.dispatchEvent(new Event('input', { bubbles: true }));
      (document.getElementById('buySubmit') as HTMLElement | null)?.click();
      return {
        watchFilterExists,
        keypadExists,
        modalCompact: modalHeight > 0 && modalHeight < viewportH * 0.85,
        assetSheetOpened,
        assetSheetClosed,
        calOpened,
        calClosedAfterPick,
        pickedDisplay,
        currentPriceApplied,
        liveQty,
        totalPaidLive
      };
    });
    assert.equal(buyV2Check.watchFilterExists, false, 'Market filters must not include watchlist tab');
    assert.equal(buyV2Check.keypadExists, false, 'Buy modal must not include built-in keypad');
    assert.equal(buyV2Check.modalCompact, true, 'Buy modal must stay compact rather than fullscreen');
    assert.equal(buyV2Check.assetSheetOpened, true, 'Clicking asset selector must open full asset list sheet');
    assert.equal(buyV2Check.assetSheetClosed, true, 'Selecting asset must close asset list sheet');
    assert.equal(buyV2Check.calOpened, true, 'Clicking date card must open interactive Jalali calendar');
    assert.equal(buyV2Check.calClosedAfterPick, true, 'Picking a Jalali calendar day must close calendar sheet');
    assert.ok(buyV2Check.pickedDisplay.includes('۱۰'), `Expected picked Jalali day ۱۰, got: ${buyV2Check.pickedDisplay}`);
    assert.equal(buyV2Check.currentPriceApplied, '293,210', 'Use Current Price button must fill USD live price');
    assert.equal(buyV2Check.liveQty, '25', 'Amount input must accept decimal value');
    assert.ok(buyV2Check.totalPaidLive.includes('7,330,250'), `Expected live Amount Paid for 25 * 293,210, got: ${buyV2Check.totalPaidLive}`);

    await cdp.waitFor(
      `() => !document.getElementById('modalBackdrop')?.classList.contains('open') && document.querySelectorAll('#holdings .holding').length === 1`,
      6000,
      'Holding added to portfolio'
    );

    const portfolioAfterAdd = await cdp.eval(() => {
      const diffEl = document.querySelector('#holdings .holding-price-diff');
      const diffValEl = document.querySelector('#holdings .holding-diff-val');
      const diffPctEl = document.querySelector('#holdings .holding-diff-pct');
      const pctGapPx = diffValEl && diffPctEl
        ? Math.round((diffPctEl.getBoundingClientRect().left - diffValEl.getBoundingClientRect().right) * 10) / 10
        : 0;
      return {
        valueText: document.getElementById('portfolioValue')?.textContent || '',
        plText: document.getElementById('portfolioPL')?.textContent || '',
        countText: document.getElementById('holdingCount')?.textContent || '',
        holdingsCount: document.querySelectorAll('#holdings .holding').length,
        hasDiffElements: Boolean(diffEl && diffValEl && diffPctEl),
        pctGapPx
      };
    });
    // 100 USD * 293,210 = 29,321,000; cost = 25,000,000 -> PL = +4,321,000
    assert.ok(portfolioAfterAdd.valueText.includes('29,321,000'), `Expected portfolio value 29,321,000, got: ${portfolioAfterAdd.valueText}`);
    assert.ok(portfolioAfterAdd.plText.includes('4,321,000'), `Expected portfolio P/L 4,321,000, got: ${portfolioAfterAdd.plText}`);
    assert.equal(portfolioAfterAdd.holdingsCount, 1);
    assert.equal(portfolioAfterAdd.hasDiffElements, true, 'Holding row must separate diff value and diff pct spans');
    assert.ok(portfolioAfterAdd.pctGapPx >= 4, `Expected visual gap >= 4px between P/L amount and pct, got: ${portfolioAfterAdd.pctGapPx}`);

    // 6. Theme toggle (Dark default -> Light -> Persistence across reload -> Dark)
    await cdp.eval(() => (document.querySelector('button[data-page="home"]') as HTMLElement | null)?.click());
    const initialDarkState = await cdp.eval(() => ({
      theme: document.documentElement.dataset.theme,
      bodyBg: getComputedStyle(document.body).backgroundColor
    }));
    assert.equal(initialDarkState.theme, 'dark', 'Default initial theme must be dark');
    assert.equal(initialDarkState.bodyBg, 'rgb(11, 14, 17)', 'Dark theme must apply matte carbon background');

    await cdp.eval(() => (document.getElementById('themeBtn') as HTMLElement | null)?.click());
    const lightState = await cdp.eval(() => ({
      theme: document.documentElement.dataset.theme,
      bodyBg: getComputedStyle(document.body).backgroundColor
    }));
    assert.equal(lightState.theme, 'light', 'Theme toggle must set data-theme="light"');

    // Reload page and verify both light theme and portfolio holding persisted in localStorage
    await cdp.navigate(`${baseUrl}/`);
    await cdp.waitFor(
      `() => document.documentElement.dataset.theme === 'light' && document.querySelectorAll('#featuredGrid article').length === 16`,
      10000,
      'Persisted light theme after reload'
    );

    await cdp.eval(() => (document.querySelector('button[data-page="portfolio"]') as HTMLElement | null)?.click());
    const persistedHolding = await cdp.eval(() => ({
      valueText: document.getElementById('portfolioValue')?.textContent || '',
      holdingsCount: document.querySelectorAll('#holdings .holding').length
    }));
    assert.equal(persistedHolding.holdingsCount, 1, 'Portfolio holding must persist across page reload');
    assert.ok(persistedHolding.valueText.includes('29,321,000'));

    // Toggle back to dark theme cleanly
    await cdp.eval(() => (document.querySelector('button[data-page="home"]') as HTMLElement | null)?.click());
    await cdp.eval(() => (document.getElementById('themeBtn') as HTMLElement | null)?.click());
    const darkTheme = await cdp.eval(() => ({
      theme: document.documentElement.dataset.theme,
      bodyBg: getComputedStyle(document.body).backgroundColor
    }));
    assert.equal(darkTheme.theme, 'dark', 'Theme toggle must switch back to dark');
    assert.equal(darkTheme.bodyBg, 'rgb(11, 14, 17)', 'Dark theme must restore matte carbon background');

    // 6.5 Stage 1 smart polling check in real browser: quick tab resume triggers 0 /api/prices calls, manual refresh button stays responsive
    const stage1Check = await cdp.eval(async () => {
      const origFetch = window.fetch.bind(window);
      let priceFetches = 0;
      window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const u = typeof input === 'string' ? input : (input instanceof Request ? input.url : String(input));
        if (u.includes('/api/prices')) priceFetches++;
        return origFetch(input, init);
      };
      try {
        // Dispatch visibilitychange while snapshot is fresh -> must NOT fetch /api/prices
        document.dispatchEvent(new Event('visibilitychange'));
        await new Promise((r) => setTimeout(r, 150));
        const fetchesAfterResume = priceFetches;

        // Navigate to Market and click real #refreshBtn to confirm manual refresh button remains interactive
        (document.querySelector('button[data-page="market"]') as HTMLElement | null)?.click();
        const refreshBtn = document.getElementById('refreshBtn') as HTMLButtonElement | null;
        const hadRefreshBtn = Boolean(refreshBtn);
        refreshBtn?.click();
        await new Promise((r) => setTimeout(r, 1200));
        const buttonReenabled = Boolean(refreshBtn && !refreshBtn.disabled);
        (document.querySelector('button[data-page="home"]') as HTMLElement | null)?.click();
        return {
          fetchesAfterResume,
          hadRefreshBtn,
          buttonReenabled
        };
      } finally {
        window.fetch = origFetch;
      }
    });
    assert.equal(stage1Check.fetchesAfterResume, 0, 'Returning to tab while snapshot is fresh must trigger 0 /api/prices fetches');
    assert.equal(stage1Check.hadRefreshBtn, true, 'Manual #refreshBtn must exist on Market page');
    assert.equal(stage1Check.buttonReenabled, true, 'Manual #refreshBtn must complete refresh cycle and re-enable cleanly');

    // 7. Mobile viewport layout check (390x844)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true
    });
    const mobileOverflow = await cdp.eval(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(mobileOverflow, false, 'Mobile viewport (390x844) must have zero horizontal overflow');

    // 8. Verify zero JS errors & zero failed critical network requests throughout all journeys
    assert.deepEqual(pageErrors, [], `Unexpected browser runtime exceptions: ${JSON.stringify(pageErrors)}`);
    assert.deepEqual(consoleErrors, [], `Unexpected browser console.error logs: ${JSON.stringify(consoleErrors)}`);
    assert.deepEqual(failedRequests, [], `Unexpected failed same-origin requests: ${JSON.stringify(failedRequests)}`);
  } finally {
    await cdp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('ui-e2e (Stage 5): admin overview and sources tab honestly display REST sync and active Nobitex WebSocket controls', async () => {
  const browserBin = findHeadlessBrowserBinary();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'darayi-ui-stage5-'));
  const nowSec = Math.floor(Date.now() / 1000);
  const { items, sparks } = buildSeedMarketData(nowSec);

  const instance = await createPreviewApp({
    rootDir: ROOT_DIR,
    dataDir,
    env: { ADMIN_SECRET: 'Stage5UiAdminSecret#2026' },
    loadDiskCaches: false
  });
  instance.ctx.cachedPrices = {
    version: KV_SNAPSHOT_VERSION,
    snapshotId: `ui_s5_${nowSec}`,
    snapshotSeq: 1,
    updatedAt: nowSec,
    checkedAt: nowSec,
    items,
    feeds: { nerkhara: { ok: true, pingMs: 90, at: nowSec }, kucoin: { ok: true, pingMs: 80, at: nowSec } }
  };
  instance.ctx.cachedSparks = {
    version: SPARKS_SNAPSHOT_VERSION,
    snapshotId: `ui_s5_sparks_${nowSec}`,
    snapshotSeq: 1,
    updatedAt: nowSec,
    checkedAt: nowSec,
    sparks
  };

  const server = await new Promise<import('node:http').Server>((resolve) => {
    const srv = instance.app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  const cdp = await MiniCdpClient.launch(browserBin);
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  cdp.on('Runtime.exceptionThrown', (params) => {
    pageErrors.push(params?.exceptionDetails?.exception?.description || params?.exceptionDetails?.text || 'Runtime error');
  });
  cdp.on('Runtime.consoleAPICalled', (params) => {
    if (params?.type === 'error') {
      consoleErrors.push((params.args || []).map((a: any) => a.value ?? a.description ?? '').join(' '));
    }
  });

  try {
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'try { sessionStorage.setItem("darayi_splashed", "1"); } catch (e) {}'
    });
    await cdp.navigate(`${baseUrl}/`);
    await cdp.waitFor(
      `() => document.querySelectorAll('#featuredGrid article').length >= 9`,
      10000,
      'Home loaded'
    );

    // Wait for authConfig bootstrap so Claim Admin UI is available, then authenticate via real UI modal
    await cdp.waitFor(
      `() => Boolean(window.authConfig && window.authConfig.canClaimPrimaryAdmin)`,
      10000,
      'authConfig loaded with canClaimPrimaryAdmin'
    );
    await cdp.eval(() => {
      (document.getElementById('loginBtn') as HTMLButtonElement | null)?.click();
    });
    await cdp.waitFor(
      `() => Boolean(document.getElementById('goClaimAdmin'))`,
      10000,
      'Claim admin button visible in auth modal'
    );
    await cdp.eval(() => {
      (document.getElementById('goClaimAdmin') as HTMLButtonElement | null)?.click();
    });
    await cdp.waitFor(
      `() => Boolean(document.getElementById('aSecret'))`,
      10000,
      'Claim admin form rendered'
    );
    await cdp.eval(() => {
      (document.getElementById('aName') as HTMLInputElement).value = 'مدیر تست';
      (document.getElementById('aEmail') as HTMLInputElement).value = 'ui-stage5-admin@darayi.test';
      (document.getElementById('aPass') as HTMLInputElement).value = 'Stage5Password#123';
      (document.getElementById('aSecret') as HTMLInputElement).value = 'Stage5UiAdminSecret#2026';
      (document.getElementById('aSubmit') as HTMLButtonElement | null)?.click();
    });

    // Wait for claim-admin to auto-navigate to Admin Overview and hydrate live feeds table
    await cdp.waitFor(
      `() => {
        const adminActive = document.getElementById('admin')?.classList.contains('active');
        const body = document.getElementById('adminFeedsTableBody')?.textContent || '';
        return Boolean(adminActive) && body.includes('KuCoin Tickers API') && body.includes('Nobitex USDT/IRT WebSocket');
      }`,
      10000,
      'Admin Overview live feeds table hydrated'
    );

    const overviewDom = await cdp.eval(() => {
      const kpiText = document.querySelector('#adminTabContent .admin-metrics-grid')?.textContent || '';
      const rows = [...document.querySelectorAll('#adminFeedsTableBody tr')];
      const nobitexRow = rows.find((r) => (r.textContent || '').includes('Nobitex USDT/IRT WebSocket'));
      const kucoinRow = rows.find((r) => (r.textContent || '').includes('KuCoin Tickers API'));
      return {
        hasFakeBinanceWs: kpiText.includes('وب‌سوکت بایننس') || kpiText.includes('Stream Active (1s)'),
        syncModeText: document.getElementById('kpiSyncMode')?.textContent?.trim() || '',
        nobitexText: nobitexRow?.textContent || '',
        nobitexPillClass: nobitexRow?.querySelector('.status-pill')?.className || '',
        kucoinPillClass: kucoinRow?.querySelector('.status-pill')?.className || '',
        overflowX: document.documentElement.scrollWidth > window.innerWidth
      };
    });

    assert.equal(overviewDom.hasFakeBinanceWs, false, 'Admin Overview must NOT render fake Binance WebSocket KPI');
    assert.equal(overviewDom.syncModeText, 'اسنپ‌شات REST');
    assert.ok(overviewDom.nobitexPillClass.includes('active'), `Expected Nobitex WS pill to have active class, got: ${overviewDom.nobitexPillClass}`);
    assert.ok(overviewDom.nobitexText.includes('WebSocket نوبیتکس فعال'), `Expected active Nobitex WS text, got: ${overviewDom.nobitexText}`);
    assert.ok(overviewDom.kucoinPillClass.includes('active'), 'Active REST feeds must still display active pill');
    assert.equal(overviewDom.overflowX, false);

    // Switch to api_feeds tab -> sources subview and inspect Nobitex WS controls
    await cdp.eval(() => {
      const btn = document.querySelector('#adminTabs [data-admin-tab="api_feeds"]') as HTMLElement | null;
      btn?.click();
    });
    await cdp.waitFor(
      `() => Boolean(document.querySelector('[data-subview="sources"]'))`,
      10000,
      'Admin api_feeds subnav rendered'
    );
    await cdp.eval(() => {
      const subBtn = document.querySelector('[data-subview="sources"]') as HTMLElement | null;
      subBtn?.click();
    });
    await cdp.waitFor(
      `() => (document.getElementById('adminTabContent')?.textContent || '').includes('Nobitex USDT/IRT WebSocket') && !!document.querySelector('[data-src-toggle="f_nobitex_ws"]')`,
      10000,
      'Admin sources subview loaded'
    );

    const feedsTabDom = await cdp.eval(() => {
      const toggleBtn = document.querySelector('[data-src-toggle="f_nobitex_ws"]') as HTMLButtonElement | null;
      const testBtn = document.querySelector('[data-src-test="f_nobitex_ws"]') as HTMLButtonElement | null;
      const pingCell = document.querySelector('[data-ping-cell="f_nobitex_ws"]')?.textContent?.trim() || '';
      const kucoinToggle = document.querySelector('[data-src-toggle="f_kucoin"]') as HTMLButtonElement | null;
      const kucoinTest = document.querySelector('[data-src-test="f_kucoin"]') as HTMLButtonElement | null;
      return {
        toggleDisabled: Boolean(toggleBtn?.disabled),
        toggleOn: Boolean(toggleBtn?.classList.contains('on')),
        testDisabled: Boolean(testBtn?.disabled),
        pingCell,
        kucoinToggleOn: Boolean(kucoinToggle?.classList.contains('on')),
        kucoinTestDisabled: Boolean(kucoinTest?.disabled),
        hasInternalSocketText: (document.getElementById('adminTabContent')?.textContent || '').includes('Internal / Socket')
      };
    });

    assert.equal(feedsTabDom.toggleDisabled, false, 'Supported Nobitex WS toggle switch must be enabled');
    assert.equal(feedsTabDom.toggleOn, true, 'Supported Nobitex WS toggle switch must default to ON');
    assert.equal(feedsTabDom.testDisabled, false, 'Supported Nobitex WS ping test button must be enabled');
    assert.ok(feedsTabDom.pingCell.length > 0, 'Nobitex WS ping cell must render cleanly');
    assert.equal(feedsTabDom.kucoinToggleOn, true, 'KuCoin REST feed must remain active');
    assert.equal(feedsTabDom.kucoinTestDisabled, false, 'KuCoin REST ping test button must remain enabled');
    assert.equal(feedsTabDom.hasInternalSocketText, false);

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  } finally {
    await cdp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
