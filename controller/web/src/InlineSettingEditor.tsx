import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import type { BotSettings, StrategyDefinition } from './bot.types'
import { saveSetting, settingInputValue, settingNumberInput, type SettingId } from './settings-fields'

interface InlineSettingEditorProps {
  botName: string;
  field: SettingId;
  label: string;
  settings: BotSettings;
  availableStrategies: StrategyDefinition[];
  onClose: () => void;
  onSaved: () => void;
}

export default function InlineSettingEditor({
  botName, field, label, settings, availableStrategies, onClose, onSaved,
}: InlineSettingEditorProps) {
  const [original] = useState(settings)
  const [input, setInput] = useState(() => settingInputValue(settings, field))
  const queryClient = useQueryClient()
  const numberInput = settingNumberInput(field)
  const mutation = useMutation({
    mutationFn: () => saveSetting(botName, original, field, input),
    onSuccess: async (configuration) => {
      queryClient.setQueryData(['controller', 'bot-configuration', botName], configuration)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['controller', 'bot-configuration', botName] }),
        queryClient.invalidateQueries({ queryKey: ['controller', 'market-account', botName] }),
        queryClient.invalidateQueries({ queryKey: ['controller', 'bots'] }),
      ])
      onSaved()
    },
  })

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (input === settingInputValue(original, field)) onClose()
    else mutation.mutate()
  }

  return (
    <form className="inline-setting-editor" aria-label={`Edit ${label}`} onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !mutation.isPending) { event.preventDefault(); onClose() }
      }}>
      <label className="settings-editor__field">
        <span>{label}{numberInput ? ` (${numberInput.unit})` : ''}</span>
        {numberInput ? (
          <input autoFocus type="number" required min={numberInput.min} max={numberInput.max}
            step={numberInput.step} value={input} disabled={mutation.isPending}
            onChange={(event) => { setInput(event.currentTarget.value); mutation.reset() }} />
        ) : (
          <select autoFocus value={input} disabled={mutation.isPending}
            onChange={(event) => { setInput(event.currentTarget.value); mutation.reset() }}>
            {field === 'executionMode' ? (
              <><option value="paper">Paper (simulated fills)</option>
                <option value="exchange">Exchange (real orders)</option></>
            ) : field === 'strategyId' ? availableStrategies.map((strategy) => (
              <option key={strategy.id} value={strategy.id}
                disabled={!strategy.operationContexts.includes(settings.operationContext) || strategy.compatibility?.compatible === false}>
                {strategy.label}{strategy.compatibility?.compatible === false
                  ? ` — ${strategy.compatibility.issues.map((issue) => issue.message).join('; ')}` : ''}
              </option>
            )) : (
              <><option value="true">Enabled</option><option value="false">Disabled</option></>
            )}
          </select>
        )}
      </label>
      {mutation.isError && <p className="error" role="alert">{mutation.error.message}</p>}
      <div className="settings-editor__actions">
        <button type="button" disabled={mutation.isPending} onClick={onClose}>Cancel</button>
        <button type="submit" disabled={mutation.isPending}>{mutation.isPending ? 'Saving...' : 'Save'}</button>
      </div>
    </form>
  )
}
