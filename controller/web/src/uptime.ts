export function formatUptime(startedAt: string, now: number): string {
  const minutes = Math.floor(Math.max(0, now - Date.parse(startedAt)) / 60_000)
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)

  if (days > 0) return `${days}d${hours % 24 ? ` ${hours % 24}h` : ''}`
  if (hours > 0) return `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`
  return `${minutes}m`
}
