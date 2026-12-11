import type { ParameterDescriptor } from '@algo-trading/strategies/contracts';
import type { StrategyParameters } from './strategy-configuration.js';

export interface BotSafetySnapshot {
  state: string;
  entriesAllowed: boolean;
  exposure: {
    status: string;
    venueSize: number | null;
    journalSize: number | null;
    protection: { stop: boolean; target: boolean };
    detail: string;
  };
  unresolvedIntents: number;
  oldestUnresolvedIntentAt?: number | null;
  scopeBlockReason?: string | null;
  asOf: number;
  network: 'mainnet' | 'testnet';
  market: string;
  mode: 'paper' | 'exchange';
}

export interface PendingCapitalAdjustment {
  adjustmentUsd: number;
  requestedAt: number;
  note?: string | null;
}

export interface BotDocument {
  _id: string;
  name: string;
  displayName?: string;
  lastSeenAt?: Date;
  startedAt?: Date;
  description?: BotDescription | null;
  network?: 'mainnet' | 'testnet';
  apiWallet?: BotApiWallet | null;
  availableStrategies?: StrategyDefinition[];
  settings?: BotSettings | null;
  strategyEnabled: boolean;
  allocationPendingRestart?: boolean;
  activeStrategyConfiguration?: Record<string, unknown>;
  capabilities?: Record<string, unknown>;
  strategyInitialization?: Record<string, unknown>;
  safety?: BotSafetySnapshot;
  pendingCapitalAdjustment?: PendingCapitalAdjustment;
}

export interface BotApiWallet {
  accountAddress: string;
  agentAddress: string;
  status: 'configured' | 'missing_key';
}

export interface BotDescription {
  market: string;
  venue: string;
  network: string;
  execution: string;
  summary: string;
  details: string;
}

export interface StrategyDefinition {
  id: string;
  label: string;
  description: string;
  operationContexts: ('spot' | 'perpetual')[];
  implementationVersion?: string;
  packageVersion?: string;
  parameterSchemaVersion?: number;
  stateSchemaVersion?: number;
  descriptorHash?: string;
  parameters?: ParameterDescriptor;
  compatibility?: { compatible: boolean; issues: readonly { path: string; code: string; message: string }[] };
}

export interface BotSummary {
  name: string;
  displayName: string;
  description: BotDescription | null;
  apiWallet: BotApiWallet | null;
  strategyEnabled: boolean;
  allocationPendingRestart: boolean;
  online: boolean;
  startedAt: string | null;
  operationContext: 'spot' | 'perpetual';
}

export interface BotSettings {
  market: string;
  operationContext: 'spot' | 'perpetual';
  strategyId: string;
  strategyParameters?: StrategyParameters;
  strategyDescriptorHash?: string;
  paperCapitalUsd: number;
  leverage: number;
  marketMonitorEnabled: boolean;
  marketMonitorIntervalMs: number;
  strategy: {
    trendFastEma: number;
    trendSlowEma: number;
    signalEma: number;
    atrPeriod: number;
  };
  risk: {
    riskPerTrade: number;
    maxDailyLoss: number;
    maxDailyTrades: number;
    cooldownCandles: number;
  };
  execution: {
    mode: 'paper' | 'exchange';
    stopAtrMultiplier: number;
    targetRMultiplier: number;
    feeBps: number;
    slippageBps: number;
  };
}

export interface BotConfiguration extends BotSummary {
  settings: BotSettings | null;
  availableStrategies: StrategyDefinition[];
  activeStrategyConfiguration?: Record<string, unknown>;
  capabilities?: Record<string, unknown>;
  strategyInitialization?: Record<string, unknown>;
  safety?: BotSafetySnapshot;
  pendingCapitalAdjustment?: PendingCapitalAdjustment;
}

export const HEARTBEAT_STALE_AFTER_MS = 20_000;

export const DEFAULT_STRATEGY_ID = 'ema-atr-pullback';

export const LEGACY_STRATEGY: StrategyDefinition = {
  id: DEFAULT_STRATEGY_ID,
  label: 'EMA / ATR pullback',
  description: '15-minute EMA trend with 5-minute EMA/ATR entry signals.',
  operationContexts: ['perpetual'],
};
