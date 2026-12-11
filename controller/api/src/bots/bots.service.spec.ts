import { afterEach, describe, expect, it, vi } from 'vitest';
import { Db, MongoClient } from 'mongodb';
import { BotsService, type BotSettings } from './bots.service.js';
import { MarketAccountService } from './market-account.service.js';

const marketAccount = new MarketAccountService();

describe('BotsService uptime', () => {
  afterEach(() => vi.restoreAllMocks());

  it('returns startup time on list, configuration, and strategy updates', async () => {
    const startedAt = new Date('2026-09-25T12:00:00.000Z');
    const bot = {
      name: 'sampleBot',
      strategyEnabled: false,
      allocationPendingRestart: false,
      lastSeenAt: new Date(),
      startedAt,
      apiWallet: {
        accountAddress: '0xc60A35cfCf13374C588e156e7d52459125Ff5D03',
        agentAddress: '0x0A778F4ab7546793FE6d7bD4fD321C08B7947664',
        status: 'configured',
        privateKey: 'must-never-be-returned',
      },
    };
    const collection = {
      find: vi.fn(() => ({ toArray: async () => [bot] })),
      findOne: vi.fn(async () => bot),
      findOneAndUpdate: vi.fn(async () => bot),
    };
    vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
      return Object.assign(new Db(this, 'samplebot'), { collection: () => collection });
    });

    const service = new BotsService(marketAccount);

    expect((await service.list())[0]?.startedAt).toBe(startedAt.toISOString());
    expect((await service.list())[0]?.displayName).toBe('sampleBot');
    expect((await service.list())[0]?.apiWallet).toEqual({
      accountAddress: bot.apiWallet.accountAddress,
      agentAddress: bot.apiWallet.agentAddress,
      status: 'configured',
    });
    expect(JSON.stringify(await service.list())).not.toContain('must-never-be-returned');
    expect((await service.getConfiguration('sampleBot'))?.startedAt).toBe(startedAt.toISOString());
    expect((await service.getConfiguration('sampleBot'))?.apiWallet).not.toHaveProperty('privateKey');
    expect((await service.setStrategyEnabled('sampleBot', true))?.startedAt).toBe(startedAt.toISOString());
    expect((await service.setStrategyEnabled('sampleBot', true))?.apiWallet).not.toHaveProperty('privateKey');

    expect(collection.find).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ projection: expect.objectContaining({ startedAt: 1, apiWallet: 1 }) }),
    );
    await service.onModuleDestroy();
  });

  describe('BotsService agent validity', () => {
    afterEach(() => vi.restoreAllMocks());

    it('looks up only the saved public addresses on the saved network', async () => {
      const accountAddress = '0xc60A35cfCf13374C588e156e7d52459125Ff5D03';
      const agentAddress = '0x0A778F4ab7546793FE6d7bD4fD321C08B7947664';
      const findOne = vi.fn(async () => ({
        network: 'testnet', apiWallet: { accountAddress, agentAddress, privateKey: 'not-for-lookup' },
      }));
      vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
        return Object.assign(new Db(this, 'samplebot'), { collection: () => ({ findOne }) });
      });
      const lookup = vi.spyOn(marketAccount, 'readAgentValidity').mockResolvedValue({
        listed: true, name: 'sample', validUntil: null, asOf: '2026-09-30T09:00:00.000Z',
      });
      const service = new BotsService(marketAccount);
      expect(await service.getAgentValidity('sampleBot')).toMatchObject({ listed: true });
      expect(findOne).toHaveBeenCalledWith({ _id: 'sampleBot' }, {
        projection: { network: 1, apiWallet: 1 },
      });
      expect(lookup).toHaveBeenCalledWith('testnet', accountAddress, agentAddress);
      await service.onModuleDestroy();
    });

    it('does not contact Hyperliquid for missing bots or unregistered agents', async () => {
      const findOne = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({
        network: 'testnet', apiWallet: null,
      });
      vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
        return Object.assign(new Db(this, 'samplebot'), { collection: () => ({ findOne }) });
      });
      const lookup = vi.spyOn(marketAccount, 'readAgentValidity');
      const service = new BotsService(marketAccount);
      expect(await service.getAgentValidity('unknown')).toBeNull();
      await expect(service.getAgentValidity('legacy')).rejects.toMatchObject({ status: 409 });
      expect(lookup).not.toHaveBeenCalled();
      await service.onModuleDestroy();
    });
  });

  it('returns null uptime for legacy records without a startup timestamp', async () => {
    vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
      return Object.assign(new Db(this, 'samplebot'), { collection: () => ({
        find: () => ({ toArray: async () => [{ name: 'legacy', strategyEnabled: false }] }),
      }) });
    });
    const service = new BotsService(marketAccount);

    expect(await service.list()).toEqual([{
      name: 'legacy',
      displayName: 'legacy',
      description: null,
      apiWallet: null,
      strategyEnabled: false,
      allocationPendingRestart: false,
      operationContext: 'perpetual',
      online: false,
      startedAt: null,
    }]);
    await service.onModuleDestroy();
  });
});

describe('BotsService settings', () => {
  afterEach(() => vi.restoreAllMocks());

  const settings: BotSettings = {
    market: 'BTC',
    operationContext: 'perpetual',
    strategyId: 'ema-atr-pullback',
    paperCapitalUsd: 10_000,
    leverage: 1,
    marketMonitorEnabled: true,
    marketMonitorIntervalMs: 10_000,
    strategy: { trendFastEma: 20, trendSlowEma: 50, signalEma: 20, atrPeriod: 14 },
    risk: { riskPerTrade: 0.0025, maxDailyLoss: 0.01, maxDailyTrades: 4, cooldownCandles: 2 },
    execution: { mode: 'exchange', stopAtrMultiplier: 1.2, targetRMultiplier: 1.5, feeBps: 4.5, slippageBps: 2 },
  };

  it('writes only the selected bot settings to MongoDB', async () => {
    const updatedSettings = {
      ...settings,
      risk: { ...settings.risk, maxDailyTrades: 3 },
    };
    const bots = {
      findOne: vi.fn(async () => ({ settings })),
      findOneAndUpdate: vi.fn(async () => ({
        name: 'sampleBot',
        settings: updatedSettings,
        strategyEnabled: false,
      })),
    };
    const events = { findOne: vi.fn(async () => null) };
    vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
      return Object.assign(new Db(this, 'samplebot'), {
        collection: (name: string) => name === 'bots' ? bots : events,
      });
    });
    const service = new BotsService(marketAccount);

    expect((await service.updateSettings('sampleBot', updatedSettings))?.settings).toEqual(updatedSettings);
    expect(bots.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'sampleBot', 'settings.operationContext': 'perpetual', 'settings.market': 'BTC' },
      { $set: { settings: updatedSettings } },
      expect.objectContaining({ returnDocument: 'after' }),
    );
    expect(events.findOne).not.toHaveBeenCalled();
    await service.onModuleDestroy();
  });

  it('exposes the registered strategy catalog and defaults legacy settings to the first strategy', async () => {
    const bot = {
      name: 'sampleBot', settings: { ...settings, strategyId: undefined },
      availableStrategies: [{
        id: 'ema-atr-pullback', label: 'EMA / ATR pullback',
        description: '15-minute EMA trend with 5-minute EMA/ATR entry signals.',
        operationContexts: ['perpetual'],
      }],
    };
    vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
      return Object.assign(new Db(this, 'samplebot'), {
        collection: () => ({ findOne: async () => bot }),
      });
    });
    const service = new BotsService(marketAccount);
    const configuration = await service.getConfiguration('sampleBot');
    expect(configuration?.availableStrategies).toEqual(bot.availableStrategies);
    expect(configuration?.settings?.strategyId).toBe('ema-atr-pullback');
    await service.onModuleDestroy();
  });

  it('rejects unavailable strategies and requires pause, closed position and restart for a change', async () => {
    const second = {
      id: 'second-strategy', label: 'Second strategy', description: 'Test strategy.',
      operationContexts: ['perpetual' as const],
    };
    const bot = {
      settings, strategyEnabled: true,
      network: 'testnet' as const,
      availableStrategies: [{
        id: 'ema-atr-pullback', label: 'EMA / ATR pullback', description: 'Current strategy.',
        operationContexts: ['perpetual' as const],
      }, second],
    };
    const bots = {
      findOne: vi.fn(async () => bot),
      findOneAndUpdate: vi.fn(async () => ({
        ...bot, name: 'sampleBot', settings: { ...settings, strategyId: second.id },
      })),
    };
    const events = { findOne: vi.fn(async () => null as { type?: string; tradeId: string } | null) };
    vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
      return Object.assign(new Db(this, 'samplebot'), {
        collection: (name: string) => name === 'bots' ? bots : events,
      });
    });
    const service = new BotsService(marketAccount);
    await expect(service.updateSettings('sampleBot', {
      ...settings, strategyId: 'not-registered',
    })).rejects.toMatchObject({ status: 400 });
    expect(bots.findOne).toHaveBeenCalledWith(
      { _id: 'sampleBot' },
      expect.objectContaining({ projection: expect.objectContaining({ availableStrategies: 1 }) }),
    );
    await expect(service.updateSettings('sampleBot', {
      ...settings, strategyId: second.id,
    })).rejects.toMatchObject({ status: 409 });
    bot.strategyEnabled = false;
    events.findOne.mockResolvedValueOnce({ type: 'OPEN', tradeId: 'open' });
    await expect(service.updateSettings('sampleBot', {
      ...settings, strategyId: second.id,
    })).rejects.toMatchObject({ status: 409 });
    expect((await service.updateSettings('sampleBot', {
      ...settings, strategyId: second.id,
    }))?.settings?.strategyId).toBe(second.id);
    expect(bots.findOneAndUpdate).toHaveBeenCalledWith(
      {
        _id: 'sampleBot', strategyEnabled: { $ne: true },
        'settings.strategyId': settings.strategyId, 'settings.operationContext': 'perpetual', 'settings.market': 'BTC',
      },
      { $set: { settings: { ...settings, strategyId: second.id }, allocationPendingRestart: true },
        $unset: { strategyInitialization: '' } },
      expect.any(Object),
    );
    await service.onModuleDestroy();
  });

  it('prevents changing starting capital while an execution position is open', async () => {
    const bots = {
      findOne: vi.fn(async () => ({ settings, network: 'testnet' as const })),
      findOneAndUpdate: vi.fn(),
    };
    const events = { findOne: vi.fn(async () => ({ type: 'OPEN', _id: 'event' })) };
    vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
      return Object.assign(new Db(this, 'samplebot'), {
        collection: (name: string) => name === 'bots' ? bots : events,
      });
    });
    const service = new BotsService(marketAccount);

    await expect(service.updateSettings('sampleBot', {
      ...settings,
      paperCapitalUsd: 20_000,
    })).rejects.toMatchObject({ status: 409 });
    expect(bots.findOneAndUpdate).not.toHaveBeenCalled();
    await service.onModuleDestroy();
  });

  it('prevents changing starting capital while the bot is online', async () => {
    const bots = {
      findOne: vi.fn(async () => ({ settings, lastSeenAt: new Date() })),
      findOneAndUpdate: vi.fn(),
    };
    vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
      return Object.assign(new Db(this, 'samplebot'), { collection: () => bots });
    });
    const service = new BotsService(marketAccount);

    await expect(service.updateSettings('sampleBot', {
      ...settings,
      paperCapitalUsd: 20_000,
    })).rejects.toMatchObject({ status: 409 });
    expect(bots.findOneAndUpdate).not.toHaveBeenCalled();
    await service.onModuleDestroy();
  });

  it('caps paper allocation at a fresh wallet balance while the strategy is paused', async () => {
    const bot = {
      settings,
      lastSeenAt: new Date(),
      strategyEnabled: false,
      network: 'testnet',
      apiWallet: { accountAddress: '0xc60A35cfCf13374C588e156e7d52459125Ff5D03' },
    };
    const bots = {
      findOne: vi.fn(async () => bot),
      findOneAndUpdate: vi.fn(async () => ({ ...bot, name: 'sampleBot', settings: { ...settings, paperCapitalUsd: 500 } })),
    };
    const events = { findOne: vi.fn(async () => null) };
    vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
      return Object.assign(new Db(this, 'samplebot'), {
        collection: (name: string) => name === 'bots' ? bots : events,
      });
    });
    const lookup = vi.spyOn(marketAccount, 'read').mockResolvedValue({
      accountAbstraction: 'unifiedAccount',
      market: { symbol: 'BTC/USDC', kind: 'perpetual', isCanonical: true },
      price: { usd: 84000, source: 'perpetual mark', bidUsd: null, askUsd: null },
      balances: { availableUsd: 988.87, availableBase: null },
      fees: { takerBps: 4.5, makerBps: 1.5 },
      perpetual: { hourlyFundingRate: 0, maxLeverage: 40, accountLeverage: null,
        position: null, realizedPnl: 0 },
      asOf: new Date().toISOString(),
    });
    const service = new BotsService(marketAccount);

    await expect(service.updateSettings('sampleBot', {
      ...settings, paperCapitalUsd: 1000,
    })).rejects.toMatchObject({ status: 409 });
    expect(bots.findOneAndUpdate).not.toHaveBeenCalled();
    expect((await service.updateSettings('sampleBot', {
      ...settings, paperCapitalUsd: 500,
    }))?.settings?.paperCapitalUsd).toBe(500);
    expect(bots.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'sampleBot', strategyEnabled: { $ne: true }, 'settings.operationContext': 'perpetual', 'settings.market': 'BTC' },
      { $set: expect.objectContaining({
        settings: { ...settings, paperCapitalUsd: 500 },
        allocationPendingRestart: true,
        pendingCapitalAdjustment: expect.objectContaining({ adjustmentUsd: -9500 }),
      }) },
      expect.any(Object),
    );
    expect(lookup).toHaveBeenCalledWith('testnet', 'BTC', bot.apiWallet.accountAddress, 'perpetual');
    await service.onModuleDestroy();
  });

  it('persists the current account taker rate rather than a submitted stale fee', async () => {
    const bot = {
      settings, network: 'testnet' as const,
      apiWallet: { accountAddress: '0xc60A35cfCf13374C588e156e7d52459125Ff5D03' },
    };
    const bots = {
      findOne: vi.fn(async () => bot),
      findOneAndUpdate: vi.fn(async () => ({ ...bot, name: 'sampleBot' })),
    };
    vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
      return Object.assign(new Db(this, 'samplebot'), { collection: () => bots });
    });
    vi.spyOn(marketAccount, 'read').mockResolvedValue({
      accountAbstraction: 'disabled',
      market: { symbol: 'BTC/USDC', kind: 'perpetual', isCanonical: true },
      price: { usd: 84000, source: 'perpetual mark', bidUsd: null, askUsd: null },
      balances: null,
      fees: { takerBps: 3.5, makerBps: 1.5 },
      perpetual: { hourlyFundingRate: 0, maxLeverage: 40, accountLeverage: null,
        position: null, realizedPnl: 0 },
      asOf: new Date().toISOString(),
    });
    const service = new BotsService(marketAccount);
    await service.updateSettings('sampleBot', settings);
    expect(bots.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'sampleBot', 'settings.operationContext': 'perpetual', 'settings.market': 'BTC' },
      { $set: { settings: { ...settings, execution: { ...settings.execution, feeBps: 3.5 } } } },
      expect.any(Object),
    );
    await service.onModuleDestroy();
  });

  it('does not start a strategy with unapplied paper allocation', async () => {
    const bots = {
      findOne: vi.fn(async () => ({ allocationPendingRestart: true })),
      findOneAndUpdate: vi.fn(),
    };
    vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
      return Object.assign(new Db(this, 'samplebot'), { collection: () => bots });
    });
    const service = new BotsService(marketAccount);
    await expect(service.setStrategyEnabled('sampleBot', true)).rejects.toMatchObject({ status: 409 });
    expect(bots.findOneAndUpdate).not.toHaveBeenCalled();
    await service.onModuleDestroy();
  });

  it('starts a paper strategy without requiring an API agent', async () => {
    const bot = {
      settings: { ...settings, execution: { ...settings.execution, mode: 'paper' } },
      strategyEnabled: false, network: 'testnet' as const, apiWallet: null,
      lastSeenAt: new Date(), startedAt: new Date(),
    };
    const bots = {
      findOne: vi.fn(async (_filter: unknown, _options?: unknown) => bot),
      findOneAndUpdate: vi.fn(async (_filter: unknown, _update: unknown, _options?: unknown) => bot),
    };
    vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
      return Object.assign(new Db(this, 'samplebot'), { collection: () => bots });
    });
    const service = new BotsService(marketAccount);
    const result = await service.setStrategyEnabled('sampleBot', true);
    expect(result).not.toBeNull();
    expect(bots.findOneAndUpdate).toHaveBeenCalledTimes(1);
    const filter = bots.findOneAndUpdate.mock.calls[0][0] as Record<string, unknown>;
    expect(filter).not.toHaveProperty('apiWallet.status');
    await service.onModuleDestroy();
  });

  it('switches only a stopped bot with no open position and persists spot fees atomically', async () => {
    const bot = {
      settings, strategyEnabled: false, network: 'testnet' as const,
      apiWallet: { accountAddress: '0xc60A35cfCf13374C588e156e7d52459125Ff5D03' },
      safety: {
        state: 'READY_FOR_ENTRIES', entriesAllowed: true,
        exposure: { status: 'FLAT', venueSize: 0, journalSize: 0,
          protection: { stop: false, target: false }, detail: 'flat' },
        unresolvedIntents: 0, asOf: Date.now(), network: 'testnet' as const,
        market: 'BTC', mode: 'exchange' as const,
      },
    };
    const bots = {
      findOne: vi.fn(async () => bot),
      findOneAndUpdate: vi.fn(async () => ({
        ...bot, name: 'sampleBot', settings: { ...settings, operationContext: 'spot' },
      })),
    };
    const events = { findOne: vi.fn(async () => null) };
    vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
      return Object.assign(new Db(this, 'samplebot'), {
        collection: (name: string) => name === 'bots' ? bots : events,
      });
    });
    const lookup = vi.spyOn(marketAccount, 'read').mockResolvedValue({
      accountAbstraction: 'disabled',
      market: { symbol: 'BTC/USDC', kind: 'spot', isCanonical: false },
      price: { usd: 6100, source: 'spot mark', bidUsd: null, askUsd: 6100 },
      balances: { availableUsd: 988.87, availableBase: 0 },
      fees: { takerBps: 7, makerBps: 4 },
      perpetual: null,
      asOf: new Date().toISOString(),
    });
    const service = new BotsService(marketAccount);
    expect((await service.setOperationContext('sampleBot', 'spot'))?.settings?.operationContext).toBe('spot');
    expect(lookup).toHaveBeenCalledWith('testnet', 'BTC', bot.apiWallet.accountAddress, 'spot');
    expect(bots.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'sampleBot', strategyEnabled: { $ne: true }, 'settings.operationContext': 'perpetual', 'settings.market': 'BTC' },
      { $set: {
        'settings.operationContext': 'spot',
        'settings.execution.feeBps': 7,
        allocationPendingRestart: true,
      }, $unset: { strategyInitialization: '' } },
      expect.any(Object),
    );
    bot.strategyEnabled = true;
    await expect(service.setOperationContext('sampleBot', 'spot')).rejects.toMatchObject({ status: 409 });
    expect(lookup).toHaveBeenCalledTimes(1);
    await service.onModuleDestroy();
  });

  it('blocks context switching with an open exchange position or an active spot strategy', async () => {
    const bot = {
      settings, strategyEnabled: false, network: 'testnet' as const,
    };
    const bots = {
      findOne: vi.fn(async () => bot),
      findOneAndUpdate: vi.fn(),
    };
    const events = { findOne: vi.fn(async () => ({ type: 'OPEN', tradeId: 'BTC:1:LONG' })) };
    vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
      return Object.assign(new Db(this, 'samplebot'), {
        collection: (name: string) => name === 'bots' ? bots : events,
      });
    });
    const service = new BotsService(marketAccount);
    await expect(service.setOperationContext('sampleBot', 'spot')).rejects.toMatchObject({ status: 409 });
    expect(bots.findOneAndUpdate).not.toHaveBeenCalled();
    bots.findOne.mockResolvedValue({
      ...bot, settings: { ...settings, operationContext: 'spot' },
    });
    await expect(service.setStrategyEnabled('sampleBot', true)).rejects.toMatchObject({ status: 409 });
    await service.onModuleDestroy();
  });

  it('requires a paused strategy and a readable balance to change wallet-backed allocation', async () => {
    const bot = {
      settings,
      lastSeenAt: new Date(),
      strategyEnabled: true,
      network: 'testnet',
      apiWallet: { accountAddress: '0xc60A35cfCf13374C588e156e7d52459125Ff5D03' },
    };
    const bots = { findOne: vi.fn(async () => bot), findOneAndUpdate: vi.fn() };
    vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
      return Object.assign(new Db(this, 'samplebot'), {
        collection: (name: string) => name === 'bots' ? bots : { findOne: async (): Promise<null> => null },
      });
    });
    const lookup = vi.spyOn(marketAccount, 'read');
    const service = new BotsService(marketAccount);
    await expect(service.updateSettings('sampleBot', {
      ...settings, paperCapitalUsd: 500,
    })).rejects.toMatchObject({ status: 409 });
    expect(lookup).not.toHaveBeenCalled();
    bot.strategyEnabled = false;
    lookup.mockResolvedValue({
      accountAbstraction: 'disabled',
      market: { symbol: 'BTC/USDC', kind: 'perpetual', isCanonical: true },
      price: { usd: 84000, source: 'perpetual mark', bidUsd: null, askUsd: null },
      balances: null,
      fees: { takerBps: 4.5, makerBps: 1.5 },
      perpetual: { hourlyFundingRate: 0, maxLeverage: 40, accountLeverage: null,
        position: null, realizedPnl: 0 },
      asOf: new Date().toISOString(),
    });
    await expect(service.updateSettings('sampleBot', {
      ...settings, paperCapitalUsd: 500,
    })).rejects.toMatchObject({ status: 409 });
    expect(bots.findOneAndUpdate).not.toHaveBeenCalled();
    await service.onModuleDestroy();
  });

  it('lists and saves supported markets without changing capital or journal, then blocks Play until restart', async () => {
    let bot = {
      name: 'sampleBot', settings, network: 'testnet' as const,
      strategyEnabled: false, allocationPendingRestart: false,
      apiWallet: { accountAddress: '0xc60A35cfCf13374C588e156e7d52459125Ff5D03' },
      safety: {
        state: 'READY_FOR_ENTRIES', entriesAllowed: true,
        exposure: { status: 'FLAT', venueSize: 0, journalSize: 0,
          protection: { stop: false, target: false }, detail: 'flat' },
        unresolvedIntents: 0, asOf: Date.now(), network: 'testnet' as const,
        market: 'BTC', mode: 'exchange' as const,
      },
    };
    const bots = {
      findOne: vi.fn(async () => bot),
      findOneAndUpdate: vi.fn(async () => {
        bot = { ...bot, settings: { ...settings, market: 'ETH' }, allocationPendingRestart: true };
        return bot;
      }),
    };
    const events = { findOne: vi.fn(async () => null) };
    vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
      return Object.assign(new Db(this, 'samplebot'), {
        collection: (name: string) => name === 'bots' ? bots : events,
      });
    });
    const catalog = { network: 'testnet' as const, kind: 'perpetual' as const,
      markets: [{ market: 'ETH', symbol: 'ETH/USDC', kind: 'perpetual' as const, isCanonical: true }] };
    const lookup = vi.spyOn(marketAccount, 'listMarkets').mockResolvedValue(catalog);
    vi.spyOn(marketAccount, 'readExchangeExposure').mockResolvedValue({
      network: 'testnet', market: 'ETH', positionQuantity: 0, openOrderCount: 0,
      protectiveOrderCount: 0, asOf: new Date().toISOString(),
    });
    const service = new BotsService(marketAccount);
    expect(await service.getMarkets('sampleBot')).toEqual(catalog);
    expect(lookup).toHaveBeenCalledWith('testnet', 'perpetual');
    expect((await service.setMarket('sampleBot', 'ETH', 'perpetual'))?.settings)
      .toEqual({ ...settings, market: 'ETH', leverage: 1 });
    expect(bots.findOneAndUpdate).toHaveBeenCalledWith({
      _id: 'sampleBot', strategyEnabled: { $ne: true }, 'settings.market': 'BTC',
      'settings.operationContext': 'perpetual', 'settings.strategyId': 'ema-atr-pullback', network: 'testnet',
    }, { $set: { 'settings.market': 'ETH', allocationPendingRestart: true },
      $unset: { strategyInitialization: '' } }, { returnDocument: 'after' });
    await expect(service.setStrategyEnabled('sampleBot', true)).rejects.toMatchObject({ status: 409 });
    await expect(service.updateSettings('sampleBot', settings)).rejects.toMatchObject({ status: 409 });
    expect(bots.findOneAndUpdate).toHaveBeenCalledTimes(1);
    await service.onModuleDestroy();
  });

  it('requires a fresh published safety snapshot before changing an exchange scope', async () => {
    const bot = {
      name: 'sampleBot', settings, network: 'testnet' as const,
      strategyEnabled: false,
      apiWallet: { accountAddress: '0xc60A35cfCf13374C588e156e7d52459125Ff5D03' },
      // No safety snapshot: a legacy or offline bot cannot prove venue flatness.
    };
    const bots = { findOne: vi.fn(async () => bot), findOneAndUpdate: vi.fn() };
    const events = { findOne: vi.fn(async () => null) };
    vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
      return Object.assign(new Db(this, 'samplebot'), {
        collection: (name: string) => name === 'bots' ? bots : events,
      });
    });
    const service = new BotsService(marketAccount);
    await expect(service.setMarket('sampleBot', 'ETH', 'perpetual'))
      .rejects.toMatchObject({ status: 409 });
    expect(bots.findOneAndUpdate).not.toHaveBeenCalled();
    await service.onModuleDestroy();
  });

  it('re-verifies exchange exposure when switching a paper bot to exchange', async () => {
    const paperSettings = {
      ...settings,
      execution: { ...settings.execution, mode: 'paper' as const },
    };
    const bot = {
      name: 'sampleBot', settings: paperSettings, network: 'testnet' as const,
      strategyEnabled: false,
      apiWallet: {
        accountAddress: '0xc60A35cfCf13374C588e156e7d52459125Ff5D03',
        status: 'configured' as const,
      },
      safety: {
        state: 'READY_FOR_ENTRIES', entriesAllowed: true,
        exposure: { status: 'FLAT', venueSize: 0, journalSize: 0,
          protection: { stop: false, target: false }, detail: 'flat' },
        unresolvedIntents: 0, asOf: Date.now(), network: 'testnet' as const,
        // The paper snapshot describes the simulated venue, not the exchange.
        market: 'BTC', mode: 'paper' as const,
      },
    };
    const bots = { findOne: vi.fn(async () => bot), findOneAndUpdate: vi.fn() };
    const events = {
      findOne: vi.fn(async () => null),
      aggregate: vi.fn(() => ({ toArray: async () => [] })),
      countDocuments: vi.fn(async () => 0),
    };
    vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
      return Object.assign(new Db(this, 'samplebot'), {
        collection: (name: string) => name === 'bots' ? bots : events,
      });
    });
    const exposure = vi.spyOn(marketAccount, 'readExchangeExposure').mockResolvedValue({
      network: 'testnet', market: 'BTC', positionQuantity: 0.5, openOrderCount: 0,
      protectiveOrderCount: 0, asOf: new Date().toISOString(),
    });
    const service = new BotsService(marketAccount);
    await expect(service.updateSettings('sampleBot', settings))
      .rejects.toMatchObject({ status: 409 });
    expect(exposure).toHaveBeenCalledWith(
      'testnet', 'BTC', '0xc60A35cfCf13374C588e156e7d52459125Ff5D03',
    );
    expect(bots.findOneAndUpdate).not.toHaveBeenCalled();
    await service.onModuleDestroy();
  });

  it('rejects active, open-position, stale-context, unavailable and racing market changes', async () => {
    const bot = {
      name: 'sampleBot', settings, network: 'testnet', strategyEnabled: true,
      apiWallet: { accountAddress: '0xc60A35cfCf13374C588e156e7d52459125Ff5D03' },
      safety: {
        state: 'READY_FOR_ENTRIES', entriesAllowed: true,
        exposure: { status: 'FLAT', venueSize: 0, journalSize: 0,
          protection: { stop: false, target: false }, detail: 'flat' },
        unresolvedIntents: 0, asOf: Date.now(), network: 'testnet' as const,
        market: 'BTC', mode: 'exchange' as const,
      },
    };
    const bots = { findOne: vi.fn(async () => bot), findOneAndUpdate: vi.fn(async () => null) };
    const events = { findOne: vi.fn(async () => null as { type?: string; tradeId: string } | null) };
    vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
      return Object.assign(new Db(this, 'samplebot'), {
        collection: (name: string) => name === 'bots' ? bots : events,
      });
    });
    const lookup = vi.spyOn(marketAccount, 'listMarkets').mockResolvedValue({
      network: 'testnet', kind: 'perpetual',
      markets: [{ market: 'ETH', symbol: 'ETH/USDC', kind: 'perpetual', isCanonical: true }],
    });
    vi.spyOn(marketAccount, 'readExchangeExposure').mockResolvedValue({
      network: 'testnet', market: 'ETH', positionQuantity: 0, openOrderCount: 0,
      protectiveOrderCount: 0, asOf: new Date().toISOString(),
    });
    const service = new BotsService(marketAccount);
    await expect(service.setMarket('sampleBot', 'ETH', 'perpetual')).rejects.toMatchObject({ status: 409 });
    bot.strategyEnabled = false;
    await expect(service.setMarket('sampleBot', 'ETH', 'spot')).rejects.toMatchObject({ status: 409 });
    events.findOne.mockResolvedValueOnce({ type: 'OPEN', tradeId: 'open' });
    await expect(service.setMarket('sampleBot', 'ETH', 'perpetual')).rejects.toMatchObject({ status: 409 });
    expect(lookup).not.toHaveBeenCalled();
    await expect(service.setMarket('sampleBot', 'UNKNOWN', 'perpetual')).rejects.toMatchObject({ status: 400 });
    expect(bots.findOneAndUpdate).not.toHaveBeenCalled();
    await expect(service.setMarket('sampleBot', 'ETH', 'perpetual')).rejects.toMatchObject({ status: 409 });
    expect(bots.findOneAndUpdate).toHaveBeenCalledTimes(1);
    await service.onModuleDestroy();
  });
});

describe('BotsService trade review', () => {
  afterEach(() => vi.restoreAllMocks());

  const closed = {
    tradeId: 'BTC:1:LONG', type: 'CLOSE' as const, timestamp: 1_800_000_000_000, market: 'BTC',
    direction: 'LONG' as const, price: 100, quantity: 1, fee: 0.01, funding: 0.02,
    realizedPnl: 1.5, reason: 'TARGET',
  };
  const open = {
    tradeId: 'BTC:2:SHORT', type: 'OPEN' as const, timestamp: 1_800_000_100_000, market: 'BTC',
    direction: 'SHORT' as const, price: 47_552, quantity: 0.03677, fee: 0.78,
    stop: 47_771.46, target: 47_222.81, realizedPnl: null,
  };

  function database(latest: unknown) {
    const bots = {
      findOne: vi.fn(async () => ({
        network: 'mainnet' as const, settings: { execution: { mode: 'paper' as const } },
      })),
    };
    const events = {
      find: vi.fn(() => ({ sort: () => ({ limit: () => ({ toArray: async () => [closed] }) }) })),
      findOne: vi.fn(async () => latest),
    };
    vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
      return Object.assign(new Db(this, 'samplebot'), {
        collection: (name: string) => name === 'bots' ? bots : events,
      });
    });
    return { bots, events };
  }

  it('reports the open journal position next to closed trades', async () => {
    database(open);
    const service = new BotsService(marketAccount);
    expect(await service.getTrades('sampleBot', 5)).toEqual({
      mode: 'paper',
      openTrade: {
        tradeId: open.tradeId, timestamp: open.timestamp, market: 'BTC', direction: 'SHORT',
        price: 47_552, quantity: 0.03677, fee: 0.78, stop: 47_771.46, target: 47_222.81,
      },
      trades: [closed],
    });
    await service.onModuleDestroy();
  });

  it('reports the residual position of a partial reduction as the open trade', async () => {
    database({
      type: 'REDUCE', tradeId: open.tradeId, timestamp: 1_800_000_200_000,
      market: 'BTC', direction: 'SHORT', price: 47_400, quantity: 0.01,
      fee: 0.21, stop: 47_700, target: 47_150, realizedPnl: 1.2,
      position: {
        tradeId: open.tradeId, market: 'BTC', direction: 'SHORT', quantity: 0.02677,
        entryPrice: 47_552, entryFee: 0.57, openedAt: open.timestamp, stop: 47_700, target: 47_150,
      },
    });
    const service = new BotsService(marketAccount);
    expect((await service.getTrades('sampleBot', 5))?.openTrade).toEqual({
      tradeId: open.tradeId, timestamp: open.timestamp, market: 'BTC', direction: 'SHORT',
      price: 47_552, quantity: 0.02677, fee: 0.57, stop: 47_700, target: 47_150,
    });
    await service.onModuleDestroy();
  });

  it('counts partial reductions in realized P&L without completing the trade', async () => {
    const bots = {
      findOne: vi.fn(async () => ({
        network: 'mainnet' as const, settings: { execution: { mode: 'paper' as const } },
      })),
    };
    const events = [
      { type: 'OPEN', timestamp: Date.parse('2026-12-10T09:00:00Z'), realizedPnl: null, funding: null },
      {
        type: 'REDUCE', timestamp: Date.parse('2026-12-10T10:00:00Z'), realizedPnl: 2.5,
        funding: 0.25,
        fundingCharges: [{ timestamp: Date.parse('2026-12-10T10:00:00Z'), amount: 0.25 }],
      },
    ];
    const eventsCollection = {
      find: vi.fn(() => ({ sort: () => ({ toArray: async () => events }) })),
    };
    vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
      return Object.assign(new Db(this, 'samplebot'), {
        collection: (name: string) => name === 'bots' ? bots : eventsCollection,
      });
    });
    const service = new BotsService(marketAccount);
    expect(await service.getPerformance('sampleBot', '2026-12-10')).toEqual({
      date: '2026-12-10',
      mode: 'paper',
      openedTrades: 1,
      completedTrades: 0,
      wins: 0,
      losses: 0,
      pricePnl: 2.75,
      funding: 0.25,
      realizedPnl: 2.5,
    });
    await service.onModuleDestroy();
  });

  it('returns no open trade when the newest event is a close', async () => {
    database({ type: 'CLOSE', tradeId: 'BTC:1:LONG', timestamp: 1_800_000_000_000 });
    const service = new BotsService(marketAccount);
    expect((await service.getTrades('sampleBot', 5))?.openTrade).toBeNull();
    await service.onModuleDestroy();
  });

  it('refuses to present a malformed stored open execution', async () => {
    database({ ...open, quantity: '0.03677' });
    const service = new BotsService(marketAccount);
    await expect(service.getTrades('sampleBot', 5)).rejects.toMatchObject({ status: 503 });
    await service.onModuleDestroy();
  });
});
