import { useMutation, useQueryClient } from '@tanstack/react-query'
import { isBotSummary, type BotSummary } from './bot.types'

interface StrategyControlsProps {
  botName: string;
  enabled: boolean;
  allocationPendingRestart?: boolean;
  operationContext: 'spot' | 'perpetual';
  variant?: 'card' | 'page';
  startBlocked?: boolean;
}

async function updateStrategy(botName: string, enabled: boolean): Promise<BotSummary> {
  const action = enabled ? 'start' : 'stop'
  const response = await fetch(
    `/api/bots/${encodeURIComponent(botName)}/strategy/${action}`,
    { method: 'POST' },
  )
  if (!response.ok) {
    throw new Error(`Server responded with HTTP ${response.status}`)
  }
  const body: unknown = await response.json()
  if (!isBotSummary(body) || body.name !== botName || body.strategyEnabled !== enabled) {
    throw new Error('Invalid server response')
  }
  return body
}

function StrategyControls({
  botName,
  enabled,
  allocationPendingRestart = false,
  operationContext,
  variant = 'page',
  startBlocked = false,
}: StrategyControlsProps) {
  const queryClient = useQueryClient()
  const mutation = useMutation({
    mutationFn: (nextEnabled: boolean) => updateStrategy(botName, nextEnabled),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['controller', 'bots'] }),
        queryClient.invalidateQueries({
          queryKey: ['controller', 'bot-configuration', botName],
        }),
      ])
    },
  })
  const currentState = mutation.isPending
    ? 'Updating...'
    : enabled
      ? 'Strategy active'
      : 'Strategy paused'

  return (
    <div className={`strategy-controls strategy-controls--${variant}`}>
      <span
        aria-live="polite"
        className={`strategy-controls__state${enabled ? ' is-enabled' : ''}`}
        role="status"
      >
        <span aria-hidden="true" className="strategy-controls__indicator" />
        {currentState}
      </span>
      <div className="strategy-controls__actions">
        <button
          aria-label={`Start strategy for ${botName}`}
          className="strategy-button strategy-button--play"
          disabled={enabled || allocationPendingRestart || operationContext === 'spot' || mutation.isPending || startBlocked}
          onClick={() => mutation.mutate(true)}
          type="button"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16">
            <path d="M5 3.5v9l7-4.5z" fill="currentColor" />
          </svg>
          <span>Play</span>
        </button>
        <button
          aria-label={`Stop strategy for ${botName}`}
          className="strategy-button strategy-button--stop"
          disabled={!enabled || mutation.isPending}
          onClick={() => mutation.mutate(false)}
          type="button"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16">
            <rect x="3" y="3" width="10" height="10" rx="1.5" fill="currentColor" />
          </svg>
          <span>Stop</span>
        </button>
      </div>
      {allocationPendingRestart && (
        <p className="strategy-controls__error" role="status">Restart the bot to apply its configuration before Play.</p>
      )}
      {operationContext === 'spot' &&
        <p className="strategy-controls__error" role="status">Spot order execution is not implemented yet.</p>}
      {mutation.isError && (
        <p className="strategy-controls__error" role="alert">
          Command failed: {mutation.error.message}
        </p>
      )}
    </div>
  )
}

export default StrategyControls
