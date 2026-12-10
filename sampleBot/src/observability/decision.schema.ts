import { Schema } from "mongoose";
import type { SignalDecision } from "./decision.types.js";

export const SIGNAL_DECISION_MODEL = "SignalDecision";

export const SignalDecisionSchema = new Schema<SignalDecision>({
  decisionId: { type: String, required: true, unique: true },
  kind: { type: String, enum: ["NO_SIGNAL", "REJECTED"], required: true },
  market: { type: String, required: true },
  signalId: { type: String, default: null },
  direction: { type: String, enum: ["LONG", "SHORT", null], default: null },
  candleOpenTime: { type: Number, required: true },
  quoteTimestamp: { type: Number, default: null },
  reason: { type: String, required: true },
  timestamp: { type: Number, required: true },
}, { collection: "signal_decisions", strict: "throw", versionKey: false });

SignalDecisionSchema.index({ kind: 1, _id: -1 });
