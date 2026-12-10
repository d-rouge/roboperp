import assert from "node:assert/strict";
import { test } from "node:test";
import { EmaAtrPullback, atr, ema, emaAtrPullbackMetadata, strategyCatalog } from "../dist/index.js";
import { emaAtrDefaults, validateEmaAtrParameters } from "../dist/parameters.js";

const now = Math.floor(1_800_000_000_000 / 900_000) * 900_000;
const strategy = new EmaAtrPullback(emaAtrDefaults, "BTC");

function series(length, duration, direction = 1) {
  return Array.from({ length }, (_, index) => {
    const close = 100 + direction * index * 0.1;
    const openTime = now - (length - index) * duration;
    return { openTime, closeTime: openTime + duration, open: close,
      high: close + 1, low: close - 1, close };
  });
}

test("package exports a stable strategy identity and SMA/Wilder indicator seeds", () => {
  assert.equal(emaAtrPullbackMetadata.id, "ema-atr-pullback");
  assert.deepEqual(strategyCatalog, [emaAtrPullbackMetadata]);
  assert.deepEqual(ema([1, 2, 3, 4], 3), [null, null, 2, 3]);
  const candles = series(16, 300_000);
  assert.equal(atr(candles, 14)[13], null);
  assert.equal(atr(candles, 14)[14], 2);
  assert.equal(atr(candles, 14)[15], 2);
});

test("matches the original closed-candle long signal and incremental update", () => {
  const trend = series(200, 900_000);
  const signal = series(120, 300_000);
  signal.at(-2).low = 100;
  signal.at(-1).close = signal.at(-2).high + 1;
  signal.at(-1).high = signal.at(-1).close + 1;
  const initial = strategy.analyze(trend, signal, now);
  assert.deepEqual([
    initial.trendFastEma, initial.trendSlowEma, initial.signalEma,
    initial.previousSignalEma, initial.atr,
  ], [
    118.94999999999999, 117.44999999999997, 111.13095238095237,
    110.84999999999998, 2.8520408163265296,
  ]);
  assert.equal(initial.reason, "signal");
  assert.equal(initial.signal.id, "BTC:1799999700000:LONG");
  assert.equal(initial.signal.candle, signal.at(-1));
  const next = { openTime: now, closeTime: now + 300_000,
    open: 112, high: 114, low: 110, close: 113 };
  const updated = strategy.advance(trend, [...signal, next], initial, now + 300_000);
  assert.deepEqual([updated.signalEma, updated.previousSignalEma, updated.atr],
    [111.30895691609976, 111.13095238095237, 2.934037900874635]);
  assert.equal(updated.reason, "no_breakout");
  assert.equal(updated.signal, null);
});

test("preserves short, warmup, gap and stale-candle behavior", () => {
  const trend = series(200, 900_000, -1);
  const signal = series(120, 300_000, -1);
  signal.at(-2).high = 101;
  signal.at(-1).close = signal.at(-2).low - 1;
  signal.at(-1).low = signal.at(-1).close - 1;
  assert.equal(strategy.evaluate(trend, signal, now)?.direction, "SHORT");
  assert.equal(strategy.analyze(trend.slice(-49), signal, now).reason, "not_ready");
  const gap = structuredClone(signal);
  gap[40].openTime += 300_000;
  assert.throws(() => strategy.analyze(trend, gap, now), /discontinuous/);
  assert.throws(() => strategy.analyze(trend, signal, now + 300_000), /stale/);
});

test("rejects invalid EMA/ATR parameters before evaluation", () => {
  assert.throws(() => validateEmaAtrParameters({ ...emaAtrDefaults, slowPeriod: 20 }), /exceed/);
  assert.throws(() => new EmaAtrPullback({ ...emaAtrDefaults, atrPeriod: 0 }, "BTC"), /atrPeriod/);
  assert.throws(() => new EmaAtrPullback({ ...emaAtrDefaults, atrPeroid: 14 }, "BTC"), /Unknown/);
  assert.throws(() => validateEmaAtrParameters(null), /Invalid/);
});
