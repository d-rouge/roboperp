import { Schema } from "mongoose";
import type { DecisionAnalysis, SignalDecision } from "./decision.types.js";

export const SIGNAL_DECISION_MODEL = "SignalDecision";

const DecisionAnalysisSchema = new Schema<DecisionAnalysis>({
  reason: {
    type: String,
    enum: ["not_ready", "no_trend", "no_pullback", "no_breakout", "signal"],
    required: true,
  },
  trendDirection: { type: String, enum: ["LONG", "SHORT", null], default: null },
  trendCloseTime: { type: Number, default: null },
  signalCloseTime: { type: Number, default: null },
  trendFastEma: { type: Number, default: null },
  trendSlowEma: { type: Number, default: null },
  signalEma: { type: Number, default: null },
  previousSignalEma: { type: Number, default: null },
  atr: { type: Number, default: null },
}, { _id: false, versionKey: false, strict: "throw" });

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
  analysis: { type: DecisionAnalysisSchema, default: null },
}, { collection: "signal_decisions", strict: "throw", versionKey: false });

SignalDecisionSchema.index({ kind: 1, _id: -1 });
