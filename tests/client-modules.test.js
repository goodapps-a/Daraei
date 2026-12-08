import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as esbuild from 'esbuild';
import {
  CLIENT_APP_MARKER,
  CLIENT_APP_MODULES,
  CLIENT_SPLASH_MARKER,
  CLIENT_SPLASH_MODULE,
  CLIENT_STYLE_FILES,
  CLIENT_STYLE_MARKER
} from '../src/client/manifest.js';
import {
  assembleFrontendHtml,
  getFrontendLatestMtimeMs,
  getFrontendSourceFiles,
  validateFrontendManifest
} from '../src/client/assemble.js';
import { checkFileScope } from '../scripts/check-scope.mjs';
import { buildProject } from '../scripts/build.mjs';
import { extractInlineScriptBodies } from '../src/shared/security/index.js';

const ROOT_DIR = process.cwd();

function sha256(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function listFilesRecursive(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

test('client-modules: src/index.html is a clean HTML shell and all manifest modules exist without orphans', () => {
  const shellPath = path.join(ROOT_DIR, 'src', 'index.html');
  const shell = fs.readFileSync(shellPath, 'utf8');
  const shellLines = shell.split('\n').length;

  assert.ok(shellLines < 600, `Expected slim src/index.html shell (<600 lines), got ${shellLines}`);
  assert.ok(shell.includes(CLIENT_STYLE_MARKER), 'src/index.html must include @CLIENT_STYLES marker');
  assert.ok(shell.includes(CLIENT_APP_MARKER), 'src/index.html must include @CLIENT_APP_BUNDLE marker');
  assert.ok(shell.includes(CLIENT_SPLASH_MARKER), 'src/index.html must include @CLIENT_COIN_SPLASH marker');
  assert.equal(/\bon(?:error|submit|click|load|change|input)\s*=\s*["']/.test(shell), false, 'HTML shell must contain zero inline on*= handlers');

  // Essential DOM landmarks remain intact in the HTML shell
  for (const id of [
    'coin-splash',
    'homeTopbar',
    'homeServerStatus',
    'home',
    'market',
    'portfolio',
    'admin',
    'featuredGrid',
    'marketGrid',
    'modalBackdrop',
    'modalBody',
    'toast'
  ]) {
    assert.ok(shell.includes(`id="${id}"`), `Missing essential DOM landmark id="${id}" in src/index.html`);
  }

  // Every file under src/client/ is accounted for (manifest + assemble + declared modules)
  const expectedRelSet = new Set([
    'src/client/manifest.js',
    'src/client/assemble.js',
    ...CLIENT_STYLE_FILES.map((s) => s.path),
    ...CLIENT_APP_MODULES.map((m) => m.path),
    CLIENT_SPLASH_MODULE.path
  ]);
  const actualFiles = listFilesRecursive(path.join(ROOT_DIR, 'src', 'client')).map((f) =>
    path.relative(ROOT_DIR, f).replace(/\\/g, '/')
  );
  for (const rel of actualFiles) {
    assert.ok(expectedRelSet.has(rel), `Orphaned file found under src/client/: ${rel}`);
  }
  for (const rel of expectedRelSet) {
    const full = path.join(ROOT_DIR, rel);
    assert.ok(fs.existsSync(full), `Expected client module missing: ${rel}`);
    assert.ok(fs.statSync(full).size > 0, `Client module must not be empty: ${rel}`);
  }
});

test('client-modules: manifest forms a strictly acyclic topological DAG with verified provides declarations', () => {
  const report = validateFrontendManifest(ROOT_DIR);
  assert.equal(report.ok, true);
  assert.equal(report.styleCount, CLIENT_STYLE_FILES.length);
  assert.equal(report.appModuleCount, CLIENT_APP_MODULES.length);
  assert.ok(report.appModuleCount >= 10, 'Expected cohesive multi-module frontend decomposition');
  assert.ok(report.styleCount >= 5, 'Expected modular CSS extraction');

  // Explicit independent DFS cycle + topological order verification
  const indexById = new Map(CLIENT_APP_MODULES.map((m, idx) => [m.id, idx]));
  for (const mod of CLIENT_APP_MODULES) {
    for (const dep of mod.depends) {
      assert.ok(indexById.has(dep), `Unknown dependency "${dep}" in module "${mod.id}"`);
      assert.ok(
        indexById.get(dep) < indexById.get(mod.id),
        `Topological order violation: "${mod.id}" depends on "${dep}"`
      );
    }
  }

  // Verify getFrontendSourceFiles & mtime helper cover every tracked source file
  const srcFiles = getFrontendSourceFiles();
  assert.equal(srcFiles.length, 1 + CLIENT_STYLE_FILES.length + CLIENT_APP_MODULES.length + 1);
  assert.ok(getFrontendLatestMtimeMs(ROOT_DIR) > 0, 'Expected positive latest mtimeMs across frontend sources');
});

test('client-modules: every JS module parses cleanly standalone with esbuild and every CSS stylesheet has balanced braces', () => {
  const allJsModules = [...CLIENT_APP_MODULES, CLIENT_SPLASH_MODULE];
  for (const mod of allJsModules) {
    const full = path.join(ROOT_DIR, mod.path);
    const code = fs.readFileSync(full, 'utf8');
    assert.doesNotThrow(
      () => {
        esbuild.transformSync(code, {
          loader: 'js',
          target: 'es2022',
          sourcefile: mod.path
        });
      },
      `Standalone esbuild syntax check failed for ${mod.path}`
    );
  }

  for (const style of CLIENT_STYLE_FILES) {
    const full = path.join(ROOT_DIR, style.path);
    const css = fs.readFileSync(full, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    let depth = 0;
    for (const ch of css) {
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      assert.ok(depth >= 0, `Unexpected closing brace in ${style.path}`);
    }
    assert.equal(depth, 0, `Unclosed CSS block(s) in ${style.path}: depth=${depth}`);
  }
});

test('client-modules: assembled HTML preserves exact 6 inline scripts, CSP hashes, required globals, and passes checkFileScope', () => {
  const assembled = assembleFrontendHtml(ROOT_DIR);
  assert.equal(assembled.includes(CLIENT_STYLE_MARKER), false, 'Assembled HTML must not retain @CLIENT_STYLES');
  assert.equal(assembled.includes(CLIENT_APP_MARKER), false, 'Assembled HTML must not retain @CLIENT_APP_BUNDLE');
  assert.equal(assembled.includes(CLIENT_SPLASH_MARKER), false, 'Assembled HTML must not retain @CLIENT_COIN_SPLASH');

  // Exact 6 inline scripts for strict CSP hash parity
  const bodies = extractInlineScriptBodies(assembled);
  assert.equal(bodies.length, 6, `Expected 6 inline <script> blocks in assembled HTML, got ${bodies.length}`);

  // Required global exports & critical entry hooks preserved
  for (const token of [
    'window.escapeHtml=',
    'window.handleFlagImgError=',
    'window.cryptoIcons =',
    'window.onSplashDone =',
    'w.CoinSplash={run:run}',
    'function renderPortfolio(',
    'async function afterLogin(',
    'async function loadPrices(',
    'async function loadSparks(',
    'async function checkSession('
  ]) {
    assert.ok(assembled.includes(token), `Missing required global/hook in assembled HTML: ${token}`);
  }

  // Scope & syntax check across all 6 assembled inline scripts via esbuild + tsc --checkJs
  const scopeReport = checkFileScope(path.join(ROOT_DIR, 'src', 'index.html'));
  assert.equal(scopeReport.scriptCount, 6);
  assert.equal(scopeReport.syntaxErrors.length, 0, `Unexpected syntax errors: ${JSON.stringify(scopeReport.syntaxErrors)}`);
  assert.equal(scopeReport.scopeErrors.length, 0, `Unexpected scope errors: ${JSON.stringify(scopeReport.scopeErrors)}`);
  assert.equal(scopeReport.ok, true);
});

test('client-modules: offline flags, PWA manifest icons, SW precache paths, and deterministic build assembly stay intact without source mutation', async () => {
  const publicDir = path.join(ROOT_DIR, 'public');
  const flagsDir = path.join(publicDir, 'logos', 'flags');
  const flagFiles = fs.readdirSync(flagsDir).filter((f) => f.endsWith('.svg')).sort();
  assert.equal(flagFiles.length, 38, `Expected 38 fiat SVG flags in public/logos/flags, got ${flagFiles.length}`);

  // Verify Service Worker STATIC_ASSETS all exist in public/ (excluding '/')
  const swSrc = fs.readFileSync(path.join(publicDir, 'sw.js'), 'utf8');
  const swMatch = swSrc.match(/STATIC_ASSETS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(swMatch, 'public/sw.js must define STATIC_ASSETS');
  const swAssets = [...swMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(swAssets.length >= 6, 'Expected at least 6 precached SW assets');
  for (const assetPath of swAssets) {
    if (assetPath === '/') continue;
    const diskPath = path.join(publicDir, assetPath.replace(/^\//, ''));
    assert.ok(fs.existsSync(diskPath), `SW precache asset missing in public/: ${assetPath}`);
  }

  // Verify PWA manifest icons exist in public/
  const manifest = JSON.parse(fs.readFileSync(path.join(publicDir, 'manifest.webmanifest'), 'utf8'));
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3);
  for (const icon of manifest.icons) {
    const diskPath = path.join(publicDir, String(icon.src).replace(/^\//, ''));
    assert.ok(fs.existsSync(diskPath), `Manifest icon missing in public/: ${icon.src}`);
  }

  // Verify isolated buildProject produces byte-for-byte deterministic index.html & worker.js without mutating any frontend source
  const sourceHashesBefore = new Map(
    getFrontendSourceFiles().map((rel) => [rel, sha256(fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8'))])
  );

  const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'darayi-p6-a-'));
  const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'darayi-p6-b-'));
  try {
    const resA = await buildProject({ rootDir: ROOT_DIR, distDir: tmpA, silent: true });
    const resB = await buildProject({ rootDir: ROOT_DIR, distDir: tmpB, silent: true });

    assert.equal(resA.scriptHashCount, 6);
    assert.equal(resA.flagCount, 38);
    assert.equal(resB.scriptHashCount, 6);

    const htmlA = fs.readFileSync(path.join(tmpA, 'index.html'), 'utf8');
    const htmlB = fs.readFileSync(path.join(tmpB, 'index.html'), 'utf8');
    const workerA = fs.readFileSync(path.join(tmpA, 'worker.js'), 'utf8');
    const workerB = fs.readFileSync(path.join(tmpB, 'worker.js'), 'utf8');

    assert.equal(sha256(htmlA), sha256(htmlB), 'Assembled dist/index.html must be byte-for-byte deterministic');
    assert.equal(sha256(workerA), sha256(workerB), 'Bundled dist/worker.js must be byte-for-byte deterministic');
    assert.equal(htmlA.includes(CLIENT_STYLE_MARKER), false);
    assert.equal(htmlA.includes(CLIENT_APP_MARKER), false);
    assert.equal(htmlA.includes(CLIENT_SPLASH_MARKER), false);
    assert.equal(extractInlineScriptBodies(htmlA).length, 6);

    // Verify zero mutation across src/index.html and all src/client/ modules
    for (const [rel, beforeHash] of sourceHashesBefore.entries()) {
      const afterHash = sha256(fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8'));
      assert.equal(afterHash, beforeHash, `Build unexpectedly modified frontend source file: ${rel}`);
    }
  } finally {
    fs.rmSync(tmpA, { recursive: true, force: true });
    fs.rmSync(tmpB, { recursive: true, force: true });
  }
});

test('client-modules (Stage 1): snapshot-based price polling, bounded backoff, visibility-resume guards, and 4-minute account sync', async () => {
  const vm = await import('node:vm');
  const pricesSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/client/market/prices.js'), 'utf8');
  const syncSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/client/auth/sync.js'), 'utf8');
  const bootstrapSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/client/app/bootstrap.js'), 'utf8');

  // 1. Fixed 30s price polling and 45s pollRemote intervals must no longer exist in bootstrap
  assert.equal(/setInterval\([^)]*loadPrices\(\)[^)]*30000/.test(bootstrapSrc), false, 'Fixed 30s loadPrices interval must be removed');
  assert.equal(/setInterval\([^)]*pollRemote\(\)[^)]*45000/.test(bootstrapSrc), false, 'Fixed 45s pollRemote interval must be removed');
  assert.ok(bootstrapSrc.includes('shouldFetchPricesOnResume()'), 'visibilitychange/online must use shouldFetchPricesOnResume()');
  assert.ok(bootstrapSrc.includes('shouldPollRemoteOnResume()'), 'visibilitychange/online must use shouldPollRemoteOnResume()');
  assert.ok(bootstrapSrc.includes('clearPricePollTimer()'), 'hidden/offline must pause price poll timer');
  assert.ok(bootstrapSrc.includes('clearAccountPollTimer()'), 'hidden/offline must pause account poll timer');

  // 2. Load pure Stage 1 helpers from prices.js into an isolated VM
  const helperStart = pricesSrc.indexOf('const PRICE_CRON_INTERVAL_S = 300;');
  const helperEnd = pricesSrc.indexOf('function isConnectionFreshForSmartRefresh()', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart, 'Stage 1 price scheduling helpers must exist in prices.js');

  const scheduledTimers = [];
  let nextTimerId = 1;
  const clearedTimers = [];
  const priceCtx = {
    Math,
    Number,
    Date,
    Boolean,
    Infinity,
    document: { hidden: false },
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      scheduledTimers.push({ id, fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      clearedTimers.push(id);
    },
    loadPrices: () => {}
  };
  vm.createContext(priceCtx);
  vm.runInContext(pricesSrc.slice(helperStart, helperEnd), priceCtx);

  const nowMs = 1_750_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);

  // 2a. Fresh snapshot with ageSec=40 schedules ~(300 - 40)s + jitter(8..24s) = 268s..284s
  const delayMinJitter = priceCtx.computeNextPricePollDelayMs({
    nowMs,
    ageSec: 40,
    checkedAtSec: nowSec - 40,
    stale: false,
    unavailable: false,
    randFn: () => 0
  });
  const delayMaxJitter = priceCtx.computeNextPricePollDelayMs({
    nowMs,
    ageSec: 40,
    checkedAtSec: nowSec - 40,
    stale: false,
    unavailable: false,
    randFn: () => 1
  });
  assert.equal(delayMinJitter, 268000);
  assert.equal(delayMaxJitter, 284000);

  // 2b. Clock-skew immunity: even if client clock is 1 hour ahead of checkedAtSec, explicit ageSec=40 wins
  const delaySkewed = priceCtx.computeNextPricePollDelayMs({
    nowMs: nowMs + 3600_000,
    ageSec: 40,
    checkedAtSec: nowSec - 40,
    stale: false,
    unavailable: false,
    randFn: () => 0.5
  });
  assert.equal(delaySkewed, 276000);

  // 2c. Near end of 5-minute window (ageSec=295) respects minimum delay (>=15s)
  const delayNearBoundary = priceCtx.computeNextPricePollDelayMs({
    nowMs,
    ageSec: 295,
    stale: false,
    unavailable: false,
    randFn: () => 0
  });
  assert.equal(delayNearBoundary, 15000);

  // 2d. Overdue / stale / empty snapshot uses bounded escalating backoff (45s -> 90s -> 180s -> 300s + jitter)
  const stale1 = priceCtx.computeNextPricePollDelayMs({ nowMs, ageSec: 320, stale: true, staleAttempts: 1, randFn: () => 0 });
  const stale2 = priceCtx.computeNextPricePollDelayMs({ nowMs, ageSec: 380, stale: true, staleAttempts: 2, randFn: () => 0 });
  const stale3 = priceCtx.computeNextPricePollDelayMs({ nowMs, ageSec: 480, stale: true, staleAttempts: 3, randFn: () => 0 });
  const stale4 = priceCtx.computeNextPricePollDelayMs({ nowMs, ageSec: 900, stale: true, staleAttempts: 10, randFn: () => 0 });
  assert.equal(stale1, 48000);
  assert.equal(stale2, 93000);
  assert.equal(stale3, 183000);
  assert.equal(stale4, 303000);

  // 2e. Fetch failures: cold start 1st failure = 3s; subsequent failures = bounded exponential backoff capped at 300s + jitter
  const coldFail1 = priceCtx.computeNextPricePollDelayMs({ nowMs, failed: true, hasFreshPrices: false, consecutiveFails: 1, manual: false, randFn: () => 0 });
  const warmFail1 = priceCtx.computeNextPricePollDelayMs({ nowMs, failed: true, hasFreshPrices: true, consecutiveFails: 1, manual: false, randFn: () => 0 });
  const warmFail3 = priceCtx.computeNextPricePollDelayMs({ nowMs, failed: true, hasFreshPrices: true, consecutiveFails: 3, manual: false, randFn: () => 0 });
  const warmFail9 = priceCtx.computeNextPricePollDelayMs({ nowMs, failed: true, hasFreshPrices: true, consecutiveFails: 9, manual: false, randFn: () => 0 });
  assert.equal(coldFail1, 3000);
  assert.equal(warmFail1, 18000);
  assert.equal(warmFail3, 63000);
  assert.equal(warmFail9, 303000);

  // 2f. Visibility resume guard: MUST NOT re-fetch fresh snapshot when returning to tab before next 5-min due time
  assert.equal(
    priceCtx.shouldFetchPricesOnResume({
      nowMs: nowMs + 25_000,
      nextDueAtMs: nowMs + 260_000,
      lastFetchAtMs: nowMs,
      hasFreshPrices: true,
      connected: true,
      stale: false
    }),
    false,
    'Returning to tab after 25s when snapshot is fresh for 4+ more minutes must NOT re-fetch'
  );
  // MUST fetch when returning after due time passed
  assert.equal(
    priceCtx.shouldFetchPricesOnResume({
      nowMs: nowMs + 265_000,
      nextDueAtMs: nowMs + 260_000,
      lastFetchAtMs: nowMs,
      hasFreshPrices: true,
      connected: true,
      stale: false
    }),
    true,
    'Returning to tab after 5-minute snapshot due time must fetch'
  );
  // Stale snapshot throttled to 45s on tab switch
  assert.equal(
    priceCtx.shouldFetchPricesOnResume({
      nowMs: nowMs + 20_000,
      nextDueAtMs: nowMs + 48_000,
      lastFetchAtMs: nowMs,
      hasFreshPrices: true,
      connected: true,
      stale: true
    }),
    false
  );
  assert.equal(
    priceCtx.shouldFetchPricesOnResume({
      nowMs: nowMs + 50_000,
      nextDueAtMs: nowMs + 48_000,
      lastFetchAtMs: nowMs,
      hasFreshPrices: true,
      connected: true,
      stale: true
    }),
    true
  );

  // 2g. Hidden tab must never arm a background timer
  priceCtx.document.hidden = true;
  assert.equal(priceCtx.scheduleNextPricePoll(60000), 0);
  assert.equal(scheduledTimers.length, 0);
  priceCtx.document.hidden = false;
  const armed = priceCtx.scheduleNextPricePoll(270000);
  assert.equal(armed, 270000);
  assert.equal(scheduledTimers.length, 1);

  // 3. Load account sync scheduling helpers from auth/sync.js into an isolated VM
  const syncHelperStart = syncSrc.indexOf('const ACCOUNT_POLL_INTERVAL_MS=');
  const syncHelperEnd = syncSrc.indexOf('function normalizeFeaturedForSig(', syncHelperStart);
  assert.ok(syncHelperStart >= 0 && syncHelperEnd > syncHelperStart, 'Stage 1 account sync helpers must exist in auth/sync.js');

  const acctTimers = [];
  const syncCtx = {
    Math,
    Number,
    Date,
    Boolean,
    state: { dirty: false, remoteRevision: 10, user: { remote: true, email: 'u@example.com' } },
    document: { hidden: false },
    setTimeout: (fn, ms) => {
      acctTimers.push({ fn, ms });
      return acctTimers.length;
    },
    clearTimeout: () => {},
    pollRemote: () => {}
  };
  vm.createContext(syncCtx);
  vm.runInContext(syncSrc.slice(syncHelperStart, syncHelperEnd), syncCtx);

  assert.equal(vm.runInContext('ACCOUNT_POLL_INTERVAL_MS', syncCtx), 240000, 'Account poll interval must be 4 minutes (240000ms)');
  assert.equal(vm.runInContext('ACCOUNT_RESUME_MIN_GAP_MS', syncCtx), 60000, 'Account visibility resume gap must be 60 seconds');

  // Guest user never polls
  assert.equal(
    syncCtx.shouldPollRemoteOnResume({ nowMs: nowMs + 120_000, lastPollAtMs: nowMs, isLoggedIn: false }),
    false
  );
  // Dirty or conflicted local state never polls
  assert.equal(
    syncCtx.shouldPollRemoteOnResume({ nowMs: nowMs + 120_000, lastPollAtMs: nowMs, isLoggedIn: true, dirty: true }),
    false
  );
  assert.equal(
    syncCtx.shouldPollRemoteOnResume({ nowMs: nowMs + 120_000, lastPollAtMs: nowMs, isLoggedIn: true, conflict: true }),
    false
  );
  // Returning after 20s does NOT poll; returning after 65s DOES poll
  assert.equal(
    syncCtx.shouldPollRemoteOnResume({ nowMs: nowMs + 20_000, lastPollAtMs: nowMs, isLoggedIn: true }),
    false
  );
  assert.equal(
    syncCtx.shouldPollRemoteOnResume({ nowMs: nowMs + 65_000, lastPollAtMs: nowMs, isLoggedIn: true }),
    true
  );

  // Guest user does not arm account timer; logged-in visible user arms 240s timer
  syncCtx.state.user = null;
  assert.equal(syncCtx.scheduleNextAccountPoll(), 0);
  assert.equal(acctTimers.length, 0);
  syncCtx.state.user = { remote: true, email: 'u@example.com' };
  assert.equal(syncCtx.scheduleNextAccountPoll(), 240000);
  assert.equal(acctTimers.length, 1);
  assert.equal(acctTimers[0].ms, 240000);
});

test('client-modules (Stage 5): admin panel and CSP headers honestly report REST polling and mark Nobitex WebSocket as unsupported/inactive', () => {
  const assembled = assembleFrontendHtml(ROOT_DIR);
  const headersRaw = fs.readFileSync(path.join(ROOT_DIR, 'public', '_headers'), 'utf8');
  const panelSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'client', 'admin', 'panel.js'), 'utf8');

  assert.equal(assembled.includes('وب‌سوکت بایننس'), false, 'Fake Binance WebSocket KPI card must be removed');
  assert.equal(assembled.includes('Stream Active (1s)'), false, 'Fake 1s stream label must be removed');
  assert.equal(assembled.includes('Internal / Socket'), false, 'Fake Internal / Socket placeholder must be removed');
  assert.equal(/new\s+WebSocket\s*\(/.test(assembled), false, 'Client bundle must contain zero WebSocket instantiations');
  assert.equal(/wss:\/\/stream\.binance\.com|wss:\/\/data-stream\.binance\.vision/.test(headersRaw), false, 'public/_headers must not retain dead Binance WebSocket URLs');
  assert.ok(panelSrc.includes('getFeedStatusMeta'), 'panel.js must evaluate per-feed status cleanly');
  assert.ok(panelSrc.includes('بدون اتصال WebSocket'), 'panel.js must display honest unsupported WebSocket label');
});

