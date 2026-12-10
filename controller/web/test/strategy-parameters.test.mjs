import assert from 'node:assert/strict'
import { test } from 'node:test'
import { descriptorHash, emaAtrParameterDescriptor, validateParameters } from '@algo-trading/strategies/parameters'
import { parameterCandidate, parameterFields, parameterInputValue, parseParameterInput,
  saveStrategyParameters, strategyMetadataProblem } from '../src/strategy-parameters.ts'

const descriptor = {
  schema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', additionalProperties: false,
    properties: {
      enabled: { type: 'boolean', default: true, title: 'Enabled' },
      count: { type: 'integer', minimum: 1, maximum: 10, default: 2 },
      ratio: { type: 'number', exclusiveMinimum: 0, default: 0.25 },
      title: { type: 'string', minLength: 2, pattern: '^[a-z]+$', default: 'demo', description: 'A name' },
      choice: { type: 'string', enum: ['5m', '15m'], default: '5m' },
      numericChoice: { type: 'integer', enum: [2, 4], default: 2 },
      booleanChoice: { type: 'boolean', enum: [true, false], default: false },
    },
    required: ['enabled', 'count', 'ratio', 'title', 'choice', 'numericChoice', 'booleanChoice'],
  },
  constraints: [], order: ['title', 'enabled', 'count', 'ratio', 'choice', 'numericChoice', 'booleanChoice'],
  units: { count: 'bars', ratio: '%' },
}
const strategy = {
  id: 'generic-strategy', label: 'Generic', description: 'Metadata only', operationContexts: ['perpetual'],
  parameters: descriptor, descriptorHash: descriptorHash(descriptor), packageVersion: '0.1.0',
  implementationVersion: '1.0.0', parameterSchemaVersion: 1, stateSchemaVersion: 1,
}
const parameters = validateParameters(descriptor, {}).value
const settings = {
  market: 'BTC', operationContext: 'perpetual', strategyId: strategy.id,
  paperCapitalUsd: 100, leverage: 1, marketMonitorEnabled: true, marketMonitorIntervalMs: 10000,
  strategy: { trendFastEma: 20, trendSlowEma: 50, signalEma: 20, atrPeriod: 14 },
  risk: { riskPerTrade: 0.0025, maxDailyLoss: 0.01, maxDailyTrades: 4, cooldownCandles: 2 },
  execution: { stopAtrMultiplier: 1.2, targetRMultiplier: 1.5, feeBps: 4.5, slippageBps: 2 },
  strategyParameters: parameters, strategyDescriptorHash: strategy.descriptorHash,
}
const configuration = {
  name: 'bot', displayName: 'Bot', settings, availableStrategies: [strategy],
  description: null, apiWallet: null, strategyEnabled: false, allocationPendingRestart: false,
  online: true, startedAt: null, operationContext: 'perpetual',
}
const fields = parameterFields(descriptor)
const field = (name) => fields.find((entry) => entry.name === name)

test('generic ordered scalar metadata supplies controls, defaults, descriptions and units', () => {
  assert.equal(strategyMetadataProblem(strategy), null)
  assert.deepEqual(fields.map((entry) => entry.name), descriptor.order)
  assert.equal(field('title').description, 'A name')
  assert.equal(field('count').unit, 'bars')
  assert.equal(parameterInputValue(field('enabled'), {}), true)
  assert.equal(parameterInputValue(field('count'), {}), '2')
  assert.equal(parseParameterInput(field('enabled'), false), false)
  assert.equal(parseParameterInput(field('numericChoice'), '4'), 4)
  assert.equal(parseParameterInput(field('booleanChoice'), 'false'), false)
  assert.equal(parseParameterInput(field('ratio'), '0.75'), 0.75)
  assert.equal(parseParameterInput(field('title'), 'hello'), 'hello')
  assert.deepEqual(parameterCandidate(descriptor, { ...settings, strategyParameters: {} }, field('count'), '3'),
    { ok: true, value: { ...parameters, count: 3 } })
})

test('invalid and empty numeric input is not zero or a default; unknown keys survive validation', () => {
  for (const input of ['', ' ', 'NaN', 'Infinity', '2.5', '0', '11']) {
    const result = parameterCandidate(descriptor, settings, field('count'), input)
    assert.equal(result.ok, false, input)
    assert.ok(result.issues.some((issue) => issue.path === '/count'))
  }
  for (const [name, input] of [['title', 'X'], ['choice', '1h'], ['ratio', '0']]) {
    assert.equal(parameterCandidate(descriptor, settings, field(name), input).ok, false)
  }
  assert.equal(parameterCandidate(descriptor, {
    ...settings, strategyParameters: { ...parameters, unknown: 1 },
  }, field('count'), '3').ok, false)
})

test('EMA fields, constraints and supported timeframe choices come from installed metadata', () => {
  const fields = parameterFields(emaAtrParameterDescriptor)
  assert.deepEqual(fields.map((entry) => entry.name),
    ['fastPeriod', 'slowPeriod', 'signalPeriod', 'atrPeriod', 'trendTimeframe', 'entryTimeframe'])
  assert.deepEqual(fields.find((entry) => entry.name === 'trendTimeframe').enum, ['15m'])
  assert.deepEqual(fields.find((entry) => entry.name === 'entryTimeframe').enum, ['5m'])
  const result = parameterCandidate(emaAtrParameterDescriptor, { ...settings, strategyParameters: {
    fastPeriod: 30, slowPeriod: 40,
  } }, fields.find((entry) => entry.name === 'slowPeriod'), '25')
  assert.equal(result.ok, false)
  assert.equal(result.issues[0].path, '/slowPeriod')
})

test('missing, unsupported, incomplete and hash-mismatched descriptors are visibly rejected', () => {
  assert.match(strategyMetadataProblem(undefined), /Restart.*refresh/)
  assert.match(strategyMetadataProblem({ ...strategy, parameters: undefined }), /metadata is missing/)
  assert.match(strategyMetadataProblem({ ...strategy, descriptorHash: 'stale' }), /mismatch/)
  assert.match(strategyMetadataProblem(strategy, { ...settings, strategyParameters: undefined }), /Restart.*migrate legacy/)
  assert.match(strategyMetadataProblem(strategy, { ...settings, strategyDescriptorHash: undefined }), /Restart.*migrate legacy/)
  const unsupported = { ...descriptor, schema: { ...descriptor.schema, if: {} } }
  assert.match(strategyMetadataProblem({ ...strategy, parameters: unsupported }), /Unsupported/)
  assert.throws(() => parameterFields(unsupported), /Unsupported/)
  assert.throws(() => parameterFields({ ...descriptor, order: ['count'] }), /every property/)
})

test('scoped parameter save sends canonical params, hash and the complete opening settings only', async (t) => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options })
    if (!options) return Response.json(configuration)
    assert.equal(url, '/api/bots/bot/strategy/parameters')
    assert.equal(options.method, 'PUT')
    assert.deepEqual(JSON.parse(options.body), {
      strategyId: strategy.id, descriptorHash: strategy.descriptorHash,
      parameters: { ...parameters, count: 3 }, expectedSettings: settings,
    })
    return Response.json({ ...configuration, settings: { ...settings, strategyParameters: { ...parameters, count: 3 } } })
  })
  assert.equal((await saveStrategyParameters('bot', settings, strategy, { count: 3 })).settings.strategyParameters.count, 3)
  assert.equal(calls.length, 2)
})

test('stale versions/settings and running or spot bots cannot save', async (t) => {
  for (const current of [
    { ...configuration, settings: { ...settings, market: 'ETH' } },
    { ...configuration, settings: { ...settings, risk: { ...settings.risk, maxDailyTrades: 2 } } },
    { ...configuration, availableStrategies: [{ ...strategy, implementationVersion: '2' }] },
    { ...configuration, availableStrategies: [{ ...strategy, parameterSchemaVersion: 2 }] },
    { ...configuration, availableStrategies: [{ ...strategy, descriptorHash: 'stale' }] },
    { ...configuration, strategyEnabled: true }, { ...configuration, operationContext: 'spot' },
  ]) {
    const fetch = t.mock.method(globalThis, 'fetch', async (_url, options) => {
      assert.equal(options, undefined)
      return Response.json(current)
    })
    await assert.rejects(saveStrategyParameters('bot', settings, strategy, parameters), /revalidate|Stop the strategy/)
    assert.equal(fetch.mock.callCount(), 1)
    fetch.mock.restore()
  }
})

test('server freshness conflicts, HTTP failures and invalid success bodies are surfaced', async (t) => {
  for (const [response, expected] of [
    [Response.json({ message: 'Settings changed; refresh' }, { status: 409 }), /Settings changed/],
    [Response.json({ message: 'Invalid parameters', issues: [
      { path: '/count', code: 'maximum', message: 'must be at most 10' },
    ] }, { status: 400 }), /\/count: must be at most 10/],
    [new Response('unavailable', { status: 503 }), /HTTP 503/],
    [Response.json({}), /Invalid server response/],
  ]) {
    const fetch = t.mock.method(globalThis, 'fetch', async (_url, options) => options ? response : Response.json(configuration))
    await assert.rejects(saveStrategyParameters('bot', settings, strategy, parameters), expected)
    fetch.mock.restore()
  }
})
