import assert from "node:assert/strict";
import { test } from "node:test";
import { replayJournal } from "../dist/journal/replay.js";

const config = {
  getOrThrow(key) {
    return {
      BOT_NAME: "sampleBot",
      HYPERLIQUID_NETWORK: "testnet",
      EXECUTION_MODE: "paper",
      MARKET: "BTC",
      PAPER_CAPITAL_USD: 50_000,
    }[key];
  },
};

const signal = {
  id: "BTC:0:LONG",
  market: "BTC",
  direction: "LONG",
  candle: { openTime: 0, closeTime: 300_000, open: 100, high: 110, low: 90, close: 105 },
  previousCandle: { openTime: -300_000, closeTime: 0, open: 99, high: 100, low: 98, close: 99.5 },
  trendCloseTime: 0,
  indicators: {
    trendFastEma: 110, trendSlowEma: 105, signalEma: 100,
    previousSignalEma: 100, atr: 2,
  },
};

function events() {
  const position = {
    tradeId: signal.id,
    market: "BTC",
    direction: "LONG",
    quantity: 1,
    entryPrice: 100,
    entryFee: 10,
    sizeDecimals: 5,
    stop: 98,
    target: 104,
    openedAt: 1_000,
    signal,
    protectiveClientOrderIds: ["0x01", "0x02"],
  };
  return [
    {
      botName: "sampleBot", network: "testnet", mode: "paper",
      eventId: `${signal.id}:OPEN`, tradeId: signal.id, type: "OPEN",
      market: "BTC", direction: "LONG", timestamp: 1_000,
      quoteTimestamp: 1_000, signalCandleTime: 0,
      bid: 99.5, ask: 100.5, price: 100, quantity: 1, spread: 1, slippage: 0.5,
      fee: 10, balance: 9_990, stop: 98, target: 104,
      indicators: signal.indicators, reason: "SIGNAL", realizedPnl: null,
      position,
    },
    {
      botName: "sampleBot", network: "testnet", mode: "paper",
      eventId: `${signal.id}:CLOSE`, tradeId: signal.id, type: "CLOSE",
      market: "BTC", direction: "LONG", timestamp: 2_000,
      quoteTimestamp: 2_000, signalCandleTime: 0,
      bid: 109.5, ask: 110.5, price: 110, quantity: 1, spread: 1, slippage: 0.5,
      fee: 5, funding: 0, balance: 9_995, stop: 98, target: 104,
      indicators: signal.indicators, reason: "TARGET", realizedPnl: -5,
      position: null,
    },
  ];
}

function reader(list = events()) {
  return { async list() { return structuredClone(list); } };
}

test("replay keeps a residual position after a partial close", async () => {
  const open = events()[0];
  const position = open.position;
  const closedQuantity = 0.4;
  const attributedEntryFee = position.entryFee * (closedQuantity / position.quantity);
  const residual = {
    ...position,
    quantity: position.quantity - closedQuantity,
    entryFee: position.entryFee - attributedEntryFee,
    protectiveClientOrderIds: ["0x03", "0x04"],
    protectionGeneration: 1,
    fundingSettledThrough: 1_500,
  };
  const gross = (105 - position.entryPrice) * closedQuantity;
  const reduce = {
    ...open,
    eventId: `${position.tradeId}:REDUCE:1`,
    type: "REDUCE",
    timestamp: 1_500,
    price: 105,
    quantity: closedQuantity,
    fee: 1,
    funding: 0,
    reason: "STOP",
    balance: open.balance + gross - 1,
    realizedPnl: gross - attributedEntryFee - 1,
    position: residual,
  };
  const state = await replayJournal(reader([open, reduce]), config, [{
    effectiveFrom: 0, startingBalanceUsd: 10_000,
  }], 2_000);
  assert.ok(Math.abs(state.position.quantity - (position.quantity - closedQuantity)) < 1e-12);
  assert.ok(Math.abs(state.position.entryFee - residual.entryFee) < 1e-12);
  assert.ok(Math.abs(state.balance - reduce.balance) < 1e-12);
  assert.equal(state.closedTrades.length, 1);

  const broken = structuredClone([open, reduce]);
  broken[1].position.quantity += 0.1;
  await assert.rejects(
    replayJournal(reader(broken), config, [{ effectiveFrom: 0, startingBalanceUsd: 10_000 }], 2_000),
    /reduce event/,
  );
});

test("replay anchors to immutable allocations instead of today's capital setting", async () => {
  const state = await replayJournal(reader(), config, [{
    effectiveFrom: 0, startingBalanceUsd: 10_000,
  }], 5_000);
  assert.equal(state.balance, 9_995);
  assert.equal(state.capitalUsd, 10_000);
  assert.equal(state.peakBalance, 10_000);
  assert.equal(state.closedTrades.length, 1);
});

test("an explicit deposit applies at its effective time without rewriting prior trades", async () => {
  const state = await replayJournal(reader(), config, [
    { effectiveFrom: 0, startingBalanceUsd: 10_000 },
    { effectiveFrom: 3_000, startingBalanceUsd: 11_995 },
  ], 5_000);
  assert.equal(state.balance, 11_995);
  assert.equal(state.capitalUsd, 11_995);
  assert.equal(state.peakBalance, 11_995);
  assert.equal(state.closedTrades.length, 1);
});

test("a later withdrawal is reflected even when no trade follows it", async () => {
  const state = await replayJournal(reader(), config, [
    { effectiveFrom: 0, startingBalanceUsd: 10_000 },
    { effectiveFrom: 10_000, startingBalanceUsd: 8_000 },
  ], 20_000);
  assert.equal(state.balance, 8_000);
  assert.equal(state.capitalUsd, 8_000);
});
