import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isMarketAccount } from '../src/market-account.ts'

const account = {
  accountAbstraction: 'disabled',
  market: { symbol: 'BTC/USDC', kind: 'perpetual', isCanonical: true },
  price: { usd: 84000, source: 'perpetual mark', bidUsd: null, askUsd: null },
  balances: { availableUsd: 0, availableBase: null },
  fees: { takerBps: 4.5, makerBps: 1.5 },
  perpetual: { hourlyFundingRate: -0.00001234, maxLeverage: 40,
    accountLeverage: null, position: null, realizedPnl: 0 },
  asOf: '2026-09-29T09:00:00.000Z',
}

test('accepts validated perpetual market metadata and account balance', () => {
  assert.equal(isMarketAccount(account), true)
  assert.equal(isMarketAccount({ ...account, balances: null }), true)
  assert.equal(isMarketAccount({ ...account, balances: null, fees: null }), true)
  assert.equal(isMarketAccount({ ...account, accountAbstraction: 'unifiedAccount' }), true)
  assert.equal(isMarketAccount({ ...account, accountAbstraction: null, balances: null }), true)
  assert.equal(isMarketAccount({ ...account, accountAbstraction: 'unknown' }), false)
  assert.equal(isMarketAccount({ ...account, accountAbstraction: undefined }), false)
})

test('rejects missing or non-finite available balance', () => {
  assert.equal(isMarketAccount({ ...account, market: { symbol: 'BTC', kind: 'spot' } }), false)
  assert.equal(isMarketAccount({ ...account, balances: { ...account.balances, availableUsd: NaN } }), false)
  assert.equal(isMarketAccount({ ...account, balances: { ...account.balances, availableUsd: -1 } }), false)
  assert.equal(isMarketAccount({ ...account, fees: undefined }), false)
  assert.equal(isMarketAccount({ ...account, fees: { ...account.fees, takerBps: NaN } }), false)
  assert.equal(isMarketAccount({ ...account, perpetual: null }), false)
})

test('validates a one-sided spot book mark and no perpetual account data', () => {
  assert.equal(isMarketAccount({
    ...account,
    market: { symbol: 'BTC/USDC', kind: 'spot', isCanonical: false },
    price: { usd: 6100, source: 'spot mark', bidUsd: null, askUsd: 6100 },
    balances: { availableUsd: 988.87, availableBase: 0 },
    perpetual: null,
  }), true)
})
