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
  /**
   * `REDUCE` is a partial close: `quantity` is the closed part and `position`
   * is the residual position that keeps the same trade open.
   */
  type: "OPEN" | "CLOSE" | "REDUCE";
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
  reason: "SIGNAL" | "STOP" | "TARGET" | "EMERGENCY" | "EXTERNAL" | "LIQUIDATION";
  realizedPnl: number | null;
  /** Funding accrued while the position was open; positive means paid. */
  funding?: number;
  /**
   * True when the venue could not provide funding evidence. The close is still
   * recorded, but the P&L is explicitly incomplete instead of silently zero.
   */
  fundingUnavailable?: boolean;
  /** Whether the quote snapshot came from the book or was derived from the fill. */
  quoteSource?: "observed" | "fill_derived";
  /** Where the exit reference price came from (paper uses trade OHLC). */
  exitPriceSource?: "venue_fill" | "trade_ohlc" | "unknown";
  /** True when the entry or exit candle snapshot could not be captured. */
  candleUnavailable?: boolean;
  /** Per-hour funding charges with the exchange timestamp that was debited. */
  fundingCharges?: { timestamp: number; amount: number }[];
  /** Venue trade ids that settled the close, for venue-to-journal reconciliation. */
  fillIds?: number[];
  /** Client order ids of the fills that settled the close. */
  fillClientOrderIds?: string[];
  /** Candles that produced the signal, snapshotted so the cache can rotate. */
  context?: { trendCandles: MarketCandle[]; entryCandles: MarketCandle[] };
  /** The candle in which the protection triggered. */
  exitCandle?: MarketCandle | null;
  position: OpenPosition | null;
}
