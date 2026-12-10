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

export interface MarketQuote {
  market?: string;
  szDecimals?: number;
  timestamp: number;
  bid: number;
  bidSize: number;
  ask: number;
  askSize: number;
}
