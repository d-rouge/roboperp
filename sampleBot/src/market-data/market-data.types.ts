export type CandleInterval = "5m" | "15m";

export interface MarketCandle {
  openTime: number;
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  trades: number;
}

export interface PriceLevel {
  price: number;
  size: number;
}

export interface MarketQuote {
  market?: string;
  szDecimals?: number;
  timestamp: number;
  bid: number;
  /**
   * Base size executable at or above `bid * (1 - SLIPPAGE_BPS)`, i.e. the
   * liquidity a protected IOC sell order could reach, not just the touch.
   */
  bidSize: number;
  ask: number;
  /**
   * Base size executable at or below `ask * (1 + SLIPPAGE_BPS)`, i.e. the
   * liquidity a protected IOC buy order could reach, not just the touch.
   */
  askSize: number;
  /** Book levels used to simulate size-weighted paper fills. */
  bidLevels?: PriceLevel[];
  askLevels?: PriceLevel[];
}
