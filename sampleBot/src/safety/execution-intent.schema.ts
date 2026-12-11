import { Schema } from "mongoose";
import type { ExecutionIntentState } from "./types.js";

export const EXECUTION_INTENT_MODEL = "ExecutionIntent";
export const EXECUTION_INTENT_COLLECTION = "execution_intents";

export interface ExecutionIntentRecord {
  /** Deterministic scope+signal identifier, so retries can never fork a trade. */
  _id: string;
  botName: string;
  network: "mainnet" | "testnet";
  market: string;
  mode: "paper" | "exchange";
  signalId: string;
  tradeId: string;
  direction: "LONG" | "SHORT";
  quantity: number;
  price: number;
  stop: number;
  target: number;
  sizeDecimals: number;
  entryClientOrderId: `0x${string}`;
  stopClientOrderId: `0x${string}`;
  targetClientOrderId: `0x${string}`;
  state: ExecutionIntentState;
  /** Ownership epoch that created the intent. */
  epoch: number;
  attempts: number;
  exchangeOrderId: number | null;
  filledQuantity: number | null;
  filledPrice: number | null;
  filledFee: number | null;
  openedAt: number;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const ExecutionIntentSchema = new Schema<ExecutionIntentRecord>({
  _id: { type: String, required: true },
  botName: { type: String, required: true },
  network: { type: String, enum: ["mainnet", "testnet"], required: true },
  market: { type: String, required: true },
  mode: { type: String, enum: ["paper", "exchange"], required: true },
  signalId: { type: String, required: true },
  tradeId: { type: String, required: true },
  direction: { type: String, enum: ["LONG", "SHORT"], required: true },
  quantity: { type: Number, required: true },
  price: { type: Number, required: true },
  stop: { type: Number, required: true },
  target: { type: Number, required: true },
  sizeDecimals: { type: Number, required: true },
  entryClientOrderId: { type: String, required: true },
  stopClientOrderId: { type: String, required: true },
  targetClientOrderId: { type: String, required: true },
  state: {
    type: String,
    enum: [
      "PREPARED", "SUBMISSION_UNKNOWN", "ENTRY_FILLED", "PROTECTION_PENDING",
      "PROTECTED", "FLAT_PENDING_ACCOUNTING", "RECONCILIATION_REQUIRED", "CLOSED",
    ],
    required: true,
  },
  epoch: { type: Number, required: true },
  attempts: { type: Number, required: true, default: 0 },
  exchangeOrderId: { type: Number, default: null },
  filledQuantity: { type: Number, default: null },
  filledPrice: { type: Number, default: null },
  filledFee: { type: Number, default: null },
  openedAt: { type: Number, required: true },
  lastError: { type: String, default: null },
  createdAt: { type: Date, required: true },
  updatedAt: { type: Date, required: true },
}, { collection: EXECUTION_INTENT_COLLECTION, versionKey: false });

// The deterministic _id already scopes by account/network/market/mode/signal.
// The client-order-id index additionally protects against a collision between
// two different signals that resolve to the same exchange identifier.
ExecutionIntentSchema.index({ botName: 1, network: 1, market: 1, mode: 1, entryClientOrderId: 1 },
  { unique: true });
ExecutionIntentSchema.index({ botName: 1, network: 1, market: 1, mode: 1, state: 1, openedAt: 1 });

export { ExecutionIntentSchema };
