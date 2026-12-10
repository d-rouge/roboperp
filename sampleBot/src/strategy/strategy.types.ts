import type { MarketCandle } from "../market-data/market-data.types.js";
import type { EmaAtrAnalysis, EmaAtrSignal, ParameterDescriptor, Issue } from "@algo-trading/strategies/contracts";

export type Direction = "LONG" | "SHORT";

export type StrategySignal = EmaAtrSignal<MarketCandle>;

export type StrategyAnalysis = EmaAtrAnalysis<MarketCandle>;

export interface Strategy {
  evaluate(trend: MarketCandle[], signal: MarketCandle[], now?: number): StrategySignal | null;
  analyze(trend: MarketCandle[], signal: MarketCandle[], now?: number): StrategyAnalysis;
  advance(trend: MarketCandle[], signal: MarketCandle[], previous: StrategyAnalysis, now?: number): StrategyAnalysis;
}

export interface StrategyMetadata {
  id: string;
  label: string;
  description: string;
  operationContexts: ("spot" | "perpetual")[];
  parameters?: ParameterDescriptor;
  descriptorHash?: string;
  packageVersion?: string;
  implementationVersion?: string;
  parameterSchemaVersion?: number;
  stateSchemaVersion?: number;
  compatibility?: { compatible: boolean; issues: readonly Issue[] };
}
