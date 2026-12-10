import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useParams } from 'react-router-dom'
import botIcon from './assets/bot-icon.svg'
import { isBotConfiguration, type BotConfiguration, type BotSettings, type StrategyDefinition } from './bot.types'
import StrategyControls from './StrategyControls'
import BotHeartbeat from './BotHeartbeat'
import InlineSettingEditor from './InlineSettingEditor'
import StrategyParameterSettings from './StrategyParameterSettings'
import StrategyInitializationPanel from './StrategyInitializationPanel'
import { getBotConfiguration, type SettingId } from './settings-fields'
import MarketPicker from './MarketPicker'
import { getMarketAccount } from './market-account'
import { getAgentValidity } from './agent-validity'
import { botConfigurationSubtitle, buildCapitalDetails, buildMarketDetails, currency, decimal } from './market-context'

interface Setting {
  id: SettingId;
  label: string;
  value: string;
  description: string;
}

interface SettingGroup {
  id: string;
  title: string;
  settings: Setting[];
}

async function switchContext(name: string, kind: 'spot' | 'perpetual'): Promise<BotConfiguration> {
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

function percentage(value: number): string {
  return `${decimal(value * 100)}%`
}

function buildSettingGroups(
  settings: BotSettings, availableStrategies: StrategyDefinition[],
): SettingGroup[] {
  const kind = settings.operationContext
  const selectedStrategy = availableStrategies.find((strategy) => strategy.id === settings.strategyId)
  const strategyGroup: SettingGroup = {
    id: 'strategy',
    title: 'Strategy',
    settings: [
      {
        id: 'strategyId',
        label: 'Selected strategy',
        value: selectedStrategy?.label ?? `Unknown strategy (${settings.strategyId})`,
        description: selectedStrategy?.description ?? 'Restart the bot to refresh available strategies.',
      },
    ],
  }
  const allocationGroup: SettingGroup = {
    id: 'allocation',
    title: 'Strategy allocation',
    settings: [
      {
        id: 'paperCapitalUsd',
        label: 'Allocated capital',
        value: currency(settings.paperCapitalUsd),
        description: 'Maximum USDC allocation reserved for this strategy.',
      },
      ...(kind === 'perpetual' ? [{
        id: 'leverage' as const,
        label: 'Isolated leverage',
        value: `${settings.leverage}x`,
        description: 'Perpetual leverage applied to the strategy allocation.',
      }] : []),
    ],
  }
  if (kind === 'spot') return [strategyGroup, allocationGroup]
  return [
    strategyGroup,
    allocationGroup,
    {
      id: 'risk',
      title: 'Risk',
      settings: [
        {
          id: 'riskPerTrade',
          label: 'Risk per trade',
          value: percentage(settings.risk.riskPerTrade),
          description: 'Share of the balance at risk on each trade.',
        },
        {
          id: 'maxDailyLoss',
          label: 'Maximum daily loss',
          value: percentage(settings.risk.maxDailyLoss),
          description: 'Daily limit based on starting capital.',
        },
        {
          id: 'maxDailyTrades',
          label: 'Maximum trades per day',
          value: `${settings.risk.maxDailyTrades}`,
          description: 'Maximum number of entries in one UTC day.',
        },
        {
          id: 'cooldownCandles',
          label: 'Cooldown after closing',
          value: `${settings.risk.cooldownCandles} 5-minute candles`,
          description: 'Minimum wait before considering another trade.',
        },
      ],
    },
    {
      id: 'exits',
      title: 'Exit rules',
      settings: [
        {
          id: 'stopAtrMultiplier',
          label: 'Stop loss',
          value: `${decimal(settings.execution.stopAtrMultiplier)} × ATR`,
          description: 'Stop distance relative to volatility.',
        },
        {
          id: 'targetRMultiplier',
          label: 'Profit target',
          value: `${decimal(settings.execution.targetRMultiplier)}R`,
          description: 'Target expressed as a multiple of risk.',
        },
      ],
    },
  ]
}

function BotConfigurationPage() {
  const { botName } = useParams<{ botName: string }>()
  const [editing, setEditing] = useState<SettingId | null>(null)
  const [parameterEditing, setParameterEditing] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [choosingMarket, setChoosingMarket] = useState(false)
  const queryClient = useQueryClient()
  const contextMutation = useMutation({
    mutationFn: (kind: 'spot' | 'perpetual') => switchContext(botName ?? '', kind),
    onSuccess: async () => {
      setEditing(null)
      setParameterEditing(null)
      setSaved(false)
      setChoosingMarket(false)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['controller', 'bot-configuration', botName] }),
        queryClient.invalidateQueries({ queryKey: ['controller', 'market-account', botName] }),
        queryClient.invalidateQueries({ queryKey: ['controller', 'bots'] }),
      ])
    },
  })
  const configuration = useQuery({
    queryKey: ['controller', 'bot-configuration', botName],
    queryFn: () => getBotConfiguration(botName ?? ''),
    enabled: Boolean(botName),
    refetchInterval: editing ? false : 5000,
  })
  const marketAccount = useQuery({
    queryKey: ['controller', 'market-account', botName, configuration.data?.settings?.market,
      configuration.data?.operationContext, configuration.data?.description?.network],
    queryFn: ({ signal }) => getMarketAccount(botName ?? '', signal),
    enabled: Boolean(botName && configuration.data?.settings && configuration.data.online),
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
    retry: false,
  })
  const agentValidity = useQuery({
    queryKey: ['controller', 'agent-validity', botName, configuration.data?.description?.network,
      configuration.data?.apiWallet?.accountAddress, configuration.data?.apiWallet?.agentAddress],
    queryFn: () => getAgentValidity(botName ?? ''),
    enabled: Boolean(botName && configuration.data?.apiWallet),
    refetchInterval: 60_000,
    retry: false,
  })
  const marketSnapshot = marketAccount.isSuccess &&
    marketAccount.data.market.kind === configuration.data?.operationContext
    ? marketAccount.data : null

  const groups = configuration.data?.settings
    ? buildSettingGroups(configuration.data.settings, configuration.data.availableStrategies)
    : []
  return (
    <main className="configuration-page">
      <Link className="back-link" to="/">
        <span aria-hidden="true">←</span> All bots
      </Link>

      {configuration.isPending ? (
        <p className="registry-message" role="status">Loading configuration...</p>
      ) : configuration.isError ? (
        <p className="registry-message error" role="alert">
          Unable to load configuration: {configuration.error.message}
        </p>
      ) : (
        <>
          <header className="configuration-header">
            <span className="bot-card__icon">
              <img src={botIcon} alt="" aria-hidden="true" />
            </span>
            <div>
              <span className="eyebrow">Bot configuration</span>
              <h1>{configuration.data.displayName}</h1>
              <p>{botConfigurationSubtitle(configuration.data, marketSnapshot)}</p>
            </div>
            <div className="configuration-header__actions">
              <BotHeartbeat key={`${configuration.data.online}-${configuration.data.startedAt}`} online={configuration.data.online} startedAt={configuration.data.startedAt} />
              <StrategyControls
                botName={configuration.data.name}
                enabled={configuration.data.strategyEnabled}
                allocationPendingRestart={configuration.data.allocationPendingRestart}
                operationContext={configuration.data.operationContext}
                startBlocked={editing !== null || parameterEditing !== null ||
                  !configuration.data.online || !configuration.data.apiWallet ||
                  configuration.data.apiWallet.status !== 'configured' ||
                  configuration.data.availableStrategies.find((strategy) =>
                    strategy.id === configuration.data.settings?.strategyId)?.compatibility?.compatible === false}
              />
            </div>
          </header>

          <div className="configuration-overview">
          <section className="settings-card connection-details" aria-labelledby="connection-details-title">
            <h2 id="connection-details-title">Connection &amp; account</h2>
            <dl>
              <div className="setting-row">
                <dt>Provider</dt>
                <dd>{configuration.data.description?.venue ?? 'Unavailable'}</dd>
              </div>
              <div className="setting-row">
                <dt>Network</dt>
                <dd>{configuration.data.description?.network ?? 'Unavailable'}</dd>
              </div>
              <div className="setting-row">
                <dt>Main account</dt>
                <dd>{configuration.data.apiWallet?.accountAddress ?? 'Not registered'}</dd>
              </div>
              <div className="setting-row">
                <dt>API agent</dt>
                <dd title={configuration.data.apiWallet?.agentAddress}>
                  {!configuration.data.apiWallet ? 'Not registered' :
                    agentValidity.isPending ? 'Checking Hyperliquid...' :
                    agentValidity.isSuccess && agentValidity.data.name
                      ? agentValidity.data.name : configuration.data.apiWallet.agentAddress}
                  {configuration.data.apiWallet && !agentValidity.isPending && (
                    <small className="connection-details__expiry">
                      {agentValidity.isError ? 'Expiry unavailable' :
                        !agentValidity.data.listed ? 'Agent not listed' :
                        agentValidity.data.validUntil === null ? 'No expiry reported' :
                        `Expires ${new Date(agentValidity.data.validUntil).toLocaleString('en-US', {
                          year: 'numeric', month: 'short', day: 'numeric',
                          hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
                        })}`}
                    </small>
                  )}
                </dd>
              </div>
            </dl>
            {!configuration.data.apiWallet ? (
              <p className="bot-description__warning" role="alert">No API wallet is registered for account balance lookup.</p>
            ) : !configuration.data.online ? (
              <p className="bot-description__warning" role="alert">
                Bot offline: local API-agent key status cannot be checked.
              </p>
            ) : configuration.data.apiWallet.status === 'missing_key' ? (
              <p className="bot-description__warning" role="alert">
                API-agent private key is missing or does not match the configured agent address.
              </p>
            ) : null}
            {agentValidity.isError && configuration.data.apiWallet && (
              <p className="bot-description__warning" role="alert">
                API-agent details unavailable: {agentValidity.error.message}.
              </p>
            )}
            {agentValidity.isSuccess && !agentValidity.data.listed && (
              <p className="bot-description__warning" role="alert">
                The configured agent was not found in the main account's Hyperliquid agent list.
                Check or renew it in Hyperliquid.
              </p>
            )}
            {agentValidity.isSuccess && agentValidity.data.validUntil !== null &&
              Date.parse(agentValidity.data.validUntil) <= Date.parse(agentValidity.data.asOf) && (
                <p className="bot-description__warning" role="alert">
                  This API agent has expired. Renew it in Hyperliquid.
                </p>
              )}
          </section>

          <section className="settings-card bot-description asset-exposure" aria-labelledby="bot-description-title">
            <h2 id="bot-description-title">Asset &amp; exposure</h2>
            <div className="bot-description__header">
              <h3 id="operation-context-title">Operating context</h3>
              <div className="operation-context__options" role="group" aria-label="Operation context">
                {(['spot', 'perpetual'] as const).map((kind) => (
                  <button
                    aria-pressed={configuration.data.operationContext === kind}
                    disabled={editing !== null || parameterEditing !== null || configuration.data.strategyEnabled || contextMutation.isPending ||
                      configuration.data.operationContext === kind}
                    key={kind}
                    onClick={() => contextMutation.mutate(kind)}
                    type="button"
                  >
                    {kind === 'spot' ? 'Spot' : 'Perpetual'}
                  </button>
                ))}
              </div>
            </div>
            <p className="bot-description__context-note">
              Switch while the strategy is stopped.
            </p>
            {contextMutation.isError &&
              <p className="error" role="alert">Cannot switch context: {contextMutation.error.message}</p>}
            {configuration.data.allocationPendingRestart &&
              <p className="settings-note">Restart the bot before starting the strategy.</p>}
            <dl>
              <div className="setting-row">
                <dt>Market</dt>
                <dd>
                  <button className="market-select-button" type="button"
                    aria-expanded={choosingMarket}
                    aria-label="Change market"
                    disabled={editing !== null || parameterEditing !== null || !configuration.data.settings || contextMutation.isPending}
                    onClick={() => setChoosingMarket((open) => !open)}>
                    {marketSnapshot
                      ? `${marketSnapshot.market.symbol} ${configuration.data.operationContext}`
                      : configuration.data.settings
                        ? `${configuration.data.settings.market} ${configuration.data.operationContext}`
                        : 'Selected market unavailable'}
                    <span aria-hidden="true"> ▾</span>
                  </button>
                  <small className="bot-description__price">
                    {!marketSnapshot || marketSnapshot.price.usd === null
                      ? 'Current price unavailable'
                      : currency(marketSnapshot.price.usd)}
                  </small>
                  {marketSnapshot && (
                    <small className="bot-description__price">
                      {configuration.data.online
                        ? `Updated ${new Date(marketSnapshot.asOf).toLocaleTimeString('en-US')}`
                        : `Updates paused · last update ${new Date(marketSnapshot.asOf).toLocaleTimeString('en-US')}`}
                    </small>
                  )}
                </dd>
              </div>
              {buildMarketDetails(marketSnapshot).map((detail) => (
                <div className="setting-row" key={detail.label}>
                  <dt>
                    {detail.label}
                    {detail.description && <small>{detail.description}</small>}
                  </dt>
                  <dd>{detail.value}</dd>
                </div>
              ))}
            </dl>
            {choosingMarket && configuration.data.settings && (
              <MarketPicker
                key={`${botName}-${configuration.data.operationContext}-${configuration.data.settings.market}`}
                botName={configuration.data.name}
                market={configuration.data.settings.market}
                kind={configuration.data.operationContext}
                enabled={configuration.data.strategyEnabled}
                onClose={() => setChoosingMarket(false)}
                onSaved={() => { setChoosingMarket(false); setSaved(true) }}
              />
            )}
            {marketAccount.isError && (
              <p className="bot-description__warning" role="alert">
                Public market/account data unavailable: {marketAccount.error.message}.
                Check the network, account address, and Hyperliquid availability.
              </p>
            )}
            {configuration.data.operationContext === 'spot' &&
              <p className="bot-description__context-note">Spot is observation only; order execution is unavailable.</p>}

          <section className="asset-exposure__capital" aria-labelledby="capital-title">
            <h3 id="capital-title">Capital</h3>
            <dl>
              {buildCapitalDetails(marketSnapshot, configuration.data.operationContext).map((detail) => (
                <div className="setting-row" key={detail.label}>
                  <dt>{detail.label}</dt>
                  <dd>{configuration.data.settings && marketAccount.isPending ? 'Loading balance...' : detail.value}</dd>
                </div>
              ))}
            </dl>
          </section>
          </section>
          </div>

          {configuration.data.settings === null ? (
            <p className="registry-message">
              This bot has not saved its settings yet. Restart it to register
              them in the database.
            </p>
          ) : (
            <>
              {saved && <p className="settings-notice" role="status">Settings saved. Restart the bot to apply them.</p>}
              <div className="configuration-details">
                {groups.filter((group) => group.id === 'strategy').map((group) => (
                  <section className="settings-card strategy-logic" aria-labelledby="settings-strategy" key={group.id}>
                    <h2 id="settings-strategy">Signal logic</h2>
                    <div className="setting-subgroup">
                      <h3>{group.title}</h3>
                      <dl>
                        {group.settings.map((setting) => (
                          <div className={`setting-row${editing === setting.id ? ' setting-row--editing' : ''}`} key={setting.id}>
                            <dt><span>{setting.label}</span><small>{setting.description}</small></dt>
                            <dd>
                              {editing === setting.id && configuration.data.settings ? (
                                <InlineSettingEditor
                                  key={`${configuration.data.name}-${setting.id}`}
                                  botName={configuration.data.name}
                                  field={setting.id}
                                  label={setting.label}
                                  settings={configuration.data.settings}
                                  availableStrategies={configuration.data.availableStrategies}
                                  onClose={() => setEditing(null)}
                                  onSaved={() => { setEditing(null); setSaved(true) }}
                                />
                              ) : (
                                <button className="setting-value-button" type="button"
                                  aria-label={`Edit ${setting.label}`}
                                  disabled={editing !== null || parameterEditing !== null || contextMutation.isPending ||
                                    (setting.id === 'strategyId' && (configuration.data.strategyEnabled ||
                                      configuration.data.operationContext === 'spot'))}
                                  title={setting.id === 'strategyId' && configuration.data.strategyEnabled
                                    ? 'Pause the strategy before changing strategies' : 'Click to edit'}
                                  onClick={() => { setSaved(false); setChoosingMarket(false); setEditing(setting.id) }}>
                                  {setting.value}
                                </button>
                              )}
                            </dd>
                          </div>
                        ))}
                      </dl>
                      <StrategyParameterSettings configuration={configuration.data} editing={parameterEditing}
                        disabled={editing !== null || contextMutation.isPending}
                        onEdit={(field) => {
                          setParameterEditing(field); setSaved(false); setChoosingMarket(false)
                        }}
                        onClose={() => setParameterEditing(null)}
                        onSaved={() => { setParameterEditing(null); setSaved(true) }} />
                    </div>
                  </section>
                ))}
                <section className="settings-card risk-exit" aria-labelledby="risk-exit-title">
                  <h2 id="risk-exit-title">Integrated risk &amp; exit</h2>
                  {groups.filter((group) => group.id === 'risk' || group.id === 'exits').length === 0 ? (
                    <p className="settings-note">Risk and exit controls are available in perpetual context.</p>
                  ) : groups.filter((group) => group.id === 'risk' || group.id === 'exits').map((group) => (
                    <div className="setting-subgroup" key={group.id}>
                      <h3>{group.id === 'risk' ? 'Money management' : group.title}</h3>
                      <dl>
                        {group.settings.map((setting) => (
                          <div className={`setting-row${editing === setting.id ? ' setting-row--editing' : ''}`} key={setting.id}>
                            <dt><span>{setting.label}</span><small>{setting.description}</small></dt>
                            <dd>
                              {editing === setting.id && configuration.data.settings ? (
                                <InlineSettingEditor
                                  key={`${configuration.data.name}-${setting.id}`}
                                  botName={configuration.data.name}
                                  field={setting.id}
                                  label={setting.label}
                                  settings={configuration.data.settings}
                                  availableStrategies={configuration.data.availableStrategies}
                                  onClose={() => setEditing(null)}
                                  onSaved={() => { setEditing(null); setSaved(true) }}
                                />
                              ) : (
                                <button className="setting-value-button" type="button"
                                  aria-label={`Edit ${setting.label}`}
                                  disabled={editing !== null || parameterEditing !== null || contextMutation.isPending}
                                  title="Click to edit"
                                  onClick={() => { setSaved(false); setChoosingMarket(false); setEditing(setting.id) }}>
                                  {setting.value}
                                </button>
                              )}
                            </dd>
                          </div>
                        ))}
                      </dl>
                    </div>
                  ))}
                </section>
              </div>
              {groups.filter((group) => group.id === 'allocation').map((group) => (
                <section className="settings-card allocation-performance" aria-labelledby="allocation-title" key={group.id}>
                  <h2 id="allocation-title">Strategy allocation &amp; performance</h2>
                  <div className="allocation-performance__settings">
                    <div className="setting-subgroup">
                      <h3>{group.title}</h3>
                      <dl>{group.settings.map((setting) => (
                        <div className={`setting-row${editing === setting.id ? ' setting-row--editing' : ''}`} key={setting.id}>
                          <dt><span>{setting.label}</span><small>{setting.description}</small></dt>
                          <dd>
                            {editing === setting.id && configuration.data.settings ? (
                              <InlineSettingEditor
                                key={`${configuration.data.name}-${setting.id}`}
                                botName={configuration.data.name}
                                field={setting.id}
                                label={setting.label}
                                settings={configuration.data.settings}
                                availableStrategies={configuration.data.availableStrategies}
                                onClose={() => setEditing(null)}
                                onSaved={() => { setEditing(null); setSaved(true) }}
                              />
                            ) : (
                              <button className="setting-value-button" type="button"
                                aria-label={`Edit ${setting.label}`}
                                disabled={editing !== null || parameterEditing !== null || contextMutation.isPending}
                                title="Click to edit"
                                onClick={() => { setSaved(false); setChoosingMarket(false); setEditing(setting.id) }}>
                                {setting.value}
                              </button>
                            )}
                          </dd>
                        </div>
                      ))}</dl>
                    </div>
                    <div className="setting-subgroup">
                      <h3>Current Hyperliquid position</h3>
                      <dl>
                        <div className="setting-row">
                          <dt>Position</dt>
                          <dd>{marketSnapshot?.perpetual?.position
                            ? `${marketSnapshot.perpetual.position.direction} ${marketSnapshot.perpetual.position.quantity}`
                            : 'No open position'}</dd>
                        </div>
                        <div className="setting-row">
                          <dt>Unrealized P&amp;L</dt>
                          <dd>{marketSnapshot?.perpetual?.position
                            ? currency(marketSnapshot.perpetual.position.unrealizedPnl) : currency(0)}</dd>
                        </div>
                        <div className="setting-row">
                          <dt>Realized P&amp;L</dt>
                          <dd>{marketSnapshot?.perpetual
                            ? currency(marketSnapshot.perpetual.realizedPnl) : 'Unavailable'}</dd>
                        </div>
                      </dl>
                    </div>
                  </div>
                  <p className="settings-note">
                    Leverage changes apply in isolated mode after restart. Play submits protected IOC orders to the configured network.
                  </p>
                </section>
              ))}
              <p className="settings-note">Changes to these settings take effect after the bot restarts.</p>
              <StrategyInitializationPanel configuration={configuration.data}
                editing={editing !== null || parameterEditing !== null || choosingMarket || contextMutation.isPending} />
            </>
          )}
        </>
      )}
    </main>
  )
}

export default BotConfigurationPage
