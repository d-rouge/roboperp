import { Injectable, Logger, Optional, type OnModuleDestroy } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { BotsService } from "../bots/bots.service.js";
import { PaperTradingService } from "./paper-trading.service.js";
import { BotLogService } from "../observability/bot-log.service.js";
import {
  ENTRY_CANDLE_MS, classifyEvaluationFailure, initialCursor, retryDelayMs, scheduleDecision,
  type CandleEvaluationCursor, type CandleScheduleConfig, type EvaluationFailure, type ScheduleDecision,
} from "../safety/candle-schedule.js";
import { EvaluationCursorService } from "../safety/evaluation-cursor.service.js";
import { ReconciliationService } from "../safety/reconciliation.service.js";
import { RuntimeStateService } from "../safety/runtime-state.service.js";

const CONTROL_POLL_INTERVAL_MS = 1000;

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Keeps the underlying transport/venue reason next to the generic wrapper. */
function failureCause(error: unknown): string | undefined {
  return error instanceof Error && error.cause instanceof Error
    ? error.cause.message
    : undefined;
}

@Injectable()
export class StrategyRunnerService implements OnModuleDestroy {
  private readonly logger = new Logger(StrategyRunnerService.name);
  private running = false;
  private strategyEnabled = false;
  private nextPositionCheckAt = 0;
  private nextReconcileAt = 0;
  private schedule: CandleEvaluationCursor | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly bots: BotsService,
    private readonly trading: PaperTradingService,
    private readonly config: ConfigService,
    @Optional() private readonly logs?: BotLogService,
    @Optional() private readonly reconcile?: ReconciliationService,
    @Optional() private readonly runtime?: RuntimeStateService,
    @Optional() private readonly cursor?: EvaluationCursorService,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.logger.log("Exchange executor ready; waiting for Play");
    this.schedule = this.cursor ? null : initialCursor(Date.now());
    this.scheduleNext(0);
  }

  async onModuleDestroy(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    if (this.inFlight) await this.inFlight;
  }

  private scheduleNext(delay: number): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      this.inFlight = this.runCycle()
        .catch((error: unknown) => this.logFailure(error))
        .finally(() => {
          this.inFlight = null;
          if (this.running) this.scheduleNext(CONTROL_POLL_INTERVAL_MS);
        });
    }, delay);
  }

  private scheduleConfig(): CandleScheduleConfig {
    return {
      durationMs: ENTRY_CANDLE_MS,
      publicationGraceMs: this.config.getOrThrow<number>("CANDLE_PUBLICATION_GRACE_MS"),
      validityMs: this.config.getOrThrow<number>("SIGNAL_VALIDITY_MS"),
      retryBaseMs: this.config.getOrThrow<number>("CANDLE_RETRY_BASE_MS"),
      retryMaxMs: this.config.getOrThrow<number>("CANDLE_RETRY_MAX_MS"),
    };
  }

  private async loadSchedule(now: number): Promise<CandleEvaluationCursor | null> {
    if (this.schedule) return this.schedule;
    try {
      this.schedule = this.cursor ? await this.cursor.load(now) : initialCursor(now);
      this.runtime?.markDbRead(now);
      return this.schedule;
    } catch (error) {
      this.runtime?.markDbUnavailable("evaluation cursor unavailable", now);
      this.logFailure(error);
      return null;
    }
  }

  private async persistSchedule(): Promise<void> {
    if (!this.cursor || !this.schedule) return;
    try {
      await this.cursor.save(this.schedule);
      this.runtime?.markDbWrite();
    } catch (error) {
      // The intent table still blocks duplicate orders; only scheduling accuracy
      // is degraded, so this is reported without stopping the runner.
      this.logFailure(error);
    }
  }

  private async runCycle(): Promise<void> {
    const now = Date.now();
    // Reconciliation is independent of Play and of candles: it must keep
    // watching an open exchange position while entries are paused, and it must
    // still inspect the venue when the bot-control read fails.
    if (this.reconcile && now >= this.nextReconcileAt) {
      this.nextReconcileAt = now + this.config.getOrThrow<number>("RECONCILIATION_INTERVAL_MS");
      try {
        const snapshot = await this.reconcile.reconcile(now);
        await this.bots.publishSafety(snapshot);
      } catch (error) {
        this.logFailure(error);
      }
    }

    let enabled = false;
    try {
      enabled = await this.bots.isStrategyEnabled();
      this.runtime?.markDbRead(now);
    } catch (error) {
      // A database outage revokes entry readiness immediately; the runner keeps
      // polling so it can resume without a restart.
      this.runtime?.markDbUnavailable("bot control read failed", now);
      await this.logs?.record("error", "strategy_control_unavailable", {
        message: error instanceof Error ? error.message : String(error),
      }).catch(() => undefined);
      throw error;
    }

    const wasEnabled = this.strategyEnabled;
    this.strategyEnabled = enabled;
    if (enabled && !wasEnabled) {
      this.logger.log("Exchange strategy started");
      await this.logs?.record("info", "strategy_started", { mode: this.config.get("EXECUTION_MODE") });
    } else if (!enabled && wasEnabled) {
      this.logger.log("New strategy evaluations paused");
      await this.logs?.record("info", "strategy_stopped", {});
    }

    const schedule = await this.loadSchedule(now);
    if (!schedule) return;
    const decision = scheduleDecision(schedule, now, this.scheduleConfig());
    if (decision.kind === "expired") {
      await this.skipCandle(decision);
    }

    const entriesAllowed = this.runtime ? this.runtime.entriesAllowed() : true;
    const due = decision.kind === "due";
    const shouldEvaluate = enabled && due && entriesAllowed;
    const shouldManage = now >= this.nextPositionCheckAt;
    if (!due && !shouldManage) return;

    if (due && !shouldEvaluate && decision.kind === "due") {
      // The candle closed while the bot was unsafe or stopped. Consume it so a
      // stale signal can never be executed after Play or readiness returns.
      await this.consumeCandle(decision.candleOpenTime);
      if (!shouldManage) return;
    }

    if (shouldManage) {
      this.nextPositionCheckAt = now + this.config.getOrThrow<number>("MARKET_MONITOR_INTERVAL_MS");
    }

    try {
      const result = await this.trading.step(shouldEvaluate, shouldEvaluate);
      if (shouldEvaluate && decision.kind === "due") await this.consumeCandle(decision.candleOpenTime);
      if (result.action !== "NONE") {
        const executed = result.result?.executed === true ? result.result.event : null;
        await this.logs?.record("info", "strategy_execution", {
          action: result.action,
          reason: executed ? undefined : result.reason,
          tradeId: executed?.tradeId,
        });
      }
      this.logger.log(JSON.stringify({
        event: "strategy_execution",
        enabled,
        candleOpenTime: decision.kind === "due" ? decision.candleOpenTime : null,
        action: result.action,
        reason: result.reason ?? null,
      }));
    } catch (error) {
      const evaluation = shouldEvaluate && decision.kind === "due"
        ? await this.retryCandle(decision, error, now)
        : null;
      this.logFailure(error, evaluation ? { retryable: evaluation } : {});
    }
  }

  private async consumeCandle(candleOpenTime: number): Promise<void> {
    if (!this.schedule) return;
    this.schedule = {
      lastEvaluatedCandleOpenTime: candleOpenTime,
      attempts: 0,
      nextAttemptAt: 0,
    };
    await this.persistSchedule();
  }

  private async skipCandle(
    decision: Extract<ScheduleDecision, { kind: "expired" }>,
  ): Promise<void> {
    const skipped = decision.resumeAt - decision.candleOpenTime;
    this.logger.warn(JSON.stringify({
      event: "candle_evaluation_expired",
      candleOpenTime: decision.candleOpenTime,
      resumeAt: decision.resumeAt,
      skippedMs: skipped,
    }));
    void this.logs?.record("warn", "candle_evaluation_expired", {
      candleOpenTime: decision.candleOpenTime,
      resumeAt: decision.resumeAt,
      skippedMs: skipped,
    });
    // Advancing the cursor is not candle evidence: `lastCandleAt` must remain
    // tied to data actually observed.
    await this.consumeCandle(decision.resumeAt);
  }

  private async retryCandle(
    decision: Extract<ScheduleDecision, { kind: "due" }>,
    error: unknown,
    now: number,
  ): Promise<EvaluationFailure | null> {
    if (!this.schedule) return null;
    const config = this.scheduleConfig();
    const attempts = this.schedule.attempts + 1;
    if (classifyEvaluationFailure(error) === "permanent") {
      this.logger.error(JSON.stringify({
        event: "candle_evaluation_failed",
        candleOpenTime: decision.candleOpenTime,
        retryable: false,
        message: failureMessage(error),
        cause: failureCause(error),
      }));
      await this.consumeCandle(decision.candleOpenTime);
      return "permanent";
    }
    const delay = retryDelayMs(attempts, config);
    this.schedule = {
      lastEvaluatedCandleOpenTime: decision.candleOpenTime - config.durationMs,
      attempts,
      nextAttemptAt: now + delay,
    };
    await this.persistSchedule();
    this.logger.warn(JSON.stringify({
      event: "candle_evaluation_retry",
      candleOpenTime: decision.candleOpenTime,
      attempts,
      retryInMs: delay,
      message: failureMessage(error),
      cause: failureCause(error),
    }));
    return "retryable";
  }

  private logFailure(error: unknown, detail: { retryable?: EvaluationFailure } = {}): void {
    const entry = {
      message: failureMessage(error),
      cause: failureCause(error),
      errorName: error instanceof Error ? error.name : undefined,
      retryable: detail.retryable,
    };
    void this.logs?.record("error", "strategy_execution_error", entry);
    this.logger.error(JSON.stringify({
      event: "strategy_execution_error",
      ...entry,
    }));
  }
}
