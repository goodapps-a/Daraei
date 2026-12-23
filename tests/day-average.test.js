import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseIsoDateToDayBounds,
  getIsoDateFromTs,
  computeOhlcAverage,
  computePointsDayAverage,
  resolveAssetDayAverage
} from '../src/shared/history/day-average.js';

test('parseIsoDateToDayBounds validates dates and computes Tehran UTC+03:30 bounds', () => {
  assert.equal(parseIsoDateToDayBounds('2026-02-31'), null);
  assert.equal(parseIsoDateToDayBounds('invalid'), null);
  const b = parseIsoDateToDayBounds('2026-10-15');
  assert.ok(b);
  assert.equal(b.iso, '2026-10-15');
  assert.equal(b.utcEnd - b.utcStart, 86400);
  assert.equal(b.tehranEnd - b.tehranStart, 86400);
  assert.equal(b.utcStart - b.tehranStart, 12600);
  assert.equal(getIsoDateFromTs(b.tehranStart), '2026-10-15');
});

test('computeOhlcAverage averages valid OHLC prices and falls back to close/price', () => {
  assert.equal(computeOhlcAverage({ open_price: 100, high_price: 120, low_price: 80, close_price: 100 }), 100);
  assert.equal(computeOhlcAverage({ open_price: 0, high_price: null, low_price: null, close_price: 92500 }), 92500);
  assert.equal(computeOhlcAverage({ open_price: 0, high_price: 0, low_price: 0, close_price: 0 }), null);
});

test('computePointsDayAverage computes arithmetic mean strictly within bounds', () => {
  const dayStart = 1700000000;
  const dayEnd = dayStart + 86400;
  const pts = [
    [dayStart - 60, 5000],
    [dayStart + 100, 10000],
    [dayStart + 3600, 12000],
    [dayStart + 7200, 14000],
    [dayEnd + 1, 99999]
  ];
  const stat = computePointsDayAverage(pts, dayStart, dayEnd);
  assert.ok(stat);
  assert.equal(stat.avgPrice, 12000);
  assert.equal(stat.sampleCount, 3);
  assert.equal(stat.minPrice, 10000);
  assert.equal(stat.maxPrice, 14000);
  assert.equal(computePointsDayAverage(pts, dayEnd + 100, dayEnd + 86500), null);
});

test('resolveAssetDayAverage uses real D1 OHLC/intraday rows, rejects future dates, and returns found:false when missing', async () => {
  const target = parseIsoDateToDayBounds('2026-10-10');
  const nowSec = target.utcStart + 86400 * 10;

  const futureRes = await resolveAssetDayAverage({
    db: null,
    assetId: 'usd',
    dateIso: '2026-10-25',
    nowSec
  });
  assert.equal(futureRes.ok, true);
  assert.equal(futureRes.found, false);
  assert.equal(futureRes.reason, 'future_date');

  const fakeOhlcDb = {
    prepare(sql) {
      return {
        bind() {
          return {
            async all() {
              if (sql.includes('source_history_daily')) {
                return {
                  results: [{
                    day_ts: target.tehranStart,
                    open_price: 90000,
                    high_price: 94000,
                    low_price: 88000,
                    close_price: 92000,
                    source: 'tabloo',
                    currency: 'IRT'
                  }]
                };
              }
              return { results: [] };
            }
          };
        }
      };
    }
  };
  const ohlcRes = await resolveAssetDayAverage({
    db: fakeOhlcDb,
    assetId: 'usd',
    dateIso: '2026-10-10',
    nowSec,
    defaultCurrency: 'IRT'
  });
  assert.equal(ohlcRes.ok, true);
  assert.equal(ohlcRes.found, true);
  assert.equal(ohlcRes.avgPrice, 91000);
  assert.equal(ohlcRes.source, 'tabloo');

  const fakeIntradayDb = {
    prepare(sql) {
      return {
        bind() {
          return {
            async all() {
              if (sql.includes('price_history_v2')) {
                return {
                  results: [
                    { t: target.tehranStart + 600, price: 80000 },
                    { t: target.tehranStart + 3600, price: 82000 }
                  ]
                };
              }
              return { results: [] };
            }
          };
        }
      };
    }
  };
  const tickRes = await resolveAssetDayAverage({
    db: fakeIntradayDb,
    assetId: 'eur',
    dateIso: '2026-10-10',
    nowSec,
    defaultCurrency: 'IRT'
  });
  assert.equal(tickRes.ok, true);
  assert.equal(tickRes.found, true);
  assert.equal(tickRes.avgPrice, 81000);
  assert.equal(tickRes.sampleCount, 2);

  const missingRes = await resolveAssetDayAverage({
    db: { prepare: () => ({ bind: () => ({ all: async () => ({ results: [] }) }) }) },
    assetId: 'usd',
    dateIso: '2026-10-10',
    nowSec,
    archiveFetcher: async () => ({ points: [], source: 'archive', currency: 'IRT' })
  });
  assert.equal(missingRes.ok, true);
  assert.equal(missingRes.found, false);
});
