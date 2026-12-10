import { NestFactory } from "@nestjs/core";
import { ConfigService } from "@nestjs/config";
import { AppModule } from "./app.module.js";
import { StrategyRunnerService } from "./paper-execution/strategy-runner.service.js";

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();
  const config = app.get(ConfigService);
  await app.listen(config.getOrThrow<number>("PORT"), "127.0.0.1");
  app.get(StrategyRunnerService).start();
}

void bootstrap();
