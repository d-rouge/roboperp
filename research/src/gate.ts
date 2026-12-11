import type { BacktestReport, GateResult, Preregistration } from "./types.js";

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Release gate for a holdout report.
 *
 * The report must be a holdout-only run (`usedForTuning: false`) whose dataset,
 * strategy version, parameters and costs match the pre-registration. Thresholds
 * are evaluated mechanically; passing this gate is an engineering result, not a
 * profitability claim.
 */
export function evaluateGate(
  report: BacktestReport,
  prereg: Preregistration,
): GateResult {
  const reasons: string[] = [];
  if (!prereg.id || !prereg.hypothesis?.trim() || prereg.version < 1) {
    reasons.push("pre-registration identity and hypothesis are required");
  }
  if (prereg.template) {
    reasons.push("pre-registration is still a template");
  }
  if (report.usedForTuning) {
    reasons.push("holdout report was used for tuning");
  }
  if (report.config.strategyId !== prereg.strategy.id) {
    reasons.push("strategy id does not match the pre-registration");
  }
  if (report.config.strategyVersion !== prereg.strategy.implementationVersion) {
    reasons.push("strategy implementation version does not match the pre-registration");
  }
  for (const [key, expected] of Object.entries(prereg.strategy.parameters)) {
    const actual = (report.config.parameters as Record<string, unknown>)[key];
    if (actual !== expected) {
      reasons.push(`parameter ${key} is ${String(actual)}, expected ${String(expected)}`);
    }
  }
  if (report.dataset.network !== prereg.dataset.network
    || report.dataset.market !== prereg.dataset.market) {
    reasons.push("dataset network or market does not match the pre-registration");
  }
  if (prereg.dataset.hash && report.dataset.hash !== prereg.dataset.hash) {
    reasons.push("dataset hash does not match the pre-registration");
  }
  if (report.dataset.from < prereg.dataset.holdoutStart
    || report.dataset.to > prereg.dataset.holdoutEnd) {
    reasons.push("report is not confined to the pre-registered holdout window");
  }
  if (report.config.feeBps !== prereg.costs.feeBps) {
    reasons.push("fee assumption does not match the pre-registration");
  }
  if (prereg.costs.fundingIncluded !== true) {
    reasons.push("pre-registration must include funding costs");
  }
  if (report.metrics.fundingIncompleteTrades > 0) {
    reasons.push("some trades lack funding evidence");
  }
  if (report.metrics.tradeOhlcStopTrades > 0 && !prereg.costs.allowTradeOhlcStops) {
    reasons.push("trade-OHLC stop fallback was not approved in the pre-registration");
  }
  if (report.metrics.endOfDataCount > 0) {
    reasons.push("a trade remained open at the end of the dataset");
  }
  if (report.metrics.tradeCount < prereg.thresholds.minTrades) {
    reasons.push(`only ${report.metrics.tradeCount} trades; minimum is ${prereg.thresholds.minTrades}`);
  }
  if (report.metrics.expectancyR < prereg.thresholds.minExpectancyR) {
    reasons.push(`expectancy R ${report.metrics.expectancyR.toFixed(4)} is below ${prereg.thresholds.minExpectancyR}`);
  }
  const lower = report.metrics.expectancyRInterval95?.[0];
  if (!finite(lower) || lower < prereg.thresholds.minBootstrapLowerR) {
    reasons.push("bootstrap lower bound is below the pre-registered threshold");
  }
  if (report.metrics.profitFactor === null
    || report.metrics.profitFactor < prereg.thresholds.minProfitFactor) {
    reasons.push("profit factor is below the pre-registered threshold");
  }
  if (report.metrics.maxDrawdownPct > prereg.thresholds.maxDrawdownPct) {
    reasons.push("drawdown exceeds the pre-registered threshold");
  }
  const worstR = report.trades.length
    ? Math.min(...report.trades.map((trade) => trade.rMultiple)) : 0;
  if (worstR < -Math.abs(prereg.thresholds.maxWorstTradeR)) {
    reasons.push("worst trade exceeds the pre-registered tail-loss threshold");
  }
  return {
    passed: reasons.length === 0,
    reasons,
    checked: {
      preregistration: prereg.id,
      datasetHash: report.dataset.hash,
      tradeCount: report.metrics.tradeCount,
      expectancyR: report.metrics.expectancyR,
      expectancyRInterval95: report.metrics.expectancyRInterval95,
      profitFactor: report.metrics.profitFactor,
      maxDrawdownPct: report.metrics.maxDrawdownPct,
      worstTradeR: worstR,
    },
  };
}
