import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigService } from "@nestjs/config";
import { PaperVenue } from "../dist/execution/paper-venue.js";
import { PaperExecutionService } from "../dist/paper-execution/paper-execution.service.js";
import { RiskService } from "../dist/risk/risk.service.js";

const now = Date.now();

const config = new ConfigService({
  BOT_NAME: "sampleBot",
  HYPERLIQUID_NETWORK: "testnet",
  EXECUTION_MODE: "paper",
  MARKET: "BTC",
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
  MARKET_QUOTE_MAX_AGE_MS: 10_000,
  MARKET_MONITOR_ENABLED: false,
  MARKET_MONITOR_INTERVAL_MS: 10_000,
  TREND_FAST_EMA: 20,
  TREND_SLOW_EMA: 50,
  SIGNAL_EMA: 20,
  ATR_PERIOD: 14,
});

function quote(timestamp = Date.now()) {
  return { market: "BTC", szDecimals: 5, timestamp, bid: 100, ask: 101, bidSize: 50, askSize: 50 };
}

function signal(direction = "LONG") {
  const candle = {
    openTime: now - 300_000, closeTime: now, open: 100, high: 110,
    low: 90, close: 105, volume: 1, trades: 1,
  };
  return {
    id: `BTC:${candle.openTime}:${direction}`,
    market: "BTC", direction, candle, previousCandle: candle,
    trendCloseTime: now,
    indicators: {
      trendFastEma: 110, trendSlowEma: 105,
      signalEma: 100, previousSignalEma: 100, atr: 2,
    },
  };
}

function fakeJournal() {
  const events = [];
  return {
    events,
    async list(_bot, _network, mode) {
      return events.filter((event) => event.mode === mode);
    },
    async append(event) { events.push(structuredClone(event)); },
  };
}

function fakeInfo(rates = []) {
  return {
    async fundingHistory() {
      return rates.map((fundingRate, index) => ({
        coin: "BTC", fundingRate, premium: "0", time: now + (index + 1) * 3_600_000,
      }));
    },
  };
}

function fakeInfoAt(records) {
  return {
    async fundingHistory() {
      return records.map((record) => ({
        coin: "BTC", fundingRate: record.fundingRate, premium: "0", time: record.time,
      }));
    },
  };
}

function fakeMarket(candles = []) {
  return {
    candles,
    async getTopOfBook() { return quote(); },
    async getClosedCandles() { return this.candles; },
  };
}

test("paper venue opens and closes a simulated position without any exchange order", async () => {
  const journal = fakeJournal();
  const market = fakeMarket();
  const venue = new PaperVenue(config, journal, market, fakeInfo(["0.0001"]));
  const service = new PaperExecutionService(
    journal,
    new RiskService(config),
    config,
    { entryBlockReason: async () => null },
    venue,
  );

  const opened = await service.open(signal(), quote());
  assert.equal(opened.executed, true);
  assert.equal(opened.event.mode, "paper");
  assert.equal(opened.event.reason, "SIGNAL");
  assert.equal(journal.events.length, 1);
  assert.equal(journal.events[0].position.protectiveClientOrderIds.length, 2);

  // No candle has reached the stop yet, so the simulated position is open.
  assert.ok((await venue.positionSize("BTC")) > 0);

  const position = (await service.replay()).position;
  assert.ok(position);
  const stopCandle = {
    openTime: position.openedAt + 300_000,
    // Hold past an hourly boundary so a funding charge exists.
    closeTime: position.openedAt + 3_600_000,
    open: 101, high: 102, low: position.stop - 1, close: position.stop - 0.5,
    volume: 1, trades: 1,
  };
  market.candles = [stopCandle];

  // The stop trigger makes the simulated position flat without an order.
  assert.equal(await venue.positionSize("BTC"), 0);
  const closed = await service.close(quote());
  assert.equal(closed.executed, true);
  assert.equal(closed.event.reason, "STOP");
  assert.equal(closed.event.mode, "paper");
  assert.equal(closed.event.quantity, position.quantity);

  // Funding is charged to the held notional at the real hourly rate.
  const expectedFunding = position.quantity * position.entryPrice * 0.0001;
  assert.ok(Math.abs(closed.event.funding - expectedFunding) < 1e-9);
  assert.ok(closed.event.funding > 0);

  const state = await service.replay();
  assert.equal(state.position, null);
  assert.equal(state.closedTrades.length, 1);
  assert.equal(journal.events.length, 2);
});

test("paper venue reports a target exit and keeps modes isolated", async () => {
  const journal = fakeJournal();
  const market = fakeMarket();
  const venue = new PaperVenue(config, journal, market, fakeInfo(["0.0001"]));
  const service = new PaperExecutionService(
    journal,
    new RiskService(config),
    config,
    { entryBlockReason: async () => null },
    venue,
  );

  const opened = await service.open(signal(), quote());
  assert.equal(opened.executed, true);
  const position = (await service.replay()).position;

  market.candles = [{
    openTime: position.openedAt + 300_000,
    closeTime: position.openedAt + 599_999,
    open: 101, high: position.target + 1, low: 100, close: position.target + 0.5,
    volume: 1, trades: 1,
  }];
  const closed = await service.close(quote());
  assert.equal(closed.executed, true);
  assert.equal(closed.event.reason, "TARGET");

  // The same journal exposes nothing to the exchange broker.
  assert.deepEqual(await journal.list("sampleBot", "testnet", "exchange"), []);
  assert.equal(journal.events.every((event) => event.mode === "paper"), true);
});

test("paper fills walk the book for a weighted price and stop at available depth", async () => {
  const venue = new PaperVenue(config, fakeJournal(), fakeMarket(), fakeInfo());
  const levels = {
    ...quote(),
    askLevels: [{ price: 101, size: 1 }, { price: 101.01, size: 10 }],
  };
  const fill = await venue.executeIoc(
    "BTC", "LONG", levels, 2, false, "0x00000000000000000000000000000001",
  );
  assert.equal(fill.quantity, 2);
  assert.ok(Math.abs(fill.price - 101.005) < 1e-9);

  const partial = await venue.executeIoc(
    "BTC", "LONG", { ...quote(), askLevels: [{ price: 101, size: 1 }] }, 3, false,
    "0x00000000000000000000000000000002",
  );
  assert.equal(partial.quantity, 1);
});

test("paper funding uses the notional at the settlement price", async () => {
  const journal = fakeJournal();
  const market = fakeMarket();
  const records = [];
  const venue = new PaperVenue(config, journal, market, fakeInfoAt(records));
  const service = new PaperExecutionService(
    journal, new RiskService(config), config,
    { entryBlockReason: async () => null }, venue,
  );
  const opened = await service.open(signal(), quote());
  assert.equal(opened.executed, true);
  const position = (await service.replay()).position;

  const settlement = position.openedAt + 60_000;
  records.push({ time: settlement, fundingRate: "0.001" });
  market.candles = [{
    openTime: position.openedAt, closeTime: settlement - 1,
    open: 190, high: 205, low: 185, close: 200, volume: 1, trades: 1,
  }];
  const charges = await venue.fundingCharges("BTC", position.openedAt, position.openedAt + 120_000);
  assert.equal(charges.length, 1);
  assert.equal(charges[0].timestamp, settlement);
  assert.ok(Math.abs(charges[0].amount - position.quantity * 200 * 0.001) < 1e-9);

  // Nothing outside the holding window is charged.
  const outside = await venue.fundingCharges("BTC", settlement + 1, settlement + 120_000);
  assert.equal(outside.filter((charge) => charge.timestamp <= settlement).length, 0);
});

test("a gap through the stop fills at the first available price", async () => {
  const journal = fakeJournal();
  const market = fakeMarket();
  const venue = new PaperVenue(config, journal, market, fakeInfo());
  const service = new PaperExecutionService(
    journal, new RiskService(config), config,
    { entryBlockReason: async () => null }, venue,
  );
  await service.open(signal(), quote());
  const position = (await service.replay()).position;
  const gapOpen = position.stop - 50;
  market.candles = [{
    openTime: position.openedAt + 300_000,
    closeTime: position.openedAt + 599_999,
    open: gapOpen, high: gapOpen + 5, low: gapOpen - 10, close: gapOpen - 5,
    volume: 1, trades: 1,
  }];
  const fills = await venue.protectiveFills(
    "BTC", position.openedAt, position.protectiveClientOrderIds,
  );
  assert.equal(fills.length, 1);
  const expected = gapOpen * (1 - 2 / 10_000);
  assert.ok(Math.abs(Number(fills[0].px) - expected) < 1e-9);
});

test("snapshots the signal candles and the exit candle for review", async () => {
  const journal = fakeJournal();
  const market = fakeMarket();
  const venue = new PaperVenue(config, journal, market, fakeInfo());
  const service = new PaperExecutionService(
    journal, new RiskService(config), config,
    { entryBlockReason: async () => null }, venue, market,
  );
  const candle = (index, duration) => {
    const openTime = now - (30 - index) * duration;
    return {
      openTime, closeTime: openTime + duration - 1,
      open: 100, high: 101, low: 99, close: 100.5, volume: 1, trades: 1,
    };
  };
  const trend = Array.from({ length: 15 }, (_, index) => candle(index, 900_000));
  const entry = Array.from({ length: 25 }, (_, index) => candle(index, 300_000));
  const opened = await service.open(signal(), quote(), Date.now(), { trend, signal: entry });
  assert.equal(opened.executed, true);
  assert.equal(opened.event.context.trendCandles.length, 10);
  assert.equal(opened.event.context.entryCandles.length, 20);
  assert.equal(opened.event.context.entryCandles.at(-1).closeTime, entry.at(-1).closeTime);

  const position = (await service.replay()).position;
  market.candles = [{
    openTime: position.openedAt + 300_000,
    closeTime: position.openedAt + 599_999,
    open: 101, high: 102, low: position.stop - 1, close: position.stop - 0.5,
    volume: 1, trades: 1,
  }];
  const closed = await service.close(quote());
  assert.equal(closed.executed, true);
  assert.equal(closed.event.exitCandle.openTime, position.openedAt + 300_000);
  assert.equal(closed.event.exitCandle.low, position.stop - 1);
});
