import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getTradeDetail, getTrades, isTradeSummary, logMessage } from '../src/trades.ts'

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

test('reads a log message without failing on events stored before the payload field existed', () => {
  const log = { timestamp: '2026-12-10T16:26:18.962Z', level: 'info', event: 'strategy_stopped' }
  assert.equal(logMessage({ ...log, payload: { message: 'venue unavailable' } }), 'venue unavailable')
  assert.equal(logMessage({ ...log, payload: { message: 42 } }), null)
  assert.equal(logMessage({ ...log, payload: undefined }), null)
  assert.equal(logMessage(log), null)
})
