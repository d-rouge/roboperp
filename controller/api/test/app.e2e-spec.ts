import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import type { Server } from 'node:http';
import request from 'supertest';
import { AppModule } from './../src/app.module.js';
import { BotsService } from './../src/bots/bots.service.js';

const configuration = {
  name: 'sampleBot',
  displayName: 'RoboPerp',
  availableStrategies: [{
    id: 'ema-atr-pullback', label: 'EMA / ATR pullback',
    description: '15-minute EMA trend with 5-minute EMA/ATR entry signals.',
    operationContexts: ['perpetual'],
  }],
  description: {
    market: 'BTC perpetual',
    venue: 'Hyperliquid',
    network: 'Mainnet',
    execution: 'Hyperliquid orders',
    summary: '15-minute trend, 5-minute signals.',
    details: 'Submits protected IOC orders to the configured Hyperliquid network.',
  },
  strategyEnabled: false,
  operationContext: 'perpetual',
  allocationPendingRestart: false,
  online: true,
  startedAt: '2026-09-25T12:00:00.000Z',
  settings: {
    market: 'BTC',
    operationContext: 'perpetual',
    strategyId: 'ema-atr-pullback',
    paperCapitalUsd: 10_000,
    leverage: 1,
    marketMonitorEnabled: false,
    marketMonitorIntervalMs: 10_000,
    strategy: { trendFastEma: 20, trendSlowEma: 50, signalEma: 20, atrPeriod: 14 },
    risk: { riskPerTrade: 0.0025, maxDailyLoss: 0.01, maxDailyTrades: 4, cooldownCandles: 2 },
    execution: { mode: 'exchange', stopAtrMultiplier: 1.2, targetRMultiplier: 1.5, feeBps: 4.5, slippageBps: 2 },
  },
};

describe('AppController (e2e)', () => {
  let app: INestApplication<Server>;
  let strategyEnabled: boolean;

  beforeEach(async () => {
    strategyEnabled = false;
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(BotsService)
      .useValue({
        list: async () => [{ name: 'sampleBot', displayName: configuration.displayName, description: configuration.description, strategyEnabled, operationContext: 'perpetual', allocationPendingRestart: false, online: true, startedAt: configuration.startedAt }],
        getConfiguration: async (name: string) =>
          name === 'sampleBot' ? { ...configuration, strategyEnabled } : null,
        getMarkets: async (name: string) =>
          name === 'sampleBot' ? { network: 'testnet', kind: 'perpetual',
            markets: [{ market: 'ETH', symbol: 'ETH/USDC', kind: 'perpetual', isCanonical: true }] } : null,
        setMarket: async (name: string, market: string) =>
          name === 'sampleBot' ? { ...configuration, settings: { ...configuration.settings, market },
            allocationPendingRestart: true } : null,
        getMarketAccount: async (name: string) =>
          name === 'sampleBot' ? {
            accountAbstraction: 'unifiedAccount',
            market: { symbol: 'BTC/USD', kind: 'perpetual', isCanonical: true },
            price: { usd: 84000, source: 'perpetual mark', bidUsd: null, askUsd: null },
            balances: { availableUsd: 0, availableBase: null },
            fees: { takerBps: 4.5, makerBps: 1.5 },
            perpetual: { hourlyFundingRate: 0, maxLeverage: 40, accountLeverage: null,
              position: null, realizedPnl: 0 },
            asOf: '2026-09-29T09:00:00.000Z',
          } : null,
        getAgentValidity: async (name: string) =>
          name === 'sampleBot' ? {
            listed: true, name: 'botAgent', validUntil: '2026-10-01T12:00:00.000Z', asOf: '2026-09-29T09:00:00.000Z',
          } : null,
        getTrades: async (name: string) => name === 'sampleBot' ? {
          mode: 'paper',
          openTrade: {
            tradeId: 'BTC:2:SHORT', timestamp: 1_800_000_100_000, market: 'BTC', direction: 'SHORT',
            price: 100, quantity: 1, fee: 0.01, stop: 110, target: 90,
          },
          trades: [{
            tradeId: 'BTC:1:LONG', timestamp: 1_800_000_000_000, market: 'BTC', direction: 'LONG',
            price: 100, quantity: 1, fee: 0.01, funding: 0.02, realizedPnl: 1.5, reason: 'TARGET',
          }],
        } : null,
        getTrade: async (name: string, tradeId: string) => name === 'sampleBot' && tradeId === 'BTC:1:LONG' ? {
          mode: 'paper', tradeId, events: [], logs: [],
        } : null,
        getLogs: async (name: string) => name === 'sampleBot' ? {
          mode: 'paper',
          logs: [{ timestamp: '2026-12-10T10:00:00.000Z', level: 'error', event: 'strategy_execution_error', payload: { message: 'boom' } }],
        } : null,
        getPerformance: async (name: string, date: string) =>
          name === 'sampleBot' ? {
            date, mode: 'paper', openedTrades: 1, completedTrades: 2, wins: 1, losses: 1,
            pricePnl: -2.5, funding: 0.5, realizedPnl: -3,
          } : null,
        updateSettings: async (name: string, settings: typeof configuration.settings) =>
          name === 'sampleBot' ? { ...configuration, settings, strategyEnabled } : null,
        updateStrategyParameters: async (name: string, update: { parameters: unknown; descriptorHash: string }) =>
          name === 'sampleBot' ? { ...configuration, allocationPendingRestart: true,
            settings: { ...configuration.settings, strategyParameters: update.parameters,
              strategyDescriptorHash: update.descriptorHash } } : null,
        simulateInitialization: async (name: string) =>
          name === 'sampleBot' ? { botName: name, mode: 'simulation', status: 'ready', ordersSubmitted: 0 } : null,
        setOperationContext: async (name: string, kind: 'spot' | 'perpetual') =>
          name === 'sampleBot' ? { ...configuration, operationContext: kind,
            settings: { ...configuration.settings, operationContext: kind },
            allocationPendingRestart: true } : null,
        setStrategyEnabled: async (name: string, enabled: boolean) => {
          if (name !== 'sampleBot') return null;
          strategyEnabled = enabled;
          return { name, displayName: configuration.displayName, description: configuration.description, strategyEnabled, operationContext: 'perpetual', allocationPendingRestart: false, online: true, startedAt: configuration.startedAt };
        },
      })
      .compile();

    app = moduleFixture.createNestApplication();
    await app.init();
  });

  it('/api/health (GET)', () => {
    return request(app.getHttpServer())
      .get('/api/health')
      .expect(200)
      .expect({ status: 'ok' });
  });

  it('/api/bots (GET)', () => {
    return request(app.getHttpServer())
      .get('/api/bots')
      .expect(200)
      .expect({ bots: [{ name: 'sampleBot', displayName: 'RoboPerp', description: configuration.description, strategyEnabled: false, operationContext: 'perpetual', allocationPendingRestart: false, online: true, startedAt: configuration.startedAt }] });
  });

  it('/api/bots/:name/configuration (GET)', () => {
    return request(app.getHttpServer())
      .get('/api/bots/sampleBot/configuration')
      .expect(200)
      .expect(configuration);
  });

  it('returns selected market metadata, balances and fees', () => {
    return request(app.getHttpServer())
      .get('/api/bots/sampleBot/market-account')
      .expect(200)
      .expect({
        accountAbstraction: 'unifiedAccount',
        market: { symbol: 'BTC/USD', kind: 'perpetual', isCanonical: true },
        price: { usd: 84000, source: 'perpetual mark', bidUsd: null, askUsd: null },
        balances: { availableUsd: 0, availableBase: null },
        fees: { takerBps: 4.5, makerBps: 1.5 },
        perpetual: { hourlyFundingRate: 0, maxLeverage: 40, accountLeverage: null,
          position: null, realizedPnl: 0 },
        asOf: '2026-09-29T09:00:00.000Z',
      });

  });

  it('lists markets and validates selections on the dedicated route', async () => {
    await request(app.getHttpServer()).get('/api/bots/sampleBot/markets').expect(200)
      .expect({ network: 'testnet', kind: 'perpetual',
        markets: [{ market: 'ETH', symbol: 'ETH/USDC', kind: 'perpetual', isCanonical: true }] });
    await request(app.getHttpServer()).put('/api/bots/sampleBot/market')
      .send({ market: 'ETH', kind: 'perpetual' }).expect(200)
      .expect({ ...configuration, settings: { ...configuration.settings, market: 'ETH' },
        allocationPendingRestart: true });
    for (const body of [
      { market: 'ETH' }, { market: 'ETH', kind: 'margin' },
      { market: { $ne: 'BTC' }, kind: 'spot' }, { market: '../ETH', kind: 'perpetual' },
      { market: 'ETH', kind: 'perpetual', strategyEnabled: true },
    ]) {
      await request(app.getHttpServer()).put('/api/bots/sampleBot/market').send(body).expect(400);
    }
    await request(app.getHttpServer()).get('/api/bots/unknown/markets').expect(404);
    await request(app.getHttpServer()).put('/api/bots/unknown/market')
      .send({ market: 'ETH', kind: 'perpetual' }).expect(404);
  });

  it('returns the registered agent expiry independently from market data', () => {
    return request(app.getHttpServer())
      .get('/api/bots/sampleBot/agent-validity')
      .expect(200)
      .expect({
        listed: true, name: 'botAgent', validUntil: '2026-10-01T12:00:00.000Z', asOf: '2026-09-29T09:00:00.000Z',
      });
  });

  it('returns recent trades for review', () => {
    return request(app.getHttpServer())
      .get('/api/bots/sampleBot/trades?limit=5')
      .expect(200)
      .expect({
        mode: 'paper',
        openTrade: {
          tradeId: 'BTC:2:SHORT', timestamp: 1_800_000_100_000, market: 'BTC', direction: 'SHORT',
          price: 100, quantity: 1, fee: 0.01, stop: 110, target: 90,
        },
        trades: [{
          tradeId: 'BTC:1:LONG', timestamp: 1_800_000_000_000, market: 'BTC', direction: 'LONG',
          price: 100, quantity: 1, fee: 0.01, funding: 0.02, realizedPnl: 1.5, reason: 'TARGET',
        }],
      });
  });

  it('rejects an invalid trades limit and a missing trade', async () => {
    await request(app.getHttpServer()).get('/api/bots/sampleBot/trades?limit=0').expect(400);
    await request(app.getHttpServer()).get('/api/bots/sampleBot/trades/missing').expect(404);
  });

  it('returns a trade with its logs and the recent operational logs', async () => {
    await request(app.getHttpServer()).get('/api/bots/sampleBot/trades/BTC:1:LONG')
      .expect(200).expect({ mode: 'paper', tradeId: 'BTC:1:LONG', events: [], logs: [] });
    await request(app.getHttpServer()).get('/api/bots/sampleBot/logs?limit=20')
      .expect(200)
      .expect({
        mode: 'paper',
        logs: [{ timestamp: '2026-12-10T10:00:00.000Z', level: 'error', event: 'strategy_execution_error', payload: { message: 'boom' } }],
      });
  });

  it('returns daily performance with funding split from price P&L', () => {
    return request(app.getHttpServer())
      .get('/api/bots/sampleBot/performance?date=2026-12-10')
      .expect(200)
      .expect({
        date: '2026-12-10', mode: 'paper', openedTrades: 1, completedTrades: 2,
        wins: 1, losses: 1, pricePnl: -2.5, funding: 0.5, realizedPnl: -3,
      });
  });

  it('rejects an invalid performance date', () => {
    return request(app.getHttpServer())
      .get('/api/bots/sampleBot/performance?date=2026-13-40')
      .expect(400);
  });

  it('does not fetch performance for an unknown bot', () => {
    return request(app.getHttpServer())
      .get('/api/bots/unknown/performance')
      .expect(404);
  });

  it('validates and routes a stopped-context switch separately from settings updates', async () => {
    await request(app.getHttpServer()).put('/api/bots/sampleBot/operation-context')
      .send({ kind: 'spot' }).expect(200)
      .expect({ ...configuration, operationContext: 'spot',
        settings: { ...configuration.settings, operationContext: 'spot' },
        allocationPendingRestart: true });
    await request(app.getHttpServer()).put('/api/bots/sampleBot/operation-context')
      .send({ kind: 'margin' }).expect(400);
    await request(app.getHttpServer()).put('/api/bots/sampleBot/operation-context')
      .send({ kind: 'spot', strategyEnabled: false }).expect(400);
  });

  it('updates only the addressed bot settings and returns the saved configuration', () => {
    const settings = {
      ...configuration.settings,
      strategy: { ...configuration.settings.strategy, trendFastEma: 12 },
    };
    return request(app.getHttpServer())
      .put('/api/bots/sampleBot/configuration')
      .send(settings)
      .expect(200)
      .expect({ ...configuration, settings });
  });

  it('routes parameter updates with descriptor identity and a settings snapshot', async () => {
    const body = {
      strategyId: 'ema-atr-pullback', descriptorHash: 'a'.repeat(64),
      parameters: { fastPeriod: 21 }, expectedSettings: configuration.settings,
    };
    await request(app.getHttpServer()).put('/api/bots/sampleBot/strategy/parameters')
      .send(body).expect(200).expect({
        ...configuration, allocationPendingRestart: true,
        settings: { ...configuration.settings, strategyParameters: body.parameters, strategyDescriptorHash: body.descriptorHash },
      });
    for (const invalid of [
      { ...body, descriptorHash: 'wrong' }, { ...body, expectedSettings: null },
      { ...body, extra: true }, { ...body, parameters: undefined },
    ]) await request(app.getHttpServer()).put('/api/bots/sampleBot/strategy/parameters').send(invalid).expect(400);
    await request(app.getHttpServer()).put('/api/bots/missing/strategy/parameters').send(body).expect(404);
  });

  it('simulates only the saved configuration without starting the strategy', async () => {
    await request(app.getHttpServer()).post('/api/bots/sampleBot/strategy/initialization')
      .expect(201).expect({ botName: 'sampleBot', mode: 'simulation', status: 'ready', ordersSubmitted: 0 });
    await request(app.getHttpServer()).post('/api/bots/sampleBot/strategy/initialization')
      .send({ strategyEnabled: true }).expect(400);
    await request(app.getHttpServer()).post('/api/bots/missing/strategy/initialization').expect(404);
    expect(strategyEnabled).toBe(false);
  });

  it('rejects invalid or incomplete settings', async () => {
    await request(app.getHttpServer())
      .put('/api/bots/sampleBot/configuration')
      .send({ ...configuration.settings, strategy: { ...configuration.settings.strategy, trendSlowEma: 10 } })
      .expect(400);
    await request(app.getHttpServer())
      .put('/api/bots/sampleBot/configuration')
      .send({ ...configuration.settings, '$set': { strategyEnabled: true } })
      .expect(400);
    await request(app.getHttpServer())
      .put('/api/bots/sampleBot/configuration')
      .send({ market: 'BTC' })
      .expect(400);
    await request(app.getHttpServer())
      .put('/api/bots/sampleBot/configuration')
      .send({ ...configuration.settings, strategyId: '../unknown' })
      .expect(400);
    await request(app.getHttpServer())
      .put('/api/bots/sampleBot/configuration')
      .send({ ...configuration.settings, strategyId: undefined })
      .expect(400);
  });

  it('starts and stops the bot strategy without changing bot registration', async () => {
    await request(app.getHttpServer())
      .post('/api/bots/sampleBot/strategy/start')
      .expect(201)
      .expect({ name: 'sampleBot', displayName: 'RoboPerp', description: configuration.description, strategyEnabled: true, operationContext: 'perpetual', allocationPendingRestart: false, online: true, startedAt: configuration.startedAt });

    await request(app.getHttpServer())
      .get('/api/bots')
      .expect(200)
      .expect({ bots: [{ name: 'sampleBot', displayName: 'RoboPerp', description: configuration.description, strategyEnabled: true, operationContext: 'perpetual', allocationPendingRestart: false, online: true, startedAt: configuration.startedAt }] });

    await request(app.getHttpServer())
      .post('/api/bots/sampleBot/strategy/stop')
      .expect(201)
      .expect({ name: 'sampleBot', displayName: 'RoboPerp', description: configuration.description, strategyEnabled: false, operationContext: 'perpetual', allocationPendingRestart: false, online: true, startedAt: configuration.startedAt });
  });

  it('returns 404 when the bot is not registered', () => {
    return request(app.getHttpServer())
      .get('/api/bots/unknown/configuration')
      .expect(404);
  });

  it('does not fetch account data for an unknown bot', () => {
    return request(app.getHttpServer())
      .get('/api/bots/unknown/market-account')
      .expect(404);
  });

  it('does not fetch agent data for an unknown bot', () => {
    return request(app.getHttpServer()).get('/api/bots/unknown/agent-validity').expect(404);
  });

  afterEach(async () => {
    await app.close();
  });
});
