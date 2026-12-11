import { Injectable, Logger, Optional, type OnModuleDestroy } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { StrategyService } from "../strategy/strategy.service.js";
import type { StrategyAnalysis } from "../strategy/strategy.types.js";
import { CandleHistoryService } from "./candle-history.service.js";
import type { CandleInterval, MarketCandle } from "./market-data.types.js";
import { BotLogService } from "../observability/bot-log.service.js";

@Injectable()
export class MarketMonitorService implements OnModuleDestroy {
  private readonly logger = new Logger(MarketMonitorService.name);
  private marketName: string | null = null;
  private trend: MarketCandle[] = [];
  private signal: MarketCandle[] = [];
  private analysis: StrategyAnalysis | null = null;
  private running = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<void> | null = null;
  private lastPollAt: number | null = null;
  private lastError: string | null = null;

  constructor(
    private readonly market: CandleHistoryService,
    private readonly strategy: StrategyService,
    private readonly config: ConfigService,
    @Optional() private readonly logs?: BotLogService,
  ) {}

  start(): void {
    if (this.running) return;
    this.selectMarket();
    this.running = true;
    const interval = this.config.getOrThrow<number>("MARKET_MONITOR_INTERVAL_MS");
    this.logger.log(JSON.stringify({
      event: "market_monitor_started",
      market: this.marketName,
      intervalMs: interval,
      mode: "read_only",
    }));
    void this.logs?.record("info", "market_monitor_started", {
      market: this.marketName, intervalMs: interval,
    });
    this.schedule(0);
  }

  async poll(now = Date.now()): Promise<void> {
    this.lastPollAt = now;
    this.lastError = null;
    this.selectMarket();
    const [candles, book] = await Promise.allSettled([
      this.refreshCandles(now),
      this.market.getTopOfBook(),
    ]);
    if (candles.status === "rejected") this.logFailure("candles", candles.reason);
    if (book.status === "rejected") {
      this.logFailure("book", book.reason);
    } else {
      const quote = book.value;
      this.logger.log(JSON.stringify({
        event: "price_read",
        market: this.marketName,
        timestamp: new Date(quote.timestamp).toISOString(),
        bid: quote.bid,
        ask: quote.ask,
        mid: (quote.bid + quote.ask) / 2,
        spread: quote.ask - quote.bid,
        bidSize: quote.bidSize,
        askSize: quote.askSize,
      }));
    }
  }

  private selectMarket(): void {
    const market = this.config.getOrThrow<string>("MARKET");
    if (market === this.marketName) return;
    this.marketName = market;
    this.trend = [];
    this.signal = [];
    this.analysis = null;
  }

  async onModuleDestroy(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    if (this.inFlight) await this.inFlight;
  }

  /**
   * Read-only observability only: the monitor never sends orders or gates
   * entries. Status exposes its freshness so a silent monitor is visible.
   */
  freshness(now = Date.now()): {
    running: boolean;
    lastPollAt: number | null;
    ageMs: number | null;
    lastError: string | null;
  } {
    return {
      running: this.running,
      lastPollAt: this.lastPollAt,
      ageMs: this.lastPollAt === null ? null : Math.max(0, now - this.lastPollAt),
      lastError: this.lastError,
    };
  }

  private schedule(delay: number): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      this.inFlight = this.poll().catch((error: unknown) => {
        this.logFailure("monitor", error);
      }).finally(() => {
        this.inFlight = null;
        if (this.running) this.schedule(this.config.getOrThrow<number>("MARKET_MONITOR_INTERVAL_MS"));
      });
    }, delay);
  }

  private async refreshCandles(now: number): Promise<void> {
    if (!this.trend.length || !this.signal.length) {
      await this.reload(now, "initial");
      return;
    }
    const expectedTrendClose = Math.floor(now / 900_000) * 900_000;
    const expectedSignalClose = Math.floor(now / 300_000) * 300_000;
    const lastTrendClose = this.trend.at(-1)!.closeTime;
    const lastSignalClose = this.signal.at(-1)!.closeTime;
    if (expectedTrendClose < lastTrendClose || expectedSignalClose < lastSignalClose) {
      throw new Error("Local clock precedes the last processed candle");
    }
    if (expectedTrendClose - lastTrendClose > 900_000
      || expectedSignalClose - lastSignalClose > 300_000) {
      this.logger.warn(JSON.stringify({
        event: "market_gap",
        trendLastCloseTime: lastTrendClose,
        signalLastCloseTime: lastSignalClose,
      }));
      void this.logs?.record("warn", "market_gap", {
        trendLastCloseTime: lastTrendClose, signalLastCloseTime: lastSignalClose,
      });
      await this.reload(now, "resync");
      return;
    }

    const nextTrend = expectedTrendClose > lastTrendClose
      ? await this.refreshInterval("15m", this.trend, now)
      : this.trend;
    if (!nextTrend) {
      await this.reload(now, "resync");
      return;
    }
    const nextSignal = expectedSignalClose > lastSignalClose
      ? await this.refreshInterval("5m", this.signal, now)
      : this.signal;
    if (!nextSignal) {
      await this.reload(now, "resync");
      return;
    }
    if (nextTrend === this.trend && nextSignal === this.signal) return;
    if (!this.analysis) throw new Error("Missing monitor indicator state");
    const analysis = this.strategy.advance(nextTrend, nextSignal, this.analysis, now);
    this.commit(nextTrend, nextSignal, analysis, "update");
  }

  private async refreshInterval(
    interval: CandleInterval,
    current: MarketCandle[],
    now: number,
  ): Promise<MarketCandle[] | null> {
    const latest = await this.market.getClosedCandles(interval, 2, now);
    if (latest[0].closeTime !== current.at(-1)!.closeTime
      || latest[1].openTime !== current.at(-1)!.closeTime) {
      throw new Error(`Discontinuous ${interval} update`);
    }
    const previous = current.at(-1)!;
    if (latest[0].open !== previous.open || latest[0].high !== previous.high
      || latest[0].low !== previous.low || latest[0].close !== previous.close
      || latest[0].volume !== previous.volume || latest[0].trades !== previous.trades) {
      this.logger.warn(JSON.stringify({
        event: "market_revision",
        interval,
        candleOpenTime: previous.openTime,
      }));
      void this.logs?.record("warn", "market_revision", {
        interval, candleOpenTime: previous.openTime,
      });
      return null;
    }
    return [...current.slice(1), latest[1]];
  }

  private async reload(now: number, phase: "initial" | "resync"): Promise<void> {
    const { trend, signal } = await this.market.loadInitialCandles(now, phase === "resync");
    const analysis = this.strategy.analyze(trend, signal, now);
    this.commit(trend, signal, analysis, phase);
  }

  private commit(
    trend: MarketCandle[],
    signal: MarketCandle[],
    analysis: StrategyAnalysis,
    phase: "initial" | "update" | "resync",
  ): void {
    this.trend = trend;
    this.signal = signal;
    this.analysis = analysis;
    this.logIndicators(analysis, trend.at(-1)!, signal.at(-1)!, phase);
  }

  private logIndicators(
    analysis: StrategyAnalysis,
    trendCandle: MarketCandle,
    signalCandle: MarketCandle,
    phase: "initial" | "update" | "resync",
  ): void {
    this.logger.log(JSON.stringify({
      event: "indicators",
      phase,
      market: this.marketName,
      trend: {
        interval: "15m",
        closedAt: new Date(trendCandle.closeTime).toISOString(),
        close: trendCandle.close,
        emaFast: analysis.trendFastEma,
        emaSlow: analysis.trendSlowEma,
        direction: analysis.trendDirection,
      },
      signal: {
        interval: "5m",
        closedAt: new Date(signalCandle.closeTime).toISOString(),
        open: signalCandle.open,
        high: signalCandle.high,
        low: signalCandle.low,
        close: signalCandle.close,
        volume: signalCandle.volume,
        trades: signalCandle.trades,
        ema: analysis.signalEma,
        previousEma: analysis.previousSignalEma,
        atr: analysis.atr,
        reason: analysis.reason,
        signalId: analysis.signal?.id ?? null,
      },
    }));
  }

  private logFailure(source: string, error: unknown): void {
    const failure = error instanceof Error ? error : new Error(String(error));
    this.lastError = `${source}: ${failure.message}`;
    this.logger.error(JSON.stringify({
      event: "market_monitor_error",
      source,
      message: failure.message,
      cause: failure.cause instanceof Error ? failure.cause.message : undefined,
    }));
    void this.logs?.record("error", "market_monitor_error", {
      source,
      message: failure.message,
      cause: failure.cause instanceof Error ? failure.cause.message : undefined,
    });
  }
}
