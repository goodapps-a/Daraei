import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as market from '../src/shared/market/index.js';
import * as security from '../src/shared/security/index.js';
import * as icons from '../src/shared/icons/index.js';
import * as providers from '../src/shared/providers/index.js';
import * as history from '../src/shared/history/index.js';
import * as sparks from '../src/shared/sparks/index.js';

import * as compatMarketCore from '../src/modules/market-core.js';
import * as compatSecurity from '../src/modules/security.js';
import * as compatLocalIcons from '../src/modules/local-icons.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const SHARED_DIR = path.join(ROOT, 'src', 'shared');

function walkJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out.sort();
}

function extractImports(src) {
  const specs = [];
  const re = /\b(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    specs.push(m[1]);
  }
  return specs;
}

test('1. Dependency boundaries, runtime isolation, acyclic import DAG, and compat barrels', () => {
  const files = walkJsFiles(SHARED_DIR);
  assert.ok(files.length >= 18, `Expected >= 18 shared module files, got ${files.length}`);

  const forbiddenImportPatterns = [
    /(?:^|\/)worker\.js$/,
    /(?:^|\/)server\.ts$/,
    /^express(?:\/|$)/,
    /^node:/,
    /^cloudflare:/
  ];
  const forbiddenRuntimeTokens = [
    /\benv\.DB\b/,
    /\benv\.PRICES_KV\b/,
    /\benv\.PRICE_COORDINATOR\b/,
    /\bcaches\.default\b/,
    /\bprocess\.env\b/
  ];

  // Allowed cross-domain dependencies for each top-level folder under src/shared/
  const allowedCrossDomains = {
    market: new Set([]),
    security: new Set([]),
    icons: new Set([]),
    history: new Set(['market']),
    providers: new Set(['market', 'history']),
    sparks: new Set(['market', 'history']),
    catalog: new Set(['market', 'security', 'providers']),
    'seo.js': new Set(['market'])
  };

  const graph = new Map();

  for (const absPath of files) {
    const rel = path.relative(SHARED_DIR, absPath).replace(/\\/g, '/');
    const domain = rel.split('/')[0];
    const src = fs.readFileSync(absPath, 'utf8');
    const imports = extractImports(src);
    const edges = [];

    for (const tok of forbiddenRuntimeTokens) {
      assert.doesNotMatch(src, tok, `Shared module ${rel} must not reference runtime binding ${tok}`);
    }

    for (const spec of imports) {
      for (const pat of forbiddenImportPatterns) {
        assert.doesNotMatch(spec, pat, `Shared module ${rel} has forbidden import "${spec}"`);
      }
      if (spec.startsWith('.')) {
        const resolved = path.resolve(path.dirname(absPath), spec);
        assert.ok(
          resolved.startsWith(SHARED_DIR + path.sep),
          `Shared module ${rel} must not import outside src/shared/: "${spec}"`
        );
        const targetRel = path.relative(SHARED_DIR, resolved).replace(/\\/g, '/');
        const targetDomain = targetRel.split('/')[0];
        if (targetDomain !== domain) {
          assert.ok(
            allowedCrossDomains[domain]?.has(targetDomain),
            `Disallowed cross-domain import in ${rel}: ${domain} -> ${targetDomain} (${spec})`
          );
          if (domain === 'providers' || domain === 'sparks') {
            if (targetDomain === 'history') {
              assert.equal(
                targetRel,
                'history/series.js',
                `${rel} may only import history/series.js from history, got ${targetRel}`
              );
            }
          }
        }
        edges.push(targetRel);
      }
    }
    graph.set(rel, edges);
  }

  // Verify strictly acyclic import graph via 3-color DFS
  const state = new Map(); // 0=unvisited, 1=visiting, 2=done
  const dfs = (node, stack) => {
    state.set(node, 1);
    for (const next of graph.get(node) || []) {
      const s = state.get(next) || 0;
      if (s === 1) {
        assert.fail(`Cycle detected in src/shared import graph: ${[...stack, next].join(' -> ')}`);
      }
      if (s === 0) dfs(next, [...stack, next]);
    }
    state.set(node, 2);
  };
  for (const node of graph.keys()) {
    if ((state.get(node) || 0) === 0) dfs(node, [node]);
  }

  // Backward-compatible re-export barrels under src/modules/
  for (const fn of [
    'NERKHARA_MAP', 'BONBAST_MAP', 'parseBonbastPayload', 'preservePricePrecision',
    'DOMESTIC_META', 'ALL_DOMESTIC_IDS', 'D1_HISTORY_ASSET_IDS', 'KV_SNAPSHOT_VERSION',
    'SPARKS_SNAPSHOT_VERSION', 'downsampleSparkPoints', 'mergeRollingSparkPoints',
    'normalizeHistorySourceTag', 'selectConsistentIntradaySeries', 'isArchiveAnchorCompatible',
    'isLivePointCompatibleWithChart', 'buildHistoryMetadata', 'resolveCryptoIconByAssetId',
    'filterIsolatedHistorySpikes', 'pruneStaleCryptoItems', 'setBoundedMapEntry'
  ]) {
    assert.ok(fn in compatMarketCore, `src/modules/market-core.js must re-export ${fn}`);
  }
  for (const fn of [
    'SEC_HEADERS', 'PROD_CSP', 'buildHtmlCsp', 'extractInlineScriptBodies',
    'hashPassword', 'verifyPassword', 'cleanData', 'validateTransactions', 'isSafePublicUrl'
  ]) {
    assert.ok(fn in compatSecurity, `src/modules/security.js must re-export ${fn}`);
  }
  assert.equal(typeof compatLocalIcons.buildLocalCryptoIconsMap, 'function');
  assert.equal(typeof compatLocalIcons.LOCAL_CRYPTO_PNG_LIST, 'string');
  assert.equal(typeof compatLocalIcons.LOCAL_FLAG_CODE_LIST, 'string');
  assert.ok(compatLocalIcons.LOCAL_CRYPTO_EXTRA_MAP && typeof compatLocalIcons.LOCAL_CRYPTO_EXTRA_MAP === 'object');
  assert.ok(Object.keys(compatLocalIcons.buildLocalCryptoIconsMap()).length > 100);
});

test('2. Domestic provider priority, admin override, paired usd/eur check, and fallback chain', async () => {
  const nowSec = 1790000000;
  const isoNow = new Date((nowSec - 60) * 1000).toISOString();

  // Default priority: NerkhAra -> Bonbast -> IranMarket -> Nerkhsanj -> PersianToolbox
  const mockFetchJson = async (url) => {
    if (url.includes('nerkhara.com')) {
      return {
        stale: false,
        generated_utc: isoNow,
        items: [
          { id: 'usd', unit: 'IRT', price: 91000, change_pct: 1.25, updated_utc: isoNow, method: 'median', sources: 4 },
          { id: 'eur', unit: 'IRT', price: 99000, change_pct: 0.8, updated_utc: isoNow }
        ]
      };
    }
    if (url.includes('iran-market.github.io')) {
      return {
        data: {
          generated_at: isoNow,
          categories: {
            currency: [
              { symbol: 'USD_IRR_FREE', price: 92000, change_pct: 2.0, timestamp: isoNow },
              { symbol: 'EUR_IRR_FREE', price: 100000, change_pct: 1.5, timestamp: isoNow },
              { symbol: 'CAD_IRR_FREE', price: 66500, change_pct: 0.4, timestamp: isoNow }
            ],
            gold: [
              { symbol: 'GOLD_24K_IRR', price: 8500000, change_pct: 0.9, timestamp: isoNow }
            ]
          }
        }
      };
    }
    if (url.includes('nerkh.jahankhahan.shop/data/live.json')) {
      return {
        date: '1405/06/20',
        time: '12:00',
        rates: { silver: 112000 },
        change: { silver: 0.5 }
      };
    }
    if (url.includes('persiantoolbox.ir')) {
      return {
        ok: true,
        data: {
          timestamp: isoNow,
          gold: { pricePerGram: 65000000, change24h: 1.1 },
          currencies: { IRR: { rate: 905000, change24h: 0.3 } }
        }
      };
    }
    throw new Error('HTTP 404');
  };

  const mockBonbast = async () => ({
    dict: {
      usd: { price: 91500, srcTs: nowSec - 30 },
      eur: { price: 99500, srcTs: nowSec - 30 },
      gbp: { price: 117000, srcTs: nowSec - 30 }
    },
    ts: nowSec - 30
  });

  const batch1 = await providers.fetchDomesticAndTetherBatch({
    fetchJson: mockFetchJson,
    fetchBonbast: mockBonbast,
    getPrevCloses: async () => ({ gbp: [115000] }),
    systemFeeds: market.DEFAULT_SYSTEM_FEEDS,
    nowSec
  });

  const byId1 = Object.fromEntries(batch1.domesticRecords.map((r) => [r.id, r]));
  assert.equal(byId1.usd.src, 'bonbast');
  assert.equal(byId1.eur.src, 'bonbast');
  assert.equal(byId1.gbp.src, 'bonbast');
  assert.equal(byId1.cad.src, 'iran_market');
  assert.equal(byId1.silver999.src, 'nerkhsanj');
  assert.equal(byId1.gold18.src, 'persiantoolbox');
  assert.equal(byId1.gold18.price, 6500000); // Rial / 10 -> Toman

  // Explicit FX currency priority: bonbast -> nerkhara -> tabloo -> iran_market
  const fxOrderRes = providers.resolvePrimaryDomesticAssets({
    tablooDict: {
      usd: { price: 90900, srcTs: nowSec, unit: 'toman', currency: 'IRT' },
      eur: { price: 99100, srcTs: nowSec, unit: 'toman', currency: 'IRT' },
      gbp: { price: 116500, srcTs: nowSec, unit: 'toman', currency: 'IRT' },
      try: { price: 2500, srcTs: nowSec, unit: 'toman', currency: 'IRT' }
    },
    naDict: {
      eur: { price: 99300, srcTs: nowSec },
      gbp: { price: 116800, srcTs: nowSec }
    },
    bbDict: {
      usd: { price: 91500, srcTs: nowSec }
    },
    imDict: {
      CAD_IRR_FREE: { price: 66000, srcTs: nowSec },
      TRY_IRR_FREE: { price: 2490, srcTs: nowSec }
    },
    domesticFeedOrder: ['tabloo', 'nerkhara', 'bonbast', 'iran_market'],
    nowSec
  });
  const fxById = Object.fromEntries(fxOrderRes.records.map((r) => [r.id, r]));
  assert.equal(fxById.usd.src, 'bonbast');
  assert.equal(fxById.eur.src, 'nerkhara');
  assert.equal(fxById.gbp.src, 'nerkhara');
  assert.equal(fxById.try.src, 'tabloo');
  assert.equal(fxById.cad.src, 'iran_market');

  // Admin priority override: move Bonbast ahead of NerkhAra
  const customFeeds = market.DEFAULT_SYSTEM_FEEDS.map((f) => {
    if (f.id === 'f_bonbast') return { ...f, priority: 1 };
    if (f.id === 'f_nerkhara') return { ...f, priority: 2 };
    return f;
  });
  const batch2 = await providers.fetchDomesticAndTetherBatch({
    fetchJson: mockFetchJson,
    fetchBonbast: mockBonbast,
    systemFeeds: customFeeds,
    nowSec
  });
  const byId2 = Object.fromEntries(batch2.domesticRecords.map((r) => [r.id, r]));
  assert.equal(byId2.usd.src, 'bonbast');
  assert.equal(byId2.eur.src, 'bonbast');

  // Paired usd/eur guard: if NerkhAra only has usd (no eur), both usd and eur prefer Bonbast which has both
  const pairedRes = providers.resolvePrimaryDomesticAssets({
    naDict: { usd: { price: 91000, srcTs: nowSec } },
    bbDict: { usd: { price: 91500, srcTs: nowSec }, eur: { price: 99500, srcTs: nowSec } },
    imDict: {},
    domesticFeedOrder: ['nerkhara', 'bonbast', 'iran_market']
  });
  const pairedById = Object.fromEntries(pairedRes.records.map((r) => [r.id, r]));
  assert.equal(pairedById.usd.src, 'bonbast');
  assert.equal(pairedById.eur.src, 'bonbast');
});

test('3. Tether 6-tier fallback order and crypto exchange priority/filtering', async () => {
  const offlineWs = async () => ({ ok: false, error: 'offline_test' });

  // Tier 0: Nobitex WebSocket snapshot
  const t0 = await providers.fetchTetherRate({
    fetchTetherWs: async () => ({ ok: true, price: 92050.5, change: 0.4, sourceTimestamp: 1790000000, priceType: 'last', mode: 'snapshot' })
  });
  assert.equal(t0.source, 'nobitex_ws');
  assert.equal(t0.record.price, 92050.5);

  // Tier 1: Wallex
  const t1 = await providers.fetchTetherRate({
    fetchTetherWs: offlineWs,
    fetchJson: async (url) => {
      if (url.includes('wallex.ir/v1/markets')) return { result: { symbols: { USDTTMN: { stats: { lastPrice: '92100.4', '24h_ch': '0.8' } } } } };
      throw new Error('fail');
    }
  });
  assert.equal(t1.source, 'wallex');
  assert.equal(t1.record.price, 92100.4);

  // Tier 2: NerkhAra when Wallex fails
  const t2 = await providers.fetchTetherRate({
    fetchTetherWs: offlineWs,
    fetchJson: async () => { throw new Error('wallex down'); },
    naDict: { usdt: { price: 92200, change_pct: 1.1, srcTs: 1790000000, method: 'volume-weighted', sources: 3 } }
  });
  assert.equal(t2.source, 'nerkhara');
  assert.equal(t2.record.extra.priceType, 'volume-weighted');

  // Tier 3: Nobitex via IranMarket
  const t3 = await providers.fetchTetherRate({
    fetchTetherWs: offlineWs,
    fetchJson: async () => { throw new Error('wallex down'); },
    imDict: { USDT_IRR: { price: 92300, change_pct: -0.4, srcTs: 1790000000 } }
  });
  assert.equal(t3.source, 'nobitex');

  // Tier 4: Tetherland -> Tier 5: Bitpin -> Tier 6: Wallex depth mid
  const t4 = await providers.fetchTetherRate({
    fetchTetherWs: offlineWs,
    fetchJson: async (url) => {
      if (url.includes('tetherland.com')) return { data: { currencies: { USDT: { price: 92400, diff24d: 0.2 } } } };
      throw new Error('fail');
    }
  });
  assert.equal(t4.source, 'tetherland');

  const t5 = await providers.fetchTetherRate({
    fetchTetherWs: offlineWs,
    fetchJson: async (url) => {
      if (url.includes('bitpin.ir')) return { results: [{ code: 'USDT_IRT', price: 92500, price_info: { change: 0.5 } }] };
      throw new Error('fail');
    }
  });
  assert.equal(t5.source, 'bitpin');

  const t6 = await providers.fetchTetherRate({
    fetchTetherWs: offlineWs,
    fetchJson: async (url) => {
      if (url.includes('wallex.ir/v1/depth')) return { result: { bid: [{ price: 92000 }], ask: [{ price: 92200 }] } };
      throw new Error('fail');
    }
  });
  assert.equal(t6.source, 'wallex_depth_mid');
  assert.equal(t6.record.price, 92100);
  assert.equal(t6.record.extra.priceType, 'mid');

  // Crypto exchange priority, filtering (stables/leveraged/non-crypto), and <15 rejection
  const makeTickers = (count, prefix = 'COIN') =>
    Array.from({ length: count }, (_, i) => ({
      base: `${prefix}${i}`,
      pair: `${prefix}${i}-USDT`,
      last: 10 + i,
      open: 9 + i,
      vol: 100000 + i * 1000,
      ts: 1790000000
    }));

  const calls = [];
  const fakeSources = {
    kucoin: {
      async tickers() {
        calls.push('kucoin');
        // Too few valid rows after filtering out stables & leveraged tokens -> must fallback
        return [
          { base: 'USDC', pair: 'USDC-USDT', last: 1, open: 1, vol: 999999, ts: 1790000000 },
          { base: 'BTC3L', pair: 'BTC3L-USDT', last: 2, open: 2, vol: 999999, ts: 1790000000 },
          ...makeTickers(5, 'SMALL')
        ];
      }
    },
    okx: {
      async tickers() {
        calls.push('okx');
        throw new Error('timeout');
      }
    },
    gate: {
      async tickers() {
        calls.push('gate');
        return [
          { base: 'USDC', pair: 'USDC_USDT', last: 1, open: 1, vol: 999999, ts: null },
          { base: 'ETH3S', pair: 'ETH3S_USDT', last: 5, open: 5, vol: 999999, ts: null },
          ...makeTickers(20, 'TOK')
        ];
      }
    },
    binance: {
      async tickers() {
        calls.push('binance');
        return makeTickers(20, 'BNB');
      }
    }
  };

  // Binance is now primary #1 when healthy
  const primaryRes = await providers.fetchCryptoTickersWithFallback({
    sources: fakeSources,
    systemFeeds: market.DEFAULT_SYSTEM_FEEDS,
    cap: 50
  });
  assert.equal(primaryRes.ok, true);
  assert.equal(primaryRes.source, 'binance');
  assert.deepEqual(calls, ['binance']);

  // Fallback chain when Binance is down -> kucoin (too few after filter) -> okx (timeout) -> gate
  calls.length = 0;
  fakeSources.binance = {
    async tickers() {
      calls.push('binance');
      throw new Error('rate limit');
    }
  };
  const cryptoRes = await providers.fetchCryptoTickersWithFallback({
    sources: fakeSources,
    systemFeeds: market.DEFAULT_SYSTEM_FEEDS,
    cap: 50
  });
  assert.equal(cryptoRes.ok, true);
  assert.equal(cryptoRes.source, 'gate');
  assert.deepEqual(calls, ['binance', 'kucoin', 'okx', 'gate']);
  assert.equal(cryptoRes.rows.length, 20);
  assert.equal(cryptoRes.rows.some((r) => r.base === 'USDC' || r.base === 'ETH3S'), false);
});

test('4. Feed parsing, Jalali time, prevCloses, and unchanged-price timestamp preservation', () => {
  const nowSec = 1790000000;
  const freshIso = new Date((nowSec - 120) * 1000).toISOString();
  const staleIso = new Date((nowSec - 90 * 3600) * 1000).toISOString();

  const na = providers.parseNerkharaLatest({
    stale: false,
    generated_utc: freshIso,
    items: [
      { id: 'usd', unit: 'IRT', price: 91000, updated_utc: freshIso },
      { id: 'eur', unit: 'IRT', price: 99000, stale: true, updated_utc: freshIso },
      { id: 'gbp', unit: 'IRT', price: 115000, updated_utc: staleIso },
      { id: 'btc', unit: 'USD', price: 90000, updated_utc: freshIso }
    ]
  }, nowSec);
  assert.ok(na.usd);
  assert.equal(na.eur, undefined);
  assert.equal(na.gbp, undefined);
  assert.equal(na.btc, undefined);

  // Jalali conversion & domesticTime
  const [gy, gm, gd] = market.jalaliToGregorian(1403, 1, 1);
  assert.deepEqual([gy, gm, gd], [2024, 3, 20]);
  const dt = market.domesticTime({ date: '1403/01/01', time: '12:00' }, Date.UTC(2024, 2, 21));
  assert.equal(dt, Math.floor((Date.UTC(2024, 2, 20, 12, 0) - 12600000) / 1000));

  // Archive prevCloses extraction + resolveDomesticChange
  const archiveText = `{"items":[{"key":"dollar","days":[["1403/01/01",88000],["1403/01/02",90000]]}]}`;
  const prevMap = market.parseDomesticPrevClosesFromArchiveText(archiveText);
  assert.deepEqual(prevMap.usd, [88000, 90000]);
  assert.equal(market.resolveDomesticChange('usd', 91800, 0, prevMap, null), 2);
  assert.equal(market.resolveDomesticChange('usd', 91800, -1.35, prevMap, null), -1.35);

  // buildPriceItemRecord preserves original timestamp when price is unchanged and no sourceTimestamp is given
  const oldItem = { price: 91000, change: 1.2, t: nowSec - 600, sourceTimestamp: nowSec - 600, receivedAt: nowSec - 590 };
  const unchanged = market.buildPriceItemRecord({
    oldItem,
    price: 91000,
    change: null,
    src: 'wallex',
    sourceTimestamp: null,
    unit: 'IRT',
    nowSec
  });
  assert.equal(unchanged.effectiveT, nowSec - 600);
  assert.equal(unchanged.record.sourceTimestamp, nowSec - 600);
  assert.equal(unchanged.record.receivedAt, nowSec - 590);
  assert.equal(unchanged.record.checkedAt, nowSec);
  assert.equal(unchanged.record.change, 1.2);

  // buildPriceItemRecord prevents same-source older timestamp/price regression while still allowing failover to another source
  const liveItem = {
    price: 91500,
    change: 1.5,
    src: 'nerkhara',
    t: nowSec - 60,
    sourceTimestamp: nowSec - 60,
    receivedAt: nowSec - 55,
    checkedAt: nowSec - 55,
    unit: 'IRT'
  };
  const sameSrcOlder = market.buildPriceItemRecord({
    oldItem: liveItem,
    price: 91200,
    change: 1.1,
    src: 'nerkhara',
    sourceTimestamp: nowSec - 240,
    unit: 'IRT',
    nowSec
  });
  assert.equal(sameSrcOlder.regressed, true);
  assert.equal(sameSrcOlder.record.price, 91500);
  assert.equal(sameSrcOlder.effectiveT, nowSec - 60);
  assert.equal(sameSrcOlder.record.sourceTimestamp, nowSec - 60);
  assert.equal(sameSrcOlder.record.checkedAt, nowSec);

  const failoverSrcOlder = market.buildPriceItemRecord({
    oldItem: liveItem,
    price: 91200,
    change: 1.1,
    src: 'bonbast',
    sourceTimestamp: nowSec - 240,
    unit: 'IRT',
    nowSec
  });
  assert.equal(failoverSrcOlder.regressed, undefined);
  assert.equal(failoverSrcOlder.record.price, 91200);
  assert.equal(failoverSrcOlder.effectiveT, nowSec - 240);
});

test('5. Bonbast 2-step handshake, cookie forwarding, scaling, reset/stale rejection, and Wallex parsing', async () => {
  const nowSec = Math.floor(Date.UTC(2026, 6, 15, 12, 0, 0) / 1000);
  let capturedCookie = '';
  let capturedBody = '';

  const bonbastRes = await providers.fetchBonbastData({
    nowSec,
    fetchImpl: async (url, init) => {
      if (url === 'https://www.bonbast.com/') {
        return new Response(`<script>$.post('/json', {param: "abc_token_123"});</script>`, {
          status: 200,
          headers: { 'set-cookie': 'st_bb=xyz789; Path=/; HttpOnly' }
        });
      }
      if (url === 'https://www.bonbast.com/json') {
        capturedCookie = init.headers.cookie || '';
        capturedBody = String(init.body || '');
        return new Response(JSON.stringify({
          usd1: '91,500',
          eur1: '99,200',
          iqd1: '7,050', // per 100 IQD -> scaled /100
          last_modified: 'Jul 15, 2026 11:45'
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('', { status: 404 });
    }
  });

  assert.equal(capturedCookie, 'st_bb=xyz789');
  assert.equal(capturedBody, 'param=abc_token_123');
  assert.equal(bonbastRes.dict.usd.price, 91500);
  assert.equal(bonbastRes.dict.eur.price, 99200);
  assert.equal(bonbastRes.dict.iqd.price, 70.5);

  // Reset & >72h stale payloads rejected
  assert.deepEqual(providers.parseBonbastPayload({ reset: true, usd1: '91000' }, nowSec).dict, {});
  assert.deepEqual(providers.parseBonbastPayload({ usd1: '91000', last_modified: 'Jul 10, 2026 00:00' }, nowSec).dict, {});

  // Graceful network error
  const failedBonbast = await providers.fetchBonbastData({
    nowSec,
    fetchImpl: async () => { throw new Error('network error'); }
  });
  assert.deepEqual(failedBonbast, { dict: {}, ts: null });

  // Wallex UDF parsing: deduplication + isolated single-tick spike removal (1H uses 1m step, 1D uses 1h step)
  const wNow = 1790000000;
  const wPts = providers.parseWallexUdfHistory({
    s: 'ok',
    t: [wNow - 3000, wNow - 2400, wNow - 1800, wNow - 1500, wNow - 900, wNow - 300],
    c: [91000, 91100, 91200, 140000, 91300, 91400]
  }, { range: '1H', nowSec: wNow });
  assert.equal(wPts.some((p) => p[1] === 140000), false, 'Isolated Wallex spike must be filtered out');
  assert.ok(wPts.length >= 4);

  const wPts1D = providers.parseWallexUdfHistory({
    s: 'ok',
    t: [wNow - 5 * 3600, wNow - 4 * 3600, wNow - 3 * 3600, wNow - 2 * 3600, wNow - 3600, wNow - 300],
    c: [91000, 91100, 91200, 140000, 91300, 91400]
  }, { range: '1D', nowSec: wNow });
  assert.equal(wPts1D.some((p) => p[1] === 140000), false, 'Isolated 1D Wallex spike must be filtered out');
  assert.ok(wPts1D.length >= 4);

  // Wallex error fallback returns []
  const wErr = await providers.fetchWallexHistory({
    symbol: 'USDTTMN',
    range: '1D',
    nowSec: wNow,
    fetchJson: async () => { throw new Error('timeout'); }
  });
  assert.deepEqual(wErr, []);
});

test('6. Domestic 1H/1D source continuity, anchor compatibility, and multi-day source alignment', async () => {
  const now = 1790000000;
  const intradayTicks = [
    [now - 3000, 91000, 'nerkhara'],
    [now - 2400, 94500, 'bonbast'], // transient outage from different source
    [now - 1800, 91200, 'nerkhara'],
    [now - 600, 91400, 'nerkhara']
  ];
  const liveItem = { price: 91500, src: 'nerkhara', t: now - 120, sourceTimestamp: now - 120 };

  const res1H = await history.resolveArchiveHistory({
    id: 'usd',
    range: '1H',
    liveItem,
    nowSec: now,
    adapters: {
      getIntradayPoints: async () => intradayTicks
    }
  });
  assert.equal(res1H.chartSource, 'nerkhara');
  assert.deepEqual(res1H.points.map((p) => p[1]), [91000, 91200, 91400, 91500]);

  // 1D with compatible NerkhAra anchor vs incompatible IranMarket anchor
  const dayStr = new Date((now - 86400) * 1000).toISOString().slice(0, 10);
  const res1D = await history.resolveArchiveHistory({
    id: 'usd',
    range: '1D',
    liveItem,
    nowSec: now,
    adapters: {
      getIntradayPoints: async () => intradayTicks,
      fetchNerkharaDaily: async () => ({ points: [[dayStr, 90700]] }),
      fetchIranMarketDaily: async () => ({ meta: { unit: 'toman' }, data: [{ date: dayStr, open: 86000, close: 86500 }] })
    }
  });
  assert.equal(res1D.chartSource, 'nerkhara');
  assert.equal(res1D.points[0][1], 90700);
  assert.equal(res1D.points.some((p) => p[1] === 86500 || p[1] === 94500), false);

  // Multi-day (1W) prefers NerkhAra when live source is NerkhAra
  const d1 = new Date((now - 5 * 86400) * 1000).toISOString().slice(0, 10);
  const d2 = new Date((now - 3 * 86400) * 1000).toISOString().slice(0, 10);
  const d3 = new Date((now - 1 * 86400) * 1000).toISOString().slice(0, 10);
  const res1W = await history.resolveArchiveHistory({
    id: 'usd',
    range: '1W',
    liveItem,
    nowSec: now,
    adapters: {
      getRecentIntradayForMultiTail: async () => [],
      fetchNerkharaDaily: async () => ({ points: [[d1, 90000], [d2, 90500], [d3, 91200]] }),
      fetchIranMarketDaily: async () => ({ meta: { unit: 'toman' }, data: [{ date: d1, close: 87000 }, { date: d2, close: 87500 }] })
    }
  });
  assert.equal(res1W.source, 'nerkhara');
  assert.equal(res1W.chartSource, 'nerkhara');
  assert.equal(res1W.points.at(-1)[1], 91500);
});

test('7. Exchange crypto history (Binance primary, 1Y avoids OKX first + fallback race) & sparkline builder', async () => {
  const now = 1790000000;
  assert.equal(providers.DEFAULT_CRYPTO_FEED_ORDER[0], 'binance');
  const order1Y = history.resolveExchangeHistoryOrder('1Y', 'okx');
  assert.equal(order1Y[0], 'binance');
  assert.ok(order1Y.indexOf('gate') < order1Y.indexOf('okx'));

  // Minimum range coverage validation: allow partial multi-day history (>= threshold) while rejecting tiny scraps
  const twoHourPts = [
    [now - 7200, 1.0],
    [now - 3600, 1.1],
    [now - 600, 1.2]
  ];
  assert.equal(history.hasSufficientRangeCoverage(twoHourPts, '1D'), true);
  assert.equal(history.hasSufficientRangeCoverage(twoHourPts, '3D'), false);
  assert.equal(history.hasSufficientRangeCoverage(twoHourPts, '1W'), false);

  const oneDayPts = [
    [now - 86400, 1.0],
    [now - 43200, 1.1],
    [now - 3600, 1.2]
  ];
  assert.equal(history.hasSufficientRangeCoverage(oneDayPts, '3D'), true);
  assert.equal(history.hasSufficientRangeCoverage(oneDayPts, '1M'), false);
  assert.equal(history.hasSufficientRangeCoverage(oneDayPts, '1Y'), false);
  assert.equal(history.hasSufficientRangeCoverage(oneDayPts, '3Y'), false);

  const sevenDayPts = [
    [now - 8 * 86400, 1.0],
    [now - 3 * 86400, 1.4],
    [now - 3600, 1.8]
  ];
  assert.equal(history.hasSufficientRangeCoverage(sevenDayPts, '1W'), true);
  assert.equal(history.hasSufficientRangeCoverage(sevenDayPts, '1M'), true);
  assert.equal(history.hasSufficientRangeCoverage(sevenDayPts, '1Y'), true);
  assert.equal(history.hasSufficientRangeCoverage(sevenDayPts, '3Y'), true);

  // Sparkline gap detector & bucketed rolling merge (prevents 10-hour holes + 1m tail crowding)
  const gappedSpark = [];
  for (let i = 0; i < 12; i++) gappedSpark.push([now - 86400 + i * 3600, 48000 + i * 40]);
  for (let i = 0; i < 36; i++) gappedSpark.push([now - 2160 + i * 60, 48700 + i]);
  assert.equal(sparks.hasSparkSeriesGap(gappedSpark, now), true);

  const smoothSpark = [];
  for (let i = 0; i < 48; i++) smoothSpark.push([now - 47 * 1800 + i * 1800, 48000 + i * 15]);
  assert.equal(sparks.hasSparkSeriesGap(smoothSpark, now), false);

  const mergedBucketed = sparks.mergeRollingSparkPoints(
    smoothSpark,
    now + 60,
    49123,
    { minStepSec: 1800 }
  );
  assert.equal(mergedBucketed.length, 48, 'Within same 30m bucket must update tail in-place instead of appending 1m ticks');
  assert.equal(mergedBucketed.at(-1)[1], 49123);
  assert.equal(sparks.hasSparkSeriesGap(mergedBucketed, now + 60), false);

  const tailOnlySpark = [];
  for (let i = 0; i < 40; i++) tailOnlySpark.push([now - 23400 + i * 600, 91800 + i]);
  assert.equal(sparks.hasSparkSeriesGap(tailOnlySpark, now, { maxHeadGapSec: 7200 }), true, 'Must detect missing left-window coverage even when tail ticks are dense');

  const tried = [];
  const exHit = await history.resolveExchangeCryptoHistory({
    id: 'btc',
    range: '1D',
    liveItem: { sym: 'BTC', src: 'kucoin', pair: 'BTC-USDT', price: 95200, t: now - 30, sourceTimestamp: now - 30 },
    nowSec: now,
    liveRefTs: now - 30,
    sources: {
      kucoin: {
        async klines() {
          tried.push('kucoin');
          throw new Error('rate limit');
        }
      },
      okx: {
        async klines() {
          tried.push('okx');
          return [
            [now - 7200, 94500],
            [now - 3600, 94800],
            [now - 1800, 95000]
          ];
        }
      },
      gate: {
        async klines() {
          tried.push('gate');
          throw new Error('down');
        }
      }
    }
  });
  assert.equal(exHit.name, 'okx');
  assert.equal(tried[0], 'kucoin');
  // Because live src is kucoin while chart src is okx, live tail must NOT be blindly appended
  assert.equal(exHit.points.at(-1)[1], 95000);

  // buildSparksSnapshot: domestic cold-start archive backfill + USDT Wallex fallback + crypto backfill + epoch abort
  const items = {
    usd: { price: 91500, src: 'nerkhara', unit: 'IRT', t: now - 60, sourceTimestamp: now - 60 },
    usdt: { price: 92000, src: 'wallex', unit: 'IRT', t: now - 60, sourceTimestamp: now - 60 },
    btc: { crypto: 1, sym: 'BTC', pair: 'BTC-USDT', src: 'kucoin', unit: 'USDT', price: 95200, vol: 9e8, change: 3.2, t: now - 60, sourceTimestamp: now - 60 }
  };
  const cooldowns = new Map();
  const built = await sparks.buildSparksSnapshot({
    prevSnap: sparks.emptySparksSnapshot(),
    items,
    nowSec: now,
    domesticSeriesMap: new Map(),
    options: { sparseDomArchiveBackfill: true, maxCryptoBackfill: 4, cryptoConcurrency: 2 },
    adapters: {
      canAttemptBackfill: (k, t) => t >= (cooldowns.get(k) || 0),
      onBackfillResult: (k, ok, t) => ok ? cooldowns.delete(k) : cooldowns.set(k, t + 600),
      fetchDomestic1DArchive: async () => ({
        points: [[now - 43200, 90800], [now - 60, 91500]],
        source: 'd1_intraday',
        chartSource: 'nerkhara'
      }),
      fetchUsdt1DWallex: async () => [[now - 7200, 91700], [now - 3600, 91900]],
      fetchCrypto1HKlines: async () => ({
        srcName: 'kucoin',
        points: [[now - 7200, 94200], [now - 3600, 94900]]
      })
    }
  });
  assert.equal(built.changed, true);
  assert.equal(built.aborted, false);
  assert.equal(built.snapshot.sparks.usd.u, 'nerkhara');
  assert.equal(built.snapshot.sparks.usdt.u, 'wallex');
  assert.equal(built.snapshot.sparks.btc.u, 'kucoin');
  assert.equal(built.snapshot.sparks.btc.p.at(-1)[1], 95200);

  // USDT: 40 short intraday ticks covering 6.5h must NOT overwrite a 24h Wallex spark
  const fullWallex24h = Array.from({ length: 24 }, (_, i) => [now - (23 - i) * 3600, 91500 + i * 20]);
  const shortTail40 = Array.from({ length: 40 }, (_, i) => [now - 23400 + i * 585, 91900 + i, 'nerkhara']);
  let wallexHealCalled = 0;
  const preservedUsdt = await sparks.buildSparksSnapshot({
    prevSnap: {
      ...sparks.emptySparksSnapshot(),
      sparks: {
        usdt: { r: '1D', p: fullWallex24h, s: 'wallex', u: 'wallex' }
      }
    },
    items: { usdt: { price: 92000, src: 'nerkhara', unit: 'IRT', t: now - 30, sourceTimestamp: now - 30 } },
    nowSec: now,
    domesticSeriesMap: new Map([['usdt', shortTail40]]),
    adapters: {
      fetchUsdt1DWallex: async () => {
        wallexHealCalled++;
        return fullWallex24h;
      }
    }
  });
  assert.equal(wallexHealCalled, 0);
  assert.equal(preservedUsdt.snapshot.sparks.usdt.u, 'wallex');
  assert.ok(preservedUsdt.snapshot.sparks.usdt.p[0][0] <= now - 82800);

  // USDT: if spark was already truncated to 6.5h, hasSparkSeriesGap triggers Wallex backfill to restore 24h
  const healedUsdt = await sparks.buildSparksSnapshot({
    prevSnap: {
      ...sparks.emptySparksSnapshot(),
      sparks: {
        usdt: { r: '1D', p: shortTail40.map(([ts, v]) => [ts, v]), s: 'wallex', u: 'nerkhara' }
      }
    },
    items: { usdt: { price: 92000, src: 'nerkhara', unit: 'IRT', t: now - 30, sourceTimestamp: now - 30 } },
    nowSec: now,
    domesticSeriesMap: new Map([['usdt', shortTail40]]),
    adapters: {
      fetchUsdt1DWallex: async () => {
        wallexHealCalled++;
        return fullWallex24h;
      }
    }
  });
  assert.equal(wallexHealCalled, 1);
  assert.equal(healedUsdt.snapshot.sparks.usdt.u, 'wallex');
  assert.ok(healedUsdt.snapshot.sparks.usdt.p[0][0] <= now - 82800);

  // Epoch abort prevents mutating snapshot
  const aborted = await sparks.buildSparksSnapshot({
    prevSnap: built.snapshot,
    items,
    nowSec: now + 60,
    adapters: { shouldAbort: () => true }
  });
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.changed, false);
});

test('8. Icon catalog, resolver disambiguation, prefix stripping, and dynamic map fast-path/remote merge', async () => {
  assert.ok(Object.keys(icons.LEGACY_COINCAP_ICONS).length >= 80);
  assert.ok(Object.keys(icons.CURATED_CRYPTO_ICONS).length >= 30);
  assert.ok(icons.REAL_X_CRYPTOS.has('xrp'));

  const localMap = icons.buildLocalCryptoIconsMap();
  assert.ok(Object.keys(localMap).length >= 1000, 'Expected >= 1000 bundled local icons');
  assert.ok(localMap.btc.startsWith('/logos/crypto/'));

  // Ambiguous symbol guard prevents wrong symbol fallback
  const ambig = icons.resolveCryptoIconByAssetId(
    { id: 'unknown-coin', sym: 'xyz', name: 'Unknown Coin' },
    { localIcons: { xyz: '/logos/crypto/xyz.png' }, symbolCounts: { xyz: 2 }, realXCryptos: icons.REAL_X_CRYPTOS }
  );
  assert.equal(ambig, '');

  // 1000-prefix stripping resolves underlying token
  const stripped = icons.resolveCryptoIconByAssetId(
    { id: '1000pepe', sym: '1000pepe' },
    { localIcons: { pepe: '/logos/crypto/pepe.png' }, symbolCounts: { '1000pepe': 1 }, realXCryptos: icons.REAL_X_CRYPTOS }
  );
  assert.equal(stripped, '/logos/crypto/pepe.png');

  // x-stock fallback applies to xtsla but NOT to real X crypto xrp
  const xStock = icons.resolveCryptoIconByAssetId(
    { id: 'xtsla', sym: 'xtsla' },
    { localIcons: {}, realXCryptos: icons.REAL_X_CRYPTOS }
  );
  assert.equal(xStock, 'https://financialmodelingprep.com/image-stock/TSLA.png');
  const realX = icons.resolveCryptoIconByAssetId(
    { id: 'xrp', sym: 'xrp' },
    { localIcons: {}, realXCryptos: icons.REAL_X_CRYPTOS }
  );
  assert.equal(realX, '');

  // Local fast-path avoids remote calls when all active cryptos are locally covered
  let remoteCalled = false;
  const fast = await icons.buildDynamicCryptoIconsMap({
    pricesItems: { btc: { crypto: 1, sym: 'BTC', name: 'Bitcoin' } },
    localIcons: localMap,
    fetchJson: async () => { remoteCalled = true; return null; }
  });
  assert.equal(fast.usedLocalFastPath, true);
  assert.equal(remoteCalled, false);
  assert.equal(fast.icons.btc, localMap.btc);

  // Remote merge handles missing active crypto cleanly
  const merged = await icons.buildDynamicCryptoIconsMap({
    pricesItems: { brandnewtoken: { crypto: 1, sym: 'BNTNEW', name: 'Brand New Token' } },
    localIcons: { btc: '/logos/crypto/btc.png' },
    fetchJson: async (url) => {
      if (url.includes('coinmarketcap')) {
        return { data: { cryptoCurrencyList: [{ id: 99999, symbol: 'BNTNEW', slug: 'brandnewtoken', name: 'Brand New Token' }] } };
      }
      return [];
    }
  });
  assert.equal(merged.usedLocalFastPath, false);
  assert.equal(merged.icons.brandnewtoken, 'https://s2.coinmarketcap.com/static/img/coins/64x64/99999.png');
});

test('9. Worker & Preview adapter parity under identical mocked upstream payloads', async () => {
  const nowSec = 1790000000;
  const isoNow = new Date((nowSec - 30) * 1000).toISOString();

  const mockedFetch = async (url) => {
    if (url.includes('kucoin.com/api/v1/market/allTickers')) {
      const ticker = Array.from({ length: 20 }, (_, i) => ({
        symbol: i === 0 ? 'BTC-USDT' : `TOK${i}-USDT`,
        last: String(i === 0 ? 95000 : 10 + i),
        changeRate: '0.02',
        volValue: String(500000 - i * 1000)
      }));
      return new Response(JSON.stringify({ data: { time: nowSec * 1000, ticker } }), { status: 200 });
    }
    if (url.includes('nerkhara.com/api/v1/latest.json')) {
      return new Response(JSON.stringify({
        stale: false,
        generated_utc: isoNow,
        items: [
          { id: 'usd', unit: 'IRT', price: 91200, change_pct: 0.75, updated_utc: isoNow },
          { id: 'eur', unit: 'IRT', price: 99100, change_pct: 0.55, updated_utc: isoNow }
        ]
      }), { status: 200 });
    }
    if (url.includes('wallex.ir/v1/markets')) {
      return new Response(JSON.stringify({
        result: { symbols: { USDTTMN: { stats: { lastPrice: '92050', '24h_ch': '0.4' } } } }
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  // Worker-configured adapters
  const workerFetchJson = providers.createFetchJson({
    fetchImpl: mockedFetch,
    defaultHeaders: { accept: 'application/json', 'user-agent': 'Darayi/2.0 (cloudflare-worker)' },
    defaultTimeoutSec: 5
  });
  const workerSources = providers.createExchangeSources({
    fetchJson: workerFetchJson,
    nowSec: () => nowSec,
    binanceHosts: ['https://data-api.binance.vision/api/v3', 'https://api.binance.com/api/v3'],
    breakOnBinance403: true
  });

  // Preview-configured adapters
  const previewFetchJson = providers.createFetchJson({
    fetchImpl: mockedFetch,
    defaultHeaders: { accept: 'application/json', 'user-agent': 'Darayi/1.0 (personal portfolio app)' },
    defaultTimeoutSec: 7
  });
  const previewSources = providers.createExchangeSources({
    fetchJson: previewFetchJson,
    nowSec: () => nowSec,
    binanceHosts: ['https://data-api.binance.vision/api/v3'],
    breakOnBinance403: false
  });

  const [wDom, pDom, wCry, pCry] = await Promise.all([
    providers.fetchDomesticAndTetherBatch({
      fetchJson: workerFetchJson,
      fetchBonbast: async () => ({ dict: {}, ts: null }),
      systemFeeds: market.DEFAULT_SYSTEM_FEEDS,
      nowSec
    }),
    providers.fetchDomesticAndTetherBatch({
      fetchJson: previewFetchJson,
      fetchBonbast: async () => ({ dict: {}, ts: null }),
      systemFeeds: market.DEFAULT_SYSTEM_FEEDS,
      nowSec
    }),
    providers.fetchCryptoTickersWithFallback({ sources: workerSources, systemFeeds: market.DEFAULT_SYSTEM_FEEDS, cap: 50 }),
    providers.fetchCryptoTickersWithFallback({ sources: previewSources, systemFeeds: market.DEFAULT_SYSTEM_FEEDS, cap: 50 })
  ]);

  assert.deepEqual(wDom.tetherResult, pDom.tetherResult);
  assert.deepEqual(wDom.domesticRecords, pDom.domesticRecords);
  assert.deepEqual(wCry, pCry);
});

test('shared-core (Stage 5): f_nobitex_ws is supported domestic USDT WebSocket while arbitrary custom wss:// feeds stay inactive/unsupported', () => {
  const nobitex = market.DEFAULT_SYSTEM_FEEDS.find((f) => f.id === 'f_nobitex_ws');
  assert.ok(nobitex, 'f_nobitex_ws entry must be present in DEFAULT_SYSTEM_FEEDS');
  assert.equal(nobitex.type, 'tether');
  assert.equal(nobitex.status, 'active');
  assert.equal(nobitex.supported, true);
  const wallex = market.DEFAULT_SYSTEM_FEEDS.find((f) => f.id === 'f_wallex');
  assert.ok(wallex, 'f_wallex entry must remain in DEFAULT_SYSTEM_FEEDS as tether backup');
  assert.equal(nobitex.priority, 9);
  assert.ok(nobitex.priority < wallex.priority, 'f_nobitex_ws must be primary ahead of f_wallex');

  const normalized = market.normalizeSystemFeeds([
    {
      id: 'f_nobitex_ws',
      name: 'Nobitex USDT/IRT WebSocket',
      url: 'wss://ws.nobitex.ir/connection/websocket',
      type: 'tether',
      status: 'active',
      pingMs: 24,
      reliability: '99.9%',
      priority: 1
    },
    {
      id: 'f_custom_ws',
      name: 'Custom WS',
      url: 'wss://ws.bitpin.ir/ws',
      type: 'crypto',
      status: 'active',
      pingMs: 15,
      reliability: '99.5%',
      priority: 10
    },
    {
      id: 'f_kucoin',
      name: 'KuCoin Tickers API',
      url: 'https://api.kucoin.com/api/v1/market/allTickers',
      type: 'crypto',
      status: 'active',
      pingMs: 48,
      reliability: '100%',
      priority: 1
    }
  ]);

  const formattedNobitex = market.formatFeed(normalized.find((f) => f.id === 'f_nobitex_ws'));
  assert.equal(formattedNobitex.active, true);
  assert.equal(formattedNobitex.status, 'active');
  assert.equal(formattedNobitex.supported, true);
  assert.equal(formattedNobitex.protocol, 'wss');
  assert.equal(market.isSupportedWebSocketFeed(formattedNobitex), true);

  const formattedCustomWs = market.formatFeed(normalized.find((f) => f.id === 'f_custom_ws'));
  assert.equal(formattedCustomWs.active, false);
  assert.equal(formattedCustomWs.supported, false);
  assert.equal(formattedCustomWs.pingMs, null);

  const formattedKucoin = market.formatFeed(normalized.find((f) => f.id === 'f_kucoin'));
  assert.equal(formattedKucoin.active, true);
  assert.equal(formattedKucoin.supported, true);
  assert.equal(formattedKucoin.pingMs, 48);
  assert.equal(market.isWebSocketFeed(formattedKucoin), false);
  assert.equal(market.isWebSocketFeed(formattedNobitex), false);
  assert.equal(market.isWebSocketFeed(formattedCustomWs), true);
});

test('shared-core (Storefront Parity): extrema-preserving 48-pt sparklines, 5m crypto / 1h domestic 1D config, and storefront TTLs', () => {
  assert.equal(sparks.SPARK_MAX_POINTS, 48);
  assert.deepEqual(market.CHART_KLINE_CONFIG['1D'], ['5m', 288]);
  assert.equal(history.getStorefrontHistoryTtlSec('1H'), 300);
  assert.equal(history.getStorefrontHistoryTtlSec('1D'), 300);
  assert.equal(history.getStorefrontHistoryTtlSec('3D'), 1800);
  assert.equal(history.getStorefrontHistoryTtlSec('1W'), 1800);
  assert.equal(history.getStorefrontHistoryTtlSec('1M'), 7200);
  assert.equal(history.getStorefrontHistoryTtlSec('1Y'), 21600);
  assert.equal(history.PRECOMPUTED_HISTORY_ASSET_IDS.length, 15);
  assert.ok(history.PRECOMPUTED_HISTORY_ASSET_IDS.includes('gold18'));
  assert.ok(history.PRECOMPUTED_HISTORY_ASSET_IDS.includes('btc'));

  // Build dense 200-point series with sharp peak (125000) and sharp trough (82000) in interior
  const baseTs = 1790000000;
  const dense = [];
  for (let i = 0; i < 200; i++) {
    let val = 95000 + Math.sin(i / 15) * 1000;
    if (i === 57) val = 125000;
    if (i === 131) val = 82000;
    dense.push([baseTs + i * 300, Math.round(val)]);
  }
  const sampled = sparks.downsampleSparkPoints(dense, sparks.SPARK_MAX_POINTS);
  assert.equal(sampled.length, 48, 'Downsampled spark must contain exact SPARK_MAX_POINTS (48) points');
  assert.deepEqual(sampled[0], dense[0], 'First point must be preserved');
  assert.deepEqual(sampled[sampled.length - 1], dense[dense.length - 1], 'Last point must be preserved');
  assert.ok(sampled.some((p) => p[1] === 125000), 'Extrema-preserving downsampler MUST keep true peak');
  assert.ok(sampled.some((p) => p[1] === 82000), 'Extrema-preserving downsampler MUST keep true trough');
  for (let i = 1; i < sampled.length; i++) {
    assert.ok(sampled[i][0] > sampled[i - 1][0], 'Downsampled timestamps must stay strictly ascending');
  }
});

test('shared-core: unified sampling intervals (1D=5m/1h, 3D=1h, 1W=4h, 1M=8h, 1Y=1d, 3Y=3d), resampling, and exchange adapters', async () => {
  assert.equal(market.CHART_RANGES['3Y'], 94608000);
  assert.deepEqual(market.CHART_KLINE_CONFIG['1H'], ['1m', 60]);
  assert.deepEqual(market.CHART_KLINE_CONFIG['1D'], ['5m', 288]);
  assert.deepEqual(market.CHART_KLINE_CONFIG['3D'], ['1h', 72]);
  assert.deepEqual(market.CHART_KLINE_CONFIG['1W'], ['4h', 42]);
  assert.deepEqual(market.CHART_KLINE_CONFIG['1M'], ['8h', 90]);
  assert.deepEqual(market.CHART_KLINE_CONFIG['1Y'], ['1d', 365]);
  assert.deepEqual(market.CHART_KLINE_CONFIG['3Y'], ['3d', 365]);
  assert.equal(history.getStorefrontHistoryTtlSec('3Y'), 43200);
  assert.ok(history.PRECOMPUTED_HISTORY_RANGES.includes('3Y'));

  // Unified resolutions across crypto (btc), domestic (usd), and usdt
  assert.equal(history.resolveHistoryResolution('1H', 'kucoin', false, 'btc'), '1m');
  assert.equal(history.resolveHistoryResolution('1H', 'd1_intraday', true, 'usd'), '5m');
  assert.equal(history.resolveHistoryResolution('1H', 'wallex', false, 'usdt'), '5m');
  assert.equal(history.resolveHistoryResolution('1D', 'kucoin', false, 'btc'), '5m');
  assert.equal(history.resolveHistoryResolution('1D', 'd1_intraday', true, 'usd'), '1h');
  assert.equal(history.resolveHistoryResolution('1D', 'wallex', false, 'usdt'), '1h');

  for (const [src, isDom, aid] of [
    ['kucoin', false, 'btc'],
    ['d1_hourly', true, 'usd'],
    ['d1_daily', true, 'usd'],
    ['wallex', true, 'usdt']
  ]) {
    assert.equal(history.resolveHistoryResolution('3D', src, isDom, aid), '1h');
    assert.equal(history.resolveHistoryResolution('1W', src, isDom, aid), '4h');
    assert.equal(history.resolveHistoryResolution('1M', src, isDom, aid), '8h');
    assert.equal(history.resolveHistoryResolution('1Y', src, isDom, aid), '1d');
    assert.equal(history.resolveHistoryResolution('3Y', src, isDom, aid), '3d');
  }

  // Resampling hourly 30-day data (720 pts) -> 1h (3D), 4h (1W), 8h (1M)
  const baseTs = 1770000000 - (1770000000 % (3 * 86400));
  const hourly30d = [];
  for (let h = 0; h < 720; h++) {
    hourly30d.push([baseTs + h * 3600, 100 + h]);
  }
  const rs3d = history.resampleHistoryPointsForRange(hourly30d.slice(-72), '3D');
  const rs1w = history.resampleHistoryPointsForRange(hourly30d.slice(-168), '1W');
  const rs1m = history.resampleHistoryPointsForRange(hourly30d, '1M');
  assert.equal(rs3d.length, 72, '72 hourly points resampled to 1h must yield 72 points');
  assert.equal(rs1w.length, 42, '168 hourly points resampled to 4h must yield 42 points');
  assert.equal(rs1m.length, 90, '720 hourly points resampled to 8h must yield 90 points');

  // Resampling 3 years of daily data -> daily (1Y) and 3-day (3Y)
  const daily3y = [];
  for (let d = 0; d < 1095; d++) {
    daily3y.push([baseTs + d * 86400, 50000 + d * 10]);
  }
  const rs1y = history.resampleHistoryPointsForRange(daily3y.slice(-365), '1Y');
  const rs3y = history.resampleHistoryPointsForRange(daily3y, '3Y');
  assert.equal(rs1y.length, 365, '365 daily points at 1d resolution must preserve 365 points');
  assert.equal(rs3y.length, 365, `1095 daily points resampled to 3d must yield 365 points, got ${rs3y.length}`);

  // Exchange adapter interval translations (8h, 3d, 4h, 1d across KuCoin/OKX/Gate/Binance)
  const seenUrls = [];
  const sources = providers.createExchangeSources({
    nowSec: () => 1790000000,
    fetchJson: async (url) => {
      seenUrls.push(url);
      if (url.includes('okx.com')) return { code: '0', data: [] };
      if (url.includes('kucoin.com')) return { data: [] };
      return [];
    }
  });
  await sources.kucoin.klines('BTC-USDT', '8h', 90);
  await sources.kucoin.klines('BTC-USDT', '3d', 365);
  await sources.okx.klines('BTC-USDT', '8h', 90);
  await sources.okx.klines('BTC-USDT', '3d', 365);
  await sources.gate.klines('BTC_USDT', '8h', 90);
  await sources.gate.klines('BTC_USDT', '3d', 365);
  await sources.binance.klines('BTCUSDT', '3d', 365);

  assert.ok(seenUrls.some((u) => u.includes('kucoin.com') && u.includes('type=8hour')), 'KuCoin 8h must fetch 8hour');
  assert.ok(seenUrls.some((u) => u.includes('kucoin.com') && u.includes('type=1day')), 'KuCoin 3d must fetch 1day for resampling');
  assert.ok(seenUrls.some((u) => u.includes('okx.com') && u.includes('bar=4H')), 'OKX 8h must fetch bar=4H for resampling');
  assert.ok(seenUrls.some((u) => u.includes('okx.com') && u.includes('bar=1D')), 'OKX 3d must fetch bar=1D for resampling');
  assert.ok(seenUrls.some((u) => u.includes('gateio.ws') && u.includes('interval=8h')), 'Gate 8h must fetch 8h');
  assert.ok(seenUrls.some((u) => u.includes('gateio.ws') && u.includes('interval=1d')), 'Gate 3d must fetch 1d for resampling');
  assert.ok(seenUrls.some((u) => u.includes('binance') && u.includes('interval=3d')), 'Binance 3d must fetch 3d');
});

test('shared-core: domestic chart resolution validation, pre-noon UTC archive clamping, partial D1+archive merge, and 1D spark resampling', async () => {
  // 1. isPayloadResolutionCurrent validates exact resolution for domestic, usdt, and crypto
  assert.equal(history.isPayloadResolutionCurrent('usd', '1D', { resolution: '1h' }), true);
  assert.equal(history.isPayloadResolutionCurrent('usd', '1D', { resolution: '5m' }), false);
  assert.equal(history.isPayloadResolutionCurrent('usd', '3D', { resolution: '1h' }), true);
  assert.equal(history.isPayloadResolutionCurrent('usd', '3D', { resolution: '1d' }), false);
  assert.equal(history.isPayloadResolutionCurrent('usd', '1W', { resolution: '4h' }), true);
  assert.equal(history.isPayloadResolutionCurrent('usd', '1M', { resolution: '8h' }), true);
  assert.equal(history.isPayloadResolutionCurrent('usd', '1Y', { resolution: '1d' }), true);
  assert.equal(history.isPayloadResolutionCurrent('usd', '3Y', { resolution: '3d' }), true);
  assert.equal(history.isPayloadResolutionCurrent('usd', '3D', { points: [[1, 90000], [2, 90100]] }), false);
  assert.equal(history.isPayloadResolutionCurrent('usdt', '1D', { resolution: '1h' }), true);
  assert.equal(history.isPayloadResolutionCurrent('usdt', '1D', { resolution: '5m' }), false);
  assert.equal(history.isPayloadResolutionCurrent('btc', '1D', { resolution: '5m' }), true);
  assert.equal(history.isPayloadResolutionCurrent('btc', '3D', { resolution: '1h' }), true);

  // 2. Archive dates at T12:00:00Z must NOT appear at future timestamps when nowSec is before 12:00 UTC
  const morningNow = Math.floor(Date.UTC(2026, 11, 16, 6, 30, 0) / 1000);
  const todayStr = '2026-12-16';
  const yestStr = '2026-12-15';
  const twoDaysStr = '2026-12-14';
  const threeDaysStr = '2026-12-13';

  const intradayTicks = [];
  for (let h = 36; h >= 1; h--) {
    intradayTicks.push([morningNow - h * 3600, 91000 + (36 - h) * 15, 'nerkhara']);
  }
  const liveItem = { price: 92200, src: 'nerkhara', t: morningNow - 60, sourceTimestamp: morningNow - 60 };

  const res3D = await history.resolveArchiveHistory({
    id: 'usd',
    range: '3D',
    liveItem,
    nowSec: morningNow,
    adapters: {
      getRecentIntradayForMultiTail: async () => intradayTicks,
      fetchNerkharaDaily: async () => ({
        points: [[threeDaysStr, 90200], [twoDaysStr, 90500], [yestStr, 91100], [todayStr, 91800]]
      })
    }
  });
  assert.equal(history.resolveHistoryResolution('3D', res3D.source, true, 'usd'), '1h');
  assert.ok(res3D.points.every((p) => p[0] <= morningNow), 'No archive point may exceed nowSec before 12:00 UTC');
  assert.ok(res3D.points.length >= 25, `Partial D1 + archive merge must retain hourly ticks, got ${res3D.points.length}`);
  assert.equal(res3D.points.at(-1)[1], 92200, 'Live point must remain intact when today T12:00Z archive is in future');

  const res1W = await history.resolveArchiveHistory({
    id: 'usd',
    range: '1W',
    liveItem,
    nowSec: morningNow,
    adapters: {
      getRecentIntradayForMultiTail: async () => intradayTicks,
      fetchNerkharaDaily: async () => ({
        points: [
          ['2026-12-10', 89500], ['2026-12-11', 89800], ['2026-12-12', 90000],
          [threeDaysStr, 90200], [twoDaysStr, 90500], [yestStr, 91100], [todayStr, 91800]
        ]
      })
    }
  });
  assert.equal(history.resolveHistoryResolution('1W', res1W.source, true, 'usd'), '4h');
  assert.ok(res1W.points.every((p) => p[0] <= morningNow));

  // 3. Domestic 1D detail chart resamples to hourly (1h) while sparks preserve <= 48 points
  const denseDom = [];
  for (let i = 0; i < 288; i++) {
    denseDom.push([morningNow - (288 - i) * 300, 91000 + i]);
  }
  const res1D = await history.resolveArchiveHistory({
    id: 'usd',
    range: '1D',
    liveItem,
    nowSec: morningNow,
    adapters: {
      getIntradayPoints: async () => denseDom.map(([ts, val]) => [ts, val, 'nerkhara'])
    }
  });
  assert.equal(history.resolveHistoryResolution('1D', res1D.source, true, 'usd'), '1h');
  assert.ok(res1D.points.length <= 26, `Domestic 1D chart resampled to 1h should have <= 26 hourly pts, got ${res1D.points.length}`);

  const builtDomSpark = await sparks.buildSparksSnapshot({
    prevSnap: sparks.emptySparksSnapshot(),
    items: {
      usd: { price: 91300, src: 'nerkhara', unit: 'IRT', t: morningNow, sourceTimestamp: morningNow }
    },
    nowSec: morningNow,
    domesticSeriesMap: new Map([['usd', denseDom]]),
    options: { sparseDomArchiveBackfill: false },
    adapters: {}
  });
  assert.ok(builtDomSpark.snapshot.sparks.usd.p.length <= sparks.SPARK_MAX_POINTS);
});

test('shared-core: 1W cross-source D1 intraday tail splices onto external daily archive when continuous and rejects large jumps', async () => {
  const nowSec = Math.floor(Date.UTC(2026, 11, 16, 16, 0, 0) / 1000);
  const dailyRows = [];
  for (let d = 7; d >= 0; d--) {
    const dt = new Date((nowSec - d * 86400) * 1000).toISOString().slice(0, 10);
    dailyRows.push({ date: dt, close: 90000 + (7 - d) * 100 });
  }
  const archivePayload = { meta: { unit: 'toman' }, data: dailyRows };
  const continuousTail = [];
  for (let h = 36; h >= 1; h--) {
    continuousTail.push([nowSec - h * 3600, 90560 + (36 - h) * 8, 'tgju']);
  }
  const continuousRes = await history.resolveArchiveHistory({
    id: 'usd',
    range: '1W',
    liveItem: { price: 90850, src: 'tgju', t: nowSec - 60, sourceTimestamp: nowSec - 60 },
    nowSec,
    adapters: {
      getRecentIntradayForMultiTail: async () => continuousTail,
      fetchIranMarketDaily: async () => archivePayload
    }
  });
  assert.equal(continuousRes.source, 'iran_market');
  assert.ok(
    continuousRes.points.length >= 10,
    `Continuous tgju intraday tail must splice onto iran_market daily archive for 1W 4h density, got ${continuousRes.points.length} pts`
  );

  // Discontinuous >5% jump from mismatched source must be rejected
  const jumpingTail = continuousTail.map(([ts, val, src]) => [ts, val * 1.15, src]);
  const jumpRes = await history.resolveArchiveHistory({
    id: 'usd',
    range: '1W',
    liveItem: { price: 90700, src: 'iran_market', t: nowSec - 60, sourceTimestamp: nowSec - 60 },
    nowSec,
    adapters: {
      getRecentIntradayForMultiTail: async () => jumpingTail,
      fetchIranMarketDaily: async () => archivePayload
    }
  });
  assert.equal(jumpRes.source, 'iran_market');
  assert.ok(jumpRes.points.every((p) => p[1] < 95000), 'Discontinuous cross-source tail (>5% jump) must be rejected');
});

test('shared-core: daily-to-subdaily expansion generates 4h/8h slots before first real candle while keeping unrecorded left gap empty', async () => {
  const baseDay = Math.floor(Date.UTC(2026, 11, 16, 0, 0, 0) / 1000);
  const firstSubdailyTs = baseDay - 2 * 86400 + 8 * 3600; // day -2 08:00 UTC

  // Daily history exists only from day -12 to day -1 (days -30..-13 are unrecorded!)
  const dailyOnlyPts = [];
  for (let d = 12; d >= 1; d--) {
    dailyOnlyPts.push([baseDay - d * 86400 + 12 * 3600, 88000 + (12 - d) * 100, 'nerkhara']);
  }

  // 1M -> 8h (3 slots per recorded day strictly before day -2)
  const slots1M = history.expandDailyArchiveToSubdailySlots(dailyOnlyPts, firstSubdailyTs, '1M', {
    minTs: baseDay - 30 * 86400,
    nowSec: baseDay + 12 * 3600
  });
  // Days -12..-3 = 10 days -> 10 * 3 = 30 slots
  assert.equal(slots1M.length, 30, `10 daily-only days at 8h should produce 30 slots, got ${slots1M.length}`);
  assert.equal(slots1M[0][0], baseDay - 12 * 86400, 'Earliest slot starts at oldest recorded daily day (days -30..-13 remain empty)');
  assert.equal(slots1M[0][1], 88000);
  assert.equal(slots1M[1][1], 88000);
  assert.equal(slots1M[2][1], 88000);
  assert.equal(slots1M[1][0] - slots1M[0][0], 28800);

  // 1W -> 4h (6 slots per recorded day strictly before day -2)
  const slots1W = history.expandDailyArchiveToSubdailySlots(dailyOnlyPts, firstSubdailyTs, '1W', {
    minTs: baseDay - 7 * 86400,
    nowSec: baseDay + 12 * 3600
  });
  // Days -7..-3 = 5 days -> 5 * 6 = 30 slots
  assert.equal(slots1W.length, 30, `5 daily-only days at 4h should produce 30 slots, got ${slots1W.length}`);
  assert.equal(slots1W[1][0] - slots1W[0][0], 14400);

  // End-to-end resolveArchiveHistory: days -12..-3 daily + last 2 days 8h candles -> smooth 8h series from day -12 with left gap -30..-13 intact
  const subdailyTail = [];
  for (let i = 0; i < 8; i++) {
    subdailyTail.push([firstSubdailyTs + i * 28800, 89200 + i * 25, 'nerkhara']);
  }
  const nerkharaPts = dailyOnlyPts.map(([ts, p]) => [new Date(ts * 1000).toISOString().slice(0, 10), p]);
  const res1M = await history.resolveArchiveHistory({
    id: 'usd',
    range: '1M',
    liveItem: { price: 89400, src: 'nerkhara', t: baseDay + 10 * 3600, sourceTimestamp: baseDay + 10 * 3600 },
    nowSec: baseDay + 10 * 3600,
    adapters: {
      getRecentIntradayForMultiTail: async () => subdailyTail,
      fetchNerkharaDaily: async () => ({ points: nerkharaPts })
    }
  });
  assert.equal(res1M.points[0][0], baseDay - 12 * 86400, 'Left history before oldest recorded date must NOT be backfilled');
  assert.ok(res1M.points.length >= 35, `Expected combined 3x/day expanded + real 8h candles, got ${res1M.points.length}`);
});

test('shared-core: domestic history remains continuous across API switches (nerkhara <-> bonbast <-> iran_market) while rejecting crypto mix and single-tick spikes', async () => {
  const now = 1790000000;
  // 1. Historical intraday ticks from nerkhara followed by API switch to bonbast
  const mixedTicks = [
    [now - 3600, 91000, 'nerkhara'],
    [now - 3000, 91100, 'nerkhara'],
    [now - 2400, 91200, 'nerkhara'],
    [now - 1800, 91280, 'bonbast'],
    [now - 1200, 91340, 'bonbast'],
    [now - 600, 91400, 'bonbast']
  ];
  const liveBonbast = { price: 91460, src: 'bonbast', t: now - 120, sourceTimestamp: now - 120 };
  const resSwitch = await history.resolveArchiveHistory({
    id: 'usd',
    range: '1H',
    liveItem: liveBonbast,
    nowSec: now,
    adapters: {
      getIntradayPoints: async () => mixedTicks
    }
  });
  assert.equal(resSwitch.points[0][1], 91000, 'Earlier nerkhara history must NOT disappear after switching to bonbast');
  assert.equal(resSwitch.points.at(-1)[1], 91460, 'Latest live bonbast price must append smoothly onto nerkhara history');
  assert.equal(resSwitch.points.length, 7, `All 7 continuous points across providers must remain, got ${resSwitch.points.length}`);

  // 2. Multi-day D1 fallback with 10 days of nerkhara + recent 3 days of bonbast
  const baseDay = Math.floor(now / 86400) * 86400;
  const d1Mixed = [];
  for (let d = 12; d >= 3; d--) {
    d1Mixed.push([baseDay - d * 86400 + 12 * 3600, 88000 + (12 - d) * 200, 'nerkhara']);
  }
  for (let d = 2; d >= 1; d--) {
    d1Mixed.push([baseDay - d * 86400 + 12 * 3600, 90000 + (3 - d) * 200, 'bonbast']);
  }
  const selDaily = history.selectConsistentIntradaySeries(d1Mixed, {
    preferredSource: 'bonbast',
    minTs: baseDay - 30 * 86400,
    maxTs: now + 3600,
    livePoint: [now - 60, 90500, 'bonbast']
  });
  assert.equal(selDaily.points[0][1], 88000, 'Oldest nerkhara daily record must be preserved when current API is bonbast');
  assert.equal(selDaily.points.at(-1)[1], 90500, 'Live bonbast tick must append cleanly');
  assert.equal(selDaily.points.length, 13);

  // 3. Multi-day tail transition onto iran_market archive when subdaily tail starts on nerkhara and switches to bonbast
  const archiveRows = [];
  for (let d = 10; d >= 2; d--) {
    const dt = new Date((baseDay - d * 86400) * 1000).toISOString().slice(0, 10);
    archiveRows.push({ date: dt, close: 89000 + (10 - d) * 120 });
  }
  const res1W = await history.resolveArchiveHistory({
    id: 'usd',
    range: '1W',
    liveItem: { price: 90350, src: 'bonbast', t: now - 60, sourceTimestamp: now - 60 },
    nowSec: now,
    adapters: {
      getRecentIntradayForMultiTail: async () => [
        [now - 2 * 86400, 89950, 'nerkhara'],
        [now - 86400, 90050, 'nerkhara'],
        [now - 14400, 90200, 'bonbast'],
        [now - 3600, 90280, 'bonbast']
      ],
      fetchIranMarketDaily: async () => ({ meta: { unit: 'toman' }, data: archiveRows })
    }
  });
  assert.ok(res1W.points.some((p) => p[1] === 89950), 'Tail nerkhara point must stay when switching to bonbast');
  assert.equal(res1W.points.at(-1)[1], 90350, 'Live bonbast tail must appear after switching from nerkhara');

  // 4. Direct helper check: domestic cross-provider compatible within threshold; crypto exchanges remain strictly isolated
  assert.equal(history.isLivePointCompatibleWithChart('nerkhara', 'bonbast', 91300, 91450), true);
  assert.equal(history.isLivePointCompatibleWithChart('okx', 'kucoin', 95000, 95050), false);
});

test('shared-core: partial 14d D1 fiat slice triggers archive backfill on 1M and fuller 3Y archive beats shorter live-source archive', async () => {
  const now = 1790000000;
  const baseDay = Math.floor(now / 86400) * 86400;

  // 1. SHOWCASE_HISTORY_ASSET_IDS includes all fiat/gold/coin currencies while PRECOMPUTED_HISTORY_ASSET_IDS remains 15
  assert.equal(history.PRECOMPUTED_HISTORY_ASSET_IDS.length, 15);
  assert.ok(history.SHOWCASE_HISTORY_ASSET_IDS.includes('try'));
  assert.ok(history.SHOWCASE_HISTORY_ASSET_IDS.includes('gbp'));
  assert.ok(history.SHOWCASE_HISTORY_ASSET_IDS.includes('btc'));

  // 2. 14-day bonbast D1 slice MUST NOT satisfy 1M coverage
  const d1FourteenDays = [];
  for (let d = 14; d >= 0; d--) {
    d1FourteenDays.push([baseDay - d * 86400 + 8 * 3600, 5600 + (14 - d) * 3, 'bonbast']);
    d1FourteenDays.push([baseDay - d * 86400 + 16 * 3600, 5605 + (14 - d) * 3, 'bonbast']);
  }
  assert.equal(
    history.hasSufficientD1MultiDayCoverage(d1FourteenDays, '1M', now),
    false,
    '14 days of D1 data must NOT short-circuit 1M external archive backfill'
  );

  // Build 35 days of iran_market data for TRY
  const imRows35d = [];
  for (let d = 35; d >= 1; d--) {
    const dt = new Date((baseDay - d * 86400) * 1000).toISOString().slice(0, 10);
    imRows35d.push({ date: dt, close: 5550 + (35 - d) * 3 });
  }
  let imCalled = false;
  const resTry1M = await history.resolveArchiveHistory({
    id: 'try',
    range: '1M',
    liveItem: { price: 5650, src: 'bonbast', t: now - 60, sourceTimestamp: now - 60 },
    nowSec: now,
    adapters: {
      getMultiDayFallbackPoints: async () => ({ points: d1FourteenDays, source: 'd1_hourly' }),
      getRecentIntradayForMultiTail: async () => d1FourteenDays.slice(-10),
      fetchIranMarketDaily: async () => {
        imCalled = true;
        return { meta: { unit: 'toman' }, data: imRows35d };
      }
    }
  });
  assert.equal(imCalled, true, 'TRY 1M with only 14d in D1 must fetch external archive');
  assert.ok(
    resTry1M.points[0][0] <= now - 25 * 86400,
    `TRY 1M must cover at least 25 days instead of half-month gap; first=${resTry1M.points[0][0]}, now-25d=${now - 25 * 86400}`
  );

  // 3. TRY 3Y: nerkhara only has 117 days, iran_market has 1100 days; even with liveSrc === 'nerkhara', pick iran_market
  const naShort = [];
  for (let d = 117; d >= 1; d--) {
    const dt = new Date((baseDay - d * 86400) * 1000).toISOString().slice(0, 10);
    naShort.push([dt, 5400 + (117 - d) * 2]);
  }
  const imFull = [];
  for (let d = 1100; d >= 1; d -= 2) {
    const dt = new Date((baseDay - d * 86400) * 1000).toISOString().slice(0, 10);
    imFull.push({ date: dt, close: 3000 + Math.round((1100 - d) * 2.4) });
  }
  const resTry3Y = await history.resolveArchiveHistory({
    id: 'try',
    range: '3Y',
    liveItem: { price: 5650, src: 'nerkhara', t: now - 60, sourceTimestamp: now - 60 },
    nowSec: now,
    adapters: {
      fetchNerkharaDaily: async () => ({ points: naShort }),
      fetchIranMarketDaily: async () => ({ meta: { unit: 'toman' }, data: imFull })
    }
  });
  assert.equal(resTry3Y.source, 'iran_market', '3Y must pick full iran_market archive over 117-day nerkhara archive');
  assert.ok(
    resTry3Y.points[0][0] <= now - 950 * 86400,
    `TRY 3Y must span ~3 years; got ${Math.round((now - resTry3Y.points[0][0]) / 86400)} days`
  );
});

