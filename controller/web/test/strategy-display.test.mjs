import assert from 'node:assert/strict'
import { test } from 'node:test'
import { descriptorHash, emaAtrParameterDescriptor, validateParameters } from '@algo-trading/strategies/parameters'
import { activeConfigurationSummary, indicatorSummaries } from '../src/strategy-display.ts'

const parameters = validateParameters(emaAtrParameterDescriptor, {}).value
const strategy = {
  id: 'ema-atr-pullback', label: 'EMA / ATR pullback', description: '', operationContexts: ['perpetual'],
  parameters: emaAtrParameterDescriptor, descriptorHash: descriptorHash(emaAtrParameterDescriptor),
  implementationVersion: '1.0.0', packageVersion: '0.1.0', parameterSchemaVersion: 1, stateSchemaVersion: 1,
}
const configuration = {
  availableStrategies: [strategy], allocationPendingRestart: false,
  settings: { strategyId: strategy.id, strategyParameters: parameters, strategyDescriptorHash: strategy.descriptorHash },
  activeStrategyConfiguration: {
    strategyId: strategy.id, parameters, descriptorHash: strategy.descriptorHash,
    implementationVersion: '1.0.0', parameterSchemaVersion: 1, capturedAt: 1800000,
  },
}

test('running configuration summary is human readable with descriptor ordered labels and units', () => {
  const summary = activeConfigurationSummary(configuration)
  assert.equal(summary.label, 'EMA / ATR pullback')
  assert.equal(summary.version, '1.0.0')
  assert.equal(summary.appliedAt, '1970-01-01T00:30:00.000Z')
  assert.equal(summary.comparison, 'Strategy parameters match desired.')
  assert.deepEqual(summary.parameters.map((parameter) => parameter.name), emaAtrParameterDescriptor.order)
  assert.deepEqual(summary.parameters[0], { name: 'fastPeriod', label: 'Fast EMA period', value: '20 bars' })
  assert.equal(JSON.stringify(summary).includes(strategy.descriptorHash), false)
})

test('running summary distinguishes desired edits, pending restart and metadata version drift', () => {
  assert.match(activeConfigurationSummary({
    ...configuration, settings: { ...configuration.settings, strategyParameters: { ...parameters, fastPeriod: 21 } },
  }).comparison, /Differs from desired/)
  assert.match(activeConfigurationSummary({ ...configuration, allocationPendingRestart: true }).comparison, /restart is pending/)
  assert.match(activeConfigurationSummary({
    ...configuration, activeStrategyConfiguration: { ...configuration.activeStrategyConfiguration, implementationVersion: '0.9.0' },
  }).comparison, /Differs from desired/)
  assert.match(activeConfigurationSummary({
    ...configuration, activeStrategyConfiguration: { ...configuration.activeStrategyConfiguration, descriptorHash: 'old' },
  }).comparison, /Running metadata differs/)
  assert.equal(activeConfigurationSummary({ ...configuration, activeStrategyConfiguration: null }), null)
  assert.equal(activeConfigurationSummary({
    ...configuration, activeStrategyConfiguration: { ...configuration.activeStrategyConfiguration, capturedAt: 'invalid' },
  }).appliedAt, 'Unavailable')
})

test('latest indicator summary selects values without exposing seed buffers or candle JSON', () => {
  assert.deepEqual(indicatorSummaries({ data: {
    trendFastEma: { count: 200, seedSum: 2400, value: 98765.4321 },
    trendSlowEma: { count: 20, seedSum: 2200, value: null },
    atr: { rangeCount: 119, value: 123.456 },
    latestTrendCandle: { close: 99000, openTime: 1000 },
    trendBars: 200, unknown: { value: Infinity },
  } }), [
    { label: 'Trend Fast EMA', value: '98,765.4321' },
    { label: 'Trend Slow EMA', value: 'Not ready' },
    { label: 'ATR', value: '123.456' },
  ])
  assert.deepEqual(indicatorSummaries(undefined), [])
})
