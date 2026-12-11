import type { Direction, StrategySignal } from "../strategy/strategy.types.js";

export interface OpenPosition {
  tradeId: string;
  market: string;
  direction: Direction;
  quantity: number;
  entryPrice: number;
  entryFee: number;
  sizeDecimals?: number;
  stop: number;
  target: number;
  openedAt: number;
  signal: StrategySignal;
  exchangeOrderId?: number;
  exchangeClientOrderId?: `0x${string}`;
  protectiveClientOrderIds?: [`0x${string}`, `0x${string}`];
  /** Generation of the protective orders, incremented after a partial exit. */
  protectionGeneration?: number;
  /** Funding was already accounted through this venue timestamp. */
  fundingSettledThrough?: number;
  /** Paper triggers before this time were already evaluated and must not repeat. */
  protectionEvaluatedThrough?: number;
}

export interface PaperState {
  balance: number;
  position: OpenPosition | null;
  openedAt: number[];
  closedTrades: { timestamp: number; pnl: number }[];
  processedSignals: string[];
  lastClosedAt: number | null;
  /** Highest observed balance in the allocation chain, for drawdown limits. */
  peakBalance?: number;
  /** Current allocated capital, independent of the process seed setting. */
  capitalUsd?: number;
}

export interface EntryPlan {
  signal: StrategySignal;
  timestamp: number;
  price: number;
  quantity: number;
  fee: number;
  spread: number;
  slippage: number;
  stop: number;
  target: number;
}

export type RiskDecision =
  | { allowed: true; plan: EntryPlan }
  | { allowed: false; reason: string };
