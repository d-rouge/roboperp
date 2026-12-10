import { useQuery } from '@tanstack/react-query'
import { Link, Navigate, Route, Routes } from 'react-router-dom'
import botIcon from './assets/bot-icon.svg'
import { isBotSummary, isRecord, type BotSummary } from './bot.types'
import BotHeartbeat from './BotHeartbeat'
import BotConfigurationPage from './BotConfigurationPage'
import BotWalletStatus from './BotWalletStatus'
import StrategyControls from './StrategyControls'
import './App.css'

async function getApiHealth(): Promise<{ status: 'ok' }> {
  const response = await fetch('/api/health')
  if (!response.ok) {
    throw new Error(`Server responded with HTTP ${response.status}`)
  }
  const body: unknown = await response.json()
  if (typeof body !== 'object' || body === null || !('status' in body) || body.status !== 'ok') {
    throw new Error('Invalid server response')
  }
  return { status: body.status }
}

async function getBots(): Promise<BotSummary[]> {
  const response = await fetch('/api/bots')
  if (!response.ok) {
    throw new Error(`Server responded with HTTP ${response.status}`)
  }
  const body: unknown = await response.json()
  if (
    !isRecord(body) ||
    !Array.isArray(body.bots) ||
    !body.bots.every(isBotSummary)
  ) {
    throw new Error('Invalid server response')
  }
  return body.bots
}

function BotDashboard() {
  const health = useQuery({
    queryKey: ['controller', 'health'],
    queryFn: getApiHealth,
    refetchInterval: 10_000,
  })
  const bots = useQuery({
    queryKey: ['controller', 'bots'],
    queryFn: getBots,
    refetchInterval: 5_000,
  })

  return (
    <main>
      <header>
        <span className="eyebrow">Algo trading / Controller</span>
        <h1>Bot controller</h1>
        <p>Local dashboard for managing trading bots.</p>
      </header>

      <section aria-labelledby="api-title" className="connection-card">
        <h2 id="api-title">Server connection</h2>
        {health.isPending ? (
          <p role="status">Connecting...</p>
        ) : health.isError ? (
          <p role="alert" className="error">Server unavailable: {health.error.message}</p>
        ) : (
          <p role="status" className="success">Controller API is running</p>
        )}
      </section>

      <section aria-labelledby="bots-title" className="bot-registry">
        <div className="bot-registry__heading">
          <div>
            <h2 id="bots-title">Registered bots</h2>
            <p>Bots in the shared database.</p>
          </div>
          {bots.isSuccess && (
            <span className="bot-count">{bots.data.length} bot</span>
          )}
        </div>
        {bots.isPending ? (
          <p role="status" className="registry-message">Loading bots...</p>
        ) : bots.isError ? (
          <p role="alert" className="registry-message error">
            Unable to load bots: {bots.error.message}
          </p>
        ) : bots.data.length === 0 ? (
          <p className="registry-message">No bots registered in the database.</p>
        ) : (
          <ul className="bot-grid">
            {bots.data.map((bot) => (
              <li className="bot-card" key={bot.name}>
                <Link
                  aria-label={`Open configuration for ${bot.name}`}
                  className="bot-card__link"
                  to={`/bots/${encodeURIComponent(bot.name)}/configuration`}
                >
                  <div className="bot-card__main">
                    <div className="bot-card__identity">
                      <span className="bot-card__icon">
                        <img src={botIcon} alt="" aria-hidden="true" />
                      </span>
                      <h3>{bot.displayName}</h3>
                    </div>
                    <BotHeartbeat key={`${bot.online}-${bot.startedAt}`} online={bot.online} startedAt={bot.startedAt} />
                  </div>
                  {bot.description ? (
                    <div className="bot-card__description">
                      <p className="bot-card__market">{bot.description.venue} · {bot.operationContext === 'spot'
                        ? bot.description.network.startsWith('Mainnet') ? 'UBTC/USDC spot' : 'BTC/USDC spot'
                        : bot.description.market}</p>
                      <p className="bot-card__context">
                        {bot.description.network} · {bot.operationContext === 'spot'
                          ? 'Spot market observation only' : bot.description.execution}
                      </p>
                      <p className="bot-card__summary">{bot.operationContext === 'spot' && bot.allocationPendingRestart
                        ? 'Spot market selected; restart to update bot monitoring. Order execution is unavailable.'
                        : bot.description.summary}</p>
                      {bot.apiWallet && <BotWalletStatus wallet={bot.apiWallet} online={bot.online} />}
                    </div>
                  ) : (
                    <p className="bot-card__description bot-card__missing">
                      Description unavailable: restart the bot to register it.
                    </p>
                  )}
                </Link>
                <StrategyControls
                  botName={bot.name}
                  enabled={bot.strategyEnabled}
                  allocationPendingRestart={bot.allocationPendingRestart}
                  operationContext={bot.operationContext}
                  variant="card"
                  startBlocked={!bot.online || !bot.apiWallet || bot.apiWallet.status !== 'configured'}
                />
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  )
}

function App() {
  return (
    <Routes>
      <Route path="/" element={<BotDashboard />} />
      <Route path="/bots/:botName/configuration" element={<BotConfigurationPage />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  )
}

export default App
