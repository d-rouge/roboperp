import { canonicalParameterHash, validateParameters } from '@algo-trading/strategies/parameters'
import { isRecord, type BotConfiguration, type ParameterValue } from './bot.types.ts'
import { parameterFields, strategyMetadataProblem } from './strategy-parameters.ts'

function scalar(value: unknown): value is ParameterValue {
  return typeof value === 'string' || typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
}

function label(name: string): string {
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replaceAll('_', ' ')
  return (words.charAt(0).toUpperCase() + words.slice(1)).replace(/\bema\b/gi, 'EMA').replace(/\batr\b/gi, 'ATR')
}

function displayValue(value: ParameterValue | null): string {
  if (value === null) return 'Not ready'
  if (typeof value === 'boolean') return value ? 'Enabled' : 'Disabled'
  return typeof value === 'number' ? value.toLocaleString('en-US', { maximumSignificantDigits: 10 }) : value
}

export function activeConfigurationSummary(configuration: BotConfiguration) {
  const active = configuration.activeStrategyConfiguration
  if (!active) return null
  const strategy = configuration.availableStrategies.find((entry) => entry.id === active.strategyId)
  const desired = configuration.settings
  const parameters = isRecord(active.parameters) && !Array.isArray(active.parameters) &&
    Object.values(active.parameters).every(scalar) ? active.parameters as Record<string, ParameterValue> : null
  const currentDescriptor = strategy && !strategyMetadataProblem(strategy) && strategy.descriptorHash === active.descriptorHash
  const fields = currentDescriptor ? parameterFields(strategy.parameters!) : []
  const details = parameters ? Object.entries(parameters).map(([name, value]) => ({
    name, label: fields.find((field) => field.name === name)?.title ?? label(name),
    value: `${displayValue(value)}${fields.find((field) => field.name === name)?.unit
      ? ` ${fields.find((field) => field.name === name)!.unit}` : ''}`,
  })).sort((left, right) => {
    if (!fields.length) return 0
    return fields.findIndex((field) => field.name === left.name) - fields.findIndex((field) => field.name === right.name)
  }) : []
  let comparison = 'Unable to compare with desired parameters.'
  if (desired && parameters && currentDescriptor) {
    const validated = validateParameters(strategy.parameters!, desired.strategyParameters)
    const matches = validated.ok && desired.strategyId === active.strategyId &&
      desired.strategyDescriptorHash === active.descriptorHash &&
      strategy.implementationVersion === active.implementationVersion &&
      strategy.parameterSchemaVersion === active.parameterSchemaVersion &&
      canonicalParameterHash(validated.value) === canonicalParameterHash(parameters)
    comparison = matches
      ? configuration.allocationPendingRestart ? 'Strategy parameters match desired; restart is pending.' : 'Strategy parameters match desired.'
      : 'Differs from desired strategy configuration. Restart to apply saved changes.'
  } else if (desired && strategy) {
    comparison = 'Running metadata differs from the installed catalog. Restart and revalidate desired parameters.'
  }
  const capturedAt = typeof active.capturedAt === 'number' && Number.isSafeInteger(active.capturedAt) &&
    active.capturedAt >= 0 && active.capturedAt <= 8_640_000_000_000_000
    ? new Date(active.capturedAt).toISOString() : 'Unavailable'
  return {
    label: strategy?.label ?? (typeof active.strategyId === 'string' ? active.strategyId : 'Unavailable'),
    version: typeof active.implementationVersion === 'string' ? active.implementationVersion : 'Unavailable',
    appliedAt: capturedAt, comparison, parameters: details,
  }
}

export function indicatorSummaries(state: Record<string, unknown> | undefined) {
  if (!state || !isRecord(state.data)) return []
  return Object.entries(state.data).flatMap(([name, indicator]) =>
    isRecord(indicator) && (indicator.value === null || (typeof indicator.value === 'number' && Number.isFinite(indicator.value)))
      ? [{ label: label(name), value: displayValue(indicator.value as number | null) }] : [])
}
