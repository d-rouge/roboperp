import type { Candle } from "./contracts.js";

export function ema(values: readonly number[], period: number): (number | null)[] {
  const result: (number | null)[] = Array(values.length).fill(null);
  if (values.length < period) return result;
  let current = values.slice(0, period).reduce((sum, value) => sum + value, 0) / period;
  result[period - 1] = current;
  for (let index = period; index < values.length; index++) {
    current += (values[index] - current) * (2 / (period + 1));
    result[index] = current;
  }
  return result;
}

export function atr(candles: readonly Candle[], period: number): (number | null)[] {
  const result: (number | null)[] = Array(candles.length).fill(null);
  if (candles.length <= period) return result;
  const ranges = candles.slice(1).map((candle, index) =>
    Math.max(
      candle.high - candle.low,
      Math.abs(candle.high - candles[index].close),
      Math.abs(candle.low - candles[index].close),
    ));
  let current = ranges.slice(0, period).reduce((sum, range) => sum + range, 0) / period;
  result[period] = current;
  for (let index = period + 1; index < candles.length; index++) {
    current = (current * (period - 1) + ranges[index - 1]) / period;
    result[index] = current;
  }
  return result;
}
