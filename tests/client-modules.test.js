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
  assert.equal(flagFiles.length, 39, `Expected 39 fiat SVG flags in public/logos/flags, got ${flagFiles.length}`);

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
    assert.equal(resA.flagCount, 39);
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

test('client-modules (Fix H): offline & hidden-tab suppress all retries, complete sparks stop retrying, and account/session cleanup clears timers', async () => {
  const vm = await import('node:vm');
  const pricesSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/client/market/prices.js'), 'utf8');
  const historySrc = fs.readFileSync(path.join(ROOT_DIR, 'src/client/charts/history.js'), 'utf8');
  const syncSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/client/auth/sync.js'), 'utf8');
  const modalsSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/client/auth/modals.js'), 'utf8');
  const bootstrapSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/client/app/bootstrap.js'), 'utf8');

  // 1. Static lifecycle wiring verification across bootstrap, sync, and modals
  assert.ok(
    /addEventListener\('online',\s*\(\)\s*=>\s*\{\s*updateTrust\(\);\s*if\s*\(\s*document\.hidden\s*\)\s*return;/.test(bootstrapSrc),
    'online listener must bail out when document.hidden is true'
  );
  assert.ok(
    /addEventListener\('offline',\s*\(\)\s*=>\s*\{[\s\S]*?clearPricePollTimer\(\);[\s\S]*?clearAccountPollTimer\(\);[\s\S]*?clearSparksRetryTimer\(\);/.test(bootstrapSrc),
    'offline listener must cancel price, account, and sparks retry timers'
  );
  assert.ok(
    /document\.addEventListener\('visibilitychange',\s*\(\)\s*=>\s*\{\s*if\s*\(\s*document\.hidden\s*\)\s*\{[\s\S]*?clearPricePollTimer\(\);[\s\S]*?clearAccountPollTimer\(\);[\s\S]*?clearSparksRetryTimer\(\);[\s\S]*?return;\s*\}\s*updateTrust\(\);\s*if\s*\(\s*navigator\.onLine\s*===\s*false\s*\)\s*return;/.test(bootstrapSrc),
    'visibilitychange must cancel all timers when hidden and refuse resume when offline'
  );
  assert.ok(
    /function switchAccountContext\([\s\S]*?clearAccountPollTimer\(\);/.test(syncSrc),
    'switchAccountContext must call clearAccountPollTimer()'
  );
  assert.ok(
    /\$\('#logoutBtn'\)\.onclick[\s\S]*?clearAccountPollTimer\(\);/.test(modalsSrc),
    'logoutBtn must call clearAccountPollTimer()'
  );
  assert.equal(modalsSrc.includes('id="delAccount"'), false, 'delAccount button must remain removed from profile modal');
  assert.ok(
    /\$\('#clearData'\)\.onclick[\s\S]*?clearAccountPollTimer\(\);/.test(bootstrapSrc),
    'clearData must call clearAccountPollTimer()'
  );

  // 2. Runtime VM test for prices.js + charts/history.js retry behavior
  const priceHelperStart = pricesSrc.indexOf('const PRICE_CRON_INTERVAL_S = 300;');
  const priceHelperEnd = pricesSrc.indexOf('function isConnectionFreshForSmartRefresh()', priceHelperStart);
  const sparksStart = historySrc.indexOf('function scheduleSparksRetry()');
  const sparksEnd = historySrc.indexOf('const preloadedIconUrls = new Set();', sparksStart);
  assert.ok(priceHelperStart >= 0 && priceHelperEnd > priceHelperStart);
  assert.ok(sparksStart >= 0 && sparksEnd > sparksStart);

  const activeTimers = new Map();
  let nextTid = 1;
  let loadPricesCalls = 0;
  let apiSparksMode = 'complete';
  let apiSparksCalls = 0;

  const ctx = {
    Math,
    Number,
    Date,
    Boolean,
    Object,
    Array,
    Infinity,
    AbortSignal: { timeout: () => undefined },
    document: { hidden: false },
    navigator: { onLine: true },
    setTimeout: (fn, ms) => {
      const id = nextTid++;
      activeTimers.set(id, { id, fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      activeTimers.delete(id);
    },
    loadPrices: () => {
      loadPricesCalls++;
    },
    api: async (url) => {
      if (url === '/api/sparks') {
        apiSparksCalls++;
        if (apiSparksMode === 'complete') {
          return {
            ok: true,
            snapshotId: 'snap-complete',
            snapshotStatus: 'fresh',
            stale: false,
            incomplete: false,
            unavailable: false,
            sparks: { usd: { p: [[1775600000, 90000], [1775600300, 90100]], r: '1D', s: 'd1_intraday' } }
          };
        }
        if (apiSparksMode === 'incomplete') {
          return {
            ok: true,
            snapshotId: 'snap-inc',
            snapshotStatus: 'fresh',
            stale: false,
            incomplete: true,
            unavailable: false,
            sparks: { usd: { p: [[1775600000, 90000], [1775600300, 90100]], r: '1D', s: 'd1_intraday' } }
          };
        }
        throw new Error('network_offline');
      }
      return {};
    },
    applyServerSparks: () => 1,
    hydrateSparks: () => {},
    // Simulate a DOM card whose asset has no sparkline on server
    hasMissingVisibleSparks: () => true
  };
  vm.createContext(ctx);
  vm.runInContext(pricesSrc.slice(priceHelperStart, priceHelperEnd) + '\n' + historySrc.slice(sparksStart, sparksEnd), ctx);

  // 2a. Offline blocks scheduleNextPricePoll and onPriceFetchFailure completely
  ctx.navigator.onLine = false;
  assert.equal(ctx.scheduleNextPricePoll(30000), 0);
  assert.equal(activeTimers.size, 0, 'Offline must not schedule price poll timer');
  ctx.onPriceFetchFailure(false);
  assert.equal(activeTimers.size, 0, 'Offline onPriceFetchFailure must not schedule retry timer');

  // 2b. Offline blocks loadSparks retry scheduling even after error
  apiSparksMode = 'error';
  await ctx.loadSparks(true);
  assert.equal(activeTimers.size, 0, 'Offline loadSparks error must not schedule sparksRetryTimer');

  // 2c. Online & visible: server returning complete snapshot (incomplete: false) stops retrying even if hasMissingVisibleSparks() is true
  ctx.navigator.onLine = true;
  ctx.document.hidden = false;
  apiSparksMode = 'complete';
  await ctx.loadSparks(true);
  assert.equal(activeTimers.size, 0, 'Complete sparks snapshot (incomplete: false) must NOT schedule retries');
  assert.equal(vm.runInContext('sparksRetryCount', ctx), 0);

  // 2d. Online & visible: server returning incomplete: true schedules exactly 1 retry timer (no duplicates)
  apiSparksMode = 'incomplete';
  await ctx.loadSparks(true);
  assert.equal(activeTimers.size, 1, 'Incomplete sparks snapshot should schedule a single retry timer');
  // Calling scheduleSparksRetry again replaces previous timer (still 1 active timer)
  ctx.scheduleSparksRetry();
  assert.equal(activeTimers.size, 1, 'Re-scheduling sparks retry must clear previous timer and avoid duplicates');

  // 2e. If tab becomes hidden before scheduled timer fires, callback does NOT fetch
  const pendingSparksTimer = Array.from(activeTimers.values())[0];
  const callsBeforeHiddenFire = apiSparksCalls;
  ctx.document.hidden = true;
  pendingSparksTimer.fn();
  assert.equal(apiSparksCalls, callsBeforeHiddenFire, 'Hidden tab must suppress scheduled sparks retry callback');

  // 2f. Hidden tab blocks new price poll timer & clears existing timer on clearSparksRetryTimer
  ctx.clearSparksRetryTimer();
  activeTimers.clear();
  assert.equal(ctx.scheduleNextPricePoll(30000), 0, 'Hidden tab must not schedule price poll');
  ctx.document.hidden = false;
  assert.ok(ctx.scheduleNextPricePoll(30000) >= 3000);
  assert.equal(activeTimers.size, 1);
  // If offline occurs before scheduled price poll fires, callback does NOT call loadPrices
  const pendingPriceTimer = Array.from(activeTimers.values())[0];
  ctx.navigator.onLine = false;
  pendingPriceTimer.fn();
  assert.equal(loadPricesCalls, 0, 'Offline state must suppress scheduled price poll callback');

  // 3. Account poll timer respects offline & hidden states too
  const syncHelperStart = syncSrc.indexOf('const ACCOUNT_POLL_INTERVAL_MS=');
  const syncHelperEnd = syncSrc.indexOf('function normalizeFeaturedForSig(', syncHelperStart);
  const acctTimers = new Map();
  let acctNextId = 1;
  let pollRemoteCalls = 0;
  const syncCtx = {
    Math,
    Number,
    Date,
    Boolean,
    state: { dirty: false, remoteRevision: 5, user: { remote: true, email: 'user@example.com' } },
    document: { hidden: false },
    navigator: { onLine: false },
    setTimeout: (fn, ms) => {
      const id = acctNextId++;
      acctTimers.set(id, { id, fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      acctTimers.delete(id);
    },
    pollRemote: () => {
      pollRemoteCalls++;
    }
  };
  vm.createContext(syncCtx);
  vm.runInContext(syncSrc.slice(syncHelperStart, syncHelperEnd), syncCtx);

  assert.equal(syncCtx.scheduleNextAccountPoll(), 0, 'Offline must not schedule account poll');
  assert.equal(acctTimers.size, 0);
  syncCtx.navigator.onLine = true;
  assert.equal(syncCtx.scheduleNextAccountPoll(), 240000);
  assert.equal(acctTimers.size, 1);
  // Firing callback after going offline does not call pollRemote
  const acctTimer = Array.from(acctTimers.values())[0];
  syncCtx.navigator.onLine = false;
  acctTimer.fn();
  assert.equal(pollRemoteCalls, 0, 'Offline state must suppress scheduled account poll callback');
});

test('client-modules (Storefront Parity): loadChart opens 1D and holiday 1W charts with 0 network requests and 100% sparkline point parity', async () => {
  const vm = await import('node:vm');
  const engineSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/client/charts/engine.js'), 'utf8');
  const historySrc = fs.readFileSync(path.join(ROOT_DIR, 'src/client/charts/history.js'), 'utf8');
  const now = Math.floor(Date.now() / 1000);
  const btcPts = Array.from({ length: 48 }, (_, i) => [now - (48 - i) * 1800, 94000 + i * 40]);
  const goldHolidayPts = Array.from({ length: 24 }, (_, i) => [now - (24 - i) * 14400, 6200000 + i * 8000]);

  let apiCalls = 0;
  let lastPaintedPts = null;
  let lastSparkPts = null;
  const activeBtns = [
    { dataset: { detailRange: '1D' }, classes: new Set(['active']), classList: { toggle(c, on) { if (on) activeBtns[0].classes.add(c); else activeBtns[0].classes.delete(c); } } },
    { dataset: { detailRange: '1W' }, classes: new Set(), classList: { toggle(c, on) { if (on) activeBtns[1].classes.add(c); else activeBtns[1].classes.delete(c); } } }
  ];
  const fakeChartBox = { innerHTML: '' };
  const fakeNote = { textContent: '' };
  const fakeStart = { textContent: '' };
  const fakeMeta = { innerHTML: '' };
  const fakeHdr = { innerHTML: '', className: '' };

  const assetsMap = {
    btc: { id: 'btc', cat: 'crypto', currency: 'USDT', price: btcPts[btcPts.length - 1][1], source: 'kucoin', updatedAt: now - 30, change: 2.1, stale: false },
    gold18: { id: 'gold18', cat: 'gold', currency: 'IRT', price: goldHolidayPts[goldHolidayPts.length - 1][1], source: 'nerkhara', updatedAt: now - 30, change: 1.4, stale: false }
  };

  const ctx = {
    Math,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
    Date,
    Boolean,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    window: { innerHeight: 800, addEventListener() {} },
    document: { hidden: false, querySelector: () => null, querySelectorAll: () => [] },
    navigator: { onLine: true },
    $: (sel) => {
      if (sel === '#detailChart') return fakeChartBox;
      if (sel === '#detailNote') return fakeNote;
      if (sel === '#detailRangeStart') return fakeStart;
      if (sel === '#detailSourceMeta') return fakeMeta;
      if (sel === '#detailHeaderChange') return fakeHdr;
      return null;
    },
    $$: (sel) => (sel === '#detailRanges button' ? activeBtns : []),
    asset: (id) => assetsMap[id],
    quote: (_a, n) => String(n),
    fmtPctSign: (v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`,
    escapeHtml: (s) => String(s),
    formatApiSourceName: (s) => String(s),
    formatRelativeDate: () => 'هم‌اکنون',
    isClientTehranMarketOpen: () => true,
    isStale: () => false,
    uid: () => 'u1',
    paintChart: (_box, pts) => { lastPaintedPts = pts; },
    paintLivePrices: () => {},
    getCountryFlag: () => '',
    getCryptoIcon: () => '',
    lastFilteredMarket: [],
    marketLimit: 20,
    checkMarketAutoLoad: () => {},
    serverSparksMap: {
      btc: { r: '1D', p: btcPts, s: 'kucoin', u: 'kucoin' },
      gold18: { r: '1W', p: goldHolidayPts, s: 'd1_intraday', u: 'nerkhara' }
    },
    serverSparksLoadedOnce: true,
    serverSparksUnavailable: false,
    serverSparksStatus: 'fresh',
    serverSparksStale: false,
    sparksJob: null,
    sparksRetryCount: 0,
    sparksRetryTimer: 0,
    lastSparksLoadedAt: Date.now(),
    lastSparksSnapshotId: 'sp_1',
    api: async () => {
      apiCalls++;
      return { points: [] };
    }
  };
  vm.createContext(ctx);
  vm.runInContext(engineSrc + '\n' + historySrc, ctx);

  // Wrap paintChart & chartSVG AFTER engineSrc defines them so we capture exact points
  ctx.paintChart = (_box, pts) => { lastPaintedPts = pts; };
  const origChartSvg = ctx.chartSVG;
  ctx.chartSVG = (pts, color, fill, sparkMode, range, isDom, splitTs) => {
    if (sparkMode) lastSparkPts = pts;
    return origChartSvg(pts, color, fill, sparkMode, range, isDom, splitTs);
  };

  // 1. BTC: mini sparkline and opened 1D detail chart render IDENTICAL points with 0 network calls!
  ctx.renderSparkFromPoints('btc', btcPts, '1D', true, {
    source: 'kucoin',
    chartSource: 'kucoin',
    isDomestic: false,
    isPrecomputedSpark: true
  });
  await ctx.loadChart(assetsMap.btc, '1D', true);
  assert.equal(apiCalls, 0, 'Opening 1D detail chart when serverSparksMap is loaded MUST make 0 API requests');
  assert.deepEqual(lastPaintedPts, lastSparkPts, 'Opened 1D detail chart points MUST match mini sparkline 100%');

  // 2. Domestic holiday fallback: gold18 sparkline is 1W -> opening 1D with allowFallback=true switches to 1W with 0 API calls & identical points!
  ctx.renderSparkFromPoints('gold18', goldHolidayPts, '1W', true, {
    source: 'd1_intraday',
    chartSource: 'nerkhara',
    isDomestic: true,
    isPrecomputedSpark: true
  });
  await ctx.loadChart(assetsMap.gold18, '1D', true);
  assert.equal(apiCalls, 0, 'Opening domestic holiday fallback chart MUST make 0 API requests');
  assert.equal(activeBtns[1].classes.has('active'), true, 'Holiday fallback must activate 1W range tab');
  assert.deepEqual(lastPaintedPts, lastSparkPts, 'Opened holiday fallback chart points MUST match mini sparkline 100%');
});

test('client-modules: shorter chart loading label, 3Y range button, and unified resolution labels (1D=5m/1h, 3D=1h, 1W=4h, 1M=8h, 1Y=1d, 3Y=3d)', async () => {
  const vm = await import('node:vm');
  const historySrc = fs.readFileSync(path.join(ROOT_DIR, 'src/client/charts/history.js'), 'utf8');
  const modalSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/client/ui/navigation-modals.js'), 'utf8');
  assert.ok(historySrc.includes('در حال بارگذاری نمودار…'), 'history.js must use concise chart loading label');
  assert.equal(historySrc.includes('راستی‌آزمایی'), false, 'history.js loading label must no longer mention راستی‌آزمایی');
  assert.ok(modalSrc.includes('در حال بارگذاری نمودار…'), 'navigation-modals.js must use concise detailNote loading label');
  assert.equal(modalSrc.includes('راستی‌آزمایی'), false, 'navigation-modals.js detailNote must no longer mention راستی‌آزمایی');
  assert.ok(modalSrc.includes('data-detail-range="3Y">۳ سال</button>'), 'Detail modal must include 3Y range tab button');

  const ctx = {
    window: { addEventListener: () => {} },
    document: { querySelectorAll: () => [], hidden: false },
    navigator: { onLine: true },
    Map, Set, Math, Date, Number, String, Boolean, Object, Array
  };
  vm.createContext(ctx);
  vm.runInContext(historySrc, ctx);

  assert.equal(ctx.formatChartResolutionLabel('5m', '1D', false, 'btc'), '۵ دقیقه‌ای');
  assert.equal(ctx.formatChartResolutionLabel('1h', '1D', true, 'usd'), '۱ ساعته');
  assert.equal(ctx.formatChartResolutionLabel('', '1D', false, 'usdt'), '۱ ساعته');
  assert.equal(ctx.formatChartResolutionLabel('1h', '3D', false, 'btc'), '۱ ساعته');
  assert.equal(ctx.formatChartResolutionLabel('4h', '1W', false, 'btc'), '۴ ساعته');
  assert.equal(ctx.formatChartResolutionLabel('8h', '1M', false, 'btc'), '۸ ساعته');
  assert.equal(ctx.formatChartResolutionLabel('1d', '1Y', false, 'btc'), 'روزانه');
  assert.equal(ctx.formatChartResolutionLabel('3d', '3Y', false, 'btc'), '۳ روزه');
  assert.equal(ctx.formatChartResolutionLabel('', '3Y', true, 'usd'), '۳ روزه');
  assert.equal(ctx.getClientHistoryTtlMs('3Y'), 43200000);
});

test('client-modules: sparkline chartSVG applies identical gap segmentation and canonical meta as 1D detail chart', async () => {
  const vm = await import('node:vm');
  const engineSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/client/charts/engine.js'), 'utf8');
  let seq = 0;
  const ctx = {
    uid: () => `t${++seq}`,
    asset: (id) => ({ id, cat: id === 'btc' ? 'crypto' : 'fx', currency: id === 'btc' ? 'USDT' : 'IRT', source: 'kucoin' }),
    isClientTehranMarketOpen: () => true,
    isStale: () => false,
    Map, Set, Math, Date, Number, String, Boolean, Object, Array
  };
  vm.createContext(ctx);
  vm.runInContext(engineSrc, ctx);

  // Crypto 1D series with an 8-hour gap (> 21600s threshold) separating 2 multi-point segments + 1 isolated point
  const t0 = 1765000000;
  const gappedPts = [
    [t0, 100],
    [t0 + 1800, 105],
    [t0 + 3600, 103],
    [t0 + 3600 + 28800, 110],
    [t0 + 3600 + 30600, 112],
    [t0 + 3600 + 30600 + 28800, 115]
  ];
  const sparkSvg = ctx.chartSVG(gappedPts, '#10b981', true, true, '1D', false);
  const detailSvg = ctx.chartSVG(gappedPts, '#10b981', true, false, '1D', false);

  const countMoveCommands = (svg) => {
    const strokeMatch = svg.match(/<path d="([^"]+)" fill="none"/);
    return strokeMatch ? (strokeMatch[1].match(/M/g) || []).length : 0;
  };
  assert.equal(countMoveCommands(sparkSvg), 2, 'Sparkline stroke path must break into 2 disconnected segments across gaps');
  assert.equal(countMoveCommands(detailSvg), 2, 'Detail 1D stroke path must break into 2 disconnected segments across gaps');
  assert.ok(sparkSvg.includes('r="1.8"'), 'Sparkline must render isolated single-point dot just like detail chart');
  assert.ok(sparkSvg.includes('r="6.5"') && sparkSvg.includes('r="3.2"'), 'Sparkline pulsing end-dot halo and core radii must match enlarged sizes');
  assert.ok(detailSvg.includes('r="3"'), 'Detail chart must render isolated single-point dot');

  // Canonical spark meta normalizes entry.s into chartSource when entry.u is omitted
  const meta = ctx.buildCanonicalSparkMeta('btc', { r: '1D', s: 'kucoin', p: gappedPts });
  assert.equal(meta.chartSource, 'kucoin', 'buildCanonicalSparkMeta must derive chartSource from entry.s when entry.u is missing');
  assert.equal(meta.isDomestic, false);
});

test('client-modules: compact buyForm uses native decimal inputs, site palette, Jalali calendar, full asset sheet, and no watchlist market filter', () => {
  const modalSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/client/ui/navigation-modals.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/client/styles/modals-forms.css'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/index.html'), 'utf8');
  for (const token of [
    'id="assetPickerBtn"',
    'id="buyAssetSheet"',
    'id="buyDateTrigger"',
    'id="buyCalendarSheet"',
    'id="calDaysGrid"',
    'id="calTodayBtn"',
    'id="buyCurrentPriceVal"',
    'id="priceNow"',
    'استفاده از قیمت فعلی',
    'id="buyTotalPaid"',
    'inputmode="decimal"',
    'id="buySubmit"'
  ]) {
    assert.ok(modalSrc.includes(token), `navigation-modals.js buyForm must include ${token}`);
  }
  assert.ok(!modalSrc.includes('id="buyKeypad"'), 'navigation-modals.js buyForm must not render custom keypad');
  assert.ok(!cssSrc.includes('.buy-keypad'), 'modals-forms.css must not include custom keypad styles');
  assert.ok(!htmlSrc.includes('data-filter="watch"'), 'index.html market filters must not include watchlist tab');
  for (const cls of ['.buy-v2', '.buy-current-box', '.buy-use-current-btn', '.buy-sheet-overlay', '.jalali-cal-grid']) {
    assert.ok(cssSrc.includes(cls), `modals-forms.css must define ${cls}`);
  }
});

test('client-modules: missing left history draws flat dashed line, Arabic/Persian unavailable label, and keeps left gap non-scrubbable', async () => {
  const vm = await import('node:vm');
  const engineSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/client/charts/engine.js'), 'utf8');
  let seq = 0;
  const ctx = {
    uid: () => `m${++seq}`,
    asset: (id) => ({ id, cat: 'currency', currency: 'IRT', source: 'nerkhara' }),
    isClientTehranMarketOpen: () => true,
    isStale: () => false,
    Map, Set, Math, Date, Number, String, Boolean, Object, Array
  };
  vm.createContext(ctx);
  vm.runInContext(engineSrc, ctx);

  const endTs = 1790000000;
  const startTs = endTs - 259200; // 3D window
  // Real points only exist for the most recent 24h (left 2 days missing)
  const partialPts = [
    [endTs - 86400, 91000],
    [endTs - 43200, 91500],
    [endTs, 92000]
  ];
  const info = ctx.getMissingLeftHistoryInfo(partialPts, { range: '3D', isDomestic: true, rangeStartTs: startTs, rangeEndTs: endTs });
  assert.equal(info.hasMissingLeft, true, '3D series starting 2 days late must detect missing left history');
  const geom = ctx.chartGeometry(partialPts, { t0Override: info.rangeStartTs, t1Override: info.rangeEndTs });
  assert.ok(geom[0][0] > 400, `Earliest real point X (${geom[0][0]}) must sit on right third of canvas when left 2/3 is missing`);
  const svg = ctx.chartSVG(partialPts, '#16865b', true, false, '3D', true, null, { rangeStartTs: startTs, rangeEndTs: endTs });
  assert.ok(svg.includes('class="chart-missing-history-line"'), 'SVG must render flat dashed missing-history line');
  assert.ok(svg.includes(`x1="8" y1="${geom[0][1]}" x2="${geom[0][0]}" y2="${geom[0][1]}"`), 'Missing line must connect left edge horizontally at earliest real price Y');
  assert.ok(engineSrc.includes('تاریخچه موجود نیست'), 'engine.js must render تاریخچه موجود نیست indicator');
  assert.ok(engineSrc.includes('if (missingInfo.hasMissingLeft && rawX < minX - 4)'), 'Scrubbing into missing left zone must hide tooltip and crosshair');
});

test('client-modules: Malet rebrand, Dashboard header title, PWA manifest name, and LTR letter-by-letter splash', () => {
  const htmlSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/index.html'), 'utf8');
  const splashSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/client/splash/coin-splash.js'), 'utf8');
  const publicSplashSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/coin-splash.js'), 'utf8');
  const webManifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'public/manifest.webmanifest'), 'utf8'));

  const modalsCss = fs.readFileSync(path.join(ROOT_DIR, 'src/client/styles/modals-forms.css'), 'utf8');
  const darkCss = fs.readFileSync(path.join(ROOT_DIR, 'src/client/styles/theme-dark.css'), 'utf8');
  const navModalsSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/client/ui/navigation-modals.js'), 'utf8');

  assert.ok(htmlSrc.includes('<title>مالِت | Malet</title>'));
  assert.ok(htmlSrc.includes('name="apple-mobile-web-app-title" content="Malet"'));
  assert.ok(htmlSrc.includes('<span class="brand-title-en" dir="ltr">Malet</span>'));
  assert.ok(htmlSrc.includes('<span class="brand-title-fa">مالِت</span>'));
  assert.ok(htmlSrc.includes("text: 'Malet'"));
  assert.equal(webManifest.name, 'Malet');
  assert.equal(webManifest.short_name, 'Malet');
  assert.equal(splashSrc, publicSplashSrc, 'src/client/splash/coin-splash.js and public/coin-splash.js must match byte-for-byte');
  assert.ok(splashSrc.includes("direction:'+(isChar?'ltr':'rtl')"), 'Splash wordmark must render LTR for English malet');
  assert.ok(splashSrc.includes("Array.from(rawText)"), 'Splash wordmark must animate letter-by-letter');
  assert.ok(navModalsSrc.includes('class="btn btn-lime detail-buy-btn" id="detailBuy"') || navModalsSrc.includes('id="detailBuy"'));
  assert.ok(navModalsSrc.includes('aria-label="ثبت هشدار قیمت"'));
  assert.ok(modalsCss.includes('.detail-actions .detail-icon-btn'));
  assert.ok(darkCss.includes('#buyAssetSheet .asset-option[aria-checked=true]'));
  assert.equal(darkCss.includes(':root[data-theme=dark] #buySubmit,'), false);

  assert.ok(htmlSrc.includes('<link rel="canonical" href="https://malet.ir/">'));
  assert.ok(htmlSrc.includes('<meta property="og:url" content="https://malet.ir/">'));
  assert.ok(htmlSrc.includes('<meta name="twitter:url" content="https://malet.ir/">'));
  assert.equal(htmlSrc.includes('darayi.clearworks.workers.dev'), false);
  assert.equal(htmlSrc.includes('Maallet.ir'), false);
});

test('client-modules: withCurrent appends continuous domestic live price across API switch while blocking crypto exchange mix', async () => {
  const vm = await import('node:vm');
  const engineSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/client/charts/engine.js'), 'utf8');
  const historySrc = fs.readFileSync(path.join(ROOT_DIR, 'src/client/charts/history.js'), 'utf8');
  const nowSec = Math.floor(Date.now() / 1000);
  const ctx = {
    asset: (id) => (id === 'usd'
      ? { id: 'usd', cat: 'currency', unit: 'IRT', price: 91550, source: 'bonbast', sourceTimestamp: nowSec - 30 }
      : { id: 'btc', cat: 'crypto', crypto: 1, unit: 'USDT', price: 95200, source: 'kucoin', sourceTimestamp: nowSec - 30 }),
    isClientTehranMarketOpen: () => true,
    isStale: () => false,
    window: { addEventListener() {} },
    document: { querySelectorAll: () => [] },
    Map, Set, Math, Date, Number, String, Boolean, Object, Array
  };
  vm.createContext(ctx);
  vm.runInContext(`${engineSrc}\n${historySrc}`, ctx);

  const domPts = [
    [nowSec - 1800, 91300],
    [nowSec - 900, 91450]
  ];
  const mergedDom = ctx.withCurrent(domPts, ctx.asset('usd'), '1D', { isDomestic: true, chartSource: 'nerkhara', source: 'd1_intraday' });
  assert.equal(mergedDom.length, 3, 'Domestic chart from nerkhara must append continuous live bonbast point');
  assert.equal(mergedDom[2][1], 91550);

  const btcPts = [
    [nowSec - 1800, 95000],
    [nowSec - 900, 95100]
  ];
  const isolatedBtc = ctx.withCurrent(btcPts, ctx.asset('btc'), '1D', { isDomestic: false, chartSource: 'okx', source: 'okx' });
  assert.equal(isolatedBtc.length, 2, 'Crypto chart from okx must NOT append live kucoin price');
});




