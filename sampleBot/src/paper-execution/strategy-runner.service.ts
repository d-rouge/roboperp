import { Injectable, Logger, Optional, type OnModuleDestroy } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { BotsService } from "../bots/bots.service.js";
import { PaperTradingService } from "./paper-trading.service.js";
import { BotLogService } from "../observability/bot-log.service.js";

const STRATEGY_INTERVAL_MS = 5 * 60 * 1000;
const CONTROL_POLL_INTERVAL_MS = 1000;

@Injectable()
export class StrategyRunnerService implements OnModuleDestroy {
  private readonly logger = new Logger(StrategyRunnerService.name);
  private running = false;
  private strategyEnabled = false;
  private nextStrategyRunAt = 0;
  private nextPositionCheckAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly bots: BotsService,
    private readonly trading: PaperTradingService,
    private readonly config: ConfigService,
    @Optional() private readonly logs?: BotLogService,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.logger.log("Exchange executor ready; waiting for Play");
    this.schedule(0);
  }

  async onModuleDestroy(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    if (this.inFlight) await this.inFlight;
  }

  private schedule(delay: number): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      this.inFlight = this.runCycle()
        .catch((error: unknown) => this.logFailure(error))
        .finally(() => {
          this.inFlight = null;
          if (this.running) this.schedule(CONTROL_POLL_INTERVAL_MS);
        });
    }, delay);
  }

  private async runCycle(): Promise<void> {
    const enabled = await this.bots.isStrategyEnabled();
    const now = Date.now();
    const wasEnabled = this.strategyEnabled;
    const started = enabled && !wasEnabled;
    const stopped = !enabled && wasEnabled;
    const shouldEvaluate = enabled && (started || now >= this.nextStrategyRunAt);
    const shouldCheckPosition = now >= this.nextPositionCheckAt;
    this.strategyEnabled = enabled;

    if (started) {
      this.logger.log("Exchange strategy started");
      await this.logs?.record("info", "strategy_started", { mode: this.config.get("EXECUTION_MODE") });
    } else if (stopped) {
      this.logger.log("New strategy evaluations paused");
      await this.logs?.record("info", "strategy_stopped", {});
    }

    if (!shouldEvaluate && !shouldCheckPosition) return;
    if (shouldEvaluate) this.nextStrategyRunAt = now + STRATEGY_INTERVAL_MS;
    if (shouldCheckPosition) {
      this.nextPositionCheckAt = now + this.config.getOrThrow<number>("MARKET_MONITOR_INTERVAL_MS");
    }

    const result = await this.trading.step(shouldEvaluate, shouldEvaluate);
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
      action: result.action,
      reason: result.reason ?? null,
    }));
  }

  private logFailure(error: unknown): void {
    const failure = error instanceof Error ? error : new Error(String(error));
    void this.logs?.record("error", "strategy_execution_error", { message: failure.message });
    this.logger.error(JSON.stringify({
      event: "strategy_execution_error",
      message: failure.message,
    }));
  }
}
