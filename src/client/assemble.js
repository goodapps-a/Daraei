import fs from 'node:fs';
import path from 'node:path';
import {
  CLIENT_APP_MARKER,
  CLIENT_APP_MODULES,
  CLIENT_SPLASH_MARKER,
  CLIENT_SPLASH_MODULE,
  CLIENT_STYLE_FILES,
  CLIENT_STYLE_MARKER
} from './manifest.js';

/**
 * Return all frontend source file paths (relative to rootDir) that feed into HTML assembly.
 */
export function getFrontendSourceFiles() {
  return [
    'src/index.html',
    ...CLIENT_STYLE_FILES.map((s) => s.path),
    ...CLIENT_APP_MODULES.map((m) => m.path),
    CLIENT_SPLASH_MODULE.path
  ];
}

/**
 * Compute the latest mtimeMs across src/index.html and all modular src/client/ files
 * for cache invalidation in the local Preview server.
 */
export function getFrontendLatestMtimeMs(rootDir = process.cwd()) {
  let latest = 0;
  for (const relPath of getFrontendSourceFiles()) {
    const full = path.join(rootDir, relPath);
    if (!fs.existsSync(full)) continue;
    const mtime = fs.statSync(full).mtimeMs;
    if (mtime > latest) latest = mtime;
  }
  return latest;
}

/**
 * Validate the declarative module manifest:
 * - Every referenced file exists on disk
 * - Dependency graph is strictly acyclic (DFS)
 * - Every dependency appears strictly earlier in topological order
 * - Every declared `provides` symbol is actually present in its module source
 */
export function validateFrontendManifest(rootDir = process.cwd()) {
  const byId = new Map();
  const orderIndex = new Map();

  for (let i = 0; i < CLIENT_APP_MODULES.length; i++) {
    const mod = CLIENT_APP_MODULES[i];
    if (byId.has(mod.id)) {
      throw new Error(`Duplicate client module id in manifest: ${mod.id}`);
    }
    byId.set(mod.id, mod);
    orderIndex.set(mod.id, i);
  }

  for (const style of CLIENT_STYLE_FILES) {
    const full = path.join(rootDir, style.path);
    if (!fs.existsSync(full)) {
      throw new Error(`Missing client stylesheet: ${style.path}`);
    }
  }

  const splashPath = path.join(rootDir, CLIENT_SPLASH_MODULE.path);
  if (!fs.existsSync(splashPath)) {
    throw new Error(`Missing client splash module: ${CLIENT_SPLASH_MODULE.path}`);
  }

  // DFS cycle detection + topological ordering check
  const visiting = new Set();
  const visited = new Set();

  function dfs(id, trail) {
    if (visiting.has(id)) {
      throw new Error(`Circular dependency detected in src/client manifest: ${[...trail, id].join(' -> ')}`);
    }
    if (visited.has(id)) return;
    const mod = byId.get(id);
    if (!mod) {
      throw new Error(`Unknown dependency "${id}" referenced in src/client manifest`);
    }
    visiting.add(id);
    for (const dep of mod.depends || []) {
      if (!byId.has(dep)) {
        throw new Error(`Module "${id}" depends on unknown module "${dep}"`);
      }
      if (orderIndex.get(dep) >= orderIndex.get(id)) {
        throw new Error(
          `Initialization order violation: "${id}" depends on "${dep}", which appears at or after it`
        );
      }
      dfs(dep, [...trail, id]);
    }
    visiting.delete(id);
    visited.add(id);
  }

  for (const mod of CLIENT_APP_MODULES) {
    dfs(mod.id, []);
    const full = path.join(rootDir, mod.path);
    if (!fs.existsSync(full)) {
      throw new Error(`Missing client JS module: ${mod.path}`);
    }
    const src = fs.readFileSync(full, 'utf8');
    for (const sym of mod.provides || []) {
      const declRe = new RegExp(`\\b(?:async\\s+)?(?:function|const|let|var)\\s+${sym}\\b`);
      if (!declRe.test(src)) {
        throw new Error(`Module "${mod.id}" (${mod.path}) does not declare expected symbol "${sym}"`);
      }
    }
  }

  return {
    ok: true,
    styleCount: CLIENT_STYLE_FILES.length,
    appModuleCount: CLIENT_APP_MODULES.length,
    totalModules: CLIENT_STYLE_FILES.length + CLIENT_APP_MODULES.length + 1
  };
}

/**
 * Assemble modular src/client/ CSS stylesheets and Vanilla JS modules into the
 * complete HTML document deterministically in memory, without mutating src/index.html.
 */
export function assembleFrontendHtml(rootDir = process.cwd()) {
  const indexHtmlPath = path.join(rootDir, 'src', 'index.html');
  if (!fs.existsSync(indexHtmlPath)) {
    throw new Error(`Missing HTML template source file: ${indexHtmlPath}`);
  }
  const templateHtml = fs.readFileSync(indexHtmlPath, 'utf8');

  // If template has no extraction markers (legacy/self-contained HTML), return as-is
  const hasStyleMarker = templateHtml.includes(CLIENT_STYLE_MARKER);
  const hasAppMarker = templateHtml.includes(CLIENT_APP_MARKER);
  const hasSplashMarker = templateHtml.includes(CLIENT_SPLASH_MARKER);
  if (!hasStyleMarker && !hasAppMarker && !hasSplashMarker) {
    return templateHtml;
  }

  let assembled = templateHtml;

  if (hasStyleMarker) {
    const cssBundle = CLIENT_STYLE_FILES
      .map((entry) => {
        const full = path.join(rootDir, entry.path);
        if (!fs.existsSync(full)) {
          throw new Error(`Missing client stylesheet: ${entry.path}`);
        }
        return fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
      })
      .join('\n');
    assembled = assembled.replace(CLIENT_STYLE_MARKER, () => cssBundle);
  }

  if (hasAppMarker) {
    const appBody = CLIENT_APP_MODULES
      .map((entry) => {
        const full = path.join(rootDir, entry.path);
        if (!fs.existsSync(full)) {
          throw new Error(`Missing client JS module: ${entry.path}`);
        }
        return fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
      })
      .join('\n');
    const wrappedApp = `(()=>{'use strict';\n${appBody}\n})();`;
    assembled = assembled.replace(CLIENT_APP_MARKER, () => wrappedApp);
  }

  if (hasSplashMarker) {
    const splashFull = path.join(rootDir, CLIENT_SPLASH_MODULE.path);
    if (!fs.existsSync(splashFull)) {
      throw new Error(`Missing client splash module: ${CLIENT_SPLASH_MODULE.path}`);
    }
    const splashBody = fs.readFileSync(splashFull, 'utf8').replace(/\r\n/g, '\n');
    assembled = assembled.replace(CLIENT_SPLASH_MARKER, () => splashBody);
  }

  return assembled;
}
