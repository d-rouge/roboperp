import type { StrategyInstrument as Instrument, Issue, Requirements } from "@algo-trading/strategies/contracts";

export function strategyCapabilities(
  instrument: Instrument | null, executionMode: "paper" | "exchange" = "exchange",
) {
  return {
    instrument,
    executionMode,
    economicModel: "linear-usdc-perpetual",
    allowedDirections: ["long", "short"],
    candleStreams: instrument ? ["5m", "15m"].map((timeframe) => ({
      instrumentId: instrument.id, timeframe, priceSource: "trades",
      fields: ["open", "high", "low", "close", "volume"], volumeUnit: "base",
    })) : [],
    fundingHistory: false,
    strategyExits: false,
    protection: { fixedStop: true, fixedTarget: true, exchangeNative: true },
  };
}

export function compatibilityIssues(instrument: Instrument | null, requirements?: Requirements): Issue[] {
  const issues: Issue[] = [];
  const issue = (code: string, message: string) => issues.push({ path: "capabilities", code, message });
  if (!instrument) {
    issue("instrument_unverified", "Venue instrument metadata has not been verified.");
    return issues;
  }
  if (instrument.product !== "perpetual" || instrument.payoff !== "linear"
    || instrument.quantityUnit !== "base" || instrument.contractMultiplier !== "1"
    || instrument.quoteCurrency !== "USDC" || instrument.settlementCurrency !== "USDC") {
    issue("unsupported_economic_model", "Exchange execution requires a verified linear USDC perpetual with base quantities and multiplier 1.");
  }
  if (requirements?.requiresFunding) issue("funding_unavailable", "Funding history is not supported.");
  for (const stream of requirements?.streams ?? []) {
    if (!["5m", "15m"].includes(stream.timeframe) || stream.priceSource !== "trades"
      || stream.requiredFields.some((field) => !["open", "high", "low", "close", "volume"].includes(field))) {
      issue("stream_unsupported", `Stream ${stream.id} is not supported by the installed adapter.`);
    }
    if (Math.max(stream.minimumBars, stream.warmupBars) > 500) {
      issue("history_limit", `Stream ${stream.id} exceeds the adapter's 500-bar request limit.`);
    }
  }
  if (requirements?.directions.some((direction) => !["long", "short"].includes(direction))) {
    issue("direction_not_allowed", "The requested direction is not permitted.");
  }
  return issues;
}
