import { useEffect, useState } from 'react'
import { formatUptime } from './uptime'

interface BotHeartbeatProps {
  online: boolean;
  startedAt: string | null;
}

function BotHeartbeat({ online, startedAt }: BotHeartbeatProps) {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!online || !startedAt) return
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [online, startedAt])

  const uptime = online && startedAt ? formatUptime(startedAt, now) : null

  return (
    <span
      aria-label={online ? `Bot online, uptime ${uptime ?? 'unavailable'}` : 'Bot offline'}
      className={`bot-heartbeat${online ? ' is-online' : ''}`}
      role="status"
      title={online ? 'Recent heartbeat; uptime since last bot start' : 'No recent heartbeat'}
    >
      <span aria-hidden="true" className="bot-heartbeat__dot" />
      <span>{online ? 'Online' : 'Offline'}</span>
      {online && <span className="bot-heartbeat__uptime">Uptime {uptime ?? 'unavailable'}</span>}
    </span>
  )
}

export default BotHeartbeat
