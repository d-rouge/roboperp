# Controller

Local bot controller: a NestJS API in `api/` and a React/Vite dashboard in
`web/`. The API serves the compiled dashboard from the same origin, so a
deployed controller answers both `/` and `/api/*` from one process. The
dashboard displays bots registered in the shared MongoDB `bots`
collection. Each card summarizes the market, venue, network, execution mode,
and a short description. Selecting a bot opens its operating context and the
settings captured at startup. Each bot defines its own description in code and
saves it on startup; older records without a description still show their
available market and settings data.
The configuration header subtitle combines the current verified market and
assigned strategy (for example, `BTC/USDC perpetual - EMA / ATR pullback`).
It updates after saved market, context, or strategy changes, shows
`uninitialized` without an available assigned strategy, and explicitly marks
unavailable market data rather than using a stale market.

For configured bots, the card shows the public main-account address and the
configuration page lists the provider, network, full main-account address, and
API-agent name in a Hyperliquid connection card above
Operating context. It reads the configured agent's name and expiry from
Hyperliquid's public `extraAgents` endpoint and shows the expiry beside the name.
If no name is reported, the agent address is shown instead. The card distinguishes
an expiry date, no reported expiry, an unlisted agent, and an unavailable lookup.
Expired agents are flagged for renewal. The page warns when the local agent key is missing or
mismatched, the bot is offline (key status unknown), or public market/account
reads fail. Public account reads do **not** verify that the agent is currently
authorized by Hyperliquid; the signed `testnet:check` verifies a testnet agent
only. To revoke an API agent, remove it in Hyperliquid using the main account.
Stopping the bot or removing its local key does not revoke it, so the dashboard
does not offer a misleading "Disconnect" button. Private keys are never stored
in the shared `bots` collection or returned by the controller API.

Play/Stop starts or stops the perpetual exchange strategy without stopping its
process. In exchange mode Play requires the bot to be online with a configured
API agent; entries are protected IOC orders with exchange-native
stop-loss/take-profit orders, and the selected network determines where orders
are sent. In paper mode no key is required: fills are simulated from real
market data and never reach an exchange, but Play is still required. Funding is
accrued with the real hourly rate and fees use the account's taker rate.

`GET /api/bots/:name/trades?limit=` lists recent closed trades, and
`GET /api/bots/:name/trades/:tradeId` returns both events (with the signal
candles, the exit candle, and the funding charges) plus the operational logs
recorded around that trade. `GET /api/bots/:name/logs?limit=` exposes the recent
`bot_events` history (kept indefinitely unless `BOT_LOG_RETENTION_DAYS` sets a
TTL in the bot). All three read MongoDB directly, so they work while the
bot is offline and respect the execution mode. The configuration page renders
the last five trades under *Trade review*, expandable to the entry, exit,
candles, funding, and logs.

`GET /api/bots/:name/performance?date=YYYY-MM-DD` reads the execution journal
directly, so it works while the bot is offline. It splits *price P&L* from
*funding*: each hourly funding charge counts on the UTC day it was debited, not
on the day the trade closed. The configuration page shows today's completed
trades, price P&L, settled funding, and net realized P&L in the
*Strategy allocation & performance* card. Funding on a position that is still
open is not settled yet, so it appears only after the trade closes. The execution mode is shown and edited
under *Broker & execution* and applies after a bot restart. On the
configuration page, click an editable value to change it directly
in its row: strategy, EMA and ATR periods, risk limits, exit rules, broker and
monitoring.
Each row offers Save and Cancel; Enter submits a numeric edit and Escape cancels.
There is no separate Edit settings screen. Invalid values and server errors remain
beside the edited field. Before saving, the editor reads the latest settings,
preserves unrelated changes, and rejects edits to a field or context changed
since it was opened. Changes still apply after a bot restart.
Exchange-provided balances, prices, fees, and funding remain read-only.
The Strategy card shows the selected strategy; its dropdown currently offers only EMA / ATR
pullback. The bot publishes its code-owned strategy catalog at startup, with
stable IDs and supported operating contexts. Older bot records without a
catalog or selected ID are treated as using EMA / ATR pullback. The API rejects
unknown IDs and requires the strategy to be stopped and its exchange position
closed before a strategy change. The change blocks Play until the bot restarts
to load it. Perpetual-only controls are hidden in spot context; spot order
execution remains unavailable. Save writes the settings to MongoDB; restart
the bot to apply them.

### Strategy parameters and initialization

The installed bot catalog publishes the strategy's JSON Schema 2020-12 parameter
descriptor, cross-field constraints, units, implementation/package versions,
schema versions, descriptor hash, and compatibility information. Algorithm
fields come from this descriptor rather than an EMA-specific browser form.
Numbers, integers, booleans, text, and enums use appropriate inputs; unsupported
descriptor features and validation issues remain visible. The shared strategy
parameter module applies defaults only to absent values and never coerces
strings, ignores unknown keys, or executes strategy calculations in the browser.

The EMA/ATR adapter exposes fast/slow trend EMA, signal EMA, ATR period, and the
two supported timeframe selections: trend `15m` and entry `5m`. These fixed
enum choices describe actual adapter capabilities, not arbitrary timeframes.
Risk limits, exit multipliers, monitoring, account funds, and credentials remain
separate from algorithm parameters.

`PUT /api/bots/:name/strategy/parameters` takes `strategyId`, `descriptorHash`,
`parameters`, and `expectedSettings`. The controller validates against the bot's
published descriptor and atomically checks the saved settings and catalog before
writing desired parameters. A concurrent edit or descriptor change requires
refresh and revalidation. The existing EMA settings are retained as a derived
legacy adapter mirror, not a second source of parameter constraints. The bot
revalidates against its installed definition on startup. Desired settings do not
overwrite the running strategy configuration; a restart is required to apply
them.

**Simulate initialization** calls
`POST /api/bots/:name/strategy/initialization`. The controller contacts the local
bot at `BOT_API_URL` (default `http://127.0.0.1:3000`); configure that trusted base
URL if the single bot runs elsewhere. The bot verifies the addressed bot name,
paused status, selected strategy, desired parameters, and instrument, then
retrieves real Hyperliquid history on the saved network.

The simulation uses the behavior-preserving baseline: 200 closed trend candles
at 15 minutes and 120 closed entry candles at 5 minutes, with requirements and
minimum history declared by the library. It normalizes exchange timestamps to
exclusive candle ends and checks continuity, alignment, OHLC, and availability
at the explicit cutoff. Missing or unusable data produces `warming_up` or
`blocked`, not a fabricated ready result. The candidate convergence/timing
profiles in strategy specification section 16 are not automatically enabled.

The last report is saved and displayed with its history counts, time boundaries,
readiness, and next eligible trigger boundary. This is a **simulation of desired
configuration**, not activation of a live strategy or a durable processing
checkpoint. Warmup emits no trade intentions, submits no orders, and does not
change account funds, exchange positions, or the execution journal. Changing the
desired configuration invalidates the report. Historical warmup candles cannot
authorize a trade through this endpoint; incremental feed, checkpoint recovery,
and entry-policy migration remain separate implementation stages.

### Account-derived values

The selected market is verified against Hyperliquid metadata. The dashboard
shows account balances and separately exposes strategy allocation, leverage,
position size, realized P&L, and unrealized P&L. Account type is read from
Hyperliquid; Unified Account availability uses USDC balances, holds, and
maintenance limits. Perpetual leverage is applied as isolated (`isCross: false`);
margin mode is not a user setting. For allocation changes through the API,
the server refreshes the balance before accepting a change; API failures or
insufficient funds reject it. the strategy must be stopped to change a
wallet-backed allocation. Without a linked wallet, the existing rule requiring the bot
to be offline remains. A saved allocation requires a bot restart: Play is
disabled until the new allocation is applied.
The same endpoint reads the main account's selected-context taker and maker
rates from Hyperliquid `userFees` (including account-specific discounts). These
current rates appear together in Operating context, not as editable fee settings.
The server refreshes the taker rate when saving wallet-backed settings, and
the bot refreshes it again on startup before order execution. An unavailable
fee response prevents these operations rather than displaying a fixed fee as
live. Perpetual execution records actual exchange fill prices and fees; the
configured IOC price protection is a limit, not a guaranteed slippage amount.

## Operation context

Click the **Market** value to open a searchable list from Hyperliquid metadata
on the bot's configured network and current context. Perpetual lists native,
non-delisted USDC markets with supported quantity precision; spot lists
unambiguous USDC pairs and marks noncanonical listings. Builder-deployed
perpetuals and non-USDC quote pairs are not supported. Mainnet UBTC/USDC
retains the BTC settings alias. Spot remains read-only.
Select a pair and choose **Use selected market**. Confirming the current pair
closes the picker without saving again or requiring another restart. Search
results require an explicit selection if the current pair is filtered out.
Switching requires a paused
strategy and no open exchange position; it preserves capital and the execution journal and
blocks Play until restart. Price and the configuration subtitle refresh for
the saved pair immediately; the bot's startup description and monitor apply
it after restart. Generic settings updates cannot bypass the picker or restore
a stale market. The catalog is read via `GET /api/bots/:name/markets`, and
selection uses `PUT /api/bots/:name/market` with `{ market, kind }`.

New bots default to Perpetual. Existing records without a saved context retain
Perpetual until explicitly switched, preserving their prior execution settings.
The configuration page offers a **Spot / Perpetual** switch beside the Operating
context heading while the strategy is stopped. The controller verifies the selected
market and refuses a switch with an open exchange position. A successful switch
is persisted and requires a bot restart to apply monitoring and account-fee
configuration; Play remains disabled until then. Spot is currently **market
and account observation only**: the API and UI reject starting spot order
execution. Spot selection does not disable management of an already-open
perpetual position.

Operating context displays the chosen pair with a small, refreshed price beneath
it, plus a compact taker/maker fee row for the selected account segment. Spot
also shows its best bid/ask and a noncanonical market warning when applicable.
Perpetual shows the current hourly funding rate. Realized P&L is derived from
this bot's actual exchange fills and excludes funding; unrealized P&L comes
from the exchange position state. Current position leverage and the market
maximum are read-only account data. The strategy leverage is separately
configurable and applied with `isCross: false`.
Capital shows only the current available account balances for the selected
network and segment, including while editing settings. The API queries
`userAbstraction` for the main account. With standard/legacy (`disabled` or
`default`) accounts, spot balances are total minus holds for USDC and the
selected base asset; perpetual uses the exchange's withdrawable USD balance.
With `unifiedAccount`, both contexts read shared USDC from
`spotClearinghouseState`, never the separate perpetual withdrawable value.
Capital labels this **Unified USDC available**. Availability is the lower of
total minus holds and `tokenToAvailableAfterMaintenance` for canonical USDC;
the limits are not subtracted twice. A funded unified account missing that
maintenance limit fails explicitly instead of assuming all collateral is free.
Spot base balances also respect a maintenance limit when one is supplied.
Mode/read failures and unsupported `portfolioMargin` accounts do not fall back
to a misleading standard balance. The response exposes `accountAbstraction`;
it is null when no main account is configured. Account-specific fees and market
prices remain specific to the selected context. Amounts retain fractional precision rather
than being truncated to cents. Missing data is shown as unavailable, never as
zero or simulated capital. Allocation is a maximum used for strategy sizing,
not a transfer or reservation of exchange funds.
Prices refresh with each market-account read (every 30 seconds while the
dashboard is open). Spot reads the selected pair's order book and uses its
bid/ask midpoint when both sides are present, or its exchange mark as a
reference when the book is one-sided. The testnet BTC/USDC spot listing (`@50`)
is noncanonical and its mark is currently unrepresentative of the broader
BTC price; the market-status row warns that it is not an executable quote.
Perpetual reads the selected asset's mark. Spot prices are never substituted with
perpetual prices, so the same logic applies when leaving testnet.
On mainnet the BTC spot asset is listed as UBTC (Unit Bitcoin), so the
controller reads and displays its actual UBTC/USDC pair rather than looking
for a nonexistent BTC token.
An existing strategy allocation is never transferred between account segments.
Standard accounts have separate spot and perpetual funds; Unified accounts
share the same collateral, which must not be counted twice.

Balance semantics follow the Hyperliquid
[account abstraction documentation](https://hyperliquid.gitbook.io/hyperliquid-docs/trading/account-abstraction-modes)
and the [spot account API](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint/spot).

A heartbeat every 5 seconds keeps the bot marked Online; it
appears Offline after 20 seconds without a heartbeat. Alongside Online, the
dashboard shows the uptime since that bot's most recent startup (for example,
`23h` or `1d 12h`). Restarting the bot resets its startup timestamp. Uptime is
hidden while the bot is Offline; older records show "Uptime unavailable" until
the bot is restarted.

## Running locally

Requires Node.js >= 22.12 and npm.

Start MongoDB and the bots with the same `MONGODB_URI`. Each bot registers its
name and description at startup (`BOT_NAME` defaults to `sampleBot`). Initial
settings come from the bot environment; subsequent restarts load its saved
settings from the `bots` collection instead of overwriting them with environment
defaults. The controller reads and updates the same record.

```sh
# From controller/
cd ..
npm ci
cd controller
MONGODB_URI=mongodb://127.0.0.1:27017/samplebot npm run dev:api
```

In another terminal, from the same directory:

```sh
npm run dev:web
```

Open the address printed by Vite (usually `http://127.0.0.1:5173`). The page
requests `GET /api/health` and `GET /api/bots` through the Vite proxy to show
API availability and registered bots. The API listens on `127.0.0.1:3100`
(optional `PORT` variable). If you change `PORT`, also update the proxy target
in `web/vite.config.ts`. The API and its health endpoint start without MongoDB,
but the database must be reachable to load bots and sign users in. Selecting a
card opens `/bots/:name/configuration`, which loads the settings from
`GET /api/bots/:name/configuration`.
The editor saves a complete validated settings object with
`PUT /api/bots/:name/configuration`.

After `npm run build`, the API also serves the dashboard itself: run it alone
and open `http://127.0.0.1:3100`. It resolves `web/dist` from its own build
directory, so keep the workspace layout when deploying. Unknown `/api/*` paths
still answer JSON instead of the single-page shell.

## Verification

```sh
npm run build
npm run lint
npm test
npm run test:e2e
```

The page checks controller API availability and the bot heartbeat; it does not
measure the operational health of each bot's trading strategy.

## Authentication

The API can start and stop exchange strategies, so a deployed controller
requires a signed-in user. Login is mandatory when `NODE_ENV=production` or when
`CONTROLLER_AUTH=required`; set `CONTROLLER_AUTH=disabled` to opt out
deliberately.

| Variable | Purpose |
| --- | --- |
| `CONTROLLER_AUTH` | `required` or `disabled`; defaults to `required` in production |
| `CONTROLLER_ADMIN_USERNAME` | Account seeded at startup; defaults to `admin` |
| `CONTROLLER_ADMIN_PASSWORD` | Required when login is enabled; at least 16 characters |
| `CONTROLLER_SESSION_HOURS` | Session lifetime, 1-336; defaults to 12 |
| `COOKIE_SECURE` | Marks the session cookie `Secure`; defaults to `true` in production |

The environment is the source of truth for that account: each start verifies the
stored password and rehashes it only when the configured value changed, so
rotating `CONTROLLER_ADMIN_PASSWORD` needs a restart only.

Login uses `POST /api/auth/login` with `{ "username", "password" }`. On success
the API sets an `HttpOnly`, `SameSite=Strict` session cookie and returns
`{ "user": { "username" } }`. Passwords are stored as salted scrypt hashes and
the session token is kept only as a SHA-256 digest in the `auth_sessions`
collection, which expires through a TTL index. Failed attempts are throttled per
address and account. `POST /api/auth/logout` deletes the session, and
`GET /api/auth/session` reports `{ authRequired, user }` so the dashboard knows
whether to show the sign-in page.

Sign-in outcomes are logged for diagnosis while the HTTP response stays generic:
startup reports whether the administrator credentials were created, updated or
left unchanged, and each failed attempt records the account, the client address
and the reason (`unknown user`, `password mismatch`, `disabled account`,
`throttled`). The submitted password is never logged. Cross-origin rejections
and invalid `Origin` headers are logged as warnings too.

Failures are limited over a fifteen-minute window twice: ten per account and
address pair, and twenty per address. The second limit stops an attacker from
rotating user names to keep guessing. A successful sign-in clears both counters,
and the counters live in memory, so a restart resets them. Malformed JSON bodies
answer with a generic `Invalid request body` instead of the parser's own message,
and payloads above 100 kB are rejected with `413`.

Only `GET /api/health` and the `/api/auth/*` routes are reachable without a
session. Unsafe requests from a different `Origin` are rejected, and the
dashboard and the API share one origin so the cookie never crosses a host
boundary. The controller binds to `127.0.0.1` unless `HOST` is set; a published
deployment sets `HOST=0.0.0.0` and terminates TLS in a reverse proxy. When that
proxy is the only entrypoint, keep `TRUST_PROXY` at its default of `1` so
forwarded client addresses are honoured.
