import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { BotConfiguration } from './bot.types'
import { configurationSettingsHash, initializationReportMatches, initializationSettingsKey,
  simulateInitialization } from './strategy-initialization'
import { strategyMetadataProblem } from './strategy-parameters'
import { activeConfigurationSummary, indicatorSummaries } from './strategy-display'

function time(value: number | null): string {
  return value === null ? 'Unavailable' : new Date(value).toISOString()
}

export default function StrategyInitializationPanel({ configuration, editing }: {
  configuration: BotConfiguration; editing: boolean;
}) {
  const queryClient = useQueryClient()
  const currentKey = initializationSettingsKey(configuration)
  const settings = configuration.settings
  const settingsHash = useQuery({
    queryKey: ['controller', 'strategy-settings-hash', configuration.name, currentKey],
    queryFn: () => configurationSettingsHash(settings!),
    enabled: settings !== null,
    staleTime: Infinity,
  })
  const strategy = configuration.availableStrategies.find((entry) => entry.id === settings?.strategyId)
  const metadataProblem = strategyMetadataProblem(strategy, settings ?? undefined)
  const active = activeConfigurationSummary(configuration)
  const mutation = useMutation({
    mutationFn: async () => ({ report: await simulateInitialization(configuration.name), settingsKey: currentKey }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['controller', 'bot-configuration', configuration.name] })
    },
  })
  const staleResponse = mutation.data !== undefined && mutation.data.settingsKey !== currentKey
  const report = !staleResponse && mutation.data ? mutation.data.report : configuration.strategyInitialization
  const freshBlockedResponse = report?.status === 'blocked' && mutation.data?.report === report && !staleResponse
  const verifyingSettings = !!report?.settingsHash && settingsHash.isPending
  const settingsMismatch = !!report && report.settingsHash !== undefined &&
    (report.settingsHash === null ? !freshBlockedResponse :
      settingsHash.isError || (!settingsHash.isPending && report.settingsHash !== settingsHash.data))
  const mismatch = settingsMismatch || (!!report && !verifyingSettings && !freshBlockedResponse &&
    !initializationReportMatches(report, configuration, settingsHash.data))
  const indicators = indicatorSummaries(report?.state)
  const disabled = editing || mutation.isPending || configuration.strategyEnabled ||
    configuration.operationContext === 'spot' || !configuration.online || !!metadataProblem ||
    strategy?.compatibility?.compatible === false ||
    (settings?.strategyDescriptorHash !== undefined && settings.strategyDescriptorHash !== strategy?.descriptorHash)
  return (
    <section className="settings-card" aria-labelledby="strategy-initialization-title">
      <h2 id="strategy-initialization-title">Strategy initialization</h2>
      <p className="settings-note">
        Simulates init and warmup for the desired settings using real, closed Hyperliquid candles.
        No orders are submitted. This does not activate the strategy or replace its running state.
      </p>
      <dl>
        <div className="setting-row"><dt>Desired configuration</dt><dd>
          {strategy?.label ?? settings?.strategyId ?? 'Unavailable'} · {settings?.market ?? 'Unavailable'} · {settings?.operationContext}
        </dd></div>
        <div className="setting-row"><dt>Running configuration</dt><dd>
          {active
            ? <>{active.label} · v{active.version}<small className="connection-details__expiry">
              Applied at startup: {active.appliedAt}</small></>
            : 'Not published — restart the bot to register its active configuration.'}
        </dd></div>
        {active && <div className="setting-row"><dt>Desired comparison</dt><dd>{active.comparison}</dd></div>}
      </dl>
      {active && active.parameters.length > 0 && <details>
        <summary>Running strategy parameters</summary>
        <dl>{active.parameters.map((parameter) => <div className="setting-row" key={parameter.name}>
          <dt>{parameter.label}</dt><dd>{parameter.value}</dd>
        </div>)}</dl>
        <p className="settings-note">Startup snapshot of strategy parameters, not current indicator state or operational risk settings.</p>
      </details>}
      {configuration.capabilities && <details><summary>Installed bot capabilities</summary>
        <pre>{JSON.stringify(configuration.capabilities, null, 2)}</pre>
      </details>}
      {metadataProblem && <p className="bot-description__warning" role="alert">{metadataProblem}</p>}
      {(configuration.strategyEnabled || configuration.operationContext === 'spot' || !configuration.online) &&
        <p className="settings-note">Simulation requires an online, paused bot in perpetual context.</p>}
      <button type="button" disabled={disabled} onClick={() => mutation.mutate()}>
        {mutation.isPending ? 'Simulating initialization...' : 'Simulate initialization'}
      </button>
      {mutation.isError && <p className="error" role="alert">{mutation.error.message}</p>}
      {verifyingSettings && <p role="status">Verifying initialization settings...</p>}
      {(staleResponse || mismatch) && <p className="bot-description__warning" role="alert">
        Initialization report is stale for the desired settings. Save or reopen the current parameters and simulate again.
      </p>}
      {report && !staleResponse && !mismatch && !verifyingSettings && (
        <div aria-live="polite">
          <h3>Simulation: {report.status.replaceAll('_', ' ')}</h3>
          <p>{report.network} · {report.market} · {report.strategyId} · Orders submitted: {report.ordersSubmitted}</p>
          <p>History cutoff: {time(report.asOf)} · Completed: {time(report.completedAt)}</p>
          <p>Next eligible candle close: {time(report.nextEligibleCloseTime)}</p>
          <dl>{report.streams.map((stream) => (
            <div className="setting-row" key={stream.id}>
              <dt>{stream.id} ({stream.timeframe})<small>
                First open: {time(stream.firstOpenTime)}<br />Last exclusive close: {time(stream.lastCloseTime)}
              </small></dt>
              <dd>{stream.receivedBars} / {stream.requiredBars} required closed candles</dd>
            </div>
          ))}</dl>
          {report.missing?.map((missing) => <p className="bot-description__warning" key={missing.streamId}>
            Missing history for {missing.streamId}: {missing.receivedBars} of {missing.requiredBars} candles.
          </p>)}
          {report.issues?.map((issue, index) => <p className="error" key={`${issue.path}-${index}`}>
            {issue.path || '/'}: {issue.message} ({issue.code})
          </p>)}
          {indicators.length > 0 && <>
            <h3>Latest simulated indicators</h3>
            <dl>{indicators.map((indicator) => <div className="setting-row" key={indicator.label}>
              <dt>{indicator.label}</dt><dd>{indicator.value}</dd>
            </div>)}</dl>
          </>}
          {report.requirements && <details><summary>Computed history requirements</summary>
            <pre>{JSON.stringify(report.requirements, null, 2)}</pre>
          </details>}
          {report.state && <details><summary>Full indicator diagnostics and candidate state (not active)</summary>
            <pre>{JSON.stringify(report.state, null, 2)}</pre>
          </details>}
          <details><summary>Simulation provenance</summary>
            <small>Parameters hash: {report.parametersHash ?? 'Unavailable (blocked before initialization)'}<br />
              Descriptor hash: {report.descriptorHash ?? 'Unavailable'}<br />
              Settings hash: {report.settingsHash ?? 'Unavailable'}</small>
          </details>
        </div>
      )}
    </section>
  )
}
