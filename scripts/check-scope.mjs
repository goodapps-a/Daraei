import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { extractInlineScriptBodies } from '../src/shared/security/index.js';
import { assembleFrontendHtml } from '../src/client/assemble.js';
import { CLIENT_APP_MARKER, CLIENT_SPLASH_MARKER } from '../src/client/manifest.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

/**
 * TypeScript 7 diagnostic codes corresponding to syntax and lexical scope errors:
 * - TS1xxx: syntax errors & duplicate object literal properties (e.g. TS1117)
 * - TS2300: Duplicate identifier
 * - TS2304 / TS2552: Cannot find name (undeclared identifier / escaped block scope)
 * - TS2448 / TS2449: Block-scoped variable / class used before declaration (TDZ)
 * - TS2451: Cannot redeclare block-scoped variable
 * - TS2588: Cannot assign to 'const' variable
 */
const SCOPE_ERROR_CODES = new Set([2300, 2304, 2448, 2449, 2451, 2552, 2588]);

const DEFAULT_AMBIENT_GLOBALS = [
  'declare const CoinSplash: { run(opts?: Record<string, any>): void };'
].join('\n');

function resolveTscBin() {
  const binName = process.platform === 'win32' ? 'tsc.cmd' : 'tsc';
  const localBin = path.join(REPO_ROOT, 'node_modules', '.bin', binName);
  if (fs.existsSync(localBin)) return localBin;
  throw new Error(`TypeScript compiler binary not found at ${localBin}`);
}

/**
 * Extract inline <script> blocks from HTML along with their 1-based starting line in the HTML file.
 */
export function extractInlineScriptsWithLines(html) {
  const bodies = extractInlineScriptBodies(html);
  const results = [];
  let searchFrom = 0;
  for (let i = 0; i < bodies.length; i++) {
    const body = bodies[i];
    const idx = html.indexOf(body, searchFrom);
    const startLine = idx >= 0
      ? html.slice(0, idx).split(/\r?\n/).length
      : 1;
    if (idx >= 0) searchFrom = idx + body.length;
    results.push({
      index: i + 1,
      body,
      startLine
    });
  }
  return results;
}

/**
 * Validate both syntax (via esbuild) and lexical scope (via TypeScript 7 `tsc --checkJs`)
 * for an array of script entries `{ name, body, startLine? }`.
 */
export function checkScopeInScripts(scripts, options = {}) {
  const ambientGlobals = options.ambientGlobals ?? DEFAULT_AMBIENT_GLOBALS;
  const syntaxErrors = [];
  const scopeErrors = [];

  // Stage 1: Authoritative ES2022 syntax validation via esbuild
  for (let i = 0; i < scripts.length; i++) {
    const entry = scripts[i];
    const label = entry.name || `script-${i + 1}`;
    try {
      esbuild.transformSync(entry.body, {
        loader: 'js',
        target: 'es2022',
        sourcefile: label
      });
    } catch (err) {
      const first = err?.errors?.[0];
      const line = first?.location?.line || 1;
      const column = first?.location?.column || 1;
      syntaxErrors.push({
        scriptIndex: i + 1,
        scriptName: label,
        line,
        htmlLine: (entry.startLine || 1) + line - 1,
        column,
        code: 'ESBUILD_SYNTAX',
        message: first?.text || err?.message || 'Syntax error'
      });
    }
  }

  // Stage 2: Full AST lexical scope & binding analysis via TypeScript 7 native `tsc --checkJs`
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'darayi-scope-check-'));
  try {
    const fileMetaByBase = new Map();
    const tscFiles = [];

    if (ambientGlobals && ambientGlobals.trim()) {
      const globalsPath = path.join(tmpDir, 'ambient-globals.d.ts');
      fs.writeFileSync(globalsPath, ambientGlobals + '\n', 'utf8');
      tscFiles.push(globalsPath);
    }

    for (let i = 0; i < scripts.length; i++) {
      const entry = scripts[i];
      const baseName = `script_${i + 1}.js`;
      const fullPath = path.join(tmpDir, baseName);
      fs.writeFileSync(fullPath, entry.body, 'utf8');
      tscFiles.push(fullPath);
      fileMetaByBase.set(baseName, {
        scriptIndex: i + 1,
        scriptName: entry.name || `script-${i + 1}`,
        startLine: entry.startLine || 1
      });
    }

    let rawOutput = '';
    const tscBin = resolveTscBin();
    try {
      rawOutput = execFileSync(
        tscBin,
        [
          '--ignoreConfig',
          '--noEmit',
          '--pretty',
          'false',
          '--allowJs',
          '--checkJs',
          '--target',
          'es2022',
          '--lib',
          'es2022,dom,dom.iterable',
          ...tscFiles
        ],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe']
        }
      );
    } catch (err) {
      rawOutput = `${err?.stdout || ''}\n${err?.stderr || ''}`;
    }

    const diagRe = /^(.*)\((\d+),(\d+)\):\s+error\s+TS(\d+):\s+(.*)$/;
    for (const rawLine of rawOutput.split(/\r?\n/)) {
      const m = diagRe.exec(rawLine.trim());
      if (!m) continue;
      const filePart = m[1];
      const line = Number(m[2]);
      const column = Number(m[3]);
      const codeNum = Number(m[4]);
      const message = m[5].trim();
      const base = path.basename(filePart);
      const meta = fileMetaByBase.get(base);
      if (!meta) continue;

      const isSyntaxCode = codeNum >= 1000 && codeNum < 2000;
      const isScopeCode = SCOPE_ERROR_CODES.has(codeNum);
      if (!isSyntaxCode && !isScopeCode) continue;

      const diagnostic = {
        scriptIndex: meta.scriptIndex,
        scriptName: meta.scriptName,
        line,
        htmlLine: meta.startLine + line - 1,
        column,
        code: `TS${codeNum}`,
        message
      };

      if (isSyntaxCode) {
        // Avoid duplicating syntax errors already reported by esbuild at the same location
        const alreadyReported = syntaxErrors.some(
          (e) => e.scriptIndex === diagnostic.scriptIndex && e.line === diagnostic.line
        );
        if (!alreadyReported) scopeErrors.push(diagnostic);
      } else {
        scopeErrors.push(diagnostic);
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const diagnostics = [...syntaxErrors, ...scopeErrors];
  return {
    ok: diagnostics.length === 0,
    scriptCount: scripts.length,
    syntaxErrors,
    scopeErrors,
    diagnostics
  };
}

/**
 * Inspect either an HTML file (extracting all inline <script> blocks) or a standalone JS file.
 */
export function checkFileScope(filePath, options = {}) {
  const absPath = path.resolve(filePath);
  const content = fs.readFileSync(absPath, 'utf8');
  const base = path.basename(absPath);

  if (/\.html?$/i.test(absPath)) {
    const resolvedHtml =
      (content.includes(CLIENT_APP_MARKER) || content.includes(CLIENT_SPLASH_MARKER))
        ? assembleFrontendHtml(path.resolve(path.dirname(absPath), '..'))
        : content;
    const extracted = extractInlineScriptsWithLines(resolvedHtml);
    const scripts = extracted.map((s) => ({
      name: `${base}#script-${s.index}`,
      body: s.body,
      startLine: s.startLine
    }));
    return checkScopeInScripts(scripts, options);
  }

  return checkScopeInScripts([{ name: base, body: content, startLine: 1 }], options);
}

const isDirectCli =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectCli) {
  const cliArgs = process.argv.slice(2);
  const warnOnly = cliArgs.includes('--warn-only');
  const targetArg = cliArgs.find((a) => !a.startsWith('--')) || 'src/index.html';
  const targetPath = path.resolve(process.cwd(), targetArg);

  const report = checkFileScope(targetPath);
  if (report.scriptCount === 0) {
    console.error(`No scripts found in ${targetPath}`);
    process.exit(1);
  }

  console.log(
    `Checked ${report.scriptCount} script(s) in ${targetArg}: ` +
    `${report.syntaxErrors.length} syntax error(s), ${report.scopeErrors.length} scope/duplicate error(s).`
  );
  for (const d of report.diagnostics) {
    console.log(
      `  [${d.code}] ${d.scriptName} (script line ${d.line}, file line ${d.htmlLine}, col ${d.column}): ${d.message}`
    );
  }

  if (!report.ok && !warnOnly) {
    process.exit(1);
  }
}
