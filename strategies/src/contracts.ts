export type * from "./initialization-contracts.js";
export type { EmaAtrStrategyParameters } from "./parameters.js";

export interface Candle {
  readonly openTime: number;
  readonly closeTime: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
}

export type Direction = "LONG" | "SHORT";

export interface EmaAtrParameters {
  readonly fastPeriod: number;
  readonly slowPeriod: number;
  readonly signalPeriod: number;
  readonly atrPeriod: number;
}

export interface EmaAtrSignal<C extends Candle = Candle> {
  readonly id: string;
  readonly market: string;
  readonly direction: Direction;
  readonly candle: C;
  readonly previousCandle: C;
  readonly trendCloseTime: number;
  readonly indicators: {
    readonly trendFastEma: number;
    readonly trendSlowEma: number;
    readonly signalEma: number;
    readonly previousSignalEma: number;
    readonly atr: number;
  };
}

export interface EmaAtrAnalysis<C extends Candle = Candle> {
  readonly trendCloseTime: number | null;
  readonly signalCloseTime: number | null;
  readonly trendFastEma: number | null;
  readonly trendSlowEma: number | null;
  readonly signalEma: number | null;
  readonly previousSignalEma: number | null;
  readonly atr: number | null;
  readonly trendDirection: Direction | null;
  readonly reason: "not_ready" | "no_trend" | "no_pullback" | "no_breakout" | "signal";
  readonly signal: EmaAtrSignal<C> | null;
}
