import { Schema } from "mongoose";

export const BOT_EVENT_MODEL = "BotEvent";

export interface BotLogEntry {
  botName: string;
  network: "mainnet" | "testnet";
  mode: "paper" | "exchange";
  timestamp: Date;
  level: "info" | "warn" | "error";
  event: string;
  payload: Record<string, unknown>;
}

export const BotEventSchema = new Schema<BotLogEntry>({
  botName: { type: String, required: true },
  network: { type: String, enum: ["mainnet", "testnet"], required: true },
  mode: { type: String, enum: ["paper", "exchange"], required: true },
  timestamp: { type: Date, required: true },
  level: { type: String, enum: ["info", "warn", "error"], required: true },
  event: { type: String, required: true },
  payload: { type: Schema.Types.Mixed, default: {} },
}, { collection: "bot_events", strict: "throw", versionKey: false });

BotEventSchema.index({ botName: 1, network: 1, mode: 1, _id: -1 });
BotEventSchema.index({ level: 1, _id: -1 });
// Retention is applied by BotLogService from BOT_LOG_RETENTION_DAYS so logs
// can be kept indefinitely for analysis (0 = no expiry).
