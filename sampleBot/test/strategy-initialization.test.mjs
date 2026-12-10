import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { ConfigService } from "@nestjs/config";
import { InfoClient } from "@nktkas/hyperliquid";
import { canonicalParameterHash, emaAtrPullbackDefinition, emaAtrPullbackMetadata } from "@algo-trading/strategies";
import { StrategyRegistry } from "../dist/strategy/strategy.registry.js";
import { StrategyInitializationService } from "../dist/strategy/strategy-initialization.service.js";
import { canonicalStrategySettings, strategySettingsHash } from "../dist/strategy/strategy-configuration.js";
import { PaperExecutionService } from "../dist/paper-execution/paper-execution.service.js";
import { CandleHistoryService } from "../dist/market-data/candle-history.service.js";
import { memoryCandleCache } from "./candle-cache-fixture.mjs";

const hash = emaAtrPullbackMetadata.descriptorHash;
const now = 1_800_000_060_000;
const legacy = () => ({
  strategyId: "ema-atr-pullback", market: "BTC", operationContext: "perpetual",
  paperCapitalUsd: 10000, marketMonitorEnabled: false, marketMonitorIntervalMs: 10000,
  strategy: { trendFastEma: 20, trendSlowEma: 50, signalEma: 20, atrPeriod: 14 },
  risk: { riskPerTrade: 0.0025, maxDailyLoss: 0.01, maxDailyTrades: 4, cooldownCandles: 2 },
  execution: { mode: "exchange", stopAtrMultiplier: 1.2, targetRMultiplier: 1.5, feeBps: 4.5, slippageBps: 2 },
});

function fixture(t, transform = (bars) => bars) {
  let clock = now;
  t.mock.method(Date, "now", () => clock);
  const config = new ConfigService({
    BOT_NAME: "simulationBot", HYPERLIQUID_NETWORK: "testnet", MARKET_DATA_TIMEOUT_MS: 10000,
    MARKET: "BTC", PAPER_CAPITAL_USD: 10000, EXECUTION_MODE: "exchange",
  });
  const record = {
    _id: "simulationBot", name: "simulationBot", network: "testnet", strategyEnabled: false,
    startedAt: new Date(now - 1000), settings: canonicalStrategySettings(legacy(), hash, true),
    activeStrategyConfiguration: { strategyId: "ema-atr-pullback", parameters: { fastPeriod: 12 } },
  };
  const writes = [];
  const model = {
    findById: () => ({ lean: () => ({ exec: async () => structuredClone(record) }) }),
    async updateOne(filter, update) {
      writes.push({ filter: structuredClone(filter), update: structuredClone(update) });
      const matches = Object.entries(filter).every(([key, value]) => isDeepStrictEqual(record[key], value));
      if (matches) Object.assign(record, structuredClone(update.$set));
      return { matchedCount: matches ? 1 : 0 };
    },
  };
  model.collection = { updateOne: model.updateOne.bind(model) };
  const requests = [];
  let reads = 0;
  const journal = {
    async list() { reads++; return []; },
    async append() { assert.fail("Simulation must never mutate the journal"); },
  };
  const execution = new PaperExecutionService(journal,
    { evaluate: () => assert.fail("Simulation must never evaluate executable risk") },
    config, { entryBlockReason: () => assert.fail("Simulation must never execute orders") });
  const registry = new StrategyRegistry({});
  const cache = memoryCandleCache();
  const history = new CandleHistoryService(undefined, cache, config);
  const service = new StrategyInitializationService(model, config, registry, execution, history);
  t.mock.method(InfoClient.prototype, "meta", async () => ({
    collateralToken: 0, universe: [{ name: "BTC", szDecimals: 5 }, { name: "ETH", szDecimals: 4 }],
  }));
  t.mock.method(InfoClient.prototype, "candleSnapshot", async (request) => {
    requests.push(request);
    const duration = request.interval === "15m" ? 900000 : 300000;
    const count = (request.endTime + 1 - request.startTime) / duration;
    const bars = Array.from({ length: count }, (_, index) => ({
      t: request.startTime + index * duration, T: request.startTime + (index + 1) * duration - 1,
      s: request.coin, i: request.interval, o: "100", h: "103", l: "99", c: "102", v: "10", n: 2,
    }));
    clock += 1000;
    return transform(bars, request, record, () => { clock += 900000; });
  });
  for (const method of ["open", "close"]) t.mock.method(execution, method, () => assert.fail("No paper order methods"));
  return { service, registry, record, writes, requests, journal, execution, cache, reads: () => reads };
}

test("explicitly migrates legacy parameters without mutating saved settings", () => {
  const settings = legacy();
  const before = structuredClone(settings);
  const result = canonicalStrategySettings(settings, hash, true);
  assert.deepEqual(settings, before);
  assert.deepEqual(result.strategyParameters, {
    fastPeriod: 20, slowPeriod: 50, signalPeriod: 20, atrPeriod: 14,
    trendTimeframe: "15m", entryTimeframe: "5m",
  });
  assert.equal(result.strategyDescriptorHash, hash);
  assert.throws(() => canonicalStrategySettings(settings, hash), /startup migration/);
  result.strategy.fastEma = 1;
  assert.deepEqual(settings, before);
});

test("rejects unknown strategies, hashes, invalid schemas and mismatched mirrors", () => {
  const settings = canonicalStrategySettings(legacy(), hash, true);
  for (const invalid of [
    { ...settings, strategyId: "unknown" },
    { ...settings, strategyDescriptorHash: "obsolete-hash" },
    { ...settings, strategyDescriptorHash: undefined },
    { ...settings, strategyParameters: undefined },
    { ...settings, strategyParameters: { ...settings.strategyParameters, fastPeriod: 21 } },
    { ...settings, strategyParameters: { ...settings.strategyParameters, fastPeriod: "20" } },
    { ...settings, strategyParameters: { ...settings.strategyParameters, fastPeriod: 50 } },
    { ...settings, strategyParameters: { ...settings.strategyParameters, unsupported: true } },
  ]) assert.throws(() => canonicalStrategySettings(invalid, hash, true));
  assert.deepEqual(canonicalStrategySettings(settings, hash), settings);
});

test("fingerprints all desired settings independently of object key order", () => {
  const settings = canonicalStrategySettings(legacy(), hash, true);
  const reordered = Object.fromEntries(Object.entries(settings).reverse());
  reordered.risk = Object.fromEntries(Object.entries(settings.risk).reverse());
  assert.equal(strategySettingsHash(settings), strategySettingsHash(reordered));
  const changed = structuredClone(settings);
  changed.risk.riskPerTrade = 0.005;
  assert.notEqual(strategySettingsHash(settings), strategySettingsHash(changed));
  assert.throws(() => strategySettingsHash({ ...settings, paperCapitalUsd: NaN }), /finite plain JSON/);
});

test("simulates baseline closed history read-only with real post-fetch observations", async (t) => {
  const f = fixture(t);
  const before = structuredClone(f.record);
  const report = await f.service.simulate("simulationBot");
  assert.equal(report.status, "ready");
  assert.equal(report.mode, "simulation");
  assert.equal(report.ordersSubmitted, 0);
  assert.equal(report.decision, undefined);
  assert.equal(report.network, "testnet");
  assert.equal(report.market, "BTC");
  assert.deepEqual(report.streams.map((s) => [s.id, s.requiredBars, s.receivedBars]),
    [["trend", 200, 200], ["entry", 120, 120]]);
  assert.ok(report.parametersHash);
  assert.equal(report.descriptorHash, hash);
  assert.equal(report.settingsHash, strategySettingsHash(before.settings));
  assert.equal(report.asOf, now + 2000);
  assert.equal(f.reads(), 2);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(Object.keys(f.writes[0].update.$set), ["strategyInitialization"]);
  assert.deepEqual(f.record.settings, before.settings);
  assert.deepEqual(f.record.activeStrategyConfiguration, before.activeStrategyConfiguration);
  assert.equal(f.record.strategyEnabled, false);
  assert.ok(report.nextEligibleCloseTime > report.streams[1].lastCloseTime);
  assert.ok(JSON.stringify(report).length < 20000);
  const setup = emaAtrPullbackDefinition.init({
    instanceId: "simulationBot:initialization-simulation",
    parameters: f.record.settings.strategyParameters,
    instrument: {
      id: "hyperliquid:testnet:perpetual:BTC", venue: "hyperliquid", network: "testnet",
      symbol: "BTC", product: "perpetual", payoff: "linear", baseCurrency: "BTC",
      quoteCurrency: "USDC", settlementCurrency: "USDC", quantityUnit: "base", contractMultiplier: "1",
    },
  });
  assert.equal(setup.ok, true);
  assert.deepEqual(report.state.binding, setup.value.binding);
  assert.deepEqual(JSON.parse(JSON.stringify(report.state)), report.state);
  const state = report.state.data;
  assert.equal(state.latestTrendCandle.observedAt, now + 1000);
  assert.equal(state.latestEntryCandle.observedAt, now + 2000);
  assert.equal(state.latestEntryCandle.closeTime % 300000, 0);
  report.state.data.latestEntryCandle.close = 1;
  assert.equal(f.record.strategyInitialization.state.data.latestEntryCandle.close, 102);
});

test("fetches freshly saved desired settings independently of active configuration", async (t) => {
  const f = fixture(t);
  f.record.settings.market = "ETH";
  f.record.settings.strategyParameters.fastPeriod = 12;
  f.record.settings.strategy.trendFastEma = 12;
  const report = await f.service.simulate("simulationBot");
  assert.equal(report.status, "ready");
  assert.equal(report.market, "ETH");
  assert.ok(f.requests.every((request) => request.coin === "ETH"));
  assert.equal(report.state.binding.instrumentId, "hyperliquid:testnet:perpetual:ETH");
});

test("repeated simulations reuse persisted history without activating state or refreshing old observations", async (t) => {
  const f = fixture(t);
  const first = await f.service.simulate("simulationBot");
  const originalObservation = [...f.cache.documents.values()][0].sourceObservedAt;
  const second = await f.service.simulate("simulationBot");
  assert.equal(first.status, "ready");
  assert.equal(second.status, "ready");
  assert.equal(f.cache.documents.size, 320);
  assert.equal([...f.cache.documents.values()][0].sourceObservedAt, originalObservation);
  assert.deepEqual(f.requests.map((request) => (request.endTime + 1 - request.startTime)
    / (request.interval === "15m" ? 900000 : 300000)), [200, 120, 2, 2]);
  assert.equal(second.ordersSubmitted, 0);
  assert.equal(f.record.strategyEnabled, false);
  assert.deepEqual(f.record.activeStrategyConfiguration.parameters, { fastPeriod: 12 });
});

test("rejects another bot identity and a running strategy before market or journal reads", async (t) => {
  const f = fixture(t);
  await assert.rejects(f.service.simulate("anotherBot"), /does not own/);
  f.record.strategyEnabled = true;
  await assert.rejects(f.service.simulate("simulationBot"), /Stop the strategy/);
  assert.equal(f.requests.length, 0);
  assert.equal(f.reads(), 0);
  assert.equal(f.writes.length, 0);
});

test("blocks descriptor mismatch without silently replacing parameters or reading history", async (t) => {
  const f = fixture(t);
  f.record.settings.strategyDescriptorHash = "outdated";
  const report = await f.service.simulate("simulationBot");
  assert.equal(report.status, "blocked");
  assert.match(report.issues[0].message, /descriptor hash/);
  assert.equal(f.requests.length, 0);
  assert.equal(f.reads(), 0);
  assert.equal(f.record.settings.strategyDescriptorHash, "outdated");
});

test("binds exchange failures to validated desired parameter and settings hashes", async (t) => {
  const f = fixture(t);
  t.mock.method(InfoClient.prototype, "meta", async () => { throw new Error("Exchange metadata unavailable"); });
  const report = await f.service.simulate("simulationBot");
  assert.equal(report.status, "blocked");
  assert.match(report.issues[0].message, /Hyperliquid request failed \(perpetual metadata\)/);
  assert.equal(report.parametersHash, canonicalParameterHash(f.record.settings.strategyParameters));
  assert.equal(report.settingsHash, strategySettingsHash(f.record.settings));
  assert.equal(report.descriptorHash, hash);
  assert.equal(f.requests.length, 0);
});

for (const [name, transform, pattern] of [
  ["insufficient", (bars) => bars.slice(1), /Incomplete/],
  ["gappy", (bars) => bars.map((bar, i) => i === 1 ? { ...bar, t: bar.t + 300000 } : bar), /Discontinuous/],
  ["duplicate", (bars) => bars.map((bar, i) => i === 1 ? bars[0] : bar), /Discontinuous/],
  ["out of order", (bars) => bars.reverse(), /Discontinuous/],
  ["invalid OHLC", (bars) => bars.map((bar, i) => i === 1 ? { ...bar, h: "1" } : bar), /OHLC/],
  ["future", (bars) => bars.map((bar) => ({ ...bar, t: bar.t + 900000, T: bar.T + 900000 })), /Discontinuous/],
]) {
  test(`blocks ${name} history without fabricated bars or candidate state`, async (t) => {
    const f = fixture(t, transform);
    const report = await f.service.simulate("simulationBot");
    assert.equal(report.status, "blocked");
    assert.match(report.issues[0].message, pattern);
    assert.equal(report.state, undefined);
    assert.equal(report.ordersSubmitted, 0);
    if (name === "insufficient") {
      assert.equal(report.streams[0].receivedBars, 199);
      assert.deepEqual(report.missing, [{ streamId: "trend", requiredBars: 200, receivedBars: 199 }]);
    }
  });
}

test("blocks history becoming stale while the real network fetch completes", async (t) => {
  const f = fixture(t, (bars, _request, _record, advance) => { advance(); return bars; });
  const report = await f.service.simulate("simulationBot");
  assert.equal(report.status, "blocked");
  assert.ok(report.issues.some((issue) => issue.code === "missing_latest_boundary"));
  assert.equal(report.state, undefined);
});

test("does not overwrite newer desired settings or a resumed strategy", async (t) => {
  for (const mutate of [
    (record) => { record.settings.strategy.trendFastEma = 21; },
    (record) => { record.strategyEnabled = true; },
    (record) => { record.startedAt = new Date(now + 1); },
  ]) {
    const f = fixture(t, (bars, _request, record) => { mutate(record); return bars; });
    await assert.rejects(f.service.simulate("simulationBot"), /not saved/);
    assert.equal(f.record.strategyInitialization, undefined);
  }
});

test("blocks an authoritative open position or execution revision change", async (t) => {
  const f = fixture(t);
  t.mock.method(f.execution, "readSimulationSnapshot", async () => ({
    revision: 1, observedAt: now, position: { tradeId: "open" }, pending: [],
  }));
  let report = await f.service.simulate("simulationBot");
  assert.equal(report.status, "blocked");
  assert.match(report.issues[0].message, /exchange position/);
  assert.equal(f.requests.length, 0);
  let revision = 0;
  t.mock.method(f.execution, "readSimulationSnapshot", async () => ({
    revision: revision++, observedAt: now, position: null, pending: [],
  }));
  report = await f.service.simulate("simulationBot");
  assert.equal(report.status, "blocked");
  assert.match(report.issues[0].message, /execution state changed/i);
  assert.equal(report.state, undefined);
});

test("fails closed when the authoritative journal cannot be read or validated", async (t) => {
  const f = fixture(t);
  t.mock.method(f.journal, "list", async () => { throw new Error("Database unavailable"); });
  const report = await f.service.simulate("simulationBot");
  assert.equal(report.status, "blocked");
  assert.match(report.issues[0].message, /authoritative execution journal/);
  assert.equal(f.requests.length, 0);
  assert.equal(report.state, undefined);
});

test("publishes verified capabilities and installed schemas without mutating descriptor snapshots", async (t) => {
  const f = fixture(t);
  await f.service.onModuleInit();
  assert.deepEqual(Object.keys(f.record.capabilities), [
    "instrument", "executionMode", "economicModel", "allowedDirections", "candleStreams",
    "fundingHistory", "strategyExits", "protection",
  ]);
  assert.equal(f.record.capabilities.instrument.network, "testnet");
  assert.equal(f.record.capabilities.instrument.settlementCurrency, "USDC");
  const catalog = await f.service.catalog("simulationBot");
  assert.equal(catalog.availableStrategies[0].compatibility.compatible, true);
  assert.equal(catalog.availableStrategies[0].descriptorHash, hash);
  catalog.availableStrategies[0].parameters.schema.properties.fastPeriod.minimum = 999;
  assert.equal(f.registry.availableStrategies[0].parameters.schema.properties.fastPeriod.minimum, 2);
});

test("leaves incompatible strategies visible with explicit verification issues", async (t) => {
  const f = fixture(t);
  t.mock.method(InfoClient.prototype, "meta", async () => ({ universe: [] }));
  await f.service.onModuleInit();
  assert.equal(f.record.capabilities.instrument, null);
  assert.equal(f.record.availableStrategies[0].compatibility.compatible, false);
  assert.equal(f.registry.compatibilityBlockReason, "instrument_unverified");
  assert.match(f.record.availableStrategies[0].compatibility.issues[0].message, /unavailable/);
});
