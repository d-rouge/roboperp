import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { getMarkets, selectMarket } from './market-selection'

interface MarketPickerProps {
  botName: string;
  market: string;
  kind: 'spot' | 'perpetual';
  enabled: boolean;
  onClose: () => void;
  onSaved: () => void;
}

export default function MarketPicker({ botName, market, kind, enabled, onClose, onSaved }: MarketPickerProps) {
  const [search, setSearch] = useState('')
  const [selection, setSelection] = useState(market)
  const client = useQueryClient()
  const catalog = useQuery({
    queryKey: ['controller', 'markets', botName, kind],
    queryFn: () => getMarkets(botName),
    staleTime: 0,
    retry: false,
  })
  const mutation = useMutation({
    mutationFn: () => selectMarket(botName, selection, kind),
    onSuccess: async (configuration) => {
      client.setQueryData(['controller', 'bot-configuration', botName], configuration)
      await Promise.all([
        client.invalidateQueries({ queryKey: ['controller', 'market-account', botName] }),
        client.invalidateQueries({ queryKey: ['controller', 'bots'] }),
      ])
      onSaved()
    },
  })
  const contextMatches = catalog.data?.kind === kind
  const markets = contextMatches ? catalog.data?.markets ?? [] : []
  const filtered = markets.filter((entry) => entry.symbol.toLowerCase().includes(search.trim().toLowerCase()))
  const selected = markets.find((entry) => entry.market === selection)
  const selectionVisible = selected !== undefined && filtered.includes(selected)
  const marketChanged = selection !== market

  return (
    <section className="market-picker" aria-label="Choose market">
      <h3>Choose market</h3>
      {catalog.isPending ? <p role="status">Loading available markets...</p> : catalog.isError ? (
        <div role="alert">
          <p className="error">{catalog.error.message}</p>
          <button type="button" onClick={() => void catalog.refetch()}>Retry market list</button>
        </div>
      ) : !contextMatches ? <p role="alert">Operation context changed. Close and reopen the market picker.</p> : (
        <>
          <label className="settings-editor__field">
            <span>Search markets</span>
            <input autoFocus type="search" value={search} onChange={(event) => setSearch(event.currentTarget.value)} />
          </label>
          <p role="status">{filtered.length} {filtered.length === 1 ? 'market' : 'markets'} available</p>
          <label className="settings-editor__field">
            <span>Available markets</span>
            <select size={7} value={selectionVisible ? selection : ''} disabled={mutation.isPending}
              onChange={(event) => setSelection(event.currentTarget.value)}>
              {!selectionVisible && <option value="" disabled>Select a market</option>}
              {filtered.map((entry) => (
                <option key={entry.market} value={entry.market}>
                  {entry.symbol} {entry.kind}{entry.isCanonical ? '' : ' (noncanonical)'}
                </option>
              ))}
            </select>
          </label>
          {!selected?.isCanonical && selected &&
            <p className="settings-editor__warning">Noncanonical spot listing; its price may not represent the broader market.</p>}
        </>
      )}
      {enabled && marketChanged && <p role="alert">Stop the strategy before changing markets.</p>}
      {mutation.isError && <p role="alert" className="error">{mutation.error.message}</p>}
      <div className="settings-editor__actions">
        <button type="button" disabled={mutation.isPending} onClick={onClose}>Cancel</button>
        <button type="button"
          disabled={(enabled && marketChanged) || !selectionVisible ||
            mutation.isPending || catalog.isError}
          onClick={() => { if (marketChanged) mutation.mutate(); else onClose() }}>
          {mutation.isPending ? 'Saving...' : 'Use selected market'}
        </button>
      </div>
    </section>
  )
}
