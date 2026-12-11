import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { BOT_MODEL, BotSchema } from "./bot.schema.js";
import { BotsService } from "./bots.service.js";
import { StrategyModule } from "../strategy/strategy.module.js";
import { SafetyModule } from "../safety/safety.module.js";

@Module({
  imports: [
    MongooseModule.forFeature([{ name: BOT_MODEL, schema: BotSchema }]),
    StrategyModule,
    SafetyModule,
  ],
  providers: [BotsService],
  exports: [BotsService],
})
export class BotsModule {}
