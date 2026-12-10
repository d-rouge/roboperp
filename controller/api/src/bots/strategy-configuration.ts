import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  descriptorHash,
  getParameterDescriptorIssues,
  validateParameters,
} from '@algo-trading/strategies/parameters';
import type { BotSettings, StrategyDefinition } from './bots.service.js';
import { parseBotSettings } from './bot-settings.validation.js';

export type StrategyParameters = Record<string, string | number | boolean>;

export interface StrategyParameterUpdate {
  strategyId: string;
  descriptorHash: string;
  parameters: unknown;
  expectedSettings: BotSettings;
}

export function parseStrategyParameterUpdate(body: unknown): StrategyParameterUpdate {
  if (typeof body !== 'object' || body === null || Array.isArray(body) ||
    Object.keys(body).length !== 4 || !('strategyId' in body) ||
    !('descriptorHash' in body) || !('parameters' in body) || !('expectedSettings' in body) ||
    typeof body.strategyId !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(body.strategyId) ||
    typeof body.descriptorHash !== 'string' || !/^[a-f0-9]{64}$/.test(body.descriptorHash)) {
    throw new BadRequestException('Invalid strategy parameter update');
  }
  return {
    strategyId: body.strategyId,
    descriptorHash: body.descriptorHash,
    parameters: body.parameters,
    expectedSettings: parseBotSettings(body.expectedSettings),
  };
}

export function validateInstalledParameters(
  selected: StrategyDefinition, hash: string, raw: unknown,
): StrategyParameters {
  if (!selected.parameters || !selected.descriptorHash ||
    !selected.implementationVersion || !selected.parameterSchemaVersion || !selected.packageVersion) {
    throw new ConflictException('Restart the bot to publish its installed parameter descriptor');
  }
  const descriptorIssues = getParameterDescriptorIssues(selected.parameters);
  if (descriptorIssues.length) {
    throw new ConflictException({
      message: 'The installed strategy descriptor is unsupported', issues: descriptorIssues,
    });
  }
  if (hash !== selected.descriptorHash || descriptorHash(selected.parameters) !== hash) {
    throw new ConflictException('Strategy descriptor changed; refresh and revalidate the parameters');
  }
  const validated = validateParameters(selected.parameters, raw);
  if (!validated.ok) {
    throw new BadRequestException({ message: 'Invalid strategy parameters', issues: validated.issues });
  }
  return validated.value;
}

export function legacyStrategyMirror(
  strategyId: string, parameters: StrategyParameters, fallback: BotSettings['strategy'],
): BotSettings['strategy'] {
  if (strategyId !== 'ema-atr-pullback') return fallback;
  const { fastPeriod, slowPeriod, signalPeriod, atrPeriod } = parameters;
  if (typeof fastPeriod !== 'number' || typeof slowPeriod !== 'number' ||
    typeof signalPeriod !== 'number' || typeof atrPeriod !== 'number') {
    throw new BadRequestException('Invalid EMA/ATR adapter parameters');
  }
  return { trendFastEma: fastPeriod, trendSlowEma: slowPeriod, signalEma: signalPeriod, atrPeriod };
}
