import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildProject, bundleWorkerSource } from '../scripts/build.mjs';
import { extractInlineScriptBodies } from '../src/modules/security.js';

const rootDir = process.cwd();
const distDir = path.join(rootDir, 'dist');
const distWorkerPath = path.join(distDir, 'worker.js');
const distIndexHtmlPath = path.join(distDir, 'index.html');

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

test('build-contract: dist/worker.js embeds all 39 fiat SVG flags and serves them with image/svg+xml (preserved Test #61 Part 5)', async () => {
  assert.ok(fs.existsSync(distWorkerPath), 'dist/worker.js must exist after build');
  const distWorker = fs.readFileSync(distWorkerPath, 'utf8');
  assert.ok(distWorker.includes('const FLAG_SVGS = '), 'dist/worker.js must embed FLAG_SVGS');
  for (const code of ['us', 'eu', 'gb', 'tr', 'ir', 'ae', 'ca', 'iq', 'pk']) {
    assert.ok(distWorker.includes(`"${code}":"<svg`), `FLAG_SVGS must embed ${code}.svg`);
  }
  const expectedFlagFiles = fs
    .readdirSync(path.join(rootDir, 'public', 'logos', 'flags'))
    .filter((f) => f.endsWith('.svg'));
  assert.equal(expectedFlagFiles.length, 39, 'Expected 39 source fiat flag SVGs');
  for (const f of expectedFlagFiles) {
    const code = f.slice(0, -4).toLowerCase();
    assert.ok(distWorker.includes(`"${code}":"<svg`), `FLAG_SVGS must embed ${f}`);
  }
});

test('build-contract: bundled dist/worker.js is valid ESM with default { fetch, scheduled }, PriceCoordinator, and Wrangler compatibility', async () => {
  assert.ok(fs.existsSync(distWorkerPath), 'dist/worker.js must exist after build');
  const mod = await import(`${pathToFileURL(distWorkerPath).href}?t=${Date.now()}`);

  assert.ok(mod.default && typeof mod.default === 'object', 'dist/worker.js must have a default export object');
  assert.equal(typeof mod.default.fetch, 'function', 'default export must provide fetch()');
  assert.equal(typeof mod.default.scheduled, 'function', 'default export must provide scheduled()');
  assert.equal(typeof mod.PriceCoordinator, 'function', 'dist/worker.js must export PriceCoordinator class');

  // Verify Wrangler configuration points cleanly to dist/worker.js, ./dist, and PriceCoordinator
  const wrangler = fs.readFileSync(path.join(rootDir, 'wrangler.toml'), 'utf8');
  assert.match(wrangler, /main\s*=\s*"dist\/worker\.js"/);
  assert.match(wrangler, /directory\s*=\s*"\.\/dist"/);
  assert.match(wrangler, /class_name\s*=\s*"PriceCoordinator"/);

  // Verify core named Worker exports remain intact
  for (const sym of [
    'ASSETS',
    'CRYPTO_ICONS',
    'getPrices',
    'getSparks',
    'history',
    'runCron',
    'refreshMeta',
    'ensureDatabaseMigrations'
  ]) {
    assert.ok(sym in mod, `dist/worker.js must preserve named export "${sym}"`);
  }
});

test('build-contract: built Worker serves HTML with exact CSP script hashes, manifest, sw.js, coin-splash.js, and static assets', async () => {
  assert.ok(fs.existsSync(distIndexHtmlPath), 'dist/index.html must exist after build');
  const distHtml = fs.readFileSync(distIndexHtmlPath, 'utf8');
  const inlineBodies = extractInlineScriptBodies(distHtml);
  assert.equal(inlineBodies.length, 6, 'dist/index.html must preserve all 6 inline <script> blocks');

  const expectedHashes = inlineBodies.map(
    (body) => `'sha256-${crypto.createHash('sha256').update(body, 'utf8').digest('base64')}'`
  );

  const mod = await import(`${pathToFileURL(distWorkerPath).href}?serve=${Date.now()}`);
  const env = {};
  const ctx = { waitUntil() {} };

  // 1. Main HTML + CSP script hashes
  const htmlRes = await mod.default.fetch(new Request('https://darayi.example/'), env, ctx);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get('content-type') || '', /text\/html/i);
  const csp = htmlRes.headers.get('content-security-policy') || '';
  for (const h of expectedHashes) {
    assert.ok(csp.includes(h), `CSP header must include inline script hash ${h}`);
  }
  assert.equal(await htmlRes.text(), distHtml, 'Worker APP_HTML must match dist/index.html');

  // 2. PWA manifest
  const manifestRes = await mod.default.fetch(new Request('https://darayi.example/manifest.webmanifest'), env, ctx);
  assert.equal(manifestRes.status, 200);
  assert.match(manifestRes.headers.get('content-type') || '', /application\/manifest\+json/i);
  const manifestJson = await manifestRes.json();
  assert.equal(manifestJson.start_url, '/?source=pwa');

  // 3. Service Worker
  const swRes = await mod.default.fetch(new Request('https://darayi.example/sw.js'), env, ctx);
  assert.equal(swRes.status, 200);
  assert.match(swRes.headers.get('content-type') || '', /javascript/i);
  assert.match(await swRes.text(), /darayi-shell-v18/);

  // 4. coin-splash.js
  const splashRes = await mod.default.fetch(new Request('https://darayi.example/coin-splash.js'), env, ctx);
  assert.equal(splashRes.status, 200);
  assert.match(splashRes.headers.get('content-type') || '', /javascript/i);
  assert.match(await splashRes.text(), /CoinSplash/);

  // 5. Fiat flag SVG
  const flagRes = await mod.default.fetch(new Request('https://darayi.example/logos/flags/us.svg'), env, ctx);
  assert.equal(flagRes.status, 200);
  assert.match(flagRes.headers.get('content-type') || '', /image\/svg\+xml/i);
  assert.match(await flagRes.text(), /^<svg/);

  // 6. Required static files copied to dist/ and excluded preview artifacts absent
  for (const rel of [
    'index.html',
    'worker.js',
    'sw.js',
    'manifest.webmanifest',
    'coin-splash.js',
    'coin-face.png',
    'rates-archive.json',
    'icons/icon-192.png',
    'icons/icon-512.png',
    'logos/icons.json',
    'logos/flags/us.svg'
  ]) {
    assert.ok(fs.existsSync(path.join(distDir, rel)), `dist/${rel} must exist after build`);
  }
  assert.equal(
    fs.existsSync(path.join(distDir, 'assets', 'aistudio')),
    false,
    'dist/assets/aistudio must never be included in build output'
  );
});

test('build-contract: esbuild bundler supports nested ES module imports, aliases, and isolated module scopes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'darayi-nested-esm-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'a', 'b'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'a', 'b', 'leaf.js'),
      'const helper = 10;\nexport function compute(x) { return x + helper; }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'a', 'mid.js'),
      'import { compute as leafCompute } from "./b/leaf.js";\nconst helper = 5;\nexport function run(x) { return leafCompute(x) * helper; }\n',
      'utf8'
    );
    const entry = path.join(tmpDir, 'entry.js');
    fs.writeFileSync(
      entry,
      'import { run } from "./a/mid.js";\nexport class PriceCoordinator {}\nexport default { fetch() { return run(2); }, scheduled() {} };\n',
      'utf8'
    );

    const bundled = await bundleWorkerSource({ entryPoint: entry });
    assert.ok(bundled.exports.includes('default'));
    assert.ok(bundled.exports.includes('PriceCoordinator'));

    const outPath = path.join(tmpDir, 'out.mjs');
    fs.writeFileSync(outPath, bundled.code, 'utf8');
    const mod = await import(pathToFileURL(outPath).href);
    assert.equal(mod.default.fetch(), 60);
    assert.equal(typeof mod.PriceCoordinator, 'function');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('build-contract: repeated builds are byte-for-byte deterministic and mutate zero tracked source/config files', async () => {
  const trackedInputs = [
    'src/index.html',
    'src/worker.js',
    'src/modules/security.js',
    'src/modules/market-core.js',
    'src/modules/local-icons.js',
    'bun.lock',
    'index.html',
    'package.json',
    'wrangler.toml'
  ].map((rel) => ({ rel, full: path.join(rootDir, rel) }));

  const beforeHashes = new Map(trackedInputs.map((f) => [f.rel, sha256File(f.full)]));

  const tmpOutA = fs.mkdtempSync(path.join(os.tmpdir(), 'darayi-build-a-'));
  const tmpOutB = fs.mkdtempSync(path.join(os.tmpdir(), 'darayi-build-b-'));
  try {
    await buildProject({ rootDir, distDir: tmpOutA, silent: true });
    await new Promise((r) => setTimeout(r, 25));
    await buildProject({ rootDir, distDir: tmpOutB, silent: true });

    const hashWorkerA = sha256File(path.join(tmpOutA, 'worker.js'));
    const hashWorkerB = sha256File(path.join(tmpOutB, 'worker.js'));
    assert.equal(hashWorkerA, hashWorkerB, 'Repeated builds must produce byte-for-byte identical worker.js');

    const hashHtmlA = sha256File(path.join(tmpOutA, 'index.html'));
    const hashHtmlB = sha256File(path.join(tmpOutB, 'index.html'));
    assert.equal(hashHtmlA, hashHtmlB, 'Repeated builds must produce byte-for-byte identical index.html');

    for (const f of trackedInputs) {
      assert.equal(
        sha256File(f.full),
        beforeHashes.get(f.rel),
        `Build must never mutate tracked file: ${f.rel}`
      );
    }
  } finally {
    fs.rmSync(tmpOutA, { recursive: true, force: true });
    fs.rmSync(tmpOutB, { recursive: true, force: true });
  }
});

test('build-contract: package.json root dependencies and devDependencies are consistent with both bun.lock and package-lock.json', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const npmLock = JSON.parse(fs.readFileSync(path.join(rootDir, 'package-lock.json'), 'utf8'));
  const bunLockRaw = fs.readFileSync(path.join(rootDir, 'bun.lock'), 'utf8');

  // 1. package-lock.json root package entry matches package.json
  assert.deepEqual(
    npmLock.packages[''].dependencies || {},
    pkg.dependencies || {},
    'package-lock.json root dependencies must match package.json'
  );
  assert.deepEqual(
    npmLock.packages[''].devDependencies || {},
    pkg.devDependencies || {},
    'package-lock.json root devDependencies must match package.json'
  );
  assert.ok(
    npmLock.packages['node_modules/esbuild']?.version,
    'package-lock.json must contain resolved node_modules/esbuild entry'
  );

  // 2. bun.lock stays lockfileVersion 1 (no configVersion) and lists every direct dep/devDep
  assert.match(bunLockRaw, /"lockfileVersion"\s*:\s*1\b/);
  assert.doesNotMatch(bunLockRaw, /"configVersion"/);
  for (const [name, range] of Object.entries({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) })) {
    assert.ok(
      bunLockRaw.includes(`"${name}": "${range}"`),
      `bun.lock workspace root must declare "${name}": "${range}"`
    );
  }
});

test('build-contract: Web HTML/manifest/SEO outputs target https://malet.ir and keep darayi.clearworks.workers.dev isolated to Android APP_URL', () => {
  const wrangler = fs.readFileSync(path.join(rootDir, 'wrangler.toml'), 'utf8');
  assert.match(wrangler, /WEB_APP_URL\s*=\s*"https:\/\/malet\.ir"/);
  assert.match(wrangler, /APP_URL\s*=\s*"https:\/\/darayi\.clearworks\.workers\.dev"/);

  const distHtml = fs.readFileSync(distIndexHtmlPath, 'utf8');
  assert.ok(distHtml.includes('<link rel="canonical" href="https://malet.ir/">'), 'dist/index.html must include canonical URL https://malet.ir/');
  assert.ok(distHtml.includes('<meta property="og:url" content="https://malet.ir/">'), 'dist/index.html must include og:url https://malet.ir/');
  assert.ok(distHtml.includes('<meta property="og:image" content="https://malet.ir/icons/icon-512.png">'), 'dist/index.html must include og:image https://malet.ir/icons/icon-512.png');
  assert.ok(distHtml.includes('"url":"https://malet.ir/"'), 'dist/index.html JSON-LD must point to https://malet.ir/');
  assert.equal(distHtml.includes('darayi.clearworks.workers.dev'), false, 'dist/index.html must never contain darayi.clearworks.workers.dev');

  const distManifest = fs.readFileSync(path.join(distDir, 'manifest.webmanifest'), 'utf8');
  assert.ok(distManifest.includes('malet.ir'));
  assert.equal(distManifest.includes('darayi.clearworks.workers.dev'), false);
});

