import assert from "node:assert/strict";
import { test } from "node:test";
import { MarketMonitorService } from "../dist/market-data/market-monitor.service.js";
import { StrategyService } from "../dist/strategy/strategy.service.js";
import { EmaAtrPullbackStrategy } from "../dist/strategy/ema-atr-pullback.strategy.js";
import { StrategyRegistry, DEFAULT_STRATEGY_ID } from "../dist/strategy/strategy.registry.js";

const now = Math.floor(1_800_000_000_000 / 900_000) * 900_000;
const configValues = {
  MARKET: "BTC",
  MARKET_MONITOR_INTERVAL_MS: 10_000,
  TREND_FAST_EMA: 20,
  TREND_SLOW_EMA: 50,
  SIGNAL_EMA: 20,
  ATR_PERIOD: 14,
};
const config = { getOrThrow: (key) => configValues[key] };

function series(count, duration, at) {
  const end = Math.floor(at / duration) * duration;
  return Array.from({ length: count }, (_, index) => {
    const openTime = end - (count - index) * duration;
    const close = 100 + (Math.floor(openTime / 300_000) % 100) * 0.1;
    return {
      openTime, closeTime: openTime + duration,
      open: close, high: close + 1, low: close - 1, close,
      volume: 10, trades: 2,
    };
  });
}

function fixture(overrides = {}) {
  const requests = [];
  const logs = [];
  const market = {
    async loadInitialCandles(at) {
      requests.push("initial");
      return { trend: series(200, 900_000, at), signal: series(120, 300_000, at) };
    },
    async getClosedCandles(interval, count, at) {
      requests.push(interval);
      return series(count, interval === "15m" ? 900_000 : 300_000, at);
    },
    async getTopOfBook() {
      requests.push("book");
      return { timestamp: now, bid: 100, ask: 101, bidSize: 1, askSize: 2 };
    },
    ...overrides,
  };
  const registry = new StrategyRegistry(new EmaAtrPullbackStrategy(config));
  registry.select(DEFAULT_STRATEGY_ID);
  const monitor = new MarketMonitorService(market, new StrategyService(registry), config);
  monitor.logger.log = (value) => { logs.push(JSON.parse(value)); };
  monitor.logger.warn = (value) => { logs.push(JSON.parse(value)); };
  monitor.logger.error = (value) => { logs.push(JSON.parse(value)); };
  return { monitor, market, requests, logs };
}

test("logs quotes on every read and indicators only at startup or on new candles", async () => {
  const { monitor, logs, requests } = fixture();
  await monitor.poll(now);
  const first = logs.find((item) => item.event === "indicators");
  assert.equal(first.phase, "initial");
  assert.equal(first.trend.interval, "15m");
  assert.equal(first.signal.interval, "5m");
  assert.equal(typeof first.trend.emaFast, "number");
  assert.equal(typeof first.trend.emaSlow, "number");
  assert.equal(typeof first.signal.ema, "number");
  assert.equal(typeof first.signal.atr, "number");
  assert.deepEqual(logs.find((item) => item.event === "price_read"),
    {
      event: "price_read", market: "BTC", timestamp: new Date(now).toISOString(),
      bid: 100, ask: 101, mid: 100.5, spread: 1, bidSize: 1, askSize: 2,
    });
  await monitor.poll(now + 10_000);
  assert.equal(logs.filter((item) => item.event === "price_read").length, 2);
  assert.equal(logs.filter((item) => item.event === "indicators").length, 1);
  await monitor.poll(now + 300_000);
  assert.equal(logs.filter((item) => item.event === "indicators").length, 2);
  const updated = logs.filter((item) => item.event === "indicators").at(-1);
  assert.equal(updated.phase, "update");
  assert.equal(updated.signal.closedAt,
    new Date(now + 300_000).toISOString());
  assert.equal(updated.signal.previousEma, first.signal.ema);
  assert.ok(Math.abs(updated.signal.ema
    - (first.signal.ema + (updated.signal.close - first.signal.ema) * 2 / 21)) < 1e-9);
  assert.deepEqual(requests.filter((request) => request === "5m"), ["5m"]);
  await monitor.poll(now + 600_000);
  const beforeTrendUpdate = logs.filter((item) => item.event === "indicators").at(-1);
  await monitor.poll(now + 900_000);
  const newTrend = logs.filter((item) => item.event === "indicators").at(-1).trend;
  assert.ok(Math.abs(newTrend.emaFast
    - (beforeTrendUpdate.trend.emaFast
      + (newTrend.close - beforeTrendUpdate.trend.emaFast) * 2 / 21)) < 1e-9);
  assert.equal(requests.filter((request) => request === "15m").length, 1);
  assert.equal(logs.filter((item) => item.event === "indicators").length, 4);
});

test("after a gap it rehydrates indicators instead of skipping candles", async () => {
  const { monitor, requests, logs } = fixture();
  await monitor.poll(now);
  await monitor.poll(now + 900_000);
  assert.equal(requests.filter((request) => request === "initial").length, 2);
  assert.ok(logs.some((item) => item.event === "market_gap"));
  assert.equal(logs.filter((item) => item.event === "indicators").at(-1).phase, "resync");
});

test("monitor resync requests an authoritative full-window refresh from the history provider", async () => {
  const f = fixture();
  const flags = [];
  const load = f.market.loadInitialCandles;
  f.market.loadInitialCandles = async (at, forceRefresh) => {
    flags.push(forceRefresh);
    return load(at);
  };
  await f.monitor.poll(now);
  await f.monitor.poll(now + 900000);
  assert.deepEqual(flags, [false, true]);
});

test("reports poll freshness and the last read failure without gating entries", async () => {
  const healthy = fixture();
  assert.deepEqual(healthy.monitor.freshness(now), {
    running: false, lastPollAt: null, ageMs: null, lastError: null,
  });
  await healthy.monitor.poll(now);
  assert.deepEqual(healthy.monitor.freshness(now + 1_000), {
    running: false, lastPollAt: now, ageMs: 1_000, lastError: null,
  });

  const failing = fixture({
    async getTopOfBook() { throw new Error("book down"); },
  });
  await failing.monitor.poll(now);
  assert.equal(failing.monitor.freshness(now).lastError, "book: book down");
});

test("a revision of the previous candle forces a full recalculation", async () => {
  const { monitor, requests, logs } = fixture({
    async getClosedCandles(interval, count, at) {
      requests.push(interval);
      const data = series(count, interval === "15m" ? 900_000 : 300_000, at);
      data[0].close += 1;
      return data;
    },
  });
  await monitor.poll(now);
  await monitor.poll(now + 300_000);
  assert.ok(logs.some((item) => item.event === "market_revision"));
  assert.equal(logs.filter((item) => item.event === "indicators").at(-1).phase, "resync");
});

test("data errors do not block book reads and are reported", async () => {
  let fails = true;
  const { monitor, logs } = fixture({
    async loadInitialCandles(at) {
      if (fails) throw new Error("storico assente");
      return { trend: series(200, 900_000, at), signal: series(120, 300_000, at) };
    },
  });
  await monitor.poll(now);
  assert.equal(logs.find((item) => item.event === "market_monitor_error").source, "candles");
  assert.equal(logs.filter((item) => item.event === "price_read").length, 1);
  assert.equal(logs.filter((item) => item.event === "indicators").length, 0);
  fails = false;
  await monitor.poll(now);
  assert.equal(logs.filter((item) => item.event === "indicators").length, 1);
});
