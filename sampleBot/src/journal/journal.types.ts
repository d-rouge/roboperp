import type { OpenPosition } from "../risk/risk.types.js";
import type { MarketCandle } from "../market-data/market-data.types.js";
import type { ExecutionMode } from "../execution/execution-venue.js";
import type { Direction, StrategySignal } from "../strategy/strategy.types.js";

export interface JournalEvent {
  botName: string;
  network: "mainnet" | "testnet";
  mode: ExecutionMode;
  eventId: string;
  tradeId: string;
  type: "OPEN" | "CLOSE";
  market: string;
  direction: Direction;
  timestamp: number;
  quoteTimestamp: number;
  signalCandleTime: number;
  bid: number;
  ask: number;
  price: number;
  quantity: number;
  spread: number;
  slippage: number;
  fee: number;
  balance: number;
  stop: number;
  target: number;
  indicators: StrategySignal["indicators"];
  reason: "SIGNAL" | "STOP" | "TARGET" | "EMERGENCY";
  realizedPnl: number | null;
  /** Funding accrued while the position was open; positive means paid. */
  funding?: number;
  /** Per-hour funding charges with the exchange timestamp that was debited. */
  fundingCharges?: { timestamp: number; amount: number }[];
  /** Candles that produced the signal, snapshotted so the cache can rotate. */
  context?: { trendCandles: MarketCandle[]; entryCandles: MarketCandle[] };
  /** The candle in which the protection triggered. */
  exitCandle?: MarketCandle | null;
  position: OpenPosition | null;
}
