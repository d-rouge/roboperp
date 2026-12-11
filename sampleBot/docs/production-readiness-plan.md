# Production-readiness plan for the Hyperliquid bot

**Status:** implementation plan, not a production-readiness claim. **Scope:** `sampleBot/`, the shared strategy package, controller, deployment, and tests. **Target:** supervised testnet first; mainnet only after all release gates below pass independently. A testnet fill does not authorize mainnet trading.

## Executive decision

The current design has useful boundaries: `ExecutionVenue` separates paper from exchange execution, candle history rejects gaps and invalid bars, the journal deduplicates events, new entries require a fresh book, and the bot starts paused. These properties do **not** establish safe unattended execution. In particular, an IOC can fill while its HTTP acknowledgement is lost, before the bot has persisted an entry or installed a stop. An apparently successful database write can also lose its acknowledgement, leaving the exchange flat after emergency recovery while the journal still says `OPEN`. Production work must first make uncertain outcomes recoverable and keep live exposure independently observable.

**Non-negotiable invariants** (apply separately to each account, network, market, and execution mode):

1. At most one process may submit entry orders for the same trading allocation. No process may trade without a valid ownership fence.
2. Every potentially filled entry has a durable intent with deterministic client order IDs **before** it is sent. No ambiguous response can be treated as a rejection or blindly retried.
3. An open position has verified, correctly sized exchange protections, or the system is in an explicit `UNPROTECTED` / `RECONCILIATION_REQUIRED` state, blocks entries, pages an operator, and attempts only a bounded, verified safe recovery. Never report it as healthy.
4. A database, candle, book, or Info API outage never fabricates state. An unverified position is not assumed flat. Position reconciliation does not require entry history or a live quote unless a marketable emergency order actually needs one.
5. The journal, exchange position, open orders, and fills can be reconciled after any crash at any instruction boundary. Accounting uses venue-confirmed fills and charges, not inferred successful requests.
6. Paper and exchange results are distinguishable. Paper is not assumed to be a conservative model of live stop execution.

## Dependency map and release sequence

| Phase | Priority | Work package | Depends on | Exit condition |
| --- | --- | --- | --- | --- |
| 0 | P0 | Reproducible baseline and fault harness | None | Existing behavior and known failures are documented; no live orders in automated tests. |
| 1 | P0 | Durable intent, order outcome recovery, and single-writer ownership | 0 | Lost acknowledgements and two-process races cannot create an untracked entry. |
| 2 | P0 | Exchange-first reconciliation and protection watchdog | 1 | Open exposure and stop/target coverage are checked and recoverable without the candle pipeline. |
| 3 | P0 | Database/API outage states, health, and operator response | 1–2 | The bot fails closed for entries, distinguishes degraded from safe, and pages for unverified exposure. |
| 4 | P1 | Candle scheduling and paper-model correctness | 2–3 | Missing bars never become synthetic signals; delayed bars are retried within a defined window; paper limitations are measurable. |
| 5 | P1 | Risk limits, accounting, and configuration safety | 1–4 | Exposure, capital changes, and mode switches have consistent guards and independently verifiable accounting. |
| 6 | P1 | Quantitative qualification and staged release | 0–5 | Independently sourced out-of-sample evidence and operational gates approve each network separately. |

Do not use a dashboard Play flag as a substitute for venue reconciliation. Keep existing paper behavior available while introducing a separate exchange safety state machine and an explicit migration for existing exchange journal records. Do not retroactively mark old trades as reconciled without venue evidence.

## Phase 0 — Establish a testable baseline

**Current gap.** `npm test` runs the workspace unit suites, but `sampleBot/test/*.integration.mjs` is a separate target requiring MongoDB. In the reviewed state, the candle-cache integration passed; journal/observability integrations failed against the current bot contracts (initial entry expectation while paused and the `/health` response field). These failures are not evidence of exchange safety or a MongoDB outage.

**Where:** `sampleBot/test/`, `sampleBot/package.json`, `.github/workflows/ci.yml`, `scripts/`, and this document.

**How:**

- Add a deterministic fake venue implementing the full `ExecutionVenue` contract with independently controllable acknowledgement loss, fill delay, HTTP timeout, cancel rejection, trigger cancellation, partial fills, and process restart. Keep real network calls out of CI.
- Introduce state-machine tests that crash/recreate the bot after each durable write and each exchange request; assert exchange position, active protection coverage, journal/intents, and readiness after recovery.
- Align the stale integration expectations with the current Play/paper and health contracts; run `npm run test:integration --workspace samplebot` against a disposable MongoDB in CI, with uniquely named test databases and safe cleanup. Preserve unit and integration test separation.
- Capture a baseline of `npm run build`, `npm run lint`, `npm run typecheck`, `npm test`, `npm run test:e2e`, `npm run smoke`, and the integration suite. Record which commands require a real database and why.

**Acceptance:** all baseline checks pass without requiring credentials or sending orders; failure injection reliably reproduces the two ambiguous-acknowledgement cases before the fixes and rejects them after the fixes.

## Phase 1 — Make order submission recoverable

**Current gap.** `PaperExecutionService.open()` sends the IOC before writing `OPEN` (`sampleBot/src/paper-execution/paper-execution.service.ts`). `HyperliquidExecutionAdapter.executeIoc()` throws on transport failure but cannot distinguish “not accepted” from “accepted and filled.” The in-process `exclusive()` queue does not protect against multiple containers. A duplicate index on `execution_events` only rejects a *later journal write*, not a second exchange order.

**Where:** `sampleBot/src/paper-execution/paper-execution.service.ts`, `sampleBot/src/paper-execution/hyperliquid-execution.adapter.ts`, `sampleBot/src/execution/execution-venue.ts`, `sampleBot/src/journal/`, `sampleBot/src/bots/bots.service.ts`, `sampleBot/test/`.

**How:**

1. Add a MongoDB-backed `execution_intents` collection with unique `(account, network, market, mode, signalId)` and unique client order IDs. Persist immutable signal/configuration snapshots, planned quantity, stop distance, creation time, and an explicit state such as `PREPARED`, `SUBMISSION_UNKNOWN`, `ENTRY_FILLED`, `PROTECTION_PENDING`, `PROTECTED`, `FLAT_PENDING_ACCOUNTING`, or `RECONCILIATION_REQUIRED`. Use majority-acknowledged writes for exchange-critical transitions, and check actual deployment write concern and failover behavior. Do not record private keys.
2. Acquire a single-writer ownership lease per account/network/market **before** exchange work. A plain lease is insufficient if an old worker resumes after expiration: add a fencing epoch and verify it before each action. Because the venue does not enforce MongoDB fencing tokens, also enforce a single active executor at deployment and fail closed on uncertain lease ownership; never rely on the lease alone to prevent a stale worker sending an order.
3. Derive deterministic client IDs from a collision-resistant scope including account/network/market/mode/signal and action. Check compatibility with existing IDs before migrating live positions. Extend `ExecutionVenue` with venue-neutral order-status/open-order and fill lookup methods by client ID; implement both adapters deliberately rather than inferring a rejection from an HTTP exception.
4. On timeout or lost IOC acknowledgement, query order status by client ID, position, and fills. Only classify as absent after evidence strong enough to exclude a delayed acceptance; otherwise remain `SUBMISSION_UNKNOWN`, freeze entries, and alert. Do not submit another IOC while ambiguous. Re-check exposure on startup *before* resetting the bot to paused or accepting Play.
5. Make the entry, protection, and emergency-close paths reentrant. Re-read durable intent + venue state on retry. Treat a lost MongoDB acknowledgement as an unknown commit: read by immutable event/intent ID before attempting compensation. Append `OPEN` and `CLOSE` idempotently with venue fill identifiers; an existing matching event is success, a conflicting event is a hard reconciliation fault. If close accounting cannot be confirmed, retain `FLAT_PENDING_ACCOUNTING`, not a phantom protected position.
6. For a failed protection, inspect the actual exchange position and order statuses first. A reduce-only emergency close must use a **fresh** executable quote, respect precision/minimums, recheck residual size, retry only under a bounded policy, and report/alert on any remaining exposure. Do not cancel the only working protection before a safer alternative has been verified. Never interpret a failed cancel as proof the order no longer exists.

**Acceptance scenarios:** lose the IOC HTTP response after a fill; lose the response before venue acceptance; lose the protection response after acceptance of one or both triggers; lose the MongoDB acknowledgement after `OPEN` commits; crash before/after every transition; run two contenders for one allocation. For each case, either the venue is verified flat with reconciled accounting, or the live residual and protection status are visible with entries blocked and an alert. There must be no silent unjournaled or unknowingly unprotected position.

## Phase 2 — Make position and exit reconciliation authoritative

**Gap addressed by this phase.** `PaperTradingService.step()` now reconciles the venue position and protection before asking for a book, and `StrategyRunnerService.runCycle()` inspects the open position before reading Play. A matching `positionSize` never proves coverage on its own: both protective orders are verified. Quantity comparisons use the market's `szDecimals` with a half-quantum tolerance. A partial protective fill is recorded as a `REDUCE` event, keeps the residual position open, and re-places protection; a manual reduction without matching protective fills remains a reconciliation fault rather than a guessed exit. `protectiveFills()` pages `userFillsByTime` forward by venue trade id instead of trusting a single 2,000-row response. Real testnet evidence is still required for venue TP/SL durability and manual/liquidation classification.

**Where:** `sampleBot/src/paper-execution/paper-trading.service.ts`, `sampleBot/src/paper-execution/strategy-runner.service.ts`, `sampleBot/src/paper-execution/paper-execution.service.ts`, `sampleBot/src/paper-execution/hyperliquid-execution.adapter.ts`, `sampleBot/src/execution/execution-venue.ts`, `sampleBot/src/observability/`.

**How:**

- Split the cycle into independent **position/protection reconciliation** and **signal/entry evaluation**. Reconcile after startup and on a short configured cadence, including while Play is off; only the latter reads candle history and needs Play. Read position, open-order status, and fills *before* asking for a book; a fresh quote is only needed for a new or emergency marketable order. Define degraded behavior when the journal cannot be read: no new entries; independently inspect the venue if possible and page on exposure, but do not reconstruct journal state from guesses.
- Check that both protective orders have the intended side, reduce-only flag, trigger type/price, status, and coverage of the current residual. Validate the venue's position-associated TP/SL semantics in a real **testnet** probe; do not assume a successful order response implies enduring coverage. Watch for cancellations, partial fills, triggered-but-unfilled orders, margin rejection, liquidation, and manual intervention. A missing stop is a higher-severity incident than a missing target.
- Use market `szDecimals` for quantity comparisons, with an explicit tolerance no larger than the permitted rounding quantum; remove the fixed `1e-5` shortcut. Model partial exits and residual position explicitly (or stop trading with an actionable recovery state until supported). Attribute exit reason using order IDs/status and fill evidence; store an `EXTERNAL`/`LIQUIDATION` reason where verified instead of mislabeling it `STOP` or `TARGET`.
- Paginate time-range fill reads with a stable deduplication key (`tid` or equivalent verified unique venue identifier), bound pages and age, and use `orderStatus`/order IDs as fallback when `cloid` is missing. If retention makes old fills unrecoverable, enter explicit manual-accounting-required state; never silently conclude no fill occurred. Capture exchange fill IDs in durable records at observation time.
- Close the journal and settle funding only after the actual final fill and fee/funding evidence is reconciled. Keep quote/candle snapshots optional for *exit accounting* if their services are down, while recording missing provenance explicitly for review.

**Acceptance:** a closed position is reconciled with the book endpoint offline; a canceled stop is detected despite unchanged size; a partial stop changes residual coverage; an absent `cloid` does not silently hide a fill; a manual close or liquidation never leaves a falsely healthy `OPEN`; reconciliation is safe across restart, Play/Stop, and temporary DB loss.

## Phase 3 — Define outage policy, observability, and incident response

**Current gap.** New entries fail closed on missing DB/cache/API data, which is good, but an open paper position cannot simulate exits if MongoDB/history is unavailable. Exchange-native stops may continue working, yet neither venue protection nor active exposure is included in `/health`. Operational event persistence is best-effort, so the database outage also removes the historical alert channel. `main.ts` starts the runner after HTTP listen; startup health does not prove exchange reconciliation completed.

**Where:** `sampleBot/src/app.module.ts`, `sampleBot/src/main.ts`, `sampleBot/src/observability/observability.service.ts`, `sampleBot/src/observability/bot-log.service.ts`, `sampleBot/src/market-data/candle-history.service.ts`, `controller/api/src/bots/`, `controller/web/`, `compose.yaml`, deployment runbooks.

**How:**

- Define explicit service states: `INITIALIZING`, `READY_FOR_ENTRIES`, `ENTRIES_PAUSED`, `POSITION_PROTECTED`, `DEGRADED_PROTECTED`, `EXPOSURE_UNVERIFIED`, `UNPROTECTED`, `RECONCILIATION_REQUIRED`. A DB outage must revoke entry readiness immediately; it must not erase the distinction between protected and unverified exchange exposure. Paper mode cannot claim a venue-native fallback.
- Separate liveness from readiness and exposure safety. Expose the last successful DB read/write, last fresh quote and candle, last venue reconciliation, exchange position size, verified protection statuses, pending intent age, and ownership epoch. Never return `ready` based solely on journal replay. The controller must clearly display “entries stopped” versus “position safe” versus “position unknown”; Stop must continue to mean **pause new entries**, not “flatten now.”
- Send critical alerts through a channel independent of MongoDB with deduplication, escalation, and operator acknowledgement: unprotected position, unknown order outcome, DB/venue outage with open exposure, stalled reconciliation, and journal/exchange divergence. Define owner and response time before enabling live execution.
- Write operational runbooks for API timeouts, MongoDB failover, partial fills, canceled stop, forced flatten, lost agent credentials, exchange outage, and reconciliation after restart. Never auto-flatten on every outage: execution can be impossible or increase risk. Only submit a verified reduce-only order when its preconditions and remaining size are known; otherwise page immediately.
- Add startup gating: reconcile all unresolved intents and known exchange exposure before reporting entry readiness. Validate DB redundancy, backup/restore, majority write concern, DNS/failover behavior, clock synchronization, TLS, and resource limits in the actual deployment. Specify API timeout/backoff and rate-limit budgets for the position watchdog separately from nonessential market polling.

**Acceptance:** simulate DB down for > one runner cycle, venue Info API down, stale book, and a process restart while protected and while unprotected. No new entry is sent. Dashboards/alerts distinguish confirmed protection from unknown safety and remain actionable even when MongoDB logging is unavailable.

## Phase 4 — Candle timing and realistic paper exits

**Current gap.** The candle cache validates provenance and backfills missing ranges, but `StrategyRunnerService` advances `nextStrategyRunAt` before a successful evaluation. A candle published late can be skipped until the next five-minute interval. `MarketMonitorService` contains gap/resync logic but is not started by `main.ts`; avoid relying on it as a live trading watchdog. Paper stop/target triggers use trade OHLC rather than the exchange's **mark price** ([TP/SL documentation](https://hyperliquid.gitbook.io/hyperliquid-docs/trading/take-profit-and-stop-loss-orders-tp-sl.md)), skip the candle containing an entry after its open, and assume full-size fills with fixed slippage. A per-trade scan cursor now keeps a long hold from forgetting an older trigger, but an unfetchable candle still surfaces as a repeated scan error rather than a dedicated unrecoverable-history status. `PaperVenue.funding()` converts lookup errors into zero cost.

**Where:** `sampleBot/src/paper-execution/strategy-runner.service.ts`, `sampleBot/src/market-data/candle-history.service.ts`, `sampleBot/src/market-data/market-monitor.service.ts`, `sampleBot/src/execution/paper-venue.ts`, `sampleBot/src/market-data/`, `sampleBot/test/`.

**How:**

- Schedule by closed UTC five-minute candle ID, not time elapsed since the last attempt. After a configurable publication grace period, retry transient missing/stale data with bounded backoff until the signal's validity window closes; do not execute stale signals later. Persist/derive the last evaluated candle ID and signal ID so a restart cannot duplicate an order. Keep the 15-minute trend synchronized. Retain strict continuity and no synthetic candles.
- Decide whether the monitor is observability-only or a required independent data watchdog. If needed, start it explicitly and report its freshness; do not couple entry execution to its in-memory indicator cache without proving equivalent history/revision behavior.
- Model paper entry-candle uncertainty explicitly: use intrabar data observed **after** the entry if available, otherwise conservatively assume the adverse trigger may occur when OHLC cannot establish order; record uncertainty rather than silently excluding the candle. Use mark-price history for trigger decisions where available; document any approximation when not available. Model trigger-to-execution gaps, partial book depth, market-trigger slippage tolerance, and residual positions. Do not claim the current fixed-slippage paper simulation is exchange-equivalent.
- Persist a per-position evaluation cursor and replay all unprocessed candles after downtime. Done in `PaperVenue` with `paper_exit_cursors`: the cursor advances only over candles scanned without a trigger and never into the two newest (revisable) candles, the scan is paged in bounded chunks, and funding settlement prices use the same paging. If data cannot be fetched, the scan fails with an explicit error and never advances the cursor; promote that to a distinct unrecoverable-history status instead of silently scanning the newest window.
- Make missing funding inputs an accounting warning or blocked settlement, not silently zero; distinguish a verified zero funding charge from an unavailable history. Reconcile hourly settlement timestamps against real account charges where paper and live are compared.

**Acceptance:** delayed candle within the same bar is retried once without duplicate orders; a missing candle prevents an entry; a gap after restart is replayed in order; an entry-candle stop cannot be silently ignored; unavailable mark/funding data does not produce a deceptively complete performance report.

## Phase 5 — Risk, configuration, and accounting controls

**Current gap.** `RiskService` uses realized closed-trade daily P&L and journal-derived starting capital, not intraday mark-to-market equity or total account exposure. The configured risk fraction is not a hard maximum loss under gaps or liquidation. Controller checks for open trades depend on the current mode's journal; changing execution mode, account allocation, or starting capital can invalidate assumptions about outstanding exchange exposure and historical replay (`PaperExecutionService.replay()` starts from current `PAPER_CAPITAL_USD`). Native stop/target placement does not itself establish a maximum loss.

**Where:** `sampleBot/src/risk/risk.service.ts`, `sampleBot/src/paper-execution/paper-execution.service.ts`, `sampleBot/src/journal/`, `controller/api/src/bots/bots.service.ts`, `controller/api/src/bots/bots.repository.ts`, `controller/web/`.

**How:**

- Introduce a versioned immutable capital-allocation record for each ledger and mode; never reinterpret historical balances using today's settings. Treat changes as explicit deposits/withdrawals or a new ledger epoch, with validated starting balance and tests across restart. Calculate paper equity, allocated exchange equity, realized and unrealized P&L separately.
- Require exchange-verified flat status **and** no unresolved intent or open protective order before switching modes, account, network, market, strategy, or allocation. Check both the old exchange allocation and the destination; a mode switch cannot hide an existing exchange position. Enforce guards in the bot at startup as well as in controller requests, including stale-controller and concurrent-change cases.
- Define portfolio/account-level constraints: total notional, margin utilization, simultaneous bot exposure, max drawdown, daily loss including unrealized P&L, price/mark deviation, spread, depth, volatility spikes, and funding exposure. Specify whether limits pause entries, require a verified flatten, or only alert. Include realistic gap/slippage stress: `RISK_PER_TRADE` is a sizing target, **not** a guaranteed loss cap.
- Keep financial accounting auditable: fees, funding per UTC settlement day, partial closes, external closures, realized vs unrealized P&L, and venue-to-journal reconciliation IDs. Use fixed decimal representation or integer exchange precision for quantities and monetary checks where floating-point tolerance can create false matches; explicitly test eight-decimal markets.

**Acceptance:** changing starting capital cannot corrupt replay; switching exchange to paper with outstanding live exposure is rejected even if the paper journal is flat; concurrent bots cannot exceed account-level exposure; eight-decimal partial reductions are detected; a daily loss breach includes current adverse mark-to-market and stops new entries.

## Phase 6 — Quantitative and release qualification

**Current gap.** Unit tests validate indicator and strategy behavior, not positive trading expectancy. The current EMA/ATR pullback uses an ATR-based initial stop and a fixed target; it has no time stop, trailing rule, or trend-reversal exit. Its nominal 1.5R target needs a win rate above 40% **before costs**, but actual break-even is higher after fees, funding, gaps, and execution. The rolling MongoDB candle cache is not an audit-grade research dataset.

**Where:** `strategies/src/ema-atr-pullback.ts`, `strategies/src/ema-atr-initialization.ts`, `strategies/docs/`, a separate versioned research dataset/backtest workspace, `sampleBot/src/execution/`, and the dashboard's strategy/performance pages.

**How:**

- Build a timestamped, immutable research dataset with data-source provenance, missing-bar flags, mark prices, funding rates, and executable book observations when available. Keep it separate from the rolling operational cache; define survivorship, revisions, and cross-network assumptions.
- Backtest event-by-event with no look-ahead: only closed 15m/5m information available at decision time; actual decision latency; order-side book depth and partial fills; mark-price stop triggers, stop-first intrabar ambiguity, trigger slippage, fees, and hourly funding. Use conservative bounds where intrabar ordering cannot be known.
- Pre-register parameters and acceptance thresholds before a held-out test. Report out-of-sample and walk-forward results across regimes, volatility buckets, funding environments, and liquidity levels: net expectancy, drawdown, tail loss, exposure duration, turnover, stop/target hit distribution, missed signals, execution shortfall, and uncertainty intervals. Avoid optimizing stop/target on the holdout set.
- Evaluate a time stop, trend invalidation, or trailing exit **only as separately versioned candidates** with independent qualification. Changing exit rules or the history profile requires a strategy version, reproducible report, and explicit deployment approval; do not silently change the baseline 200 trend / 120 entry profile.
- Paper forward-test with recorded decisions and compare against real testnet execution, while acknowledging testnet liquidity/behavior differs from mainnet. Then run a supervised, low-notional mainnet canary only after operational gates and explicit authorization; raise limits gradually against pre-set slippage, drawdown, and reconciliation thresholds.

**Acceptance:** an independently reproducible net-of-cost out-of-sample report, conservative sensitivity/stress results, and monitored forward evidence exist before any claim of a tradable edge. Passing engineering gates does not by itself imply profitability.

## Release gates and operator sign-off

**Gate A — no exchange orders:** all unit, integration, startup, failure-injection, and two-process tests pass. Every uncertain IOC and DB acknowledgement converges or enters a paged, entry-blocked state. Existing paper mode remains isolated and repeatable.

**Gate B — supervised testnet:** verify real exchange IOC partial fills, client-ID order status, trigger acceptance and cancellation, mark-trigger behavior, manual close, lost acknowledgements through a controlled proxy, DB failover, and restart. Validate stop coverage on the venue after each fault. Keep a documented kill/flatten procedure and human on call.

**Gate C — explicitly authorized mainnet canary:** separate credentials and account/network confirmation; fixed small allocation and leverage; single active bot instance; external alerts proven; venue and journal reconciled at startup and throughout the run. Monitor incident count, protection uptime, reconciliation lag, execution shortfall, daily mark-to-market drawdown, and strategy performance against pre-registered bounds. An automated rollback pauses entries; it must **not** claim to close exposure unless the venue confirms flat.

**Gate D — scale:** only after canary evidence across enough independent market conditions and a postmortem of every exception. Maintain runbooks, recovery drills, backups, access reviews, and incident ownership. Repeat qualification after changing exchange SDK semantics, order types, strategy parameters, risk controls, or MongoDB topology.

## Implementation status

Implemented and covered by tests:

- **Phase 1 (P0):** durable `execution_intents` written before the IOC, deterministic client IDs, compare-and-set transitions, majority-acknowledged writes, ambiguous acknowledgement recovered by client ID or frozen as `SUBMISSION_UNKNOWN`, idempotent journal appends, and a fencing-epoch ownership lease in `execution_leases`.
- **Phase 2 (P0):** exchange-first reconciliation (`positionSize` plus open protective orders) with `FLAT`, `PROTECTED`, `DEGRADED_PROTECTED`, `UNPROTECTED`, `UNVERIFIED`, and `DIVERGED` states; exit accounting that does not need a book; `EXTERNAL`/`LIQUIDATION` close reasons; `quoteSource`/`fundingUnavailable`/`candleUnavailable` provenance on journal events; partial protective exits recorded as `REDUCE` events with a residual position, pro-rata entry fee and freshly generated protection; and time-range fill history paged forward by venue trade id with fail-closed ambiguity handling.
- **Phase 3 (P0):** explicit runtime states, liveness (`/live`) separated from readiness and exposure (`/health`), database-outage entry revocation, startup reconciliation before Play, and deduplicated operator alerts through the process log plus an optional `ALERT_WEBHOOK_URL`.
- **Phase 4 (entry scheduling):** closed-candle-ID scheduling with publication grace, bounded retry, validity expiry, and a durable evaluation cursor; paper funding now fails visibly instead of silently charging zero.
- **Phase 4 (paper realism subset):** protective exits use configurable exit slippage, can model a first partial fill with a residual `REDUCE`, and record `exitPriceSource` (`trade_ohlc`/`venue_fill`/`unknown`). Unreadable exit history is a distinct `exit_history_unavailable` state that blocks entries. `MarketMonitorService` is started read-only and its freshness is exposed in `/status.marketMonitor`.
- **CI:** the Mongo-backed `sampleBot` integration suite runs in the `startup` CI job alongside the startup smoke tests.

Phase 5 (P1) controls implemented:

- An append-only, versioned `capital_allocations` chain per bot/network/market/mode. `PAPER_CAPITAL_USD` seeds only the first epoch; deposits and withdrawals are explicit epochs anchored to the last audited balance, and replay never rewrites historical trades.
- Controller scope-change guards require every journal scope to be flat, no unresolved intent, a fresh flat safety snapshot, and exchange-verified zero position/open orders for both old and destination markets. Exchange scope changes require that freshly published snapshot, so a legacy or offline bot cannot bypass venue verification. The bot independently blocks entries while another scope has exposure.
- Optional notional, margin-utilisation, drawdown, spread and ATR/price limits pause entries before sizing. Quantities and residuals use half-quantum tolerances that support eight-decimal markets, and close events record venue fill ids.
- Account-wide portfolio guard for exchange mode: `clearinghouseState` supplies total notional, margin, position count, account value and unrealized P&L; a Mongo mutex plus short-lived reservations makes the pre-entry check atomic across bots; the UTC-day equity baseline enforces `MAX_ACCOUNT_DAILY_LOSS`. A venue read failure blocks entries. `/status.portfolio` reports the last decision.

Phase 6 (P1) harness implemented under `research/`:

- Immutable dataset schema with provenance, hash, mark-price OHLC, funding, books, and explicit missing-bar flags.
- Deterministic event-by-event backtest with no look-ahead, latency, book-walk partial fills, stop-first entry-candle conservatism, mark/trade trigger provenance, fees and hourly funding.
- Pre-registration and mechanical gate that rejects tuning runs, hash or parameter mismatches, missing funding, unapproved trade-OHLC stops, open end-of-data trades, and weak pre-registered thresholds.
- Paper-versus-testnet comparison that keeps unmatched trades visible.

Still requiring human or independent evidence:

- **Phase 6 acceptance:** an independently sourced immutable holdout dataset, reproducible net-of-cost out-of-sample report, sensitivity/stress analysis across regimes, supervised testnet forward run, and explicit operator authorization. The harness cannot supply market evidence or a profitability claim.
- **Cross-bot portfolio controls:** account-wide notional, margin, position count and daily equity loss are guarded for cooperating bots on the same MongoDB/account. Mark-price deviation, funding-rate limits and bots using a different database or credentials remain outside the guard; per-bot spread/ATR limits and exchange margin are the current backstops.
- **Paper forward evidence:** record a supervised paper run and compare it with testnet using `research` `export-journal` and `compare`; no such evidence is claimed here.
- **Phase 4 paper realism:** mark-price trigger history, protective-exit book depth and liquidation modelling remain approximations. Paper exits are trade-OHLC, explicitly marked `exitPriceSource: "trade_ohlc"`; the safety core treats paper results as simulated, not exchange-equivalent.
- **Alert escalation:** alerts have process-log + webhook delivery with deduplication, but automated acknowledgement/escalation timers are not implemented. The runbook defines the manual owner/escalation procedure.

## Current validation notes

The workspace `npm test` suite passes, and the candle-cache, journal, observability, exit-cursor, intent/ownership and account-risk integration tests run against a local MongoDB (and in CI's `startup` job). The safety unit tests cover closed-candle scheduling, runtime entry revocation, exit-history revocation, reconciliation classifications and account-limit arithmetic. Failure scenarios for lost IOC response, lost journal acknowledgement, book outage during reconciliation, delayed candle evaluation, paper entry-candle stop, an eight-decimal partial reduction, a paper partial exit with a residual `REDUCE`, unreadable exit history, and account-guard reservation/fail-closed behavior were reproduced using in-memory fakes and real MongoDB. These are **not** claims of live exchange behavior. No real exchange orders were submitted during the review.
