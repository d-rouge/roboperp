import { Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { BotsService } from "../bots/bots.service.js";
import { PaperTradingService } from "./paper-trading.service.js";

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
    } else if (stopped) {
      this.logger.log("New strategy evaluations paused");
    }

    if (!shouldEvaluate && !shouldCheckPosition) return;
    if (shouldEvaluate) this.nextStrategyRunAt = now + STRATEGY_INTERVAL_MS;
    if (shouldCheckPosition) {
      this.nextPositionCheckAt = now + this.config.getOrThrow<number>("MARKET_MONITOR_INTERVAL_MS");
    }

    const result = await this.trading.step(shouldEvaluate, shouldEvaluate);
    this.logger.log(JSON.stringify({
      event: "strategy_execution",
      enabled,
      action: result.action,
      reason: result.reason ?? null,
    }));
  }

  private logFailure(error: unknown): void {
    const failure = error instanceof Error ? error : new Error(String(error));
    this.logger.error(JSON.stringify({
      event: "strategy_execution_error",
      message: failure.message,
    }));
  }
}
