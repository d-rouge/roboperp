import { useState, type FormEvent } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { BotConfiguration, BotSettings, StrategyDefinition } from './bot.types'
import { parameterCandidate, parameterFields, parameterInputValue, saveStrategyParameters,
  strategyMetadataProblem, type ParameterField } from './strategy-parameters'

function ParameterEditor({ botName, settings, strategy, field, onClose, onSaved, disabled }: {
  botName: string; settings: BotSettings; strategy: StrategyDefinition; field: ParameterField;
  onClose: () => void; onSaved: () => void; disabled: boolean;
}) {
  const [opening] = useState(() => ({ settings, strategy }))
  const [input, setInput] = useState(() => parameterInputValue(field, settings.strategyParameters ?? {}))
  const queryClient = useQueryClient()
  const validation = parameterCandidate(opening.strategy.parameters!, opening.settings, field, input)
  const mutation = useMutation({
    mutationFn: () => {
      if (!validation.ok) throw new Error('Correct the parameter errors before saving.')
      return saveStrategyParameters(botName, opening.settings, opening.strategy, validation.value)
    },
    onSuccess: async (configuration) => {
      queryClient.setQueryData(['controller', 'bot-configuration', botName], configuration)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['controller', 'bot-configuration', botName] }),
        queryClient.invalidateQueries({ queryKey: ['controller', 'bots'] }),
      ])
      onSaved()
    },
  })
  const changedMetadata = strategy.id !== opening.strategy.id ||
    strategy.descriptorHash !== opening.strategy.descriptorHash ||
    strategy.implementationVersion !== opening.strategy.implementationVersion ||
    strategy.packageVersion !== opening.strategy.packageVersion ||
    strategy.parameterSchemaVersion !== opening.strategy.parameterSchemaVersion ||
    strategy.stateSchemaVersion !== opening.strategy.stateSchemaVersion ||
    JSON.stringify(settings) !== JSON.stringify(opening.settings)
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (validation.ok && !changedMetadata && !disabled) mutation.mutate()
  }
  return (
    <form className="inline-setting-editor" aria-label={`Edit ${field.title}`} onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !mutation.isPending) { event.preventDefault(); onClose() }
      }}>
      <label className="settings-editor__field">
        <span>{field.title}{field.unit ? ` (${field.unit})` : ''}</span>
        {field.enum ? (
          <select autoFocus value={String(input)} disabled={mutation.isPending || disabled}
            onChange={(event) => { setInput(event.currentTarget.value); mutation.reset() }}>
            <option value="" disabled>Select a value</option>
            {field.enum.map((value) => <option key={String(value)} value={String(value)}>{String(value)}</option>)}
          </select>
        ) : field.type === 'boolean' ? (
          <input autoFocus type="checkbox" checked={input === true} disabled={mutation.isPending || disabled}
            onChange={(event) => { setInput(event.currentTarget.checked); mutation.reset() }} />
        ) : (
          <input autoFocus type={field.type === 'string' ? 'text' : 'number'} value={String(input)}
            min={field.minimum} max={field.maximum} step={field.type === 'integer' ? 1 : 'any'}
            disabled={mutation.isPending || disabled}
            onChange={(event) => { setInput(event.currentTarget.value); mutation.reset() }} />
        )}
      </label>
      {field.default !== undefined && <small>Default: {String(field.default)}{field.unit ? ` ${field.unit}` : ''}</small>}
      {!validation.ok && <ul className="error" role="alert">{validation.issues.map((issue, index) =>
        <li key={`${issue.path}-${index}`}>{issue.path || '/'}: {issue.message}</li>)}</ul>}
      {changedMetadata && <p className="error" role="alert">Settings or strategy metadata changed. Refresh and reopen this value to revalidate.</p>}
      {mutation.isError && <p className="error" role="alert">{mutation.error.message}</p>}
      <div className="settings-editor__actions">
        <button type="button" disabled={mutation.isPending} onClick={onClose}>Cancel</button>
        <button type="submit" disabled={mutation.isPending || !validation.ok || changedMetadata || disabled}>
          {mutation.isPending ? 'Saving...' : 'Save'}
        </button>
      </div>
    </form>
  )
}

export default function StrategyParameterSettings({ configuration, editing, onEdit, onClose, onSaved, disabled }: {
  configuration: BotConfiguration; editing: string | null; onEdit: (field: string) => void;
  onClose: () => void; onSaved: () => void; disabled: boolean;
}) {
  const settings = configuration.settings!
  const strategy = configuration.availableStrategies.find((entry) => entry.id === settings.strategyId)
  const problem = strategyMetadataProblem(strategy, settings)
  if (problem || !strategy?.parameters) return <p className="bot-description__warning" role="alert">{problem}</p>
  const fields = parameterFields(strategy.parameters)
  const hashMismatch = settings.strategyDescriptorHash !== undefined &&
    settings.strategyDescriptorHash !== strategy.descriptorHash
  return (
    <>
      <p className="settings-note">
        Desired parameters · package {strategy.packageVersion} · implementation {strategy.implementationVersion}
        {' · '}parameter schema {strategy.parameterSchemaVersion} · state schema {strategy.stateSchemaVersion}
      </p>
      {hashMismatch && <p className="bot-description__warning" role="alert">
        Saved descriptor differs from the installed strategy. Refresh this page, reopen a value and explicitly
        revalidate all parameters by saving before initialization.
      </p>}
      {strategy.compatibility?.issues.map((issue, index) =>
        <p key={`${issue.path}-${index}`} className="bot-description__warning">{issue.path}: {issue.message}</p>)}
      <dl>{fields.map((field) => {
        const value = parameterInputValue(field, settings.strategyParameters ?? {})
        const usingDefault = !Object.hasOwn(settings.strategyParameters ?? {}, field.name)
        return (
          <div className={`setting-row${editing === field.name ? ' setting-row--editing' : ''}`} key={field.name}>
            <dt>{field.title}<small>{field.description}</small></dt>
            <dd>{editing === field.name ? (
              <ParameterEditor botName={configuration.name} settings={settings} strategy={strategy} field={field}
                disabled={configuration.strategyEnabled || configuration.operationContext === 'spot'}
                onClose={onClose} onSaved={onSaved} />
            ) : (
              <button type="button" className="setting-value-button" aria-label={`Edit ${field.title}`}
                disabled={disabled || editing !== null || configuration.strategyEnabled || configuration.operationContext === 'spot'}
                onClick={() => onEdit(field.name)}>
                {typeof value === 'boolean' ? value ? 'Enabled' : 'Disabled' : value || 'Not set'}
                {field.unit ? ` ${field.unit}` : ''}{usingDefault && field.default !== undefined ? ' (default)' : ''}
              </button>
            )}</dd>
          </div>
        )
      })}</dl>
    </>
  )
}
