import assert from "node:assert/strict";
import { test } from "node:test";
import { CONFIG_SCHEMA } from "../dist/config.schema.js";
import { BotsService } from "../dist/bots/bots.service.js";
import { botDescription } from "../dist/bots/bot-description.js";
import { StrategyRegistry } from "../dist/strategy/strategy.registry.js";
import { EmaAtrPullbackStrategy } from "../dist/strategy/ema-atr-pullback.strategy.js";
import { StrategyService } from "../dist/strategy/strategy.service.js";
import { MarketMonitorService } from "../dist/market-data/market-monitor.service.js";
import { HyperliquidMarketDataAdapter } from "../dist/market-data/hyperliquid-market-data.adapter.js";
import { PaperExecutionService } from "../dist/paper-execution/paper-execution.service.js";
import { PaperTradingService } from "../dist/paper-execution/paper-trading.service.js";

const now = 1_800_000_000_000;

function fixture(market = "ETH", operationContext = "perpetual") {
  const { value: values, error } = CONFIG_SCHEMA.validate({
    MONGODB_URI: "mongodb://localhost:27017/not-used",
  });
  assert.ifError(error);
  const config = {
    get: (key) => values[key],
    getOrThrow: (key) => values[key],
    set: (key, value) => { values[key] = value; },
  };
  const settings = {
    market, operationContext, strategyId: "ema-atr-pullback",
    paperCapitalUsd: 10000, marketMonitorEnabled: true, marketMonitorIntervalMs: 10000,
    strategy: { trendFastEma: 20, trendSlowEma: 50, signalEma: 20, atrPeriod: 14 },
    risk: { riskPerTrade: 0.0025, maxDailyLoss: 0.01, maxDailyTrades: 4, cooldownCandles: 2 },
    execution: { mode: "exchange", stopAtrMultiplier: 1.2, targetRMultiplier: 1.5, feeBps: 4.5, slippageBps: 2 },
  };
  const record = { settings, strategyEnabled: true, allocationPendingRestart: true };
  const writes = [];
  const model = {
    findById: () => ({ lean: () => ({ exec: async () => structuredClone(record) }) }),
    updateOne: async (filter, update) => {
      writes.push(update);
      for (const [path, value] of Object.entries(update.$set)) {
        const keys = path.split(".");
        const parent = keys.slice(0, -1).reduce((object, key) => object[key], record);
        parent[keys.at(-1)] = value;
      }
      return { matchedCount: 1 };
    },
  };
  model.collection = { updateOne: model.updateOne.bind(model) };
  const registry = new StrategyRegistry(new EmaAtrPullbackStrategy(config));
  const bots = new BotsService(model, config, registry);
  return { bots, record, settings, config, values, writes, registry };
}

function clientFixture() {
  const requests = [];
  const client = {
    async meta() {
      requests.push("meta");
      return { collateralToken: 0, universe: [
        { name: "BTC", szDecimals: 5 }, { name: "ETH", szDecimals: 4 },
        { name: "SOL", szDecimals: 2 },
      ] };
    },
    async candleSnapshot(params) {
      requests.push(params);
      const duration = params.interval === "15m" ? 900000 : 300000;
      return Array.from({ length: (params.endTime + 1 - params.startTime) / duration }, (_, i) => ({
        t: params.startTime + i * duration, T: params.startTime + (i + 1) * duration - 1,
        s: params.coin, i: params.interval,
        o: "100", h: "102", l: "99", c: "101", v: "10", n: 2,
      }));
    },
    async l2Book(params) {
      requests.push(params);
      return {
        coin: params.coin, time: Date.now(),
        levels: [[{ px: "100", sz: "2" }], [{ px: "101", sz: "3" }]],
      };
    },
  };
  return { client, requests };
}

test("restores non-BTC settings after adapter/monitor construction and stays paused", async () => {
  const f = fixture();
  const { client, requests } = clientFixture();
  const adapter = new HyperliquidMarketDataAdapter(client, f.config);
  const monitor = new MarketMonitorService(adapter, new StrategyService(f.registry), f.config);
  const logs = [];
  monitor.logger.log = (line) => logs.push(JSON.parse(line));
  monitor.logger.error = (line) => assert.fail(line);
  assert.equal(f.values.MARKET, "BTC");
  try {
    await f.bots.onModuleInit();
    f.record.apiWallet = {
      accountAddress: "0xc60A35cfCf13374C588e156e7d52459125Ff5D03",
      agentAddress: "0x0A778F4ab7546793FE6d7bD4fD321C08B7947664",
      status: "configured",
    };
    await monitor.poll(now);
    assert.equal(f.values.MARKET, "ETH");
    assert.equal(f.record.strategyEnabled, false);
    assert.equal(f.record.allocationPendingRestart, false);
    assert.deepEqual(f.record.settings, f.settings);
    assert.equal(f.record.description.market, "ETH perpetual");
    assert.ok(requests.filter((p) => typeof p === "object").every((p) => p.coin === "ETH"));
    assert.ok(logs.filter((l) => l.market).every((l) => l.market === "ETH"));
    const quote = await adapter.getTopOfBook();
    assert.equal(quote.market, "ETH");
    assert.equal(quote.szDecimals, 4);
    assert.equal(await f.bots.entryBlockReason(), "instrument_unverified");
    f.registry.setCompatibility([]);
    assert.equal(await f.bots.entryBlockReason(), null);
    assert.equal(await f.bots.isStrategyEnabled(), false);
    f.record.strategyEnabled = true;
    assert.equal(await f.bots.isStrategyEnabled(), true);
    f.record.settings.market = "SOL";
    assert.equal(await f.bots.entryBlockReason(), "settings_pending_restart");
    assert.equal(await f.bots.isStrategyEnabled(), false);
    f.record.settings.market = "ETH";
    f.record.allocationPendingRestart = true;
    assert.equal(await f.bots.entryBlockReason(), "settings_pending_restart");
    f.record.allocationPendingRestart = false;
    f.record.settings.execution.slippageBps = 3;
    assert.equal(await f.bots.entryBlockReason(), "settings_pending_restart");
  } finally {
    await f.bots.onModuleDestroy();
  }
});

test("revalidates metadata and reloads monitor candles when the runtime market changes", async () => {
  const f = fixture();
  const { client, requests } = clientFixture();
  const adapter = new HyperliquidMarketDataAdapter(client, f.config);
  f.registry.select("ema-atr-pullback");
  const monitor = new MarketMonitorService(adapter, new StrategyService(f.registry), f.config);
  const logs = [];
  monitor.logger.log = (line) => logs.push(JSON.parse(line));
  monitor.logger.error = (line) => assert.fail(line);
  await monitor.poll(now);
  f.config.set("MARKET", "SOL");
  await monitor.poll(now);
  assert.equal((await adapter.getTopOfBook()).szDecimals, 2);
  const indicators = logs.filter((l) => l.event === "indicators");
  assert.deepEqual(indicators.map((l) => [l.market, l.phase]),
    [["BTC", "initial"], ["SOL", "initial"]]);
  assert.ok(requests.some((p) => p.coin === "SOL" && p.interval === "15m"));
});

test("rejects missing, delisted, non-USDC and invalid-precision native perpetuals", async () => {
  for (const meta of [
    { universe: [] },
    { universe: [{ name: "ETH", szDecimals: 4, isDelisted: true }] },
    { collateralToken: 1, universe: [{ name: "ETH", szDecimals: 4 }] },
    ...[undefined, null, -1, 1.5, 9, "4", NaN].map((szDecimals) => ({
      universe: [{ name: "ETH", szDecimals }],
    })),
  ]) {
    const f = fixture();
    f.config.set("MARKET", "ETH");
    const adapter = new HyperliquidMarketDataAdapter({
      meta: async () => meta,
      l2Book: () => assert.fail("No book request before metadata verification"),
    }, f.config);
    await assert.rejects(adapter.getTopOfBook(), /unavailable|precision/);
  }
});

function spotMetadata() {
  return {
    tokens: [
      { index: 0, name: "USDC", szDecimals: 8 },
      { index: 1, name: "UBTC", szDecimals: 5 },
      { index: 2, name: "UETH", szDecimals: 4 },
      { index: 3, name: "BTC", szDecimals: 5 },
    ],
    universe: [
      { index: 10, name: "@10", tokens: [1, 0] },
      { index: 11, name: "@11", tokens: [2, 0] },
      { index: 12, name: "@12", tokens: [3, 0] },
    ],
  };
}

test("observes selected USDC spot markets with BTC aliases and saved context", async () => {
  for (const [market, network, coin] of [
    ["UETH", "mainnet", "@11"], ["UETH/USDC", "mainnet", "@11"],
    ["BTC", "mainnet", "@10"], ["BTC/USDC", "mainnet", "@10"],
    ["BTC", "testnet", "@12"], ["@11", "mainnet", "@11"],
  ]) {
    const f = fixture(market, "spot");
    const { client, requests } = clientFixture();
    client.meta = () => assert.fail("Spot must not query perpetual metadata");
    client.spotMeta = async () => spotMetadata();
    const adapter = new HyperliquidMarketDataAdapter(client, f.config);
    try {
      await f.bots.onModuleInit();
      f.config.set("HYPERLIQUID_NETWORK", network);
      await adapter.loadInitialCandles(now);
      const quote = await adapter.getTopOfBook();
      assert.equal(quote.market, market);
      assert.ok(requests.every((p) => p.coin === coin));
      assert.equal(f.values.MARKET_MONITOR_ENABLED, false);
      assert.equal(await f.bots.isStrategyEnabled(), false);
    } finally {
      await f.bots.onModuleDestroy();
    }
  }
  assert.equal(botDescription("mainnet", "spot", "UETH").market, "UETH/USDC spot");
});

test("spot resolution rejects unavailable or ambiguous names, non-USDC pairs and bad precision", async () => {
  for (const mutate of [
    (meta) => { meta.universe = []; },
    (meta) => { meta.universe.push({ index: 13, name: "@13", tokens: [2, 0] }); },
    (meta) => { meta.tokens[0].name = "USDT"; },
    (meta) => { meta.tokens[2].szDecimals = 9; },
  ]) {
    const f = fixture();
    f.config.set("MARKET", "UETH");
    f.config.set("OPERATION_CONTEXT", "spot");
    const meta = spotMetadata();
    mutate(meta);
    const adapter = new HyperliquidMarketDataAdapter({
      spotMeta: async () => meta,
      l2Book: () => assert.fail("No book request for an invalid spot selection"),
    }, f.config);
    await assert.rejects(adapter.getTopOfBook(), /unavailable|ambiguous|precision/);
  }
});

test("validates bounded symbol/pair identifiers without a BTC-only allowlist", () => {
  for (const MARKET of ["BTC", "ETH", "kPEPE", "UETH/USDC", "@107", "TOKEN-1", "A".repeat(64)]) {
    assert.ifError(CONFIG_SCHEMA.validate({
      MONGODB_URI: "mongodb://localhost:27017/not-used", MARKET,
    }).error);
  }
  for (const MARKET of ["", " ETH ", "xyz:ETH", "ETH/USDT", "../BTC", "A".repeat(65)]) {
    assert.ok(CONFIG_SCHEMA.validate({
      MONGODB_URI: "mongodb://localhost:27017/not-used", MARKET,
    }).error);
  }
});

test("direct open checks persisted market and pending restart even without the trading pipeline", async () => {
  const f = fixture();
  const events = [];
  const journal = {
    list: async () => [],
    append: async (event) => { events.push(event); },
  };
  const risk = { evaluate: () => assert.fail("Blocked settings must not reach sizing") };
  const execution = new PaperExecutionService(journal, risk, f.config, f.bots);
  const quote = { timestamp: now, bid: 100, ask: 101, bidSize: 2, askSize: 3 };
  try {
    await f.bots.onModuleInit();
    for (const requireEnabled of [false, true]) {
      f.record.allocationPendingRestart = true;
      assert.equal((await execution.open({}, quote, now, requireEnabled)).reason,
        "settings_pending_restart");
      f.record.allocationPendingRestart = false;
      f.record.settings.market = "SOL";
      assert.equal((await execution.open({}, quote, now, requireEnabled)).reason,
        "settings_pending_restart");
      f.record.settings.market = "ETH";
    }
    delete f.record.settings;
    assert.equal((await execution.open({}, quote, now)).reason, "settings_unavailable");
    assert.equal(events.length, 0);
  } finally {
    await f.bots.onModuleDestroy();
  }
});

test("perpetual metadata accepts the controller catalog's eight-decimal precision", async () => {
  const f = fixture();
  f.config.set("MARKET", "ETH");
  const { client } = clientFixture();
  client.meta = async () => ({ collateralToken: 0, universe: [{ name: "ETH", szDecimals: 8 }] });
  const adapter = new HyperliquidMarketDataAdapter(client, f.config);
  assert.equal((await adapter.getTopOfBook()).szDecimals, 8);
});

test("persisted changes during data and journal reads block manual, runner and direct entries", async () => {
  const changes = [
    (record) => { record.allocationPendingRestart = true; },
    (record) => { record.settings.market = "SOL"; },
    (record) => { record.settings.operationContext = "spot"; },
    (record) => { record.settings.strategyId = "changed-strategy"; },
  ];
  for (const change of changes) {
    for (const stage of ["candles", "book", "journal"]) {
      for (const requireEnabled of [false, true]) {
        const f = fixture();
        const quote = { timestamp: Date.now(), bid: 100, ask: 101, bidSize: 2, askSize: 3 };
        const journal = {
          async list() {
            if (stage === "journal") change(f.record);
            return [];
          },
          append: () => assert.fail("Changed settings must never append an entry"),
        };
        const execution = new PaperExecutionService(journal, {
          evaluate: () => assert.fail("Changed settings must not reach sizing"),
        }, f.config, f.bots);
        const pipeline = new PaperTradingService({
          async loadInitialCandles() {
            changeIf("candles");
            return { trend: [], signal: [] };
          },
          async getTopOfBook() {
            changeIf("book");
            return quote;
          },
        }, { analyze: () => ({ signal: { market: "ETH" } }) }, execution, {}, f.config, f.bots);
        function changeIf(expected) {
          if (stage === expected) change(f.record);
        }
        try {
          await f.bots.onModuleInit();
          f.record.apiWallet = {
            accountAddress: "0xc60A35cfCf13374C588e156e7d52459125Ff5D03",
            agentAddress: "0x0A778F4ab7546793FE6d7bD4fD321C08B7947664",
            status: "configured",
          };
          f.registry.setCompatibility([]);
          f.record.strategyEnabled = true;
          const result = stage === "journal"
            ? await execution.open({}, quote, quote.timestamp, requireEnabled)
            : await pipeline.step(true, requireEnabled);
          assert.equal(result.reason, "settings_pending_restart");
        } finally {
          await f.bots.onModuleDestroy();
        }
      }
    }
  }
});
