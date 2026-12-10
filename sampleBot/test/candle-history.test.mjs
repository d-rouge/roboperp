import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigService } from "@nestjs/config";
import { CandleHistoryService } from "../dist/market-data/candle-history.service.js";
import { candleRetentionMs } from "../dist/market-data/candle-cache.service.js";
import { HyperliquidMarketDataAdapter } from "../dist/market-data/hyperliquid-market-data.adapter.js";
import { memoryCandleCache } from "./candle-cache-fixture.mjs";

const initial = 1_800_000_060_000;

function fixture(t, network = "testnet", market = "BTC", cache = memoryCandleCache(), product = "perpetual") {
  let now = initial;
  t.mock.method(Date, "now", () => now);
  const config = new ConfigService({
    HYPERLIQUID_NETWORK: network, OPERATION_CONTEXT: product, MARKET: market,
    TREND_FAST_EMA: 20, TREND_SLOW_EMA: 50, SIGNAL_EMA: 20, ATR_PERIOD: 14,
    MARKET_QUOTE_MAX_AGE_MS: 10000,
  });
  const requests = [];
  let revised = false;
  let transform = (bars) => bars;
  const adapter = new HyperliquidMarketDataAdapter({
    meta: async () => ({ universe: [{ name: market, szDecimals: 5 }] }),
    async candleSnapshot(request) {
      requests.push(request);
      const duration = request.interval === "15m" ? 900000 : 300000;
      const bars = Array.from({ length: (request.endTime + 1 - request.startTime) / duration }, (_, index) => ({
        s: request.coin, i: request.interval,
        t: request.startTime + index * duration, T: request.startTime + (index + 1) * duration - 1,
        o: "100", h: "110", l: "90", c: revised ? "106" : "105", v: "10", n: 2,
      }));
      now += 10;
      return transform(bars);
    },
    l2Book: async () => ({
      coin: market, time: now, levels: [[{ px: "100", sz: "2" }], [{ px: "101", sz: "2" }]],
    }),
  }, config);
  const history = new CandleHistoryService(adapter, cache, config);
  return {
    history, cache, requests, config, adapter,
    now: () => now, setNow: (value) => { now = value; },
    revise: () => { revised = true; },
    transform: (value) => { transform = value; },
  };
}

test("cold cache stores exactly 200/120 validated closed candles; warm cache refreshes only the last two", async (t) => {
  const f = fixture(t);
  const first = await f.history.loadInitialCandles();
  assert.deepEqual([first.trend.length, first.signal.length], [200, 120]);
  assert.equal(f.cache.documents.size, 320);
  assert.deepEqual(f.requests.map((r) => (r.endTime + 1 - r.startTime) / (r.interval === "15m" ? 900000 : 300000)), [200, 120]);
  const second = await f.history.loadInitialCandles();
  assert.deepEqual(second.trend.map((c) => c.openTime), first.trend.map((c) => c.openTime));
  assert.deepEqual(f.requests.slice(2).map((r) => (r.endTime + 1 - r.startTime) / (r.interval === "15m" ? 900000 : 300000)), [2, 2]);
  assert.equal(second.trend[0].sourceObservedAt, first.trend[0].sourceObservedAt);
  assert.ok(second.trend.at(-1).sourceObservedAt > first.trend.at(-1).sourceObservedAt);
  assert.equal(f.cache.documents.size, 320);
});

test("fills contiguous missing ranges and always revalidates the recent overlap", async (t) => {
  const f = fixture(t);
  const original = await f.history.getClosedCandles("5m", 10);
  for (const [key, candle] of f.cache.documents) {
    if (original.slice(2, 4).some((item) => item.openTime === candle.openTime)) f.cache.documents.delete(key);
  }
  await f.history.getClosedCandles("5m", 10);
  assert.deepEqual(f.requests.slice(1).map((r) => [r.startTime, (r.endTime + 1 - r.startTime) / 300000]),
    [[original[2].openTime, 2], [original[8].openTime, 2]]);
});

test("propagates exchange revisions while preserving old candle observation times", async (t) => {
  const f = fixture(t);
  const first = await f.history.getClosedCandles("5m", 10);
  f.revise();
  const second = await f.history.getClosedCandles("5m", 10);
  assert.equal(second[0].close, 105);
  assert.equal(second.at(-1).close, 106);
  assert.notEqual(second.at(-1).revision, first.at(-1).revision);
  assert.equal(second[0].sourceObservedAt, first[0].sourceObservedAt);
});

test("handles a new timeframe boundary without returning a forming candle", async (t) => {
  const f = fixture(t);
  const first = await f.history.getClosedCandles("5m", 10);
  f.setNow(initial + 300000);
  const next = await f.history.getClosedCandles("5m", 10);
  assert.equal(next[0].openTime, first[1].openTime);
  assert.equal(next.at(-1).closeTime, first.at(-1).closeTime + 300000);
  assert.equal((f.requests.at(-1).endTime + 1 - f.requests.at(-1).startTime) / 300000, 2);
});

test("explicit monitor resync refreshes the full window including older exchange revisions", async (t) => {
  const f = fixture(t);
  await f.history.loadInitialCandles();
  f.revise();
  const result = await f.history.loadInitialCandles(f.now(), true);
  assert.equal(result.trend[0].close, 106);
  assert.equal(result.signal[0].close, 106);
  assert.deepEqual(f.requests.slice(2).map((r) => (r.endTime + 1 - r.startTime)
    / (r.interval === "15m" ? 900000 : 300000)), [200, 120]);
});

test("retention uses the largest live consumer and small monitor requests do not shorten it", async (t) => {
  const f = fixture(t);
  await f.history.getClosedCandles("5m", 120);
  const before = [...f.cache.documents.values()][0].expiresAt.getTime();
  await f.history.getClosedCandles("5m", 2);
  assert.equal([...f.cache.documents.values()][0].expiresAt.getTime(), before);
  await f.history.getClosedCandles("5m", 200, f.now(), f.adapter, "larger-simulation");
  assert.ok([...f.cache.documents.values()].find((c) => c.openTime === [...f.cache.documents.values()][0].openTime).expiresAt.getTime() > before);
  assert.equal(candleRetentionMs("15m", 200), 56 * 3600000);
  assert.equal(candleRetentionMs("5m", 120), 12 * 3600000);
  assert.throws(() => candleRetentionMs("5m", 501), RangeError);
});

test("isolates network and instrument identities in the shared collection", async (t) => {
  const cache = memoryCandleCache();
  for (const [network, market] of [["testnet", "BTC"], ["mainnet", "BTC"], ["testnet", "ETH"]]) {
    const f = fixture(t, network, market, cache);
    await f.history.getClosedCandles("5m", 10);
    assert.equal(f.requests.length, 1);
  }
  assert.equal(cache.documents.size, 30);
});

test("expired documents are not cache hits even before MongoDB TTL cleanup", async (t) => {
  const f = fixture(t);
  const first = await f.history.getClosedCandles("5m", 10);
  f.setNow(initial + 24 * 3600000);
  const result = await f.history.getClosedCandles("5m", 10);
  assert.equal(result.length, 10);
  assert.ok(result[0].openTime > first.at(-1).openTime);
  assert.equal((f.requests.at(-1).endTime + 1 - f.requests.at(-1).startTime) / 300000, 10);
});

test("renewing retention never revives logically expired candles", async (t) => {
  const f = fixture(t);
  await f.history.getClosedCandles("5m", 10);
  for (const candle of f.cache.documents.values()) candle.expiresAt = new Date(f.now() - 1);
  await f.history.getClosedCandles("5m", 10);
  assert.equal((f.requests.at(-1).endTime + 1 - f.requests.at(-1).startTime) / 300000, 10);
});

test("renewal keeps paused process baseline leases alive and reports database errors", async (t) => {
  const f = fixture(t);
  const timers = [];
  t.mock.method(globalThis, "setInterval", (callback, interval) => {
    timers.push({ callback, interval });
    return 1;
  });
  t.mock.method(globalThis, "clearInterval", () => {});
  const errors = [];
  f.history.logger.error = (message) => errors.push(JSON.parse(message));
  await f.history.onApplicationBootstrap();
  assert.equal(timers[0].interval, 60000);
  assert.equal(f.requests.length, 0);
  assert.deepEqual([...f.cache.leases.values()].map((lease) => lease.retentionMs).sort((a, b) => a - b),
    [12 * 3600000, 56 * 3600000]);
  const oldExpiry = [...f.cache.leases.values()][0].expiresAt;
  f.setNow(initial + 60000);
  timers[0].callback();
  await f.history.renewal;
  assert.ok([...f.cache.leases.values()][0].expiresAt > oldExpiry);
  f.cache.retain = async () => { throw new Error("Database unavailable"); };
  timers[0].callback();
  await f.history.renewal;
  assert.equal(errors[0].event, "candle_retention_error");
  assert.match(errors[0].message, /Database unavailable/);
  await assert.rejects(f.history.getClosedCandles("5m", 10), /Database unavailable/);
  await f.history.onModuleDestroy();
});

test("rejects corrupt cached OHLC and provenance instead of hiding them", async (t) => {
  const f = fixture(t);
  await f.history.getClosedCandles("5m", 10);
  const first = [...f.cache.documents.values()][0];
  first.high = 99;
  await assert.rejects(f.history.getClosedCandles("5m", 10), /OHLC/);
  first.high = 110;
  first.sourceObservedAt = f.now() + 1;
  await assert.rejects(f.history.getClosedCandles("5m", 10), /provenance/);
});

test("rejects malformed exchange history and database failures without fallback", async (t) => {
  const f = fixture(t);
  f.transform((bars) => bars.slice(1));
  await assert.rejects(f.history.getClosedCandles("5m", 10), /Incomplete/);
  assert.equal(f.cache.documents.size, 0);
  f.cache.read = async () => { throw new Error("Database unavailable"); };
  await assert.rejects(f.history.getClosedCandles("5m", 10), /Database unavailable/);
});

test("quotes remain live and never become candle-cache documents", async (t) => {
  const f = fixture(t);
  assert.equal((await f.history.getTopOfBook()).bid, 100);
  f.setNow(initial + 1000);
  assert.equal((await f.history.getTopOfBook()).timestamp, initial + 1000);
  assert.equal(f.cache.documents.size, 0);
});

test("invalid request inputs fail before market or database access", async (t) => {
  const f = fixture(t);
  await assert.rejects(f.history.getClosedCandles("5m", 501), RangeError);
  await assert.rejects(f.history.getClosedCandles("1m", 2), RangeError);
  assert.equal(f.cache.leases.size, 0);
  assert.equal(f.requests.length, 0);
});
