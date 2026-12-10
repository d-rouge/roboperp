import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { CandleHistoryService } from "../market-data/candle-history.service.js";
import { DecisionService } from "../observability/decision.service.js";
import { StrategyService } from "../strategy/strategy.service.js";
import { PaperExecutionService, type PaperResult } from "./paper-execution.service.js";
import { BotsService } from "../bots/bots.service.js";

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
  ) {}

  async step(
    allowNewEntries = true,
    requireEnabledStrategy = false,
  ): Promise<{ action: "OPEN" | "CLOSE" | "NONE"; result?: PaperResult; reason?: string }> {
    if (this.config.getOrThrow<string>("OPERATION_CONTEXT") === "spot"
      || await this.bots.operationContext() === "spot") {
      return { action: "NONE", reason: "spot_execution_not_implemented" };
    }
    const state = await this.execution.replay();
    if (state.position) {
      if (state.position.market !== this.config.getOrThrow<string>("MARKET")) {
        return { action: "NONE", reason: "position_market_mismatch" };
      }
      const quote = await this.market.getTopOfBook();
      const result = await this.execution.close(quote);
      this.logger.log(JSON.stringify({
        event: "strategy_step",
        action: result.executed ? "CLOSE" : "NONE",
        reason: result.executed ? result.event.reason : result.reason,
        tradeId: state.position.tradeId,
      }));
      return { action: result.executed ? "CLOSE" : "NONE", result };
    }
    if (!allowNewEntries) return { action: "NONE", reason: "strategy_stopped" };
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
