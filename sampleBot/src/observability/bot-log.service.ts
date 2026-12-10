import { Injectable, Logger, type OnModuleInit } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import type { Model } from "mongoose";
import { ConfigService } from "@nestjs/config";
import { BOT_EVENT_MODEL, type BotLogEntry } from "./bot-log.schema.js";

@Injectable()
export class BotLogService implements OnModuleInit {
  private readonly logger = new Logger(BotLogService.name);

  constructor(
    @InjectModel(BOT_EVENT_MODEL) private readonly events: Model<BotLogEntry>,
    private readonly config: ConfigService,
  ) {}

  async onModuleInit(): Promise<void> {
    const days = this.config.get<number>("BOT_LOG_RETENTION_DAYS") ?? 0;
    if (!Number.isInteger(days) || days < 0) {
      throw new Error("Invalid BOT_LOG_RETENTION_DAYS");
    }
    await this.events.init();
    const collection = this.events.collection;
    // A previous TTL is replaced so retention follows the configuration.
    const indexes = await collection.indexes().catch(() => []);
    for (const index of indexes) {
      if (index.expireAfterSeconds !== undefined) {
        await collection.dropIndex(index.name!).catch(() => undefined);
      }
    }
    if (days > 0) {
      await collection.createIndex({ timestamp: 1 }, { expireAfterSeconds: days * 86_400 });
    }
  }

  /**
   * Persists an operational event for later trade review. Logging must never
   * break trading, so failures are reported but swallowed.
   */
  async record(
    level: BotLogEntry["level"], event: string, payload: Record<string, unknown> = {},
  ): Promise<void> {
    try {
      await this.events.create({
        botName: this.config.getOrThrow<string>("BOT_NAME"),
        network: this.config.getOrThrow<"mainnet" | "testnet">("HYPERLIQUID_NETWORK"),
        mode: this.config.getOrThrow<"paper" | "exchange">("EXECUTION_MODE"),
        timestamp: new Date(),
        level,
        event,
        payload,
      });
    } catch (error) {
      this.logger.warn(`Unable to persist bot event ${event}: ${String(error)}`);
    }
  }

  async page(limit: number) {
    return this.events.find({
      botName: this.config.getOrThrow<string>("BOT_NAME"),
      network: this.config.getOrThrow<"mainnet" | "testnet">("HYPERLIQUID_NETWORK"),
      mode: this.config.getOrThrow<"paper" | "exchange">("EXECUTION_MODE"),
    })
      .sort({ _id: -1 })
      .limit(limit)
      .lean<BotLogEntry[]>()
      .exec();
  }
}
