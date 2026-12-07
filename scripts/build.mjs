import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { extractInlineScriptBodies } from '../src/shared/security/index.js';
import { assembleFrontendHtml, validateFrontendManifest } from '../src/client/assemble.js';

/**
 * Load all valid fiat SVG flags from public/logos/flags/*.svg in deterministic sorted order.
 */
export function loadFlagSvgs(flagsDir) {
  const flagSvgs = {};
  if (!fs.existsSync(flagsDir)) {
    return { flagCodes: [], flagSvgs };
  }
  const entries = fs.readdirSync(flagsDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const entry of entries) {
    if (!entry.endsWith('.svg')) continue;
    const code = entry.slice(0, -4).toLowerCase();
    if (/^[a-z]{2,4}$/.test(code)) {
      flagSvgs[code] = fs.readFileSync(path.join(flagsDir, entry), 'utf8').trim();
    }
  }
  const flagCodes = Object.keys(flagSvgs).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { flagCodes, flagSvgs };
}

/**
 * Produce the HTML string for dist/index.html and APP_HTML purely in memory,
 * without ever mutating src/index.html on disk.
 */
export function prepareHtmlForBuild(htmlContent, flagCodes, flagSvgs) {
  const builtHtml = htmlContent.replace(
    /(\/\* @LOCAL_ICONS_START \*\/[\s\S]*?)(?:\r?\n)?(?:const LOCAL_FLAG_CODES =[^\r\n]*;)?(?:\r?\n)?(?:const LOCAL_FLAG_SVGS =[^\r\n]*;)?(\r?\n\/\* @LOCAL_ICONS_END \*\/)/,
    (_m, head, tail) => {
      const cleanHead = head.replace(
        /\r?\n(?:const LOCAL_FLAG_CODES =[^\r\n]*;|const LOCAL_FLAG_SVGS =[^\r\n]*;)/g,
        ''
      );
      return `${cleanHead}\nconst LOCAL_FLAG_CODES = new Set(${JSON.stringify(flagCodes)});\nconst LOCAL_FLAG_SVGS = ${JSON.stringify(flagSvgs)};${tail}`;
    }
  );
  return {
    builtHtml,
    sourceOutOfSync: builtHtml !== htmlContent
  };
}

/**
 * Filter determining which entries from public/ are copied into dist/.
 */
export function shouldCopyPublicEntry(publicDir, srcPath) {
  const rel = path.relative(publicDir, srcPath).replace(/\\/g, '/');
  if (!rel) return true;
  const base = path.basename(rel);
  if (rel === 'worker.js' || base === 'worker.js') return false;
  if (rel === 'assets/aistudio' || rel.startsWith('assets/aistudio/')) return false;
  if (base.endsWith('.md') || base.endsWith('.zip')) return false;
  if (base.startsWith('Screenshot_')) return false;
  return true;
}

/**
 * Bundle a Cloudflare Worker ESM entry point (including arbitrary nested ES module imports)
 * deterministically using esbuild.
 */
export async function bundleWorkerSource({ entryPoint, preamble = '', external = [] }) {
  const result = await esbuild.build({
    entryPoints: [entryPoint],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    mainFields: ['browser', 'module', 'main'],
    conditions: ['workerd', 'worker', 'browser', 'import'],
    target: 'es2022',
    write: false,
    metafile: true,
    legalComments: 'inline',
    external: ['node:*', 'cloudflare:*', ...external],
    banner: preamble ? { js: preamble } : undefined
  });

  if (!result.outputFiles || result.outputFiles.length === 0) {
    throw new Error('esbuild produced no output for Worker entry point.');
  }

  const outFile = result.outputFiles[0];
  const outputsMeta = Object.values(result.metafile?.outputs || {});
  const exportsList = outputsMeta.length > 0 && Array.isArray(outputsMeta[0].exports)
    ? outputsMeta[0].exports
    : [];

  return {
    code: outFile.text,
    exports: exportsList,
    metafile: result.metafile
  };
}

/**
 * Execute a deterministic, zero-source-mutation build into dist/.
 */
export async function buildProject({
  rootDir = process.cwd(),
  distDir = path.join(rootDir, 'dist'),
  silent = false
} = {}) {
  const log = silent ? () => {} : (...args) => console.log(...args);

  const indexHtmlPath = path.join(rootDir, 'src', 'index.html');
  const workerJsPath = path.join(rootDir, 'src', 'worker.js');
  const publicDir = path.join(rootDir, 'public');
  const distWorkerPath = path.join(distDir, 'worker.js');
  const distIndexHtmlPath = path.join(distDir, 'index.html');

  if (!fs.existsSync(indexHtmlPath)) {
    throw new Error(`Missing HTML source file: ${indexHtmlPath}`);
  }
  if (!fs.existsSync(workerJsPath)) {
    throw new Error(`Missing Worker entry point: ${workerJsPath}`);
  }

  log('Validating src/client manifest, assembling src/index.html, and bundling src/worker.js with esbuild...');
  validateFrontendManifest(rootDir);
  const htmlContent = assembleFrontendHtml(rootDir);

  const splashJsPath = path.join(publicDir, 'coin-splash.js');
  const facePngPath = path.join(publicDir, 'coin-face.png');
  const splashJsContent = fs.existsSync(splashJsPath) ? fs.readFileSync(splashJsPath, 'utf8') : '';
  const facePngBase64 = fs.existsSync(facePngPath) ? fs.readFileSync(facePngPath).toString('base64') : '';

  const flagsDir = path.join(publicDir, 'logos', 'flags');
  const { flagCodes, flagSvgs } = loadFlagSvgs(flagsDir);
  log(`Bundled ${flagCodes.length} fiat SVG flags into Worker & HTML output.`);

  const { builtHtml, sourceOutOfSync } = prepareHtmlForBuild(htmlContent, flagCodes, flagSvgs);
  if (sourceOutOfSync) {
    log(
      'Note: public/logos/flags/*.svg differs from src/index.html embedded flags. ' +
      'Applied in-memory for dist/ without modifying src/index.html. ' +
      'Run "node scripts/sync-logos.mjs --offline --write-html" to explicitly sync src/index.html.'
    );
  }

  const inlineScripts = extractInlineScriptBodies(builtHtml);
  if (inlineScripts.length === 0) {
    throw new Error('No inline <script> blocks found in src/index.html');
  }
  const appScriptHashes = inlineScripts.map(
    (body) => `sha256-${crypto.createHash('sha256').update(body, 'utf8').digest('base64')}`
  );
  log(`Computed CSP hashes for ${appScriptHashes.length} inline <script> blocks.`);

  const preamble = [
    '// دارایی من (Darayi) — Cloudflare Worker Deterministic ESM Bundle',
    `const APP_HTML = ${JSON.stringify(builtHtml)};`,
    `const APP_SCRIPT_HASHES = ${JSON.stringify(appScriptHashes)};`,
    `const COIN_SPLASH_JS = ${JSON.stringify(splashJsContent)};`,
    `const COIN_FACE_PNG = ${JSON.stringify(facePngBase64)};`,
    `const FLAG_SVGS = ${JSON.stringify(flagSvgs)};`,
    ''
  ].join('\n');

  const { code: bundledCode, exports: exportedNames } = await bundleWorkerSource({
    entryPoint: workerJsPath,
    preamble
  });

  if (!exportedNames.includes('default')) {
    throw new Error('Bundled Worker is missing required "default" export.');
  }
  if (!exportedNames.includes('PriceCoordinator')) {
    throw new Error('Bundled Worker is missing required named export "PriceCoordinator".');
  }

  // Recreate dist/ cleanly so stale files never leak across builds
  fs.rmSync(distDir, { recursive: true, force: true });
  fs.mkdirSync(distDir, { recursive: true });

  if (fs.existsSync(publicDir)) {
    fs.cpSync(publicDir, distDir, {
      recursive: true,
      force: true,
      filter: (src) => shouldCopyPublicEntry(publicDir, src)
    });
  }

  // Guarantee excluded internal preview assets are never present in dist/
  const leakedInDist = [path.join(distDir, 'assets', 'aistudio')];
  for (const p of leakedInDist) {
    if (fs.existsSync(p)) {
      fs.rmSync(p, { recursive: true, force: true });
    }
  }

  fs.writeFileSync(distIndexHtmlPath, builtHtml, 'utf8');
  fs.writeFileSync(distWorkerPath, bundledCode, 'utf8');

  log(`Successfully built ${distWorkerPath} (${(Buffer.byteLength(bundledCode, 'utf8') / 1024).toFixed(1)} KB)`);

  return {
    distDir,
    distWorkerPath,
    distIndexHtmlPath,
    flagCount: flagCodes.length,
    scriptHashCount: appScriptHashes.length,
    exports: exportedNames
  };
}

const isDirectCli =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectCli) {
  buildProject().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
