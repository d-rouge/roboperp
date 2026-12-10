# Strategy Library: Architecture and Implementation Specification

Status: staged implementation. The framework-independent EMA/ATR signal rules,
indicators, parameter descriptor/shared validation, initialization/warmup, and
bot/controller configuration flow are implemented. The finalized incremental
feed/checkpoint API, risk isolation, and durable active processing remain future
stages. Initialization simulations do not activate new trading behavior.
Date: 2026-09-30.

This project contains a private TypeScript strategy package beside controller
and sampleBot, consumed through a local npm workspace. Public npm publication
is not required or planned.

This document defines implementation standards, proposed boundaries, and
decisions that must be resolved before migration. "Must" denotes a correctness
or safety requirement for the proposed design. "Recommended" denotes a design
choice that is not yet approved. Section 14 records agreed decisions and
collects the remaining open decisions. Section 15 finalizes technical contracts
and takes precedence over earlier conceptual examples.

The initial extraction moved the existing EMA/ATR calculations into this
package. It preserves the current paper-only bot adapter and saved settings.
The exported `strategyCatalog` lists the implemented strategy metadata; the
bot publishes only entries with an installed adapter. Currently it has one
entry, EMA / ATR pullback.
The later contracts below specify the target architecture, not current behavior.

For a clean install from the repository root, run `npm ci`, then
`npm run test:strategies` and `npm run build`. The bot's `npm test` builds the
package first and runs its existing integration-facing unit tests. No MongoDB
or exchange access is needed for the library tests. Package imports use the
public root, `./contracts`, and `./parameters` exports. The parameters export provides the browser-safe JSON Schema descriptor, shared
validation, defaults, and descriptor identity used by the bot, API, and dynamic
editor. Strategy evaluation stays outside the browser.

### Implemented initialization scope

The installed EMA/ATR definition exposes metadata, parameter validation, `init`,
and `warmup`. This is the initialization portion of section 15.1, not a claim
that the entire `StrategyDefinition` feed/recovery contract is active.
The existing signal adapter and paper runner remain in place.

The dashboard can edit desired algorithm parameters using the published
descriptor and simulate initialization through the bot with real Hyperliquid
history. The bot saves the report separately from its active configuration;
the returned candidate state is not installed as a trading checkpoint.
Warmup never returns an executable decision. The baseline seeds and 200/120
history profile in section 16.3 are preserved; the proposed convergence profile
in section 16.4 remains unapproved.

## 1. Goals and non-goals

The library should make strategies:

- Independent of NestJS, MongoDB, environment variables, and exchange SDKs.
- Reusable across compatible instruments, bots, tests, and historical replays.
- Deterministic, explainable, independently testable, and versioned.
- Explicit about data requirements, assumptions, and trading capabilities.
- Separate from order execution, account accounting, and portfolio risk limits.

Market independence does not imply universal suitability. The same algorithm
may behave differently across instruments, liquidity regimes, and costs.
Parameters are part of a strategy configuration, not a promise of portability
or profitability. Code correctness and investment performance are separate
acceptance criteria.

The first implementation should support the existing single-instrument,
single-position EMA/ATR strategy without adding real order execution. Do not
build a distributed plugin platform, general portfolio optimizer, arbitrage
engine, or automatic strategy marketplace for this migration.

## 2. Current implementation and migration baseline

The existing implementation lives in
[ema-atr-pullback.strategy.ts](../sampleBot/src/strategy/ema-atr-pullback.strategy.ts).
It uses a 15-minute EMA trend and 5-minute EMA/ATR pullback/breakout entries.
It currently depends on NestJS ConfigService and the bot's candle type.

The existing [strategy contract](../sampleBot/src/strategy/strategy.types.ts)
also embeds EMA/ATR-specific analysis fields. Those fields must not become
mandatory fields for unrelated future strategies.

The bot's [registry](../sampleBot/src/strategy/strategy.registry.ts) selects a
code-owned implementation by ID. MongoDB stores the catalog metadata, selected
ID, and configured parameters, not executable strategy code. This separation
must remain.

The current strategy produces entry signals. Paper execution, risk sizing,
stops, targets, and journal replay are handled by the bot. The current paper
simulation does not account for perpetual funding. These are baseline facts,
not evidence that the proposed richer contracts already exist.

The bot already has an internal [RiskService](../sampleBot/src/risk/risk.service.ts)
and [risk types](../sampleBot/src/risk/risk.types.ts). RiskService currently reads
ConfigService, accepts an EMA/ATR-specific signal, and computes paper entry
price, ATR-based stop, R-multiple target, and cost-aware sizing. It also checks
open positions, duplicate/stale signals, daily trade/loss limits, and cooldown.
Its cash/depth caps and quantity rounding are paper-model assumptions, not
evidence of implemented perpetual margin or liquidation calculations.

The first extraction must preserve existing indicator formulas, signal
semantics, risk and execution behavior, and saved settings. Adding new exit
semantics, funding accounting, or spot execution requires an explicit,
separately tested behavior change.

## 3. Ownership boundaries

| Component | Owns | Must not own |
| --- | --- | --- |
| Strategy library | Signal rules, strategy parameters and validation, data requirements, indicators, strategy state, diagnostics, declared exit policy where applicable | Network requests, database writes, exchange credentials, order submission, process scheduling |
| Bot orchestrator | Data acquisition, normalization, event ordering, lifecycle, installed catalog, strategy instance selection, state recovery | Reimplementation of strategy formulas |
| Internal bot risk module | Sizing, exposure and loss limits, allocation constraints, permission to act, protective overrides | Strategy signal generation, order submission, assuming every strategy intention should execute |
| Execution adapter | Order/fill lifecycle or paper simulation, venue constraints, rounding, liquidity checks, execution feedback | Changing the meaning of an intention without recording it |
| Accounting/journal | Authoritative positions, balances, fees, funding, realized and unrealized P&L, durable events | Treating a requested trade as a fill |
| Controller | Strategy selection, validated configuration, compatibility and operational status | Executing strategy code in the browser or choosing a strategy unknown to the bot |

Protective exits are enforceable independently of new entry decisions.
Stopping new entries must not disable protection of an existing position.
The strategy can request an exit, but risk controls may require one sooner.

Agreed: isolate risk evaluation within the bot now; do not create a standalone
risk npm package, risk microservice, or plugin catalog in this iteration.
The bot supplies explicit inputs to the calculation and owns persistence and
operational enforcement. A separate reusable package can be extracted when
another bot or a backtest runner actually needs it.

## 4. Strategy identity, metadata, and parameters

Each exported strategy definition must provide:

- A stable ID, human-readable name, and concise description.
- An implementation version and parameter/state schema versions.
- Validated, typed parameters with documented units, defaults, and constraints.
- A declaration of required data and capabilities, derived from parameters.
- A factory that creates isolated strategy instances or explicit initial state.
- An explanation of entry rules, exit ownership, and known limitations.

Keep algorithm parameters separate from bot allocation, credentials, polling
intervals, and exchange settings. A moving-average period belongs to the
strategy; an API retry delay does not.

Validation must cover cross-field constraints, not just individual ranges:
for example, slow EMA period must exceed fast EMA period. Reject unknown
parameters rather than silently ignoring misspellings. Defaults must be
explicit and applied consistently by the library and configuration boundary.

Agreed: the library exposes parameter metadata before strategy
initialization, the bot publishes it for its installed strategies, and the
controller dynamically generates the selected strategy's configuration form.
Metadata includes parameter names, types, descriptions, defaults, required
status, units where applicable, and constraints. The bot validates configuration
through the library before initialization; UI validation is not authoritative.

Use one authoritative JSON Schema 2020-12 descriptor, Ajv validation, and the
declarative cross-field constraints in section 15.2. Derive parameter types
from the schema and use the shared validator in the bot, API and editor.
Do not maintain contradictory per-consumer validators.

An implementation version identifies strategy behavior; an npm package
version identifies a release of the library, which may contain many strategies.
Record both, plus a canonical parameter hash, for reproducibility.

The bot must publish the catalog actually installed and usable on that bot.
The controller must not advertise strategies just because they exist in a
newer library release elsewhere. Unknown or incompatible saved IDs must
produce an actionable error, not a fallback to a different implementation.

## 5. Instrument independence and capability compatibility

Agreed: keep spot and perpetual distinct in strategy compatibility. Each
strategy must explicitly declare whether it supports spot, perpetual, or both;
support for one does not imply support for the other. Shared indicators and
identical signal rules may reuse code; this distinction does not require
duplicating implementations.

Separate three concepts:

1. Algorithm: rules operating on normalized data.
2. Instrument: symbol, venue, product, price/quantity conventions, and calendar.
3. Execution/account mode: allowed directions, exposure, margin, and constraints.

Use an instrument identity that distinguishes venue, network, and product.
BTC spot and BTC perpetual are different instruments even if prices are
similar. Testnet and mainnet observations must never be mixed.

Agreed: capability declarations rather than scattered spot/perpetual
conditionals. Examples include opening long exposure, opening short exposure,
and requiring a funding data stream. Capabilities can depend on configuration:
a long-only variant may be compatible where a long/short variant is not.

Ordinary unlevered spot supports selling owned inventory, not opening an
uncovered short. Perpetuals introduce contract specifications, margin,
liquidation, and funding. Linear and inverse contracts also have different
P&L formulas. The adapter/accounting layer must identify supported conventions;
unsupported contracts must be rejected, not approximated as linear spot.

Strategy compatibility and account permission are different checks: an
algorithm may support shorts while a particular bot is prohibited from
opening them. Both checks must pass.

A funding-based strategy legitimately requires perpetual-specific information.
Do not erase financially meaningful differences to claim universal abstraction.
Do not silently remove the short side of a strategy: expose that as an explicit
validated configuration or variant.

## 6. Market-data contract and temporal correctness

### 6.1 Declarative requirements

The strategy declares requirements; the bot fulfills them. For example:

```text
Streams:
  trend: closed 15-minute candles, history derived from slow EMA settings
  entry: closed 5-minute candles, history derived from EMA and ATR settings
Evaluation:
  once per newly closed entry candle, after required streams are synchronized
```

Each requirement must state:

- Stream identity and timeframe, with explicit duration/alignment semantics.
- Whether only closed candles are accepted.
- Minimum history for calculation and the recommended initialization history.
- Evaluation trigger, freshness tolerance, and required cross-stream alignment.
- Required optional fields, such as volume or funding observations.

The number of bars should be computed from parameters rather than duplicated
as unexplained constants in the bot.

The agreed conceptual initialization flow is:

1. Read parameter metadata without initializing a strategy.
2. Select a strategy and validate its configuration, including configurable
   timeframe(s) and algorithm parameters or explicit defaults.
3. Initialize the logical instance and obtain its derived data requirements.
4. Have the bot retrieve and normalize history for the selected instrument.
5. Pass history and an explicit availability cutoff to warmup.
6. Receive serializable state and readiness: warming_up with missing history,
   blocked with a reason, or ready. Warmup emits no executable intentions.

Section 15.1 defines the init, warmup, and feed signatures. A timeframe alone
is not sufficient when algorithm parameters affect history requirements.
Do not force the existing two-timeframe EMA/ATR strategy into the
single-timeframe EMA crossover example.

### 6.2 Candle and event semantics

Normalize timestamps to UTC epoch milliseconds. Define a candle as the interval
`[openTime, closeTime)`, with closeTime at the exclusive end boundary. Adapters
must translate venue-specific inclusive timestamps where necessary.

Validation must include ordered, unique intervals; valid OHLC relationships;
finite values; applicable price domains; and nonnegative volume when supplied.
Do not manufacture zero volume when it is unavailable. Document whether volume
is base units, quote units, or contracts.

Carry both market event time and observed/available time in replay provenance.
A candle ending at time T cannot be used before it has actually become
available. At a 5-minute decision boundary, only use 15-minute candles already
closed and available at that decision.

Missing expected bars are a data-quality issue, not synthetic flat candles.
Distinguish gaps from scheduled market closures using an explicit calendar.
The initial supported instruments may use a 24/7 calendar; do not assume every
future instrument does.

### 6.3 Gaps, revisions, and duplicate delivery

The bot must identify duplicate, stale, missing, revised, and out-of-order data.
It must stop new entries when required data cannot be trusted, report why,
and follow a defined recovery policy. Position protection remains a separate
responsibility and may itself be degraded if quotes are unavailable.

Historical backfill may rebuild indicator state, but must not execute missed
historical trades. Revised historical candles require a documented rebuild
policy and a revision marker; do not silently rewrite past decisions.

No wall-clock timer or subscription belongs inside the strategy package.
Polling frequency is a transport concern; evaluating on a new closed candle
is a strategy concern.

### 6.4 Agreed incremental feed and recovery policy

After warmup, the bot supplies each newly closed candle in chronological
order to the same logical strategy instance. The library updates indicators
and strategy memory incrementally rather than repeating warmup. The bot
deduplicates delivery; duplicate input must not advance state or cause a
second executable decision.

A successful observation before candle close is not a substitute for the
final candle when the next fetch fails. On acquisition failure, retain the
last committed input watermark; do not feed incomplete data or advance it.
The bot retries with bounded backoff and rate-limit awareness, records the
failure, and exposes data delay operationally. Recovery fetches all missing
intervals after the watermark, not just the newest candle, and validates
closure, continuity, and ordering before processing.

A slightly delayed candle may still produce an entry only within an explicit,
tested lateness tolerance and with sufficiently fresh execution prices.
Beyond that tolerance, or when multiple candles have accumulated, process
backfill to recover state without executable historical entries, then wait
for the next eligible newly closed candle. Exact retry limits and lateness
tolerances remain open; they must not emerge accidentally from polling.

Agreed: distinguish candle delivery lateness, executable quote age, and
intention validity. Define and test separate limits using measured feed
availability/latency and the supported strategy configuration, not a universal
fraction of the timeframe. Preserve current timing checks during extraction;
they are a baseline, not universal defaults. Never interpolate missing candles
to authorize an entry.

New entries remain blocked while required data is untrusted. Existing-position
protection remains independent; report degraded protection when its own quotes
are unavailable. The paper model must not invent an intrabar path or fills
through missing observations.

The single-stream example defines this flow, not a universal one-timeframe
restriction. Multi-stream synchronization remains subject to section 6.1.

### 6.5 Agreed candle cache and retention boundaries

The bot persists normalized recent candles in an expiring cache, separate
from strategy checkpoints and the decision/execution journal.

- Candle identity includes venue, network, instrument, price source, timeframe,
  and candle open time. Writes must be idempotent.
- Preserve observation/availability timestamps and identify revisions; do not
  silently replace inputs already used for decisions.
- Derive retention from the required cold-start history and supported recovery
  horizon, with a margin, and retain at least seven days per stream as the
  initial operational baseline. Increase this when history/recovery needs
  require it; validate storage volume and costs. Seven days is not a guarantee
  of recoverability. Two days is not a universal default: at 15 minutes
  it contains 192 candles, fewer than an illustrative 200-candle warmup
  requiring 50 hours.
- Use a separate BSON date field for MongoDB TTL expiry. Expiration is
  asynchronous cleanup, not a freshness or readiness check.
- Do not apply the candle cache's short TTL to the active checkpoint or trading
  journal. Keep the active checkpoint without a short expiry and retain several
  compatible prior checkpoints with the inputs needed to replay from them.
  The exact prior-checkpoint count remains an operational setting; storage and
  recovery mechanisms are fixed in sections 15.5 and 15.6.
- Apply no TTL to decisions, configuration/version records, or the trading
  journal in the initial paper phase. Review growth and archival requirements
  before prolonged use. Reproducing decisions older than the candle cache
  additionally requires their input provenance and a valid starting state;
  keeping trade records alone is insufficient.

Checkpoints and cached candles are complementary: a fresh EMA seed from a
recent window need not reproduce the original running EMA. If retained data
and a compatible checkpoint cannot cover recovery, fetch the missing history
or report that recovery is blocked rather than claiming readiness.

Keep indicator values required for continuation in state and useful
diagnostics in decisions; a separate collection of every indicator value is
not required by this design. When the source revises a previously used candle,
preserve the revision trail, suspend new entries, and rebuild affected state
from a valid point. Do not rewrite past decisions or trades as if the corrected
data had been known at the time. Sections 15.5 and 15.6 define checkpoint
selection and revision/replay storage. MongoDB behavior is documented in the
[TTL index reference](https://www.mongodb.com/docs/manual/core/index-ttl/).

## 7. Lifecycle and state

Recommended lifecycle:

1. Validate parameters, instrument compatibility, and execution permissions.
2. Recover the bot's authoritative position and pending execution state.
3. Resolve required streams and fetch point-in-time valid history.
4. Initialize indicators and strategy state without executable intentions.
5. Declare readiness only when all required streams and indicators are ready.
6. Process ordered live/replay events and produce decisions.
7. Feed authoritative execution/position updates back into subsequent decisions.
8. Persist the resulting state and decision for each processed candle as
   described below; recover explicitly on restart.

Agreed startup/restart policy: after readiness, wait for the next eligible
newly closed candle before opening a new position. Do not enter from the last
historical candle used for warmup, even if it appears recent. Reconcile actual
positions and pending execution first; protection of an existing position does
not wait for a candle close. Introduce this policy as an explicit, tested
behavior change after the baseline extraction if current behavior differs.

EMA and Wilder ATR depend on initialization. Specify seed formulas and history
lengths. "Enough bars to return a number" is not the same as convergence.
For an EMA with alpha = 2 / (period + 1), a seed difference decays by
`(1 - alpha)^k` after k updates; any convergence target must state its scale
and tolerance rather than inventing a universal warmup count.

Agreed: derive SMA history from the full rolling window and any preceding
values required for signals. For recursive indicators such as EMA and ADX,
define seeds and verify a numerical tolerance against a longer reference
history. There is no universal 200-candle warmup. Preserve existing EMA/ATR
initialization first; changes to its history or seeds require separate
behavior-change tests. Exact convergence tolerances remain to be determined.

Incremental calculation must agree with batch calculation from the same seed
and history within a declared numerical tolerance. Recomputing a rolling
window with a new seed is not automatically equivalent.

Keep state isolated per strategy instance. No mutable global state shared
between bots. Separate:

- Reconstructible indicator state.
- Strategy-specific memory, such as an armed setup or bars since entry.
- Authoritative bot state, including positions, pending orders, and processed
  decision identifiers.

State restoration must check strategy version, parameter hash, instrument,
schema version, and input checkpoint. Incompatible state must trigger a
defined migration or rebuild, not silent reuse. Rebuilding indicators must
not discard the actual open position.

### 7.1 Agreed serializable checkpoint model

The library returns serializable strategy state alongside each processed
candle's decision and diagnostics. It performs no database writes. The bot
persists the state after warmup and at each subsequent processed candle,
including no-action decisions and recovery updates.

Conceptually (the precise object-argument signature is in section 15.1):

```text
feed(previousState, candle, context)
  -> nextState + decision + diagnostics
```

Treat nextState as a candidate until persistence is confirmed. Explicit state
transitions are the selected API in section 15.1; do not implement mutable
instances whose hidden state can advance before a successful write.

The bot-owned checkpoint envelope identifies:

- Strategy instance, implementation version, and state schema version.
- Instrument, venue/network, and stream/timeframe identities.
- Active configuration reference and parameter hash.
- Last processed input watermarks and a monotonic checkpoint revision.
- Library-owned indicator state and strategy-specific memory.

State must contain enough information to continue the chosen algorithms, not
just their most recent displayed values. An SMA needs its rolling window or
equivalent sufficient state; EMA crossover logic needs seeded averages and
the preceding relationship between them. Positions, pending execution, and
balances remain authoritative bot/accounting data, not inferred strategy fills.

The active checkpoint has no short cache TTL. Restore it only after checking
compatibility, recovering authoritative bot state, and reconciling pending
execution. Replay subsequent inputs under the recovery policy in section 6.4.

## 8. Evaluation input and output

### 8.1 Input

Provide immutable normalized data, an explicit evaluation time, strategy state,
and the actual relevant position/execution snapshot. Strategies requiring
costs or account information must declare those requirements.

The package must not call Date.now(), read process.env, fetch data, or mutate
caller-owned inputs during evaluation. Randomness, if ever introduced, requires
an explicit seeded source and recorded seed.

### 8.2 Output

Use a discriminated result, not an ambiguous nullable signal:

- `warming_up`: insufficient initialization, with required/missing history.
- `ready`: a valid decision, including an explicit no-action outcome.
- `blocked`: required data or context is unusable, with a machine-readable reason.

Unexpected implementation faults must surface as errors at the bot boundary,
with operational visibility. They must not be converted to "no signal".

For the agreed initial one-position model, the contract supports:

- `enter_long`
- `enter_short`
- `exit_position`, referencing the position it intends to close
- `none`

"Sell" is insufficient: it could reduce a long, close a long, or open a short.
An opposite entry intention must not implicitly close or reverse a position.
The strategy must explicitly request exit of the actual position. Only after
confirmed closure may it request another entry on a subsequent eligible
evaluation. The existing EMA/ATR strategy remains entry-only during extraction;
contract support for exits does not invent exit rules for it.

The initial model is one active instrument and one net position per bot:
long, short, or flat. Do not add to an existing position, average into it,
or accept new entries while an entry or exit is pending. Repeated same-side
intentions do not increase exposure; record the reason for rejecting them.
Partial reductions, pyramiding, target exposure, and multiple positions are
outside the initial scope and require contract changes if introduced.
This excludes intentional partial exits, not the possibility of partial fills
at a future exchange. Real execution remains disabled unless such execution
outcomes are handled explicitly.

Every decision should include a stable reason code, decision time, input
watermarks, and strategy-specific diagnostics. Common output types must not
require EMA fields from an RSI strategy. Keep diagnostic payloads typed and
bounded rather than an unrestricted dump of internal state.

Executable intentions need deterministic identity and a validity window or
expiry rule. Identity should scope at least strategy instance/version,
configuration, instrument, trigger event, and intended action/position.
Exact encoding is an implementation decision.

### 8.3 Execution feedback and idempotency

An intention can be accepted, rejected, pending, filled, partially filled,
canceled, or expired. Strategy state must not assume a fill just because an
intention was emitted. The current paper engine may support only a subset;
unsupported execution modes must remain explicit.

The bot must suppress duplicate execution across retries and restarts using
durable identifiers and state reconciliation. Deterministic signal IDs alone
do not guarantee exactly-once execution across a database and an exchange.
An uncertain outcome must be reconciled before resubmission.

Agreed persistence order for each newly processed candle:

1. Validate and idempotently persist the normalized input.
2. Compute candidate state and decision from the committed checkpoint.
3. Atomically persist the next checkpoint, decision, and any pending intention.
4. Only after confirmed persistence, consider execution, subject to risk,
   freshness, permissions, and intention expiry.
5. Persist the actual execution outcome and reconcile uncertain results.

Step 3 uses a multi-document transaction on a required MongoDB replica set,
with collections and indexes specified in section 15.5. Checkpoint revision
checks and deterministic identifiers prevent duplicate advancement and resolve
uncertain write acknowledgements. A standalone deployment blocks the new runner,
not a fallback to non-atomic writes.

If persistence fails or its outcome is unknown, do not open new exposure or
advance the confirmed checkpoint. Reconcile durable state before retrying.
This does not disable independent protection of existing positions. Committing
an intention does not make a future exchange request atomic with the database
and does not guarantee exactly-once execution.

Initial scope remains one active executor per bot. The library is not a
distributed locking service. Supporting concurrent executors later requires
ownership/fencing and reconciliation in the bot infrastructure.

## 9. Exits, risk, funding, and accounting

### 9.1 Exit ownership

Distinguish:

- Strategy exits: invalidated thesis, reverse signal, time exit, trailing rule.
- Strategy trade geometry: proposed stop distance or target when part of the
  algorithm, with a clearly defined price reference.
- Risk overrides: allocation/exposure limits, loss limits, emergency controls.
- Execution mechanics: reduce-only behavior, order type, rounding, slippage.

A risk layer may veto entry or force exit; the strategy cannot bypass it.
Reject a trade whose mandatory protections cannot be represented or enforced.

Agreed: every approved entry requires a defined, enforceable protective stop.
The strategy may supply its invalidation level; otherwise an explicit supported
bot protection policy must supply it. No improvised fallback is allowed.
A take-profit target is optional at the contract level. Preserve the current
EMA/ATR paper policy, including its ATR stop and R-multiple target.

For the initial version, stop and target levels, when present, remain fixed
for the trade. Trailing stops and dynamic level updates are deferred. Define
the entry-price reference and gap/fill handling precisely; a stop level is not
a guaranteed fill price or maximum loss.

Evaluate paper protection on every new valid executable quote, independently
of candle-close signal evaluation. Use bid for long exits and ask for short
exits, with the simulator's documented costs. Quote acquisition frequency and
maximum acceptable quote age remain to be measured, specified, and tested.
Report protection degradation during missing quotes rather than inventing
intrabar execution. Future real execution must separately assess venue-native
protection and distinguish its trigger price from the eventual fill.

### 9.2 Agreed internal risk module boundary

Risk management is mandatory; only standalone packaging is deferred. Reuse
the existing bot risk module rather than introducing a parallel evaluator.
Keep strategy rules, risk evaluation, and execution as distinct responsibilities.

The strategy may propose trade geometry when it belongs to its rules. The
bot's risk module determines whether an entry is permissible and how much
exposure is allowed; the bot/executor applies and maintains the protections.
Do not silently move a strategy's mandatory invalidation level to make sizing
fit a budget. Reduce size or reject; if no strategy stop is supplied, require
an explicit supported protection policy. Section 9.1 fixes the initial stop,
target, and quote-driven protection policy; sections 15.1, 15.4 and 15.8 define
geometry and the supported paper execution model. Quote timing thresholds
remain to be measured and configured.

Define typed, explicit inputs for the internal evaluator:

- Strategy intention, identity, validity, and proposed geometry where applicable.
- Active risk configuration and its capital/risk denominator.
- Authoritative balance/equity, allocated capital, positions, relevant loss
  history, and pending exposure/reservations supported by the execution model.
- Timestamped executable prices, liquidity and cost assumptions, instrument
  conventions, and applicable venue constraints.
- Explicit evaluation time and context revision/watermarks for revalidation.

Only require fields that the selected policy actually needs; reject unsupported
models and report missing required data rather than manufacturing margin,
funding, or liquidation values. Preserve the initial paper model's explicitly
limited economics.

The target result distinguishes:

- Approved: permitted quantity, price assumptions, required protections,
  relevant constraints, and context/validity information.
- Rejected: an explicit policy reason.
- Blocked: missing, stale, or unusable required context.

Unexpected faults remain errors at the bot boundary. A compatibility adapter
may retain the current allowed/plan result during extraction; do not silently
change existing operational error handling.

Keep calculation functions free of database, network, environment, and
wall-clock access. The existing NestJS service may remain as a thin adapter
that resolves configuration/context and calls these functions. The bot owns
state collection, persistence, scheduling, execution, and enforcement.

Mandatory risk checks compose as constraints: one policy cannot override
another policy's veto. Do not build a selectable risk-plugin framework.
Future margin/leverage policies require explicit supported contract models
and tests; they are not part of the behavior-preserving extraction.

Approval is contextual, not permanent. Before acting, the bot must check its
validity and reevaluate if price, exposure, pending execution, or time has
invalidated its assumptions. Serialize decisions per bot and account for
approved pending exposure when that execution lifecycle is supported; a
reservation must not be counted again once replaced by an actual position.
Persist risk outcomes and link them to strategy decisions and actual execution.

Entry gates must not prevent risk-reducing protection of an existing position.
Risk overrides may require exit even without a new strategy signal; this does
not define or enable new strategy exit rules during extraction.

Independent per-bot evaluation cannot enforce shared-account limits atomically.
Do not claim multi-bot portfolio protection without a separate coordination
design. A risk microservice or shared account allocator is outside this scope.

### 9.3 Normalized economics

P&L is useful context, not a substitute for product capabilities or position
information. Expose economic components separately, with currency, timestamp,
valuation basis, and an explicit sign convention:

- Realized trading P&L, before costs.
- Unrealized price P&L on the remaining position.
- Trading fees paid.
- Settled funding cash flows, signed positive when received.
- Accrued but unsettled funding, if reliably available and clearly estimated.
- Estimated costs of closing, distinct from costs already incurred.

For a simple linear position with quantity q and direction s (+1 long,
-1 short), unrealized price P&L is `s * q * (valuationPrice - entryPrice)`.
This is not a formula for inverse contracts or all portfolio accounting.

A position's estimated net result if closed combines its realized and
unrealized price P&L, signed funding cash flows, fees, and estimated closing
costs. Define allocation of these components for partial exits before
supporting them. Avoid double-counting slippage already included in fill
prices or spread already included in an executable bid/ask valuation.

Account equity may already include settled costs and funding; do not subtract
them again when applying equity-based limits. Define the denominator of every
percentage: entry notional, allocated capital, current equity, or initial risk
R are not interchangeable. Leverage can change return on margin without
changing price return.

Funding rates need interval, sign, settlement time, and valuation rules.
A quoted current or predicted rate is not a realized funding cash flow.
Unknown funding is not zero funding. Risk logic dependent on unavailable
economics must report that limitation and follow a defined policy.

The first extraction must continue to identify the existing paper model as
excluding funding; it must not label existing P&L as funding-inclusive.

## 10. Numerical precision and operational safety

Use documented tolerances for indicators; reject NaN and infinities. Financial
execution quantities, tick rounding, minimum notionals, and monetary ledger
precision belong to the execution/accounting layer with explicit decimal or
fixed-point rules. Do not rely on generic floating-point equality for money.

The bot must distinguish desired configuration from the active configuration
loaded by the running instance. Record the active version/hash on every
decision. A pending restart must not make logs claim that newly saved settings
are already active.

Strategy switching while a position is open requires an ownership policy.
Recommended initial policy: reject switching until flat, paused, and without
pending execution; apply after restart. Do not let a new implementation inherit
an old position accidentally.

Logs and journal records should allow reconstruction of why a decision was
made, why risk rejected it, and what actually executed. Record data freshness,
watermarks, reason codes, versions, and relevant cost assumptions. Do not log
credentials. Diagnostic logging is not a substitute for durable execution
records.

## 11. Testing and research validation

### 11.1 Library tests: no bot, database, or network

Test at least:

- Parameter boundaries and cross-field validation.
- Indicators against independently calculated fixtures, including seed behavior.
- Long, short, no-action, equality/boundary, and zero-volatility cases.
- Warmup/readiness transitions and no executable historical replay.
- OHLC validation, incomplete bars, gaps, revisions, duplicates, and stale data.
- Multi-timeframe availability and evaluation ordering.
- Batch/incremental equivalence from identical history and seeds.
- Input immutability, instance isolation, deterministic repeated evaluation.
- State snapshot/restore and incompatible checkpoint rejection.
- Position-aware behavior without assuming requested trades were filled.

Use fixed timestamps and deterministic fixtures. Prefix invariance is a useful
lookahead test: changing data unavailable at decision time must not change
earlier decisions. When state or indicators intentionally depend on all prior
history, preserve that history in the test rather than changing its seed.

### 11.2 Bot integration tests

Use controllable fake strategies to test orchestration independently:

- Requirement fulfillment and normalized event delivery.
- Selection, parameter loading, compatibility, and pending-restart behavior.
- Pause semantics and continued position protection.
- Risk vetoes, sizing, execution feedback, and journal consistency.
- Duplicate delivery, restart recovery, pending/uncertain execution outcomes.
- Data failures and explicit errors rather than success-shaped fallbacks.
- Failed close-time fetch after a successful pre-close observation, delayed
  delivery within and beyond tolerance, and multi-candle backfill without
  retroactive entries.
- Persistence failure or uncertain acknowledgement before execution, restart
  from the committed checkpoint, and duplicate suppression after recovery.
- Cache expiry with insufficient recovery history and rejection of incompatible
  or incomplete checkpoints.
- Startup/restart waiting for a new candle after readiness, while existing
  position protection continues on valid quotes.
- Explicit position-referenced exit, no implicit reversal or same-side position
  increase, and no entry while execution is pending.
- Mandatory stop, optional target in the generic contract, fixed levels, and
  paper protection using bid/ask on each valid quote independently of candles.
- Independent candle-lateness, quote-age and intention-expiry boundaries.
- Seven-day minimum candle retention extended for longer history requirements,
  prior-checkpoint replay, and revision rebuild without rewriting past trades.

Test the internal risk calculation independently of NestJS, MongoDB, and market
APIs. Capture existing long/short sizing, fees/slippage, stop/target geometry,
rounding, liquidity/capital caps, limits, cooldown, duplicate and stale-signal
behavior as regression fixtures. For the richer contract, test rejected versus
blocked outcomes, required protections, expired approvals, pending exposure
accounting, and protection continuing while new entries are blocked. Add these
tests alongside each explicitly introduced behavior, not as claims that the
current implementation already supports it.

Do not run the entire bot merely to prove that an EMA formula is correct.
Also retain integration tests using the real package to detect contract drift.

### 11.3 Backtests: economic validation, not unit tests

Use the same strategy implementation in historical replay and the bot.
Vary the data/execution adapters, not the signal rules.

Research must document:

- Data source, instrument universe, timestamps, revisions, missing data, and
  point-in-time availability.
- Decision-to-execution latency: a candle-close signal cannot assume execution
  at a price observed before that signal could exist.
- Spread, fees, slippage, liquidity/capacity, funding, and execution constraints.
- Intrabar ambiguity: OHLC cannot establish whether stop or target was touched
  first. Use finer data or a declared conservative policy, never an optimistic
  invented path.
- Chronological train/validation/test separation, walk-forward evaluation,
  and purging/embargo where overlapping labels or holding horizons require it.
- All tried configurations, not just winners, and the risk of multiple-testing,
  selection bias, survivorship bias, and overfitting.
- Parameter stability, adverse-cost scenarios, gaps, outages, and regime changes.

Report net results, maximum drawdown and duration, turnover, exposure, trade
count, holding periods, cost/funding attribution, and tail losses. If using
Sharpe, Sortino, or confidence intervals, state sampling, annualization, and
dependence assumptions. Win rate alone is not evidence of profitability.
Small or highly dependent samples require explicit uncertainty.

Do not set universal profitability thresholds in this architecture document.
Research acceptance thresholds must be defined before inspecting held-out
results. Passing tests or a backtest does not establish future profitability.
Paper forward testing adds operational evidence, not proof of real fill quality.

## 12. Package design and delivery

Current package layout (additional contracts and fixtures are future stages):

```text
strategies/
  README.md
  package.json
  tsconfig.json
  src/
    index.ts
    contracts.ts
    parameters.ts
    indicators.ts
    ema-atr-pullback.ts
  test/
    ema-atr-pullback.test.mjs
```

Keep the package private initially, with explicit exports, TypeScript
declarations, and an ESM build compatible with the current consumers. Avoid
deep imports into unpublished source paths. Add runtime dependencies only
when needed; framework and exchange dependencies do not belong here.

Use the root npm workspace and single lockfile specified in section 15.7.
Package builds must precede consuming bot builds in development and CI. Test
the packaged artifact and imports, not only source-relative imports that hide
missing output or declaration files.

The package provides `build`, `typecheck`, and `test` scripts. Full bot lifecycle
and restart integration tests are still required for subsequent stages.

## Specification chapters

The remaining chapters live in dedicated documents:

- [Implementation gates](./docs/implementation-gates.md) - section 13, the
  incremental delivery plan and its acceptance criteria.
- [Technical contracts](./docs/technical-contracts.md) - sections 15 and 16, the
  normative contracts and the timing/warmup proposal.

Sections 1-12 above keep the architecture, boundaries, and market-data
contracts; later chapters are normative targets, not descriptions of current
behavior.
