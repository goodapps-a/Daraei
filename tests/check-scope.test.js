import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { checkFileScope, checkScopeInScripts } from '../scripts/check-scope.mjs';
import { assembleFrontendHtml } from '../src/client/assemble.js';

test('check-scope: valid ES2022 code with block scopes, closures, destructuring, DOM globals, and CoinSplash passes cleanly', () => {
  const validScript = `
    (function () {
      const items = [{ id: 'btc', price: 100 }];
      const map = new Map();
      for (const { id, price } of items) {
        const scaled = price * 2;
        map.set(id, scaled);
      }
      function format(val) {
        const el = document.createElement('div');
        el.textContent = \`\${val}\`;
        return el;
      }
      if (window.CoinSplash) {
        CoinSplash.run({ words: ['دارایی', 'من'] });
      }
      return format(map.get('btc'));
    })();
  `;

  const report = checkScopeInScripts([{ name: 'valid.js', body: validScript }]);
  assert.equal(report.ok, true, `Expected valid script to pass, got: ${JSON.stringify(report.diagnostics)}`);
  assert.equal(report.syntaxErrors.length, 0);
  assert.equal(report.scopeErrors.length, 0);
});

test('check-scope: detects undeclared identifiers, escaped block-scoped vars, TDZ, and const reassignment that pass syntax parsing', () => {
  const invalidScopeScript = `
    const a = totallyUndeclaredSymbol + 1;
    {
      const innerOnly = 42;
    }
    console.log(innerOnly);
    console.log(beforeInit);
    const beforeInit = 10;
    const immutableVal = 5;
    immutableVal = 6;
  `;

  const report = checkScopeInScripts([{ name: 'invalid-scope.js', body: invalidScopeScript }]);
  assert.equal(report.ok, false, 'Expected invalid scope script to fail');
  assert.equal(report.syntaxErrors.length, 0, 'Script passes syntax-only parsing, proving Stage 2 scope analysis is active');

  const messages = report.scopeErrors.map((d) => `${d.code}:${d.message}`).join('\n');
  assert.match(messages, /TS2304:.*totallyUndeclaredSymbol/, 'Must detect undeclared identifier');
  assert.match(messages, /TS2304:.*innerOnly/, 'Must detect block-scoped variable referenced outside its block');
  assert.match(messages, /TS2448:.*beforeInit/, 'Must detect Temporal Dead Zone usage before declaration');
  assert.match(messages, /TS2588:.*immutableVal/, 'Must detect assignment to const variable');
});

test('check-scope: detects block-scoped redeclarations, duplicate object literal keys, and ES2022 syntax errors', () => {
  const redeclScript = `const dupVar = 1;\nconst dupVar = 2;\nconsole.log(dupVar);`;
  const redeclReport = checkScopeInScripts([{ name: 'redecl.js', body: redeclScript }]);
  assert.equal(redeclReport.ok, false);
  assert.ok(
    redeclReport.scopeErrors.some((d) => d.code === 'TS2451'),
    `Expected TS2451 block-scoped redeclaration diagnostic, got: ${JSON.stringify(redeclReport.diagnostics)}`
  );

  const dupKeyScript = `const obj = { kucoin: 'KuCoin', kucoin: 'KuCoin' }; console.log(obj);`;
  const dupReport = checkScopeInScripts([{ name: 'dup-key.js', body: dupKeyScript }]);
  assert.equal(dupReport.ok, false);
  assert.ok(
    dupReport.scopeErrors.some((d) => d.code === 'TS1117'),
    `Expected TS1117 duplicate property diagnostic, got: ${JSON.stringify(dupReport.diagnostics)}`
  );

  const syntaxBadScript = `function broken( { return 1; }`;
  const syntaxReport = checkScopeInScripts([{ name: 'syntax-bad.js', body: syntaxBadScript }]);
  assert.equal(syntaxReport.ok, false);
  assert.ok(syntaxReport.syntaxErrors.length > 0, 'Must detect syntax errors via esbuild');
});

test('check-scope: inspects all 6 inline scripts of src/index.html with zero syntax errors and zero scope/duplicate errors', () => {
  const report = checkFileScope(path.join(process.cwd(), 'src', 'index.html'));
  assert.equal(report.scriptCount, 6, 'Expected 6 inline script blocks in src/index.html');
  assert.equal(report.syntaxErrors.length, 0, 'All 6 inline scripts in src/index.html must be syntactically valid');
  assert.equal(
    report.scopeErrors.length,
    0,
    `Expected 0 scope/duplicate errors in src/index.html, got: ${JSON.stringify(report.scopeErrors)}`
  );
  assert.equal(report.ok, true, 'checkFileScope(src/index.html) must pass cleanly');

  // Must NOT falsely flag CoinSplash cross-script global
  assert.equal(
    report.scopeErrors.some((d) => d.message.includes('CoinSplash')),
    false,
    'CoinSplash ambient browser global must not be falsely flagged'
  );
});

test('stage1-regression: API_SOURCE_LABELS has unique keys, loadCryptoIconsOnce completes full render pipeline, and asset transfer uses afterLogin() sync', async () => {
  const vm = await import('node:vm');
  const html = assembleFrontendHtml(process.cwd());

  // 1. Zero lingering references to undefined renderHoldings or syncFromServer
  assert.doesNotMatch(html, /\brenderHoldings\b/, 'Undefined renderHoldings must not exist in src/index.html');
  assert.doesNotMatch(html, /\bsyncFromServer\b/, 'Undefined syncFromServer must not exist in src/index.html');

  // 2. API_SOURCE_LABELS has unique keys including kucoin -> KuCoin
  const labelsMatch = html.match(/const\s+API_SOURCE_LABELS\s*=\s*\{([\s\S]*?)\};/);
  assert.ok(labelsMatch, 'API_SOURCE_LABELS object must exist');
  const keyMatches = [...labelsMatch[1].matchAll(/^\s*([a-zA-Z0-9_]+)\s*:/gm)].map((m) => m[1]);
  assert.equal(keyMatches.filter((k) => k === 'kucoin').length, 1, 'kucoin key must appear exactly once');
  assert.equal(new Set(keyMatches).size, keyMatches.length, 'API_SOURCE_LABELS must have no duplicate keys');

  // 3. Execute extracted loadCryptoIconsOnce in VM and verify full render chain completes without ReferenceError
  const fnStart = html.indexOf('async function loadCryptoIconsOnce(');
  assert.ok(fnStart !== -1, 'loadCryptoIconsOnce must exist in src/index.html');
  const fnEnd = html.indexOf('\nconst COUNTRY_FLAGS =', fnStart);
  assert.ok(fnEnd !== -1, 'Expected COUNTRY_FLAGS after loadCryptoIconsOnce');
  const fnSrc = html.slice(fnStart, fnEnd);

  const called = [];
  const sandbox = {
    window: { _cryptoIconsLoaded: false, _cryptoIconsJob: null },
    state: { markets: { btc: { kind: 'crypto' } } },
    cryptoIcons: {},
    LOCAL_CRYPTO_ICONS: { btc: '/logos/btc.png' },
    localStorage: { setItem() {} },
    console: { debug() {} },
    fetch: async () => ({
      ok: true,
      json: async () => ({ icons: { eth: 'https://cdn.example/eth.png' } })
    }),
    renderFeatured: () => called.push('renderFeatured'),
    renderMarketMovers: () => called.push('renderMarketMovers'),
    renderMarket: () => called.push('renderMarket'),
    renderPortfolio: () => called.push('renderPortfolio'),
    renderAlertsPreview: () => called.push('renderAlertsPreview'),
    updateConverterButtonsUI: () => called.push('updateConverterButtonsUI'),
    hydrateLateCryptoIcons: () => called.push('hydrateLateCryptoIcons')
  };
  vm.runInNewContext(`${fnSrc}\nthis.__fn = loadCryptoIconsOnce;`, sandbox);
  await sandbox.__fn(true);

  assert.deepEqual(called, [
    'renderFeatured',
    'renderMarketMovers',
    'renderMarket',
    'renderPortfolio',
    'renderAlertsPreview',
    'updateConverterButtonsUI',
    'hydrateLateCryptoIcons'
  ]);
  assert.equal(sandbox.window._cryptoIconsLoaded, true);
  assert.equal(sandbox.window.cryptoIcons.eth, 'https://cdn.example/eth.png');

  // 4. Verify runAssetTransfer syncs via afterLogin() without silent catch swallowing
  const transferStart = html.indexOf('const runAssetTransfer = async');
  assert.ok(transferStart !== -1, 'runAssetTransfer must exist in src/index.html');
  const transferSnippet = html.slice(transferStart, transferStart + 2500);
  assert.match(transferSnippet, /if\s*\(!res\.dryRun\s*&&\s*state\.user\?\.remote\)/);
  assert.match(transferSnippet, /await\s+afterLogin\(\);/);
  assert.doesNotMatch(transferSnippet, /catch\s*\{\s*\}\s*\n\s*\}\s*\n\s*\}\s*catch/);
});

