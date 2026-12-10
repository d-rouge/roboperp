import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { BotsService } from "../dist/bots/bots.service.js";
import { botDescription } from "../dist/bots/bot-description.js";
import { privateKeyToAccount } from "viem/accounts";
import { InfoClient } from "@nktkas/hyperliquid";
import { StrategyRegistry, DEFAULT_STRATEGY_ID } from "../dist/strategy/strategy.registry.js";
import { strategyCatalog, emaAtrPullbackMetadata } from "@algo-trading/strategies";

const availableStrategies = [{
  id: DEFAULT_STRATEGY_ID,
  label: "EMA / ATR pullback",
  description: "15-minute EMA trend with 5-minute EMA/ATR entry signals.",
  operationContexts: ["perpetual"],
  parameters: emaAtrPullbackMetadata.parameters,
  descriptorHash: emaAtrPullbackMetadata.descriptorHash,
  packageVersion: emaAtrPullbackMetadata.packageVersion,
  implementationVersion: emaAtrPullbackMetadata.implementationVersion,
  parameterSchemaVersion: emaAtrPullbackMetadata.parameterSchemaVersion,
  stateSchemaVersion: emaAtrPullbackMetadata.stateSchemaVersion,
  compatibility: { compatible: false, issues: [{
    path: "capabilities", code: "instrument_unverified", message: "Venue instrument metadata has not been verified.",
  }] },
}];
const registry = () => new StrategyRegistry({});
const rawModel = (model) => Object.assign(model, {
  collection: { updateOne: model.updateOne.bind(model) },
});
const canonicalFields = (strategy) => ({
  strategyParameters: {
    fastPeriod: strategy.trendFastEma, slowPeriod: strategy.trendSlowEma,
    signalPeriod: strategy.signalEma, atrPeriod: strategy.atrPeriod,
    trendTimeframe: "15m", entryTimeframe: "5m",
  },
  strategyDescriptorHash: emaAtrPullbackMetadata.descriptorHash,
});

const configValues = {
    BOT_NAME: "trendBot",
    BOT_DISPLAY_NAME: "RoboPerp",
    HYPERLIQUID_NETWORK: "mainnet",
    MARKET: "BTC",
    STRATEGY_ID: DEFAULT_STRATEGY_ID,
    PAPER_CAPITAL_USD: 10_000,
    PERPETUAL_LEVERAGE: 1,
    MARKET_MONITOR_ENABLED: false,
    MARKET_MONITOR_INTERVAL_MS: 10_000,
    TREND_FAST_EMA: 20,
    TREND_SLOW_EMA: 50,
    SIGNAL_EMA: 20,
    ATR_PERIOD: 14,
    RISK_PER_TRADE: 0.0025,
    MAX_DAILY_LOSS: 0.01,
    MAX_DAILY_TRADES: 4,
    COOLDOWN_CANDLES: 2,
    STOP_ATR_MULTIPLIER: 1.2,
    TARGET_R_MULTIPLIER: 1.5,
    FEE_BPS: 4.5,
    SLIPPAGE_BPS: 2,
    EXECUTION_MODE: "exchange",
};

test("registers a new bot in perpetual context by default", async () => {
  const calls = [];
  const bots = {
    findById() {
      return { lean: () => ({ exec: async () => null }) };
    },
    async updateOne(...args) {
      calls.push(args);
    },
  };
  const overrides = {};
  const config = {
    getOrThrow: (key) => configValues[key],
    get: () => undefined,
    set: (key, value) => { overrides[key] = value; },
  };
  const service = new BotsService(rawModel(bots), config, registry());

  await service.onModuleInit();

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][0], { _id: "trendBot" });
  assert.equal(calls[0][1].$set.name, "trendBot");
  assert.equal(calls[0][1].$set.displayName, "RoboPerp");
  assert.ok(calls[0][1].$set.lastSeenAt instanceof Date);
  assert.deepEqual(calls[0][1].$set.startedAt, calls[0][1].$set.lastSeenAt);
  assert.deepEqual(calls[0][1].$set.description, botDescription("mainnet", "perpetual"));
  assert.deepEqual(calls[0][1].$set.availableStrategies, availableStrategies);
  assert.deepEqual(calls[0][1].$set.availableStrategies.map(({ id }) => id),
    strategyCatalog.map(({ id }) => id));
  assert.equal(calls[0][1].$set.apiWallet, null);
  assert.equal(botDescription("mainnet").network, "Mainnet");
  assert.equal(botDescription("mainnet", "spot").market, "UBTC/USDC spot");
  assert.equal(botDescription("testnet", "spot").market, "BTC/USDC spot");
  assert.equal(calls[0][1].$set.description.execution, "Hyperliquid orders");
  assert.equal(overrides.MARKET_MONITOR_ENABLED, undefined);
  assert.equal(calls[0][1].$set.strategyEnabled, false);
  assert.equal(calls[0][1].$set.allocationPendingRestart, false);
  assert.deepEqual(calls[0][1].$set.activeStrategyConfiguration, {
    strategyId: DEFAULT_STRATEGY_ID,
    parameters: canonicalFields({ trendFastEma: 20, trendSlowEma: 50, signalEma: 20, atrPeriod: 14 }).strategyParameters,
    descriptorHash: emaAtrPullbackMetadata.descriptorHash,
    implementationVersion: emaAtrPullbackMetadata.implementationVersion,
    parameterSchemaVersion: emaAtrPullbackMetadata.parameterSchemaVersion,
    capturedAt: calls[0][1].$set.startedAt.getTime(),
  });
  assert.deepEqual(calls[0][1].$setOnInsert.settings, {
    market: "BTC",
    operationContext: "perpetual",
    strategyId: DEFAULT_STRATEGY_ID,
    paperCapitalUsd: 10_000,
    leverage: 1,
    marketMonitorEnabled: false,
    marketMonitorIntervalMs: 10_000,
    strategy: { trendFastEma: 20, trendSlowEma: 50, signalEma: 20, atrPeriod: 14 },
    ...canonicalFields({ trendFastEma: 20, trendSlowEma: 50, signalEma: 20, atrPeriod: 14 }),
    risk: { riskPerTrade: 0.0025, maxDailyLoss: 0.01, maxDailyTrades: 4, cooldownCandles: 2 },
    execution: { mode: "exchange", stopAtrMultiplier: 1.2, targetRMultiplier: 1.5, feeBps: 4.5, slippageBps: 2 },
  });
  assert.deepEqual(calls[0][2], { upsert: true });
  await service.onModuleDestroy();

  const restartedService = new BotsService(rawModel(bots), config, registry());
  await restartedService.onModuleInit();
  assert.equal(calls.length, 2);
  assert.ok(calls[1][1].$set.startedAt instanceof Date);
  assert.notStrictEqual(calls[1][1].$set.startedAt, calls[0][1].$set.startedAt);
  await restartedService.onModuleDestroy();
});

test("retains perpetual context when an older bot has no saved settings", async () => {
  const calls = [];
  const bots = {
    findById: () => ({ lean: () => ({ exec: async () => ({ settings: null }) }) }),
    updateOne: async (...args) => { calls.push(args); },
  };
  const service = new BotsService(rawModel(bots), {
    getOrThrow: (key) => configValues[key], get: () => undefined, set: () => {},
  }, registry());
  try {
    await service.onModuleInit();
    assert.equal(calls[0][1].$set.settings.operationContext, "perpetual");
    assert.equal(calls[0][1].$set.settings.strategyId, DEFAULT_STRATEGY_ID);
    assert.deepEqual(calls[1][1].$set.description, botDescription("mainnet"));
  } finally {
    await service.onModuleDestroy();
  }
});

test("loads persisted settings and refreshes exchange fees on restart", async (t) => {
  mock.method(InfoClient.prototype, "userFees", async () => ({ userCrossRate: "0.00035" }));
  t.after(() => mock.restoreAll());
  const settings = {
    market: "BTC",
    paperCapitalUsd: 20_000,
    marketMonitorEnabled: false,
    marketMonitorIntervalMs: 20_000,
    strategy: { trendFastEma: 12, trendSlowEma: 36, signalEma: 15, atrPeriod: 18 },
    risk: { riskPerTrade: 0.005, maxDailyLoss: 0.02, maxDailyTrades: 3, cooldownCandles: 1 },
    execution: { mode: "exchange", stopAtrMultiplier: 2, targetRMultiplier: 3, feeBps: 5, slippageBps: 1 },
  };
  const calls = [];
  const overrides = {};
  const bots = {
    findById: () => ({ lean: () => ({ exec: async () => ({ settings }) }) }),
    updateOne: async (...args) => { calls.push(args); },
  };
  const values = {
      HYPERLIQUID_NETWORK: "testnet",
      HYPERLIQUID_ACCOUNT_ADDRESS: "0xc60A35cfCf13374C588e156e7d52459125Ff5D03",
      HYPERLIQUID_AGENT_ADDRESS: "0x0A778F4ab7546793FE6d7bD4fD321C08B7947664",
      MARKET: "BTC", PAPER_CAPITAL_USD: 10_000, MARKET_MONITOR_ENABLED: true,
      STRATEGY_ID: DEFAULT_STRATEGY_ID,
      BOT_DISPLAY_NAME: "RoboPerp",
      MARKET_MONITOR_INTERVAL_MS: 10_000, TREND_FAST_EMA: 20, TREND_SLOW_EMA: 50,
      SIGNAL_EMA: 20, ATR_PERIOD: 14, RISK_PER_TRADE: 0.0025, MAX_DAILY_LOSS: 0.01,
      MAX_DAILY_TRADES: 4, COOLDOWN_CANDLES: 2, STOP_ATR_MULTIPLIER: 1.2,
      TARGET_R_MULTIPLIER: 1.5, FEE_BPS: 4.5, SLIPPAGE_BPS: 2,
      EXECUTION_MODE: "exchange",
  };
  const config = {
    getOrThrow: (key) => key === "BOT_NAME" ? "trendBot" : values[key],
    set: (key, value) => { overrides[key] = value; },
    get: (key) => values[key],
  };
  const service = new BotsService(rawModel(bots), config, registry());
  await service.onModuleInit();

  assert.equal(overrides.TREND_FAST_EMA, 12);
  assert.equal(overrides.PAPER_CAPITAL_USD, 20_000);
  assert.equal(overrides.MARKET_MONITOR_INTERVAL_MS, 20_000);
  assert.equal(overrides.FEE_BPS, 3.5);
  assert.deepEqual(calls[0][1].$set, {
    "settings.execution.feeBps": 3.5,
    "settings.operationContext": "perpetual",
    "settings.strategyId": DEFAULT_STRATEGY_ID,
    "settings.strategyParameters": canonicalFields(settings.strategy).strategyParameters,
    "settings.strategyDescriptorHash": emaAtrPullbackMetadata.descriptorHash,
    "settings.leverage": 1,
  });
  assert.equal(calls[1][1].$set.settings, undefined);
  assert.deepEqual(calls[1][1].$set.description, botDescription("testnet"));
  assert.equal(calls[1][1].$set.apiWallet.status, "missing_key");
  assert.equal(calls[1][1].$setOnInsert, undefined);
  await service.onModuleDestroy();
});

test("registers only public testnet wallet metadata when the agent key matches", async (t) => {
  mock.method(InfoClient.prototype, "userFees", async () => ({
    userCrossRate: "0.00035", userSpotCrossRate: "0.0007",
  }));
  t.after(() => mock.restoreAll());
  const key = `0x${"1".padStart(64, "0")}`;
  const agentAddress = privateKeyToAccount(key).address;
  const values = {
    ...configValues,
    HYPERLIQUID_NETWORK: "testnet",
    HYPERLIQUID_ACCOUNT_ADDRESS: "0xc60A35cfCf13374C588e156e7d52459125Ff5D03",
    HYPERLIQUID_AGENT_ADDRESS: agentAddress,
    HYPERLIQUID_AGENT_PRIVATE_KEY: key,
  };
  const writes = [];
  const bots = {
    findById: () => ({ lean: () => ({ exec: async () => null }) }),
    updateOne: async (...args) => { writes.push(args); },
  };
  const config = { getOrThrow: (name) => values[name], get: (name) => values[name], set: () => {} };
  const service = new BotsService(rawModel(bots), config, registry());
  await service.onModuleInit();
  const wallet = writes[0][1].$set.apiWallet;
  assert.deepEqual(wallet, {
    accountAddress: values.HYPERLIQUID_ACCOUNT_ADDRESS,
    agentAddress,
    status: "configured",
  });
  assert.equal(JSON.stringify(writes).includes(key), false);
  assert.equal(writes[0][1].$setOnInsert.settings.operationContext, "perpetual");
  assert.equal(writes[0][1].$setOnInsert.settings.execution.feeBps, 3.5);
  await service.onModuleDestroy();

  const missing = new BotsService(rawModel(bots), {
    ...config, get: (name) => name === "HYPERLIQUID_AGENT_PRIVATE_KEY" ? undefined : values[name],
  }, registry());
  await missing.onModuleInit();
  assert.equal(writes[1][1].$set.apiWallet.status, "missing_key");
  await missing.onModuleDestroy();

  const mismatched = new BotsService(rawModel(bots), {
    ...config,
    get: (name) => name === "HYPERLIQUID_AGENT_ADDRESS"
      ? values.HYPERLIQUID_ACCOUNT_ADDRESS : values[name],
  }, registry());
  await assert.rejects(mismatched.onModuleInit(), /does not match/);
  assert.equal(writes.length, 2);
});

test("fails startup rather than using a stale fee when account fees are unavailable", async (t) => {
  mock.method(InfoClient.prototype, "userFees", async () => { throw new Error("fee API unavailable"); });
  t.after(() => mock.restoreAll());
  const values = {
    ...configValues,
    HYPERLIQUID_NETWORK: "testnet",
    HYPERLIQUID_ACCOUNT_ADDRESS: "0xc60A35cfCf13374C588e156e7d52459125Ff5D03",
    HYPERLIQUID_AGENT_ADDRESS: "0x0A778F4ab7546793FE6d7bD4fD321C08B7947664",
    MARKET_DATA_TIMEOUT_MS: 10000,
  };
  const writes = [];
  const bots = {
    findById: () => ({ lean: () => ({ exec: async () => null }) }),
    updateOne: async (...args) => { writes.push(args); },
  };
  const service = new BotsService(rawModel(bots), {
    getOrThrow: (key) => values[key],
    get: (key) => values[key],
    set: () => {},
  }, registry());
  await assert.rejects(service.onModuleInit(), /fee API unavailable/);
  assert.equal(writes.length, 0);
});

test("loads spot fees and keeps the perpetual market monitor disabled in spot context", async (t) => {
  mock.method(InfoClient.prototype, "userFees", async () => ({
    userSpotCrossRate: "0.0007", userCrossRate: "0.00045",
  }));
  t.after(() => mock.restoreAll());
  const settings = {
    market: "BTC", operationContext: "spot", paperCapitalUsd: 419.96, leverage: 1,
    marketMonitorEnabled: true, marketMonitorIntervalMs: 10000,
    strategy: { trendFastEma: 20, trendSlowEma: 50, signalEma: 20, atrPeriod: 14 },
    risk: { riskPerTrade: 0.0025, maxDailyLoss: 0.01, maxDailyTrades: 4, cooldownCandles: 2 },
    execution: { mode: "exchange", stopAtrMultiplier: 1.2, targetRMultiplier: 1.5, feeBps: 4.5, slippageBps: 2 },
  };
  const writes = [];
  const bots = {
    findById: () => ({ lean: () => ({ exec: async () => ({ settings }) }) }),
    updateOne: async (...args) => { writes.push(args); },
  };
  const overrides = {};
  const config = {
    getOrThrow: (key) => ({
      ...configValues, HYPERLIQUID_NETWORK: "testnet",
      HYPERLIQUID_ACCOUNT_ADDRESS: "0xc60A35cfCf13374C588e156e7d52459125Ff5D03",
      HYPERLIQUID_AGENT_ADDRESS: "0x0A778F4ab7546793FE6d7bD4fD321C08B7947664",
    })[key],
    get: (key) => ({
      HYPERLIQUID_NETWORK: "testnet",
      HYPERLIQUID_ACCOUNT_ADDRESS: "0xc60A35cfCf13374C588e156e7d52459125Ff5D03",
      HYPERLIQUID_AGENT_ADDRESS: "0x0A778F4ab7546793FE6d7bD4fD321C08B7947664",
    })[key],
    set: (key, value) => { overrides[key] = value; },
  };
  const service = new BotsService(rawModel(bots), config, registry());
  try {
    await service.onModuleInit();
    assert.equal(overrides.FEE_BPS, 7);
    assert.equal(overrides.MARKET_MONITOR_ENABLED, false);
    assert.deepEqual(writes[0][1].$set, {
      "settings.execution.feeBps": 7,
      "settings.strategyId": DEFAULT_STRATEGY_ID,
      "settings.strategyParameters": canonicalFields(settings.strategy).strategyParameters,
      "settings.strategyDescriptorHash": emaAtrPullbackMetadata.descriptorHash,
    });
    assert.equal(writes[1][1].$set.description.execution, "Spot market observation only");
  } finally {
    await service.onModuleDestroy();
  }
});

test("preserves saved strategy and settings while resetting pause on restart", async () => {
  const settings = {
    market: "BTC", operationContext: "perpetual", strategyId: DEFAULT_STRATEGY_ID,
    paperCapitalUsd: 15_000, leverage: 1, marketMonitorEnabled: false, marketMonitorIntervalMs: 10_000,
    strategy: { trendFastEma: 12, trendSlowEma: 36, signalEma: 15, atrPeriod: 18 },
    risk: { riskPerTrade: 0.005, maxDailyLoss: 0.02, maxDailyTrades: 3, cooldownCandles: 1 },
    execution: { mode: "exchange", stopAtrMultiplier: 2, targetRMultiplier: 3, feeBps: 5, slippageBps: 1 },
  };
  const writes = [];
  const bots = {
    findById: () => ({ lean: () => ({ exec: async () => ({ settings }) }) }),
    updateOne: async (...args) => { writes.push(args); },
  };
  const selected = registry();
  const service = new BotsService(rawModel(bots), {
    getOrThrow: (key) => configValues[key], get: () => undefined, set: () => {},
  }, selected);
  try {
    await service.onModuleInit();
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[0][1].$set, {
      "settings.strategyParameters": canonicalFields(settings.strategy).strategyParameters,
      "settings.strategyDescriptorHash": emaAtrPullbackMetadata.descriptorHash,
    });
    assert.equal(writes[1][1].$set.strategyEnabled, false);
    assert.deepEqual(writes[1][1].$set.availableStrategies, availableStrategies);
    assert.equal(writes[1][1].$set.settings, undefined);
    assert.equal(writes[1][1].$setOnInsert, undefined);
    assert.ok(selected.active);
  } finally {
    await service.onModuleDestroy();
  }
});

test("rejects unknown saved strategy IDs before changing the bot record", async () => {
  const settings = { strategyId: "unregistered-strategy", operationContext: "perpetual" };
  const writes = [];
  const bots = {
    findById: () => ({ lean: () => ({ exec: async () => ({ settings }) }) }),
    updateOne: async (...args) => { writes.push(args); },
  };
  const service = new BotsService(rawModel(bots), {
    getOrThrow: (key) => configValues[key], set: () => {},
  }, registry());
  await assert.rejects(service.onModuleInit(), /Unknown saved strategy ID: unregistered-strategy/);
  assert.equal(writes.length, 0);
});
