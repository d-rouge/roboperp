import { afterEach, describe, expect, it, vi } from 'vitest';
import { Db, MongoClient } from 'mongodb';
import { descriptorHash, emaAtrParameterDescriptor, validateParameters } from '@algo-trading/strategies/parameters';
import { BotsService, type BotSettings, type StrategyDefinition } from './bots.service.js';
import { MarketAccountService } from './market-account.service.js';
import { parseStrategyParameterUpdate } from './strategy-configuration.js';

const validatedDefaults = validateParameters(emaAtrParameterDescriptor, {});
if (!validatedDefaults.ok) throw new Error('Invalid test descriptor');
const parameters = validatedDefaults.value;
const hash = descriptorHash(emaAtrParameterDescriptor);
const definition: StrategyDefinition = {
  id: 'ema-atr-pullback', label: 'EMA / ATR pullback', description: 'EMA/ATR',
  operationContexts: ['perpetual'], implementationVersion: '1.0.0', packageVersion: '0.1.0',
  parameterSchemaVersion: 1, stateSchemaVersion: 1,
  parameters: emaAtrParameterDescriptor, descriptorHash: hash,
};
const settings: BotSettings = {
  market: 'BTC', operationContext: 'perpetual', strategyId: definition.id,
  strategyParameters: parameters, strategyDescriptorHash: hash,
  paperCapitalUsd: 1000, leverage: 1, marketMonitorEnabled: false, marketMonitorIntervalMs: 10000,
  strategy: { trendFastEma: 20, trendSlowEma: 50, signalEma: 20, atrPeriod: 14 },
  risk: { riskPerTrade: 0.0025, maxDailyLoss: 0.01, maxDailyTrades: 4, cooldownCandles: 2 },
  execution: { mode: 'exchange', stopAtrMultiplier: 1.2, targetRMultiplier: 1.5, feeBps: 4.5, slippageBps: 2 },
};
const update = {
  strategyId: definition.id, descriptorHash: hash,
  parameters: { ...parameters, fastPeriod: 21 }, expectedSettings: settings,
};

function fixture() {
  const bot = {
    name: 'sampleBot', settings, strategyEnabled: false,
    lastSeenAt: new Date(), network: 'testnet', availableStrategies: [definition],
  };
  const collection = {
    findOne: vi.fn().mockResolvedValue(bot),
    findOneAndUpdate: vi.fn().mockResolvedValue(bot),
  };
  vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
    return Object.assign(new Db(this, 'samplebot'), { collection: () => collection });
  });
  return { bot, collection, service: new BotsService(new MarketAccountService()) };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('Installed strategy parameters', () => {
  it('preserves typed generic parameters and rejects unknown request fields', () => {
    expect(parseStrategyParameterUpdate(update)).toEqual(update);
    for (const body of [
      { ...update, unexpected: true }, { ...update, descriptorHash: 'stale' },
      { ...update, strategyId: '../unknown' },
      { ...update, expectedSettings: { ...settings, strategyDescriptorHash: undefined } },
      { ...update, expectedSettings: { ...settings, strategyParameters: { bad: {} } } },
    ]) expect(() => parseStrategyParameterUpdate(body)).toThrow();
  });

  it('validates published metadata and atomically saves only desired parameters', async () => {
    const { service, collection } = fixture();
    await service.updateStrategyParameters('sampleBot', update);
    expect(collection.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'sampleBot', settings, strategyEnabled: { $ne: true }, availableStrategies: [definition] },
      {
        $set: {
          settings: { ...settings, strategyParameters: update.parameters,
            strategy: { ...settings.strategy, trendFastEma: 21 } },
          allocationPendingRestart: true,
        },
        $unset: { strategyInitialization: '' },
      },
      { returnDocument: 'after' },
    );
    await service.onModuleDestroy();
  });

  it.each([
    { ...parameters, slowPeriod: 10 },
    { ...parameters, fastPeriod: '21' },
    { ...parameters, unexpected: 1 },
    { ...parameters, trendTimeframe: '1h' },
    { ...parameters, fastPeriod: null },
  ])('rejects invalid parameters without writing %j', async (raw) => {
    const { service, collection } = fixture();
    await expect(service.updateStrategyParameters('sampleBot', { ...update, parameters: raw }))
      .rejects.toMatchObject({ status: 400 });
    expect(collection.findOneAndUpdate).not.toHaveBeenCalled();
    await service.onModuleDestroy();
  });

  it('rejects stale descriptors, settings and raced writes', async () => {
    const { service, collection } = fixture();
    await expect(service.updateStrategyParameters('sampleBot', { ...update, descriptorHash: '0'.repeat(64) }))
      .rejects.toMatchObject({ status: 409 });
    await expect(service.updateStrategyParameters('sampleBot', {
      ...update, expectedSettings: { ...settings, market: 'ETH' },
    })).rejects.toMatchObject({ status: 409 });
    expect(collection.findOneAndUpdate).not.toHaveBeenCalled();
    collection.findOneAndUpdate.mockResolvedValueOnce(null);
    await expect(service.updateStrategyParameters('sampleBot', update)).rejects.toMatchObject({ status: 409 });
    await service.onModuleDestroy();
  });

  it('requires an installed descriptor, a paused strategy, and supported context', async () => {
    const { service, collection, bot } = fixture();
    collection.findOne.mockResolvedValueOnce({ ...bot, availableStrategies: [{ ...definition, parameters: undefined }] });
    await expect(service.updateStrategyParameters('sampleBot', update)).rejects.toMatchObject({ status: 409 });
    collection.findOne.mockResolvedValueOnce({ ...bot, strategyEnabled: true });
    await expect(service.updateStrategyParameters('sampleBot', update)).rejects.toMatchObject({ status: 409 });
    const spot = { ...settings, operationContext: 'spot' as const };
    collection.findOne.mockResolvedValueOnce({ ...bot, settings: spot });
    await expect(service.updateStrategyParameters('sampleBot', { ...update, expectedSettings: spot }))
      .rejects.toMatchObject({ status: 409 });
    expect(collection.findOneAndUpdate).not.toHaveBeenCalled();
    await service.onModuleDestroy();
  });

  it('does not allow the legacy settings route to bypass schema-aware edits', async () => {
    const { service, collection } = fixture();
    for (const input of [
      { ...settings, strategy: { ...settings.strategy, trendFastEma: 21 } },
      { ...settings, strategyParameters: update.parameters, strategy: { ...settings.strategy, trendFastEma: 21 } },
      { ...settings, strategyParameters: undefined, strategyDescriptorHash: undefined },
    ]) await expect(service.updateSettings('sampleBot', input)).rejects.toMatchObject({ status: 409 });
    expect(collection.findOneAndUpdate).not.toHaveBeenCalled();
    await service.onModuleDestroy();
  });

  it('rejects unsupported or corrupted published schemas visibly', async () => {
    const { service, collection, bot } = fixture();
    collection.findOne.mockResolvedValueOnce({ ...bot, availableStrategies: [{
      ...definition, parameters: { ...emaAtrParameterDescriptor, schema: {
        ...emaAtrParameterDescriptor.schema, allOf: [],
      } },
    }] });
    await expect(service.updateStrategyParameters('sampleBot', update)).rejects.toMatchObject({ status: 409 });
    expect(collection.findOneAndUpdate).not.toHaveBeenCalled();
    await service.onModuleDestroy();
  });

  it('rechecks catalog compatibility on Play while always permitting Stop', async () => {
    const { service, collection, bot } = fixture();
    collection.findOne.mockResolvedValueOnce({ ...bot, availableStrategies: [{
      ...definition, compatibility: { compatible: false,
        issues: [{ path: 'instrument', code: 'unsupported', message: 'Unsupported instrument' }] },
    }] });
    await expect(service.setStrategyEnabled('sampleBot', true)).rejects.toMatchObject({ status: 409 });
    expect(collection.findOneAndUpdate).not.toHaveBeenCalled();
    await service.setStrategyEnabled('sampleBot', false);
    expect(collection.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'sampleBot' }, { $set: { strategyEnabled: false } }, expect.any(Object),
    );
    await service.onModuleDestroy();
  });
});

describe('Initialization simulation proxy', () => {
  const report = { botName: 'sampleBot', mode: 'simulation', status: 'ready', ordersSubmitted: 0 };

  it('calls only the configured bot and forwards a no-order simulation result', async () => {
    const { service, collection } = fixture();
    vi.stubEnv('BOT_API_URL', 'http://127.0.0.1:3000/');
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify(report)));
    vi.stubGlobal('fetch', fetcher);
    expect(await service.simulateInitialization('sampleBot')).toEqual(report);
    expect(fetcher).toHaveBeenCalledWith(
      'http://127.0.0.1:3000/bots/sampleBot/strategy/initialization',
      expect.objectContaining({ method: 'POST', signal: expect.any(AbortSignal) }),
    );
    expect(collection.findOneAndUpdate).not.toHaveBeenCalled();
    await service.onModuleDestroy();
  });

  it('does not contact a bot that is missing, offline, running, or in spot context', async () => {
    const { service, collection, bot } = fixture();
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    collection.findOne.mockResolvedValueOnce(null);
    expect(await service.simulateInitialization('missing')).toBeNull();
    for (const current of [
      { ...bot, strategyEnabled: true }, { ...bot, lastSeenAt: new Date(0) },
      { ...bot, settings: { ...settings, operationContext: 'spot' } },
    ]) {
      collection.findOne.mockResolvedValueOnce(current);
      await expect(service.simulateInitialization('sampleBot')).rejects.toMatchObject({ status: 409 });
    }
    expect(fetcher).not.toHaveBeenCalled();
    await service.onModuleDestroy();
  });

  it('surfaces transport failures, rejects malformed results, and preserves bot conflicts', async () => {
    const { service } = fixture();
    const fetcher = vi.fn().mockRejectedValueOnce(new Error('Connection refused'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...report, botName: 'differentBot' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...report, ordersSubmitted: 1 })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: 'Configuration changed' }), { status: 409 }));
    vi.stubGlobal('fetch', fetcher);
    for (const status of [503, 503, 503, 409]) {
      await expect(service.simulateInitialization('sampleBot')).rejects.toMatchObject({ status });
    }
    await service.onModuleDestroy();
  });
});
