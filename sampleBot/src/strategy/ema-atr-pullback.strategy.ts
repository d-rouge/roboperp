import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { EmaAtrPullback } from "@algo-trading/strategies";
import type { MarketCandle } from "../market-data/market-data.types.js";
import type { Strategy, StrategyAnalysis, StrategySignal } from "./strategy.types.js";

@Injectable()
export class EmaAtrPullbackStrategy implements Strategy {
  constructor(private readonly config: ConfigService) {}

  evaluate(trend: MarketCandle[], signal: MarketCandle[], now = Date.now()): StrategySignal | null {
    return this.createStrategy().evaluate(trend, signal, now);
  }

  analyze(trend: MarketCandle[], signal: MarketCandle[], now = Date.now()): StrategyAnalysis {
    return this.createStrategy().analyze(trend, signal, now);
  }

  advance(
    trend: MarketCandle[],
    signal: MarketCandle[],
    previous: StrategyAnalysis,
    now = Date.now(),
  ): StrategyAnalysis {
    return this.createStrategy().advance(trend, signal, previous, now);
  }

  private createStrategy(): EmaAtrPullback {
    return new EmaAtrPullback({
      fastPeriod: this.config.getOrThrow<number>("TREND_FAST_EMA"),
      slowPeriod: this.config.getOrThrow<number>("TREND_SLOW_EMA"),
      signalPeriod: this.config.getOrThrow<number>("SIGNAL_EMA"),
      atrPeriod: this.config.getOrThrow<number>("ATR_PERIOD"),
    }, this.config.getOrThrow<string>("MARKET"));
  }
}
