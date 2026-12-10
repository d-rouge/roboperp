import { Module } from "@nestjs/common";
import { StrategyService } from "./strategy.service.js";
import { EmaAtrPullbackStrategy } from "./ema-atr-pullback.strategy.js";
import { StrategyRegistry } from "./strategy.registry.js";

@Module({
  providers: [EmaAtrPullbackStrategy, StrategyRegistry, StrategyService],
  exports: [StrategyRegistry, StrategyService],
})
export class StrategyModule {}
