import { NestFactory } from "@nestjs/core";
import { AppModule } from "../app.module.js";
import { CandleHistoryService } from "./candle-history.service.js";
import { ConfigService } from "@nestjs/config";
import { botDescription } from "../bots/bot-description.js";

async function checkMarket(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ["error", "warn"],
  });
  try {
    const market = app.get(CandleHistoryService);
    const config = app.get(ConfigService);
    const { trend, signal } = await market.loadInitialCandles();
    const quote = await market.getTopOfBook();
    console.log(JSON.stringify({
      market: botDescription(
        config.getOrThrow("HYPERLIQUID_NETWORK"),
        config.getOrThrow("OPERATION_CONTEXT"),
        config.getOrThrow("MARKET"),
      ).market,
      trend: { count: trend.length, lastCloseTime: trend.at(-1)?.closeTime },
      signal: { count: signal.length, lastCloseTime: signal.at(-1)?.closeTime },
      quote,
    }, null, 2));
  } finally {
    await app.close();
  }
}

void checkMarket().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
