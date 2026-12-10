import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getMarkets, isMarketCatalog, selectMarket } from '../src/market-selection.ts'

const catalog = {
  network: 'testnet', kind: 'perpetual',
  markets: [{ market: 'ETH', symbol: 'ETH/USDC', kind: 'perpetual', isCanonical: true }],
}

test('validates market catalogs and rejects mismatched contexts and invalid identities', () => {
  assert.equal(isMarketCatalog(catalog), true)
  assert.equal(isMarketCatalog({ ...catalog, markets: [] }), true)
  for (const change of [
    { kind: 'spot' }, { network: 'unknown' }, { markets: null },
    { markets: [{ ...catalog.markets[0], kind: 'spot' }] },
    { markets: [{ ...catalog.markets[0], market: '../ETH' }] },
    { markets: [{ ...catalog.markets[0], isCanonical: undefined }] },
  ]) assert.equal(isMarketCatalog({ ...catalog, ...change }), false)
})

test('fetches the current bot market list and reports unavailable or invalid responses', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, '/api/bots/my%20bot/markets')
    return Response.json(catalog)
  })
  assert.deepEqual(await getMarkets('my bot'), catalog)
  fetch.mock.mockImplementation(async () => Response.json({ message: 'Hyperliquid unavailable' }, { status: 503 }))
  await assert.rejects(getMarkets('my bot'), /Hyperliquid unavailable/)
  fetch.mock.mockImplementation(async () => Response.json({ kind: 'spot' }))
  await assert.rejects(getMarkets('my bot'), /Invalid market list/)
})

test('sends market and context to the dedicated endpoint and surfaces save conflicts', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/bots/my%20bot/market')
    assert.equal(options.method, 'PUT')
    assert.deepEqual(JSON.parse(options.body), { market: 'ETH', kind: 'perpetual' })
    return Response.json({ message: 'Close the open exchange position before changing markets' }, { status: 409 })
  })
  await assert.rejects(selectMarket('my bot', 'ETH', 'perpetual'), /Close the open exchange position/)
})
