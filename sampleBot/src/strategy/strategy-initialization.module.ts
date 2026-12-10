import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { BOT_MODEL, BotSchema } from "../bots/bot.schema.js";
import { BotsModule } from "../bots/bots.module.js";
import { PaperExecutionModule } from "../paper-execution/paper-execution.module.js";
import { StrategyModule } from "./strategy.module.js";
import { StrategyInitializationController } from "./strategy-initialization.controller.js";
import { StrategyInitializationService } from "./strategy-initialization.service.js";
import { MarketDataModule } from "../market-data/market-data.module.js";

@Module({
  imports: [
    MongooseModule.forFeature([{ name: BOT_MODEL, schema: BotSchema }]),
    BotsModule, StrategyModule, PaperExecutionModule, MarketDataModule,
  ],
  controllers: [StrategyInitializationController],
  providers: [StrategyInitializationService],
})
export class StrategyInitializationModule {}
