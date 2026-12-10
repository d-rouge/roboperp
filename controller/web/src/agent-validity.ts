import { isRecord } from './bot.types.ts'

export interface AgentValidity {
  listed: boolean;
  name: string | null;
  validUntil: string | null;
  asOf: string;
}

export function isAgentValidity(value: unknown): value is AgentValidity {
  return isRecord(value) &&
    typeof value.listed === 'boolean' &&
    (value.name === null || (typeof value.name === 'string' && value.name.trim().length > 0)) &&
    (value.validUntil === null || (typeof value.validUntil === 'string' &&
      !Number.isNaN(Date.parse(value.validUntil)))) &&
    typeof value.asOf === 'string' && !Number.isNaN(Date.parse(value.asOf)) &&
    !(value.listed === false && (value.name !== null || value.validUntil !== null))
}

export async function getAgentValidity(name: string): Promise<AgentValidity> {
  const response = await fetch(`/api/bots/${encodeURIComponent(name)}/agent-validity`)
  if (!response.ok) throw new Error(`API-agent request failed (HTTP ${response.status})`)
  const body: unknown = await response.json()
  if (!isAgentValidity(body)) throw new Error('Invalid API-agent response')
  return body
}
