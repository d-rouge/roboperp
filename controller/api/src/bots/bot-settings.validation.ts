import { BadRequestException } from '@nestjs/common';
import { emaAtrParameterDescriptor, validateParameters } from '@algo-trading/strategies/parameters';
import { type BotSettings } from './bots.service.js';

function fields(value: unknown, keys: string[], path: string, optional: string[] = []): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value) ||
    keys.some((key) => !(key in value)) ||
    Object.keys(value).some((key) => !keys.includes(key) && !optional.includes(key))) {
    throw new BadRequestException(`Invalid ${path} fields`);
  }
  return value as Record<string, unknown>;
}

function number(value: unknown, path: string, min: number, max: number, integer = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) ||
    value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new BadRequestException(`Invalid ${path}`);
  }
  return value;
}

function positive(value: unknown, path: string): number {
  const result = number(value, path, 0, Number.MAX_VALUE);
  if (result === 0) throw new BadRequestException(`Invalid ${path}`);
  return result;
}

export function parseBotSettings(input: unknown): BotSettings {
  const settings = fields(input, [
    'market', 'operationContext', 'strategyId', 'paperCapitalUsd', 'leverage',
    'marketMonitorEnabled', 'marketMonitorIntervalMs',
    'strategy', 'risk', 'execution',
  ], 'settings', ['strategyParameters', 'strategyDescriptorHash']);
  const strategy = fields(settings.strategy, [
    'trendFastEma', 'trendSlowEma', 'signalEma', 'atrPeriod',
  ], 'strategy');
  const risk = fields(settings.risk, [
    'riskPerTrade', 'maxDailyLoss', 'maxDailyTrades', 'cooldownCandles',
  ], 'risk');
  const execution = fields(settings.execution, [
    'stopAtrMultiplier', 'targetRMultiplier', 'feeBps', 'slippageBps',
  ], 'execution', ['mode']);
  const parsedStrategy = validateParameters(emaAtrParameterDescriptor, {
    fastPeriod: strategy.trendFastEma, slowPeriod: strategy.trendSlowEma,
    signalPeriod: strategy.signalEma, atrPeriod: strategy.atrPeriod,
  });
  if (!parsedStrategy.ok) {
    throw new BadRequestException({ message: 'Invalid legacy strategy parameters', issues: parsedStrategy.issues });
  }
  const { fastPeriod, slowPeriod, signalPeriod, atrPeriod } = parsedStrategy.value;
  if (typeof fastPeriod !== 'number' || typeof slowPeriod !== 'number' ||
    typeof signalPeriod !== 'number' || typeof atrPeriod !== 'number') {
    throw new BadRequestException('Invalid EMA/ATR parameter types');
  }
  if (typeof settings.market !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(settings.market)) {
    throw new BadRequestException('Invalid market');
  }
  if (settings.operationContext !== 'spot' && settings.operationContext !== 'perpetual') {
    throw new BadRequestException('Invalid operationContext');
  }
  if (typeof settings.strategyId !== 'string' ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(settings.strategyId)) {
    throw new BadRequestException('Invalid strategyId');
  }
  if (typeof settings.marketMonitorEnabled !== 'boolean') {
    throw new BadRequestException('Invalid marketMonitorEnabled');
  }
  const hasParameters = 'strategyParameters' in settings;
  if (hasParameters !== ('strategyDescriptorHash' in settings)) {
    throw new BadRequestException('Strategy parameters require their descriptor hash');
  }
  const strategyParameters: Record<string, string | number | boolean> = {};
  if (hasParameters) {
    if (typeof settings.strategyDescriptorHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(settings.strategyDescriptorHash) ||
      typeof settings.strategyParameters !== 'object' || settings.strategyParameters === null ||
      Array.isArray(settings.strategyParameters) || Object.keys(settings.strategyParameters).length > 64) {
      throw new BadRequestException('Invalid strategy parameter configuration');
    }
    for (const [key, value] of Object.entries(settings.strategyParameters)) {
      if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key) ||
        !(typeof value === 'string' || typeof value === 'boolean' ||
          (typeof value === 'number' && Number.isFinite(value)))) {
        throw new BadRequestException('Invalid strategy parameter value');
      }
      strategyParameters[key] = value;
    }
  }
  return {
    market: settings.market,
    operationContext: settings.operationContext,
    strategyId: settings.strategyId,
    ...(hasParameters && typeof settings.strategyDescriptorHash === 'string' ? {
      strategyParameters, strategyDescriptorHash: settings.strategyDescriptorHash,
    } : {}),
    paperCapitalUsd: positive(settings.paperCapitalUsd, 'paperCapitalUsd'),
    leverage: number(settings.leverage, 'leverage', 1, 50, true),
    marketMonitorEnabled: settings.marketMonitorEnabled,
    marketMonitorIntervalMs: number(settings.marketMonitorIntervalMs, 'marketMonitorIntervalMs', 5000, 60000, true),
    strategy: {
      trendFastEma: fastPeriod,
      trendSlowEma: slowPeriod,
      signalEma: signalPeriod,
      atrPeriod,
    },
    risk: {
      riskPerTrade: positiveBounded(risk.riskPerTrade, 'riskPerTrade', 0.01),
      maxDailyLoss: positiveBounded(risk.maxDailyLoss, 'maxDailyLoss', 0.1),
      maxDailyTrades: number(risk.maxDailyTrades, 'maxDailyTrades', 1, 20, true),
      cooldownCandles: number(risk.cooldownCandles, 'cooldownCandles', 0, 20, true),
    },
    execution: {
      mode: executionMode(execution.mode),
      stopAtrMultiplier: positive(execution.stopAtrMultiplier, 'stopAtrMultiplier'),
      targetRMultiplier: positive(execution.targetRMultiplier, 'targetRMultiplier'),
      feeBps: number(execution.feeBps, 'feeBps', 0, 100),
      slippageBps: number(execution.slippageBps, 'slippageBps', 0, 100),
    },
  };
}

function executionMode(value: unknown): 'paper' | 'exchange' {
  if (value === undefined) return 'exchange';
  if (value !== 'paper' && value !== 'exchange') {
    throw new BadRequestException('Invalid execution.mode');
  }
  return value;
}

function positiveBounded(value: unknown, path: string, max: number): number {
  const result = number(value, path, 0, max);
  if (result === 0) throw new BadRequestException(`Invalid ${path}`);
  return result;
}
