import type { MarketQuote } from "../market-data/market-data.types.js";
import type { Direction } from "../strategy/strategy.types.js";

export const EXECUTION_VENUE = Symbol("EXECUTION_VENUE");

/**
 * Candle history that cannot be read makes the exit state unknowable. It is a
 * distinct failure so callers can block entries and report the condition
 * instead of retrying forever as an anonymous error.
 */
export class ExitHistoryUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ExitHistoryUnavailableError";
  }
}

export type ExecutionMode = "paper" | "exchange";

export interface ExchangeFill {
  orderId: number;
  price: number;
  quantity: number;
  fee: number | null;
  realizedPnl: number | null;
  clientOrderId: `0x${string}`;
}

export interface ExchangeProtection {
  clientOrderIds: [`0x${string}`, `0x${string}`];
}

export interface FundingCharge {
  /** Exchange charge time (hourly boundary, ms since epoch). */
  timestamp: number;
  /** Positive when the position pays funding. */
  amount: number;
}

/**
 * Account-wide exposure used by the portfolio guard. Values are venue-reported
 * when the venue can answer (`exchange`) and journal-derived for the simulated
 * venue, so the caller always sees which source produced them.
 */
export interface AccountSnapshot {
  accountValueUsd: number;
  marginUsedUsd: number;
  notionalUsd: number;
  unrealizedPnlUsd: number;
  openPositions: number;
  asOf: number;
  source: "venue" | "journal";
}

export interface ProtectiveFill {
  coin: string;
  /** Venue trade id when available; used as the accounting deduplication key. */
  tid?: number;
  cloid?: `0x${string}`;
  oid: number;
  px: string;
  sz: string;
  fee: string;
  closedPnl: string;
  time: number;
  /** Where the exit reference price came from. */
  priceSource?: "venue_fill" | "trade_ohlc";
}

export interface FillTotals {
  fee: number;
  realizedPnl: number;
  quantity: number;
  price: number;
  timestamp: number;
}

/** Fill totals looked up by client order id, plus the venue order ids. */
export interface ClientOrderFill extends FillTotals {
  orderIds: number[];
}

/** One resting venue order, used to verify protective coverage. */
export interface OpenOrderSnapshot {
  clientOrderId: `0x${string}` | null;
  orderId: number;
  coin: string;
  side: "B" | "A";
  size: number;
  reduceOnly: boolean;
  isTrigger: boolean;
  triggerPrice: number | null;
  isPositionTpsl: boolean;
}

/**
 * Broker boundary. The strategy, risk, and journal code depend only on this
 * interface, so a paper broker or a different exchange can be plugged in
 * without touching decision logic.
 */
export interface ExecutionVenue {
  /** Applies leverage where supported and returns the instrument size precision. */
  prepareMarket(market: string, leverage: number): Promise<number>;
  availableUsd(): Promise<number>;
  positionSize(market: string): Promise<number>;
  executeIoc(
    market: string,
    direction: Direction,
    quote: MarketQuote,
    quantity: number,
    reduceOnly: boolean,
    clientOrderId: `0x${string}`,
  ): Promise<ExchangeFill>;
  orderFills(
    orderId: number,
    clientOrderId: `0x${string}`,
    startTime: number,
  ): Promise<FillTotals>;
  /**
   * Venue-neutral lookup by client order id. Returns null only when the venue
   * evidence is strong enough to conclude that no fill exists; ambiguous or
   * truncated evidence must throw instead.
   */
  findOrderFills(clientOrderId: `0x${string}`, startTime: number): Promise<ClientOrderFill | null>;
  /** Resting orders for the account, filtered to the traded market. */
  openOrders(market: string): Promise<OpenOrderSnapshot[]>;
  placeProtection(
    market: string,
    direction: Direction,
    quantity: number,
    stop: number,
    target: number,
    sizeDecimals: number,
    tradeId: string,
    /** Explicit ids, required when re-placing protection on a residual position. */
    clientOrderIds?: readonly [`0x${string}`, `0x${string}`],
  ): Promise<ExchangeProtection>;
  protectiveFills(
    market: string,
    startTime: number,
    clientOrderIds: `0x${string}`[],
  ): Promise<ProtectiveFill[]>;
  /** Real funding debits for the interval, each with the exchange hour. */
  fundingCharges(market: string, startTime: number, endTime: number): Promise<FundingCharge[]>;
  cancelByClientOrderIds(market: string, clientOrderIds: `0x${string}`[]): Promise<void>;
  /** Account-wide value, margin, notional and unrealized P&L for portfolio guards. */
  accountSnapshot(): Promise<AccountSnapshot>;
}
