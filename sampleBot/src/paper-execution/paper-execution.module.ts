import { Module } from "@nestjs/common";
import { PaperExecutionService } from "./paper-execution.service.js";
import { JournalModule } from "../journal/journal.module.js";
import { MarketDataModule } from "../market-data/market-data.module.js";
import { DecisionsModule } from "../observability/decisions.module.js";
import { RiskModule } from "../risk/risk.module.js";
import { StrategyModule } from "../strategy/strategy.module.js";
import { PaperTradingService } from "./paper-trading.service.js";
import { BotsModule } from "../bots/bots.module.js";
import { StrategyRunnerService } from "./strategy-runner.service.js";
import { HyperliquidExecutionAdapter } from "./hyperliquid-execution.adapter.js";

@Module({
  imports: [JournalModule, MarketDataModule, RiskModule, StrategyModule, DecisionsModule, BotsModule],
  providers: [HyperliquidExecutionAdapter, PaperExecutionService, PaperTradingService, StrategyRunnerService],
  exports: [PaperExecutionService, PaperTradingService, StrategyRunnerService],
})
export class PaperExecutionModule {}
