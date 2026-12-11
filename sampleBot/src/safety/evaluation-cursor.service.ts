import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectConnection } from "@nestjs/mongoose";
import type { Collection, Connection } from "mongoose";
import { ENTRY_CANDLE_MS, initialCursor, type CandleEvaluationCursor } from "./candle-schedule.js";

export const RUNTIME_CURSORS_COLLECTION = "runtime_cursors";

interface CursorRecord {
  _id: string;
  lastEvaluatedCandleOpenTime: number | null;
  attempts: number;
  nextAttemptAt: number;
  updatedAt: Date;
}

/**
 * Durable evaluation cursor. It is not an order guard (the intent table is),
 * but it prevents a restart from silently skipping or re-consuming a candle.
 */
@Injectable()
export class EvaluationCursorService {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly config: ConfigService,
  ) {}

  private get cursors(): Collection<CursorRecord> {
    if (!this.connection.db || this.connection.readyState !== 1) {
      throw new Error("Runtime cursor database is unavailable");
    }
    return this.connection.db.collection(RUNTIME_CURSORS_COLLECTION) as unknown as Collection<CursorRecord>;
  }

  private id(): string {
    return [
      this.config.getOrThrow<string>("BOT_NAME"),
      this.config.getOrThrow<string>("HYPERLIQUID_NETWORK"),
      this.config.getOrThrow<string>("MARKET"),
      this.config.getOrThrow<string>("EXECUTION_MODE"),
      "evaluation",
    ].join(":");
  }

  async load(now = Date.now()): Promise<CandleEvaluationCursor> {
    const record = await this.cursors.findOne({ _id: this.id() });
    if (!record) return initialCursor(now, ENTRY_CANDLE_MS);
    const openTime = record.lastEvaluatedCandleOpenTime;
    if (openTime !== null && (!Number.isSafeInteger(openTime) || openTime <= 0)) {
      throw new Error("Invalid persisted evaluation cursor");
    }
    return {
      lastEvaluatedCandleOpenTime: openTime,
      attempts: Number.isSafeInteger(record.attempts) && record.attempts >= 0 ? record.attempts : 0,
      nextAttemptAt: Number.isSafeInteger(record.nextAttemptAt) ? record.nextAttemptAt : 0,
    };
  }

  async save(cursor: CandleEvaluationCursor): Promise<void> {
    await this.cursors.updateOne({ _id: this.id() }, {
      $set: {
        lastEvaluatedCandleOpenTime: cursor.lastEvaluatedCandleOpenTime,
        attempts: cursor.attempts,
        nextAttemptAt: cursor.nextAttemptAt,
        updatedAt: new Date(),
      },
    }, { upsert: true, writeConcern: { w: "majority" } });
  }
}
