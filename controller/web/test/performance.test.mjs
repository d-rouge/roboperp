import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getPerformance, isBotPerformance } from '../src/performance.ts'

const sample = {
  date: '2026-12-10',
  mode: 'paper',
  openedTrades: 1,
  completedTrades: 2,
  wins: 1,
  losses: 1,
  pricePnl: -2.5,
  funding: 0.5,
  realizedPnl: -3,
}

test('accepts a performance payload and rejects malformed fields', () => {
  assert.equal(isBotPerformance(sample), true)
  assert.equal(isBotPerformance({ ...sample, mode: 'live' }), false)
  assert.equal(isBotPerformance({ ...sample, funding: '0' }), false)
  assert.equal(isBotPerformance({ ...sample, pricePnl: Number.NaN }), false)
  assert.equal(isBotPerformance({ ...sample, date: undefined }), false)
  assert.equal(isBotPerformance(null), false)
})

test('rejects an invalid performance response instead of displaying it', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    status: 200,
    json: async () => ({ date: '2026-12-10' }),
  }))
  await assert.rejects(getPerformance('sampleBot', '2026-12-10'), /Invalid performance response/)
})

test('reports a missing bot clearly', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: false,
    status: 404,
    json: async () => ({}),
  }))
  await assert.rejects(getPerformance('sampleBot', '2026-12-10'), /was not found/)
})
