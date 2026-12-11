import assert from "node:assert/strict";
import { test } from "node:test";
import { runBacktest } from "../dist/backtest.js";
import { aggregate15m, datasetHash, validateDataset } from "../dist/dataset.js";
import { evaluateGate } from "../dist/gate.js";
import { compareForward, tradesFromJournal } from "../dist/forward-compare.js";

const CANDLE = 300_000;
const base = 1_800_000_000_000;
const start = base - 6 * CANDLE;
const signalClose = start + 9 * CANDLE;
const entryOpen = signalClose;

function candle(index, values = {}) {
  const openTime = start + index * CANDLE;
  return {
    openTime, closeTime: openTime + CANDLE,
    open: 100, high: 101, low: 99, close: 100,
    ...values,
  };
}

function dataset(overrides = {}) {
  const candles = Array.from({ length: 12 }, (_, index) => candle(index));
  candles[8] = candle(8, { open: 100, high: 101, low: 99, close: 100.5 });
  candles[9] = candle(9, { open: 105, high: 106, low: 90, close: 100 });
  candles[10] = candle(10, { open: 100, high: 101, low: 99, close: 100 });
  candles[11] = candle(11, { open: 100, high: 101, low: 99, close: 100 });
  return {
    meta: {
      id: "synthetic", version: "1", createdAt: "2026-01-01T00:00:00Z",
      network: "testnet", market: "BTC", source: "synthetic",
      provenance: { source: "synthetic", fetchedAt: "2026-01-01T00:00:00Z", revisions: [], notes: [] },
      assumptions: ["synthetic"],
    },
    candles5m: candles,
    funding: [],
    books: [],
    missingBars: [],
    ...overrides,
  };
}

function config(overrides = {}) {
  return {
    strategyId: "ema-atr-pullback", strategyVersion: "1.0.0",
    parameters: {
      fastPeriod: 20, slowPeriod: 50, signalPeriod: 20, atrPeriod: 14,
      trendBars: 2, entryBars: 2,
    },
    initialCapitalUsd: 10_000, riskPerTrade: 0.01, leverage: 1,
    maxNotionalUsd: 0, feeBps: 0, slippageBps: 10, latencyMs: 1_000,
    stopAtrMultiplier: 1, targetRMultiplier: 1.5,
    cooldownCandles: 0, maxTradesPerDay: 10, sizeDecimals: 5,
    stopBasis: "trade", allowTradeOhlcStops: true,
    ...overrides,
  };
}

function strategy(direction = "LONG") {
  return {
    analyze(trend, signal, now) {
      const latest = signal.at(-1);
      const baseAnalysis = {
        trendCloseTime: trend.at(-1)?.closeTime ?? null,
        signalCloseTime: latest.closeTime,
        reason: "no_signal",
        signal: null,
      };
      if (latest.closeTime !== signalClose || now < signalClose) return baseAnalysis;
      return {
        ...baseAnalysis,
        reason: "signal",
        signal: {
          id: `BTC:${latest.openTime}:${direction}`,
          market: "BTC",
          direction,
          candle: latest,
          previousCandle: signal.at(-2),
          trendCloseTime: trend.at(-1)?.closeTime ?? 0,
          indicators: {
            trendFastEma: 101, trendSlowEma: 100, signalEma: 100,
            previousSignalEma: 100, atr: 2,
          },
        },
      };
    },
  };
}

test("signals enter at the next candle open and never use the signal candle's future", () => {
  const report = runBacktest(dataset(), config(), { strategy: strategy(), codeVersion: "test" });
  assert.equal(report.trades.length, 1);
  const trade = report.trades[0];
  assert.equal(trade.entryTime, entryOpen);
  assert.equal(trade.entrySource, "candle_open");
  assert.equal(trade.entryCandleAmbiguity, true);
  assert.ok(Math.abs(trade.entryPrice - 105 * 1.001) < 1e-9);
  assert.equal(trade.reason, "STOP");
  assert.ok(trade.netPnl < 0);
});

test("stop-first conservatism wins when one candle touches both levels", () => {
  const data = dataset();
  data.candles5m[9] = candle(9, { open: 105, high: 120, low: 90, close: 110 });
  const report = runBacktest(data, config(), { strategy: strategy() });
  assert.equal(report.trades[0].reason, "STOP");
  assert.ok(report.trades[0].exitPrice < report.trades[0].entryPrice);
});

test("a gap through the stop fills at the first available open", () => {
  const data = dataset();
  data.candles5m[9] = candle(9, { open: 105, high: 106, low: 104, close: 105 });
  data.candles5m[10] = candle(10, { open: 100, high: 101, low: 95, close: 96 });
  const report = runBacktest(data, config(), { strategy: strategy() });
  const trade = report.trades[0];
  assert.equal(trade.reason, "STOP");
  assert.ok(Math.abs(trade.exitPrice - 100 * (1 - 0.001)) < 1e-9);
});

test("fees and funding use venue timestamps and do not silently disappear", () => {
  const data = dataset();
  data.candles5m[9] = candle(9, { open: 105, high: 106, low: 104, close: 105, markOpen: 105, markHigh: 106, markLow: 104, markClose: 105 });
  data.candles5m[10] = candle(10, { open: 105, high: 106, low: 104, close: 105, markOpen: 105, markHigh: 106, markLow: 104, markClose: 105 });
  data.candles5m[11] = candle(11, { open: 105, high: 106, low: 104, close: 105, markOpen: 105, markHigh: 106, markLow: 104, markClose: 105 });
  const lastClose = data.candles5m[11].closeTime;
  data.funding = [{ time: lastClose, rate: 0.0001 }];
  const report = runBacktest(data, config({ feeBps: 5, stopBasis: "mark" }), {
    strategy: strategy(),
  });
  const trade = report.trades[0];
  assert.equal(trade.reason, "END_OF_DATA");
  const expectedExit = 105 * (1 - 0.001);
  const expectedFees = (trade.entryPrice + expectedExit) * trade.quantity * 5 / 10_000;
  assert.ok(Math.abs(trade.fee - expectedFees) < 1e-6);
  assert.ok(Math.abs(trade.funding - trade.quantity * 105 * 0.0001) < 1e-9);
  assert.equal(trade.fundingIncomplete, false);
});

test("a flagged missing bar blocks the entry instead of synthesizing data", () => {
  const data = dataset();
  data.missingBars = [{ openTime: start + 1_800_000, reason: "upstream gap" }];
  const report = runBacktest(data, config(), { strategy: strategy() });
  assert.equal(report.trades.length, 0);
  assert.ok(report.missed.some((entry) => entry.reason === "missing_bar"));
});

test("dataset hashing, continuity and 15m aggregation are deterministic", () => {
  const data = dataset();
  assert.deepEqual(validateDataset(data), []);
  const first = datasetHash(data);
  assert.equal(first, datasetHash(structuredClone(data)));
  data.candles5m[3].close += 0.1;
  assert.notEqual(first, datasetHash(data));

  const trend = aggregate15m(dataset().candles5m);
  assert.equal(trend.length, 4);
  assert.equal(trend[0].closeTime - trend[0].openTime, 900_000);

  const crossed = dataset();
  crossed.books = [{ time: start, bid: [{ px: 101, sz: 1 }], ask: [{ px: 100, sz: 1 }] }];
  assert.ok(validateDataset(crossed).some((error) => error.includes("crossed")));
});

test("the release gate rejects tuning, hash mismatch and weak evidence", () => {
  const report = runBacktest(dataset(), config(), { strategy: strategy(), codeVersion: "test" });
  report.usedForTuning = false;
  const prereg = {
    id: "baseline", version: 1, createdAt: "2026-01-01T00:00:00Z",
    strategy: {
      id: "ema-atr-pullback", implementationVersion: "1.0.0",
      parameters: { fastPeriod: 20, slowPeriod: 50, signalPeriod: 20, atrPeriod: 14 },
    },
    dataset: {
      network: "testnet", market: "BTC",
      holdoutStart: report.dataset.from, holdoutEnd: report.dataset.to,
      hash: report.dataset.hash,
    },
    costs: { feeBps: 0, fundingIncluded: true, allowTradeOhlcStops: true },
    thresholds: {
      minTrades: 1, minExpectancyR: -10, minBootstrapLowerR: -10,
      minProfitFactor: 0, maxDrawdownPct: 1, maxWorstTradeR: 10,
    },
    hypothesis: "engineering fixture",
    notes: [],
  };
  report.trades = [{
    ...report.trades[0], reason: "TARGET", netPnl: 50, rMultiple: 1,
    fundingIncomplete: false, stopBasis: "mark",
  }];
  report.metrics.tradeCount = 1;
  report.metrics.expectancyR = 1;
  report.metrics.expectancyRInterval95 = [0.5, 1.5];
  report.metrics.profitFactor = 2;
  report.metrics.maxDrawdownPct = 0.1;
  report.metrics.fundingIncompleteTrades = 0;
  report.metrics.tradeOhlcStopTrades = 0;
  report.metrics.endOfDataCount = 0;

  assert.equal(evaluateGate(report, prereg).passed, true);
  report.usedForTuning = true;
  assert.ok(evaluateGate(report, prereg).reasons.includes("holdout report was used for tuning"));
  prereg.dataset.hash = "0".repeat(64);
  assert.ok(!evaluateGate(report, prereg).passed);
});

test("journal export pairs open and close events without inventing trades", () => {
  const trades = tradesFromJournal([
    { type: "OPEN", tradeId: "a", direction: "LONG", timestamp: 1, price: 100, quantity: 2, fee: 1 },
    { type: "CLOSE", tradeId: "a", direction: "LONG", timestamp: 2, price: 105, fee: 1, funding: 0.5, realizedPnl: 6.5, reason: "TARGET" },
    { type: "CLOSE", tradeId: "orphan", direction: "LONG", timestamp: 3, price: 1, fee: 0 },
  ]);
  assert.deepEqual(trades, [{
    tradeId: "a", direction: "LONG", entryTime: 1, exitTime: 2,
    entryPrice: 100, exitPrice: 105, quantity: 2, fee: 2, funding: 0.5,
    netPnl: 6.5, reason: "TARGET",
  }]);
});

test("journal export attributes partial exits to the trade that stays open", () => {
  const trades = tradesFromJournal([
    { type: "OPEN", tradeId: "a", direction: "LONG", timestamp: 1, price: 100, quantity: 2, fee: 1 },
    { type: "REDUCE", tradeId: "a", direction: "LONG", timestamp: 2, price: 102, fee: 0.5, realizedPnl: 0.5, reason: "STOP" },
    { type: "CLOSE", tradeId: "a", direction: "LONG", timestamp: 3, price: 105, fee: 1, funding: 0.25, realizedPnl: 4.25, reason: "TARGET" },
  ]);
  assert.deepEqual(trades, [{
    tradeId: "a", direction: "LONG", entryTime: 1, exitTime: 3,
    entryPrice: 100, exitPrice: 105, quantity: 2, fee: 2.5, funding: 0.25,
    netPnl: 4.75, reason: "TARGET",
  }]);
});

test("paper/testnet comparison keeps unmatched trades visible", () => {
  const common = {
    entryTime: 1, exitTime: 2, entryPrice: 100, exitPrice: 105,
    quantity: 1, fee: 0, funding: 0, netPnl: 5, reason: "TARGET",
  };
  const paper = [{ ...common, tradeId: "a", direction: "LONG", entryPrice: 100.2 },
    { ...common, tradeId: "missing", direction: "LONG" }];
  const exchange = [{ ...common, tradeId: "a", direction: "LONG", entryPrice: 100 },
    { ...common, tradeId: "live-only", direction: "LONG" }];
  const result = compareForward(paper, exchange);
  assert.equal(result.matched, 1);
  assert.deepEqual(result.unmatchedPaper, ["missing"]);
  assert.deepEqual(result.unmatchedExchange, ["live-only"]);
  assert.ok(result.meanEntryShortfallBps > 0);
});
