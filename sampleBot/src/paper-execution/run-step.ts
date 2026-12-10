import { NestFactory } from "@nestjs/core";
import { AppModule } from "../app.module.js";
import { PaperTradingService } from "./paper-trading.service.js";

async function runStep(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ["error", "warn"],
  });
  try {
    console.log(JSON.stringify(await app.get(PaperTradingService).step(), null, 2));
  } finally {
    await app.close();
  }
}

void runStep().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
