import { BadRequestException, ConflictException, Injectable, Logger, ServiceUnavailableException, type OnModuleDestroy } from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import type { ParameterDescriptor } from '@algo-trading/strategies/contracts';
import { MongoClient } from 'mongodb';
import { MarketAccountService, type MarketAccount } from './market-account.service.js';
import {
  legacyStrategyMirror, validateInstalledParameters,
  type StrategyParameters, type StrategyParameterUpdate,
} from './strategy-configuration.js';

interface BotDocument {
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
}

export interface BotApiWallet {
  accountAddress: string;
  agentAddress: string;
  status: 'configured' | 'missing_key';
}

const HEARTBEAT_STALE_AFTER_MS = 20_000;

function publicWallet(wallet: BotApiWallet | null | undefined): BotApiWallet | null {
  if (!wallet) return null;
  return {
    accountAddress: wallet.accountAddress,
    agentAddress: wallet.agentAddress,
    status: wallet.status,
  };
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

const DEFAULT_STRATEGY_ID = 'ema-atr-pullback';
const LEGACY_STRATEGY: StrategyDefinition = {
  id: DEFAULT_STRATEGY_ID,
  label: 'EMA / ATR pullback',
  description: '15-minute EMA trend with 5-minute EMA/ATR entry signals.',
  operationContexts: ['perpetual'],
};

function strategiesFor(bot: BotDocument): StrategyDefinition[] {
  return bot.availableStrategies ?? [LEGACY_STRATEGY];
}

function displayNameFor(bot: BotDocument): string {
  return bot.displayName?.trim() || bot.name;
}

function settingsFor(settings: BotSettings | null | undefined): BotSettings | null {
  if (!settings) return null;
  const { marginMode: _legacyMarginMode, ...current } = settings as BotSettings & {
    marginMode?: 'cross' | 'isolated';
  };
  return {
    ...current,
    operationContext: settings.operationContext ?? 'perpetual',
    strategyId: settings.strategyId ?? DEFAULT_STRATEGY_ID,
    leverage: settings.leverage ?? 1,
  };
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
}

function strategyDetails(bot: BotDocument) {
  return {
    ...(bot.activeStrategyConfiguration ? { activeStrategyConfiguration: bot.activeStrategyConfiguration } : {}),
    ...(bot.capabilities ? { capabilities: bot.capabilities } : {}),
    ...(bot.strategyInitialization ? { strategyInitialization: bot.strategyInitialization } : {}),
  };
}

@Injectable()
export class BotsService implements OnModuleDestroy {
  private readonly logger = new Logger(BotsService.name);
  private readonly client = new MongoClient(
    process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/samplebot',
    { serverSelectionTimeoutMS: 5000 },
  );

  constructor(private readonly marketAccount: MarketAccountService) {}

  async updateStrategyParameters(name: string, update: StrategyParameterUpdate): Promise<BotConfiguration | null> {
    const bots = this.client.db().collection<BotDocument>('bots');
    const current = await bots.findOne({ _id: name });
    if (!current) return null;
    const settings = settingsFor(current.settings);
    if (!settings || !isDeepStrictEqual(settings, update.expectedSettings) ||
      settings.strategyId !== update.strategyId) {
      throw new ConflictException('Configuration changed; refresh and revalidate the parameters');
    }
    if (current.strategyEnabled) throw new ConflictException('Pause the strategy before changing parameters');
    const selected = strategiesFor(current).find((entry) => entry.id === update.strategyId);
    if (!selected) throw new BadRequestException('Selected strategy is not installed on this bot');
    if (!selected.operationContexts.includes(settings.operationContext)) {
      throw new ConflictException('Selected strategy does not support the current operation context');
    }
    const parameters = validateInstalledParameters(selected, update.descriptorHash, update.parameters);
    const next = {
      ...settings, strategyParameters: parameters, strategyDescriptorHash: update.descriptorHash,
      strategy: legacyStrategyMirror(update.strategyId, parameters, settings.strategy),
    };
    const updated = await bots.findOneAndUpdate(
      { _id: name, settings: current.settings, strategyEnabled: { $ne: true },
        availableStrategies: current.availableStrategies },
      { $set: { settings: next, allocationPendingRestart: true }, $unset: { strategyInitialization: '' } },
      { returnDocument: 'after' },
    );
    if (!updated) throw new ConflictException('Configuration changed; refresh and revalidate the parameters');
    return this.getConfiguration(name);
  }

  async simulateInitialization(name: string): Promise<Record<string, unknown> | null> {
    const current = await this.client.db().collection<BotDocument>('bots').findOne(
      { _id: name }, { projection: { strategyEnabled: 1, lastSeenAt: 1, 'settings.operationContext': 1 } },
    );
    if (!current) return null;
    if (current.strategyEnabled) throw new ConflictException('Pause the strategy before simulating initialization');
    if (!this.isOnline(current.lastSeenAt)) throw new ConflictException('The bot must be online for initialization');
    if (current.settings?.operationContext === 'spot') {
      throw new ConflictException('The installed strategy requires a perpetual market');
    }
    let response: Response;
    let body: unknown;
    try {
      const base = (process.env.BOT_API_URL ?? 'http://127.0.0.1:3000').replace(/\/$/, '');
      response = await fetch(`${base}/bots/${encodeURIComponent(name)}/strategy/initialization`, {
        method: 'POST', signal: AbortSignal.timeout(30_000),
      });
      body = await response.json();
    } catch (error) {
      this.logger.error(`Bot initialization request failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new ServiceUnavailableException('Bot initialization is unavailable; check the bot connection and retry');
    }
    const record = typeof body === 'object' && body !== null && !Array.isArray(body) ? body : null;
    if (!response.ok) {
      const message = record && 'message' in record && typeof record.message === 'string'
        ? record.message : `Bot returned HTTP ${response.status}`;
      this.logger.warn(`Bot initialization rejected: ${message}`);
      if (response.status === 409) throw new ConflictException(message);
      if (response.status === 400) throw new BadRequestException(message);
      throw new ServiceUnavailableException(message);
    }
    if (!record || !('botName' in record) || record.botName !== name ||
      !('mode' in record) || record.mode !== 'simulation' ||
      !('ordersSubmitted' in record) || record.ordersSubmitted !== 0 ||
      !('status' in record) || !['ready', 'warming_up', 'blocked'].includes(String(record.status))) {
      this.logger.error('Bot returned an invalid initialization report');
      throw new ServiceUnavailableException('Bot returned an invalid initialization report');
    }
    return record;
  }

  async getAgentValidity(name: string) {
    const bot = await this.client.db().collection<BotDocument>('bots').findOne(
      { _id: name },
      { projection: { network: 1, apiWallet: 1 } },
    );
    if (!bot) return null;
    if (!bot.network || !bot.apiWallet?.accountAddress || !bot.apiWallet.agentAddress) {
      throw new ConflictException('Restart the bot to register its network and API agent');
    }
    return this.marketAccount.readAgentValidity(
      bot.network, bot.apiWallet.accountAddress, bot.apiWallet.agentAddress,
    );
  }

  async getMarketAccount(name: string) {
    const database = this.client.db();
    const bot = await database.collection<BotDocument>('bots').findOne(
      { _id: name },
      { projection: { network: 1, 'settings.market': 1, 'settings.operationContext': 1, 'apiWallet.accountAddress': 1 } },
    );
    if (!bot) return null;
    if (!bot.network || !bot.settings?.market) {
      throw new ConflictException('Restart the bot to register its market and network');
    }
    const [account, closedEvents] = await Promise.all([
      this.marketAccount.read(bot.network, bot.settings.market,
        bot.apiWallet?.accountAddress ?? null, bot.settings.operationContext ?? 'perpetual'),
      database.collection<{ realizedPnl: number | null }>('execution_events')
        .find({ botName: name, network: bot.network, market: bot.settings.market, type: 'CLOSE' },
          { projection: { _id: 0, realizedPnl: 1 } })
        .toArray(),
    ]);
    if (account.perpetual) {
      account.perpetual.realizedPnl = closedEvents.reduce((total, event) => {
        if (typeof event.realizedPnl !== 'number' || !Number.isFinite(event.realizedPnl)) {
          throw new ServiceUnavailableException('Stored execution P&L is invalid');
        }
        return total + event.realizedPnl;
      }, 0);
    }
    return account;
  }

  private async hasOpenExecution(
    database: ReturnType<MongoClient['db']>, botName: string, network: 'mainnet' | 'testnet',
  ): Promise<boolean> {
    const latest = await database.collection<{ type: 'OPEN' | 'CLOSE' }>('execution_events').findOne(
      { botName, network }, { sort: { timestamp: -1, _id: -1 }, projection: { _id: 0, type: 1 } },
    );
    return latest?.type === 'OPEN';
  }

  async getMarkets(name: string) {
    const bot = await this.client.db().collection<BotDocument>('bots').findOne(
      { _id: name }, { projection: { network: 1, 'settings.operationContext': 1 } },
    );
    if (!bot) return null;
    if (!bot.network || !bot.settings) throw new ConflictException('Restart the bot to register its market context');
    return this.marketAccount.listMarkets(bot.network, bot.settings.operationContext ?? 'perpetual');
  }

  async setMarket(name: string, market: string, kind: 'spot' | 'perpetual'): Promise<BotConfiguration | null> {
    const database = this.client.db();
    const bots = database.collection<BotDocument>('bots');
    const current = await bots.findOne({ _id: name });
    if (!current) return null;
    if (!current.settings || !current.network) throw new ConflictException('Restart the bot to register its configuration');
    if ((current.settings.operationContext ?? 'perpetual') !== kind) {
      throw new ConflictException('Operation context changed; reload the market list');
    }
    if (current.settings.market === market) return this.getConfiguration(name);
    if (current.strategyEnabled) throw new ConflictException('Stop the strategy before changing markets');
    if (await this.hasOpenExecution(database, name, current.network)) {
      throw new ConflictException('Close the open exchange position before changing markets');
    }
    const catalog = await this.marketAccount.listMarkets(current.network, kind);
    if (!catalog.markets.some((entry) => entry.market === market)) {
      throw new BadRequestException('Selected market is not available in this network and context');
    }
    const selectedStrategy = strategiesFor(current).find((entry) => entry.id ===
      (current.settings?.strategyId ?? DEFAULT_STRATEGY_ID));
    if (kind === 'perpetual' && !selectedStrategy?.operationContexts.includes(kind)) {
      throw new ConflictException('The assigned strategy does not support this market context');
    }
    const updated = await bots.findOneAndUpdate(
      { _id: name, strategyEnabled: { $ne: true },
        'settings.market': current.settings.market,
        'settings.operationContext': current.settings.operationContext ?? { $exists: false },
        'settings.strategyId': current.settings.strategyId ?? { $exists: false },
        network: current.network },
      { $set: { 'settings.market': market, allocationPendingRestart: true },
        $unset: { strategyInitialization: '' } },
      { returnDocument: 'after' },
    );
    if (!updated) throw new ConflictException('Configuration changed; reload and retry');
    return this.getConfiguration(name);
  }

  async list(): Promise<BotSummary[]> {
    const bots = await this.client
      .db()
      .collection<BotDocument>('bots')
      .find(
        {},
        { projection: { _id: 0, name: 1, displayName: 1, description: 1, apiWallet: 1, strategyEnabled: 1, allocationPendingRestart: 1, lastSeenAt: 1, startedAt: 1, 'settings.operationContext': 1 }, sort: { name: 1 } },
      )
      .toArray();
    return bots.map((bot) => ({
      name: bot.name,
      displayName: displayNameFor(bot),
      description: bot.description ?? null,
      apiWallet: publicWallet(bot.apiWallet),
      strategyEnabled: bot.strategyEnabled === true,
      allocationPendingRestart: bot.allocationPendingRestart === true,
      online: this.isOnline(bot.lastSeenAt),
      startedAt: bot.startedAt?.toISOString() ?? null,
      operationContext: bot.settings?.operationContext ?? 'perpetual',
    }));
  }

  async getConfiguration(name: string): Promise<BotConfiguration | null> {
    const bot = await this.client
      .db()
      .collection<BotDocument>('bots')
      .findOne(
        { _id: name },
        { projection: { _id: 0, name: 1, displayName: 1, description: 1, apiWallet: 1, availableStrategies: 1, settings: 1, strategyEnabled: 1, allocationPendingRestart: 1, lastSeenAt: 1, startedAt: 1, activeStrategyConfiguration: 1, capabilities: 1, strategyInitialization: 1 } },
      );
    if (!bot) return null;
    return {
      name: bot.name,
      displayName: displayNameFor(bot),
      description: bot.description ?? null,
      apiWallet: publicWallet(bot.apiWallet),
      strategyEnabled: bot.strategyEnabled === true,
      allocationPendingRestart: bot.allocationPendingRestart === true,
      online: this.isOnline(bot.lastSeenAt),
      startedAt: bot.startedAt?.toISOString() ?? null,
      operationContext: bot.settings?.operationContext ?? 'perpetual',
      settings: settingsFor(bot.settings),
      availableStrategies: strategiesFor(bot),
      ...strategyDetails(bot),
    };
  }

  async setStrategyEnabled(name: string, enabled: boolean): Promise<BotSummary | null> {
    const collection = this.client.db().collection<BotDocument>('bots');
    let strategyFilter = {};
    if (enabled) {
      const current = await collection.findOne(
        { _id: name }, { projection: { allocationPendingRestart: 1, settings: 1,
          availableStrategies: 1, apiWallet: 1, lastSeenAt: 1 } },
      );
      if (current?.allocationPendingRestart) {
        throw new ConflictException('Restart the bot to apply its configuration before starting');
      }
      if (current?.settings?.operationContext === 'spot') {
        throw new ConflictException('Spot order execution is not implemented yet');
      }
      if (!current?.apiWallet || current.apiWallet.status !== 'configured') {
        throw new ConflictException('A configured Hyperliquid API agent is required to start the strategy');
      }
      if (!this.isOnline(current.lastSeenAt)) {
        throw new ConflictException('The bot must be online before starting the strategy');
      }
      if (current?.settings && current.availableStrategies) {
        const selected = current.availableStrategies.find((entry) => entry.id ===
          (current.settings?.strategyId ?? DEFAULT_STRATEGY_ID));
        if (!selected || !selected.operationContexts.includes(current.settings.operationContext ?? 'perpetual') ||
          selected.compatibility?.compatible === false) {
          throw new ConflictException('The selected strategy is not compatible with this bot');
        }
        if (selected.parameters) {
          validateInstalledParameters(selected, current.settings.strategyDescriptorHash ?? '',
            current.settings.strategyParameters);
          strategyFilter = { settings: current.settings, availableStrategies: current.availableStrategies };
        }
      }
    }
    const bot = await collection
      .findOneAndUpdate(
        { _id: name, ...(enabled ? { allocationPendingRestart: { $ne: true }, 'settings.operationContext': { $ne: 'spot' },
          'apiWallet.status': 'configured',
          ...strategyFilter } : {}) },
        { $set: { strategyEnabled: enabled } },
        {
          returnDocument: 'after',
          projection: { _id: 0, name: 1, displayName: 1, description: 1, apiWallet: 1, strategyEnabled: 1, allocationPendingRestart: 1, lastSeenAt: 1, 'settings.operationContext': 1 },
        },
      );
    if (!bot) {
      if (enabled && await collection.findOne({ _id: name }, { projection: { _id: 1 } })) {
        throw new ConflictException('Restart the bot to apply its configuration before starting');
      }
      return null;
    }
    return {
      name: bot.name,
      displayName: displayNameFor(bot),
      description: bot.description ?? null,
      apiWallet: publicWallet(bot.apiWallet),
      strategyEnabled: bot.strategyEnabled === true,
      allocationPendingRestart: bot.allocationPendingRestart === true,
      online: this.isOnline(bot.lastSeenAt),
      startedAt: bot.startedAt?.toISOString() ?? null,
      operationContext: bot.settings?.operationContext ?? 'perpetual',
    };
  }

  async setOperationContext(name: string, kind: 'spot' | 'perpetual'): Promise<BotConfiguration | null> {
    const database = this.client.db();
    const bots = database.collection<BotDocument>('bots');
    const current = await bots.findOne(
      { _id: name }, { projection: { strategyEnabled: 1, settings: 1, network: 1, apiWallet: 1 } },
    );
    if (!current) return null;
    if (!current.settings || !current.network) {
      throw new ConflictException('Restart the bot to register its configuration');
    }
    if (current.strategyEnabled) {
      throw new ConflictException('Stop the strategy before switching operation context');
    }
    const previous = current.settings.operationContext ?? 'perpetual';
    if (previous === kind) return this.getConfiguration(name);
    if (await this.hasOpenExecution(database, name, current.network)) {
      throw new ConflictException('Close the open exchange position before switching operation context');
    }
    const account = await this.marketAccount.read(
      current.network, current.settings.market, current.apiWallet?.accountAddress ?? null, kind,
    );
    if (current.apiWallet && !account.fees) {
      throw new ConflictException('Account-specific fees are unavailable');
    }
    const filter = previous === 'perpetual' && !current.settings.operationContext
      ? { 'settings.operationContext': { $exists: false } }
      : { 'settings.operationContext': previous };
    const updated = await bots.findOneAndUpdate(
      { _id: name, strategyEnabled: { $ne: true }, 'settings.market': current.settings.market, ...filter },
      { $set: {
        'settings.operationContext': kind,
        ...(account.fees ? { 'settings.execution.feeBps': account.fees.takerBps } : {}),
        allocationPendingRestart: true,
      }, $unset: { strategyInitialization: '' } },
      { returnDocument: 'after', projection: { _id: 0, name: 1, displayName: 1, description: 1, apiWallet: 1, availableStrategies: 1, settings: 1, strategyEnabled: 1, allocationPendingRestart: 1, lastSeenAt: 1, startedAt: 1, activeStrategyConfiguration: 1, capabilities: 1, strategyInitialization: 1 } },
    );
    if (!updated) throw new ConflictException('Operation context changed; reload and retry');
    return {
      name: updated.name, displayName: displayNameFor(updated), description: updated.description ?? null,
      apiWallet: publicWallet(updated.apiWallet),
      strategyEnabled: false, allocationPendingRestart: true,
      online: this.isOnline(updated.lastSeenAt),
      startedAt: updated.startedAt?.toISOString() ?? null,
      operationContext: kind,
      settings: settingsFor(updated.settings),
      availableStrategies: strategiesFor(updated),
      ...strategyDetails(updated),
    };
  }

  async updateSettings(name: string, settings: BotSettings): Promise<BotConfiguration | null> {
    const database = this.client.db();
    const bots = database.collection<BotDocument>('bots');
    const current = await bots.findOne(
      { _id: name },
      { projection: { settings: 1, availableStrategies: 1, lastSeenAt: 1, strategyEnabled: 1, network: 1, apiWallet: 1 } },
    );
    if (!current) return null;
    const operationContext = current.settings?.operationContext ?? 'perpetual';
    if (settings.operationContext !== operationContext) {
      throw new ConflictException('Use the operation context switch while the strategy is stopped');
    }
    if (!current.settings) throw new ConflictException('Restart the bot to register its settings');
    if (settings.market !== current.settings.market) {
      throw new ConflictException('Use the market picker while the strategy is stopped');
    }
    const availableStrategies = strategiesFor(current);
    const selected = availableStrategies.find((strategy) => strategy.id === settings.strategyId);
    if (!selected) throw new BadRequestException('Selected strategy is not available for this bot');
    const strategyChanged = settings.strategyId !== (current.settings?.strategyId ?? DEFAULT_STRATEGY_ID);
    const hasStrategyMetadata = Boolean(selected.parameters || current.settings?.strategyParameters);
    if (hasStrategyMetadata) {
      if (!settings.strategyParameters || !settings.strategyDescriptorHash) {
        throw new ConflictException('Refresh the strategy descriptor before updating settings');
      }
      const validated = validateInstalledParameters(selected, settings.strategyDescriptorHash, settings.strategyParameters);
      if (!isDeepStrictEqual(settings.strategy, legacyStrategyMirror(settings.strategyId, validated, settings.strategy)) ||
        (!strategyChanged && (!isDeepStrictEqual(settings.strategyParameters, current.settings?.strategyParameters) ||
          settings.strategyDescriptorHash !== current.settings?.strategyDescriptorHash))) {
        throw new ConflictException('Use the strategy parameter editor to revalidate algorithm changes');
      }
    }
    if (strategyChanged) {
      if (!current.network) throw new ConflictException('Restart the bot to register its network');
      if (!selected.operationContexts.includes(operationContext)) {
        throw new ConflictException('Selected strategy does not support the current operation context');
      }
      if (current.strategyEnabled) {
        throw new ConflictException('Stop the strategy before changing strategies');
      }
      if (await this.hasOpenExecution(database, name, current.network)) {
        throw new ConflictException('Close the open exchange position before changing strategies');
      }
    }
    if (current.apiWallet && !current.network) {
      throw new ConflictException('Restart the bot to register its market and network');
    }
    const capitalChanged = current.settings?.paperCapitalUsd !== settings.paperCapitalUsd;
    const leverageChanged = current.settings?.leverage !== settings.leverage;
    if (capitalChanged || leverageChanged) {
      if (current.strategyEnabled) {
        throw new ConflictException('Stop the strategy before changing its allocation or leverage');
      }
      if (!current.apiWallet && this.isOnline(current.lastSeenAt)) {
        throw new ConflictException('Stop the bot before changing its allocation or leverage');
      }
      if (current.network && await this.hasOpenExecution(database, name, current.network)) {
        throw new ConflictException('Close the open exchange position before changing its allocation or leverage');
      }
    }
    let account: MarketAccount | undefined;
    if (current.apiWallet && current.network) {
      account = await this.marketAccount.read(
        current.network, settings.market, current.apiWallet.accountAddress, operationContext,
      );
      if (!account.fees) {
        throw new ConflictException('Account-specific fees are unavailable');
      }
    }
    if (capitalChanged && current.apiWallet &&
      (!account?.balances || settings.paperCapitalUsd > account.balances.availableUsd)) {
      throw new ConflictException('Strategy allocation exceeds available USD in the selected account segment');
    }
    if (leverageChanged && operationContext !== 'perpetual') {
      throw new ConflictException('Leverage is only configurable for perpetual markets');
    }
    if (leverageChanged && account?.perpetual) {
      if (settings.leverage > account.perpetual.maxLeverage) {
        throw new ConflictException(`Leverage exceeds the ${account.perpetual.maxLeverage}x market limit`);
      }
      if (account.perpetual.accountLeverage) {
        throw new ConflictException('Close the existing perpetual position before changing leverage');
      }
    }
    const effectiveSettings = account?.fees
      ? { ...settings, execution: { ...settings.execution, feeBps: account.fees.takerBps } }
      : settings;
    const configurationChanged = hasStrategyMetadata && !isDeepStrictEqual(effectiveSettings, current.settings);
    const updated = await bots.findOneAndUpdate(
      { _id: name, ...((capitalChanged || leverageChanged || strategyChanged)
        ? { strategyEnabled: { $ne: true } } : {}),
        ...(strategyChanged ? { 'settings.strategyId': current.settings?.strategyId ?? { $exists: false } } : {}),
        ...(hasStrategyMetadata ? { settings: current.settings, availableStrategies: current.availableStrategies } : {}),
        'settings.operationContext': current.settings?.operationContext ?? { $exists: false },
        'settings.market': current.settings?.market ?? { $exists: false } },
      { $set: { settings: effectiveSettings,
        ...(capitalChanged || leverageChanged || strategyChanged || configurationChanged
          ? { allocationPendingRestart: true } : {}) },
        ...(configurationChanged || strategyChanged ? { $unset: { strategyInitialization: '' } } : {}) },
      {
        returnDocument: 'after',
        projection: { _id: 0, name: 1, displayName: 1, description: 1, apiWallet: 1, availableStrategies: 1, settings: 1, strategyEnabled: 1, allocationPendingRestart: 1, lastSeenAt: 1, startedAt: 1, activeStrategyConfiguration: 1, capabilities: 1, strategyInitialization: 1 },
      },
    );
    if (!updated) {
      throw new ConflictException('Configuration changed; reload and retry');
    }
    return {
      name: updated.name,
      displayName: displayNameFor(updated),
      description: updated.description ?? null,
      apiWallet: publicWallet(updated.apiWallet),
      strategyEnabled: updated.strategyEnabled === true,
      allocationPendingRestart: updated.allocationPendingRestart === true,
      online: this.isOnline(updated.lastSeenAt),
      startedAt: updated.startedAt?.toISOString() ?? null,
      operationContext,
      settings: settingsFor(updated.settings),
      availableStrategies: strategiesFor(updated),
      ...strategyDetails(updated),
    };
  }

  private isOnline(lastSeenAt: Date | undefined): boolean {
    if (!(lastSeenAt instanceof Date)) return false;
    const age = Date.now() - lastSeenAt.getTime();
    return Number.isFinite(age) && age >= 0 && age <= HEARTBEAT_STALE_AFTER_MS;
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.close();
  }
}
