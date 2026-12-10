import { isBotConfiguration, type BotConfiguration } from './bot.types'

export async function switchContext(name: string, kind: 'spot' | 'perpetual'): Promise<BotConfiguration> {
  const response = await fetch(`/api/bots/${encodeURIComponent(name)}/operation-context`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind }),
  })
  if (!response.ok) {
    const body: unknown = await response.json()
    if (typeof body === 'object' && body !== null && 'message' in body &&
      typeof body.message === 'string') throw new Error(body.message)
    throw new Error(`Server responded with HTTP ${response.status}`)
  }
  const body: unknown = await response.json()
  if (!isBotConfiguration(body, name) || body.operationContext !== kind) {
    throw new Error('Invalid operation context response')
  }
  return body
}
