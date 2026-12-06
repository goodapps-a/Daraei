import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { checkFileScope, checkScopeInScripts } from '../scripts/check-scope.mjs';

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

test('check-scope: inspects all 6 inline scripts of src/index.html with zero syntax errors and detects known pre-existing scope findings without false positives on CoinSplash', () => {
  const report = checkFileScope(path.join(process.cwd(), 'src', 'index.html'));
  assert.equal(report.scriptCount, 6, 'Expected 6 inline script blocks in src/index.html');
  assert.equal(report.syntaxErrors.length, 0, 'All 6 inline scripts in src/index.html must be syntactically valid');

  // Must NOT falsely flag CoinSplash cross-script global
  assert.equal(
    report.scopeErrors.some((d) => d.message.includes('CoinSplash')),
    false,
    'CoinSplash ambient browser global must not be falsely flagged'
  );

  // Must accurately surface the 3 genuine pre-existing defects in src/index.html (unmodified in Phase 2)
  const msgs = report.scopeErrors.map((d) => `${d.code}:${d.message}`);
  assert.ok(msgs.some((m) => m.includes('TS1117')), 'Must detect duplicate object literal property (kucoin)');
  assert.ok(msgs.some((m) => m.includes("TS2304") && m.includes("'renderHoldings'")), 'Must detect undeclared renderHoldings call');
  assert.ok(msgs.some((m) => m.includes("TS2304") && m.includes("'syncFromServer'")), 'Must detect undeclared syncFromServer call');
});
