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
import { ExecutionModule } from "../execution/execution.module.js";
import { BotLogModule } from "../observability/bot-log.module.js";
import { SafetyModule } from "../safety/safety.module.js";

@Module({
  imports: [
    ExecutionModule, JournalModule, MarketDataModule, RiskModule, StrategyModule,
    DecisionsModule, BotsModule, BotLogModule, SafetyModule,
  ],
  providers: [PaperExecutionService, PaperTradingService, StrategyRunnerService],
  exports: [PaperExecutionService, PaperTradingService, StrategyRunnerService],
})
export class PaperExecutionModule {}
