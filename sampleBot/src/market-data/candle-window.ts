import type { CandleInterval, MarketCandle } from "./market-data.types.js";

export const CANDLE_DURATION_MS: Record<CandleInterval, number> = {
  "5m": 300_000,
  "15m": 900_000,
};

export class CandleHistoryError extends Error {
  constructor(message: string, readonly receivedBars: number) {
    super(message);
  }
}

export function candleWindow(interval: CandleInterval, count: number, now: number) {
  if (!Number.isSafeInteger(count) || count < 1 || count > 500) {
    throw new RangeError("Candle count must be between 1 and 500");
  }
  const duration = CANDLE_DURATION_MS[interval];
  if (!duration || !Number.isSafeInteger(now) || now < duration) {
    throw new RangeError("Invalid interval or timestamp");
  }
  const endBoundary = Math.floor(now / duration) * duration;
  const startTime = endBoundary - count * duration;
  if (startTime < 0) throw new RangeError("Requested history precedes the Unix epoch");
  return { duration, startTime, endBoundary };
}

export function validateCandleWindow(
  candles: readonly MarketCandle[], interval: CandleInterval, count: number, now: number,
): void {
  const { startTime, duration } = candleWindow(interval, count, now);
  if (candles.length !== count) {
    throw new CandleHistoryError(`Incomplete ${interval} history: expected ${count} candles, received ${candles.length}`, candles.length);
  }
  for (const [index, candle] of candles.entries()) {
    const openTime = startTime + index * duration;
    if (candle.openTime !== openTime || candle.closeTime !== openTime + duration) {
      throw new CandleHistoryError(`Discontinuous or incomplete ${interval} candle at ${openTime}`, candles.length);
    }
    if (![candle.open, candle.high, candle.low, candle.close].every((value) => Number.isFinite(value) && value > 0)
      || !Number.isFinite(candle.volume) || candle.volume < 0
      || !Number.isSafeInteger(candle.trades) || candle.trades < 0
      || candle.low > Math.min(candle.open, candle.close)
      || candle.high < Math.max(candle.open, candle.close) || candle.low > candle.high) {
      throw new Error(`Invalid ${interval} candle OHLC or trade count at ${openTime}`);
    }
  }
}
