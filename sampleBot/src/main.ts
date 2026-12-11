import { NestFactory } from "@nestjs/core";
import { ConfigService } from "@nestjs/config";
import { Logger } from "@nestjs/common";
import { AppModule } from "./app.module.js";
import { StrategyRunnerService } from "./paper-execution/strategy-runner.service.js";
import { RuntimeStateService } from "./safety/runtime-state.service.js";
import { MarketMonitorService } from "./market-data/market-monitor.service.js";

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();
  const config = app.get(ConfigService);
  const logger = new Logger("Bootstrap");
  // Nest runs the safety bootstrap hooks (ownership + reconciliation) before
  // `listen` resolves, so the first health answer already carries a verified
  // exposure view instead of an assumed one.
  await app.listen(config.getOrThrow<number>("PORT"), config.getOrThrow<string>("HOST"));
  const runtime = app.get(RuntimeStateService);
  const snapshot = runtime.snapshot();
  logger.log(JSON.stringify({
    event: "startup_readiness",
    state: snapshot.state,
    entriesAllowed: snapshot.entriesAllowed,
    exposure: snapshot.exposure.status,
    ownershipEpoch: snapshot.ownershipEpoch,
    unresolvedIntents: snapshot.unresolvedIntents,
  }));
  if (!snapshot.entriesAllowed) {
    logger.warn(JSON.stringify({
      event: "startup_entries_blocked",
      reason: runtime.entryBlockReason(),
      exposure: snapshot.exposure.status,
    }));
  }
  app.get(StrategyRunnerService).start();
  // Read-only market observability. It never sends orders or authorizes
  // entries; the strategy runner keeps its own candle path.
  if (config.get<boolean>("MARKET_MONITOR_ENABLED")) {
    app.get(MarketMonitorService).start();
  }
}

void bootstrap();
