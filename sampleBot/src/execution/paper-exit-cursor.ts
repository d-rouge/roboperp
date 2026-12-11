import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { ConfigService } from "@nestjs/config";
import { Schema, type Model } from "mongoose";

export const PAPER_EXIT_CURSOR_MODEL = "PaperExitCursor";

export interface PaperExitCursor {
  botName: string;
  network: "mainnet" | "testnet";
  mode: "paper" | "exchange";
  tradeId: string;
  /** openTime of the newest closed candle already scanned without a trigger. */
  scannedUntil: number;
  updatedAt: Date;
}

export const PaperExitCursorSchema = new Schema<PaperExitCursor>({
  botName: { type: String, required: true },
  network: { type: String, enum: ["mainnet", "testnet"], required: true },
  mode: { type: String, enum: ["paper", "exchange"], required: true },
  tradeId: { type: String, required: true },
  scannedUntil: { type: Number, required: true },
  updatedAt: { type: Date, required: true },
}, { collection: "paper_exit_cursors", strict: "throw", versionKey: false });

PaperExitCursorSchema.index({ botName: 1, network: 1, mode: 1, tradeId: 1 }, { unique: true });
// A closed trade leaves a stale row; the TTL keeps only recent review windows.
PaperExitCursorSchema.index({ updatedAt: 1 }, { expireAfterSeconds: 30 * 86_400 });

/**
 * Progress of the simulated exit scan for one open paper position. The venue
 * advances it only over candles that produced no trigger, so a crash between
 * the scan and the journal write can never lose a protective fill.
 */
export interface ExitScanCursor {
  lastScanned(tradeId: string): Promise<number | null>;
  advance(tradeId: string, candleOpenTime: number): Promise<void>;
}

@Injectable()
export class PaperExitCursorService implements ExitScanCursor {
  constructor(
    @InjectModel(PAPER_EXIT_CURSOR_MODEL) private readonly cursors: Model<PaperExitCursor>,
    private readonly config: ConfigService,
  ) {}

  private key(tradeId: string) {
    return {
      botName: this.config.getOrThrow<string>("BOT_NAME"),
      network: this.config.getOrThrow<"mainnet" | "testnet">("HYPERLIQUID_NETWORK"),
      mode: this.config.getOrThrow<"paper" | "exchange">("EXECUTION_MODE"),
      tradeId,
    };
  }

  async lastScanned(tradeId: string): Promise<number | null> {
    const cursor = await this.cursors.findOne(this.key(tradeId), { scannedUntil: 1 }).lean();
    const value = cursor?.scannedUntil;
    if (value === undefined || value === null) return null;
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error("Invalid paper exit cursor");
    }
    return value;
  }

  async advance(tradeId: string, candleOpenTime: number): Promise<void> {
    if (!Number.isSafeInteger(candleOpenTime) || candleOpenTime <= 0) {
      throw new Error("Invalid paper exit cursor");
    }
    await this.cursors.updateOne(this.key(tradeId), {
      // Monotonic: a slower concurrent scan can never move the cursor back.
      $max: { scannedUntil: candleOpenTime },
      $set: { updatedAt: new Date() },
    }, { upsert: true });
  }
}
