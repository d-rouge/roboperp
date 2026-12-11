import { Injectable, Logger, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { CandleHistoryService } from "../market-data/candle-history.service.js";
import { DecisionService } from "../observability/decision.service.js";
import { StrategyService } from "../strategy/strategy.service.js";
import { PaperExecutionService, type PaperResult } from "./paper-execution.service.js";
import { BotsService } from "../bots/bots.service.js";
import type { RuntimeStateService } from "../safety/runtime-state.service.js";

@Injectable()
export class PaperTradingService {
  private readonly logger = new Logger(PaperTradingService.name);

  constructor(
    private readonly market: CandleHistoryService,
    private readonly strategy: StrategyService,
    private readonly execution: PaperExecutionService,
    private readonly decisions: DecisionService,
    private readonly config: ConfigService,
    private readonly bots: BotsService,
    @Optional() private readonly runtime?: RuntimeStateService,
  ) {}

  async step(
    allowNewEntries = true,
    requireEnabledStrategy = false,
  ): Promise<{ action: "OPEN" | "CLOSE" | "REDUCE" | "NONE"; result?: PaperResult; reason?: string }> {
    if (this.config.getOrThrow<string>("OPERATION_CONTEXT") === "spot"
      || await this.bots.operationContext() === "spot") {
      return { action: "NONE", reason: "spot_execution_not_implemented" };
    }
    const state = await this.execution.replay();
    if (state.position) {
      if (state.position.market !== this.config.getOrThrow<string>("MARKET")) {
        return { action: "NONE", reason: "position_market_mismatch" };
      }
      // Exit reconciliation is exchange-first: position, open orders and fills
      // are enough. A live book is only required for a marketable emergency
      // order, so an order-book outage must not block a verified protective
      // exit (the quote snapshot is derived from the fill instead).
      const result = await this.execution.close(undefined);
      const action = result.executed
        ? (result.event.type === "REDUCE" ? "REDUCE" : "CLOSE")
        : "NONE";
      this.logger.log(JSON.stringify({
        event: "strategy_step",
        action,
        reason: result.executed ? result.event.reason : result.reason,
        tradeId: state.position.tradeId,
      }));
      return {
        action,
        result,
        reason: result.executed ? undefined : result.reason,
      };
    }
    if (!allowNewEntries) return { action: "NONE", reason: "strategy_stopped" };
    const safetyBlock = this.runtime?.entryBlockReason();
    if (safetyBlock) return { action: "NONE", reason: safetyBlock };
    const entryBlockReason = () => this.bots.entryBlockReason(requireEnabledStrategy);
    const blocked = await entryBlockReason();
    if (blocked) return { action: "NONE", reason: blocked };
    const { trend, signal } = await this.market.loadInitialCandles();
    // One analysis pass feeds both the signal and the persisted decision panel.
    const analysis = this.strategy.analyze(trend, signal);
    const candidate = analysis.signal;
    if (!candidate) {
      const latest = signal.at(-1);
      if (!latest) throw new Error("Missing signal series");
      this.runtime?.recordCandle(latest.closeTime);
      await this.decisions.recordNoSignal(
        this.config.getOrThrow<string>("MARKET"),
        latest.openTime,
        analysis,
      );
      this.logger.log(JSON.stringify({
        event: "strategy_step",
        action: "NONE",
        reason: "no_signal",
        analysisReason: analysis.reason,
        candleOpenTime: latest.openTime,
      }));
      return { action: "NONE", reason: "no_signal" };
    }
    const quote = await this.market.getTopOfBook();
    this.runtime?.recordQuote(quote.timestamp);
    const finalBlock = await entryBlockReason();
    if (finalBlock) return { action: "NONE", reason: finalBlock };
    const result = await this.execution.open(candidate, quote, Date.now(), { trend, signal });
    if (!result.executed) {
      await this.decisions.recordRejected(candidate, quote.timestamp, result.reason);
    }
    this.logger.log(JSON.stringify({
      event: "strategy_step",
      action: result.executed ? "OPEN" : "NONE",
      reason: result.executed ? "SIGNAL" : result.reason,
      signalId: candidate.id,
    }));
    return { action: result.executed ? "OPEN" : "NONE", result };
  }
}
