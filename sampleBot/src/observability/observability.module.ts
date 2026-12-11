import { Module } from "@nestjs/common";
import { JournalModule } from "../journal/journal.module.js";
import { PaperExecutionModule } from "../paper-execution/paper-execution.module.js";
import { SafetyModule } from "../safety/safety.module.js";
import { DecisionsModule } from "./decisions.module.js";
import { ObservabilityService } from "./observability.service.js";
import { StatusController } from "./status.controller.js";
import { BotsModule } from "../bots/bots.module.js";
import { BotLogModule } from "./bot-log.module.js";
import { MarketDataModule } from "../market-data/market-data.module.js";

@Module({
  imports: [
    JournalModule, PaperExecutionModule, SafetyModule, DecisionsModule, BotsModule, BotLogModule,
    MarketDataModule,
  ],
  controllers: [StatusController],
  providers: [ObservabilityService],
})
export class ObservabilityModule {}
