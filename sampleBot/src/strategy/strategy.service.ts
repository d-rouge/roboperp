import { Injectable } from "@nestjs/common";
import type { MarketCandle } from "../market-data/market-data.types.js";
import { StrategyRegistry } from "./strategy.registry.js";
import type { Strategy, StrategyAnalysis, StrategySignal } from "./strategy.types.js";

@Injectable()
export class StrategyService implements Strategy {
  constructor(private readonly registry: StrategyRegistry) {}

  evaluate(trend: MarketCandle[], signal: MarketCandle[], now?: number): StrategySignal | null {
    return this.registry.active.evaluate(trend, signal, now);
  }

  analyze(trend: MarketCandle[], signal: MarketCandle[], now?: number): StrategyAnalysis {
    return this.registry.active.analyze(trend, signal, now);
  }

  advance(trend: MarketCandle[], signal: MarketCandle[], previous: StrategyAnalysis, now?: number): StrategyAnalysis {
    return this.registry.active.advance(trend, signal, previous, now);
  }
}
