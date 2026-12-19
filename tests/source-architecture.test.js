import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeNobitexTomanPrice,
  parseNobitexWsMessage,
  buildNobitexSubscribeFrames,
  createTetherWsMonitor
} from '../src/shared/providers/nobitex-ws.js';
import {
  TABLOO_FALLBACK_AFTER_SEC,
  isSourceCompatibleWithAsset,
  filterCompatibleSources,
  selectEffectiveNonCryptoSource
} from '../src/shared/market/source-policy.js';
import {
  parseLocaleNumericString,
  sanitizeUnitForCurrency,
  normalizeAssetCurrencyAndUnit,
  validateTablooOhlcCandle
} from '../src/shared/providers/tabloo.js';
import {
  dedupeHistoryByTimestamp,
  mergeUnifiedDailyHistory
} from '../src/shared/history/series.js';

test('nobitex-ws: Rial-to-Toman conversion, Persian/Arabic digits, and Centrifugo message parsing', () => {
  // Nobitex *IRT markets send Rials -> divide by 10 to get Toman
  assert.equal(normalizeNobitexTomanPrice('925000', { channel: 'public:trades-USDTIRT' }), 92500);
  assert.equal(normalizeNobitexTomanPrice('۹۳۵٬۰۰۰', { channel: 'public:trades-USDTIRT' }), 93500);
  assert.equal(normalizeNobitexTomanPrice('٩٤٠,٠٠٠', { unit: 'IRR' }), 94000);
  // Explicit Toman stays intact
  assert.equal(normalizeNobitexTomanPrice(92500, { unit: 'IRT' }), 92500);
  // Out-of-bounds rejected
  assert.equal(normalizeNobitexTomanPrice(500, { unit: 'IRT' }), 0);

  const frames = buildNobitexSubscribeFrames();
  assert.equal(frames.length, 3);
  assert.equal(JSON.parse(frames[0]).id, 1);

  const pingEvents = parseNobitexWsMessage('{}');
  assert.deepEqual(pingEvents, [{ type: 'ping' }]);

  const tradePush = JSON.stringify({
    push: {
      channel: 'public:trades-USDTIRT',
      pub: {
        data: [{ price: '928500', time: 1790000000 }]
      }
    }
  });
  const parsedTrade = parseNobitexWsMessage(tradePush);
  assert.equal(parsedTrade.length, 1);
  assert.equal(parsedTrade[0].type, 'price');
  assert.equal(parsedTrade[0].priceType, 'last');
  assert.equal(parsedTrade[0].price, 92850);

  const obPush = JSON.stringify({
    push: {
      channel: 'public:orderbook-USDTIRT',
      pub: {
        data: {
          bids: [['927000', '10']],
          asks: [['929000', '8']]
        }
      }
    }
  });
  const parsedOb = parseNobitexWsMessage(obPush);
  assert.equal(parsedOb.length, 1);
  assert.equal(parsedOb[0].priceType, 'mid');
  assert.equal(parsedOb[0].price, 92800);
});

test('nobitex-ws: monitor tracks fresh tick and detects staleness', () => {
  let activeWs = null;
  class MockWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.listeners = {};
      activeWs = this;
    }
    addEventListener(type, fn) {
      this.listeners[type] = this.listeners[type] || [];
      this.listeners[type].push(fn);
    }
    send() {}
    close() {
      this.readyState = 3;
    }
    emit(type, payload) {
      for (const fn of this.listeners[type] || []) fn(payload);
    }
  }

  const monitor = createTetherWsMonitor({ WebSocketImpl: MockWebSocket, staleAfterSec: 120 });
  monitor.start();
  activeWs.emit('open', {});
  assert.equal(monitor.getStatus().connected, true);

  activeWs.emit('message', {
    data: JSON.stringify({
      push: { channel: 'public:trades-USDTIRT', pub: { data: [{ price: '931000', time: Math.floor(Date.now() / 1000) }] } }
    })
  });
  const nowSec = Math.floor(Date.now() / 1000);
  const fresh = monitor.getFreshTick(nowSec);
  assert.ok(fresh);
  assert.equal(fresh.price, 93100);
  assert.equal(monitor.getStatus(nowSec).stale, false);
  // Stale after > 120s
  assert.equal(monitor.getFreshTick(nowSec + 180), null);
  assert.equal(monitor.getStatus(nowSec + 180).stale, true);
  monitor.stop();
});

test('source-policy: 6-hour Tabloo primary window, backup fallback, auto-recovery, and crypto isolation', () => {
  const nowSec = 1790000000;
  const tabloo = { id: 'f_tabloo', sourceType: 'tabloo' };
  const nerkhara = { id: 'f_nerkhara', sourceType: 'domestic' };
  const binance = { id: 'f_binance_rest', sourceType: 'crypto' };
  const nobitexWs = { id: 'f_nobitex_ws', sourceType: 'tether' };

  // Crypto is completely isolated from Tabloo
  assert.equal(isSourceCompatibleWithAsset(tabloo, { id: 'btc', cat: 'crypto' }), false);
  assert.equal(isSourceCompatibleWithAsset(tabloo, { id: 'usdt', cat: 'currency' }), false);
  assert.equal(isSourceCompatibleWithAsset(binance, { id: 'btc', cat: 'crypto' }), true);
  assert.equal(isSourceCompatibleWithAsset(nobitexWs, { id: 'usdt', cat: 'currency' }), true);
  assert.equal(
    filterCompatibleSources([tabloo, nerkhara, binance, nobitexWs], { id: 'btc', cat: 'crypto' }).map((s) => s.id).join(','),
    'f_binance_rest'
  );

  // Within 6h window, Tabloo stays primary
  const within = selectEffectiveNonCryptoSource({
    assetId: 'usd',
    feedOrder: ['tabloo', 'nerkhara'],
    candidates: {
      tabloo: () => ({ src: 'tabloo', price: 90000, ts: nowSec - 3600, currency: 'IRT' }),
      nerkhara: () => ({ src: 'nerkhara', price: 90500, ts: nowSec, currency: 'IRT' })
    },
    nowSec
  });
  assert.equal(within.chosen.src, 'tabloo');
  assert.equal(within.usedFallback, false);

  // Grace window hold when Tabloo temporarily absent < 6h
  const held = selectEffectiveNonCryptoSource({
    assetId: 'usd',
    feedOrder: ['tabloo', 'nerkhara'],
    candidates: {
      tabloo: null,
      nerkhara: () => ({ src: 'nerkhara', price: 90500, ts: nowSec, currency: 'IRT' })
    },
    prevItem: { src: 'tabloo', price: 90000, sourceTimestamp: nowSec - 7200, lastValidTablooAt: nowSec - 7200 },
    nowSec
  });
  assert.equal(held.chosen.src, 'tabloo');
  assert.equal(held.held, true);
  assert.equal(held.usedFallback, false);

  // After >= 6h stale, backup activates with reason
  const fallback = selectEffectiveNonCryptoSource({
    assetId: 'usd',
    feedOrder: ['tabloo', 'nerkhara'],
    candidates: {
      tabloo: () => ({ src: 'tabloo', price: 89000, ts: nowSec - TABLOO_FALLBACK_AFTER_SEC - 60, currency: 'IRT' }),
      nerkhara: () => ({ src: 'nerkhara', price: 91000, ts: nowSec, currency: 'IRT' })
    },
    nowSec
  });
  assert.equal(fallback.chosen.src, 'nerkhara');
  assert.equal(fallback.usedFallback, true);
  assert.equal(fallback.fallbackReason, 'tabloo_stale_over_6h');

  // Auto-recovery back to Tabloo when valid data returns
  const recovered = selectEffectiveNonCryptoSource({
    assetId: 'usd',
    feedOrder: ['tabloo', 'nerkhara'],
    candidates: {
      tabloo: () => ({ src: 'tabloo', price: 91200, ts: nowSec - 60, currency: 'IRT' }),
      nerkhara: () => ({ src: 'nerkhara', price: 91000, ts: nowSec, currency: 'IRT' })
    },
    prevItem: { src: 'nerkhara', price: 91000, sourceTimestamp: nowSec - 300 },
    nowSec
  });
  assert.equal(recovered.chosen.src, 'tabloo');
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.chosen.extra.switchReason, 'tabloo_recovered');
});

test('tabloo: VALID_CURRENCIES validation, Persian numeric parsing, non-IRT unit guard, and relative OHLC tolerance', () => {
  assert.equal(parseLocaleNumericString('۱٬۲۳۴.۵۶'), 1234.56);
  assert.equal(parseLocaleNumericString('٢,٥٠٠'), 2500);
  assert.ok(Number.isNaN(parseLocaleNumericString('abc')));

  // Non-IRT currency must NEVER get 'toman'
  assert.equal(sanitizeUnitForCurrency('USD', 'toman'), 'usd');
  assert.equal(sanitizeUnitForCurrency('POINTS', 'تومان'), 'points');
  assert.equal(sanitizeUnitForCurrency('IRT', 'toman'), 'toman');

  const invalidCur = normalizeAssetCurrencyAndUnit({ currency: 'FAKECOIN', unit: 'toman' });
  assert.equal(invalidCur.valid, false);
  assert.equal(invalidCur.reason, 'unknown_currency:FAKECOIN');

  const validUsd = normalizeAssetCurrencyAndUnit({ currency: 'USD', unit: 'toman' });
  assert.equal(validUsd.valid, true);
  assert.equal(validUsd.currency, 'USD');
  assert.equal(validUsd.unit, 'usd');

  // Relative OHLC tolerance accepts small floating noise and rejects broken candles
  const okSmall = validateTablooOhlcCandle({ date: '2026-01-10', open: 0.001, high: 0.00105, low: 0.00095, close: 0.00102 });
  assert.equal(okSmall.valid, true);
  const badCandle = validateTablooOhlcCandle({ date: '2026-01-10', open: 100, high: 90, low: 95, close: 100 });
  assert.equal(badCandle.valid, false);
});

test('history/series: dedupeHistoryByTimestamp and mergeUnifiedDailyHistory respect currency compatibility', () => {
  const deduped = dedupeHistoryByTimestamp([
    [1700000000, 50, 'bonbast'],
    [1700000000, 55, 'tabloo'],
    [1700086400, 60, 'nerkhara']
  ], { preferredSources: ['tabloo', 'nerkhara', 'bonbast'] });
  assert.equal(deduped.length, 2);
  assert.equal(deduped[0][1], 55);
  assert.equal(deduped[1][1], 60);

  const merged = mergeUnifiedDailyHistory({
    legacyDailyRows: [
      { day_ts: 1700006400, price: 50000, src: 'nerkhara' },
      { day_ts: 1700092800, price: 51000, src: 'bonbast' }
    ],
    sourceDailyRows: [
      { day_ts: 1699920000, close_price: 49000, currency: 'IRT', source: 'tabloo' },
      { day_ts: 1699833600, close_price: 1.05, currency: 'USD', source: 'tabloo' }, // mismatched unit must be skipped
      { day_ts: 1700092800, close_price: 51200, currency: 'IRT', source: 'tabloo' } // preferred Tabloo wins duplicate day
    ],
    expectedCurrency: 'IRT',
    preferredSources: ['tabloo', 'nerkhara', 'bonbast']
  });
  assert.equal(merged.length, 3);
  assert.equal(merged[0][1], 49000);
  assert.equal(merged[1][1], 50000);
  assert.equal(merged[2][1], 51200);
});
