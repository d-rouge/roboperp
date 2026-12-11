import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigService } from "@nestjs/config";
import { PaperVenue } from "../dist/execution/paper-venue.js";
import { PaperExecutionService } from "../dist/paper-execution/paper-execution.service.js";
import { RiskService } from "../dist/risk/risk.service.js";

const CANDLE_MS = 300_000;
/** Aligned to the five-minute grid, like a real candle boundary. */
const BASE = 1_800_000_000_000;

const configValues = {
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
};

const config = new ConfigService(configValues);

/** Drives Date.now so candle windows and quote freshness are deterministic. */
function testClock(start = BASE) {
  const original = Date.now;
  let current = start;
  Date.now = () => current;
  return {
    get now() { return current; },
    move(ms) { current += ms; },
    restore() { Date.now = original; },
  };
}

function quote(at) {
  return { market: "BTC", szDecimals: 5, timestamp: at, bid: 100, ask: 101, bidSize: 50, askSize: 50 };
}

function signal(at, direction = "LONG") {
  const boundary = Math.floor(at / CANDLE_MS) * CANDLE_MS;
  const candle = {
    openTime: boundary - CANDLE_MS, closeTime: boundary,
    open: 100, high: 110, low: 90, close: 105, volume: 1, trades: 1,
  };
  return {
    id: `BTC:${candle.openTime}:${direction}`,
    market: "BTC", direction, candle, previousCandle: candle,
    trendCloseTime: boundary,
    indicators: {
      trendFastEma: 110, trendSlowEma: 105,
      signalEma: 100, previousSignalEma: 100, atr: 2,
    },
  };
}

function candle(openTime, { open = 100, high = 101, low = 99, close = 100 } = {}) {
  return { openTime, closeTime: openTime + CANDLE_MS, open, high, low, close, volume: 1, trades: 1 };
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
        coin: "BTC", fundingRate, premium: "0", time: BASE + (index + 1) * 3_600_000,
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

/** Slices the stored candles exactly like CandleHistoryService does. */
function fakeMarket(candles = []) {
  return {
    candles,
    requests: [],
    async getTopOfBook() { return quote(Date.now()); },
    async getClosedCandles(interval, count, at = Date.now()) {
      const duration = interval === "15m" ? 900_000 : CANDLE_MS;
      const end = Math.floor(at / duration) * duration;
      const start = end - count * duration;
      this.requests.push({ interval, count, at, start, end });
      const window = this.candles
        .filter((item) => item.openTime >= start && item.openTime < end)
        .sort((left, right) => left.openTime - right.openTime);
      if (window.length !== count) {
        throw new Error(`Incomplete ${interval} history: expected ${count} candles, received ${window.length}`);
      }
      return window;
    },
  };
}

function fakeCursor() {
  const scanned = new Map();
  return {
    scanned,
    async lastScanned(tradeId) { return scanned.get(tradeId) ?? null; },
    async advance(tradeId, candleOpenTime) {
      const current = scanned.get(tradeId);
      if (current === undefined || candleOpenTime > current) scanned.set(tradeId, candleOpenTime);
    },
  };
}

function pipeline({ market, journal = fakeJournal(), cursor = fakeCursor(), info = fakeInfo(), reviewMarket = null, settings = {} } = {}) {
  const activeConfig = Object.keys(settings).length > 0
    ? new ConfigService({ ...configValues, ...settings })
    : config;
  const venue = new PaperVenue(activeConfig, journal, market, info, cursor);
  const service = new PaperExecutionService(
    journal, new RiskService(activeConfig), activeConfig,
    { entryBlockReason: async () => null }, venue, reviewMarket ?? undefined,
  );
  return { journal, market, cursor, venue, service };
}

async function openPosition(service, time) {
  const opened = await service.open(signal(time.now), quote(time.now));
  assert.equal(opened.executed, true);
  assert.equal(opened.event.mode, "paper");
  assert.equal(opened.event.reason, "SIGNAL");
  return (await service.replay()).position;
}

test("paper venue opens and closes a simulated position without any exchange order", async () => {
  const time = testClock();
  try {
    const market = fakeMarket([
      candle(BASE), candle(BASE + CANDLE_MS),
    ]);
    const { journal, venue, service } = pipeline({ market });
    const position = await openPosition(service, time);
    assert.equal(journal.events.length, 1);
    assert.equal(journal.events[0].position.protectiveClientOrderIds.length, 2);

    // Two closed candles with no trigger keep the simulated position open.
    assert.ok((await venue.positionSize("BTC")) > 0);
    time.move(2 * CANDLE_MS);
    assert.ok((await venue.positionSize("BTC")) > 0);

    // A candle that trades through the stop makes the venue flat.
    market.candles.push(candle(BASE + 2 * CANDLE_MS, {
      open: 101, high: 102, low: position.stop - 1, close: position.stop - 0.5,
    }));
    time.move(CANDLE_MS);
    assert.equal(await venue.positionSize("BTC"), 0);

    const closed = await service.close(quote(time.now));
    assert.equal(closed.executed, true);
    assert.equal(closed.event.reason, "STOP");
    assert.equal(closed.event.mode, "paper");
    assert.equal(closed.event.quantity, position.quantity);
    assert.equal(closed.event.funding, 0);

    const state = await service.replay();
    assert.equal(state.position, null);
    assert.equal(state.closedTrades.length, 1);
    assert.equal(journal.events.length, 2);
  } finally {
    time.restore();
  }
});

test("a paper partial exit appends REDUCE and closes the residual on the next trigger", async () => {
  const time = testClock();
  try {
    const market = fakeMarket([
      candle(BASE), candle(BASE + CANDLE_MS),
    ]);
    const { journal, venue, service } = pipeline({
      market, settings: { PAPER_PARTIAL_EXIT_RATIO: 0.5 },
    });
    const position = await openPosition(service, time);
    time.move(2 * CANDLE_MS);
    assert.ok((await venue.positionSize("BTC")) > 0);

    market.candles.push(candle(BASE + 2 * CANDLE_MS, {
      open: 101, high: 102, low: position.stop - 1, close: position.stop - 0.5,
    }));
    time.move(CANDLE_MS);
    // Half of the position is filled; the venue reports the residual, not flat.
    const residualSize = await venue.positionSize("BTC");
    assert.ok(residualSize > 0);
    assert.ok(Math.abs(residualSize - position.quantity / 2) < 1e-5);

    const reduced = await service.close(quote(time.now));
    assert.equal(reduced.executed, true);
    assert.equal(reduced.event.type, "REDUCE");
    assert.equal(reduced.event.exitPriceSource, "trade_ohlc");
    assert.ok(Math.abs(reduced.event.quantity - position.quantity / 2) < 1e-5);
    const midway = await service.replay();
    assert.ok(midway.position);
    assert.ok(Math.abs(midway.position.quantity - (position.quantity - reduced.event.quantity)) < 1e-9);

    // The residual protection exits fully on the next trigger.
    market.candles.push(candle(BASE + 3 * CANDLE_MS));
    market.candles.push(candle(BASE + 4 * CANDLE_MS, {
      open: 101, high: 102, low: position.stop - 1, close: position.stop - 0.5,
    }));
    time.move(2 * CANDLE_MS);
    const closed = await service.close(quote(time.now));
    assert.equal(closed.executed, true);
    assert.equal(closed.event.type, "CLOSE");
    assert.equal((await service.replay()).position, null);
    assert.deepEqual(journal.events.map((event) => event.type), ["OPEN", "REDUCE", "CLOSE"]);
  } finally {
    time.restore();
  }
});

test("paper protective exits use the configured exit slippage", async () => {
  const run = async (exitSlippageBps) => {
    const time = testClock();
    try {
      const market = fakeMarket([candle(BASE), candle(BASE + CANDLE_MS)]);
      const { service, venue } = pipeline({
        market, settings: { PAPER_EXIT_SLIPPAGE_BPS: exitSlippageBps },
      });
      const position = await openPosition(service, time);
      time.move(2 * CANDLE_MS);
      await venue.positionSize("BTC");
      market.candles.push(candle(BASE + 2 * CANDLE_MS, {
        open: 100, high: 101, low: position.stop - 1, close: 100,
      }));
      time.move(CANDLE_MS);
      const fills = await venue.protectiveFills(
        "BTC", position.openedAt, position.protectiveClientOrderIds,
      );
      assert.equal(fills.length, 1);
      return Number(fills[0].px);
    } finally {
      time.restore();
    }
  };
  const noSlippage = await run(0);
  const wide = await run(50);
  assert.ok(wide < noSlippage);
  assert.ok(Math.abs((noSlippage - wide) / noSlippage - 0.005) < 1e-6);
});

test("unreadable exit history is reported instead of retried as an anonymous error", async () => {
  const time = testClock();
  try {
    const market = fakeMarket([candle(BASE)]);
    const { service } = pipeline({ market });
    await openPosition(service, time);
    time.move(2 * CANDLE_MS);
    market.getClosedCandles = async () => { throw new Error("history provider down"); };
    const result = await service.close(quote(time.now));
    assert.deepEqual(result, { executed: false, reason: "exit_history_unavailable" });
  } finally {
    time.restore();
  }
});

test("paper venue reports a target exit and keeps modes isolated", async () => {
  const time = testClock();
  try {
    const market = fakeMarket([candle(BASE)]);
    const { journal, service } = pipeline({ market });
    const position = await openPosition(service, time);

    market.candles.push(candle(BASE + CANDLE_MS, {
      open: 101, high: position.target + 1, low: 100, close: position.target + 0.5,
    }));
    time.move(2 * CANDLE_MS);
    const closed = await service.close(quote(time.now));
    assert.equal(closed.executed, true);
    assert.equal(closed.event.reason, "TARGET");

    // The same journal exposes nothing to the exchange broker.
    assert.deepEqual(await journal.list("sampleBot", "testnet", "exchange"), []);
    assert.equal(journal.events.every((event) => event.mode === "paper"), true);
  } finally {
    time.restore();
  }
});

test("paper fills walk the book for a weighted price and stop at available depth", async () => {
  const market = fakeMarket();
  const { venue } = pipeline({ market });
  const at = BASE;
  const levels = {
    ...quote(at),
    bidLevels: [{ price: 100, size: 50 }],
    askLevels: [{ price: 101, size: 1 }, { price: 101.01, size: 10 }],
  };
  const fill = await venue.executeIoc(
    "BTC", "LONG", levels, 2, false, "0x00000000000000000000000000000001",
  );
  assert.equal(fill.quantity, 2);
  assert.ok(Math.abs(fill.price - 101.005) < 1e-9);

  const partial = await venue.executeIoc(
    "BTC", "LONG", { ...levels, askLevels: [{ price: 101, size: 1 }] }, 3, false,
    "0x00000000000000000000000000000002",
  );
  assert.equal(partial.quantity, 1);
});

test("paper funding uses the notional at the settlement price", async () => {
  const time = testClock();
  try {
    const market = fakeMarket();
    const records = [];
    const { venue, service } = pipeline({ market, info: fakeInfoAt(records) });
    const position = await openPosition(service, time);

    const settlement = BASE + CANDLE_MS;
    records.push({ time: settlement, fundingRate: "0.001" });
    market.candles = [
      candle(BASE, { open: 190, high: 205, low: 185, close: 200 }),
      candle(settlement, { open: 300, high: 305, low: 295, close: 300 }),
    ];
    const charges = await venue.fundingCharges("BTC", position.openedAt, settlement + CANDLE_MS);
    assert.equal(charges.length, 1);
    assert.equal(charges[0].timestamp, settlement);
    assert.ok(Math.abs(charges[0].amount - position.quantity * 200 * 0.001) < 1e-9);

    // Nothing outside the holding window is charged.
    const outside = await venue.fundingCharges("BTC", settlement + 1, settlement + 120_000);
    assert.equal(outside.length, 0);
  } finally {
    time.restore();
  }
});

test("a gap through the stop fills at the first available price", async () => {
  const time = testClock();
  try {
    const market = fakeMarket([candle(BASE)]);
    const { venue, service } = pipeline({ market });
    const position = await openPosition(service, time);
    const gapOpen = position.stop - 50;
    market.candles.push(candle(BASE + CANDLE_MS, {
      open: gapOpen, high: gapOpen + 5, low: gapOpen - 10, close: gapOpen - 5,
    }));
    time.move(2 * CANDLE_MS);
    const fills = await venue.protectiveFills(
      "BTC", position.openedAt, position.protectiveClientOrderIds,
    );
    assert.equal(fills.length, 1);
    const expected = gapOpen * (1 - 2 / 10_000);
    assert.ok(Math.abs(Number(fills[0].px) - expected) < 1e-9);
  } finally {
    time.restore();
  }
});

test("snapshots the signal candles and the exit candle for review", async () => {
  const time = testClock();
  try {
    const market = fakeMarket([candle(BASE)]);
    const { service } = pipeline({ market, reviewMarket: market });
    const snapshot = (index, duration) => {
      const openTime = BASE - (30 - index) * duration;
      return {
        openTime, closeTime: openTime + duration,
        open: 100, high: 101, low: 99, close: 100.5, volume: 1, trades: 1,
      };
    };
    const trend = Array.from({ length: 15 }, (_, index) => snapshot(index, 900_000));
    const entry = Array.from({ length: 25 }, (_, index) => snapshot(index, CANDLE_MS));
    const opened = await service.open(signal(time.now), quote(time.now), time.now, { trend, signal: entry });
    assert.equal(opened.executed, true);
    assert.equal(opened.event.context.trendCandles.length, 10);
    assert.equal(opened.event.context.entryCandles.length, 20);
    assert.equal(opened.event.context.entryCandles.at(-1).closeTime, entry.at(-1).closeTime);

    const position = (await service.replay()).position;
    market.candles.push(candle(BASE + CANDLE_MS, {
      open: 101, high: 102, low: position.stop - 1, close: position.stop - 0.5,
    }));
    market.candles.push(candle(BASE + 2 * CANDLE_MS));
    time.move(2 * CANDLE_MS);
    const closed = await service.close(quote(time.now));
    assert.equal(closed.executed, true);
    assert.equal(closed.event.exitCandle.openTime, BASE + CANDLE_MS);
    assert.equal(closed.event.exitCandle.low, position.stop - 1);
  } finally {
    time.restore();
  }
});

test("the exit scan resumes after its cursor and re-reads only the revisable tail", async () => {
  const time = testClock();
  try {
    const bars = Array.from({ length: 10 }, (_, index) => candle(BASE + index * CANDLE_MS));
    const market = fakeMarket(bars);
    const { venue, service, cursor, journal } = pipeline({ market });
    const position = await openPosition(service, time);

    time.move(10 * CANDLE_MS);
    assert.ok((await venue.positionSize("BTC")) > 0);
    assert.deepEqual(market.requests.map((request) => request.count), [10]);
    // The two newest candles stay revisable, so the cursor stops three back.
    assert.equal(cursor.scanned.get(position.tradeId), BASE + 7 * CANDLE_MS);

    bars.push(candle(BASE + 10 * CANDLE_MS));
    time.move(CANDLE_MS);
    market.requests.length = 0;
    assert.ok((await venue.positionSize("BTC")) > 0);
    assert.deepEqual(market.requests.map((request) => request.count), [3]);
    assert.equal(journal.events.length, 1);
  } finally {
    time.restore();
  }
});

test("a trigger is re-read until the journal records the close", async () => {
  const time = testClock();
  try {
    const market = fakeMarket([candle(BASE)]);
    const { venue, service, cursor } = pipeline({ market });
    const position = await openPosition(service, time);
    market.candles.push(candle(BASE + CANDLE_MS, {
      open: 101, high: 102, low: position.stop - 1, close: position.stop - 0.5,
    }));
    time.move(2 * CANDLE_MS);

    assert.equal(await venue.positionSize("BTC"), 0);
    assert.equal(await venue.positionSize("BTC"), 0);
    assert.equal(cursor.scanned.has(position.tradeId), false);
  } finally {
    time.restore();
  }
});

test("a position held for days keeps being evaluated in bounded chunks", async () => {
  const time = testClock();
  try {
    const days = 3;
    const bars = Array.from({ length: (days * 86_400_000) / CANDLE_MS }, (_, index) =>
      candle(BASE + index * CANDLE_MS));
    const market = fakeMarket(bars);
    const { venue, service, cursor } = pipeline({ market });
    const position = await openPosition(service, time);

    time.move(days * 86_400_000);
    market.requests.length = 0;
    assert.ok((await venue.positionSize("BTC")) > 0);
    const counts = market.requests.map((request) => request.count);
    assert.ok(counts.length > 1, "the hold is scanned in chunks");
    assert.ok(counts.every((count) => count <= 500), "each request stays within the cache contract");
    assert.equal(cursor.scanned.get(position.tradeId), Math.floor(time.now / CANDLE_MS) * CANDLE_MS - 3 * CANDLE_MS);

    // The next cycle only re-reads the candles after the cursor.
    bars.push(candle(BASE + days * 86_400_000));
    market.requests.length = 0;
    time.move(CANDLE_MS);
    assert.ok((await venue.positionSize("BTC")) > 0);
    assert.deepEqual(market.requests.map((request) => request.count), [3]);
  } finally {
    time.restore();
  }
});

test("hourly funding over a multi-day hold is read in chunks, not dropped", async () => {
  const time = testClock();
  try {
    const hours = 72;
    const bars = Array.from({ length: (hours * 3_600_000) / CANDLE_MS }, (_, index) =>
      candle(BASE + index * CANDLE_MS));
    const market = fakeMarket([...bars]);
    const records = Array.from({ length: hours }, (_, index) => ({
      time: BASE + (index + 1) * 3_600_000, fundingRate: "0.0001",
    }));
    const { venue, service } = pipeline({ market, info: fakeInfoAt(records) });
    const position = await openPosition(service, time);

    market.requests.length = 0;
    const charges = await venue.fundingCharges(
      "BTC", position.openedAt, BASE + hours * 3_600_000,
    );
    assert.equal(charges.length, hours);
    assert.ok(market.requests.length > 1, "settlement candles are paged");
    assert.ok(market.requests.every((request) => request.count <= 500));
    // Every charge prices the notional at the candle that closed at settlement.
    for (const charge of charges) {
      assert.ok(Math.abs(charge.amount - position.quantity * 100 * 0.0001) < 1e-9);
    }
  } finally {
    time.restore();
  }
});
