import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { emaAtrPullbackDefinition } from "@algo-trading/strategies";
import { randomUUID } from "node:crypto";
import { CandleCacheService, candleRevision, type CachedCandle, type CandleStream } from "./candle-cache.service.js";
import { candleWindow, validateCandleWindow } from "./candle-window.js";
import { HyperliquidMarketDataAdapter } from "./hyperliquid-market-data.adapter.js";
import type { CandleInterval } from "./market-data.types.js";

@Injectable()
export class CandleHistoryService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(CandleHistoryService.name);
  private readonly consumerId: string = randomUUID();
  private timer: ReturnType<typeof setInterval> | null = null;
  private renewal: Promise<void> | null = null;

  constructor(
    private readonly market: HyperliquidMarketDataAdapter,
    private readonly cache: CandleCacheService,
    private readonly config: ConfigService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.renew();
    this.timer = setInterval(() => {
      if (!this.renewal) this.renewal = this.renew().finally(() => { this.renewal = null; });
    }, 60_000);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.renewal) await this.renewal;
    // Leases expire naturally, including after abrupt process termination.
  }

  private async requirements() {
    const instrument = await this.market.getVerifiedInstrument();
    if (instrument.product === "spot") return { instrument, trend: 200, signal: 120 };
    const setup = emaAtrPullbackDefinition.init({
      instanceId: this.consumerId,
      instrument,
      parameters: {
        fastPeriod: this.config.getOrThrow<number>("TREND_FAST_EMA"),
        slowPeriod: this.config.getOrThrow<number>("TREND_SLOW_EMA"),
        signalPeriod: this.config.getOrThrow<number>("SIGNAL_EMA"),
        atrPeriod: this.config.getOrThrow<number>("ATR_PERIOD"),
        trendTimeframe: "15m", entryTimeframe: "5m",
      },
    });
    if (!setup.ok) throw new Error(`Invalid active history requirements: ${JSON.stringify(setup.issues)}`);
    const bars = (id: string) => {
      const stream = setup.value.requirements.streams.find((item) => item.id === id);
      if (!stream) throw new Error(`Missing history stream ${id}`);
      return Math.max(stream.minimumBars, stream.warmupBars);
    };
    return { instrument, trend: bars("trend"), signal: bars("entry") };
  }

  private async renew(): Promise<void> {
    try {
      const { instrument, trend, signal } = await this.requirements();
      const streams: [CandleInterval, number][] = [["15m", trend], ["5m", signal]];
      await Promise.all(streams.map(async ([timeframe, bars]) => {
        await this.cache.retain({ instrumentId: instrument.id, timeframe, priceSource: "trades" }, this.consumerId, bars);
      }));
    } catch (error) {
      this.logger.error(JSON.stringify({
        event: "candle_retention_error", message: error instanceof Error ? error.message : String(error),
      }));
    }
  }

  getTopOfBook(now?: number) {
    return this.market.getTopOfBook(now);
  }

  async loadInitialCandles(now = Date.now(), forceRefresh = false) {
    const { trend: trendBars, signal: signalBars } = await this.requirements();
    const trend = await this.getClosedCandles("15m", trendBars, now, this.market, this.consumerId, forceRefresh);
    const signal = await this.getClosedCandles("5m", signalBars, now, this.market, this.consumerId, forceRefresh);
    return { trend, signal };
  }

  async getClosedCandles(
    interval: CandleInterval, count: number, now = Date.now(),
    adapter = this.market, consumerId: string = this.consumerId,
    forceRefresh = false,
  ): Promise<CachedCandle[]> {
    const { startTime, endBoundary, duration } = candleWindow(interval, count, now);
    const instrument = await adapter.getVerifiedInstrument();
    const stream: CandleStream = { instrumentId: instrument.id, timeframe: interval, priceSource: "trades" };
    const retentionMs = await this.cache.retain(stream, consumerId, count);
    const cached = await this.cache.read(stream, startTime, endBoundary);
    const byOpen = new Map(cached.map((candle) => [candle.openTime, candle]));
    for (const candle of cached) {
      validateCandleWindow([candle], interval, 1, candle.closeTime);
      if (!Number.isSafeInteger(candle.sourceObservedAt) || candle.sourceObservedAt < candle.closeTime
        || candle.sourceObservedAt > Date.now() || candle.revision !== candleRevision(candle)) {
        throw new Error(`Invalid cached candle provenance at ${candle.openTime}`);
      }
    }
    const refreshStart = endBoundary - Math.min(2, count) * duration;
    const ranges: { start: number; count: number }[] = [];
    for (let open = startTime; open < endBoundary; open += duration) {
      if (!forceRefresh && byOpen.has(open) && open < refreshStart) continue;
      const previous = ranges.at(-1);
      if (previous && previous.start + previous.count * duration === open) previous.count++;
      else ranges.push({ start: open, count: 1 });
    }
    for (const range of ranges) {
      const requestedAt = Date.now();
      const candles = await adapter.getClosedCandles(interval, range.count, range.start + range.count * duration);
      const observedAt = Date.now();
      await this.cache.save(stream, candles, retentionMs, requestedAt, observedAt);
    }
    if (ranges.length) await this.cache.retain(stream, consumerId, count);
    // Re-read after upserts so concurrent newer exchange observations win.
    const result = await this.cache.read(stream, startTime, endBoundary);
    validateCandleWindow(result, interval, count, now);
    return result.map(({ openTime, closeTime, open, high, low, close, volume, trades, sourceObservedAt, revision }) => ({
      openTime, closeTime, open, high, low, close, volume, trades, sourceObservedAt, revision,
    }));
  }
}
