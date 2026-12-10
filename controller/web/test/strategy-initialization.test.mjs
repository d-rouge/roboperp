import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canonicalParameterHash, descriptorHash, emaAtrParameterDescriptor, validateParameters } from '@algo-trading/strategies/parameters'
import { configurationSettingsHash, initializationReportMatches, initializationSettingsKey, isInitializationReport,
  simulateInitialization } from '../src/strategy-initialization.ts'

const parameters = validateParameters(emaAtrParameterDescriptor, {}).value
const report = {
  botName: 'bot', mode: 'simulation', status: 'ready', strategyId: 'ema-atr-pullback',
  parametersHash: canonicalParameterHash(parameters), descriptorHash: descriptorHash(emaAtrParameterDescriptor),
  network: 'testnet', market: 'BTC', asOf: 1800000, completedAt: 1800100, requirements: {},
  streams: [{ id: 'trend', timeframe: '15m', requiredBars: 200, receivedBars: 200,
    firstOpenTime: 0, lastCloseTime: 1800000 }],
  state: { phase: 'ready', data: { fastEma: 100, slowEma: 90 } },
  nextEligibleCloseTime: 2100000, ordersSubmitted: 0,
}
const configuration = {
  settings: { market: 'BTC', strategyId: report.strategyId, strategyParameters: parameters,
    strategyDescriptorHash: report.descriptorHash },
  availableStrategies: [{ id: report.strategyId, parameters: emaAtrParameterDescriptor, descriptorHash: report.descriptorHash }],
  description: { network: 'Hyperliquid testnet (read-only market data)' },
}

test('simulation reports validate status, history boundaries, missing data and no-order guarantee', () => {
  assert.equal(isInitializationReport(report, 'bot'), true)
  assert.equal(isInitializationReport({ ...report, status: 'warming_up', missing: [
    { streamId: 'entry', requiredBars: 120, receivedBars: 50 },
  ] }, 'bot'), true)
  assert.equal(isInitializationReport({ ...report, status: 'blocked', requirements: null,
    parametersHash: null, descriptorHash: null,
    issues: [{ path: '/market', code: 'unsupported', message: 'Unsupported market' }] }, 'bot'), true)
  for (const invalid of [
    { ordersSubmitted: 1 }, { mode: 'active' }, { botName: 'other' }, { status: 'running' },
    { asOf: '2026-01-01' }, { nextEligibleCloseTime: NaN }, { network: 'other' },
    { streams: [{ ...report.streams[0], firstOpenTime: 2000000 }] },
    { streams: [{ ...report.streams[0], receivedBars: -1 }] },
    { state: { data: Infinity } }, { issues: [{}] }, { missing: [{}] },
    { parametersHash: null }, { descriptorHash: null }, { settingsHash: 'invalid' }, { settingsHash: null },
  ]) assert.equal(isInitializationReport({ ...report, ...invalid }, 'bot'), false, JSON.stringify(invalid))
})

test('full desired settings hash is key-order independent and includes risk and execution policies', async () => {
  const settings = { market: 'BTC', risk: { dailyTrades: 4 }, execution: { slippage: 2 } }
  const hash = await configurationSettingsHash(settings)
  assert.match(hash, /^[a-f0-9]{64}$/)
  assert.equal(await configurationSettingsHash({
    execution: { slippage: 2 }, risk: { dailyTrades: 4 }, market: 'BTC',
  }), hash)
  assert.notEqual(await configurationSettingsHash({ ...settings, risk: { dailyTrades: 5 } }), hash)
  assert.notEqual(await configurationSettingsHash({ ...settings, execution: { slippage: 3 } }), hash)
  const { createHash } = await import('node:crypto')
  assert.equal(hash, createHash('sha256').update(
    '{"execution":{"slippage":2},"market":"BTC","risk":{"dailyTrades":4}}',
  ).digest('hex'))
})

test('persisted pre-init blocked reports remain visible when their complete desired settings hash matches', async () => {
  const settingsHash = await configurationSettingsHash(configuration.settings)
  const blocked = { ...report, status: 'blocked', parametersHash: null, settingsHash }
  assert.equal(initializationReportMatches(blocked, configuration, settingsHash), true)
  assert.equal(initializationReportMatches({ ...blocked, descriptorHash: null }, configuration, settingsHash), true)
  assert.equal(initializationReportMatches(blocked, configuration, 'stale'), false)
  assert.equal(initializationReportMatches(blocked, configuration), false)
  assert.equal(initializationReportMatches({ ...blocked, market: 'ETH' }, configuration, settingsHash), false)
})

test('persisted report freshness includes market, network, descriptor and canonical parameters', () => {
  assert.equal(initializationReportMatches(report, configuration), true)
  for (const update of [
    { market: 'ETH' }, { strategyId: 'other' }, { strategyDescriptorHash: 'old' },
    { strategyParameters: { ...parameters, fastPeriod: 21 } },
  ]) assert.equal(initializationReportMatches(report, {
    ...configuration, settings: { ...configuration.settings, ...update },
  }), false)
  assert.equal(initializationReportMatches(report, { ...configuration, description: { network: 'mainnet' } }), false)
  assert.notEqual(initializationSettingsKey(configuration), initializationSettingsKey({
    ...configuration, settings: { ...configuration.settings, market: 'ETH' },
  }))
})

test('simulation posts no body, validates results and surfaces HTTP and malformed response failures', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/bots/bot/strategy/initialization')
    assert.deepEqual(options, { method: 'POST' })
    return Response.json(report)
  })
  assert.deepEqual(await simulateInitialization('bot'), report)
  for (const [response, expected] of [
    [Response.json({ message: 'Pause the bot' }, { status: 409 }), /Pause/],
    [new Response('failure', { status: 502 }), /HTTP 502/],
    [Response.json({ ...report, ordersSubmitted: 1 }), /Invalid initialization/],
  ]) {
    fetch.mock.mockImplementation(async () => response)
    await assert.rejects(simulateInitialization('bot'), expected)
  }
})
