import { isBotConfiguration, isRecord, type BotConfiguration, type BotSettings } from './bot.types.ts'

export type SettingId = keyof BotSettings['risk'] |
  'stopAtrMultiplier' | 'targetRMultiplier' | 'slippageBps' | 'executionMode' | 'strategyId' |
  'paperCapitalUsd' | 'leverage' | 'marketMonitorEnabled' | 'marketMonitorIntervalMs'

const numberInputs = {
  riskPerTrade: { min: 0, max: 1, step: 'any', unit: '%' },
  maxDailyLoss: { min: 0, max: 10, step: 'any', unit: '%' },
  maxDailyTrades: { min: 1, max: 20, step: 1, unit: 'trades' },
  cooldownCandles: { min: 0, max: 20, step: 1, unit: '5-minute candles' },
  stopAtrMultiplier: { min: 0, max: undefined, step: 'any', unit: '× ATR' },
  targetRMultiplier: { min: 0, max: undefined, step: 'any', unit: 'R' },
  slippageBps: { min: 0, max: 100, step: 'any', unit: 'bps' },
  paperCapitalUsd: { min: 1, max: undefined, step: 'any', unit: 'USDC' },
  leverage: { min: 1, max: 50, step: 1, unit: 'x' },
  marketMonitorIntervalMs: { min: 5, max: 60, step: 1, unit: 'seconds' },
} as const

export function settingNumberInput(field: SettingId) {
  return field === 'strategyId' || field === 'marketMonitorEnabled' || field === 'executionMode'
    ? null : numberInputs[field]
}

export function settingInputValue(settings: BotSettings, field: SettingId): string {
  switch (field) {
    case 'strategyId': case 'marketMonitorEnabled': case 'paperCapitalUsd': case 'leverage':
      return String(settings[field])
    case 'executionMode': return settings.execution.mode
    case 'marketMonitorIntervalMs': return String(settings[field] / 1000)
    case 'riskPerTrade': case 'maxDailyLoss': return String(settings.risk[field] * 100)
    case 'maxDailyTrades': case 'cooldownCandles': return String(settings.risk[field])
    case 'stopAtrMultiplier': case 'targetRMultiplier': case 'slippageBps':
      return String(settings.execution[field])
  }
}

export function updateSetting(settings: BotSettings, field: SettingId, input: string): BotSettings {
  if (field === 'strategyId') {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input)) throw new Error('Select a valid strategy')
    return { ...settings, strategyId: input }
  }
  if (field === 'marketMonitorEnabled') {
    if (input !== 'true' && input !== 'false') throw new Error('Select Enabled or Disabled')
    return { ...settings, marketMonitorEnabled: input === 'true' }
  }
  if (field === 'executionMode') {
    if (input !== 'paper' && input !== 'exchange') throw new Error('Select paper or exchange execution')
    return { ...settings, execution: { ...settings.execution, mode: input } }
  }
  const value = Number(input)
  const { min, max, step } = numberInputs[field]
  if (!input.trim() || !Number.isFinite(value) || value < min ||
    (max !== undefined && value > max) || (step === 1 && !Number.isInteger(value)) ||
    (step === 'any' && value <= 0)) {
    throw new Error(`Enter ${step === 1 ? 'a whole number' : 'a positive number'}${max === undefined
      ? '' : ` between ${min} and ${max}`}`)
  }
  switch (field) {
    case 'paperCapitalUsd': return { ...settings, paperCapitalUsd: value }
    case 'leverage': return { ...settings, leverage: value }
    case 'marketMonitorIntervalMs': return { ...settings, marketMonitorIntervalMs: value * 1000 }
    case 'riskPerTrade': case 'maxDailyLoss':
      return { ...settings, risk: { ...settings.risk, [field]: value / 100 } }
    case 'maxDailyTrades': case 'cooldownCandles':
      return { ...settings, risk: { ...settings.risk, [field]: value } }
    case 'stopAtrMultiplier': case 'targetRMultiplier': case 'slippageBps':
      return { ...settings, execution: { ...settings.execution, [field]: value } }
  }
}

export async function getBotConfiguration(name: string): Promise<BotConfiguration> {
  const response = await fetch(`/api/bots/${encodeURIComponent(name)}/configuration`)
  if (!response.ok) {
    throw new Error(response.status === 404 ? `Bot "${name}" was not found in the database`
      : `Server responded with HTTP ${response.status}`)
  }
  const body: unknown = await response.json()
  if (!isBotConfiguration(body, name)) throw new Error('Invalid bot configuration')
  return body
}

export async function saveSetting(
  botName: string, original: BotSettings, field: SettingId, input: string,
): Promise<BotConfiguration> {
  updateSetting(original, field, input)
  const current = await getBotConfiguration(botName)
  const settings = current.settings
  if (!settings || settings.market !== original.market ||
    settings.operationContext !== original.operationContext || settings.strategyId !== original.strategyId ||
    settingInputValue(settings, field) !== settingInputValue(original, field)) {
    throw new Error('This setting or operating context changed. Cancel and reopen the value before retrying.')
  }
  const next = updateSetting(settings, field, input)
  const response = await fetch(`/api/bots/${encodeURIComponent(botName)}/configuration`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(next),
  })
  const body: unknown = await response.json()
  if (!response.ok) {
    throw new Error(isRecord(body) && typeof body.message === 'string'
      ? body.message : `Server responded with HTTP ${response.status}`)
  }
  if (!isBotConfiguration(body, botName)) throw new Error('Invalid server response')
  return body
}
