import type { MarketQuote } from "../market-data/market-data.types.js";
import type { Direction } from "../strategy/strategy.types.js";

export const EXECUTION_VENUE = Symbol("EXECUTION_VENUE");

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

export interface ProtectiveFill {
  coin: string;
  cloid?: `0x${string}`;
  /** Funding accrued since entry, positive when the position pays. */
  funding?: number;
  /** Per-hour funding charges, each attributed to its own exchange timestamp. */
  fundingCharges?: FundingCharge[];
  oid: number;
  px: string;
  sz: string;
  fee: string;
  closedPnl: string;
  time: number;
}

export interface FillTotals {
  fee: number;
  realizedPnl: number;
  quantity: number;
  price: number;
  timestamp: number;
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
  placeProtection(
    market: string,
    direction: Direction,
    quantity: number,
    stop: number,
    target: number,
    sizeDecimals: number,
    tradeId: string,
  ): Promise<ExchangeProtection>;
  protectiveFills(
    market: string,
    startTime: number,
    clientOrderIds: `0x${string}`[],
  ): Promise<ProtectiveFill[]>;
  cancelByClientOrderIds(market: string, clientOrderIds: `0x${string}`[]): Promise<void>;
}
