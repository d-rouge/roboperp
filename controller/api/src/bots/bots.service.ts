import { BadRequestException, ConflictException, Injectable, Logger, ServiceUnavailableException, type OnModuleDestroy } from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import { MarketAccountService, type MarketAccount } from './market-account.service.js';
import {
  legacyStrategyMirror, validateInstalledParameters,
  type StrategyParameterUpdate,
} from './strategy-configuration.js';
import { DEFAULT_STRATEGY_ID, type BotConfiguration, type BotDocument, type BotSettings, type BotSummary } from './bot-types.js';
import { isOnline, settingsFor, strategiesFor, toConfiguration, toSummary } from './bot-views.js';
import { BotsRepository, type ExecutionEventDocument } from './bots.repository.js';

function modeOf(bot: BotDocument): 'paper' | 'exchange' {
  return bot.settings?.execution?.mode ?? 'exchange';
}

/**
 * The dashboard shows this instead of a venue position in paper mode, where the
 * broker simulates the fill locally and the exchange account stays flat.
 */
function openJournalTrade(event: ExecutionEventDocument) {
  const source = event.type === 'REDUCE' && event.position
    ? {
      tradeId: event.position.tradeId, market: event.position.market,
      direction: event.position.direction, timestamp: event.position.openedAt,
      price: event.position.entryPrice, quantity: event.position.quantity,
      fee: event.position.entryFee, stop: event.position.stop, target: event.position.target,
    }
    : event;
  const { tradeId, market, direction, timestamp, price, quantity, fee, stop, target } = source;
  const valid = typeof tradeId === 'string' && tradeId.length > 0 &&
    typeof market === 'string' && market.length > 0 &&
    (direction === 'LONG' || direction === 'SHORT') &&
    typeof timestamp === 'number' && Number.isFinite(timestamp) &&
    typeof price === 'number' && Number.isFinite(price) && price > 0 &&
    typeof quantity === 'number' && Number.isFinite(quantity) && quantity > 0 &&
    typeof fee === 'number' && Number.isFinite(fee) &&
    typeof stop === 'number' && Number.isFinite(stop) &&
    typeof target === 'number' && Number.isFinite(target);
  if (!valid) {
    throw new ServiceUnavailableException('Stored open execution is invalid');
  }
  return { tradeId, market, direction, timestamp, price, quantity, fee, stop, target };
}

export type {
  BotApiWallet, BotConfiguration, BotDescription, BotSettings, BotSummary, StrategyDefinition,
} from './bot-types.js';

@Injectable()
export class BotsService implements OnModuleDestroy {
  private readonly logger = new Logger(BotsService.name);
  private readonly repository = new BotsRepository();

  constructor(private readonly marketAccount: MarketAccountService) {}

  async updateStrategyParameters(name: string, update: StrategyParameterUpdate): Promise<BotConfiguration | null> {
    const bots = this.repository.bots();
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
    if (current.network && current.settings) {
      await this.assertScopeChangeAllowed(name, current, {
        network: current.network,
        market: current.settings.market,
        mode: modeOf(current),
      });
    }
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
    const current = await this.repository.bots().findOne(
      { _id: name }, { projection: { strategyEnabled: 1, lastSeenAt: 1, 'settings.operationContext': 1 } },
    );
    if (!current) return null;
    if (current.strategyEnabled) throw new ConflictException('Pause the strategy before simulating initialization');
    if (!isOnline(current.lastSeenAt)) throw new ConflictException('The bot must be online for initialization');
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
    const bot = await this.repository.bots().findOne(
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
    const database = this.repository.database();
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
        .find({ botName: name, network: bot.network, market: bot.settings.market,
          type: { $in: ['CLOSE', 'REDUCE'] } },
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

  async getPerformance(name: string, date: string) {
    const bot = await this.repository.bots().findOne(
      { _id: name }, { projection: { network: 1, 'settings.execution.mode': 1 } },
    );
    if (!bot) return null;
    if (!bot.network) {
      throw new ConflictException('Restart the bot to register its network and market');
    }
    const events = await this.repository.performanceEvents(name, bot.network, modeOf(bot));
    const start = Date.parse(`${date}T00:00:00.000Z`);
    const end = start + 86_400_000;
    // Partial exits realize P&L but the trade stays open, so only final closes
    // count as completed trades or daily wins/losses.
    const exits = events.filter((event) => event.type === 'CLOSE' || event.type === 'REDUCE');
    const dayExits = exits.filter((event) => event.timestamp >= start && event.timestamp < end);
    const dayCloses = dayExits.filter((event) => event.type === 'CLOSE');
    const pricePnl = dayExits.reduce(
      (total, event) => total + (event.realizedPnl ?? 0) + (event.funding ?? 0), 0,
    );
    // Funding is charged hourly, so each charge counts on the day it was debited.
    const funding = exits
      .flatMap((event) => event.fundingCharges ?? [])
      .filter((charge) => charge.timestamp >= start && charge.timestamp < end)
      .reduce((total, charge) => total + charge.amount, 0);
    return {
      date,
      mode: modeOf(bot),
      openedTrades: events.filter((event) => event.type === 'OPEN' &&
        event.timestamp >= start && event.timestamp < end).length,
      completedTrades: dayCloses.length,
      wins: dayCloses.filter((event) => (event.realizedPnl ?? 0) > 0).length,
      losses: dayCloses.filter((event) => (event.realizedPnl ?? 0) < 0).length,
      pricePnl,
      funding,
      realizedPnl: pricePnl - funding,
    };
  }

  private async reviewContext(name: string) {
    const bot = await this.repository.bots().findOne(
      { _id: name }, { projection: { network: 1, 'settings.execution.mode': 1 } },
    );
    if (!bot) return null;
    if (!bot.network) {
      throw new ConflictException('Restart the bot to register its network');
    }
    return { network: bot.network, mode: modeOf(bot) };
  }

  async getTrades(name: string, limit: number) {
    const context = await this.reviewContext(name);
    if (!context) return null;
    const [trades, latest] = await Promise.all([
      this.repository.recentTrades(name, context.network, context.mode, limit),
      this.repository.latestExecution(name, context.network, context.mode),
    ]);
    return {
      mode: context.mode,
      openTrade: latest?.type === 'OPEN' || latest?.type === 'REDUCE' ? openJournalTrade(latest) : null,
      trades,
    };
  }

  async getTrade(name: string, tradeId: string) {
    const context = await this.reviewContext(name);
    if (!context) return null;
    const events = await this.repository.tradeEvents(name, context.network, context.mode, tradeId);
    if (events.length === 0) return null;
    const open = events.find((event) => (event as { type?: string }).type === 'OPEN');
    const close = events.find((event) => (event as { type?: string }).type === 'CLOSE');
    const openedAt = (open as { timestamp?: number } | undefined)?.timestamp;
    const closedAt = (close as { timestamp?: number } | undefined)?.timestamp
      ?? openedAt ?? Date.now();
    const logs = openedAt === undefined ? [] : await this.repository.botLogs(
      name, context.network, context.mode, openedAt - 300_000, closedAt + 60_000, 100,
    );
    return { mode: context.mode, tradeId, events, logs };
  }

  async getLogs(name: string, limit: number) {
    const context = await this.reviewContext(name);
    if (!context) return null;
    const now = Date.now();
    const logs = await this.repository.botLogs(
      name, context.network, context.mode, now - 7 * 86_400_000, now, limit,
    );
    return { mode: context.mode, logs };
  }

  async getMarkets(name: string) {
    const bot = await this.repository.bots().findOne(
      { _id: name }, { projection: { network: 1, 'settings.operationContext': 1 } },
    );
    if (!bot) return null;
    if (!bot.network || !bot.settings) throw new ConflictException('Restart the bot to register its market context');
    return this.marketAccount.listMarkets(bot.network, bot.settings.operationContext ?? 'perpetual');
  }

  async setMarket(name: string, market: string, kind: 'spot' | 'perpetual'): Promise<BotConfiguration | null> {
    const database = this.repository.database();
    const bots = database.collection<BotDocument>('bots');
    const current = await bots.findOne({ _id: name });
    if (!current) return null;
    if (!current.settings || !current.network) throw new ConflictException('Restart the bot to register its configuration');
    if ((current.settings.operationContext ?? 'perpetual') !== kind) {
      throw new ConflictException('Operation context changed; reload the market list');
    }
    if (current.settings.market === market) return this.getConfiguration(name);
    if (current.strategyEnabled) throw new ConflictException('Stop the strategy before changing markets');
    if (await this.repository.hasOpenExecution(name, current.network, modeOf(current))) {
      throw new ConflictException('Close the open exchange position before changing markets');
    }
    await this.assertScopeChangeAllowed(name, current, {
      network: current.network,
      market,
      mode: modeOf(current),
    }, { requirePublishedSafety: true });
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
    const bots = await this.repository.bots()
      .find(
        {},
        { projection: { _id: 0, name: 1, displayName: 1, description: 1, apiWallet: 1, strategyEnabled: 1, allocationPendingRestart: 1, lastSeenAt: 1, startedAt: 1, 'settings.operationContext': 1 }, sort: { name: 1 } },
      )
      .toArray();
    return bots.map((bot) => toSummary(bot));
  }

  async getConfiguration(name: string): Promise<BotConfiguration | null> {
    const bot = await this.repository.bots()
      .findOne(
        { _id: name },
        { projection: { _id: 0, name: 1, displayName: 1, description: 1, apiWallet: 1, availableStrategies: 1, settings: 1, strategyEnabled: 1, allocationPendingRestart: 1, lastSeenAt: 1, startedAt: 1, activeStrategyConfiguration: 1, capabilities: 1, strategyInitialization: 1 } },
      );
    if (!bot) return null;
    return toConfiguration(bot);
  }

  async setStrategyEnabled(name: string, enabled: boolean): Promise<BotSummary | null> {
    const collection = this.repository.bots();
    let strategyFilter = {};
    let paperMode = false;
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
      paperMode = (current?.settings?.execution?.mode ?? 'exchange') === 'paper';
      if (!paperMode && (!current?.apiWallet || current.apiWallet.status !== 'configured')) {
        throw new ConflictException('A configured Hyperliquid API agent is required to start the strategy');
      }
      if (!current || !isOnline(current.lastSeenAt)) {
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
        { _id: name, ...(enabled ? {
          allocationPendingRestart: { $ne: true },
          'settings.operationContext': { $ne: 'spot' },
          // Paper mode never signs, so it must not require an API agent.
          ...(paperMode ? {} : { 'apiWallet.status': 'configured' }),
          ...strategyFilter,
        } : {}) },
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
    return toSummary(bot);
  }

  async setOperationContext(name: string, kind: 'spot' | 'perpetual'): Promise<BotConfiguration | null> {
    const database = this.repository.database();
    const bots = database.collection<BotDocument>('bots');
    const current = await bots.findOne(
      { _id: name }, { projection: { strategyEnabled: 1, settings: 1, network: 1, apiWallet: 1, safety: 1 } },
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
    if (await this.repository.hasOpenExecution(name, current.network, modeOf(current))) {
      throw new ConflictException('Close the open exchange position before switching operation context');
    }
    await this.assertScopeChangeAllowed(name, current, {
      network: current.network,
      market: current.settings.market,
      mode: modeOf(current),
    }, { requirePublishedSafety: true });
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
    return toConfiguration(updated, kind);
  }

  async updateSettings(name: string, settings: BotSettings): Promise<BotConfiguration | null> {
    const database = this.repository.database();
    const bots = database.collection<BotDocument>('bots');
    const current = await bots.findOne(
      { _id: name },
      { projection: { settings: 1, availableStrategies: 1, lastSeenAt: 1, strategyEnabled: 1, network: 1, apiWallet: 1, safety: 1, pendingCapitalAdjustment: 1 } },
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
      if (await this.repository.hasOpenExecution(name, current.network, modeOf(current))) {
        throw new ConflictException('Close the open exchange position before changing strategies');
      }
    }
    const modeChanged = (settings.execution.mode ?? 'exchange')
      !== (current.settings.execution.mode ?? 'exchange');
    if (modeChanged && settings.execution.mode === 'exchange'
      && (!current.apiWallet || current.apiWallet.status !== 'configured')) {
      throw new ConflictException('Configure a Hyperliquid API agent before switching to exchange execution');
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
      if (!current.apiWallet && isOnline(current.lastSeenAt)) {
        throw new ConflictException('Stop the bot before changing its allocation or leverage');
      }
      if (current.network && await this.repository.hasOpenExecution(name, current.network, modeOf(current))) {
        throw new ConflictException('Close the open exchange position before changing its allocation or leverage');
      }
    }
    const scopeChanging = modeChanged || capitalChanged || leverageChanged || strategyChanged;
    if (scopeChanging && current.network && current.settings) {
      await this.assertScopeChangeAllowed(name, current, {
        network: current.network,
        market: settings.market,
        mode: settings.execution.mode ?? 'exchange',
      }, { requirePublishedSafety: modeChanged });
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
    if (capitalChanged && current.apiWallet && (settings.execution.mode ?? 'exchange') === 'exchange'
      && (!account?.balances || settings.paperCapitalUsd > account.balances.availableUsd)) {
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
    const capitalAdjustment = capitalChanged
      ? settings.paperCapitalUsd - (current.settings?.paperCapitalUsd ?? settings.paperCapitalUsd)
      : 0;
    const priorAdjustment = current.pendingCapitalAdjustment?.adjustmentUsd ?? 0;
    const totalAdjustment = priorAdjustment + capitalAdjustment;
    const updated = await bots.findOneAndUpdate(
      { _id: name, ...((capitalChanged || leverageChanged || strategyChanged)
        ? { strategyEnabled: { $ne: true } } : {}),
        ...(strategyChanged ? { 'settings.strategyId': current.settings?.strategyId ?? { $exists: false } } : {}),
        ...(hasStrategyMetadata ? { settings: current.settings, availableStrategies: current.availableStrategies } : {}),
        'settings.operationContext': current.settings?.operationContext ?? { $exists: false },
        'settings.market': current.settings?.market ?? { $exists: false } },
      { $set: { settings: effectiveSettings,
        ...(capitalChanged && totalAdjustment !== 0 ? {
          pendingCapitalAdjustment: {
            adjustmentUsd: totalAdjustment,
            requestedAt: Date.now(),
            note: `paperCapitalUsd ${current.settings?.paperCapitalUsd ?? 0} -> ${settings.paperCapitalUsd}`,
          },
        } : {}),
        ...(capitalChanged || leverageChanged || strategyChanged || configurationChanged
          ? { allocationPendingRestart: true } : {}) },
        ...(configurationChanged || strategyChanged || (capitalChanged && totalAdjustment === 0)
          ? { $unset: {
            ...(configurationChanged || strategyChanged ? { strategyInitialization: '' } : {}),
            ...(capitalChanged && totalAdjustment === 0 ? { pendingCapitalAdjustment: '' } : {}),
          } } : {}) },
      {
        returnDocument: 'after',
        projection: { _id: 0, name: 1, displayName: 1, description: 1, apiWallet: 1, availableStrategies: 1, settings: 1, strategyEnabled: 1, allocationPendingRestart: 1, lastSeenAt: 1, startedAt: 1, activeStrategyConfiguration: 1, capabilities: 1, strategyInitialization: 1 },
      },
    );
    if (!updated) {
      throw new ConflictException('Configuration changed; reload and retry');
    }
    return toConfiguration(updated, operationContext);
  }

  /**
   * Blocks allocation, strategy, market, context and mode changes unless every
   * ledger is flat, no intent is unresolved, the published safety view is
   * fresh, and the exchange position/open orders are verifiably empty.
   */
  private async assertScopeChangeAllowed(
    name: string,
    current: BotDocument,
    target: { network: 'mainnet' | 'testnet'; market: string; mode: 'paper' | 'exchange' },
    options: { requirePublishedSafety?: boolean } = {},
  ): Promise<void> {
    const openScopes = await this.repository.openScopes(name);
    if (openScopes.length > 0) {
      throw new ConflictException(
        `Close every open journal position before changing scope: ${
          openScopes.map((scope) => `${scope.market}/${scope.mode}`).join(', ')}`,
      );
    }
    const unresolved = await this.repository.unresolvedIntentCount(name, target.network);
    if (unresolved > 0) {
      throw new ConflictException('Resolve pending execution intents before changing scope');
    }
    const safety = current.safety;
    const freshSafety = safety && Date.now() - safety.asOf <= 60_000 ? safety : null;
    const currentMode = current.settings?.execution.mode ?? 'exchange';
    const venueScope = target.mode === 'exchange' || currentMode === 'exchange';
    // A legacy or offline bot may not have published a safety snapshot. Its
    // journal alone cannot prove that the venue account is flat, so moving an
    // exchange scope requires a restart that publishes verified exposure.
    const publishedSafety = freshSafety && freshSafety.network === current.network
      && freshSafety.market === current.settings?.market && freshSafety.mode === currentMode
      ? freshSafety : null;
    if (options.requirePublishedSafety && venueScope && !publishedSafety) {
      throw new ConflictException(
        'Restart the bot so it publishes a fresh safety snapshot before changing an exchange scope',
      );
    }
    if (freshSafety) {
      if (freshSafety.unresolvedIntents > 0) {
        throw new ConflictException('The bot still reports unresolved execution intents');
      }
      if (freshSafety.scopeBlockReason) {
        throw new ConflictException(`The bot blocks entries: ${freshSafety.scopeBlockReason}`);
      }
      if (freshSafety.exposure.status !== 'FLAT') {
        throw new ConflictException(
          `Exchange exposure is ${freshSafety.exposure.status}; wait for a verified flat state`,
        );
      }
    }
    if (freshSafety && venueScope) {
      const accountAddress = current.apiWallet?.accountAddress;
      if (!accountAddress) {
        throw new ConflictException('Exchange exposure cannot be verified without an account address');
      }
      // A paper snapshot describes the simulated venue, not the exchange
      // account, so it only satisfies venue verification in exchange mode.
      const exchangeEvidence = freshSafety.mode === 'exchange';
      const markets = new Set<string>([
        current.settings?.market ?? target.market,
        target.market,
      ]);
      for (const market of markets) {
        // A published exchange snapshot already covers its own market; every
        // other market (including the destination) needs an independent read.
        if (exchangeEvidence && market === freshSafety.market
          && target.network === freshSafety.network) continue;
        const exposure = await this.marketAccount.readExchangeExposure(
          target.network, market, accountAddress,
        );
        if (exposure.positionQuantity !== 0 || exposure.openOrderCount !== 0) {
          throw new ConflictException(
            `Exchange exposure on ${market} is not flat (position ${exposure.positionQuantity}, `
            + `${exposure.openOrderCount} open orders)`,
          );
        }
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.repository.close();
  }
}
