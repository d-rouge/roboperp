import { Schema } from "mongoose";

export const CAPITAL_ALLOCATION_MODEL = "CapitalAllocation";
export const CAPITAL_ALLOCATION_COLLECTION = "capital_allocations";

export type CapitalAllocationReason = "initial" | "deposit" | "withdrawal" | "reset";

export interface CapitalAllocationRecord {
  /** Deterministic scope+version identifier; allocation history is append-only. */
  _id: string;
  botName: string;
  network: "mainnet" | "testnet";
  market: string;
  mode: "paper" | "exchange";
  version: number;
  /** Balance after this allocation change; replay starts here at effectiveFrom. */
  startingBalanceUsd: number;
  /** Signed change relative to the previous allocation, for audit. */
  adjustmentUsd: number;
  reason: CapitalAllocationReason;
  /** Timestamp (ms) from which this allocation governs the ledger. */
  effectiveFrom: number;
  createdAt: Date;
  createdBy: "bot_startup" | "controller" | "migration";
  note: string | null;
}

const CapitalAllocationSchema = new Schema<CapitalAllocationRecord>({
  _id: { type: String, required: true },
  botName: { type: String, required: true },
  network: { type: String, enum: ["mainnet", "testnet"], required: true },
  market: { type: String, required: true },
  mode: { type: String, enum: ["paper", "exchange"], required: true },
  version: { type: Number, required: true, min: 1 },
  startingBalanceUsd: { type: Number, required: true, min: 0 },
  adjustmentUsd: { type: Number, required: true },
  reason: { type: String, enum: ["initial", "deposit", "withdrawal", "reset"], required: true },
  effectiveFrom: { type: Number, required: true, min: 0 },
  createdAt: { type: Date, required: true },
  createdBy: { type: String, enum: ["bot_startup", "controller", "migration"], required: true },
  note: { type: String, default: null },
}, { collection: CAPITAL_ALLOCATION_COLLECTION, versionKey: false });

CapitalAllocationSchema.index(
  { botName: 1, network: 1, market: 1, mode: 1, version: 1 },
  { unique: true },
);
CapitalAllocationSchema.index(
  { botName: 1, network: 1, market: 1, mode: 1, effectiveFrom: 1 },
);

export { CapitalAllocationSchema };
