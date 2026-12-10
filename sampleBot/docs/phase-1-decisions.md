# Phase 1 decisions: BTC demo bot

> Historical document. This is the English version of the original phase 1
> plan, which described a local paper-trading prototype that sent no orders.
> The current implementation has moved past it: the bot now runs exchange
> orders on the network selected by `HYPERLIQUID_NETWORK`, covered by
> [`../README.md`](../README.md). The strategy rules, risk limits, and journal
> requirements below still describe how the project thinks about the problem.

## Goal and initial decisions

Build a bot in Node.js and NestJS that observes the BTC market through the
Hyperliquid API, simulates operations **locally**, and stores every operation in
MongoDB so the trading journal can be analyzed. In that first phase the bot sent
**no orders**, used no real funds, and did not use the testnet: testnet
integration was a later step. Exchange URLs and API details were to be defined
when the Hyperliquid adapter was implemented.

| Aspect | Initial decision |
| --- | --- |
| Virtual capital | 10,000 USD |
| Desired frequency | Roughly 3-4 completed trades per day, when signals exist |
| Guaranteed minimum | None; the bot never forces a position |
| Backtesting | Not planned; functional tests and forward observation instead |
| Market | BTC perpetual, an assumption to confirm before integration |
| Timeframes | 15 minutes for the trend, 5 minutes for entry signals |
| Schedule | 24/7 market; aggregation and daily limits in UTC |

A *completed trade* covers both the opening and the closing of a position; the
journal records one row/event per executed operation. The proposed strategy is a
simple, verifiable baseline: it is **not proven optimal for BTC and guarantees
neither profit nor 3-4 trades per day**. Skipping backtests was a scope choice,
not a validation of performance.

## Demo strategy

A pullback entry in the direction of the trend. Parameters are configurable; the
values below were starting values to observe behavior, not optimized settings:

1. Use **closed candles** only. On the 15-minute timeframe, EMA(20) above
   EMA(50) means a long trend; EMA(20) below EMA(50) means a short trend. On a
   tie, or when indicators are not ready, no trade is opened.
2. On the 5-minute timeframe compute EMA(20) and ATR(14). For a long, the
   previous candle must have touched or crossed EMA(20); the current candle must
   close above EMA(20) and above the previous high. Invert the conditions for a
   short (close below the EMA and below the previous low).
3. The initial stop sits 1.2 x ATR(14) away from the simulated entry price; the
   take-profit is 1.5 times the stop distance (*1.5R*). The actual entry price
   determines position size and levels. Stop and target are evaluated against
   prices in sequence, never by arbitrarily reordering events inside a candle.
4. At most one open position at a time, at most four new trades per day, and a
   two-candle (5-minute) pause after a close. Maximum risk of 0.25% of virtual
   capital per trade and a maximum realized daily loss of 1%; once the limit is
   reached no new trades are opened. No leverage in the first version: notional
   capped at the available virtual capital. Fees and spread/slippage are part of
   sizing and P&L.

These constraints can push frequency below the target: the metrics to watch are
both the number of signals and the number of trades actually completed, with
explicit exclusion reasons. Filters are never loosened automatically to hit a
trade quota.

## Prices, EMAs, and restarts

Keeping every price in MongoDB is unnecessary to compute an EMA. At startup the
bot requests enough closed historical candles from Hyperliquid to initialize the
indicators (about 150-250 fifteen-minute candles for EMA(50) and at least 100
five-minute candles for EMA(20) and ATR(14)). Indicators are computed in
chronological order and then updated on every new closed candle. On restart the
bot reloads the required candles and rebuilds position state from the journal. If
the requested history is unavailable, has gaps, or is stale, the bot waits
without opening positions.

The journal stores the timestamp and the candle and indicator values that
produced each executed signal. Full candle archiving would be a separate feature,
added only if a complete market audit is needed; the journal alone is not a
complete price history.

Exits and simulated costs use up-to-date bid/ask quotes when available; the
adapter must verify which data Hyperliquid exposes. The engine must never report
a trade as executed at a price that was not observed. Missing, stale, or
discontinuous data suspends new entries and is reported explicitly.

## NestJS components

- **Configuration:** capital, market, timeframes, strategy parameters, risk
  limits, fees/slippage, and the MongoDB connection; startup validation and
  secrets kept out of code.
- **Hyperliquid market-data adapter:** candle and quote retrieval, timestamp
  normalization, completeness and freshness checks, timeout and rate-limit
  handling. URLs and contract defined in this phase.
- **Indicators and strategy:** deterministic updates on closed candles, signals
  carrying a unique identifier per candle and direction.
- **Risk manager:** sizing, available capital, stop/target, daily limits,
  cooldown, and duplicate-signal blocking.
- **Paper execution:** simulated entries and exits with an explicit spread,
  slippage, and fee model; a separate interface for a future testnet
  implementation, with no accidental switch to real orders.
- **MongoDB journal:** record of execution events and position reconstruction,
  with unique indexes for idempotency.
- **Observability:** structured logs, bot status, and read-only endpoints for
  health, trades, demo performance, and rejected signals.

## Trading journal and reliability

Every simulated opening and closing produces an immutable event with at least:
event and trade ID, operation type, market, direction, UTC timestamp, signal
candle ID, simulated price/quantity, spread/slippage, fees, resulting capital and
position, stop/target, indicators used, reason for the operation, and realized
P&L where applicable. Partial fills, if introduced, each get their own event.
Unique indexes prevent duplicates after retries or restarts; events let the
number of operations be distinguished from the number of completed trades.

Journal writes and simulated-state updates must stay consistent: an operation is
never reported as executed unless it is persisted. When MongoDB is unavailable
the bot enters an error state, suspends simulation, and reports the problem; on
recovery it reloads positions and quotes before resuming. Executions are never
invented for an interval without data. Since this is paper trading, the pause
creates no exchange exposure, but it must still be visible as an interruption in
the metrics.

## Work phases and completion criteria

1. **Scaffold:** create the NestJS app, validated configuration, and local
   startup with MongoDB; no trading credentials.
2. **Market:** implement the adapter and initial candle loading; verify format,
   frequency, refresh, and quote availability against the real APIs.
3. **Signals and risk:** implement EMA, ATR, entry conditions, sizing, exits, and
   limits; unit tests with synthetic data for trends, gaps, incomplete candles,
   cooldown, and maximum loss. These tests are not historical backtesting.
4. **Simulation and journal:** implement paper operations and idempotent
   persistence; tests for open/close, restart with an open position, duplicates,
   and MongoDB unavailability.
5. **Observability:** expose status, journal, and the daily count of completed
   trades; record why a signal did not become an operation.
6. **Demo execution:** run the bot forward, checking that no order is sent, that
   every operation is journaled, that P&L and limits add up, and that observed
   frequency is reported without being forced.
7. **Next step, outside this phase:** add a testnet execution adapter with
   separate configuration and credentials, explicit environment checks, and
   order reconciliation.

Before implementing the adapter, confirm the exact instrument (BTC perpetual
rather than spot) and verify history, bid/ask, and request limits on the
Hyperliquid APIs. The remaining choices above can serve as the baseline for the
first local version.
