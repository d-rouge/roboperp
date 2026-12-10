import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getTradeDetail, getTrades, isTradeSummary } from '../src/trades.ts'

const trade = {
  tradeId: 'BTC:1:LONG', timestamp: 1_800_000_000_000, market: 'BTC', direction: 'LONG',
  price: 100, quantity: 1, fee: 0.01, funding: 0.02, realizedPnl: 1.5, reason: 'TARGET',
}

test('validates trade summaries', () => {
  assert.equal(isTradeSummary(trade), true)
  assert.equal(isTradeSummary({ ...trade, direction: 'SIDEWAYS' }), false)
  assert.equal(isTradeSummary({ ...trade, realizedPnl: '1' }), false)
  assert.equal(isTradeSummary({ ...trade, tradeId: undefined }), false)
  assert.equal(isTradeSummary(null), false)
})

test('rejects an invalid trades response', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true, status: 200, json: async () => ({ trades: [{ tradeId: 1 }] }),
  }))
  await assert.rejects(getTrades('sampleBot'), /Invalid trades response/)
})

test('rejects an invalid trade detail response', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true, status: 200, json: async () => ({ events: 'nope' }),
  }))
  await assert.rejects(getTradeDetail('sampleBot', 'BTC:1:LONG'), /Invalid trade response/)
})
