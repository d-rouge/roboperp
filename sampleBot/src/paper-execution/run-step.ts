import { NestFactory } from "@nestjs/core";
import { AppModule } from "../app.module.js";
import { PaperTradingService } from "./paper-trading.service.js";

async function runStep(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ["error", "warn"],
  });
  try {
    // Play is required for every broker, paper included.
    console.log(JSON.stringify(await app.get(PaperTradingService).step(true, true), null, 2));
  } finally {
    await app.close();
  }
}

void runStep().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
