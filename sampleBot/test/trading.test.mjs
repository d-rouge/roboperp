import assert from "node:assert/strict";
import { test } from "node:test";
import { ema, atr } from "@algo-trading/strategies";
import { EmaAtrPullbackStrategy } from "../dist/strategy/ema-atr-pullback.strategy.js";
import { StrategyRegistry, DEFAULT_STRATEGY_ID } from "../dist/strategy/strategy.registry.js";
import { StrategyService } from "../dist/strategy/strategy.service.js";
import { strategyCatalog } from "@algo-trading/strategies";
import { RiskService } from "../dist/risk/risk.service.js";
import { PaperExecutionService } from "../dist/paper-execution/paper-execution.service.js";
import { PaperTradingService } from "../dist/paper-execution/paper-trading.service.js";
import {
  clientOrderId, ExchangeFillUnavailableError,
} from "../dist/paper-execution/hyperliquid-execution.adapter.js";

const now = Math.floor(1_800_000_000_000 / 900_000) * 900_000;
const settings = {
  MARKET: "BTC", PAPER_CAPITAL_USD: 10_000,
  BOT_NAME: "sampleBot", HYPERLIQUID_NETWORK: "testnet", PERPETUAL_LEVERAGE: 1,
  TREND_FAST_EMA: 20, TREND_SLOW_EMA: 50, SIGNAL_EMA: 20, ATR_PERIOD: 14,
  STOP_ATR_MULTIPLIER: 1.2, TARGET_R_MULTIPLIER: 1.5,
  RISK_PER_TRADE: 0.0025, MAX_DAILY_LOSS: 0.01, MAX_DAILY_TRADES: 4,
  COOLDOWN_CANDLES: 2, FEE_BPS: 4.5, SLIPPAGE_BPS: 2, EXECUTION_MODE: "exchange",
  MARKET_QUOTE_MAX_AGE_MS: 10_000, MIN_ORDER_VALUE_USD: 10,
};
const config = { getOrThrow: (key) => settings[key], get: (key) => settings[key] };
const appliedBot = { entryBlockReason: async () => null };

test("registry resolves the persisted EMA/ATR strategy for the execution facade", () => {
  const registry = new StrategyRegistry(new EmaAtrPullbackStrategy(config));
  assert.deepEqual(registry.availableStrategies.map(({ id }) => id),
    strategyCatalog.map(({ id }) => id));
  const service = new StrategyService(registry);
  assert.throws(() => service.evaluate([], []), /not been selected/);
  assert.throws(() => registry.select("not-registered"), /Unknown saved strategy ID: not-registered/);
  registry.select(DEFAULT_STRATEGY_ID);
  const trend = series(200, 900_000);
  const inputs = series(120, 300_000);
  assert.deepEqual(service.analyze(trend, inputs, now), new EmaAtrPullbackStrategy(config).analyze(trend, inputs, now));
});

function series(length, duration, direction = 1, end = now) {
  return Array.from({ length }, (_, index) => {
    const close = 100 + direction * index * 0.1;
    const openTime = end - (length - index) * duration;
    return {
      openTime, closeTime: openTime + duration,
      open: close, high: close + 1, low: close - 1, close, volume: 10, trades: 2,
    };
  });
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

function quote(timestamp = now + 1000, bid = 100, ask = 101) {
  return { timestamp, bid, ask, bidSize: 50, askSize: 50 };
}

function state(overrides = {}) {
  return {
    balance: 10_000, position: null, openedAt: [], closedTrades: [],
    processedSignals: [], lastClosedAt: null, ...overrides,
  };
}

function analysis(reason = "no_pullback", candidate = null) {
  return {
    trendCloseTime: now, signalCloseTime: now,
    trendFastEma: 110, trendSlowEma: 105,
    signalEma: 100, previousSignalEma: 100, atr: 2,
    trendDirection: reason === "no_trend" ? null : "LONG",
    reason,
    signal: candidate,
  };
}

function fakeJournal() {
  const events = [];
  return {
    events,
    async list() { return structuredClone(events); },
    async append(event) {
      if (events.some((previous) => previous.eventId === event.eventId)) {
        throw new Error("Duplicate execution event");
      }
      events.push(structuredClone(event));
    },
  };
}

function fakeExchange(feeRate = () => settings.FEE_BPS) {
  let positionSize = 0;
  let entry;
  let nextOrderId = 1;
  let protectionIds;
  let protectionLevels = [0, 0];
  const orders = new Map();
  const exits = [];
  return {
    async prepareMarket(market) { return market === "SOL" ? 2 : 5; },
    async fundingCharges() { return []; },
    async availableUsd() { return 10_000; },
    async positionSize() { return positionSize; },
    async executeIoc(market, direction, quote, quantity, reduceOnly, orderClientId) {
      const price = direction === "LONG" ? quote.ask : quote.bid;
      const orderId = nextOrderId++;
      if (reduceOnly) {
        const gross = (price - entry.price) * quantity * (entry.direction === "LONG" ? 1 : -1);
        const fee = price * quantity * feeRate() / 10_000;
        positionSize = 0;
        orders.set(orderId, {
          timestamp: Math.max(quote.timestamp, entry.timestamp + 1),
          quantity, price, fee, realizedPnl: gross,
        });
      } else {
        positionSize = quantity * (direction === "LONG" ? 1 : -1);
        entry = { direction, quantity, price, timestamp: quote.timestamp };
        orders.set(orderId, {
          timestamp: quote.timestamp,
          quantity,
          price,
          fee: price * quantity * feeRate() / 10_000,
          realizedPnl: 0,
        });
      }
      return { orderId, clientOrderId: orderClientId, price, quantity, fee: null, realizedPnl: null };
    },
    async orderFills(orderId) {
      const fill = orders.get(orderId);
      if (!fill) throw new Error("Unknown fake order");
      return fill;
    },
    async placeProtection(_market, _direction, _quantity, stop, target, _sizeDecimals, tradeId, explicit) {
      protectionIds = explicit
        ? [...explicit]
        : [clientOrderId(`${tradeId}:stop`), clientOrderId(`${tradeId}:target`)];
      protectionLevels = [stop, target];
      return { clientOrderIds: protectionIds };
    },
    async protectiveFills(_market, _startTime, clientOrderIds) {
      return structuredClone(exits.filter((fill) =>
        fill.cloid !== undefined && clientOrderIds.includes(fill.cloid)));
    },
    async openOrders() {
      if (!protectionIds || positionSize === 0) return [];
      const side = entry.direction === "LONG" ? "A" : "B";
      return protectionIds.map((cloid, index) => ({
        clientOrderId: cloid, orderId: index + 1, coin: "BTC", side,
        size: Math.abs(positionSize), reduceOnly: true, isTrigger: true,
        triggerPrice: protectionLevels[index], isPositionTpsl: true,
      }));
    },
    async cancelByClientOrderIds() {},
    setPositionSize(value) { positionSize = value; },
    partiallyTrigger(quantity, price, timestamp = now + 3000) {
      const closedQuantity = Math.min(quantity, entry.quantity);
      const gross = (price - entry.price) * closedQuantity * (entry.direction === "LONG" ? 1 : -1);
      const fee = price * closedQuantity * feeRate() / 10_000;
      positionSize = (entry.quantity - closedQuantity) * (entry.direction === "LONG" ? 1 : -1);
      exits.push({
        coin: "BTC", cloid: protectionIds[0], oid: nextOrderId++, px: String(price),
        sz: String(closedQuantity), fee: String(fee), closedPnl: String(gross), time: timestamp,
      });
    },
    trigger(price, type = "STOP", timestamp = now + 3000) {
      const index = type === "STOP" ? 0 : 1;
      const quantity = Math.abs(positionSize) || entry.quantity;
      const gross = (price - entry.price) * quantity * (entry.direction === "LONG" ? 1 : -1);
      const fee = price * quantity * feeRate() / 10_000;
      positionSize = 0;
      exits.push({
        coin: "BTC", cloid: protectionIds[index], oid: nextOrderId++, px: String(price),
        sz: String(quantity), fee: String(fee), closedPnl: String(gross), time: timestamp,
      });
    },
  };
}

test("EMA uses an SMA seed and ATR uses true range with Wilder smoothing", () => {
  assert.deepEqual(ema([1, 2, 3, 4], 3), [null, null, 2, 3]);
  const candles = series(16, 300_000);
  assert.equal(atr(candles, 14)[13], null);
  assert.equal(atr(candles, 14)[14], 2);
  assert.equal(atr(candles, 14)[15], 2);
});

test("generates a long signal only from closed pullback and breakout candles", () => {
  const trend = series(200, 900_000);
  const inputs = series(120, 300_000);
  const previous = inputs.at(-2);
  previous.low = 100;
  previous.high = previous.close + 1;
  const latest = inputs.at(-1);
  latest.close = previous.high + 1;
  latest.high = latest.close + 1;
  const result = new EmaAtrPullbackStrategy(config).evaluate(trend, inputs, now);
  assert.equal(result.direction, "LONG");
  assert.equal(result.id, `BTC:${latest.openTime}:LONG`);
  assert.ok(result.indicators.atr > 0);
});

test("generates a short signal from a downtrend pullback and low breakout", () => {
  const trend = series(200, 900_000, -1);
  const inputs = series(120, 300_000, -1);
  const previous = inputs.at(-2);
  previous.high = 101;
  previous.low = previous.close - 1;
  const latest = inputs.at(-1);
  latest.close = previous.low - 1;
  latest.low = latest.close - 1;
  assert.equal(new EmaAtrPullbackStrategy(config).evaluate(trend, inputs, now).direction, "SHORT");
});

test("does not generate trades without a pullback, breakout, or ready indicators", () => {
  const strategy = new EmaAtrPullbackStrategy(config);
  const trend = series(200, 900_000);
  const inputs = series(120, 300_000);
  assert.equal(strategy.evaluate(trend, inputs, now), null);
  assert.equal(strategy.evaluate(trend.slice(-49), inputs, now), null);
  assert.equal(strategy.evaluate(series(200, 900_000, 0), inputs, now), null);
});

test("rejects gaps, incomplete candles, future data, and stale series", () => {
  const strategy = new EmaAtrPullbackStrategy(config);
  const trend = series(200, 900_000);
  const inputs = series(120, 300_000);
  const gap = structuredClone(inputs);
  gap[40].openTime += 300_000;
  assert.throws(() => strategy.evaluate(trend, gap, now), /Incomplete or discontinuous/);
  const open = structuredClone(inputs);
  open.at(-1).closeTime += 1;
  assert.throws(() => strategy.evaluate(trend, open, now), /Incomplete or discontinuous/);
  assert.throws(() => strategy.evaluate(trend, inputs, now - 1), /Incomplete or discontinuous/);
  assert.throws(() => strategy.evaluate(trend, inputs, now + 300_000), /stale/);
});

test("sizes positions within risk, capital, fees, and visible liquidity", () => {
  const risk = new RiskService(config);
  const decision = risk.evaluate(signal(), quote(), state());
  assert.equal(decision.allowed, true);
  const { plan } = decision;
  assert.ok(plan.quantity > 0);
  assert.ok(plan.quantity * plan.price * (1 + settings.FEE_BPS / 10_000) <= 10_000);
  const stopExit = plan.stop * (1 - settings.SLIPPAGE_BPS / 10_000);
  const worstLoss = plan.quantity * (plan.price - stopExit)
    + plan.fee + plan.quantity * stopExit * settings.FEE_BPS / 10_000;
  assert.ok(worstLoss <= 25);
  assert.ok(plan.stop < plan.price && plan.target > plan.price);
  // A protected IOC only consumes the side it trades, so the opposite side
  // must not cap the position.
  const thinAsk = risk.evaluate(signal("LONG"), { ...quote(), bidSize: 50, askSize: 0.12 }, state());
  assert.equal(thinAsk.plan.quantity, 0.12);
  const thinBid = risk.evaluate(signal("SHORT"), { ...quote(), bidSize: 0.15, askSize: 50 }, state());
  assert.equal(thinBid.plan.quantity, 0.15);
  const ignoredOppositeSide = risk.evaluate(signal("LONG"), { ...quote(), bidSize: 0.12, askSize: 50 }, state());
  assert.ok(ignoredOppositeSide.plan.quantity > 0.12);
});

test("rejects orders below the exchange minimum or without executable depth", () => {
  const risk = new RiskService(config);
  const dust = risk.evaluate(signal("LONG"), { ...quote(), askSize: 0.00005 }, state());
  assert.deepEqual(dust, { allowed: false, reason: "order_below_minimum" });
  const empty = risk.evaluate(signal("LONG"), { ...quote(), askSize: 0 }, state());
  assert.deepEqual(empty, { allowed: false, reason: "insufficient_liquidity" });
});

test("applies duplicate, cooldown, loss, and daily UTC trade limits", () => {
  const risk = new RiskService(config);
  const entry = signal();
  const current = quote();
  assert.equal(risk.evaluate(entry, current, state({ processedSignals: [entry.id] })).reason,
    "duplicate_signal");
  assert.equal(risk.evaluate(entry, current, state({ lastClosedAt: now - 1000 })).reason,
    "cooldown");
  assert.equal(risk.evaluate(entry, current, state({
    closedTrades: [{ timestamp: now, pnl: -100 }],
  })).reason, "daily_loss_limit");
  assert.equal(risk.evaluate(entry, current, state({
    openedAt: Array(4).fill(now),
  })).reason, "daily_trade_limit");
  assert.equal(risk.evaluate(entry, quote(now + 300_000), state()).reason,
    "stale_signal_or_quote");
  assert.equal(risk.evaluate(entry, current, state({ position: {} })).reason, "position_open");
});

test("records exchange fills and replays the position after restart", async () => {
  const journal = fakeJournal();
  const risk = new RiskService(config);
  const exchange = fakeExchange();
  const execution = new PaperExecutionService(journal, risk, config, appliedBot, exchange);
  const opened = await execution.open(signal(), quote(), now + 1000);
  assert.equal(opened.executed, true);
  assert.equal(opened.event.type, "OPEN");
  assert.equal(journal.events.length, 1);
  assert.equal((await execution.close(quote(now + 2000), now + 2000)).reason, "exchange_position_open");
  const restarted = new PaperExecutionService(journal, risk, config, appliedBot, exchange);
  assert.equal((await restarted.replay()).position.tradeId, signal().id);
  exchange.trigger(95, "STOP");
  const closed = await restarted.close(quote(now + 3000, 95, 96), now + 3000);
  assert.equal(closed.executed, true);
  assert.equal(closed.event.reason, "STOP");
  assert.ok(closed.event.realizedPnl < 0);
  assert.equal(journal.events.length, 2);
  const stateAfter = await new PaperExecutionService(journal, risk, config, appliedBot, exchange).replay();
  assert.equal(stateAfter.position, null);
  assert.ok(Math.abs(stateAfter.balance - (10_000 + closed.event.realizedPnl)) < 1e-6);
  assert.equal((await restarted.close(quote(now + 4000, 94, 95), now + 4000)).reason,
    "no_position");
});

test("records exchange-reported entry and exit fees", async () => {
  const currentRateBps = 3.5;
  const liveConfig = {
    getOrThrow: (key) => key === "FEE_BPS" ? currentRateBps : settings[key],
    get: (key) => settings[key],
  };
  const exchange = fakeExchange(() => currentRateBps);
  const paper = new PaperExecutionService(
    fakeJournal(), new RiskService(liveConfig), liveConfig, appliedBot, exchange,
  );
  const opened = await paper.open(signal(), quote(), now + 1000);
  assert.equal(opened.executed, true);
  assert.ok(Math.abs(opened.event.fee -
    opened.event.quantity * opened.event.price * currentRateBps / 10_000) < 1e-9);
  exchange.trigger(110, "TARGET", now + 2000);
  const closed = await paper.close(quote(now + 2000, 110, 111), now + 2000);
  assert.equal(closed.executed, true);
  assert.ok(Math.abs(closed.event.fee -
    closed.event.quantity * closed.event.price * currentRateBps / 10_000) < 1e-9);
});

test("retries delayed fill history after the exchange protections are installed", async () => {
  const journal = fakeJournal();
  const exchange = fakeExchange();
  const getFills = exchange.orderFills;
  let attempts = 0;
  exchange.orderFills = async (...args) => {
    attempts++;
    if (attempts < 3) throw new ExchangeFillUnavailableError(args[0]);
    return getFills(...args);
  };
  const execution = new PaperExecutionService(
    journal, new RiskService(config), config, appliedBot, exchange,
  );
  const opened = await execution.open(signal(), quote(), now + 1000);
  assert.equal(opened.executed, true);
  assert.equal(attempts, 3);
  assert.equal(journal.events.length, 1);
});

test("protects partial IOC entries at their actual exchange-filled size", async () => {
  const journal = fakeJournal();
  const exchange = fakeExchange();
  const executeIoc = exchange.executeIoc;
  exchange.executeIoc = async (market, direction, currentQuote, quantity, reduceOnly, cloid) => {
    const partialQuantity = Math.floor(quantity * 50_000) / 100_000;
    return executeIoc(
      market, direction, currentQuote, reduceOnly ? quantity : partialQuantity, reduceOnly, cloid,
    );
  };
  const execution = new PaperExecutionService(
    journal, new RiskService(config), config, appliedBot, exchange,
  );
  const opened = await execution.open(signal(), quote(), now + 1000);
  assert.equal(opened.executed, true);
  assert.equal(opened.event.quantity, await exchange.positionSize("BTC"));
  assert.ok(opened.event.quantity > 0);
});

test("short protective fills record target P&L and slippage", async () => {
  const exchange = fakeExchange();
  const paper = new PaperExecutionService(fakeJournal(), new RiskService(config), config, appliedBot, exchange);
  const opened = await paper.open(signal("SHORT"), quote(), now + 1000);
  assert.equal(opened.executed, true);
  exchange.trigger(90, "TARGET", now + 2000);
  const closed = await paper.close(quote(now + 2000, 90, 91), now + 2000);
  assert.equal(closed.executed, true);
  assert.equal(closed.event.reason, "TARGET");
  assert.ok(closed.event.realizedPnl > 0);
});

test("a funding credit raises realized P&L and the replayed balance", async () => {
  const journal = fakeJournal();
  const exchange = fakeExchange();
  // Charges are signed: a positive amount is paid, a negative one is received.
  const credit = -0.5;
  exchange.fundingCharges = async () => [{ timestamp: now + 1500, amount: credit }];
  const execution = new PaperExecutionService(
    journal, new RiskService(config), config, appliedBot, exchange,
  );
  const opened = await execution.open(signal(), quote(), now + 1000);
  assert.equal(opened.executed, true);
  exchange.trigger(110, "TARGET", now + 2000);
  const closed = await execution.close(quote(now + 2000, 110, 111), now + 2000);
  assert.equal(closed.executed, true);
  assert.equal(closed.event.funding, credit);
  assert.deepEqual(closed.event.fundingCharges, [{ timestamp: now + 1500, amount: credit }]);
  const gross = (closed.event.price - opened.event.price) * opened.event.quantity;
  // Net P&L subtracts the signed charge, so a credit is added instead of removed.
  assert.ok(Math.abs(closed.event.realizedPnl
    - (gross - opened.event.fee - closed.event.fee - credit)) < 1e-9);
  assert.ok(Math.abs(closed.event.balance
    - (opened.event.balance + gross - closed.event.fee - credit)) < 1e-9);
  const replayed = await new PaperExecutionService(
    journal, new RiskService(config), config, appliedBot, exchange,
  ).replay();
  assert.equal(replayed.position, null);
  assert.ok(Math.abs(replayed.balance - closed.event.balance) < 1e-9);
});

test("concurrent strategy requests cannot open duplicate positions", async () => {
  const journal = fakeJournal();
  const paper = new PaperExecutionService(journal, new RiskService(config), config, appliedBot, fakeExchange());
  const results = await Promise.all([
    paper.open(signal(), quote(), now + 1000),
    paper.open(signal(), quote(), now + 1000),
  ]);
  assert.deepEqual(results.map((result) => result.executed), [true, false]);
  assert.equal(journal.events.length, 1);
});

test("closes an entry if its journal event cannot be persisted", async () => {
  const journal = fakeJournal();
  const exchange = fakeExchange();
  const paper = new PaperExecutionService(journal, new RiskService(config), config, appliedBot, exchange);
  journal.append = async () => { throw new Error("MongoDB down"); };
  await assert.rejects(paper.open(signal(), quote(), now + 1000),
    (error) => error.cause?.message === "MongoDB down");
  assert.equal(journal.events.length, 0);
  assert.equal(await exchange.positionSize("BTC"), 0);
});

test("blocks new entries when an exchange position is missing from the journal", async () => {
  const journal = fakeJournal();
  const exchange = fakeExchange();
  exchange.setPositionSize(0.01);
  let submittedOrders = 0;
  const executeIoc = exchange.executeIoc.bind(exchange);
  exchange.executeIoc = async (...args) => {
    submittedOrders += 1;
    return executeIoc(...args);
  };
  const execution = new PaperExecutionService(
    journal, new RiskService(config), config, appliedBot, exchange,
  );

  assert.deepEqual(await execution.open(signal(), quote(), now + 1000), {
    executed: false, reason: "exchange_position_already_open",
  });
  assert.equal(submittedOrders, 0);
  assert.equal(journal.events.length, 0);
});

test("records the entry and emergency exit when exchange protections are rejected", async () => {
  const journal = fakeJournal();
  const exchange = fakeExchange();
  exchange.placeProtection = async () => { throw new Error("Protection rejected"); };
  const execution = new PaperExecutionService(
    journal, new RiskService(config), config, appliedBot, exchange,
  );
  const result = await execution.open(signal(), quote(), now + 1000);
  assert.deepEqual(result, { executed: false, reason: "protective_orders_failed_emergency_close" });
  assert.deepEqual(journal.events.map((event) => [event.type, event.reason]),
    [["OPEN", "SIGNAL"], ["CLOSE", "EMERGENCY"]]);
  assert.equal((await execution.replay()).position, null);
  assert.equal(await exchange.positionSize("BTC"), 0);
});

test("records a partial protective exit and re-protects the residual", async () => {
  const journal = fakeJournal();
  const exchange = fakeExchange();
  const execution = new PaperExecutionService(
    journal, new RiskService(config), config, appliedBot, exchange,
  );
  const opened = await execution.open(signal(), quote(), now + 1000);
  assert.equal(opened.executed, true);
  const closedQuantity = opened.event.quantity / 2;
  exchange.partiallyTrigger(closedQuantity, 95);

  const reduced = await execution.close(quote(now + 3000, 95, 96), now + 3000);
  assert.equal(reduced.executed, true);
  assert.equal(reduced.event.type, "REDUCE");
  assert.equal(reduced.event.quantity, closedQuantity);
  assert.ok(reduced.event.realizedPnl < 0);
  assert.ok(Math.abs(reduced.event.position.quantity - closedQuantity) < 1e-9);

  const midway = await execution.replay();
  assert.equal(midway.position.tradeId, opened.event.tradeId);
  assert.ok(Math.abs(midway.position.quantity - closedQuantity) < 1e-9);
  assert.equal(midway.balance, reduced.event.balance);

  // The residual position is re-protected at its own size and ids.
  const orders = await exchange.openOrders("BTC");
  assert.equal(orders.length, 2);
  assert.ok(Math.abs(orders[0].size - closedQuantity) < 1e-9);
  assert.notDeepEqual(
    reduced.event.position.protectiveClientOrderIds,
    opened.event.position.protectiveClientOrderIds,
  );

  exchange.trigger(95, "STOP", now + 4000);
  const closed = await execution.close(quote(now + 4000, 95, 96), now + 4000);
  assert.equal(closed.executed, true);
  assert.equal(closed.event.type, "CLOSE");
  assert.ok(Math.abs(closed.event.quantity - closedQuantity) < 1e-9);

  const final = await execution.replay();
  assert.equal(final.position, null);
  assert.equal(final.balance, closed.event.balance);
  assert.ok(Math.abs(reduced.event.position.entryFee - opened.event.position.entryFee / 2) < 1e-9);
  assert.deepEqual(journal.events.map((event) => event.type), ["OPEN", "REDUCE", "CLOSE"]);
});

test("refuses a partial reduction that does not match registered protective fills", async () => {
  const exchange = fakeExchange();
  const execution = new PaperExecutionService(
    fakeJournal(), new RiskService(config), config, appliedBot, exchange,
  );
  const opened = await execution.open(signal(), quote(), now + 1000);
  assert.equal(opened.executed, true);
  // A manual reduction with no protective fill must never be guessed.
  exchange.setPositionSize(opened.event.quantity / 2);
  await assert.rejects(
    execution.close(quote(now + 3000, 95, 96), now + 3000),
    /outside the registered protections/i,
  );
});

test("restores a protective order that vanished without a fill", async () => {
  const exchange = fakeExchange();
  const execution = new PaperExecutionService(
    fakeJournal(), new RiskService(config), config, appliedBot, exchange,
  );
  const opened = await execution.open(signal(), quote(), now + 1000);
  assert.equal(opened.executed, true);
  const journalPosition = opened.event.position;
  // Simulate a venue-side cancel: the position is unchanged but unprotected.
  let placed = 0;
  const original = exchange.placeProtection;
  exchange.placeProtection = async (...args) => {
    placed += 1;
    return original(...args);
  };
  await exchange.cancelByClientOrderIds("BTC", journalPosition.protectiveClientOrderIds);
  exchange.openOrders = async () => [];
  const result = await execution.close(quote(now + 2000, 100, 101), now + 2000);
  assert.deepEqual(result, { executed: false, reason: "protection_restored" });
  assert.equal(placed, 1);
});

test("inconsistent execution journals block new exchanges orders", async () => {
  const journal = fakeJournal();
  const paper = new PaperExecutionService(journal, new RiskService(config), config, appliedBot, fakeExchange());
  await paper.open(signal(), quote(), now + 1000);
  journal.events[0].balance += 1;
  await assert.rejects(paper.open(signal(), quote(), now + 1000), /inconsistent/i);
  assert.equal(journal.events.length, 1);
});

test("rejects stale quotes before exchange position reconciliation", async () => {
  const paper = new PaperExecutionService(fakeJournal(), new RiskService(config), config, appliedBot, fakeExchange());
  await paper.open(signal(), quote(), now + 1000);
  await assert.rejects(paper.close(quote(now + 2000, 95, 96), now + 20_000), /stale/i);
});

test("manual steps skip quotes without a signal and prioritize exits", async () => {
  const calls = [];
  const latest = signal().candle;
  const evaluated = analysis();
  const market = {
    async loadInitialCandles() {
      calls.push("candles");
      return { trend: [], signal: [latest] };
    },
    async getTopOfBook() {
      calls.push("book");
      return quote();
    },
  };
  const strategy = {
    analyze() { calls.push("analyze"); return evaluated; },
    evaluate() { throw new Error("signal evaluation must not duplicate the analysis pass"); },
  };
  const execution = {
    async replay() { return state(); },
    async open() { calls.push("open"); return { executed: true }; },
    async close() { calls.push("close"); return { executed: false, reason: "no_exit_signal" }; },
  };
  const decisions = {
    async recordNoSignal(market, time, value) {
      calls.push(["no_signal", market, time, value.reason, value.atr]);
    },
    async recordRejected() { calls.push("rejected"); },
  };
  const pipeline = new PaperTradingService(market, strategy, execution, decisions, config,
    { operationContext: async () => "perpetual", entryBlockReason: async () => null });
  assert.equal((await pipeline.step()).reason, "no_signal");
  assert.deepEqual(calls,
    ["candles", "analyze", ["no_signal", "BTC", latest.openTime, "no_pullback", 2]]);
  execution.replay = async () => state({ position: { tradeId: "existing", market: "BTC" } });
  const manage = await pipeline.step();
  assert.equal(manage.action, "NONE");
  // The exit reason must reach the runner, which otherwise logs a null reason.
  assert.equal(manage.reason, "no_exit_signal");
  // Exits are venue-first: reconciliation must not depend on a live order book.
  assert.deepEqual(calls,
    ["candles", "analyze", ["no_signal", "BTC", latest.openTime, "no_pullback", 2], "close"]);
});

test("records rejected signals and surfaces decision journal failures", async () => {
  const calls = [];
  const candidate = signal();
  const pipeline = new PaperTradingService(
    {
      async loadInitialCandles() { return { trend: [], signal: [candidate.candle] }; },
      async getTopOfBook() { return quote(); },
    },
    { analyze: () => analysis("signal", candidate) },
    {
      async replay() { return state(); },
      async open() { return { executed: false, reason: "daily_trade_limit" }; },
    },
    {
      async recordRejected(signal, timestamp, reason) {
        calls.push([signal.id, timestamp, reason]);
      },
    },
    config,
    { operationContext: async () => "perpetual", entryBlockReason: async () => null },
  );
  assert.equal((await pipeline.step()).result.reason, "daily_trade_limit");
  assert.deepEqual(calls, [[candidate.id, now + 1000, "daily_trade_limit"]]);
  const unavailable = new PaperTradingService(
    {
      async loadInitialCandles() { return { trend: [], signal: [candidate.candle] }; },
      async getTopOfBook() { return quote(); },
    },
    { analyze: () => analysis("signal", candidate) },
    {
      async replay() { return state(); },
      async open() { return { executed: false, reason: "daily_trade_limit" }; },
    },
    { async recordRejected() { throw new Error("decision journal down"); } },
    config,
    { operationContext: async () => "perpetual", entryBlockReason: async () => null },
  );
  await assert.rejects(unavailable.step(), /decision journal down/);
});

test("does not evaluate or execute a perpetual strategy in spot context", async () => {
  const pipeline = new PaperTradingService(
    { loadInitialCandles: () => { throw new Error("perpetual data read"); } },
    { analyze: () => { throw new Error("strategy evaluated"); } },
    { replay: () => { throw new Error("perpetual journal read"); } },
    {}, config, { operationContext: async () => "spot" },
  );
  assert.deepEqual(await pipeline.step(), {
    action: "NONE", reason: "spot_execution_not_implemented",
  });
});

test("sizes non-BTC exchange entries using verified precision, including whole units", () => {
  for (const [market, szDecimals] of [["ETH", 4], ["SOL", 2], ["kPEPE", 0], ["TOKEN", 8]]) {
    const selected = {
      getOrThrow: (key) => key === "MARKET" ? market : settings[key],
      get: (key) => settings[key],
    };
    const risk = new RiskService(selected);
    const candidate = { ...signal(), market, id: `${market}:${signal().candle.openTime}:LONG` };
    const current = { ...quote(), market, szDecimals, askSize: 1.23456789 };
    const decision = risk.evaluate(candidate, current, state());
    assert.equal(decision.allowed, true);
    assert.equal(decision.plan.quantity, Math.floor(1.23456789 * 10 ** szDecimals) / 10 ** szDecimals);
    assert.ok(decision.plan.quantity <= current.askSize);
    assert.ok(decision.plan.fee + decision.plan.price * decision.plan.quantity <= state().balance);
    assert.throws(() => risk.evaluate(candidate, quote(), state()), /precision/);
    for (const bad of [null, -1, 1.2, 9, "4", NaN]) {
      assert.throws(() => risk.evaluate(candidate, { ...current, szDecimals: bad }, state()), /precision/);
    }
  }
  const risk = new RiskService(config);
  assert.deepEqual(risk.evaluate(signal(), quote(), state()),
    risk.evaluate(signal(), { ...quote(), szDecimals: 5 }, state()));
});

test("keeps non-BTC precision and journal state across restart without rewriting prior trades", async () => {
  const selected = {
    getOrThrow: (key) => key === "MARKET" ? "SOL" : settings[key],
    get: (key) => settings[key],
  };
  const journal = fakeJournal();
  const risk = new RiskService(selected);
  const exchange = fakeExchange();
  const candidate = { ...signal(), market: "SOL", id: `SOL:${signal().candle.openTime}:LONG` };
  const paper = new PaperExecutionService(journal, risk, selected, appliedBot, exchange);
  const opened = await paper.open(candidate, { ...quote(), market: "SOL", szDecimals: 2 }, now + 1000);
  assert.equal(opened.executed, true);
  assert.equal(opened.event.quantity, Math.floor(opened.event.quantity * 100) / 100);
  const original = structuredClone(journal.events[0]);
  const restarted = new PaperExecutionService(journal, risk, selected, appliedBot, exchange);
  assert.deepEqual((await restarted.replay()).position, original.position);
  exchange.trigger(95, "STOP", now + 2000);
  const closed = await restarted.close({ ...quote(now + 2000, 95, 96), market: "SOL" }, now + 2000);
  assert.equal(closed.executed, true);
  assert.equal(closed.event.quantity, original.quantity);
  assert.deepEqual(journal.events[0], original);
});

test("never closes a position against another market or rewrites its journal", async () => {
  const journal = fakeJournal();
  const exchange = fakeExchange();
  const paper = new PaperExecutionService(journal, new RiskService(config), config, appliedBot, exchange);
  await paper.open(signal(), quote(), now + 1000);
  const original = structuredClone(journal.events);
  const changed = {
    getOrThrow: (key) => key === "MARKET" ? "ETH" : settings[key],
    get: (key) => settings[key],
  };
  const restarted = new PaperExecutionService(journal, new RiskService(changed), changed, appliedBot, exchange);
  const result = await restarted.close({ ...quote(now + 2000, 95, 96), market: "ETH" }, now + 2000);
  assert.equal(result.reason, "position_market_mismatch");
  assert.equal((await paper.close({ ...quote(now + 2000, 95, 96), market: "ETH" },
    now + 2000)).reason, "position_market_mismatch");
  assert.deepEqual(journal.events, original);
  const pipeline = new PaperTradingService({
    getTopOfBook: () => assert.fail("Must reject mismatched position before reading its book"),
  }, {}, restarted, {}, changed, { operationContext: async () => "perpetual" });
  assert.equal((await pipeline.step()).reason, "position_market_mismatch");
});

test("blocks old-market entries before data loading and after in-flight data for manual and runner steps", async () => {
  for (const requireEnabled of [false, true]) {
    for (const changeAt of ["before", "candles", "book"]) {
      let changed = changeAt === "before";
      let reads = 0;
      const pipeline = new PaperTradingService({
        async loadInitialCandles() {
          reads++;
          if (changeAt === "candles") changed = true;
          return { trend: [], signal: [signal().candle] };
        },
        async getTopOfBook() {
          reads++;
          if (changeAt === "book") changed = true;
          return quote();
        },
      }, { analyze: () => analysis("signal", signal()) }, {
        replay: async () => state(),
        open: () => assert.fail("An old-market entry must never execute"),
      }, {}, config, {
        operationContext: async () => "perpetual",
        entryBlockReason: async (enabled) => {
          assert.equal(enabled, requireEnabled);
          return changed ? "settings_pending_restart" : null;
        },
      });
      assert.equal((await pipeline.step(true, requireEnabled)).reason, "settings_pending_restart");
      if (changeAt === "before") assert.equal(reads, 0);
    }
  }
});

test("rechecks entry permission after execution queue and journal replay", async () => {
  const journal = fakeJournal();
  let changed = false;
  journal.list = async () => { changed = true; return []; };
  const paper = new PaperExecutionService(journal, new RiskService(config), config, {
    entryBlockReason: async () => changed ? "settings_pending_restart" : null,
  }, fakeExchange());
  const result = await paper.open(signal(), quote(), now + 1000);
  assert.equal(result.reason, "settings_pending_restart");
  assert.equal(journal.events.length, 0);
});

test("a running spot context cannot close a perpetual position after a saved context edit", async () => {
  const spotConfig = {
    getOrThrow: (key) => key === "OPERATION_CONTEXT" ? "spot" : settings[key],
    get: (key) => settings[key],
  };
  const pipeline = new PaperTradingService({}, {}, {
    replay: () => assert.fail("A spot runtime must not manage perpetual positions"),
  }, {}, spotConfig, { operationContext: async () => "perpetual" });
  assert.equal((await pipeline.step()).reason, "spot_execution_not_implemented");
});

test("direct open fails closed when its persisted permission lookup fails", async () => {
  const journal = fakeJournal();
  const paper = new PaperExecutionService(journal, new RiskService(config), config, {
    entryBlockReason: async () => { throw new Error("Settings database unavailable"); },
  }, fakeExchange());
  await assert.rejects(paper.open(signal(), quote(), now + 1000), /Settings database unavailable/);
  assert.equal(journal.events.length, 0);
});
