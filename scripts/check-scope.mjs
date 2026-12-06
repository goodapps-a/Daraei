import fs from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild';
import { createScanner, LanguageVariant, SyntaxKind } from 'typescript/unstable/ast';
import { extractInlineScriptBodies } from '../src/modules/security.js';

const KNOWN_GLOBALS = new Set([
  'window', 'document', 'navigator', 'console', 'localStorage', 'sessionStorage',
  'fetch', 'Math', 'Date', 'JSON', 'Number', 'String', 'Array', 'Set', 'Map', 'Object',
  'Intl', 'crypto', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'requestAnimationFrame', 'cancelAnimationFrame', 'AbortSignal', 'AbortController',
  'WebSocket', 'MutationObserver', 'IntersectionObserver', 'ResizeObserver',
  'URL', 'URLSearchParams', 'Blob', 'Infinity', 'NaN', 'undefined', 'Boolean',
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'Promise', 'RegExp', 'Symbol',
  'Float32Array', 'Uint16Array', 'Uint8Array', 'Int32Array', 'DataView', 'ArrayBuffer',
  'Image', 'HTMLElement', 'Element', 'Event', 'CustomEvent', 'Headers', 'Request', 'Response',
  'FormData', 'FileReader', 'TextEncoder', 'TextDecoder', 'DOMParser',
  'isFinite', 'isNaN', 'parseInt', 'parseFloat', 'encodeURIComponent', 'decodeURIComponent',
  'atob', 'btoa', 'history', 'location', 'screen', 'devicePixelRatio',
  'performance', 'scrollBy', 'scrollTo', 'innerHeight', 'innerWidth',
  'matchMedia', 'addEventListener', 'removeEventListener', 'structuredClone',
  'queueMicrotask', 'getComputedStyle', 'alert', 'confirm', 'prompt',
  'CoinSplash', 'globalThis', 'self'
]);

/**
 * Validate syntax of an inline script with esbuild and scan declared/used identifiers
 * using TypeScript 7's scanner API (typescript/unstable/ast).
 */
export function inspectInlineScript(script, label = 'inline-script') {
  // 1. Authoritative ES2022 syntax check via esbuild
  esbuild.transformSync(script, {
    loader: 'js',
    target: 'es2022',
    sourcefile: label
  });

  // 2. Strictly-forward O(N) lexical scan with TypeScript 7 scanner (zero backtracking)
  const scanner = createScanner(true, LanguageVariant.Standard, script);
  const declared = new Set(KNOWN_GLOBALS);
  const tokens = [];

  let token = scanner.scan();
  let lastEnd = -1;
  while (token !== SyntaxKind.EndOfFileToken) {
    const end = scanner.getTokenEnd();
    if (end <= lastEnd) break;
    lastEnd = end;
    tokens.push({
      kind: token,
      value: token === SyntaxKind.Identifier ? scanner.getTokenValue() : '',
      pos: scanner.getTokenStart()
    });
    token = scanner.scan();
  }

  const used = [];
  for (let i = 0; i < tokens.length; i++) {
    const cur = tokens[i];
    if (cur.kind !== SyntaxKind.Identifier) continue;
    const prevKind = i > 0 ? tokens[i - 1].kind : SyntaxKind.Unknown;
    const nextKind = i + 1 < tokens.length ? tokens[i + 1].kind : SyntaxKind.Unknown;
    const isDeclIntro =
      prevKind === SyntaxKind.VarKeyword ||
      prevKind === SyntaxKind.LetKeyword ||
      prevKind === SyntaxKind.ConstKeyword ||
      prevKind === SyntaxKind.FunctionKeyword ||
      prevKind === SyntaxKind.ClassKeyword;
    const isMemberAccess =
      prevKind === SyntaxKind.DotToken ||
      prevKind === SyntaxKind.QuestionDotToken;
    const isObjectKey = nextKind === SyntaxKind.ColonToken;

    if (isDeclIntro) {
      declared.add(cur.value);
    } else if (!isMemberAccess && !isObjectKey) {
      used.push({ name: cur.value, pos: cur.pos });
    }
  }

  return {
    label,
    length: script.length,
    declaredCount: declared.size,
    identifierRefCount: used.length
  };
}

const targetHtmlPath = path.resolve(process.cwd(), process.argv[2] || 'src/index.html');
const html = fs.readFileSync(targetHtmlPath, 'utf8');
const scripts = extractInlineScriptBodies(html);

if (scripts.length === 0) {
  console.error(`No inline <script> blocks found in ${targetHtmlPath}`);
  process.exit(1);
}

for (let i = 0; i < scripts.length; i++) {
  const result = inspectInlineScript(scripts[i], `${path.basename(targetHtmlPath)}#script-${i + 1}`);
  console.log(
    `[OK] ${result.label}: syntax valid (${result.length} bytes, ${result.declaredCount} declared/known symbols, ${result.identifierRefCount} identifier refs)`
  );
}
