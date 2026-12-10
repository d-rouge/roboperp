import {
  DEFAULT_STRATEGY_ID, HEARTBEAT_STALE_AFTER_MS, LEGACY_STRATEGY,
  type BotApiWallet, type BotConfiguration, type BotDocument, type BotSettings,
  type BotSummary, type StrategyDefinition,
} from './bot-types.js';

export function publicWallet(wallet: BotApiWallet | null | undefined): BotApiWallet | null {
  if (!wallet) return null;
  return {
    accountAddress: wallet.accountAddress,
    agentAddress: wallet.agentAddress,
    status: wallet.status,
  };
}

export function strategiesFor(bot: BotDocument): StrategyDefinition[] {
  return bot.availableStrategies ?? [LEGACY_STRATEGY];
}

export function displayNameFor(bot: BotDocument): string {
  return bot.displayName?.trim() || bot.name;
}

export function settingsFor(settings: BotSettings | null | undefined): BotSettings | null {
  if (!settings) return null;
  const { marginMode: _legacyMarginMode, ...current } = settings as BotSettings & {
    marginMode?: 'cross' | 'isolated';
  };
  return {
    ...current,
    operationContext: settings.operationContext ?? 'perpetual',
    strategyId: settings.strategyId ?? DEFAULT_STRATEGY_ID,
    leverage: settings.leverage ?? 1,
    execution: {
      ...settings.execution,
      // Records saved before execution modes existed were traded on the exchange.
      mode: settings.execution?.mode ?? 'exchange',
    },
  };
}

export function strategyDetails(bot: BotDocument) {
  return {
    ...(bot.activeStrategyConfiguration ? { activeStrategyConfiguration: bot.activeStrategyConfiguration } : {}),
    ...(bot.capabilities ? { capabilities: bot.capabilities } : {}),
    ...(bot.strategyInitialization ? { strategyInitialization: bot.strategyInitialization } : {}),
  };
}

export function isOnline(lastSeenAt: Date | undefined): boolean {
  if (!(lastSeenAt instanceof Date)) return false;
  const age = Date.now() - lastSeenAt.getTime();
  return Number.isFinite(age) && age >= 0 && age <= HEARTBEAT_STALE_AFTER_MS;
}

export function toSummary(bot: BotDocument): BotSummary {
  return {
    name: bot.name,
    displayName: displayNameFor(bot),
    description: bot.description ?? null,
    apiWallet: publicWallet(bot.apiWallet),
    strategyEnabled: bot.strategyEnabled === true,
    allocationPendingRestart: bot.allocationPendingRestart === true,
    online: isOnline(bot.lastSeenAt),
    startedAt: bot.startedAt?.toISOString() ?? null,
    operationContext: bot.settings?.operationContext ?? 'perpetual',
  };
}

export function toConfiguration(bot: BotDocument, operationContext?: 'spot' | 'perpetual'): BotConfiguration {
  return {
    ...toSummary(bot),
    operationContext: operationContext ?? bot.settings?.operationContext ?? 'perpetual',
    settings: settingsFor(bot.settings),
    availableStrategies: strategiesFor(bot),
    ...strategyDetails(bot),
  };
}
