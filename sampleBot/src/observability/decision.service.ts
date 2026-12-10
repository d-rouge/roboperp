import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { type Model, type Types } from "mongoose";
import type { StrategyAnalysis, StrategySignal } from "../strategy/strategy.types.js";
import { pageDocuments, type Page } from "./pagination.js";
import { SIGNAL_DECISION_MODEL } from "./decision.schema.js";
import type { DecisionAnalysis, SignalDecision } from "./decision.types.js";

@Injectable()
export class DecisionService {
  constructor(@InjectModel(SIGNAL_DECISION_MODEL)
    private readonly model: Model<SignalDecision>) {}

  async recordNoSignal(
    market: string,
    candleOpenTime: number,
    analysis: StrategyAnalysis,
  ): Promise<void> {
    const decision: SignalDecision = {
      decisionId: `${market}:${candleOpenTime}:NO_SIGNAL`,
      kind: "NO_SIGNAL",
      market,
      signalId: null,
      direction: null,
      candleOpenTime,
      quoteTimestamp: null,
      // Keep the coarse API reason stable; the strategy detail lives in `analysis.reason`.
      reason: "no_signal",
      timestamp: Date.now(),
      analysis: analysisSnapshot(analysis),
    };
    await this.record(decision);
  }

  async recordRejected(
    signal: StrategySignal,
    quoteTimestamp: number,
    reason: string,
  ): Promise<void> {
    const decision: SignalDecision = {
      decisionId: `${signal.id}:${quoteTimestamp}:${reason}`,
      kind: "REJECTED",
      market: signal.market,
      signalId: signal.id,
      direction: signal.direction,
      candleOpenTime: signal.candle.openTime,
      quoteTimestamp,
      reason,
      timestamp: Date.now(),
      analysis: null,
    };
    await this.record(decision);
  }

  async page(
    limit: number,
    before?: Types.ObjectId,
    kind?: SignalDecision["kind"],
  ): Promise<Page<SignalDecision & { _id: Types.ObjectId }>> {
    const documents = await this.model
      .find({
        ...(before ? { _id: { $lt: before } } : {}),
        ...(kind ? { kind } : {}),
      })
      .sort({ _id: -1 })
      .limit(limit + 1)
      .lean<(SignalDecision & { _id: Types.ObjectId })[]>()
      .exec();
    return pageDocuments(documents, limit);
  }

  private async record(decision: SignalDecision): Promise<void> {
    await this.model.init();
    await this.model.updateOne(
      { decisionId: decision.decisionId },
      { $setOnInsert: decision },
      { upsert: true },
    ).exec();
  }
}

/** Explicit field pick: `analysis.signal` must never reach the decision collection. */
function analysisSnapshot(analysis: StrategyAnalysis): DecisionAnalysis {
  return {
    reason: analysis.reason,
    trendDirection: analysis.trendDirection,
    trendCloseTime: analysis.trendCloseTime,
    signalCloseTime: analysis.signalCloseTime,
    trendFastEma: analysis.trendFastEma,
    trendSlowEma: analysis.trendSlowEma,
    signalEma: analysis.signalEma,
    previousSignalEma: analysis.previousSignalEma,
    atr: analysis.atr,
  };
}
