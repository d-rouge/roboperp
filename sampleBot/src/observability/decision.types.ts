import type { Direction } from "../strategy/strategy.types.js";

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
}
