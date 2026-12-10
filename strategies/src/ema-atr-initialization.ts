import { atr, ema } from "./indicators.js";
import { canonicalJson, deepFreeze, isJsonValue, isPlainObject } from "./canonical-json.js";
import {
  canonicalParameterHash, descriptorHash, emaAtrParameterDescriptor, validateParameters,
} from "./parameters.js";
import type { EmaAtrStrategyParameters } from "./parameters.js";
import type {
  AtrSeedState, EmaAtrIndicatorState, EmaSeedState, EvaluationContext, InitializationDefinition,
  Issue, NormalizedCandle, Requirements, Setup, StrategyInstrument, Validation, WarmupResult, Watermark,
} from "./initialization-contracts.js";

export const emaAtrPullbackMetadata = deepFreeze({
  id: "ema-atr-pullback",
  name: "EMA / ATR pullback",
  description: "15-minute EMA trend with 5-minute EMA/ATR entry signals.",
  implementationVersion: "1.0.0",
  packageVersion: "0.1.0",
  parameterSchemaVersion: 1,
  stateSchemaVersion: 1,
  products: ["perpetual"],
  parameters: emaAtrParameterDescriptor,
  descriptorHash: descriptorHash(emaAtrParameterDescriptor),
} as const);

export const emaAtrBaselineSeedPolicyId = "ema-sma-atr-wilder-baseline-200-120-v1";

function validate(raw: unknown): Validation<EmaAtrStrategyParameters> {
  return validateParameters(emaAtrParameterDescriptor, raw) as Validation<EmaAtrStrategyParameters>;
}

function requirements(parameters: EmaAtrStrategyParameters): Requirements {
  const entryMinimum = Math.max(parameters.signalPeriod + 1, parameters.atrPeriod + 1);
  return {
    streams: [
      {
        id: "trend", timeframe: parameters.trendTimeframe, priceSource: "trades",
        requiredFields: ["open", "high", "low", "close"], minimumBars: parameters.slowPeriod,
        warmupBars: Math.max(200, parameters.slowPeriod), seedPolicyId: emaAtrBaselineSeedPolicyId,
      },
      {
        id: "entry", timeframe: parameters.entryTimeframe, priceSource: "trades",
        requiredFields: ["open", "high", "low", "close"], minimumBars: entryMinimum,
        warmupBars: Math.max(120, entryMinimum), seedPolicyId: emaAtrBaselineSeedPolicyId,
      },
    ],
    triggerStreamId: "entry", directions: ["long", "short"], requiresFunding: false, calendar: "24x7",
  };
}

const timestamp = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const issue = (path: string, code: string, message: string): Issue => ({ path, code, message });
const instrumentFields = [
  "id", "venue", "network", "symbol", "product", "payoff", "baseCurrency",
  "quoteCurrency", "settlementCurrency", "quantityUnit", "contractMultiplier",
];

function instrumentIssues(raw: unknown): Issue[] {
  if (!isPlainObject(raw) || !isJsonValue(raw)) {
    return [issue("/instrument", "invalid_instrument", "A plain serializable instrument is required.")];
  }
  const issues: Issue[] = [];
  if (instrumentFields.some((key) => !nonempty(raw[key]))
    || Object.keys(raw).some((key) => !instrumentFields.includes(key))
    || !["testnet", "mainnet"].includes(String(raw.network))) {
    issues.push(issue("/instrument", "invalid_instrument", "Complete normalized instrument identity is required."));
  }
  for (const [field, expected] of [
    ["product", "perpetual"], ["payoff", "linear"], ["quantityUnit", "base"],
    ["contractMultiplier", "1"], ["quoteCurrency", "USDC"], ["settlementCurrency", "USDC"],
  ]) {
    if (raw[field] !== expected) {
      issues.push(issue(`/instrument/${field}`, "incompatible_instrument", `Requires ${field}=${expected}.`));
    }
  }
  return issues;
}

function init(input: {
  readonly instanceId: string;
  readonly parameters: unknown;
  readonly instrument: StrategyInstrument;
}): Validation<Setup<EmaAtrStrategyParameters>> {
  if (!isPlainObject(input) || !isJsonValue(input)) {
    return { ok: false, issues: [issue("", "invalid_init", "Initialization requires plain finite JSON.")] };
  }
  const parameters = validate(input.parameters);
  const issues = [
    ...(!parameters.ok ? parameters.issues.map((entry) => ({ ...entry, path: `/parameters${entry.path}` })) : []),
    ...instrumentIssues(input.instrument),
    ...(!nonempty(input.instanceId) ? [issue("/instanceId", "invalid_instance_id", "Instance ID is required.")] : []),
  ];
  if (!parameters.ok || issues.length) return { ok: false, issues };
  return {
    ok: true,
    value: {
      binding: {
        instanceId: input.instanceId,
        strategyId: emaAtrPullbackMetadata.id,
        implementationVersion: emaAtrPullbackMetadata.implementationVersion,
        parameterSchemaVersion: emaAtrPullbackMetadata.parameterSchemaVersion,
        stateSchemaVersion: emaAtrPullbackMetadata.stateSchemaVersion,
        parametersHash: canonicalParameterHash(parameters.value),
        instrumentId: input.instrument.id,
      },
      instrument: { ...input.instrument },
      parameters: parameters.value,
      requirements: requirements(parameters.value),
    },
  };
}

function contextIssues(raw: unknown, instrumentId: string): Issue[] {
  if (!isPlainObject(raw) || !timestamp(raw.asOf) || !isPlainObject(raw.execution)) {
    return [issue("/context", "invalid_context", "A safe nonnegative cutoff and execution snapshot are required.")];
  }
  const execution = raw.execution;
  if (!timestamp(execution.revision) || !timestamp(execution.observedAt)
    || execution.observedAt > raw.asOf || !Array.isArray(execution.pending)) {
    return [issue("/context/execution", "invalid_execution", "Execution revision/time/pending values are invalid or after cutoff.")];
  }
  const issues: Issue[] = [];
  const decimal = (value: unknown) => typeof value === "string"
    && /^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/.test(value) && /[1-9]/.test(value);
  if (execution.position !== null) {
    const position = execution.position;
    if (!isPlainObject(position) || !nonempty(position.positionId) || position.instrumentId !== instrumentId
      || !["long", "short"].includes(String(position.direction))
      || !decimal(position.quantity) || !decimal(position.entryPrice)
      || !timestamp(position.openedAt) || position.openedAt > execution.observedAt) {
      issues.push(issue("/context/execution/position", "invalid_position", "Position identity, decimal values or time are invalid."));
    }
  }
  execution.pending.forEach((pending, index) => {
    if (!isPlainObject(pending) || !nonempty(pending.intentionId)
      || !["enter_long", "enter_short", "exit_position"].includes(String(pending.action))
      || !["pending", "approved", "executing", "uncertain"].includes(String(pending.status))) {
      issues.push(issue(`/context/execution/pending/${index}`, "invalid_pending", "Invalid pending execution snapshot."));
    }
  });
  return issues;
}

const candleFields = [
  "instrumentId", "streamId", "openTime", "closeTime", "observedAt", "revision",
  "open", "high", "low", "close", "volume",
];

function historyIssues(
  candles: readonly NormalizedCandle[], streamId: string, duration: number,
  instrumentId: string, asOf: number,
): Issue[] {
  const issues: Issue[] = [];
  candles.forEach((candle, index) => {
    const path = `/history/${streamId}/${index}`;
    if (!isPlainObject(candle)) {
      issues.push(issue(path, "invalid_candle", "A normalized candle object is required."));
      return;
    }
    if (Object.keys(candle).some((key) => !candleFields.includes(key))
      || candle.instrumentId !== instrumentId || candle.streamId !== streamId || !nonempty(candle.revision)) {
      issues.push(issue(path, "candle_identity", "Candle instrument, stream, revision or fields are invalid."));
    }
    if (!timestamp(candle.openTime) || !timestamp(candle.closeTime)
      || candle.openTime % duration !== 0 || candle.closeTime !== candle.openTime + duration) {
      issues.push(issue(path, "invalid_candle_time", "Require UTC-aligned times and an exclusive interval close."));
    }
    if (!timestamp(candle.observedAt) || candle.observedAt < candle.closeTime) {
      issues.push(issue(`${path}/observedAt`, "invalid_observation_time", "A closed candle must be observed at or after its close."));
    }
    if (candle.closeTime > asOf) issues.push(issue(path, "future_candle", "Candle closes after the warmup cutoff."));
    if (candle.observedAt > asOf) issues.push(issue(`${path}/observedAt`, "observed_after_cutoff", "Candle was observed after the warmup cutoff."));
    if (index > 0 && candle.openTime !== candles[index - 1]?.closeTime) {
      issues.push(issue(path, "discontinuous_history", "History must be ordered, unique and continuous."));
    }
    if (![candle.open, candle.high, candle.low, candle.close].every((value) =>
      typeof value === "number" && Number.isFinite(value) && value > 0)
      || candle.low > Math.min(candle.open, candle.close)
      || candle.high < Math.max(candle.open, candle.close)) {
      issues.push(issue(path, "invalid_ohlc", "Require finite positive OHLC within the low/high range."));
    }
    if (candle.volume !== undefined
      && (typeof candle.volume !== "number" || !Number.isFinite(candle.volume) || candle.volume < 0)) {
      issues.push(issue(`${path}/volume`, "invalid_volume", "Volume, when supplied, must be finite and nonnegative."));
    }
  });
  if (candles.length && candles.at(-1)?.closeTime !== Math.floor(asOf / duration) * duration) {
    issues.push(issue(`/history/${streamId}`, "missing_latest_boundary", "The latest required closed interval is unavailable."));
  }
  return issues;
}

function emaState(candles: readonly NormalizedCandle[], period: number): EmaSeedState {
  return {
    count: candles.length,
    seedSum: candles.length < period ? candles.reduce((sum, candle) => sum + candle.close, 0) : 0,
    value: ema(candles.map((candle) => candle.close), period).at(-1) ?? null,
  };
}

function atrState(candles: readonly NormalizedCandle[], period: number): AtrSeedState {
  let seedSum = 0;
  if (candles.length <= period) {
    for (let index = 1; index < candles.length; index++) {
      const candle = candles[index];
      seedSum += Math.max(
        candle.high - candle.low,
        Math.abs(candle.high - candles[index - 1].close),
        Math.abs(candle.low - candles[index - 1].close),
      );
    }
  }
  return {
    rangeCount: Math.max(0, candles.length - 1), seedSum,
    value: atr(candles, period).at(-1) ?? null,
  };
}

function warmup(input: {
  readonly setup: Setup<EmaAtrStrategyParameters>;
  readonly history: Readonly<Record<string, readonly NormalizedCandle[]>>;
  readonly context: EvaluationContext;
}): WarmupResult<EmaAtrIndicatorState> {
  if (!isPlainObject(input) || !isJsonValue(input) || !isPlainObject(input.setup)
    || !isPlainObject(input.setup.binding) || !isPlainObject(input.history)) {
    return { status: "blocked", issues: [issue("", "invalid_warmup", "Warmup requires a plain finite JSON snapshot.")] };
  }
  const setup = input.setup;
  const initialized = init({
    instanceId: setup.binding.instanceId, parameters: setup.parameters, instrument: setup.instrument,
  });
  if (!initialized.ok) return { status: "blocked", issues: initialized.issues };
  if (canonicalJson(initialized.value) !== canonicalJson(setup)) {
    return { status: "blocked", issues: [issue("/setup", "setup_mismatch", "Setup binding, versions, parameters or requirements do not match this definition.")] };
  }
  const issues = contextIssues(input.context, setup.instrument.id);
  if (issues.length) return { status: "blocked", issues };
  for (const key of Object.keys(input.history)) {
    if (!setup.requirements.streams.some((stream) => stream.id === key)) {
      issues.push(issue(`/history/${key}`, "unexpected_stream", "History contains an undeclared stream."));
    }
  }
  for (const stream of setup.requirements.streams) {
    const candles = Object.hasOwn(input.history, stream.id) ? input.history[stream.id] : [];
    if (!Array.isArray(candles)) {
      issues.push(issue(`/history/${stream.id}`, "invalid_history", "History must be an array of normalized candles."));
      continue;
    }
    issues.push(...historyIssues(candles, stream.id, stream.timeframe === "15m" ? 900_000 : 300_000,
      setup.instrument.id, input.context.asOf));
  }
  if (issues.length) return { status: "blocked", issues };
  const trend = input.history.trend ?? [];
  const entry = input.history.entry ?? [];
  const parameters = setup.parameters;
  const last = (candles: readonly NormalizedCandle[], offset = -1) => {
    const candle = candles.at(offset);
    return candle ? { ...candle } : null;
  };
  const data: EmaAtrIndicatorState = {
    trendBars: trend.length, entryBars: entry.length,
    trendFastEma: emaState(trend, parameters.fastPeriod),
    trendSlowEma: emaState(trend, parameters.slowPeriod),
    signalEma: emaState(entry, parameters.signalPeriod),
    previousSignalEma: ema(entry.map((candle) => candle.close), parameters.signalPeriod).at(-2) ?? null,
    atr: atrState(entry, parameters.atrPeriod),
    latestTrendCandle: last(trend), latestEntryCandle: last(entry), previousEntryCandle: last(entry, -2),
  };
  if (!isJsonValue(data)) {
    return { status: "blocked", issues: [issue("/history", "indicator_overflow", "History produces non-finite indicator state.")] };
  }
  const watermarks: Record<string, Watermark> = {};
  for (const stream of setup.requirements.streams) {
    const candle = input.history[stream.id]?.at(-1);
    if (candle) watermarks[stream.id] = {
      openTime: candle.openTime, closeTime: candle.closeTime, revision: candle.revision,
    };
  }
  const missing = setup.requirements.streams
    .filter((stream) => (input.history[stream.id]?.length ?? 0) < stream.warmupBars)
    .map((stream) => ({
      streamId: stream.id, requiredBars: stream.warmupBars, receivedBars: input.history[stream.id]?.length ?? 0,
    }));
  const nextState = {
    binding: { ...setup.binding }, phase: missing.length ? "warming_up" as const : "ready" as const, watermarks, data,
  };
  return missing.length ? { status: "warming_up", nextState, missing } : { status: "ready", nextState };
}

// Preparatory, read-only initialization only: no feed or durable activation API.
export const emaAtrPullbackDefinition: InitializationDefinition<EmaAtrStrategyParameters, EmaAtrIndicatorState> =
  Object.freeze({ metadata: emaAtrPullbackMetadata, validateParameters: validate, init, warmup });
