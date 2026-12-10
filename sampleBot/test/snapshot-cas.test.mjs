import assert from "node:assert/strict";
import { test } from "node:test";
import mongoose from "mongoose";
import { ConfigService } from "@nestjs/config";
import { BotSchema } from "../dist/bots/bot.schema.js";
import { BotsService } from "../dist/bots/bots.service.js";
import { CONFIG_SCHEMA } from "../dist/config.schema.js";
import { StrategyRegistry } from "../dist/strategy/strategy.registry.js";
import { canonicalStrategySettings } from "../dist/strategy/strategy-configuration.js";
import { StrategyInitializationService } from "../dist/strategy/strategy-initialization.service.js";
import { HyperliquidMarketDataAdapter } from "../dist/market-data/hyperliquid-market-data.adapter.js";
import { emaAtrPullbackMetadata } from "@algo-trading/strategies";

function fixture() {
  const isolated = new mongoose.Mongoose();
  isolated.set("autoCreate", false);
  isolated.set("autoIndex", false);
  const model = isolated.model("SnapshotCasBot", BotSchema, "bots");
  // This order reproduces an older BSON document, not the current schema order.
  const settings = {
    market: "BTC", paperCapitalUsd: 419.96, marketMonitorEnabled: true, marketMonitorIntervalMs: 10000,
    strategy: { trendFastEma: 20, trendSlowEma: 50, signalEma: 20, atrPeriod: 14 },
    risk: { riskPerTrade: 0.0025, maxDailyLoss: 0.01, maxDailyTrades: 4, cooldownCandles: 2 },
    execution: { mode: "exchange", stopAtrMultiplier: 1.2, targetRMultiplier: 1.5, feeBps: 4.5, slippageBps: 2 },
    operationContext: "perpetual", strategyId: "ema-atr-pullback",
  };
  const record = {
    _id: "sampleBot", settings, strategyEnabled: false, network: "mainnet", startedAt: new Date(1800000000000),
  };
  const calls = [];
  model.findById = () => ({ lean: () => ({ exec: async () => structuredClone(record) }) });
  model.collection.updateOne = async (filter, update) => {
    calls.push({ filter, update });
    if (filter.settings) {
      assert.equal(JSON.stringify(filter.settings), JSON.stringify(record.settings),
        "CAS must preserve exact original BSON key order without schema casting");
    }
    return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
  };
  const { value, error } = CONFIG_SCHEMA.validate({ MONGODB_URI: "mongodb://localhost:27017/not-used" });
  assert.ifError(error);
  const config = new ConfigService(value);
  const registry = new StrategyRegistry({});
  return { model, record, calls, config, registry };
}

test("startup migration bypasses Mongoose's key-reordering embedded-document cast", async () => {
  const f = fixture();
  const original = structuredClone(f.record.settings);
  const cast = f.model.findOne({ _id: "sampleBot", settings: structuredClone(original) }).cast(f.model);
  assert.notEqual(JSON.stringify(cast.settings.toObject()), JSON.stringify(original),
    "The fixture must reproduce the real Mongoose CAS mismatch");
  const service = new BotsService(f.model, f.config, f.registry);
  try {
    await service.onModuleInit();
    assert.equal(f.calls.length, 2);
    assert.equal(JSON.stringify(f.calls[0].filter.settings), JSON.stringify(original));
    assert.deepEqual(Object.keys(f.calls[0].update.$set).sort(), [
      "settings.leverage",
      "settings.strategyDescriptorHash", "settings.strategyParameters",
    ]);
    assert.deepEqual(f.record.settings, original);
  } finally {
    await service.onModuleDestroy();
  }
});

test("capability and simulation persistence preserve complete snapshot guards without casting", async (t) => {
  const f = fixture();
  f.record.settings = canonicalStrategySettings(f.record.settings, emaAtrPullbackMetadata.descriptorHash, true);
  const instrument = {
    id: "hyperliquid:mainnet:perpetual:BTC", venue: "hyperliquid", network: "mainnet", symbol: "BTC",
    product: "perpetual", payoff: "linear", baseCurrency: "BTC", quoteCurrency: "USDC",
    settlementCurrency: "USDC", quantityUnit: "base", contractMultiplier: "1",
  };
  t.mock.method(HyperliquidMarketDataAdapter.prototype, "getVerifiedInstrument", async () => instrument);
  t.mock.method(HyperliquidMarketDataAdapter.prototype, "getClosedCandles", async () => {
    throw new Error("Read-only fixture has no exchange history");
  });
  const service = new StrategyInitializationService(f.model, f.config, f.registry, {
    async readSimulationSnapshot() { return { revision: 0, observedAt: Date.now(), position: null, pending: [] }; },
  });
  await service.onModuleInit();
  const report = await service.simulate("sampleBot");
  assert.equal(report.status, "blocked");
  assert.equal(f.calls.length, 2);
  for (const { filter } of f.calls) {
    assert.equal(JSON.stringify(filter.settings), JSON.stringify(f.record.settings));
    assert.deepEqual(filter.startedAt, f.record.startedAt);
  }
  assert.equal(f.calls[1].filter.strategyEnabled, false);
  assert.equal(f.calls[1].filter.network, "mainnet");
  assert.deepEqual(Object.keys(f.calls[1].update.$set), ["strategyInitialization"]);
});
