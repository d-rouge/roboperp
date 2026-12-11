import { Schema } from "mongoose";
import type { JournalEvent } from "./journal.types.js";

export const PAPER_EVENT_MODEL = "ExecutionEvent";

const CandleSnapshotSchema = new Schema({
  openTime: { type: Number, required: true },
  closeTime: { type: Number, required: true },
  open: { type: Number, required: true },
  high: { type: Number, required: true },
  low: { type: Number, required: true },
  close: { type: Number, required: true },
  volume: { type: Number, required: true },
  trades: { type: Number, required: true },
}, { _id: false });

export const PaperEventSchema = new Schema<JournalEvent>({
  botName: { type: String, required: true },
  network: { type: String, enum: ["mainnet", "testnet"], required: true },
  mode: { type: String, enum: ["paper", "exchange"], required: true, default: "exchange" },
  eventId: { type: String, required: true },
  tradeId: { type: String, required: true },
  type: { type: String, enum: ["OPEN", "CLOSE", "REDUCE"], required: true },
  market: { type: String, required: true },
  direction: { type: String, enum: ["LONG", "SHORT"], required: true },
  timestamp: { type: Number, required: true },
  quoteTimestamp: { type: Number, required: true },
  signalCandleTime: { type: Number, required: true },
  bid: { type: Number, required: true },
  ask: { type: Number, required: true },
  price: { type: Number, required: true },
  quantity: { type: Number, required: true },
  spread: { type: Number, required: true },
  slippage: { type: Number, required: true },
  fee: { type: Number, required: true },
  balance: { type: Number, required: true },
  stop: { type: Number, required: true },
  target: { type: Number, required: true },
  indicators: { type: Schema.Types.Mixed, required: true },
  reason: {
    type: String,
    enum: ["SIGNAL", "STOP", "TARGET", "EMERGENCY", "EXTERNAL", "LIQUIDATION"],
    required: true,
  },
  realizedPnl: { type: Number, default: null },
  funding: { type: Number, default: 0 },
  fundingUnavailable: { type: Boolean, default: false },
  quoteSource: { type: String, enum: ["observed", "fill_derived"], default: "observed" },
  exitPriceSource: { type: String, enum: ["venue_fill", "trade_ohlc", "unknown"], default: "unknown" },
  candleUnavailable: { type: Boolean, default: false },
  context: {
    type: {
      trendCandles: { type: [CandleSnapshotSchema], required: true },
      entryCandles: { type: [CandleSnapshotSchema], required: true },
    },
    default: undefined,
  },
  exitCandle: { type: CandleSnapshotSchema, default: null },
  fundingCharges: {
    type: [{ timestamp: { type: Number, required: true }, amount: { type: Number, required: true }, _id: false }],
    default: [],
  },
  fillIds: { type: [Number], default: [] },
  fillClientOrderIds: { type: [String], default: [] },
  position: { type: Schema.Types.Mixed, default: null },
}, { collection: "execution_events", strict: "throw", versionKey: false });

PaperEventSchema.index({ botName: 1, network: 1, mode: 1, eventId: 1 }, { unique: true });
// Partial exits create several REDUCE events per trade, so (tradeId, type) is
// not unique; the deterministic eventId remains the deduplication key.
PaperEventSchema.index({ botName: 1, network: 1, mode: 1, tradeId: 1, type: 1, timestamp: 1 });
PaperEventSchema.index({ botName: 1, network: 1, mode: 1, type: 1, _id: -1 });
