import { Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { MARKET_INFO_CLIENT } from "./hyperliquid-market-data.adapter.js";
import { HyperliquidMarketDataAdapter } from "./hyperliquid-market-data.adapter.js";
import { StrategyModule } from "../strategy/strategy.module.js";
import { MarketMonitorService } from "./market-monitor.service.js";
import { CandleCacheService } from "./candle-cache.service.js";
import { CandleHistoryService } from "./candle-history.service.js";
import { BotLogModule } from "../observability/bot-log.module.js";

export function marketInfoClient(config: ConfigService): InfoClient {
  return new InfoClient({
    transport: new HttpTransport({
      isTestnet: config.getOrThrow<string>("HYPERLIQUID_NETWORK") === "testnet",
      timeout: config.getOrThrow<number>("MARKET_DATA_TIMEOUT_MS"),
    }),
  });
}

@Module({
  imports: [StrategyModule, BotLogModule],
  providers: [
    {
      provide: MARKET_INFO_CLIENT,
      inject: [ConfigService],
      useFactory: marketInfoClient,
    },
    HyperliquidMarketDataAdapter,
    CandleCacheService,
    CandleHistoryService,
    MarketMonitorService,
  ],
  exports: [MARKET_INFO_CLIENT, HyperliquidMarketDataAdapter, CandleHistoryService, MarketMonitorService],
})
export class MarketDataModule {}
