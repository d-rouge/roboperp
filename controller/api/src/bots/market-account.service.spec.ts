import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InfoClient } from '@nktkas/hyperliquid';
import { MarketAccountService } from './market-account.service.js';

const user = '0xc60A35cfCf13374C588e156e7d52459125Ff5D03';
const agent = '0x0A778F4ab7546793FE6d7bD4fD321C08B7947664';

afterEach(() => vi.restoreAllMocks());
beforeEach(() => { vi.spyOn(InfoClient.prototype, 'userAbstraction').mockResolvedValue('disabled'); });

it('lists only active native perpetual markets with supported size precision, sorted by symbol', async () => {
  const lookup = vi.spyOn(InfoClient.prototype, 'meta').mockResolvedValue({
    universe: [
      { name: 'ETH', szDecimals: 4, maxLeverage: 25 },
      { name: 'BTC', szDecimals: 5, maxLeverage: 40 },
      { name: 'OLD', szDecimals: 3, maxLeverage: 5, isDelisted: true },
      { name: 'INVALID', szDecimals: -1, maxLeverage: 5 },
      { name: 'dex:XYZ', szDecimals: 2, maxLeverage: 5 },
    ],
  } as Awaited<ReturnType<InfoClient['meta']>>);
  expect(await new MarketAccountService().listMarkets('testnet', 'perpetual')).toEqual({
    network: 'testnet', kind: 'perpetual', markets: [
      { market: 'BTC', symbol: 'BTC/USDC', kind: 'perpetual', isCanonical: true },
      { market: 'ETH', symbol: 'ETH/USDC', kind: 'perpetual', isCanonical: true },
    ],
  });
  expect(lookup).toHaveBeenCalledTimes(1);
});

it('lists only unambiguous USDC spot pairs, preserves BTC alias and noncanonical status', async () => {
  vi.spyOn(InfoClient.prototype, 'spotMeta').mockResolvedValue({
    tokens: [
      { name: 'USDC', index: 0, isCanonical: true },
      { name: 'UBTC', index: 1, isCanonical: true },
      { name: 'BTC', index: 2, isCanonical: false },
      { name: 'DUP', index: 3, isCanonical: true },
      { name: 'DUP', index: 4, isCanonical: false },
      { name: 'MULTI', index: 5, isCanonical: true },
      { name: 'OTHER', index: 6, isCanonical: false },
    ],
    universe: [
      { tokens: [1, 0], name: '@1', index: 1, isCanonical: true },
      { tokens: [2, 0], name: '@2', index: 2, isCanonical: false },
      { tokens: [3, 0], name: '@3', index: 3, isCanonical: true },
      { tokens: [5, 0], name: '@4', index: 4, isCanonical: true },
      { tokens: [5, 0], name: '@5', index: 5, isCanonical: false },
      { tokens: [6, 0], name: '@6', index: 6, isCanonical: false },
      { tokens: [6, 1], name: '@7', index: 7, isCanonical: true },
    ],
  } as unknown as Awaited<ReturnType<InfoClient['spotMeta']>>);
  expect(await new MarketAccountService().listMarkets('mainnet', 'spot')).toEqual({
    network: 'mainnet', kind: 'spot', markets: [
      { market: 'OTHER', symbol: 'OTHER/USDC', kind: 'spot', isCanonical: false },
      { market: 'BTC', symbol: 'UBTC/USDC', kind: 'spot', isCanonical: true },
    ],
  });
});

it('reports catalog failure explicitly rather than returning an empty successful list', async () => {
  vi.spyOn(InfoClient.prototype, 'meta').mockRejectedValue(new Error('Network unavailable'));
  await expect(new MarketAccountService().listMarkets('testnet', 'perpetual'))
    .rejects.toMatchObject({ status: 503 });
});

it('reads the configured agent expiry from the selected network and main account', async () => {
  const lookup = vi.spyOn(InfoClient.prototype, 'extraAgents').mockResolvedValue([
    { address: agent.toLowerCase() as `0x${string}`, name: 'sample', validUntil: 1790800000000 },
  ]);
  const result = await new MarketAccountService().readAgentValidity('testnet', user, agent);
  expect(lookup).toHaveBeenCalledWith({ user });
  expect(result).toEqual({
    listed: true, name: 'sample', validUntil: new Date(1790800000000).toISOString(), asOf: expect.any(String),
  });
});

it('distinguishes an agent with no expiry from one absent from the list', async () => {
  const lookup = vi.spyOn(InfoClient.prototype, 'extraAgents').mockResolvedValue([
    { address: agent as `0x${string}`, name: 'sample', validUntil: null },
  ]);
  expect(await new MarketAccountService().readAgentValidity('mainnet', user, agent))
    .toMatchObject({ listed: true, name: 'sample', validUntil: null });
  lookup.mockResolvedValue([]);
  expect(await new MarketAccountService().readAgentValidity('mainnet', user, agent))
    .toMatchObject({ listed: false, name: null, validUntil: null });
  lookup.mockResolvedValue([{ address: agent as `0x${string}`, name: '  ', validUntil: null }]);
  expect(await new MarketAccountService().readAgentValidity('mainnet', user, agent))
    .toMatchObject({ listed: true, name: null, validUntil: null });
});

it('reports agent lookup failures and invalid expiry instead of showing a false renewal date', async () => {
  const lookup = vi.spyOn(InfoClient.prototype, 'extraAgents').mockRejectedValue(new Error('Unavailable'));
  await expect(new MarketAccountService().readAgentValidity('testnet', user, agent))
    .rejects.toMatchObject({ status: 503 });
  lookup.mockResolvedValue([{ address: agent as `0x${string}`, name: 'sample', validUntil: NaN }]);
  await expect(new MarketAccountService().readAgentValidity('testnet', user, agent))
    .rejects.toMatchObject({ status: 503 });
});

function perp() {
  vi.spyOn(InfoClient.prototype, 'metaAndAssetCtxs').mockResolvedValue([
    { universe: [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }] },
    [{ markPx: '84000', funding: '-0.00001234' }],
  ] as unknown as Awaited<ReturnType<InfoClient['metaAndAssetCtxs']>>);
  vi.spyOn(InfoClient.prototype, 'clearinghouseState').mockResolvedValue({
    withdrawable: '3.999999', assetPositions: [],
  } as unknown as Awaited<ReturnType<InfoClient['clearinghouseState']>>);
  vi.spyOn(InfoClient.prototype, 'userFees').mockResolvedValue({
    userCrossRate: '0.00045', userAddRate: '0.00015',
  } as Awaited<ReturnType<InfoClient['userFees']>>);
}

function spot() {
  vi.spyOn(InfoClient.prototype, 'spotMetaAndAssetCtxs').mockResolvedValue([{
    tokens: [
      { name: 'USDC', index: 0, isCanonical: true },
      { name: 'BTC', index: 69, isCanonical: false },
    ],
    universe: [{ tokens: [69, 0], name: '@50', index: 50, isCanonical: false }],
  }, [{ coin: '@50', markPx: '6100' }]] as Awaited<ReturnType<InfoClient['spotMetaAndAssetCtxs']>>);
  vi.spyOn(InfoClient.prototype, 'spotClearinghouseState').mockResolvedValue({
    balances: [
      { coin: 'USDC', token: 0, total: '988.879691', hold: '0.009691', entryNtl: '0' },
      { coin: 'BTC', token: 69, total: '2.1', hold: '0.05', entryNtl: '0' },
    ],
  });
  vi.spyOn(InfoClient.prototype, 'userFees').mockResolvedValue({
    userSpotCrossRate: '0.0007', userSpotAddRate: '0.0004',
  } as Awaited<ReturnType<InfoClient['userFees']>>);
  return vi.spyOn(InfoClient.prototype, 'l2Book').mockResolvedValue({
    coin: '@50', time: Date.now(),
    levels: [[], [{ px: '6100', sz: '1', n: 1 }]],
  });
}

it('reads only perpetual balances, current mark, funding, position leverage and fees', async () => {
  perp();
  vi.spyOn(InfoClient.prototype, 'clearinghouseState').mockResolvedValue({
    withdrawable: '3.999999',
    assetPositions: [{ position: {
      coin: 'BTC', leverage: { type: 'cross', value: 3 },
      szi: '0', entryPx: '0', unrealizedPnl: '0',
    } }],
  } as unknown as Awaited<ReturnType<InfoClient['clearinghouseState']>>);
  const spotLookup = vi.spyOn(InfoClient.prototype, 'spotClearinghouseState');
  const result = await new MarketAccountService().read('testnet', 'BTC', user);
  expect(result.market).toEqual({ symbol: 'BTC/USDC', kind: 'perpetual', isCanonical: true });
  expect(result.price).toEqual({
    usd: 84000, source: 'perpetual mark', bidUsd: null, askUsd: null,
  });
  expect(result.balances).toEqual({ availableUsd: 3.999999, availableBase: null });
  expect(result.accountAbstraction).toBe('disabled');
  expect(result.fees).toEqual({ takerBps: 4.5, makerBps: 1.5 });
  expect(result.perpetual).toEqual({
    hourlyFundingRate: -0.00001234, maxLeverage: 40,
    accountLeverage: { type: 'cross', value: 3 },
    position: null,
    realizedPnl: 0,
  });
  expect(spotLookup).not.toHaveBeenCalled();
});

it('reads the selected noncanonical spot pair, its book, balances and fees', async () => {
  const book = spot();
  const perpLookup = vi.spyOn(InfoClient.prototype, 'metaAndAssetCtxs');
  const result = await new MarketAccountService().read('testnet', 'BTC', user, 'spot');
  expect(book).toHaveBeenCalledWith({ coin: '@50' });
  expect(result.market).toEqual({ symbol: 'BTC/USDC', kind: 'spot', isCanonical: false });
  expect(result.price).toEqual({
    usd: 6100, source: 'spot mark', bidUsd: null, askUsd: 6100,
  });
  expect(result.balances).toEqual({ availableUsd: 988.87, availableBase: 2.05 });
  expect(result.fees).toEqual({ takerBps: 7, makerBps: 4 });
  expect(result.perpetual).toBeNull();
  expect(perpLookup).not.toHaveBeenCalled();
});

it('uses the real spot book when the testnet BTC listing is canonical', async () => {
  const book = spot();
  vi.spyOn(InfoClient.prototype, 'spotMetaAndAssetCtxs').mockResolvedValue([{
    tokens: [
      { name: 'USDC', index: 0, isCanonical: true },
      { name: 'BTC', index: 69, isCanonical: true },
    ],
    universe: [{ tokens: [69, 0], name: '@50', index: 50, isCanonical: true }],
  }, [{ coin: '@50', markPx: '84010' }]] as Awaited<ReturnType<InfoClient['spotMetaAndAssetCtxs']>>);
  book.mockResolvedValue({
    coin: '@50', time: Date.now(),
    levels: [[{ px: '84000', sz: '1', n: 1 }], [{ px: '84002', sz: '1', n: 1 }]],
  });
  const perpLookup = vi.spyOn(InfoClient.prototype, 'metaAndAssetCtxs');
  const result = await new MarketAccountService().read('testnet', 'BTC', user, 'spot');
  expect(result.market.isCanonical).toBe(true);
  expect(result.price).toEqual({
    usd: 84001, source: 'spot mid', bidUsd: 84000, askUsd: 84002,
  });
  expect(perpLookup).not.toHaveBeenCalled();
});

it('preserves fractional spot balances after subtracting holds instead of truncating to cents', async () => {
  spot();
  vi.spyOn(InfoClient.prototype, 'spotClearinghouseState').mockResolvedValue({
    balances: [
      { coin: 'USDC', token: 0, total: '419.979692', hold: '0.010001', entryNtl: '0' },
      { coin: 'BTC', token: 69, total: '0.00001235', hold: '0.00000001', entryNtl: '0' },
    ],
  });
  expect((await new MarketAccountService().read('testnet', 'BTC', user, 'spot')).balances)
    .toEqual({ availableUsd: 419.969691, availableBase: 0.00001234 });
});

it('resolves BTC spot to its actual UBTC/USDC pair on mainnet', async () => {
  vi.spyOn(InfoClient.prototype, 'spotMetaAndAssetCtxs').mockResolvedValue([{
    tokens: [
      { name: 'USDC', index: 0, isCanonical: true },
      { name: 'UBTC', index: 197, isCanonical: false },
    ],
    universe: [{ tokens: [197, 0], name: '@142', index: 142, isCanonical: false }],
  }, [{ coin: '@142', markPx: '84010' }]] as Awaited<ReturnType<InfoClient['spotMetaAndAssetCtxs']>>);
  const book = vi.spyOn(InfoClient.prototype, 'l2Book').mockResolvedValue({
    coin: '@142', time: Date.now(),
    levels: [[{ px: '84000', sz: '1', n: 1 }], [{ px: '84002', sz: '1', n: 1 }]],
  });
  const result = await new MarketAccountService().read('mainnet', 'BTC', null, 'spot');
  expect(result.accountAbstraction).toBeNull();
  expect(InfoClient.prototype.userAbstraction).not.toHaveBeenCalled();
  expect(book).toHaveBeenCalledWith({ coin: '@142' });
  expect(result.market).toEqual({ symbol: 'UBTC/USDC', kind: 'spot', isCanonical: false });
  expect(result.price).toEqual({
    usd: 84001, source: 'spot mid', bidUsd: 84000, askUsd: 84002,
  });

});

describe('unified account balances', () => {
  function unifiedState(total = '988.879691', hold = '0', maintenance = '988.879691') {
    return {
      balances: [{ coin: 'USDC', token: 0, total, hold, entryNtl: '0' }],
      tokenToAvailableAfterMaintenance: [[0, maintenance]] as [number, string][],
    };
  }

  function unifiedPerp() {
    perp();
    vi.mocked(InfoClient.prototype.userAbstraction).mockResolvedValue('unifiedAccount');
    vi.spyOn(InfoClient.prototype, 'spotMeta').mockResolvedValue({
      tokens: [{ name: 'USDC', index: 0, isCanonical: true }], universe: [],
    } as unknown as Awaited<ReturnType<InfoClient['spotMeta']>>);
    return vi.spyOn(InfoClient.prototype, 'spotClearinghouseState').mockResolvedValue(unifiedState());
  }

  it('uses unified USDC and reads the perpetual position for unified accounts', async () => {
    const lookup = unifiedPerp();
    const result = await new MarketAccountService().read('testnet', 'BTC', user);
    expect(result.accountAbstraction).toBe('unifiedAccount');
    expect(result.balances).toEqual({ availableUsd: 988.879691, availableBase: null });
    expect(result.price.source).toBe('perpetual mark');
    expect(result.fees).toEqual({ takerBps: 4.5, makerBps: 1.5 });
    expect(result.perpetual?.hourlyFundingRate).toBe(-0.00001234);
    expect(lookup).toHaveBeenCalledWith({ user });
    expect(InfoClient.prototype.userAbstraction).toHaveBeenCalledWith({ user });
    expect(InfoClient.prototype.clearinghouseState).toHaveBeenCalledWith({ user });
  });

  it.each([
    ['100', '20', '95', 80],
    ['100', '20', '65.123456', 65.123456],
    ['100', '0', '0', 0],
  ])('respects both unified holds and maintenance limits (%s, %s, %s)', async (total, hold, limit, expected) => {
    unifiedPerp().mockResolvedValue(unifiedState(total, hold, limit));
    expect((await new MarketAccountService().read('testnet', 'BTC', user)).balances?.availableUsd).toBe(expected);
  });

  it('uses the same unified USDC availability in spot without substituting perpetual fees or prices', async () => {
    spot();
    vi.mocked(InfoClient.prototype.userAbstraction).mockResolvedValue('unifiedAccount');
    vi.mocked(InfoClient.prototype.spotClearinghouseState).mockResolvedValue({
      ...unifiedState('100', '20', '65'),
      balances: [...unifiedState('100', '20', '65').balances,
        { coin: 'BTC', token: 69, total: '0.123456', hold: '0.000001', entryNtl: '0' }],
    });
    const perpLookup = vi.spyOn(InfoClient.prototype, 'clearinghouseState');
    const result = await new MarketAccountService().read('testnet', 'BTC', user, 'spot');
    expect(result.accountAbstraction).toBe('unifiedAccount');
    expect(result.balances).toEqual({ availableUsd: 65, availableBase: 0.123455 });
    expect(result.fees).toEqual({ takerBps: 7, makerBps: 4 });
    expect(result.price.source).toBe('spot mark');
    expect(perpLookup).not.toHaveBeenCalled();
  });

  it('reports absent USDC holdings as zero, but refuses a missing maintenance limit on funded unified accounts', async () => {
    const lookup = unifiedPerp().mockResolvedValue({ balances: [] });
    expect((await new MarketAccountService().read('testnet', 'BTC', user)).balances?.availableUsd).toBe(0);
    lookup.mockResolvedValue({ balances: unifiedState().balances });
    await expect(new MarketAccountService().read('testnet', 'BTC', user)).rejects.toMatchObject({ status: 503 });
  });

  it.each(['NaN', '-1', 'Infinity'])('rejects invalid unified maintenance availability %s', async (limit) => {
    unifiedPerp().mockResolvedValue(unifiedState('100', '0', limit));
    await expect(new MarketAccountService().read('testnet', 'BTC', user)).rejects.toMatchObject({ status: 503 });
  });

  it('does not fall back to a misleading separate balance when unified data or mode lookup fails', async () => {
    const lookup = unifiedPerp().mockRejectedValue(new Error('Spot account unavailable'));
    await expect(new MarketAccountService().read('testnet', 'BTC', user)).rejects.toMatchObject({ status: 503 });
    expect(InfoClient.prototype.clearinghouseState).toHaveBeenCalledWith({ user });
    lookup.mockClear();
    vi.mocked(InfoClient.prototype.userAbstraction).mockRejectedValue(new Error('Mode unavailable'));
    await expect(new MarketAccountService().read('testnet', 'BTC', user)).rejects.toMatchObject({ status: 503 });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('preserves the legacy default balance source and explicitly rejects unsupported portfolio margin', async () => {
    perp();
    vi.mocked(InfoClient.prototype.userAbstraction).mockResolvedValue('default');
    expect((await new MarketAccountService().read('testnet', 'BTC', user)).balances?.availableUsd).toBe(3.999999);
    vi.mocked(InfoClient.prototype.userAbstraction).mockResolvedValue('portfolioMargin');
    await expect(new MarketAccountService().read('testnet', 'BTC', user)).rejects.toMatchObject({ status: 503 });
  });
});

it('rejects a stale spot book rather than displaying a stale pair price', async () => {
  const book = spot();
  book.mockResolvedValue({
    coin: '@50', time: Date.now() - 120_000,
    levels: [[], [{ px: '6100', sz: '1', n: 1 }]],
  });
  await expect(new MarketAccountService().read('testnet', 'BTC', null, 'spot'))
    .rejects.toMatchObject({ status: 503 });
  expect(book).toHaveBeenCalledWith({ coin: '@50' });
});

it('rejects missing perpetual metadata or invalid fee responses', async () => {
  perp();
  vi.spyOn(InfoClient.prototype, 'metaAndAssetCtxs').mockResolvedValue([
    { universe: [] }, [],
  ] as unknown as Awaited<ReturnType<InfoClient['metaAndAssetCtxs']>>);
  await expect(new MarketAccountService().read('testnet', 'BTC', user))
    .rejects.toMatchObject({ status: 503 });
  vi.spyOn(InfoClient.prototype, 'metaAndAssetCtxs').mockResolvedValue([
    { universe: [{ name: 'BTC', maxLeverage: 40 }] }, [{ markPx: '84000', funding: '0' }],
  ] as unknown as Awaited<ReturnType<InfoClient['metaAndAssetCtxs']>>);
  vi.spyOn(InfoClient.prototype, 'userFees').mockResolvedValue({
    userCrossRate: 'unknown', userAddRate: '0.00015',
  } as Awaited<ReturnType<InfoClient['userFees']>>);
  await expect(new MarketAccountService().read('testnet', 'BTC', user))
    .rejects.toMatchObject({ status: 503 });
});

it('verifies exchange exposure from both position and resting orders', async () => {
  vi.spyOn(InfoClient.prototype, 'clearinghouseState').mockResolvedValue({
    assetPositions: [{ position: { coin: 'BTC', szi: '0.25' } }],
  } as unknown as Awaited<ReturnType<InfoClient['clearinghouseState']>>);
  vi.spyOn(InfoClient.prototype, 'frontendOpenOrders').mockResolvedValue([
    { coin: 'BTC', isTrigger: true, reduceOnly: true },
  ] as unknown as Awaited<ReturnType<InfoClient['frontendOpenOrders']>>);
  const exposure = await new MarketAccountService().readExchangeExposure('testnet', 'BTC', user);
  expect(exposure.positionQuantity).toBe(0.25);
  expect(exposure.openOrderCount).toBe(1);
  expect(exposure.protectiveOrderCount).toBe(1);

  vi.spyOn(InfoClient.prototype, 'clearinghouseState').mockResolvedValue({
    assetPositions: [],
  } as unknown as Awaited<ReturnType<InfoClient['clearinghouseState']>>);
  vi.spyOn(InfoClient.prototype, 'frontendOpenOrders').mockResolvedValue([]);
  expect(await new MarketAccountService().readExchangeExposure('testnet', 'BTC', user))
    .toMatchObject({ positionQuantity: 0, openOrderCount: 0, protectiveOrderCount: 0 });
});
