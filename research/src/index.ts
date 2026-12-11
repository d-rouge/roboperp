export * from "./types.js";
export { validateDataset, datasetHash, aggregate15m, fundingBetween, nearestBook } from "./dataset.js";
export { runBacktest, type BacktestOptions } from "./backtest.js";
export { metricsFor, bootstrapInterval } from "./metrics.js";
export { evaluateGate } from "./gate.js";
export {
  compareForward, tradesFromJournal, type ForwardTrade, type ForwardComparison,
} from "./forward-compare.js";
