import { NestFactory } from "@nestjs/core";
import { ConfigService } from "@nestjs/config";
import { AppModule } from "./app.module.js";
import { StrategyRunnerService } from "./paper-execution/strategy-runner.service.js";

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();
  const config = app.get(ConfigService);
  await app.listen(config.getOrThrow<number>("PORT"), config.getOrThrow<string>("HOST"));
  app.get(StrategyRunnerService).start();
}

void bootstrap();
