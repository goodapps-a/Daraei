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
