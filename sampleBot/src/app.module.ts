import { Module } from "@nestjs/common";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { MongooseModule } from "@nestjs/mongoose";
import { CONFIG_OPTIONS } from "./config.schema.js";
import { MarketDataModule } from "./market-data/market-data.module.js";
import { StrategyModule } from "./strategy/strategy.module.js";
import { RiskModule } from "./risk/risk.module.js";
import { PaperExecutionModule } from "./paper-execution/paper-execution.module.js";
import { JournalModule } from "./journal/journal.module.js";
import { ObservabilityModule } from "./observability/observability.module.js";
import { BotsModule } from "./bots/bots.module.js";
import { StrategyInitializationModule } from "./strategy/strategy-initialization.module.js";

@Module({
  imports: [
    ConfigModule.forRoot(CONFIG_OPTIONS),
    MongooseModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        uri: config.getOrThrow<string>("MONGODB_URI"),
        serverSelectionTimeoutMS: 5000,
        bufferCommands: false,
        retryAttempts: 0,
      }),
    }),
    MarketDataModule,
    StrategyModule,
    RiskModule,
    PaperExecutionModule,
    JournalModule,
    ObservabilityModule,
    BotsModule,
    StrategyInitializationModule,
  ],
})
export class AppModule {}
