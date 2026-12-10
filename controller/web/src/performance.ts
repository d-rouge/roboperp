export interface BotPerformance {
  date: string;
  mode: 'paper' | 'exchange';
  openedTrades: number;
  completedTrades: number;
  wins: number;
  losses: number;
  pricePnl: number;
  funding: number;
  realizedPnl: number;
}

export function isBotPerformance(value: unknown): value is BotPerformance {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.date === 'string' &&
    (record.mode === 'paper' || record.mode === 'exchange') &&
    [record.openedTrades, record.completedTrades, record.wins, record.losses,
      record.pricePnl, record.funding, record.realizedPnl]
      .every((item) => typeof item === 'number' && Number.isFinite(item))
}

export async function getPerformance(name: string, date: string): Promise<BotPerformance> {
  const response = await fetch(
    `/api/bots/${encodeURIComponent(name)}/performance?date=${encodeURIComponent(date)}`,
  )
  if (!response.ok) {
    throw new Error(response.status === 404 ? `Bot "${name}" was not found in the database`
      : `Server responded with HTTP ${response.status}`)
  }
  const body: unknown = await response.json()
  if (!isBotPerformance(body)) throw new Error('Invalid performance response')
  return body
}
