import assert from 'node:assert/strict'
import { test } from 'node:test'
import { saveSetting, settingInputValue, settingNumberInput, updateSetting } from '../src/settings-fields.ts'

const settings = {
  market: 'BTC', operationContext: 'perpetual', strategyId: 'ema-atr-pullback',
  paperCapitalUsd: 419.96, leverage: 1, marketMonitorEnabled: true, marketMonitorIntervalMs: 10000,
  strategy: { trendFastEma: 20, trendSlowEma: 50, signalEma: 20, atrPeriod: 14 },
  risk: { riskPerTrade: 0.0025, maxDailyLoss: 0.01, maxDailyTrades: 4, cooldownCandles: 2 },
  execution: { mode: 'exchange', stopAtrMultiplier: 1.2, targetRMultiplier: 1.5, feeBps: 4.5, slippageBps: 2 },
}
const configuration = {
  name: 'sampleBot', displayName: 'RoboPerp', settings,
  description: null, apiWallet: null, strategyEnabled: false, allocationPendingRestart: false,
  online: true, startedAt: null, operationContext: 'perpetual',
  availableStrategies: [{
    id: 'ema-atr-pullback', label: 'EMA / ATR pullback', description: 'EMA trend.',
    operationContexts: ['perpetual'],
  }],
}

test('every editable value changes only its own setting with correct display-unit conversion', () => {
  const cases = [
    ['riskPerTrade', '0.5', 'risk', 0.005], ['maxDailyLoss', '2', 'risk', 0.02],
    ['maxDailyTrades', '5', 'risk', 5], ['cooldownCandles', '0', 'risk', 0],
    ['stopAtrMultiplier', '1.8', 'execution', 1.8], ['targetRMultiplier', '2', 'execution', 2],
    ['slippageBps', '10', 'execution', 10],
    ['executionMode', 'paper', 'execution', 'paper'],
    ['marketMonitorIntervalMs', '15', null, 15000],
    ['marketMonitorEnabled', 'false', null, false],
    ['strategyId', 'another-strategy', null, 'another-strategy'],
  ]
  for (const [field, input, group, value] of cases) {
    const expected = structuredClone(settings)
    if (field === 'executionMode') expected.execution.mode = value
    else if (group) expected[group][field] = value
    else expected[field] = value
    const actual = updateSetting(settings, field, input)
    assert.deepEqual(actual, expected)
    assert.equal(settingInputValue(actual, field), input)
    assert.equal(actual.paperCapitalUsd, settings.paperCapitalUsd)
    if (field !== 'slippageBps' && field !== 'executionMode') {
      assert.equal(actual.execution.slippageBps, settings.execution.slippageBps)
    }
    assert.equal(settings.strategy.trendFastEma, 20)
  }
  assert.equal(settingNumberInput('strategyId'), null)
  assert.equal(settingNumberInput('marketMonitorEnabled'), null)
  assert.equal(settingNumberInput('marketMonitorIntervalMs').unit, 'seconds')
})

test('rejects blank, nonfinite, out-of-range and fractional integer operational settings', () => {
  for (const [field, input] of [
    ['maxDailyTrades', ''], ['maxDailyTrades', ' '], ['maxDailyTrades', 'NaN'], ['maxDailyTrades', 'Infinity'],
    ['maxDailyTrades', '0'], ['maxDailyTrades', '50'], ['maxDailyTrades', '2.5'],
    ['riskPerTrade', '0'], ['riskPerTrade', '1.01'],
    ['maxDailyLoss', '10.1'], ['cooldownCandles', '-1'], ['maxDailyTrades', '21'],
    ['marketMonitorIntervalMs', '4'], ['marketMonitorIntervalMs', '61'],
    ['stopAtrMultiplier', '0'], ['targetRMultiplier', '-1'],
    ['slippageBps', '0'], ['slippageBps', '101'],
    ['executionMode', 'live'],
    ['marketMonitorEnabled', 'yes'], ['strategyId', '../invalid'],
  ]) assert.throws(() => updateSetting(settings, field, input), undefined, `${field}: ${input}`)
})

test('saving reads fresh settings and preserves unrelated changes and internal execution values', async (t) => {
  const latest = { ...settings, risk: { ...settings.risk, maxDailyTrades: 6 } }
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options })
    if (!options) return Response.json({ ...configuration, settings: latest })
    const sent = JSON.parse(options.body)
    assert.equal(options.method, 'PUT')
    assert.deepEqual(sent, { ...latest, risk: { ...latest.risk, cooldownCandles: 3 } })
    return Response.json({ ...configuration, settings: sent })
  })
  assert.equal((await saveSetting('sampleBot', settings, 'cooldownCandles', '3')).settings.risk.cooldownCandles, 3)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].url, '/api/bots/sampleBot/configuration')
})

test('rejects stale field, market, context or strategy without sending a save', async (t) => {
  for (const latest of [
    { ...settings, market: 'ETH' }, { ...settings, operationContext: 'spot' },
    { ...settings, strategyId: 'changed' },
    { ...settings, risk: { ...settings.risk, cooldownCandles: 3 } }, null,
  ]) {
    const fetch = t.mock.method(globalThis, 'fetch', async (_url, options) => {
      assert.equal(options, undefined)
      return Response.json({ ...configuration, settings: latest })
    })
    await assert.rejects(saveSetting('sampleBot', settings, 'cooldownCandles', '3'), /changed/)
    assert.equal(fetch.mock.callCount(), 1)
    fetch.mock.restore()
  }
})

test('surfaces operational settings server rejections', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_url, options) => options
    ? Response.json({ message: 'Pause the paper strategy before changing strategies' }, { status: 409 })
    : Response.json(configuration))
  await assert.rejects(saveSetting('sampleBot', settings, 'strategyId', 'another-strategy'), /Pause/)
})
