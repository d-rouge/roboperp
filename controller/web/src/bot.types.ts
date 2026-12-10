export interface BotDescription {
  market: string;
  venue: string;
  network: string;
  execution: string;
  summary: string;
  details: string;
}

export interface BotApiWallet {
  accountAddress: string;
  agentAddress: string;
  status: 'configured' | 'missing_key';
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

export interface StrategyDefinition {
  id: string;
  label: string;
  description: string;
  operationContexts: ('spot' | 'perpetual')[];
  parameters?: ParameterDescriptor;
  descriptorHash?: string;
  packageVersion?: string;
  implementationVersion?: string;
  parameterSchemaVersion?: number;
  stateSchemaVersion?: number;
  compatibility?: { compatible: boolean; issues: { path: string; code: string; message: string }[] };
}

export interface BotSettings {
  market: string;
  operationContext: 'spot' | 'perpetual';
  strategyId: string;
  strategyParameters?: Record<string, ParameterValue>;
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
  activeStrategyConfiguration?: Record<string, unknown> | null;
  capabilities?: Record<string, unknown> | null;
  strategyInitialization?: InitializationReport | null;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isBotApiWallet(value: unknown): value is BotApiWallet {
  return isRecord(value) &&
    typeof value.accountAddress === 'string' &&
    /^0x[0-9a-fA-F]{40}$/.test(value.accountAddress) &&
    typeof value.agentAddress === 'string' &&
    /^0x[0-9a-fA-F]{40}$/.test(value.agentAddress) &&
    (value.status === 'configured' || value.status === 'missing_key') &&
    Object.keys(value).every((key) => ['accountAddress', 'agentAddress', 'status'].includes(key))
}

function isBotSettings(value: unknown): value is BotSettings {
  if (!isRecord(value) || !isRecord(value.strategy) || !isRecord(value.risk) ||
    !isRecord(value.execution)) {
    return false
  }
  return (
    typeof value.market === 'string' &&
    (value.operationContext === 'spot' || value.operationContext === 'perpetual') &&
    typeof value.strategyId === 'string' && value.strategyId.length > 0 &&
    (value.strategyParameters === undefined || (isRecord(value.strategyParameters) &&
      Object.values(value.strategyParameters).every((parameter) =>
        typeof parameter === 'string' || typeof parameter === 'boolean' || isFiniteNumber(parameter)))) &&
    (value.strategyDescriptorHash === undefined || typeof value.strategyDescriptorHash === 'string') &&
    isFiniteNumber(value.paperCapitalUsd) &&
    isFiniteNumber(value.leverage) &&
    typeof value.marketMonitorEnabled === 'boolean' &&
    isFiniteNumber(value.marketMonitorIntervalMs) &&
    isFiniteNumber(value.strategy.trendFastEma) &&
    isFiniteNumber(value.strategy.trendSlowEma) &&
    isFiniteNumber(value.strategy.signalEma) &&
    isFiniteNumber(value.strategy.atrPeriod) &&
    isFiniteNumber(value.risk.riskPerTrade) &&
    isFiniteNumber(value.risk.maxDailyLoss) &&
    isFiniteNumber(value.risk.maxDailyTrades) &&
    isFiniteNumber(value.risk.cooldownCandles) &&
    isFiniteNumber(value.execution.stopAtrMultiplier) &&
    isFiniteNumber(value.execution.targetRMultiplier) &&
    isFiniteNumber(value.execution.feeBps) &&
    isFiniteNumber(value.execution.slippageBps)
  )
}

export function isBotSummary(value: unknown): value is BotSummary {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.displayName === 'string' && value.displayName.length > 0 &&
    (value.description === null || isBotDescription(value.description)) &&
    (value.apiWallet === null || isBotApiWallet(value.apiWallet)) &&
    typeof value.strategyEnabled === 'boolean' &&
    typeof value.allocationPendingRestart === 'boolean' &&
    typeof value.online === 'boolean' &&
    (value.operationContext === 'spot' || value.operationContext === 'perpetual') &&
    (value.startedAt === null || isStartTime(value.startedAt))
  )
}

export function isBotConfiguration(value: unknown, name: string): value is BotConfiguration {
  return (
    isRecord(value) &&
    value.name === name &&
    typeof value.displayName === 'string' && value.displayName.length > 0 &&
    (value.description === null || isBotDescription(value.description)) &&
    (value.apiWallet === null || isBotApiWallet(value.apiWallet)) &&
    typeof value.strategyEnabled === 'boolean' &&
    typeof value.allocationPendingRestart === 'boolean' &&
    typeof value.online === 'boolean' &&
    (value.operationContext === 'spot' || value.operationContext === 'perpetual') &&
    (value.startedAt === null || isStartTime(value.startedAt)) &&
    (value.settings === null || isBotSettings(value.settings)) &&
    Array.isArray(value.availableStrategies) &&
    value.availableStrategies.every(isStrategyDefinition)
    && (value.activeStrategyConfiguration === undefined || value.activeStrategyConfiguration === null ||
      isRecord(value.activeStrategyConfiguration))
    && (value.capabilities === undefined || value.capabilities === null || isRecord(value.capabilities))
    && (value.strategyInitialization === undefined || value.strategyInitialization === null ||
      isInitializationReport(value.strategyInitialization, name))
  )
}

function isStrategyDefinition(value: unknown): value is StrategyDefinition {
  return isRecord(value) &&
    typeof value.id === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.id) &&
    typeof value.label === 'string' && value.label.length > 0 &&
    typeof value.description === 'string' &&
    Array.isArray(value.operationContexts) && value.operationContexts.length > 0 &&
    value.operationContexts.every((kind) => kind === 'spot' || kind === 'perpetual') &&
    (value.compatibility === undefined || (isRecord(value.compatibility) &&
      typeof value.compatibility.compatible === 'boolean' && Array.isArray(value.compatibility.issues) &&
      value.compatibility.issues.every((issue) => isRecord(issue) &&
        typeof issue.path === 'string' && typeof issue.code === 'string' && typeof issue.message === 'string')))
}

function isStartTime(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}

function isBotDescription(value: unknown): value is BotDescription {
  return (
    isRecord(value) &&
    typeof value.market === 'string' &&
    typeof value.venue === 'string' &&
    typeof value.network === 'string' &&
    typeof value.execution === 'string' &&
    typeof value.summary === 'string' &&
    typeof value.details === 'string'
  )
}
import type { ParameterDescriptor } from '@algo-trading/strategies/contracts'
import { isInitializationReport, type InitializationReport } from './strategy-initialization.ts'

export type ParameterValue = string | number | boolean
