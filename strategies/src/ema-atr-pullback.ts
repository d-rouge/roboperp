import { atr, ema } from "./indicators.js";
import { validateEmaAtrParameters } from "./parameters.js";
import type { Candle, Direction, EmaAtrAnalysis, EmaAtrParameters, EmaAtrSignal } from "./contracts.js";

export class EmaAtrPullback {
  constructor(
    private readonly parameters: EmaAtrParameters,
    private readonly market: string,
  ) {
    validateEmaAtrParameters(parameters);
    if (!market) throw new Error("Market is required");
  }

  evaluate<C extends Candle>(trend: readonly C[], signal: readonly C[], now: number): EmaAtrSignal<C> | null {
    return this.analyze(trend, signal, now).signal;
  }

  analyze<C extends Candle>(trend: readonly C[], signal: readonly C[], now: number): EmaAtrAnalysis<C> {
    this.validateCandles(trend, 900_000, now);
    this.validateCandles(signal, 300_000, now);
    const { fastPeriod, slowPeriod, signalPeriod, atrPeriod } = this.parameters;
    const values = this.emptyAnalysis(trend, signal);
    if (trend.length < slowPeriod || signal.length < Math.max(signalPeriod + 1, atrPeriod + 1)) {
      return values;
    }
    const trendClose = trend.map((candle) => candle.close);
    const signalClose = signal.map((candle) => candle.close);
    const signalEma = ema(signalClose, signalPeriod);
    values.trendFastEma = ema(trendClose, fastPeriod).at(-1) ?? null;
    values.trendSlowEma = ema(trendClose, slowPeriod).at(-1) ?? null;
    values.signalEma = signalEma.at(-1) ?? null;
    values.previousSignalEma = signalEma.at(-2) ?? null;
    values.atr = atr(signal, atrPeriod).at(-1) ?? null;
    return this.resolveSignal(trend, signal, values, now);
  }

  advance<C extends Candle>(
    trend: readonly C[],
    signal: readonly C[],
    previous: EmaAtrAnalysis<C>,
    now: number,
  ): EmaAtrAnalysis<C> {
    this.validateCandles(trend, 900_000, now);
    this.validateCandles(signal, 300_000, now);
    const lastTrend = trend.at(-1);
    const lastSignal = signal.at(-1);
    const priorSignal = signal.at(-2);
    if (!lastTrend || !lastSignal || !priorSignal
      || previous.trendCloseTime === null || previous.signalCloseTime === null
      || previous.trendFastEma === null || previous.trendSlowEma === null
      || previous.signalEma === null || previous.previousSignalEma === null
      || previous.atr === null) {
      throw new Error("Indicators not initialized for update");
    }
    const trendChanged = lastTrend.closeTime === previous.trendCloseTime + 900_000;
    const signalChanged = lastSignal.closeTime === previous.signalCloseTime + 300_000;
    if ((!trendChanged && lastTrend.closeTime !== previous.trendCloseTime)
      || (!signalChanged && lastSignal.closeTime !== previous.signalCloseTime)
      || (signalChanged && priorSignal.closeTime !== previous.signalCloseTime)
      || (!trendChanged && !signalChanged)) {
      throw new Error("Discontinuous indicator update");
    }
    const values = this.emptyAnalysis(trend, signal);
    const { fastPeriod, slowPeriod, signalPeriod, atrPeriod } = this.parameters;
    values.trendFastEma = trendChanged
      ? previous.trendFastEma + (lastTrend.close - previous.trendFastEma)
        * 2 / (fastPeriod + 1)
      : previous.trendFastEma;
    values.trendSlowEma = trendChanged
      ? previous.trendSlowEma + (lastTrend.close - previous.trendSlowEma)
        * 2 / (slowPeriod + 1)
      : previous.trendSlowEma;
    values.previousSignalEma = signalChanged
      ? previous.signalEma : previous.previousSignalEma;
    values.signalEma = signalChanged
      ? previous.signalEma + (lastSignal.close - previous.signalEma)
        * 2 / (signalPeriod + 1)
      : previous.signalEma;
    const trueRange = Math.max(
      lastSignal.high - lastSignal.low,
      Math.abs(lastSignal.high - priorSignal.close),
      Math.abs(lastSignal.low - priorSignal.close),
    );
    values.atr = signalChanged
      ? (previous.atr * (atrPeriod - 1) + trueRange) / atrPeriod
      : previous.atr;
    return this.resolveSignal(trend, signal, values, now);
  }

  private emptyAnalysis<C extends Candle>(trend: readonly C[], signal: readonly C[]): MutableAnalysis<C> {
    return {
      trendCloseTime: trend.at(-1)?.closeTime ?? null,
      signalCloseTime: signal.at(-1)?.closeTime ?? null,
      trendFastEma: null,
      trendSlowEma: null,
      signalEma: null,
      previousSignalEma: null,
      atr: null,
      trendDirection: null,
      reason: "not_ready",
      signal: null,
    };
  }

  private resolveSignal<C extends Candle>(
    trend: readonly C[],
    signal: readonly C[],
    values: MutableAnalysis<C>,
    now: number,
  ): EmaAtrAnalysis<C> {
    const latest = signal.at(-1)!;
    const prior = signal.at(-2)!;
    const lastTrend = trend.at(-1)!;
    if (latest.closeTime - lastTrend.closeTime < 0
      || latest.closeTime - lastTrend.closeTime >= 900_000
      || now - latest.closeTime >= 300_000) {
      throw new Error("Strategy candles are not synchronized or are stale");
    }
    const fast = values.trendFastEma;
    const slow = values.trendSlowEma;
    const currentEma = values.signalEma;
    const previousEma = values.previousSignalEma;
    const currentAtr = values.atr;
    if (fast == null || slow == null || currentEma == null || previousEma == null
      || currentAtr == null || currentAtr <= 0) return values;
    if (fast === slow) {
      values.reason = "no_trend";
      return values;
    }
    values.trendDirection = fast > slow ? "LONG" : "SHORT";
    if (prior.low > previousEma || prior.high < previousEma) {
      values.reason = "no_pullback";
      return values;
    }

    let direction: Direction;
    if (fast > slow && latest.close > currentEma && latest.close > prior.high) {
      direction = "LONG";
    } else if (fast < slow && latest.close < currentEma && latest.close < prior.low) {
      direction = "SHORT";
    } else {
      values.reason = "no_breakout";
      return values;
    }
    values.reason = "signal";
    values.signal = {
      id: `${this.market}:${latest.openTime}:${direction}`,
      market: this.market,
      direction,
      candle: latest,
      previousCandle: prior,
      trendCloseTime: lastTrend.closeTime,
      indicators: {
        trendFastEma: fast,
        trendSlowEma: slow,
        signalEma: currentEma,
        previousSignalEma: previousEma,
        atr: currentAtr,
      },
    };
    return values;
  }

  private validateCandles(candles: readonly Candle[], duration: number, now: number): void {
    if (!Number.isSafeInteger(now) || !Array.isArray(candles)) {
      throw new Error("Invalid timestamp or candle series");
    }
    for (let index = 0; index < candles.length; index++) {
      const candle = candles[index];
      if (!candle || !Number.isSafeInteger(candle.openTime)
        || candle.openTime % duration !== 0 || candle.closeTime !== candle.openTime + duration
        || candle.closeTime > now || (index > 0 && candle.openTime !== candles[index - 1].closeTime)
        || ![candle.open, candle.high, candle.low, candle.close].every(
          (value) => Number.isFinite(value) && value > 0,
        )
        || candle.low > Math.min(candle.open, candle.close)
        || candle.high < Math.max(candle.open, candle.close)) {
        throw new Error(`Incomplete or discontinuous ${duration / 60_000}m candles`);
      }
    }
  }
}

type MutableAnalysis<C extends Candle> = {
  -readonly [Key in keyof EmaAtrAnalysis<C>]: EmaAtrAnalysis<C>[Key];
};
