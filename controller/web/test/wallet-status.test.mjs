import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isBotConfiguration, isBotSummary } from '../src/bot.types.ts'

const wallet = {
  accountAddress: '0xc60A35cfCf13374C588e156e7d52459125Ff5D03',
  agentAddress: '0x0A778F4ab7546793FE6d7bD4fD321C08B7947664',
  status: 'configured',
}
const summary = {
  name: 'sampleBot',
  displayName: 'hyperliquidBot',
  description: null,
  apiWallet: wallet,
  strategyEnabled: false,
  operationContext: 'perpetual',
  allocationPendingRestart: false,
  online: true,
  startedAt: '2026-09-29T09:24:50.222Z',
}
const availableStrategies = [{
  id: 'ema-atr-pullback', label: 'EMA / ATR pullback', description: '15-minute EMA trend.',
  operationContexts: ['perpetual'],
}]

test('accepts public wallet metadata and legacy bots without a wallet', () => {
  assert.equal(isBotSummary(summary), true)
  assert.equal(isBotSummary({ ...summary, apiWallet: null }), true)
  assert.equal(isBotConfiguration({ ...summary, settings: null, availableStrategies }, 'sampleBot'), true)
})

test('rejects malformed or secret-bearing wallet metadata', () => {
  assert.equal(isBotSummary({ ...summary, apiWallet: { ...wallet, accountAddress: 'invalid' } }), false)
  assert.equal(isBotSummary({ ...summary, apiWallet: { ...wallet, status: 'connected' } }), false)
  assert.equal(isBotSummary({ ...summary, apiWallet: { ...wallet, privateKey: 'secret' } }), false)
})

test('validates the strategy catalog and selection in configuration responses', () => {
  const settings = {
    market: 'BTC', operationContext: 'perpetual', strategyId: 'ema-atr-pullback',
    paperCapitalUsd: 100, leverage: 1, marketMonitorEnabled: true, marketMonitorIntervalMs: 10000,
    strategy: { trendFastEma: 20, trendSlowEma: 50, signalEma: 20, atrPeriod: 14 },
    risk: { riskPerTrade: 0.0025, maxDailyLoss: 0.01, maxDailyTrades: 4, cooldownCandles: 2 },
    execution: { stopAtrMultiplier: 1.2, targetRMultiplier: 1.5, feeBps: 4.5, slippageBps: 2 },
  }
  const configuration = { ...summary, settings, availableStrategies }
  assert.equal(isBotConfiguration(configuration, 'sampleBot'), true)
  assert.equal(isBotConfiguration({ ...configuration, settings: { ...settings, strategyId: undefined } }, 'sampleBot'), false)
  assert.equal(isBotConfiguration({ ...configuration, availableStrategies: [{ ...availableStrategies[0], operationContexts: ['unknown'] }] }, 'sampleBot'), false)
})
