import type { BotConfiguration } from './bot.types.ts'
import { canonicalParameterHash, validateParameters } from '@algo-trading/strategies/parameters'

export interface InitializationReport {
  botName: string;
  mode: 'simulation';
  status: 'ready' | 'warming_up' | 'blocked';
  strategyId: string;
  parametersHash: string | null;
  descriptorHash: string | null;
  settingsHash?: string | null;
  network: string;
  market: string;
  asOf: number;
  completedAt: number;
  requirements: Record<string, unknown> | null;
  streams: {
    id: string; timeframe: string; requiredBars: number; receivedBars: number;
    firstOpenTime: number | null; lastCloseTime: number | null;
  }[];
  state?: Record<string, unknown>;
  issues?: { path: string; code: string; message: string }[];
  missing?: { streamId: string; requiredBars: number; receivedBars: number }[];
  nextEligibleCloseTime: number | null;
  ordersSubmitted: 0;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000
}

function finiteJson(value: unknown, depth = 0): boolean {
  if (depth > 30) return false
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every((item) => finiteJson(item, depth + 1))
  return record(value) && Object.values(value).every((item) => finiteJson(item, depth + 1))
}

export function isInitializationReport(value: unknown, botName: string): value is InitializationReport {
  if (!record(value)) return false
  return value.botName === botName && value.mode === 'simulation' && value.ordersSubmitted === 0 &&
    ['ready', 'warming_up', 'blocked'].includes(String(value.status)) &&
    typeof value.strategyId === 'string' &&
    (typeof value.parametersHash === 'string' || (value.status === 'blocked' && value.parametersHash === null)) &&
    (typeof value.descriptorHash === 'string' || (value.status === 'blocked' && value.descriptorHash === null)) &&
    (value.settingsHash === undefined || (typeof value.settingsHash === 'string' && /^[a-f0-9]{64}$/.test(value.settingsHash)) ||
      (value.status === 'blocked' && value.settingsHash === null)) &&
    typeof value.market === 'string' &&
    (value.network === 'testnet' || value.network === 'mainnet') &&
    timestamp(value.asOf) && timestamp(value.completedAt) && value.completedAt >= value.asOf &&
    (value.requirements === null || record(value.requirements)) &&
    Array.isArray(value.streams) && value.streams.every((stream) => record(stream) &&
      typeof stream.id === 'string' && (stream.timeframe === '5m' || stream.timeframe === '15m') &&
      timestamp(stream.requiredBars) && timestamp(stream.receivedBars) &&
      (stream.firstOpenTime === null || timestamp(stream.firstOpenTime)) &&
      (stream.lastCloseTime === null || timestamp(stream.lastCloseTime)) &&
      (stream.firstOpenTime === null || stream.lastCloseTime === null ||
        stream.firstOpenTime < stream.lastCloseTime)) &&
    (value.nextEligibleCloseTime === null || timestamp(value.nextEligibleCloseTime)) &&
    (value.state === undefined || record(value.state)) &&
    (value.issues === undefined || (Array.isArray(value.issues) && value.issues.every((issue) =>
      record(issue) && typeof issue.path === 'string' && typeof issue.code === 'string' &&
      typeof issue.message === 'string'))) &&
    (value.missing === undefined || (Array.isArray(value.missing) && value.missing.every((missing) =>
      record(missing) && typeof missing.streamId === 'string' &&
      timestamp(missing.requiredBars) && timestamp(missing.receivedBars)))) &&
    finiteJson(value)
}

export function initializationSettingsKey(configuration: BotConfiguration): string {
  return JSON.stringify({
    settings: configuration.settings,
    network: configuration.description?.network,
    catalog: configuration.availableStrategies,
  })
}

export async function configurationSettingsHash(settings: NonNullable<BotConfiguration['settings']>): Promise<string> {
  function sorted(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sorted)
    if (record(value)) return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])]))
    return value
  }
  const bytes = new TextEncoder().encode(JSON.stringify(sorted(settings)))
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function initializationReportMatches(
  report: InitializationReport, configuration: BotConfiguration, verifiedSettingsHash?: string,
): boolean {
  const settings = configuration.settings
  const strategy = configuration.availableStrategies.find((entry) => entry.id === settings?.strategyId)
  const boundBlockedReport = report.status === 'blocked' && report.parametersHash === null &&
    typeof report.settingsHash === 'string' && report.settingsHash === verifiedSettingsHash
  if (!settings || report.strategyId !== settings.strategyId || report.market !== settings.market ||
    !configuration.description?.network.toLowerCase().includes(report.network)) return false
  if (boundBlockedReport && report.descriptorHash === null) return true
  if (!strategy?.parameters || report.descriptorHash !== strategy.descriptorHash ||
    (settings.strategyDescriptorHash !== undefined && report.descriptorHash !== settings.strategyDescriptorHash) ||
    (report.settingsHash !== undefined && verifiedSettingsHash !== undefined && report.settingsHash !== verifiedSettingsHash)) return false
  if (boundBlockedReport) return true
  const parameters = validateParameters(strategy.parameters, settings.strategyParameters ?? {})
  return parameters.ok && canonicalParameterHash(parameters.value) === report.parametersHash
}

export async function simulateInitialization(botName: string): Promise<InitializationReport> {
  const response = await fetch(`/api/bots/${encodeURIComponent(botName)}/strategy/initialization`, {
    method: 'POST',
  })
  let body: unknown
  try { body = await response.json() } catch {
    throw new Error(`Server responded with HTTP ${response.status}: invalid initialization response`)
  }
  if (!response.ok) throw new Error(record(body) && typeof body.message === 'string'
    ? body.message : `Server responded with HTTP ${response.status}`)
  if (!isInitializationReport(body, botName)) throw new Error('Invalid initialization report')
  return body
}
