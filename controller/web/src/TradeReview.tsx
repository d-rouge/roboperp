import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { currency } from './market-context'
import {
  getLogs, getTradeDetail, getTrades, logMessage,
  type OpenTrade, type TradeCandle, type TradeDetail, type TradeSummary,
} from './trades'

function formatTime(timestamp: number): string {
  return new Date(timestamp).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
}

function candleText(candle: TradeCandle | null | undefined): string {
  if (!candle) return 'Unavailable'
  return `O ${candle.open} H ${candle.high} L ${candle.low} C ${candle.close}`
}

export default function TradeReview({ botName }: { botName: string }) {
  const trades = useQuery({
    queryKey: ['controller', 'trades', botName],
    queryFn: () => getTrades(botName, 5),
    refetchInterval: 60_000,
    retry: false,
  })
  return (
    <section className="settings-card trade-review" aria-labelledby="trade-review-title">
      <h2 id="trade-review-title">Trade review</h2>
      {trades.isPending ? (
        <p className="settings-note">Loading trades...</p>
      ) : trades.isError ? (
        <p className="settings-note error">Trades unavailable: {trades.error.message}</p>
      ) : (
        <>
          {trades.data.openTrade && (
            <OpenTradeRow botName={botName} trade={trades.data.openTrade} />
          )}
          {trades.data.trades.length === 0 ? (
            <p className="settings-note">
              {trades.data.openTrade ? 'No closed trades yet.' : 'No trades yet.'}
            </p>
          ) : (
            <ul className="trade-review__list">
              {trades.data.trades.map((trade) => (
                <TradeRow key={trade.tradeId} botName={botName} trade={trade} />
              ))}
            </ul>
          )}
        </>
      )}
      <details className="trade-review__logs">
        <summary>Recent operational logs</summary>
        <RecentLogs botName={botName} />
      </details>
    </section>
  )
}

/** An open journal position is not a completed trade, so it is listed separately. */
function OpenTradeRow({ botName, trade }: { botName: string; trade: OpenTrade }) {
  const detail = useQuery({
    queryKey: ['controller', 'trade', botName, trade.tradeId],
    queryFn: () => getTradeDetail(botName, trade.tradeId),
    retry: false,
  })
  return (
    <div className="trade-review__open">
      <p className="settings-note">
        Open trade · {trade.direction} {trade.market} since {formatTime(trade.timestamp)} ·
        entry {trade.price} × {trade.quantity} · stop {trade.stop} / target {trade.target}
      </p>
      {detail.isPending ? (
        <p className="settings-note">Loading open trade...</p>
      ) : detail.isError ? (
        <p className="settings-note error">Open trade unavailable: {detail.error.message}</p>
      ) : (
        <TradeDetailView detail={detail.data} />
      )}
    </div>
  )
}

function TradeRow({ botName, trade }: { botName: string; trade: TradeSummary }) {
  const [open, setOpen] = useState(false)
  const detail = useQuery({
    queryKey: ['controller', 'trade', botName, trade.tradeId],
    queryFn: () => getTradeDetail(botName, trade.tradeId),
    enabled: open,
    retry: false,
  })
  return (
    <li>
      <button type="button" className="setting-value-button" aria-expanded={open}
        onClick={() => setOpen((value) => !value)}>
        {formatTime(trade.timestamp)} · {trade.direction} · {trade.reason} ·{' '}
        {currency(trade.realizedPnl)} · funding {currency(trade.funding)}
      </button>
      {open && (detail.isPending ? (
        <p className="settings-note">Loading trade...</p>
      ) : detail.isError ? (
        <p className="settings-note error">Trade unavailable: {detail.error.message}</p>
      ) : (
        <TradeDetailView detail={detail.data} />
      ))}
    </li>
  )
}

function TradeDetailView({ detail }: { detail: TradeDetail }) {
  const entry = detail.events.find((event) => event.type === 'OPEN')
  const exit = detail.events.find((event) => event.type === 'CLOSE')
  const reductions = detail.events.filter((event) => event.type === 'REDUCE')
  return (
    <div className="trade-review__detail">
      {entry && (
        <dl>
          <div className="setting-row"><dt>Entry</dt>
            <dd>{formatTime(entry.timestamp)} at {entry.price} × {entry.quantity}</dd></div>
          <div className="setting-row"><dt>Entry fee</dt><dd>{currency(entry.fee)}</dd></div>
          <div className="setting-row"><dt>Quote</dt>
            <dd>bid {entry.bid} / ask {entry.ask} · spread {entry.spread} · slippage {entry.slippage}</dd></div>
          <div className="setting-row"><dt>Stop / target</dt><dd>{entry.stop} / {entry.target}</dd></div>
          <div className="setting-row"><dt>Signal candle</dt>
            <dd>{candleText(entry.context?.entryCandles?.at(-1))}</dd></div>
          <div className="setting-row"><dt>Indicators</dt>
            <dd>EMA trend {entry.indicators?.trendFastEma}/{entry.indicators?.trendSlowEma} ·
              entry EMA {entry.indicators?.signalEma} · ATR {entry.indicators?.atr}</dd></div>
        </dl>
      )}
      {exit && (
        <dl>
          <div className="setting-row"><dt>Exit</dt>
            <dd>{formatTime(exit.timestamp)} at {exit.price} · {exit.reason}</dd></div>
          <div className="setting-row"><dt>Exit fee</dt><dd>{currency(exit.fee)}</dd></div>
          <div className="setting-row"><dt>Exit candle</dt><dd>{candleText(exit.exitCandle)}</dd></div>
          <div className="setting-row"><dt>Funding</dt><dd>{currency(exit.funding ?? 0)}</dd></div>
          <div className="setting-row"><dt>Realized P&amp;L</dt><dd>{currency(exit.realizedPnl ?? 0)}</dd></div>
        </dl>
      )}
      {reductions.length > 0 && (
        <div className="setting-subgroup">
          <h3>Partial exits</h3>
          <ul className="trade-review__charges">
            {reductions.map((reduce) => (
              <li key={`${reduce.timestamp}-${reduce.quantity}`}>
                {formatTime(reduce.timestamp)} · {reduce.reason} · {reduce.quantity} at {reduce.price}
                {' · '}{currency(reduce.realizedPnl ?? 0)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {(exit?.fundingCharges?.length ?? 0) > 0 && (
        <div className="setting-subgroup">
          <h3>Funding charges</h3>
          <ul className="trade-review__charges">
            {exit?.fundingCharges?.map((charge) => (
              <li key={charge.timestamp}>{formatTime(charge.timestamp)} · {currency(charge.amount)}</li>
            ))}
          </ul>
        </div>
      )}
      {detail.logs.length > 0 && (
        <div className="setting-subgroup">
          <h3>Logs around the trade</h3>
          <ul className="trade-review__charges">
            {detail.logs.map((log, index) => {
              const message = logMessage(log)
              return (
                <li key={`${log.timestamp}-${index}`}>
                  {formatTime(Date.parse(log.timestamp))} · {log.level} · {log.event}
                  {message ? ` · ${message}` : ''}
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </div>
  )
}

function RecentLogs({ botName }: { botName: string }) {
  const logs = useQuery({
    queryKey: ['controller', 'logs', botName],
    queryFn: () => getLogs(botName, 20),
    retry: false,
  })
  if (logs.isPending) return <p className="settings-note">Loading logs...</p>
  if (logs.isError) return <p className="settings-note error">Logs unavailable: {logs.error.message}</p>
  if (logs.data.logs.length === 0) return <p className="settings-note">No operational logs yet.</p>
  return (
    <ul className="trade-review__charges">
      {logs.data.logs.map((log, index) => {
        const message = logMessage(log)
        return (
          <li key={`${log.timestamp}-${index}`}>
            {formatTime(Date.parse(log.timestamp))} · {log.level} · {log.event}
            {message ? ` · ${message}` : ''}
          </li>
        )
      })}
    </ul>
  )
}
