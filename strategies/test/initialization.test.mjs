import assert from "node:assert/strict";
import { test } from "node:test";
import { emaAtrPullbackDefinition as definition, EmaAtrPullback, emaAtrDefaults } from "../dist/index.js";

const asOf = 1_800_000_000_000;
const instrument = Object.freeze({
  id: "hyperliquid:testnet:perpetual:BTC", venue: "hyperliquid", network: "testnet",
  symbol: "BTC", product: "perpetual", payoff: "linear", baseCurrency: "BTC",
  quoteCurrency: "USDC", settlementCurrency: "USDC", quantityUnit: "base", contractMultiplier: "1",
});
const context = { asOf, execution: { revision: 0, observedAt: asOf, position: null, pending: [] } };
const initialize = (parameters = {}, selectedInstrument = instrument) =>
  definition.init({ instanceId: "test-instance", parameters, instrument: selectedInstrument });
const series = (length, duration, streamId, cutoff = asOf) => Array.from({ length }, (_, index) => {
  const close = 100 + index * 0.1;
  const openTime = Math.floor(cutoff / duration) * duration - (length - index) * duration;
  return { instrumentId: instrument.id, streamId, openTime, closeTime: openTime + duration,
    observedAt: openTime + duration, revision: `r${index}`, open: close, high: close + 1, low: close - 1, close };
});
const history = () => ({ trend: series(200, 900_000, "trend"), entry: series(120, 300_000, "entry") });
const input = () => ({ setup: initialize().value, history: history(), context: structuredClone(context) });
const freeze = (object) => {
  if (object && typeof object === "object") { Object.values(object).forEach(freeze); Object.freeze(object); }
  return object;
};

test("init binds identity, canonical defaults, versions and baseline requirements", () => {
  const { value: setup, ok } = initialize();
  assert.equal(ok, true);
  assert.equal(setup.binding.strategyId, "ema-atr-pullback");
  assert.equal(setup.binding.instanceId, "test-instance");
  assert.equal(setup.binding.instrumentId, instrument.id);
  assert.equal(setup.binding.parameterSchemaVersion, 1);
  assert.equal(setup.binding.stateSchemaVersion, 1);
  assert.equal(setup.binding.implementationVersion, definition.metadata.implementationVersion);
  assert.deepEqual(setup.requirements.streams.map((s) => [s.id, s.timeframe, s.minimumBars, s.warmupBars]),
    [["trend", "15m", 50, 200], ["entry", "5m", 21, 120]]);
  assert.ok(setup.requirements.streams.every((s) => s.seedPolicyId.includes("baseline-200-120")));
  assert.deepEqual(setup.requirements.directions, ["long", "short"]);
  assert.equal(setup.requirements.triggerStreamId, "entry");
  assert.equal(setup.requirements.requiresFunding, false);
  assert.equal(setup.requirements.calendar, "24x7");
  assert.equal(setup.binding.parametersHash, initialize(setup.parameters).value.binding.parametersHash);
  assert.notEqual(setup.instrument, instrument);
  const max = initialize({ fastPeriod: 49, slowPeriod: 200, signalPeriod: 100, atrPeriod: 100 }).value;
  assert.deepEqual(max.requirements.streams.map((s) => [s.minimumBars, s.warmupBars]), [[200, 200], [101, 120]]);
  assert.notEqual(max.binding.parametersHash, setup.binding.parametersHash);
});

test("init rejects incompatible economics and accepts explicit mainnet and base identities", () => {
  for (const fields of [
    { product: "spot", payoff: "spot" }, { payoff: "inverse" }, { quantityUnit: "contracts" },
    { contractMultiplier: "0.01" }, { contractMultiplier: "1.0" }, { settlementCurrency: "BTC" },
    { quoteCurrency: "USDT" }, { network: "unknown" }, { id: "" }, { symbol: "" },
  ]) {
    assert.equal(initialize({}, { ...instrument, ...fields }).ok, false, JSON.stringify(fields));
  }
  assert.equal(initialize({}, { ...instrument, network: "mainnet", id: "hyperliquid:mainnet:perpetual:ETH",
    symbol: "ETH", baseCurrency: "ETH" }).ok, true);
  assert.equal(definition.init({ instanceId: "", parameters: {}, instrument }).ok, false);
  assert.equal(initialize({ slowPeriod: 20 }).ok, false);
  assert.equal(initialize(null).ok, false);
});

test("baseline warmup matches legacy seeds exactly without an executable decision", () => {
  const snapshot = input();
  snapshot.history.entry.at(-2).low = 100;
  snapshot.history.entry.at(-1).close = snapshot.history.entry.at(-2).high + 1;
  snapshot.history.entry.at(-1).high = snapshot.history.entry.at(-1).close + 1;
  const old = new EmaAtrPullback(emaAtrDefaults, "BTC").analyze(snapshot.history.trend, snapshot.history.entry, asOf);
  assert.equal(old.reason, "signal");
  const result = definition.warmup(freeze(snapshot));
  assert.equal(result.status, "ready");
  const data = result.nextState.data;
  assert.deepEqual([data.trendFastEma.value, data.trendSlowEma.value, data.signalEma.value,
    data.previousSignalEma, data.atr.value],
  [old.trendFastEma, old.trendSlowEma, old.signalEma, old.previousSignalEma, old.atr]);
  assert.deepEqual(Object.keys(result).sort(), ["nextState", "status"]);
  assert.equal(JSON.stringify(result).includes('"decision"'), false);
  assert.equal(JSON.stringify(result).includes('"intention"'), false);
  assert.equal(JSON.stringify(result).includes('"signal":'), false);
  assert.deepEqual(Object.keys(definition).sort(), ["init", "metadata", "validateParameters", "warmup"]);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  assert.deepEqual(result, definition.warmup(snapshot));
  assert.deepEqual(result.nextState.watermarks.entry, {
    openTime: asOf - 300_000, closeTime: asOf, revision: "r119",
  });
  assert.notEqual(data.latestEntryCandle, snapshot.history.entry.at(-1));
  assert.notEqual(result.nextState.binding, snapshot.setup.binding);
});

test("insufficient snapshots remain warming even once indicators meet their minimum periods", () => {
  for (const [trendBars, entryBars] of [[0, 0], [1, 1], [19, 13], [50, 21], [199, 120], [200, 119]]) {
    const snapshot = input();
    snapshot.history = { trend: series(trendBars, 900_000, "trend"), entry: series(entryBars, 300_000, "entry") };
    const result = definition.warmup(snapshot);
    assert.equal(result.status, "warming_up");
    assert.equal(result.nextState.phase, "warming_up");
    assert.deepEqual(result.missing,
      [["trend", trendBars, 200], ["entry", entryBars, 120]].filter(([, got, required]) => got < required)
        .map(([streamId, receivedBars, requiredBars]) => ({ streamId, receivedBars, requiredBars })));
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  }
  const empty = input();
  empty.history = {};
  assert.equal(definition.warmup(empty).status, "warming_up");
  const small = input();
  small.history = { trend: series(3, 900_000, "trend"), entry: series(3, 300_000, "entry") };
  const state = definition.warmup(small).nextState.data;
  assert.equal(state.trendFastEma.count, 3);
  assert.equal(state.trendFastEma.seedSum, 300.3);
  assert.equal(state.atr.rangeCount, 2);
  assert.equal(state.atr.seedSum, 4);
  assert.equal(state.signalEma.value, null);
});

test("warmup accepts every complete snapshot without truncation and handles staggered UTC closes", () => {
  const snapshot = input();
  snapshot.context.asOf += 300_123;
  snapshot.history.entry = series(140, 300_000, "entry", snapshot.context.asOf);
  snapshot.history.trend = series(230, 900_000, "trend", snapshot.context.asOf);
  const result = definition.warmup(snapshot);
  assert.equal(result.status, "ready");
  assert.equal(result.nextState.data.trendBars, 230);
  assert.equal(result.nextState.data.entryBars, 140);
  assert.equal(result.nextState.watermarks.trend.closeTime, asOf);
  assert.equal(result.nextState.watermarks.entry.closeTime, asOf + 300_000);
});

test("invalid OHLC, future observations, gaps, duplicate and missing latest bars block without state", () => {
  const changes = [
    (s) => { s.history.entry[10].low = s.history.entry[10].high + 1; },
    (s) => { s.history.entry[10].high = 0; },
    (s) => { s.history.entry[10].open = NaN; },
    (s) => { s.history.entry[10].close = Infinity; },
    (s) => { s.history.entry[10].volume = -1; },
    (s) => { s.history.entry[10].closeTime -= 1; },
    (s) => { s.history.entry[10].openTime += 1; },
    (s) => { s.history.entry[10].observedAt = asOf + 1; },
    (s) => { s.history.entry[10].observedAt = s.history.entry[10].closeTime - 1; },
    (s) => { s.history.entry[10].revision = ""; },
    (s) => { s.history.entry[10].streamId = "trend"; },
    (s) => { s.history.entry[10].instrumentId = "other"; },
    (s) => { s.history.entry.splice(10, 1); },
    (s) => { s.history.entry.splice(10, 0, s.history.entry[10]); },
    (s) => { s.history.entry.reverse(); },
    (s) => { s.history.entry.pop(); },
    (s) => { s.history.trend.pop(); },
    (s) => { s.history.entry = series(120, 300_000, "entry", asOf + 300_000); },
    (s) => { s.history.entry = null; },
    (s) => { s.history.extra = []; },
    (s) => { s.history.entry[10].execute = () => 1; },
    (s) => { s.history.entry[10].decision = "BUY"; },
    (s) => { s.context.asOf = Number.MAX_SAFE_INTEGER + 1; },
    (s) => { s.context.execution.observedAt = asOf + 1; },
    (s) => { s.context.execution.revision = -1; },
    (s) => { s.context.execution.position = {}; },
  ];
  for (const change of changes) {
    const snapshot = input();
    change(snapshot);
    const result = definition.warmup(snapshot);
    assert.equal(result.status, "blocked", change.toString());
    assert.equal("nextState" in result, false);
    assert.equal("decision" in result, false);
    assert.ok(result.issues.length > 0);
  }
});

test("all setup identity, version, hash and requirement mismatches block", () => {
  for (const change of [
    (s) => { s.setup.binding.stateSchemaVersion = 2; },
    (s) => { s.setup.binding.parameterSchemaVersion = 2; },
    (s) => { s.setup.binding.implementationVersion = "future"; },
    (s) => { s.setup.binding.strategyId = "other"; },
    (s) => { s.setup.binding.parametersHash = "stale"; },
    (s) => { s.setup.binding.instrumentId = "other"; },
    (s) => { s.setup.requirements.streams[0].warmupBars = 50; },
    (s) => { s.setup.requirements.streams[0].seedPolicyId = "proposed-profile"; },
    (s) => { s.setup.parameters.fastPeriod = 21; },
  ]) {
    const snapshot = input();
    change(snapshot);
    assert.equal(definition.warmup(snapshot).status, "blocked", change.toString());
  }
});

test("serialized ready indicator state suffices for a sequence of identical legacy updates", () => {
  const snapshot = input();
  let data = JSON.parse(JSON.stringify(definition.warmup(snapshot))).nextState.data;
  const old = new EmaAtrPullback(emaAtrDefaults, "BTC");
  let prior = old.analyze(snapshot.history.trend, snapshot.history.entry, asOf);
  for (let tick = 1; tick <= 12; tick++) {
    const closeTime = asOf + tick * 300_000;
    const previousCandle = snapshot.history.entry.at(-1);
    const candle = { ...previousCandle, openTime: closeTime - 300_000, closeTime, observedAt: closeTime,
      revision: `next${tick}`, close: 112 + tick * 0.2, open: 112 + tick * 0.2,
      high: 114 + tick * 0.2, low: 110 + tick * 0.2 };
    snapshot.history.entry.push(candle);
    if (tick % 3 === 0) {
      const trend = { ...snapshot.history.trend.at(-1), openTime: closeTime - 900_000, closeTime,
        observedAt: closeTime, revision: `t${tick}`, close: 120 + tick, high: 122 + tick, low: 118, open: 119 };
      snapshot.history.trend.push(trend);
      data.trendFastEma.value += (trend.close - data.trendFastEma.value) * 2 / 21;
      data.trendSlowEma.value += (trend.close - data.trendSlowEma.value) * 2 / 51;
    }
    data.previousSignalEma = data.signalEma.value;
    data.signalEma.value += (candle.close - data.signalEma.value) * 2 / 21;
    const range = Math.max(candle.high - candle.low, Math.abs(candle.high - data.latestEntryCandle.close),
      Math.abs(candle.low - data.latestEntryCandle.close));
    data.atr.value = (data.atr.value * 13 + range) / 14;
    data.latestEntryCandle = candle;
    prior = old.advance(snapshot.history.trend, snapshot.history.entry, prior, closeTime);
    assert.deepEqual([data.trendFastEma.value, data.trendSlowEma.value, data.signalEma.value,
      data.previousSignalEma, data.atr.value],
    [prior.trendFastEma, prior.trendSlowEma, prior.signalEma, prior.previousSignalEma, prior.atr]);
  }
});

test("indicator overflow blocks instead of returning nonserializable state", () => {
  const snapshot = input();
  snapshot.history.trend = snapshot.history.trend.map((candle) => ({
    ...candle, open: 1e308, close: 1e308, high: 1e308, low: 1e308,
  }));
  assert.equal(definition.warmup(snapshot).status, "blocked");
});
