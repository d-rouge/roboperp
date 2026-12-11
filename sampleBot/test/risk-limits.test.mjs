import assert from "node:assert/strict";
import { test } from "node:test";
import { RiskService } from "../dist/risk/risk.service.js";

const now = 1_800_000_000_000;

function settings(overrides = {}) {
  return {
    MARKET: "BTC",
    BOT_NAME: "sampleBot",
    HYPERLIQUID_NETWORK: "testnet",
    PAPER_CAPITAL_USD: 10_000,
    PERPETUAL_LEVERAGE: 1,
    RISK_PER_TRADE: 0.0025,
    MAX_DAILY_LOSS: 0.01,
    MAX_DAILY_TRADES: 4,
    COOLDOWN_CANDLES: 2,
    STOP_ATR_MULTIPLIER: 1.2,
    TARGET_R_MULTIPLIER: 1.5,
    FEE_BPS: 4.5,
    SLIPPAGE_BPS: 2,
    MIN_ORDER_VALUE_USD: 10,
    MAX_ACCOUNT_NOTIONAL_USD: 0,
    MAX_MARGIN_UTILIZATION: 1,
    MAX_DRAWDOWN_PCT: 0,
    MAX_SPREAD_BPS: 0,
    MAX_ATR_PCT: 0,
    ...overrides,
  };
}

function config(values) {
  return { getOrThrow: (key) => values[key], get: (key) => values[key] };
}

function signal(overrides = {}) {
  const candle = {
    openTime: now - 300_000, closeTime: now, open: 100, high: 110,
    low: 90, close: 105, volume: 1, trades: 1,
  };
  return {
    id: `BTC:${candle.openTime}:LONG`, market: "BTC", direction: "LONG",
    candle, previousCandle: candle, trendCloseTime: now,
    indicators: {
      trendFastEma: 110, trendSlowEma: 105, signalEma: 100,
      previousSignalEma: 100, atr: 2,
    },
    ...overrides,
  };
}

function quote(overrides = {}) {
  return {
    timestamp: now + 1000, bid: 100, ask: 101, bidSize: 50, askSize: 50,
    ...overrides,
  };
}

function state(overrides = {}) {
  return {
    balance: 10_000, position: null, openedAt: [], closedTrades: [],
    processedSignals: [], lastClosedAt: null, ...overrides,
  };
}

test("drawdown, spread and volatility guards pause entries", () => {
  const drawdown = new RiskService(config(settings({ MAX_DRAWDOWN_PCT: 0.2 })));
  assert.equal(drawdown.evaluate(signal(), quote(),
    state({ balance: 9_000, peakBalance: 12_000 })).reason, "drawdown_limit");

  const spread = new RiskService(config(settings({ MAX_SPREAD_BPS: 50 })));
  assert.equal(spread.evaluate(signal(), quote({ bid: 100, ask: 102 }), state()).reason,
    "spread_limit");

  const volatility = new RiskService(config(settings({ MAX_ATR_PCT: 0.01 })));
  assert.equal(volatility.evaluate(signal(), quote(), state()).reason, "volatility_limit");
});

test("notional and margin caps bound the entry size", () => {
  const capped = new RiskService(config(settings({
    MAX_ACCOUNT_NOTIONAL_USD: 500,
    PERPETUAL_LEVERAGE: 5,
    MAX_MARGIN_UTILIZATION: 0.5,
  })));
  const decision = capped.evaluate(signal(), quote({ askSize: 10, bidSize: 10 }), state());
  assert.equal(decision.allowed, true);
  const notional = decision.plan.quantity * decision.plan.price;
  assert.ok(notional <= 500);
  const requiredMargin = notional / 5 + decision.plan.fee;
  assert.ok(requiredMargin <= 10_000 * 0.5);
});

test("an eight-decimal market quantizes without losing a quantum", () => {
  const eight = settings({ MARKET: "SOL" });
  const risk = new RiskService(config(eight));
  const solSignal = signal({
    id: `SOL:${now - 300_000}:LONG`,
    market: "SOL",
  });
  const decision = risk.evaluate(solSignal, quote({ szDecimals: 8, askSize: 1.23456789 }), state());
  assert.equal(decision.allowed, true);
  assert.equal(decision.plan.quantity, Math.floor(1.23456789 * 10 ** 8 + 1e-9) / 10 ** 8);
});
