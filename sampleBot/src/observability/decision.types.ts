import type { Direction, StrategyAnalysis } from "../strategy/strategy.types.js";

/**
 * The strategy panel behind a decision, captured at evaluation time.
 * Deliberately excludes `signal`: a decision never carries the candle window,
 * only the numbers the strategy computed from it.
 */
export type DecisionAnalysis = Pick<StrategyAnalysis,
  | "reason"
  | "trendDirection"
  | "trendCloseTime"
  | "signalCloseTime"
  | "trendFastEma"
  | "trendSlowEma"
  | "signalEma"
  | "previousSignalEma"
  | "atr">;

export interface SignalDecision {
  decisionId: string;
  kind: "NO_SIGNAL" | "REJECTED";
  market: string;
  signalId: string | null;
  direction: Direction | null;
  candleOpenTime: number;
  quoteTimestamp: number | null;
  reason: string;
  timestamp: number;
  analysis: DecisionAnalysis | null;
}
