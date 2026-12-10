import { descriptorHash, getParameterDescriptorIssues, validateParameters } from '@algo-trading/strategies/parameters'
import type { ParameterDescriptor } from '@algo-trading/strategies/contracts'
import { isBotConfiguration, isRecord, type BotConfiguration, type BotSettings,
  type ParameterValue, type StrategyDefinition } from './bot.types.ts'
import { getBotConfiguration } from './settings-fields.ts'

export interface ParameterField {
  name: string;
  title: string;
  description: string;
  unit: string;
  type: 'boolean' | 'string' | 'number' | 'integer';
  enum?: readonly ParameterValue[];
  default?: ParameterValue;
  minimum?: number;
  maximum?: number;
}

export function strategyMetadataProblem(strategy: StrategyDefinition | undefined, settings?: BotSettings): string | null {
  if (!strategy?.parameters || !strategy.descriptorHash || !strategy.packageVersion ||
    !strategy.implementationVersion || !Number.isSafeInteger(strategy.parameterSchemaVersion) ||
    !Number.isSafeInteger(strategy.stateSchemaVersion)) {
    return 'Strategy parameter metadata is missing. Restart the bot and refresh this page before editing or simulating.'
  }
  const issues = getParameterDescriptorIssues(strategy.parameters)
  if (issues.length) return `Unsupported parameter metadata: ${issues.map((issue) =>
    `${issue.path}: ${issue.message}`).join('; ')}. Restart the bot and refresh.`
  if (descriptorHash(strategy.parameters) !== strategy.descriptorHash) {
    return 'Strategy descriptor mismatch. Refresh this page and reopen the value to revalidate.'
  }
  if (settings && (!settings.strategyParameters || !settings.strategyDescriptorHash)) {
    return 'Canonical strategy parameters are missing. Restart the bot and refresh this page to migrate legacy settings before editing or simulating.'
  }
  return null
}

export function parameterFields(descriptor: ParameterDescriptor): ParameterField[] {
  const issues = getParameterDescriptorIssues(descriptor)
  if (issues.length) throw new Error(issues.map((issue) => issue.message).join('; '))
  const properties = descriptor.schema.properties as Record<string, Record<string, unknown>>
  return descriptor.order.map((name) => {
    const property = properties[name]
    return {
      name, title: typeof property.title === 'string' ? property.title : name,
      description: typeof property.description === 'string' ? property.description : '',
      unit: descriptor.units[name] ?? '',
      type: property.type as ParameterField['type'],
      ...(Array.isArray(property.enum) ? { enum: property.enum as ParameterValue[] } : {}),
      ...(property.default !== undefined ? { default: property.default as ParameterValue } : {}),
      ...(typeof property.minimum === 'number' ? { minimum: property.minimum } : {}),
      ...(typeof property.maximum === 'number' ? { maximum: property.maximum } : {}),
    }
  })
}

export function parameterInputValue(field: ParameterField, parameters: Record<string, ParameterValue>): string | boolean {
  const value = Object.hasOwn(parameters, field.name) ? parameters[field.name] : field.default
  return field.type === 'boolean' ? value === true : value === undefined ? '' : String(value)
}

export function parseParameterInput(field: ParameterField, input: string | boolean): ParameterValue {
  const enumValue = field.enum?.find((value) => String(value) === String(input))
  if (enumValue !== undefined) return enumValue
  if (field.type === 'boolean') return input
  if (field.type === 'number' || field.type === 'integer') {
    // Keep empty and invalid numeric input invalid; neither is a missing default or zero.
    if (typeof input !== 'string' || !input.trim() || !Number.isFinite(Number(input))) return String(input)
    return Number(input)
  }
  return String(input)
}

export function parameterCandidate(
  descriptor: ParameterDescriptor, settings: BotSettings, field: ParameterField, input: string | boolean,
) {
  return validateParameters(descriptor, {
    ...settings.strategyParameters, [field.name]: parseParameterInput(field, input),
  })
}

function catalogIdentity(strategy: StrategyDefinition): string {
  return JSON.stringify([strategy.id, strategy.descriptorHash, strategy.packageVersion,
    strategy.implementationVersion, strategy.parameterSchemaVersion, strategy.stateSchemaVersion])
}

export async function saveStrategyParameters(
  botName: string, original: BotSettings, strategy: StrategyDefinition,
  parameters: Record<string, ParameterValue>,
): Promise<BotConfiguration> {
  const problem = strategyMetadataProblem(strategy, original)
  if (problem) throw new Error(problem)
  const validated = validateParameters(strategy.parameters!, parameters)
  if (!validated.ok) throw new Error(validated.issues.map((issue) => `${issue.path}: ${issue.message}`).join('; '))
  const current = await getBotConfiguration(botName)
  const installed = current.availableStrategies.find((entry) => entry.id === strategy.id)
  if (!installed || strategyMetadataProblem(installed) ||
    catalogIdentity(installed) !== catalogIdentity(strategy) ||
    JSON.stringify(current.settings) !== JSON.stringify(original)) {
    throw new Error('Settings or strategy metadata changed. Refresh and reopen the value to revalidate before saving.')
  }
  if (current.strategyEnabled || current.operationContext === 'spot') {
    throw new Error('Stop the strategy in perpetual context before changing parameters.')
  }
  const response = await fetch(`/api/bots/${encodeURIComponent(botName)}/strategy/parameters`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      strategyId: strategy.id, descriptorHash: strategy.descriptorHash,
      parameters: validated.value, expectedSettings: original,
    }),
  })
  let body: unknown
  try { body = await response.json() } catch {
    throw new Error(`Server responded with HTTP ${response.status}: invalid parameter response`)
  }
  if (!response.ok) {
    const message = isRecord(body) && typeof body.message === 'string'
      ? body.message : `Server responded with HTTP ${response.status}`
    const issues = isRecord(body) && Array.isArray(body.issues) ? body.issues.flatMap((issue) =>
      isRecord(issue) && typeof issue.path === 'string' && typeof issue.message === 'string'
        ? [`${issue.path || '/'}: ${issue.message}`] : []) : []
    throw new Error([message, ...issues].join('; '))
  }
  if (!isBotConfiguration(body, botName)) throw new Error('Invalid server response')
  return body
}
