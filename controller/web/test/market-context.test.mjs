import assert from 'node:assert/strict'
import { test } from 'node:test'
import { botConfigurationSubtitle, buildCapitalDetails, buildMarketDetails } from '../src/market-context.ts'

const perpetual = {
  accountAbstraction: 'disabled',
  market: { symbol: 'BTC/USDC', kind: 'perpetual', isCanonical: true },
  price: { usd: 84000, source: 'perpetual mark', bidUsd: null, askUsd: null },
  balances: { availableUsd: 100, availableBase: null },
  fees: { takerBps: 4.5, makerBps: 1.5 },
  perpetual: {
    hourlyFundingRate: -0.00001234,
    maxLeverage: 40,
    accountLeverage: { value: 3, type: 'cross' },
  },
  asOf: '2026-09-30T09:00:00.000Z',
}

test('capital shows only the available perpetual account balance, preserving fractional amounts', () => {
  assert.deepEqual(buildCapitalDetails({
    ...perpetual, balances: { availableUsd: 3.999999, availableBase: null },
  }, 'perpetual'), [{ label: 'Perpetual USD available', value: '$3.999999' }])
  assert.deepEqual(buildCapitalDetails({
    ...perpetual, balances: { availableUsd: 0, availableBase: null },
  }, 'perpetual'), [{ label: 'Perpetual USD available', value: '$0.00' }])
})

test('capital preserves small spot inventories and displays only the selected segment balances', () => {
  assert.deepEqual(buildCapitalDetails({
    ...perpetual, market: { symbol: 'BTC/USDC', kind: 'spot', isCanonical: true },
    balances: { availableUsd: 419.969691, availableBase: 0.00001234 },
  }, 'spot'), [
    { label: 'Spot USDC available', value: '$419.969691' },
    { label: 'Spot BTC available', value: '0.00001234' },
  ])
})

test('capital never substitutes missing or mismatched balances with zero or simulated capital', () => {
  for (const account of [null, { ...perpetual, balances: null }]) {
    assert.deepEqual(buildCapitalDetails(account, 'perpetual'), [
      { label: 'Perpetual USD available', value: 'Unavailable' },
    ])
  }
  assert.deepEqual(buildCapitalDetails(perpetual, 'spot'), [
    { label: 'Spot USDC available', value: 'Unavailable' },
  ])
  assert.deepEqual(buildCapitalDetails({
    ...perpetual, market: { ...perpetual.market, kind: 'spot' },
    balances: { availableUsd: 0, availableBase: null },
  }, 'spot'), [
    { label: 'Spot USDC available', value: '$0.00' },
    { label: 'Spot BTC available', value: 'Unavailable' },
  ])
})

test('labels unified USDC as shared funds in both contexts without double counting', () => {
  for (const kind of ['spot', 'perpetual']) {
    const details = buildCapitalDetails({
      ...perpetual, accountAbstraction: 'unifiedAccount',
      market: { ...perpetual.market, kind },
      balances: { availableUsd: 988.879691, availableBase: kind === 'spot' ? 0 : null },
    }, kind)
    assert.deepEqual(details[0], { label: 'Unified USDC available', value: '$988.879691' })
    assert.equal(details.filter((entry) => entry.label.includes('USDC')).length, 1)
    assert.equal(details.length, kind === 'spot' ? 2 : 1)
  }
})

test('shows perpetual fees and funding without displaying non-configured leverage', () => {
  assert.deepEqual(buildMarketDetails(perpetual), [
    { label: 'Fees', value: 'Taker 4.5 bps · Maker 1.5 bps' },
    {
      label: 'Funding (hourly)', value: '-0.001234%',
      description: 'Current hourly rate; realized execution P&L includes only funding already settled at a close.',
    },
  ])
})

test('shows spot book and spot fees without funding or leverage', () => {
  assert.deepEqual(buildMarketDetails({
    ...perpetual,
    market: { symbol: 'BTC/USDC', kind: 'spot', isCanonical: false },
    price: { usd: 6100, source: 'spot mark', bidUsd: null, askUsd: 6100 },
    fees: { takerBps: 7, makerBps: 4 },
    perpetual: null,
  }), [
    {
      label: 'Market status', value: 'Noncanonical spot listing',
      description: 'A one-sided book uses the exchange mark as a reference, not an executable price.',
    },
    { label: 'Best bid / ask', value: 'Unavailable / $6,100.00' },
    { label: 'Fees', value: 'Taker 7 bps · Maker 4 bps' },
  ])
})

test('does not mix stale market details into an unavailable context', () => {
  assert.deepEqual(buildMarketDetails(null), [])
})

const configuration = {
  operationContext: 'perpetual',
  settings: { strategyId: 'ema-atr-pullback' },
  availableStrategies: [{
    id: 'ema-atr-pullback', label: 'EMA / ATR pullback',
  }, {
    id: 'test-strategy', label: 'Test strategy',
  }],
}

test('subtitle combines the selected market with the assigned strategy', () => {
  assert.equal(botConfigurationSubtitle(configuration, perpetual),
    'BTC/USDC perpetual - EMA / ATR pullback')
  assert.equal(botConfigurationSubtitle({
    ...configuration, settings: { strategyId: 'test-strategy' },
  }, {
    ...perpetual, market: { ...perpetual.market, symbol: 'ETH/USDC' },
  }), 'ETH/USDC perpetual - Test strategy')
})

test('subtitle follows context switches without using the old market', () => {
  const spot = { ...configuration, operationContext: 'spot' }
  assert.equal(botConfigurationSubtitle(spot, perpetual),
    'Selected market unavailable - EMA / ATR pullback')
  assert.equal(botConfigurationSubtitle(spot, {
    ...perpetual, market: { symbol: 'UBTC/USDC', kind: 'spot', isCanonical: true },
  }), 'UBTC/USDC spot - EMA / ATR pullback')
})

test('subtitle preserves uninitialized and explicitly reports unavailable market data', () => {
  assert.equal(botConfigurationSubtitle({ ...configuration, settings: null }, perpetual),
    'uninitialized')
  assert.equal(botConfigurationSubtitle({
    ...configuration, settings: { strategyId: 'not-installed' },
  }, perpetual), 'uninitialized')
  assert.equal(botConfigurationSubtitle(configuration, null),
    'Selected market unavailable - EMA / ATR pullback')
})
