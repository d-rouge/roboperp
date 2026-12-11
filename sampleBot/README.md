# SampleBot

NestJS Hyperliquid native USDC perpetual strategy, defaulting to BTC, based on the
[implementation plan](./PIANO_IMPLEMENTAZIONE.md).
The configured Hyperliquid network selects where IOC entries and native
stop-loss/take-profit orders are sent. Play starts exchange execution and Stop
prevents new entries while existing positions remain protected and reconciled.
Execution starts paused after every bot restart. Trading requires a configured
API-agent key held only by the bot process. The dashboard displays current
exchange market/account data while its configuration page is open.

## Desired configuration and initialization simulation

The installed strategy catalog is available at
`GET /bots/:name/strategy/catalog` on the bot API (port `3000` by default).
It also appears in the shared bot record as `availableStrategies`, with the
JSON Schema parameter descriptor, descriptor hash, package/implementation/schema
versions, and explicit compatibility issues. `capabilities` contains the
venue-verified instrument, exchange execution model, permitted directions, supported
candle streams, funding support, strategy-exit support, and protection support.
An unverified or incompatible instrument stays visible but cannot open entries.

Saved desired `settings.strategyParameters` uses the canonical six fields
`fastPeriod`, `slowPeriod`, `signalPeriod`, `atrPeriod`, `trendTimeframe: "15m"`,
and `entryTimeframe: "5m"`, alongside `settings.strategyDescriptorHash`.
Startup explicitly migrates legacy four-field `settings.strategy` records.
That legacy object remains a matching mirror for the strategy adapter.
Unknown IDs, stale descriptor hashes, invalid parameters, and mismatched mirrors
fail startup rather than silently reverting to defaults. The startup snapshot
`activeStrategyConfiguration` is separate from editable desired settings.

With the strategy stopped, call
`POST /bots/:name/strategy/initialization` with **no request body**. The handler
accepts only this process's configured bot identity and reads desired settings
freshly from MongoDB. It verifies the installed descriptor and the current
network/market metadata, reads authoritative execution-journal state, and loads
the required closed history through the shared cache, filling missing ranges
and refreshing recent candles from Hyperliquid. An open position blocks this
simulation; it never assumes that a nonempty journal is flat.

The reproducibility baseline remains **200 trend candles at 15m and 120 entry
candles at 5m**, with the library's SMA EMA seed and Wilder ATR seed. The
experimental 400/210 profile is not used. Histories must be ordered, gap-free,
valid OHLC, and current at the explicit post-fetch cutoff. Exchange inclusive
close timestamps become exclusive timestamps; observation timestamps reflect
the actual fetch completion, never a fabricated historical observation.
Missing, stale, malformed, or gappy histories are blocked, not filled.

The bounded JSON response and latest `strategyInitialization` record contain
`botName`, `mode: "simulation"`, `status` (`ready`, `warming_up`, or `blocked`),
`strategyId`, parameter/descriptor hashes, `settingsHash` (SHA-256 of recursively
key-sorted JSON for the entire original desired settings), `network`, `market`, `asOf`,
`completedAt`, requirements, per-stream counts/bounds, optional candidate
`state`/`issues`/`missing`, `nextEligibleCloseTime`, and `ordersSubmitted: 0`.
Times are epoch milliseconds. A simulation `ready` result is **not active
readiness**, an activated state, or a durable checkpoint. No orders, trades,
or journal mutations are produced. Results cannot overwrite a changed
desired configuration, restarted process record, or resumed strategy.
Snapshot-guarded migration and report writes use the raw MongoDB collection
API: Mongoose's embedded-document casting can reorder legacy BSON keys and
make an unchanged settings snapshot fail equality. These writes preserve the
original snapshot filter and never replace unrelated settings.
Controllers should proxy only their fixed configured bot API URL, not a
user-supplied bot URL.

## Shared candle cache

Closed Hyperliquid candles are persisted in the regular MongoDB
`market_candles` collection. Live entry evaluation, read-only monitoring,
initialization simulations, and `market:check` use the same cache-first history
provider. Instruments are isolated by venue, network, product, and canonical
exchange identifier, with timeframe and price source forming the stream key.
A unique index additionally includes candle open time. No collection per
instrument or separate time-series database is required.

Each request reads the exact closed window, downloads missing contiguous ranges,
and re-fetches the latest two closed candles to detect exchange revisions.
Monitor resyncs explicitly refresh the full window, preserving recovery after
a detected revision or processing gap.
Only validated, ordered, gap-free windows are returned. Source observation
timestamps and content revisions are preserved when older candles are read from
the cache; a cache read is not a new exchange observation. Concurrent downloads
cannot replace a candle with an observation from an earlier-started request.
Quotes remain live and retain their existing freshness checks.

The shared `market_data_consumers` collection holds renewable five-minute leases.
Active process requirements are renewed every minute, including while paused;
simulation requests create bounded leases for their desired configuration.
History requirements come from the strategy's declared minimum/warmup bars.
The qualified 200/120 baseline remains unchanged. Read-only spot history keeps
that baseline and never enables spot execution.

Retention is `(requiredBars + max(2, ceil(requiredBars * 0.1))) * timeframe`
plus a one-hour grace period, measured from each candle's exclusive close time.
Baseline retention is **56 hours for 15m** and **12 hours for 5m**. The largest
live consumer requirement wins, and larger requirements extend existing candle
expiration before reading/backfilling a larger window. Existing longer
expirations are never shortened; expired consumer leases stop influencing new
extensions. Both collections have `expiresAt` BSON Date TTL indexes with
`expireAfterSeconds: 0`. Cleanup is asynchronous, so reads explicitly exclude
logically expired candles.
Lease renewal does not revive already expired candles; those must be downloaded
again if requested.

Cache/index/database errors block history-dependent evaluations or simulation
readiness; there is no silent exchange-only fallback. Lease-renewal errors are
logged and retried on the next renewal; each history request must successfully
renew its own lease. Existing position reconciliation does not require candles.
Simulation cache writes do not activate candidate state or mutate the execution
journal. This rolling cache is not an audit or backtesting archive.

Run `npm test` for unit coverage and
`npm run build && node --test test/candle-cache.integration.mjs` for the real
MongoDB cache/index/lease integration test. The latter requires MongoDB at
`127.0.0.1:27017` and creates/removes only its own uniquely named test database.

## Safety, portfolio guard and paper model

The safety core, account-wide limits and the paper simulator are documented so
an operator can reconstruct why an entry was allowed or blocked:

- [Risk controls](./docs/risk-controls.md) — per-bot limits, the account-wide
  Hyperliquid clearinghouse guard, its Mongo mutex/reservations, daily baseline,
  blocking reasons and `/status.portfolio`.
- [Paper execution model](./docs/paper-model.md) — book-walked entries,
  stop-first trade-OHLC triggers, exit slippage, partial exits/`REDUCE`,
  provenance and unavailable-history behavior.
- [Runbooks](./docs/runbooks.md) — database/venue outages, unprotected or
  diverged positions, partial fills, forced flatten, credentials, ownership,
  alert escalation.
- [Deployment checklist](./docs/deployment-checklist.md) — repository gates,
  infrastructure validation, testnet gate, mainnet canary.

New account-wide settings (exchange mode only; `0`/`1` disables the individual
guard):

| Variable | Default | Purpose |
| --- | --- | --- |
| `MAX_ACCOUNT_NOTIONAL_USD` | `0` | Aggregate notional across bots/account. |
| `MAX_MARGIN_UTILIZATION` | `1` | Aggregate margin use relative to account value. |
| `MAX_ACCOUNT_OPEN_POSITIONS` | `0` | Simultaneous venue positions. |
| `MAX_ACCOUNT_DAILY_LOSS` | `0` | UTC-day equity loss, including unrealized P&L. |
| `ACCOUNT_RISK_LOCK_MS` | `5000` | Account-wide pre-entry mutex. |
| `ACCOUNT_RISK_RESERVATION_TTL_MS` | `120000` | In-flight reservation backstop. |
| `PAPER_EXIT_SLIPPAGE_BPS` | `SLIPPAGE_BPS` | Paper protective-exit gap/slippage. |
| `PAPER_PARTIAL_EXIT_RATIO` | `1` | First paper trigger fills this fraction. |

The guard reads the real account (`clearinghouseState`) and fails closed when
the venue cannot be read. `GET /status` includes `portfolio` (last decision) and
`marketMonitor` (read-only freshness). `MarketMonitorService` is started when
`MARKET_MONITOR_ENABLED=true`; it never sends orders or authorizes entries.



Requires Node.js >= 22.12, npm, and a MongoDB instance (Docker Compose is
provided). From `sampleBot/`, install the root npm workspace before starting
the bot:

```sh
cd ..
npm ci
cd sampleBot
```

The checked-in [.env.example](./.env.example) selects **testnet**.
It contains public addresses only. Never put an agent private key in a tracked
file or pass it on the command line.

```sh
cp .env.example .env
docker compose up -d mongo
npm run start:dev
```

If MongoDB is already running at `127.0.0.1:27017`, skip the Compose command.
The server does not start without MongoDB. `@nestjs/config` loads `.env` from
the bot's working directory at startup (and for `market:check` and
`testnet:check`). Its dotenv loader uses process-environment values in
preference to values in `.env`, so deployment secrets can override the file.
`.env` and `.env.*` are already excluded in [.gitignore](./.gitignore), apart
from the public template `.env.example`. The
`MONGODB_URI`, `PORT`, `HOST`, bot names, `MARKET`, `PAPER_CAPITAL_USD`, network,
public addresses, and strategy/risk parameters are validated at startup. `HOST`
defaults to `127.0.0.1`; the container image sets `0.0.0.0` and relies on the
private Docker network, because the bot HTTP API has no authentication and must
never be published. The agent private key
is not needed for market observation, but is required to start order execution. To run the signed connectivity check,
set `HYPERLIQUID_AGENT_PRIVATE_KEY=0x...` in your local, ignored `.env` file
(uncomment the template line), or provide the variable in the process
environment at deploy time. Never put it in `.env.example`, a tracked file,
the Docker image, or a log. Execution records are isolated by bot name and
network in the shared journal.

`HYPERLIQUID_NETWORK` is `mainnet` by default if unset, preserving existing
deployments. With `testnet`, the Info client reads
`https://api.hyperliquid-testnet.xyz/info`; with `mainnet`, it reads
`https://api.hyperliquid.xyz/info`. Testnet requires the full public
`HYPERLIQUID_ACCOUNT_ADDRESS` and authorized
`HYPERLIQUID_AGENT_ADDRESS` (not the agent's address for account info). For
mainnet execution, configure the main account and its authorized API-agent
address in the same way. The configured network selects both market-data and
exchange-order endpoints; use testnet first and verify all credentials before
choosing mainnet.

## Verify testnet access

Run `npm run market:check` to verify the saved selected market's metadata, 200 closed 15-minute
candles, 120 closed 5-minute candles, and the best bid/ask on the selected
network. In spot context it observes the selected USDC pair instead of a
perpetual. This command requires MongoDB but **not** the private key. It uses
normal startup registration (including the paused-on-start reset), so run it
only when no other process is executing this bot.

To confirm that the authorized agent key matches its public address and can
sign on testnet, add it to your ignored `.env` (or supply it using your
deployment secret manager), then run:

```sh
npm run testnet:check
```

This check does **not** connect to MongoDB. It queries the testnet
`clearinghouseState` for the main account and submits one signed `noop` action
with the agent wallet. A noop places no order, but consumes an exchange nonce.
If the agent is unauthorized, the API responds with an error; zero balances
are not considered a connection failure. The command prints only public
addresses and a success marker, never the private key. A missing/mismatched
key, invalid network configuration, or API failure causes a nonzero exit.
The bot submits strategy orders only while Play is enabled; it signs those
orders with the configured agent key and sends them to the selected network.
At startup it checks whether the local key matches the configured API-agent
address and registers only public wallet metadata and a `configured` or
`missing_key` status for the controller. A mismatched key prevents startup.
The dashboard does not claim that this local check establishes current
authorization on Hyperliquid; use `testnet:check` for a signed check.

### Order API probe

`npm run testnet:roundtrip -- --confirm` exercises the real order endpoints
with the same adapter the strategy uses: set isolated leverage, submit a
minimum-size protected IOC entry, read the fills, verify the exchange
position, place stop/target triggers, close reduce-only, and confirm the
account is flat. It never writes to the execution journal, so it cannot
pollute strategy state or limits. Without `--confirm` it is a dry run. Run it
only on testnet and only while Play is off. Hyperliquid cancels reduce-only
triggers when the position closes, so the probe reports that cancel as
`skipped` rather than an error.
The strategy applies configured leverage with Hyperliquid `isCross: false`;
there is no Cross/Isolated selector. Isolated mode limits shared cross-margin
exposure, but stop orders, position sizing, and monitoring are still required.
Stop prevents new entries while the bot continues managing and reconciling
existing positions.

## Registration and controller

On startup, `BOT_NAME` (default `sampleBot`) identifies the bot internally in
the shared MongoDB `bots` collection. `BOT_DISPLAY_NAME` (default
`RoboPerp`) sets its user-facing name without changing that internal ID
or existing settings. The detail page subtitle shows the assigned strategy, or
`uninitialized` when no available strategy is assigned. The card and detail
page show the network-specific
description from [`src/bots/bot-description.ts`](./src/bots/bot-description.ts),
settings snapshot, and heartbeat. `startedAt` is reset on restart;
`lastSeenAt` updates every five seconds. Existing controller-edited settings
take precedence over `.env` values on subsequent restarts. Restart the bot
to apply configuration or description changes. The strategy supports selected
native Hyperliquid USDC perpetuals; USDC spot pairs are available for read-only
observation. The strategy starts paused on every restart. Stop prevents new
entries but continues reconciling open exchange positions and protective orders.
The controller must verify the selected market against Hyperliquid metadata
and reads only that account segment's available balances from the Info API.
Strategy allocation is an editable maximum, not an exchange reservation;
entries are blocked when current available collateral is insufficient. Changing
the allocation while stopped requires a restart before Play is allowed again.
New bots start in `perpetual` context by default. Older records without an explicit
`operationContext` remain `perpetual` to avoid silently reinterpreting an
existing execution journal.
The bot publishes its code-owned `availableStrategies` catalogue in the same
record at every startup. Its current strategy is `ema-atr-pullback` (EMA / ATR
pullback), supported in `perpetual` context only. Its signal rules and
indicators come from the private
[`@algo-trading/strategies`](../strategies/) package; risk and exchange execution
remain bot-owned. The selected
`settings.strategyId` is persisted alongside the existing `settings.strategy`
EMA/ATR parameters; older records without an ID are migrated to
`ema-atr-pullback` at startup. An unknown saved ID prevents startup instead of
silently running a different strategy. The registry selects the saved strategy
before execution begins; selecting a new ID in
settings takes effect after a restart. Registration refreshes the catalogue
and pause state but preserves all other existing settings.
The dropdown under Edit settings lists only strategies installed in the bot;
currently EMA / ATR pullback is the sole option. `STRATEGY_ID` in `.env` selects
the initial strategy for a new bot and is validated against that catalog.
Saved MongoDB settings take precedence on later restarts. Adding another
strategy requires implementing and installing its bot adapter before it can
appear in the list; an unrecognized ID never selects a fallback.
The controller can select `spot` while the strategy is stopped and no exchange
position is open. Restart after a context switch. Spot mode reads spot account
fees but does not start the perpetual monitor or execute the perpetual strategy;
spot order execution is not implemented. The controller independently reads
current spot market/account data. There is no background spot candle/book
monitor in the bot; `market:check` performs a one-off read of the selected spot
pair using the adapter. Existing execution events and the allocation are
preserved when switching context. Perpetual funding shown by the controller is
observational and is not included in realized P&L. The bot applies configured
leverage in isolated mode (`isCross: false`); margin mode is not user-configurable.

### Market selection contract

`MARKET` defaults to `BTC` for new registrations. It accepts a bounded
identifier (1–64 characters): an alphanumeric-leading symbol using letters,
digits, `.`, `_`, or `-`; a symbol followed by `/USDC`; or a spot pair identifier
such as `@107`. Syntax validation does not imply availability on the selected
network. Native perpetual selection uses the exact metadata **base symbol**
(for example `ETH`, `SOL`, or `kPEPE`), not a pair or a builder DEX prefix.
Only native USDC perpetuals are supported; no HIP-3 or alternate collateral
behavior is added.

For spot, the controller should save the exact, unambiguous base token name
from a USDC pair, such as `UETH`. A base name must resolve to exactly one
USDC pair; ambiguous or unavailable names fail closed. Explicit `/USDC` and
`@index` identifiers are also accepted by the bot. The legacy `BTC` and
`BTC/USDC` aliases resolve to `UBTC/USDC` on mainnet and `BTC/USDC` on testnet.
Other names are not automatically rewritten.

Save `settings.market` and `settings.operationContext` together while stopped
and with no open exchange position, and set `allocationPendingRestart=true` in
the same controller update. Restart before Play. The bot restores saved
settings before its adapter/monitor choose a market; it does not hot-switch
to controller edits. Persisted settings mismatches or a pending restart block
new entries, including entries whose data requests were already in flight.
New orders always require Play, matching applied settings, and a configured API
agent. The permission check is repeated inside the execution queue after
journal replay, including for direct `open()` calls. It is not a distributed transaction
with controller edits, so pause before editing and run one bot process only.
For a strict concurrent switch-versus-entry guarantee, the controller update
and bot journal append need a shared atomic lock/transaction protocol. A paused
and no-open-position check alone cannot eliminate the interval between the last
permission read and the append. Do not run manual steps concurrently with settings
changes or another bot process.
Exchange positions whose market differs from the running selection are not
managed automatically. Restore the position's original selection and reconcile
the account manually; never delete or relabel execution events to make a switch
succeed.

On startup the bot reads the main account's current selected-context taker rate
from the public `userFees` Info API and fails startup if that rate cannot be
read or validated. No private key is needed for this read. `FEE_BPS` is an
environment default when there is no linked account. The controller displays
current account taker and maker rates; execution P&L uses actual fill prices and
fees. `SLIPPAGE_BPS` sets the maximum price deviation for IOC orders; it does
not guarantee execution or cap losses during a market gap.

## Market data and monitor

The adapter reads Hyperliquid's [Info API](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint).
It checks that the selected perpetual exists in native metadata, is not delisted,
and has valid `szDecimals` (an integer from 0 to 8). Spot observation resolves
the selected USDC pair and validates base-token precision (0 to 8). It rejects missing or unclosed candles,
invalid OHLC, crossed/stale order books, and discontinuous history. Timeout
and quote age default to ten seconds; HTTP 429 gets at most two retries.
Respect the [REST rate limits](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/rate-limits-and-user-limits).
`getClosedCandles(interval, count)` supports incremental updates;
`getTopOfBook()` returns the touch **and** the executable size on each side:
the base size available within the protected price implied by `SLIPPAGE_BPS`,
summed across book levels instead of only the first one. Sizing uses just the
side the entry consumes, so a protected IOC order is never sized above what it
could fill, and the opposite side can no longer cap the position. An entry
whose notional falls below `MIN_ORDER_VALUE_USD` (default 10) is rejected with
`order_below_minimum` before reaching the exchange; a side with no executable
depth rejects with `insufficient_liquidity`.

The controller fetches the selected market's current price, funding (for
perpetuals), fees, and account balances when its configuration page is open.
It refreshes that snapshot every 30 seconds while the bot is online and pauses
refreshing when the bot goes offline, the browser tab is in the background, or
the page is closed. The dashboard refresh is read-only and never writes
execution events. The bot's exchange strategy reads market data independently
while running. The legacy
`MARKET_MONITOR_INTERVAL_MS` setting controls the runner's position-check
cadence; dashboard refreshes use their own 30-second interval.

## Exchange execution

`sampleBot/src/execution/` defines the broker boundary. `ExecutionVenue` is the
only interface the strategy, risk, and journal code know about; the router
selects an implementation from `settings.execution.mode` (seeded from
`EXECUTION_MODE` at startup, so a change requires a restart).

- `paper` (default): `PaperVenue` walks the real book inside the
  `SLIPPAGE_BPS` band for a size-weighted fill and returns a partial fill when
  the band is thinner than the requested size. Stop and target triggers model
  gaps by filling at the candle open when the price skipped the level, with
  the stop evaluated first when one candle touches both. Funding uses the
  notional at each settlement price (the close of the candle that ended at the
  exchange timestamp), so charges behave like the venue's own debits. Fees use
  `FEE_BPS`, which is the account's real taker rate. It never signs or sends an
  order, so no API-agent key is required. Position and protection come from the
  journal, so a restart keeps the simulated trade. An open trade keeps a
  per-trade scan cursor in `paper_exit_cursors`: each cycle re-reads only the
  candles after the last trigger-free scan plus the two newest (revisable)
  candles, and funding settlement prices are paged in the same bounded chunks.
  A paper position is therefore evaluated for as long as it stays open, not
  only for the first 500 bars. Charges are recorded on the
  close event with their settlement timestamps, so performance attributes each
  to the right UTC day, and the total is netted from realized P&L.
- `exchange`: `HyperliquidExecutionAdapter` sends protected IOC orders and
  exchange-native stop/target triggers on the configured network. On close it
  reads the account's real funding ledger (`userFunding`) and records each
  hourly debit with its exchange timestamp, so realized P&L includes exactly
  what the exchange charged.

### Safety state machine

`sampleBot/src/safety/` keeps execution recoverable across lost
acknowledgements, restarts, and outages:

- Every entry writes a durable `execution_intents` record before the IOC. A lost
  response is resolved by client order ID; if the venue cannot prove the fill,
  the intent stays `SUBMISSION_UNKNOWN` and entries remain blocked. The order is
  never blindly retried.
- `execution_leases` holds the single-writer fence with a fencing epoch. A live
  foreign lease or an unverifiable lease blocks entries. Deployments must still
  run one executor per allocation because the venue does not enforce the fence.
- Reconciliation reads the venue position and open protective orders first and
  runs every `RECONCILIATION_INTERVAL_MS` (default 15000), even while Play is
  off. It classifies exposure as `FLAT`, `PROTECTED`, `DEGRADED_PROTECTED`,
  `UNPROTECTED`, `UNVERIFIED`, or `DIVERGED`; only a verified flat account with
  no unresolved intent accepts a new entry. A journal position whose venue is
  already flat is treated as pending accounting, not as a clean state.
- `/live` is liveness. `/health` is readiness plus verified exposure: it returns
  503 for `UNPROTECTED`, `DIVERGED`, `UNVERIFIED`, or `RECONCILIATION_REQUIRED`,
  and reports `degraded` when entries are paused.
- Strategy evaluation is keyed by closed five-minute candle ID. A late candle is
  retried with bounded backoff inside `SIGNAL_VALIDITY_MS` (default 300000) and
  then abandoned; a missing candle never becomes a signal. A dropped connection,
  a venue 5xx, or an exhausted 429 is retryable; a malformed strategy input or a
  non-retryable 4xx is not, and the candle is consumed instead of being retried
  for the whole window. Exits do not need a live book, and a fill-derived exit
  quote is recorded with its provenance.

Safety timing is configurable through `CANDLE_PUBLICATION_GRACE_MS`,
`SIGNAL_VALIDITY_MS`, `CANDLE_RETRY_BASE_MS`, `CANDLE_RETRY_MAX_MS`,
`RECONCILIATION_INTERVAL_MS`, `INTENT_STALE_MS`, `OWNERSHIP_LEASE_TTL_MS`, and
`OWNERSHIP_RENEW_MS`. Set `ALERT_WEBHOOK_URL` to send critical alerts to a
channel independent of MongoDB; `ALERT_DEDUP_MS` and `ALERT_TIMEOUT_MS` bound
the webhook. Alerts are always written to the process log.

### Capital allocations and portfolio guards

`capital_allocations` is append-only and versioned per bot, network, market and
execution mode. `PAPER_CAPITAL_USD` seeds the first allocation only; later
deposits and withdrawals are new immutable epochs anchored to the last audited
journal balance, so replay never rewrites old trades using today's setting. A
controller allocation change is stored as `pendingCapitalAdjustment` on the bot
document and applied at the next startup together with the restart that it
already requires.

The controller blocks market, context, strategy, leverage, capital and mode
changes unless every journal scope is flat, no unresolved intent exists, the
published safety snapshot is flat and fresh, and the exchange position/open
orders are verifiably empty for both the old and destination market. The bot
also refuses entries while another market or execution mode still has an open
position or unresolved intent.

Optional portfolio guards are evaluated before sizing:
`MAX_ACCOUNT_NOTIONAL_USD`, `MAX_MARGIN_UTILIZATION`,
`MAX_DRAWDOWN_PCT` (from the allocation peak), `MAX_SPREAD_BPS`, and
`MAX_ATR_PCT` (ATR/price). A value of zero disables that guard. `RISK_PER_TRADE`
is a sizing target, not a guaranteed maximum loss under gaps or liquidation.

Quantities and residuals use the market's `szDecimals` (0–8) with a half-quantum
tolerance, so an eight-decimal partial reduction is detected instead of being
rounded away. Close events also store venue `fillIds` and
`fillClientOrderIds` for venue-to-journal reconciliation.

`execution_events` records `mode`, and the unique indexes include it, so paper
and exchange runs never mix PnL, limits, or performance. Events written before
execution modes existed are treated as `exchange`.

### Trade review

Every OPEN event snapshots the candles that produced the signal (last 10
15-minute and last 20 5-minute candles, including the signal candle) and every
CLOSE event stores the candle in which the protection triggered plus the
per-settlement funding charges. The journal is therefore self-contained even
though `market_candles` is a rolling cache, not an archive.

Operational events (`strategy_started`, `strategy_stopped`,
`strategy_execution`, `strategy_execution_error`, and market-monitor
`market_gap`/`market_revision`/`market_monitor_error`) are stored in
`bot_events` with the bot, network, and execution mode. A
`strategy_execution_error` payload keeps the wrapped `message` next to its
`cause` and `errorName`, so a generic `Hyperliquid request failed (order book)`
still records whether the transport dropped, timed out, or returned a venue
status; candle evaluations also carry `retryable` (`retryable` or `permanent`)
to show whether the candle was retried or consumed. `BOT_LOG_RETENTION_DAYS`
controls expiry; the default `0` keeps them forever so they can be analyzed,
and any positive value installs a TTL index. `GET /logs?limit=` returns the
recent history, so a failed or skipped trade can be reviewed next to its
candles.

Direct queries for analysis:

```js
// Errors in the last day
db.bot_events.find({ level: "error", timestamp: { $gte: new Date(Date.now() - 864e5) } })
// What the runner did over a day, oldest first
db.bot_events.find({ event: { $in: ["strategy_started", "strategy_stopped", "strategy_execution"] } })
  .sort({ timestamp: 1 })
// Logs recorded around a specific trade
db.bot_events.find({ timestamp: { $gte: new Date(OPENED_AT - 300e3), $lte: new Date(CLOSED_AT + 60e3) } })
```

Both modes start from Play: the strategy never opens a position on its own.
Play requires the bot to be online and the strategy to be compatible; only
exchange mode additionally requires a configured API agent. Fees come from the
account's public fee endpoint at startup, so paper P&L uses the same taker rate
as exchange execution.

`npm run strategy:step` performs one evaluation and, like the runner, only
opens a position while Play is enabled (it never bypasses the gate). The controller Play action
runs the strategy at candle intervals. Stop blocks new entries while the bot
continues checking and reconciling any open exchange position.

For a signal, the previous 5-minute candle must touch its EMA, and the
current closed candle must break its high/low in the direction of the
15-minute EMA trend. EMA uses an SMA seed and ATR uses Wilder smoothing.
Incomplete or stale series do not produce trades. Signal IDs are stable by
market, candle, and direction.

Sizing limits estimated stop risk to `RISK_PER_TRADE` of the allocated capital, accounts
for configured leverage and estimated fees, and rounds quantity down to the
verified asset's `szDecimals`. The entry is a price-protected IOC order; the
price limit uses `SLIPPAGE_BPS`. The bot reads current account availability
using the account abstraction selected in Hyperliquid. Unified Account USDC
availability respects both holds and maintenance limits.
BTC retains its five-decimal sizing. Quotes carry verified market/precision
metadata; only legacy BTC quotes may omit precision (falling back to five).
Non-BTC quotes without valid precision cannot open a position.
Limits include one position,
four entries per UTC day, a 1% realized daily loss cap, and a two-candle
cooldown. The stop is 1.2 ATR away; the target is 1.5 times that distance.
After a fill, the bot immediately installs exchange-native market stop-loss and
take-profit orders. Fill quantity, average price, fees, and realized P&L are
read from Hyperliquid; partial entry fills are protected at their actual filled
size. IOC orders may be unfilled, partially filled, or rejected, and market
gaps can exceed the estimated stop risk. Isolated margin is configured with
`isCross: false`; it does not remove liquidation or gap risk. Defaults are
configurable and validated.

Immutable `execution_events` OPEN/CLOSE entries contain observed quotes,
actual exchange fills and fees, resulting position/balance, indicators, reason,
and realized P&L. Events are isolated by bot and network. State is rebuilt from
events after restart. If MongoDB or the journal is inconsistent, the operation
fails rather than claiming a fill. Run only one bot process per bot and network
because execution locking is process-local.
`signal_decisions` records deduplicated NO_SIGNAL and REJECTED evaluations;
failed persistence is reported rather than silently ignored.

If an entry fill cannot be reconciled, its OPEN event cannot be persisted, or
exchange protection placement fails, the bot attempts a reduce-only emergency
close and verifies the resulting exchange position before reporting recovery.
It records an `EMERGENCY` close when the exchange and journal state can be
reconciled. A partially filled protective order that leaves an open position,
an exchange position that differs from the expected size, or a journal outage
can still require manual reconciliation; the bot fails explicitly instead of
assuming the position is flat. Recovery is not crash-proof. After a process
crash or persistent journal outage, inspect the exchange position, open
protective orders, and journal together before restarting or pressing Play.

## Status and tests

Read-only HTTP endpoints are available when the NestJS server is running:

| Endpoint | Response |
| --- | --- |
| `GET /health` | MongoDB connection and execution journal consistency |
| `GET /status` | Allocated balance, exchange position, trade count, market and network |
| `GET /journal?limit=50&before=<cursor>` | OPEN/CLOSE events, optionally filtered by `tradeId` |
| `GET /trades?limit=50&before=<cursor>` | Completed CLOSE events |
| `GET /performance?date=YYYY-MM-DD` | UTC daily entries/exits, realized P&L, wins/losses |
| `GET /signals/decisions?limit=50&before=<cursor>` | No-signal and rejected evaluations |
| `GET /signals/rejected?limit=50&before=<cursor>` | Rejected evaluations only |

Pagination returns `items` and `nextCursor`; limit is 1-100. Date defaults
to today UTC. `currentBalance` is allocated capital adjusted by journaled
exchange fees and realized P&L, not historical
balance for the requested day. `/health` and `/status` return HTTP 503 if
MongoDB is disconnected; neither guarantees that future Hyperliquid
requests will succeed.

Use `npm run build`, `npm run typecheck`, and `npm test` for the build,
type check, and unit tests. `npm run test:integration` uses a temporary
MongoDB database for integration tests. Stop the provided MongoDB with
`docker compose down` (the volume retains data).
