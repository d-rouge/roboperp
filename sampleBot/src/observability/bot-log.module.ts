import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { ConfigModule } from "@nestjs/config";
import { BOT_EVENT_MODEL, BotEventSchema } from "./bot-log.schema.js";
import { BotLogService } from "./bot-log.service.js";

@Module({
  imports: [
    ConfigModule,
    MongooseModule.forFeature([{ name: BOT_EVENT_MODEL, schema: BotEventSchema }]),
  ],
  providers: [BotLogService],
  exports: [BotLogService],
})
export class BotLogModule {}
