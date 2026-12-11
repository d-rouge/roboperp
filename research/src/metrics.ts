import type { BacktestMetrics, BacktestTrade, MissedSignal } from "./types.js";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function seedFrom(hash: string): number {
  return parseInt(hash.slice(0, 8), 16) >>> 0;
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * fraction)));
  return sorted[index];
}

export function bootstrapInterval(
  values: readonly number[], seed: string, iterations = 2_000,
): [number, number] | null {
  if (values.length < 2) return null;
  const random = mulberry32(seedFrom(seed));
  const means: number[] = [];
  for (let run = 0; run < iterations; run++) {
    let total = 0;
    for (let index = 0; index < values.length; index++) {
      total += values[Math.floor(random() * values.length)];
    }
    means.push(total / values.length);
  }
  means.sort((left, right) => left - right);
  return [percentile(means, 0.025), percentile(means, 0.975)];
}

export function metricsFor(
  trades: readonly BacktestTrade[],
  missed: readonly MissedSignal[],
  initialCapitalUsd: number,
  datasetHash: string,
): BacktestMetrics {
  const net = trades.map((trade) => trade.netPnl);
  const wins = trades.filter((trade) => trade.netPnl > 0);
  const losses = trades.filter((trade) => trade.netPnl < 0);
  const grossProfit = wins.reduce((total, trade) => total + trade.netPnl, 0);
  const grossLoss = losses.reduce((total, trade) => total + trade.netPnl, 0);
  let equity = initialCapitalUsd;
  let peak = initialCapitalUsd;
  let maxDrawdown = 0;
  for (const trade of trades) {
    equity += trade.netPnl;
    peak = Math.max(peak, equity);
    if (peak > 0) maxDrawdown = Math.max(maxDrawdown, (peak - equity) / peak);
  }
  const sorted = [...net].sort((left, right) => left - right);
  const tailCount = Math.max(1, Math.ceil(sorted.length * 0.05));
  const cvar95 = sorted.length
    ? sorted.slice(0, tailCount).reduce((total, value) => total + value, 0) / tailCount
    : 0;
  const expectancyUsd = net.length ? net.reduce((total, value) => total + value, 0) / net.length : 0;
  const rValues = trades.map((trade) => trade.rMultiple);
  return {
    tradeCount: trades.length,
    wins: wins.length,
    losses: losses.length,
    netPnlUsd: net.reduce((total, value) => total + value, 0),
    grossProfitUsd: grossProfit,
    grossLossUsd: grossLoss,
    profitFactor: grossLoss < 0 ? grossProfit / Math.abs(grossLoss)
      : grossProfit > 0 ? Number.POSITIVE_INFINITY : null,
    expectancyUsd,
    expectancyR: rValues.length
      ? rValues.reduce((total, value) => total + value, 0) / rValues.length : 0,
    expectancyRInterval95: bootstrapInterval(rValues, datasetHash),
    maxDrawdownPct: maxDrawdown,
    worstTradeUsd: sorted[0] ?? 0,
    cvar95Usd: cvar95,
    averageExposureMs: trades.length
      ? trades.reduce((total, trade) => total + (trade.exitTime - trade.entryTime), 0) / trades.length
      : 0,
    turnoverUsd: trades.reduce((total, trade) =>
      total + (trade.entryPrice + trade.exitPrice) * trade.quantity, 0),
    feesUsd: trades.reduce((total, trade) => total + trade.fee, 0),
    fundingUsd: trades.reduce((total, trade) => total + trade.funding, 0),
    stopCount: trades.filter((trade) => trade.reason === "STOP").length,
    targetCount: trades.filter((trade) => trade.reason === "TARGET").length,
    endOfDataCount: trades.filter((trade) => trade.reason === "END_OF_DATA").length,
    executionShortfallUsd: trades.reduce((total, trade) =>
      total + trade.executionShortfallUsd, 0),
    missedSignals: missed.length,
    fundingIncompleteTrades: trades.filter((trade) => trade.fundingIncomplete).length,
    tradeOhlcStopTrades: trades.filter((trade) => trade.stopBasis === "trade").length,
  };
}
