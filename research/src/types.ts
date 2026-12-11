export interface Candle {
  openTime: number;
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
  /** Mark-price OHLC when the dataset recorded it. */
  markOpen?: number;
  markHigh?: number;
  markLow?: number;
  markClose?: number;
}

export interface FundingPoint {
  time: number;
  rate: number;
}

export interface BookLevel {
  px: number;
  sz: number;
}

export interface BookSnapshot {
  time: number;
  bid: BookLevel[];
  ask: BookLevel[];
}

export interface MissingBar {
  openTime: number;
  reason: string;
}

export interface DatasetProvenance {
  source: string;
  fetchedAt: string;
  revisions: string[];
  notes: string[];
}

export interface DatasetMeta {
  id: string;
  version: string;
  createdAt: string;
  network: "mainnet" | "testnet";
  market: string;
  source: string;
  /** Hash of the canonical dataset body; optional for drafts. */
  datasetHash?: string;
  provenance: DatasetProvenance;
  assumptions: string[];
}

export interface ResearchDataset {
  meta: DatasetMeta;
  candles5m: Candle[];
  funding: FundingPoint[];
  books: BookSnapshot[];
  missingBars: MissingBar[];
}

export type Direction = "LONG" | "SHORT";

export interface StrategySignal {
  id: string;
  market: string;
  direction: Direction;
  candle: Candle;
  previousCandle: Candle;
  trendCloseTime: number;
  indicators: {
    trendFastEma: number;
    trendSlowEma: number;
    signalEma: number;
    previousSignalEma: number;
    atr: number;
  };
}

export interface StrategyAnalysis {
  trendCloseTime: number | null;
  signalCloseTime: number | null;
  reason: string;
  signal: StrategySignal | null;
}

export interface StrategyLike {
  analyze(
    trend: readonly Candle[],
    signal: readonly Candle[],
    now: number,
  ): StrategyAnalysis;
}

export type StopBasis = "mark" | "trade";

export interface BacktestConfig {
  strategyId: string;
  strategyVersion: string;
  parameters: {
    fastPeriod: number;
    slowPeriod: number;
    signalPeriod: number;
    atrPeriod: number;
    trendBars: number;
    entryBars: number;
  };
  initialCapitalUsd: number;
  riskPerTrade: number;
  leverage: number;
  maxNotionalUsd: number;
  feeBps: number;
  slippageBps: number;
  latencyMs: number;
  stopAtrMultiplier: number;
  targetRMultiplier: number;
  cooldownCandles: number;
  maxTradesPerDay: number;
  sizeDecimals: number;
  stopBasis: StopBasis;
  allowTradeOhlcStops: boolean;
}

export interface TradeFill {
  price: number;
  quantity: number;
  /** Observed book depth was enough for the full requested size. */
  complete: boolean;
  source: "book" | "candle_open";
}

export interface BacktestTrade {
  tradeId: string;
  direction: Direction;
  signalTime: number;
  decisionPrice: number;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  fee: number;
  funding: number;
  grossPnl: number;
  netPnl: number;
  rMultiple: number;
  reason: "STOP" | "TARGET" | "END_OF_DATA";
  entrySource: TradeFill["source"];
  stopBasis: StopBasis;
  entryCandleAmbiguity: boolean;
  fundingIncomplete: boolean;
  executionShortfallUsd: number;
}

export interface MissedSignal {
  signalId: string;
  time: number;
  direction: Direction;
  reason: string;
}

export interface BacktestMetrics {
  tradeCount: number;
  wins: number;
  losses: number;
  netPnlUsd: number;
  grossProfitUsd: number;
  grossLossUsd: number;
  profitFactor: number | null;
  expectancyUsd: number;
  expectancyR: number;
  expectancyRInterval95: [number, number] | null;
  maxDrawdownPct: number;
  worstTradeUsd: number;
  cvar95Usd: number;
  averageExposureMs: number;
  turnoverUsd: number;
  feesUsd: number;
  fundingUsd: number;
  stopCount: number;
  targetCount: number;
  endOfDataCount: number;
  executionShortfallUsd: number;
  missedSignals: number;
  fundingIncompleteTrades: number;
  tradeOhlcStopTrades: number;
}

export interface BacktestReport {
  reportVersion: 1;
  generatedAt: string;
  codeVersion: string;
  dataset: {
    id: string;
    version: string;
    hash: string;
    network: "mainnet" | "testnet";
    market: string;
    from: number;
    to: number;
  };
  config: BacktestConfig;
  /** Must be false for the holdout gate; tuning runs set it to true. */
  usedForTuning: boolean;
  metrics: BacktestMetrics;
  trades: BacktestTrade[];
  missed: MissedSignal[];
  methodology: {
    entry: string;
    exits: string;
    funding: string;
    approximations: string[];
  };
}

export interface GateThresholds {
  minTrades: number;
  minExpectancyR: number;
  minBootstrapLowerR: number;
  minProfitFactor: number;
  maxDrawdownPct: number;
  maxWorstTradeR: number;
}

export interface Preregistration {
  id: string;
  version: number;
  createdAt: string;
  strategy: {
    id: string;
    implementationVersion: string;
    parameters: Record<string, number | string>;
  };
  dataset: {
    network: "mainnet" | "testnet";
    market: string;
    holdoutStart: number;
    holdoutEnd: number;
    hash?: string;
  };
  costs: {
    feeBps: number;
    fundingIncluded: boolean;
    allowTradeOhlcStops: boolean;
  };
  thresholds: GateThresholds;
  hypothesis: string;
  notes: string[];
  /** Templates are rejected by the gate until a human fills and signs them. */
  template?: boolean;
}

export interface GateResult {
  passed: boolean;
  reasons: string[];
  checked: Record<string, unknown>;
}
