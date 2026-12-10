export type JsonValue = null | boolean | number | string
  | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export type JsonObject = { readonly [key: string]: JsonValue };
export type ParameterScalar = boolean | number | string;
export type Decimal = string;
export type StrategyDirection = "long" | "short";
export type Product = "spot" | "perpetual";
export type Timeframe = "5m" | "15m";

export interface Issue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}
export type Validation<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly Issue[] };

export interface StrategyInstrument {
  readonly id: string;
  readonly venue: string;
  readonly network: "testnet" | "mainnet";
  readonly symbol: string;
  readonly product: Product;
  readonly payoff: "spot" | "linear" | "inverse";
  readonly baseCurrency: string;
  readonly quoteCurrency: string;
  readonly settlementCurrency: string;
  readonly quantityUnit: "base" | "contracts";
  readonly contractMultiplier: Decimal;
}
export interface ParameterConstraint {
  readonly left: string;
  readonly operator: "gt" | "gte" | "lt" | "lte";
  readonly right: string;
  readonly code: string;
  readonly message: string;
}
export type ParameterPropertySchema = {
  readonly title?: string;
  readonly description?: string;
} & (
  | {
    readonly type: "boolean";
    readonly enum?: readonly boolean[];
    readonly default?: boolean;
  }
  | {
    readonly type: "string";
    readonly enum?: readonly string[];
    readonly default?: string;
    readonly minLength?: number;
    readonly maxLength?: number;
    readonly pattern?: string;
  }
  | {
    readonly type: "integer" | "number";
    readonly enum?: readonly number[];
    readonly default?: number;
    readonly minimum?: number;
    readonly maximum?: number;
    readonly exclusiveMinimum?: number;
    readonly exclusiveMaximum?: number;
  }
);
export type ParameterSchema = {
  readonly $schema: "https://json-schema.org/draft/2020-12/schema";
  readonly type: "object";
  readonly additionalProperties: false;
  readonly properties: Readonly<Record<string, ParameterPropertySchema>>;
  readonly required?: readonly string[];
  readonly title?: string;
  readonly description?: string;
};
export interface ParameterDescriptor {
  readonly schema: ParameterSchema;
  readonly constraints: readonly ParameterConstraint[];
  readonly order: readonly string[];
  readonly units: Readonly<Record<string, string>>;
}
export interface StrategyMetadata {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly implementationVersion: string;
  readonly packageVersion: string;
  readonly parameterSchemaVersion: number;
  readonly stateSchemaVersion: number;
  readonly products: readonly Product[];
  readonly parameters: ParameterDescriptor;
  readonly descriptorHash: string;
}
export interface StreamRequirement {
  readonly id: string;
  readonly timeframe: Timeframe;
  readonly priceSource: "trades";
  readonly requiredFields: readonly ("open" | "high" | "low" | "close" | "volume")[];
  readonly minimumBars: number;
  readonly warmupBars: number;
  readonly seedPolicyId: string;
}
export interface Requirements {
  readonly streams: readonly StreamRequirement[];
  readonly triggerStreamId: string;
  readonly directions: readonly StrategyDirection[];
  readonly requiresFunding: boolean;
  readonly calendar: "24x7";
}
export interface StrategyBinding {
  readonly instanceId: string;
  readonly strategyId: string;
  readonly implementationVersion: string;
  readonly parameterSchemaVersion: number;
  readonly stateSchemaVersion: number;
  readonly parametersHash: string;
  readonly instrumentId: string;
}
export interface Setup<P extends JsonObject> {
  readonly binding: StrategyBinding;
  readonly instrument: StrategyInstrument;
  readonly parameters: P;
  readonly requirements: Requirements;
}
export interface NormalizedCandle {
  readonly instrumentId: string;
  readonly streamId: string;
  readonly openTime: number;
  readonly closeTime: number;
  readonly observedAt: number;
  readonly revision: string;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume?: number;
}
export interface Watermark {
  readonly openTime: number;
  readonly closeTime: number;
  readonly revision: string;
}
export interface StrategyState<S> {
  readonly binding: StrategyBinding;
  readonly phase: "warming_up" | "ready";
  readonly watermarks: Readonly<Record<string, Watermark>>;
  readonly data: S;
}
export interface PositionSnapshot {
  readonly positionId: string;
  readonly instrumentId: string;
  readonly direction: StrategyDirection;
  readonly quantity: Decimal;
  readonly entryPrice: Decimal;
  readonly openedAt: number;
}
export interface ExecutionSnapshot {
  readonly revision: number;
  readonly observedAt: number;
  readonly position: PositionSnapshot | null;
  readonly pending: readonly {
    readonly intentionId: string;
    readonly action: "enter_long" | "enter_short" | "exit_position";
    readonly status: "pending" | "approved" | "executing" | "uncertain";
  }[];
}
export interface EvaluationContext {
  readonly asOf: number;
  readonly execution: ExecutionSnapshot;
}
export interface MissingHistory {
  readonly streamId: string;
  readonly requiredBars: number;
  readonly receivedBars: number;
}
export type WarmupResult<S> =
  | { readonly status: "ready"; readonly nextState: StrategyState<S> }
  | { readonly status: "warming_up"; readonly nextState: StrategyState<S>;
      readonly missing: readonly MissingHistory[] }
  | { readonly status: "blocked"; readonly issues: readonly Issue[] };
export interface InitializationDefinition<P extends JsonObject, S> {
  readonly metadata: StrategyMetadata;
  validateParameters(raw: unknown): Validation<P>;
  init(input: {
    readonly instanceId: string;
    readonly parameters: unknown;
    readonly instrument: StrategyInstrument;
  }): Validation<Setup<P>>;
  warmup(input: {
    readonly setup: Setup<P>;
    readonly history: Readonly<Record<string, readonly NormalizedCandle[]>>;
    readonly context: EvaluationContext;
  }): WarmupResult<S>;
}

export interface EmaSeedState {
  readonly count: number;
  readonly seedSum: number;
  readonly value: number | null;
}
export interface AtrSeedState {
  readonly rangeCount: number;
  readonly seedSum: number;
  readonly value: number | null;
}
export interface EmaAtrIndicatorState {
  readonly trendBars: number;
  readonly entryBars: number;
  readonly trendFastEma: EmaSeedState;
  readonly trendSlowEma: EmaSeedState;
  readonly signalEma: EmaSeedState;
  readonly previousSignalEma: number | null;
  readonly atr: AtrSeedState;
  readonly latestTrendCandle: NormalizedCandle | null;
  readonly latestEntryCandle: NormalizedCandle | null;
  readonly previousEntryCandle: NormalizedCandle | null;
}
