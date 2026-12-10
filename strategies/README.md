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

## 13. Incremental implementation and acceptance gates

1. Resolve the initial contract and the priority decisions in section 14.
2. Capture representative current EMA/ATR outputs as regression fixtures.
3. Create the private package and extract indicators, parameter validation,
   normalized types, and EMA/ATR rules without changing signal semantics.
4. Move direct strategy tests into the package; preserve bot integration tests.
5. Add a thin bot adapter for configuration, time, data requirements, and the
   existing execution contract. Introduce richer contracts incrementally.
6. Import the installed catalog from the package and publish its metadata and
   active version through the bot, preserving existing IDs and saved settings.
7. Verify packaging, library tests, bot tests, controller contracts, and a
   paused paper-mode startup. Keep rollback-compatible settings/journal data.
8. Introduce new exit behavior, timing policies, funding, or other products
   only as explicit follow-up changes with their own tests.

Extraction is accepted only when:

- The library builds and tests without NestJS, MongoDB, or network access.
- The bot consumes the package through its public exports.
- Identical baseline inputs/configuration preserve existing outputs.
- New generic contracts do not force unrelated strategies to expose EMA/ATR.
- Unsupported data/capabilities and invalid configuration fail explicitly.
- Existing saved selection, pause behavior, and paper journal remain compatible.
- No real trading, funding support, or profitability claim is implied.

### 13.1 Implementation handoff for the next agent

Read [agent.md](../agent.md) first. Project content stays in English. This
document records the target design beyond the initial signal extraction. When
further implementation is requested,
use the following work order and distinguish extraction from behavior changes.

| Step | Deliverable | Verification / completion condition |
| --- | --- | --- |
| 1. Re-establish baseline | Inspect the existing strategy, registry, risk service/types, paper executor, journal, settings API/editor, and build/deployment setup; capture current configuration and regression fixtures | Existing bot tests pass, or pre-existing failures are documented; no assumptions from illustrative strategies replace current behavior |
| 2. Implement agreed contracts | Implement section 15 types, JSON Schema/Ajv parameter validation, compatibility checks and root workspace wiring | Contracts match finalized decisions; numeric operating policies are measured and explicitly configured |
| 3. Extract strategy package | Move existing EMA/ATR rules and indicators behind public exports with a thin bot adapter | Same inputs, seeds, parameters, and history reproduce baseline signals; both existing timeframes remain supported |
| 4. Wire configuration end to end | Publish installed parameter metadata through the bot catalog and controller API; render dynamic fields; validate before init | Defaults, unknown parameters, cross-field errors, unsupported settings, active versus saved configuration, and existing saved IDs/settings are tested |
| 5. Implement lifecycle and recovery | Derived history requirements, warmup, ordered incremental feed, deduplication, gap recovery, readiness and operational status | No historical executable entries; missing/revised/stale inputs are visible; selected timing policies have targeted tests and explicit rollout |
| 6. Implement durable processing | Candle cache, compatible checkpoints, atomic checkpoint/decision/pending-intention commit and restart reconciliation | Fault-injection tests cover failed/uncertain writes and restart at each persistence/execution boundary; retention covers agreed history/recovery needs |
| 7. Isolate internal risk calculation | Refactor the existing risk service to supply explicit inputs to testable calculations; preserve its facade where useful | Baseline quantities, costs, geometry and vetoes are unchanged; no separate risk package or new margin/liquidation model |
| 8. Integrate and verify | Connect strategy decisions to the bot risk module and paper executor; persist linked outcomes and preserve position protection | No entry bypasses risk; approved pending exposure is accounted for where supported; pauses/data/DB failures do not silently disable protection |

These are staged deliverables, not permission for one unreviewable rewrite.
Step 7 may follow the baseline independently; steps 5, 6, and 8 require explicit
behavior-change tests beyond a signal-preserving package extraction.

The six behavioral policies in Decision 5 and technical contracts in Decision 6
are requirements, not remaining alternatives. Implement them in explicit tested
stages; do not mix new startup/exit behavior into the baseline extraction.
Before enabling the relevant stage, measure and configure concrete convergence,
retry/lateness/freshness limits and quote acquisition frequency. Validate
history-driven extensions to the seven-day cache and select prior-checkpoint
retention counts. The user confirms that local and production MongoDB are
replica sets; use the supplied connection configuration without provisioning
or reconfiguring database infrastructure.

New EMA/ATR-specific exit rules remain a separate strategy behavior decision,
not part of this extraction. Gap execution uses fresh modeled quotes without
inventing fills at missed historical stop levels, as specified in section 15.8.

Do not invent numeric thresholds or silently convert remaining recommendations
into approved behavior. Resolve behavioral decisions with the user; document
technical choices and their tests before relying on them.

EMA crossover and Bollinger/ADX are discussion examples only. Do not add either
as a new shipped strategy, claim a most-profitable BTC strategy, enable spot
execution, or add funding accounting as part of this handoff. Preserve the
existing perpetual-only paper behavior and use section 14 as the decision log.

Validation when code implementation is authorized:

- Strategy package: add and run independent build/typecheck/tests and verify
  the packaged public imports, not only source-relative imports.
- Bot changes: run `npm test` in sampleBot (includes build and bot tests).
- Controller changes: run `npm run build`, `npm run lint`, and
  `npm run test:e2e` in controller.
- Integration: verify a paused paper-mode startup and restart recovery in an
  isolated test setup; do not change shared running services or place orders.

Documentation-only updates do not require application builds or test runs.

## 14. Design decisions and remaining discussion

### 14.1 Agreed decisions

#### Decision 1: Keep spot and perpetual distinct

Agreed on 2026-09-30:

- Spot and perpetual are distinct strategy compatibility categories.
- Each strategy explicitly declares support for spot, perpetual, or both.
  Compatibility with one product must not be inferred from the other.
- This distinction does not require code duplication: common indicators and
  identical signal rules may be shared. Product-specific trading rules remain
  explicit.
- The initial extraction retains perpetual-only execution for the existing
  strategy; spot remains read-only. This decision does not enable spot trading
  or change existing signals.

Section 15.3 finalizes the capability contract. Future spot execution remains
outside scope; declaring product support does not implement an executor.

#### Decision 2: Dynamic strategy parameter forms

Initially accepted provisionally on 2026-09-30; finalized by Decision 6:

- The library exposes each strategy's parameter metadata without requiring an
  initialized instance.
- The bot publishes this metadata for the strategies it actually has installed.
- After strategy selection, the controller dynamically renders the relevant
  configuration fields instead of requiring a dedicated form for each strategy.
- Metadata describes parameter names, types, descriptions, defaults, required
  status, units where applicable, and constraints.
- The bot uses the library's authoritative validation before passing the
  configuration to initialization. Form validation assists the user but does
  not replace library validation.
- The strategy derives its warmup history requirements from the validated
  configuration and its initialization policy; the user does not choose an
  arbitrary warmup candle count.

For illustration, an EMA crossover strategy could expose a timeframe, a fast
period defaulting to 20, and a slow period defaulting to 50, with positive
integer periods and a slow period greater than the fast period. These are
examples, not approved strategy defaults or a new strategy implementation.

Decision 6 and sections 15.1-15.3 finalize schema technology, catalog metadata,
timeframe compatibility, shared validation and the initialization/warmup API.
This documentation update is not an implementation authorization.

#### Decision 3: Incremental feed, recovery, and durable state

Agreed on 2026-09-30:

- After warmup, process newly closed candles incrementally in order, with
  duplicate suppression and no substitution of pre-close observations.
- The bot retries failed acquisition and recovers missing intervals. Permit
  delayed entries only within an explicit tolerance; beyond it or after a
  multi-candle interruption, recover without historical entries and wait for
  the next eligible newly closed candle.
- The library returns serializable candidate state, decision, and diagnostics.
  The bot owns persistence, saving the initial warmup checkpoint and each
  processed candle's resulting state.
- Persist input first, then atomically commit checkpoint, decision, and any
  pending intention before considering execution. Do not advance confirmed
  state or open new exposure on failed or uncertain persistence.
- Keep an expiring candle cache separate from durable checkpoints and the
  trading journal. Size retention for warmup and recovery with a margin, not
  a fixed two-day assumption.
- Preserve independent position protection and report degraded data/protection;
  do not invent fills or assume requested intentions executed.

Sections 6.4, 6.5, 7.1, and 8.3 specify these boundaries. Decision 5 resolves
startup and initial retention; Decision 6 finalizes API and atomic storage.
Numeric retry/lateness thresholds still require measurement. These are future
design requirements, not implemented behavior or
authorization to change the existing paper engine during extraction without
the explicit, tested migration steps in section 13.

#### Decision 4: Internal bot risk module now; separate library later

Agreed on 2026-09-30:

- Strategies propose intentions and optional strategy-owned trade geometry;
  the bot owns risk sizing, limits, approval, and operational protection.
- Keep risk evaluation logically isolated and independently testable within
  the existing bot risk module. Supply explicit data/configuration rather than
  performing I/O inside risk calculations.
- Define the input/output boundary now; defer a standalone risk npm package,
  public package versioning, distribution, microservices, and plugin systems.
- Extract a reusable risk package only when another bot or backtest runner
  actually needs it. Do not duplicate the evaluator in those consumers.
- Preserve existing paper risk behavior during extraction. Introduce new risk
  policies or economics only as explicit, separately tested changes.

Sections 3 and 9.2 define ownership. Decision 5 refines protection policy;
section 15.4 finalizes the internal risk types. Section 13.1 is the implementation
handoff; this decision does not mark any code as done.

#### Decision 5: Six initial trading and operational policies

All six proposals accepted on 2026-09-30:

1. **Entry and exit intentions:** support enter_long, enter_short,
   exit_position referencing the actual position, and none. An opposite signal
   is not an automatic exit/reversal. Require confirmed closure and a subsequent
   eligible evaluation before another entry. Keep the existing EMA/ATR strategy
   entry-only during extraction; do not invent strategy-specific exit rules.
2. **Protection:** require an enforceable stop for every entry, supplied by
   strategy geometry or an explicit bot protection policy. Targets are optional
   in the generic contract. Initially keep levels fixed, with no trailing or
   dynamic updates, preserving the existing ATR/R paper policy. Check paper
   protection on every new valid executable quote: bid for long exits, ask for
   short exits, with modeled costs. Stop prices are not guaranteed fills.
3. **Startup/restart:** after warmup/readiness, wait for the next eligible newly
   closed candle. Do not trade the final historical candle. Reconcile positions
   and pending execution first; existing-position protection must not wait.
4. **Position model:** one active instrument and one net position per bot, with
   no additions, averaging, pyramiding, intentional partial exits, or automatic
   reversal. Block entries while entry/exit execution is pending and explain
   ignored same-side signals. Future real partial fills need explicit support.
5. **Timing and warmup:** distinguish candle lateness, quote age, and intention
   expiry. Derive numeric limits from measured feed behavior and strategy
   requirements, not a universal timeframe percentage. Use full required SMA
   windows and explicitly seeded recursive indicators with tested convergence
   against longer reference history. No universal candle count; preserve the
   existing EMA/ATR calculations before separately testing changes.
6. **Retention and revisions:** start with at least seven days of candles per
   stream, extended for warmup/recovery needs and validated against storage
   costs. Keep the active checkpoint without short expiry and several compatible
   predecessors with replay inputs. Initially apply no TTL to decisions,
   configuration/version records, and trade journals; review archival before
   prolonged use. Older decision replay needs inputs and starting state beyond
   the cache. Preserve candle revisions, block entries while rebuilding affected
   state from a valid point, and never rewrite historical decisions/trades.

Sections 6-9 contain the operational details. Numeric retry/freshness/convergence
limits, quote acquisition frequency and prior-checkpoint count still require
operational calibration. Decision 6 finalizes API/storage and replay mechanisms.
Seven days is an operational baseline, not proof that all recovery histories fit.
These policies do not authorize application changes in this documentation task.

#### Decision 6: Technical contracts and testnet paper profile

Finalized on 2026-09-30 at the user's request:

- Pure, synchronous init/warmup/feed functions with explicit serializable state,
  typed results and runtime state validation (section 15.1).
- JSON Schema 2020-12, Ajv 8, schema-derived types and a constrained declarative
  cross-field language shared by bot, API and dynamic editor (section 15.2).
- Static products plus configuration-derived requirements, checked against
  instrument, stream, executor and account capabilities (section 15.3).
- A pure internal bot risk evaluator with typed inputs, contextual approvals,
  explicit rejections/blocks and durable reservations (section 15.4).
- MongoDB replica-set transactions, versioned collections, compare-and-swap
  checkpoints, an intention outbox and atomic paper fill/account writes
  (section 15.5). Local and production replica-set infrastructure is supplied
  by the user; no topology migration is required.
- Strict binding/hash validation on restoration, explicit version-pair migrations,
  safe rebuilds with provenance and no implicit state reuse (section 15.6).
- One private root npm workspace, one root lockfile and explicit build order;
  no separate risk package (section 15.7).
- Hyperliquid BTC linear perpetual testnet market data with paper execution,
  explicit currencies, decimal v2 accounting, excluded funding, and no claimed
  margin/liquidation model (section 15.8). No real testnet orders are enabled.

### 14.2 Remaining open decisions

The architecture and seven technical choices are finalized in section 15.
The following operating values or future scope still need evidence/decisions:
Section 16 records the timing/retry and warmup proposal for validation; its
numbers are not approved runtime defaults.

| Priority | Decision | Recommended starting point | Why it matters |
| --- | --- | --- | --- |
| P0 | Quote acquisition and timing thresholds | Measure and configure quote frequency/age, candle lateness, entry validity and bounded retry values | Avoids accidental timing behavior derived from polling |
| P1 | Convergence tolerances and history lengths | Preserve EMA/ATR baseline first, then test explicit seed/reference-history policies | Thresholds affect readiness and decisions |
| P1 | Retention capacity and archival operations | Size history-driven cache extensions, prior-checkpoint counts and eventual archive capacity | Seven days and no initial journal TTL are policies, not a storage-capacity guarantee |
| P2 | Additional strategy-specific exits | Define and test separately if new EMA/ATR exit rules are requested | Generic exit support must not invent trading rules |
| P2 | Spot, funding and real execution | Separate product/execution projects; keep v1 testnet paper limitations explicit | Data compatibility is not economic or execution support |
| P2 | Backtest harness and research gates | Separate runner using the same library; define acceptance criteria before optimization | Avoids duplicated formulas and selection bias |
| P2 | Broader models | Defer multiple assets, partial reductions, target exposure, and leverage-aware execution | They require richer accounting and execution contracts |

The central boundary is:

> The strategy declares what it needs and what it intends.
> The bot supplies trustworthy data, determines what is allowed, executes or
> simulates it, and reports what actually happened.

## 15. Finalized technical contracts

Decided on 2026-09-30. This section resolves the seven technical choices:
API, parameter schemas, compatibility, persistence, versions, npm workspace,
and initial economics. It is the normative target for implementation; the
the signal rules have been extracted, but the finalized API has not yet been
implemented. Preserve the extraction baseline first,
then introduce the explicitly identified behavior changes with regression and
fault-injection tests. Remaining numeric operational thresholds are listed in
section 14.2, not silently supplied by these contracts.

### 15.1 Strategy API and serializable state

Use synchronous, deterministic functions and explicit immutable state, not a
mutable strategy instance that can get ahead of durable storage. A logical
instance is identified by the bot-assigned instance ID and configuration.
No function below performs I/O, reads a clock, or returns a Promise.

The following TypeScript is the target public contract. All input objects are
recursively readonly in implementation; all JSON values are validated as finite,
serializable data. Epoch milliseconds and counters must be safe integers.
Decimal strings use canonical base-10 notation, without exponent notation.

```typescript
type JsonValue = null | boolean | number | string
  | readonly JsonValue[] | { readonly [key: string]: JsonValue };
type JsonObject = { readonly [key: string]: JsonValue };
type Decimal = string;
type Direction = "long" | "short";
type Product = "spot" | "perpetual";
type Timeframe = "5m" | "15m";
type DiagnosticValue = null | boolean | number | string;
type Diagnostics = Readonly<Record<string, DiagnosticValue>>;

interface Issue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}
type Validation<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly Issue[] };

interface Instrument {
  readonly id: string;
  readonly venue: string;
  readonly network: "testnet" | "mainnet";
  readonly symbol: string;
  readonly product: Product;
  readonly payoff: "spot" | "linear" | "inverse";
  readonly baseCurrency: string;
  readonly quoteCurrency: string;
  readonly settlementCurrency: string;
  readonly quantityUnit: "base" | "contracts";
  readonly contractMultiplier: Decimal;
}
interface ParameterConstraint {
  readonly left: string;
  readonly operator: "gt" | "gte" | "lt" | "lte";
  readonly right: string;
  readonly code: string;
  readonly message: string;
}
interface ParameterDescriptor {
  readonly schema: JsonObject;
  readonly constraints: readonly ParameterConstraint[];
  readonly order: readonly string[];
  readonly units: Readonly<Record<string, string>>;
}
interface StrategyMetadata {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly implementationVersion: string;
  readonly parameterSchemaVersion: number;
  readonly stateSchemaVersion: number;
  readonly products: readonly Product[];
  readonly parameters: ParameterDescriptor;
}
interface StreamRequirement {
  readonly id: string;
  readonly timeframe: Timeframe;
  readonly priceSource: "trades";
  readonly requiredFields: readonly ("open" | "high" | "low" | "close" | "volume")[];
  readonly minimumBars: number;
  readonly warmupBars: number;
  readonly seedPolicyId: string;
}
interface Requirements {
  readonly streams: readonly StreamRequirement[];
  readonly triggerStreamId: string;
  readonly directions: readonly Direction[];
  readonly requiresFunding: boolean;
  readonly calendar: "24x7";
}
interface StrategyBinding {
  readonly instanceId: string;
  readonly strategyId: string;
  readonly implementationVersion: string;
  readonly parameterSchemaVersion: number;
  readonly stateSchemaVersion: number;
  readonly parametersHash: string;
  readonly instrumentId: string;
}
interface Setup<P extends JsonObject> {
  readonly binding: StrategyBinding;
  readonly instrument: Instrument;
  readonly parameters: P;
  readonly requirements: Requirements;
}
interface Candle {
  readonly instrumentId: string;
  readonly streamId: string;
  readonly openTime: number;
  readonly closeTime: number;
  readonly observedAt: number;
  readonly revision: string;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume?: number;
}
interface Watermark {
  readonly openTime: number;
  readonly closeTime: number;
  readonly revision: string;
}
interface StrategyState<S extends JsonObject> {
  readonly binding: StrategyBinding;
  readonly phase: "warming_up" | "ready";
  readonly watermarks: Readonly<Record<string, Watermark>>;
  readonly data: S;
}
interface PositionSnapshot {
  readonly positionId: string;
  readonly instrumentId: string;
  readonly direction: Direction;
  readonly quantity: Decimal;
  readonly entryPrice: Decimal;
  readonly openedAt: number;
}
interface ExecutionSnapshot {
  readonly revision: number;
  readonly observedAt: number;
  readonly position: PositionSnapshot | null;
  readonly pending: readonly {
    readonly intentionId: string;
    readonly action: "enter_long" | "enter_short" | "exit_position";
    readonly status: "pending" | "approved" | "executing" | "uncertain";
  }[];
}
interface EvaluationContext {
  readonly asOf: number;
  readonly execution: ExecutionSnapshot;
}
type PriceLevel =
  | { readonly kind: "absolute"; readonly price: Decimal }
  | { readonly kind: "distance"; readonly distance: Decimal };
interface Geometry {
  readonly stop: PriceLevel;
  readonly target?: PriceLevel;
}
type Intention =
  | { readonly action: "none" }
  | { readonly action: "enter_long" | "enter_short"; readonly geometry?: Geometry }
  | { readonly action: "exit_position"; readonly positionId: string };
interface Decision {
  readonly triggerId: string;
  readonly evaluatedAt: number;
  readonly reasonCode: string;
  readonly intention: Intention;
  readonly diagnostics: Diagnostics;
}
interface MissingHistory {
  readonly streamId: string;
  readonly requiredBars: number;
  readonly receivedBars: number;
}
type WarmupResult<S extends JsonObject> =
  | { readonly status: "ready"; readonly nextState: StrategyState<S> }
  | { readonly status: "warming_up"; readonly nextState: StrategyState<S>;
      readonly missing: readonly MissingHistory[] }
  | { readonly status: "blocked"; readonly issues: readonly Issue[] };
type FeedResult<S extends JsonObject> =
  | { readonly status: "ready"; readonly nextState: StrategyState<S>;
      readonly decision: Decision }
  | { readonly status: "blocked"; readonly issues: readonly Issue[] };
interface StrategyDefinition<P extends JsonObject, S extends JsonObject> {
  readonly metadata: StrategyMetadata;
  validateParameters(raw: unknown): Validation<P>;
  init(input: {
    readonly instanceId: string;
    readonly parameters: unknown;
    readonly instrument: Instrument;
  }): Validation<Setup<P>>;
  warmup(input: {
    readonly setup: Setup<P>;
    readonly history: Readonly<Record<string, readonly Candle[]>>;
    readonly context: EvaluationContext;
  }): WarmupResult<S>;
  feed(input: {
    readonly setup: Setup<P>;
    readonly state: StrategyState<S>;
    readonly candles: readonly Candle[];
    readonly mode: "active" | "recovery";
    readonly context: EvaluationContext;
  }): FeedResult<S>;
  validateState(raw: unknown, setup: Setup<P>): Validation<StrategyState<S>>;
}
```

`init` validates parameters, materializes defaults, computes the canonical
parameter hash, checks instrument compatibility, and returns requirements.
The bot then verifies requirements against its actual data/execution permissions.
Calling `validateParameters` first supports the editor but never bypasses
validation in `init`. Get metadata directly from the installed definition.
Publish the named contract types through ./contracts; package-root definitions
expose concrete parameter/state types rather than casting arbitrary JSON.
ValidateState must run each definition's versioned runtime state schema as well
as the common envelope checks; decoding JSON alone is not state validation.

`warmup` consumes a complete supplied history snapshot, not an append-only
chunk. On insufficient history, the bot fetches a larger snapshot and calls it
again; it does not append the returned warming_up state. A blocked result has
no candidate state. A ready result is checkpointed before active evaluation.
Warmup cannot return an executable decision.

`feed` is incremental. The single-timeframe case supplies one candle; the
array supports synchronized multi-stream batches without a second API.
The bot orders deliveries by close time, collects required streams closing at
the same boundary, and calls feed once per boundary. A non-trigger-stream
update yields none with reason `stream_update`. Evaluate at most once for each
trigger candle, only when every required stream has its latest eligible closed
bar. Older larger-timeframe bars remain in state; never use an unclosed bar.
No candle may have observedAt or closeTime later than context.asOf.

In recovery mode every decision is none with reason `recovery_update`, while
indicator state advances. It cannot arm a trade for automatic delayed execution.
Missing required intervals, unexpected revisions, duplicate or out-of-order
input reaching the library produce blocked issues without advancing state.
Normal bot deduplication happens before feed; revisions follow the rebuild
path. Implementation faults throw and are surfaced by the bot.

Only ready state with matching binding may enter feed. The bot checks the
actual execution snapshot before each evaluation; no requested fill is stored
as an actual position. V1 strategies must derive position-dependent behavior
from that snapshot; strategies needing a separate fill-event state machine are
not supported by this contract yet. Non-reconstructible strategy memory cannot
be invented during warmup after a lost checkpoint.

Define triggerId from stream identity, close time, and input revision set.
The bot creates decisionId as SHA-256 of canonical JSON containing instance
binding, processing epoch, triggerId, and mode. Evaluation wall time is recorded
but is not part of identity. Derive intentionId from decisionId, action, and
positionId where applicable. Record the full inputs and hashes alongside IDs.
The bot sets entry expiry to the trigger close plus its configured entry-validity
limit; strategy evaluation does not silently extend expiry on retries.

### 15.2 Parameter schema and dynamic editor

Choose JSON Schema draft 2020-12 and Ajv 8 in strict mode. Add dependencies only
when implementing manifests. Use a shared browser-safe parameter module exported
by the strategy package; it contains schema validation and form metadata, not
exchange clients or strategy evaluation in the browser.

The initial schema subset is flat objects with named scalar properties:
boolean, string, integer, number; enums, numeric inclusive/exclusive bounds,
string length/pattern, required properties, title, description, and default.
Set additionalProperties to false. Do not support arbitrary remote references,
executable schema content, nested conditional forms, or custom widget code.
Reject unsupported schema/editor features visibly rather than hiding fields.

Represent cross-field comparisons in ParameterDescriptor.constraints. left and
right are declared numeric property names; the four operators in section 15.1
are the entire initial language. For an EMA crossover example:

```json
{
  "left": "slowPeriod",
  "operator": "gt",
  "right": "fastPeriod",
  "code": "slow_period_must_exceed_fast",
  "message": "Slow period must exceed fast period."
}
```

A single shared validateParameters engine copies input, applies declared defaults
only to absent properties, runs schema validation without coercion/removing
unknown keys, then evaluates constraints. Null and empty input are not missing
defaults. Ajv must not mutate caller objects. Numeric form parsing is explicit;
invalid or empty required numeric fields remain validation errors, not zero.
Derive strategy parameter types from the schema with json-schema-to-ts; do not
maintain unrelated manual parameter interfaces or per-consumer validators.

Publish the descriptor, strategy/package versions, schema version, descriptor
hash, and compatibility status in the installed bot catalog. The React editor
maps booleans to checkboxes, enums to selects, numbers to numeric inputs, and
strings to text inputs, respecting order and units. Display field and cross-field
errors by path; never execute metadata as JavaScript or render it as raw HTML.
The API runs the same generic validator against the bot's published descriptor;
the bot revalidates with its installed definition before init. A saved descriptor
version/hash mismatch requires refresh and explicit revalidation, not silent
reuse of stale UI defaults. Preserve active versus desired configuration.

### 15.3 Compatibility and data declarations

Separate static product declarations in metadata from requirements computed by
init. Never infer long-only mode merely to make a long/short strategy fit.
An explicit validated parameter may select directions and alter requirements.

The bot publishes capabilities with these exact fields:

| Field | Meaning |
| --- | --- |
| instrument | Full Instrument identity and verified venue metadata |
| executionMode | paper in v1 |
| economicModel | paper-linear-v1 |
| allowedDirections | Explicit account/bot permissions, independent of strategy support |
| candleStreams | Supported timeframe, price source and fields per instrument |
| fundingHistory | false initially |
| strategyExits | Whether the installed executor handles position-referenced exits |
| protection | Fixed stop support, optional fixed target, quote-driven exit valuation |

Compatibility is the intersection of strategy declarations, normalized data
support, executor support, economic model, and account permissions. Return a
list of machine-readable issues; incompatible strategies remain visible with
reasons but cannot be activated. Recheck before startup/restart and after
configuration changes, not only in the UI.

Initially support Hyperliquid BTC linear perpetual testnet data with paper
execution, base-asset quantities, multiplier 1, and USDC-denominated settlement
as verified against venue metadata. Reject inverse, contract-count quantities,
unverified settlement conventions, spot execution, and funding-dependent rules.
Mainnet data support already present in the bot is not removed or silently
switched; this iteration's acceptance environment is explicitly testnet paper.
New profiles must identify their network; never reinterpret an existing journal.

The first adapter exposes 5m and 15m traded-price OHLC streams on a UTC 24/7
calendar. Timeframes align to epoch multiples of duration; closeTime is exclusive.
Required volume must carry its verified base-unit convention; absent volume is
not synthesized. Adding a timeframe or price source requires adapter and
contract tests, not merely adding a UI option. Keep the current EMA/ATR trend
and entry streams, including their declared roles.

Persist numeric operational policies with the active bot configuration:
candleMaxLatenessMs per trigger stream, quoteMaxAgeMs, entryValidityMs,
retryMaxAttempts, retryBaseDelayMs, and retryMaxDelayMs. Validate positive finite
limits, bounded retry settings, and entryValidityMs no greater than accepted
candle lateness. Keep warmupBars and seedPolicyId in library requirements.
Exact production values need measurement; for the baseline adapter use existing
configured values where semantics match, never an invented global default.

### 15.4 Internal risk API and approval lifecycle

Use an internal pure function, not a new package or plugin registry:

```typescript
interface Money {
  readonly amount: Decimal;
  readonly currency: string;
}
interface RiskPolicy {
  readonly version: string;
  readonly riskPerTrade: Decimal;
  readonly maxDailyLoss: Decimal;
  readonly maxDailyTrades: number;
  readonly cooldownUntil: number | null;
  readonly quoteMaxAgeMs: number;
  readonly entryValidityMs: number;
  readonly feeRate: Decimal;
  readonly slippageRate: Decimal;
  readonly fallback: {
    readonly kind: "atr";
    readonly stopMultiplier: Decimal;
    readonly targetR: Decimal;
  } | null;
}
interface RiskInput {
  readonly decisionId: string;
  readonly intentionId: string;
  readonly intention: Exclude<Intention, { readonly action: "none" }>;
  readonly signalCloseTime: number;
  readonly expiresAt: number;
  readonly asOf: number;
  readonly instrument: Instrument;
  readonly execution: ExecutionSnapshot;
  readonly policy: RiskPolicy;
  readonly account: {
    readonly revision: number;
    readonly availableBalance: Money;
    readonly allocatedCapital: Money;
    readonly realizedDailyNetPnl: Money;
    readonly tradesOpenedToday: number;
    readonly reservedEntryNotional: Money;
    readonly reservedEntryFees: Money;
  };
  readonly quote: {
    readonly id: string;
    readonly eventTime: number;
    readonly observedAt: number;
    readonly bid: Decimal;
    readonly ask: Decimal;
    readonly bidSize: Decimal;
    readonly askSize: Decimal;
  };
  readonly constraints: {
    readonly quantityStep: Decimal;
    readonly minimumQuantity: Decimal;
    readonly minimumNotional: Money;
  };
  readonly protectionInputs: { readonly atr: Decimal } | null;
}
type ApprovedPlan =
  | { readonly action: "enter_long" | "enter_short";
      readonly quantity: Decimal; readonly estimatedFillPrice: Decimal;
      readonly estimatedFee: Money; readonly stop: Decimal;
      readonly target: Decimal | null }
  | { readonly action: "exit_position"; readonly positionId: string;
      readonly quantity: Decimal; readonly estimatedFillPrice: Decimal;
      readonly estimatedFee: Money };
type RiskResult =
  | { readonly status: "approved"; readonly plan: ApprovedPlan;
      readonly validUntil: number; readonly contextHash: string;
      readonly policyVersion: string }
  | { readonly status: "rejected"; readonly code: string;
      readonly details: Diagnostics }
  | { readonly status: "blocked"; readonly issues: readonly Issue[] };

declare function evaluateRisk(input: RiskInput): RiskResult;
```

The existing RiskService becomes the adapter for this function. Strategies do
not need mandatory ATR diagnostics: the existing strategy's bot adapter supplies
its typed ATR to the configured fallback policy. Other strategies must supply
geometry or have a supported protection adapter; no ATR fabrication.
An omitted geometry invokes only the explicitly configured fallback. A supplied
stop without a target means no target; do not silently add the fallback target.
Distance levels are positive absolute quote-price distances from the estimated
fill; resolve direction explicitly. Targets must be favorable and stops adverse
to the entry, finite, and positive for supported BTC instruments.

V1 uses current balance for the per-trade risk budget and configured initial
allocated capital for the daily-loss threshold, preserving baseline semantics.
Check units/currencies. Include estimated entry/stop-exit fees and modeled
slippage in sizing, then apply cash/depth caps and quantity rounding. Do not
describe this conservative cash cap as a real margin model. The legacy adapter
preserves the current five-decimal quantity rounding during extraction; any
venue-derived step/minimum change is a named behavior-change stage.

Entry policy violations return rejected; absent/stale/unsupported necessary
context returns blocked. Malformed contracts and internal faults throw. An exit
must match the current position and close no more than its quantity; entry loss,
cooldown, or capital gates must not veto a valid risk-reducing exit. Insufficient
exit liquidity blocks the paper fill and raises visible degraded protection;
it does not fabricate partial fills. Existing paper protections remain active
while strategy decisions are paused.

Approval includes a hash of quote, account/execution revisions, instrument,
policy and intention inputs. Store the post-reservation account/execution
revisions as the expected execution fence as well. The bot checks expiry,
that fence and the underlying assumptions immediately before execution;
changes other than its own recorded reservation/status transition require
reevaluation. A validUntil for an
entry is the earlier of intention expiry and quote eventTime + quoteMaxAgeMs.
An expired strategy exit needs reevaluation on the actual position and fresh
quote; independent protective exits do not inherit stale entry expiry.

Persist approval and a cash/fee reservation with compare-and-swap on account
revision in the transaction described below. A reservation belongs to one
intention, is not a fill, and is released on rejection/cancel/expiry or replaced
atomically by the actual paper position. Unknown outcomes remain reserved until
reconciled. The single-position gate considers other outstanding intents, not
the current intent's own pending record. No concurrent new entry is allowed.
On reapproval, replace the same intention's reservation atomically and exclude
it from its own available-budget calculation; do not accumulate reservations
on retries. Derive daily counters/P&L on UTC day boundaries and retain current
cooldown semantics in the baseline adapter.

### 15.5 MongoDB transactions, collections, and recovery

Choose multi-document transactions, not a growing single document holding an
entire decision history. The user confirmed on 2026-09-30 that local MongoDB
already runs as a replica set and the production connection will also target
a replica set. Repository compose configuration is not evidence of the active
deployment topology. Use the supplied connection configuration; replica-set
provisioning, topology migration, and connection-string changes are not work
items for this implementation.

Retain normal connection/transaction error reporting and never fall back to
non-atomic writes. Application schema/journal migration still requires a backup
and documented rollback, but no database infrastructure migration is needed.
Do not delete volumes, reset collections, or reconfigure shared databases.
Transaction tests must use an isolated test database on a replica set without
altering the user's deployment.

Use these new collections, all with explicit schemaVersion and bot/instance
scope where relevant. Leave legacy paper_events and signal_decisions readable;
do not mix differently shaped documents into their strict schemas.

| Collection | Contents and keys | Retention |
| --- | --- | --- |
| strategy_configurations | Immutable validated strategy/risk configuration, descriptors and hashes, instrument and economic profile; unique configuration hash | No initial TTL |
| market_candle_revisions | Immutable normalized candle, logical stream/open-time identity, content revision/hash, first observedAt, expiresAt; unique instrument/stream/openTime/revision | Date TTL, at least seven days, extended for required recovery |
| strategy_heads | One current checkpoint per instance: binding, package version, epoch, revision, candidate state promoted on commit, readyAt, watermarks, lastCommitId | No TTL |
| strategy_checkpoints | Immutable state snapshot per instance/epoch/revision, input and config references, commitId | Current plus prior compatible checkpoints; coordinated cleanup only |
| strategy_decisions | Immutable decision, input revisions, asOf/execution context, processing mode, reasons and hashes; unique decisionId and instance/epoch/trigger/mode | No initial TTL |
| strategy_intentions | Transactional outbox: unique intentionId, decisionId, action/position reference, expiry, status, approval, attempts and result reference | No initial TTL |
| risk_evaluations | Immutable evaluation attempt and result/context hash linked to intention; unique evaluationId | No initial TTL |
| paper_accounts | One authoritative paper projection per bot/profile: revision, balances, position, reservations, applied-event watermark | No TTL |
| paper_execution_events | Immutable v2 OPEN/CLOSE and operational outcomes with unique eventId/intentionId fill identity, positionId, economics and reason | No initial TTL |
| strategy_replay_inputs | Deduplicated immutable input/context blobs and warmup/rebuild manifests referenced by decisions/checkpoints, keyed by content hash | No initial TTL |

Store money/quantities as canonical decimal strings at the boundary and in v2
documents. Keep millisecond timestamps as integers; TTL expiresAt is a BSON
Date. Candle identity includes venue/network/product via instrumentId and price
source/timeframe via the immutable stream descriptor. Content hashes exclude
retrieval timestamps so repeated fetches of identical content are idempotent.
Revised values produce new versions; never overwrite the old revision.
Reference retained replay blobs before TTL can remove their cache originals.
This deliberately separates a seven-day operational cache from audit inputs;
monitor archive growth rather than claiming the TTL bounds all storage.
Keep snapshots bounded and store replay history as content-addressed chunks,
not unbounded arrays in a checkpoint or outbox document. Store attempt records
in risk_evaluations rather than appending them indefinitely to an intention.

Use Node driver's/Mongoose session transaction support with primary reads,
snapshot readConcern and majority writeConcern. All participating writes must
use the same session; prohibit parallel operations inside a transaction.
Transaction callbacks perform database operations only, never data fetches,
clock-dependent calculations, or exchange requests.

Processing protocol:

1. Persist validated candle revisions and required replay input blobs idempotently
   before evaluation. Read the committed head and account revision; compute the
   candidate outside the transaction using those immutable inputs.
2. In one transaction, compare-and-swap the head revision (or create it for
   initial warmup), insert the immutable checkpoint and decision, and insert
   an intention with status pending when action is not none. Guard the account
   revision with a conditional write that increments an evaluationFence field;
   a snapshot read alone would allow a concurrent account update/write skew.
   A no-action or recovery
   update still commits its state and decision. Warmup commits its initial
   checkpoint and manifest without a trade intention.
3. On confirmed commit, promote in-memory state. On a revision conflict reload
   and recompute. On uncertain commit query by deterministic commit/decision
   identity and reconcile; do not create a new identity or blindly resubmit.
4. The bot consumes only committed pending intentions. Evaluate risk on current
   context. In a second transaction guard head/binding and account revision
   with conditional writes (increment a head activationFence when only checking),
   insert risk evaluation, update intention status, and reserve approved entry
   exposure. Rejections/blocks are durable outcomes, not failed signals.
5. In paper execution, revalidate approval, then atomically insert the unique
   execution event, update paper account/position and release the reservation,
   and mark the intention filled. Simulated fill values are fixed before this
   transaction; retries cannot recalculate a different fill under the same ID.
   A conflict requires fresh evaluation before a new attempt, never a second fill.

Use stable unique indexes as well as revision checks. On transient transaction
errors use bounded driver-supported retry; on an unknown commit result retry
commit/reconcile, not external effects. A process-local mutex serializes bot
work, but database compare-and-swap remains required. Uncertain or executing
intentions block new exposure until reconciled. Expired unexecuted intentions
are atomically expired and their reservations released.

Risk-blocked intents cannot execute. Reevaluate only transient missing/stale-data
blocks while still valid and after fresh context; record each attempt.
Rejected or expired entry intentions are terminal, not revived on restart.
Protective exits have their own durable, position-referenced intent IDs derived
from position, protection reason and quote identity. They bypass entry-only
gates, but never pretend a fill occurred when storage or quotes are unavailable.

At migration, pause entries, require no open/pending position for cutover, replay
and validate the legacy journal, and create a v2 opening checkpoint/account
linked to that immutable journal watermark. Do not replay the old and new
journals twice into balances. Preserve legacy history/read paths and starting
capital attribution. No automatic paper balance reset to a new testnet profile.
After cutover the v2 journal is authoritative and account state is a transactional
projection. A future real adapter requires external order reconciliation;
these database transactions do not provide exactly-once exchange execution.

### 15.6 Versioning, restoration, and migration

Pin exact strategy package releases in consumer manifests and the root lockfile.
Use SemVer for the package and each strategy implementation; record integer
parameter/state schema versions, contractVersion 1, risk policy version and
economic model version. Any algorithm, seed, or signal behavior change bumps
the strategy implementation version, even when the TypeScript signature matches.

Compute SHA-256 over RFC 8785 canonical JSON of normalized, default-materialized
parameters. Hash risk configuration, requirements/seed policy and economics
separately; configuration identity includes all hashes plus instrument, network,
strategy version and operating policy. Financial decimal strings must be
normalized first; reject non-finite numbers. These hashes are identity checks,
not a replacement for keeping the actual configuration.

Restore only if runtime state validation passes and strategy implementation,
parameter hash, state schema, instrument/network, requirements/seed policy and
economic profile match. Also verify checkpoint/input hashes and committed
head/account/outbox consistency. Record package provenance; a package update
that leaves this strategy version/contracts unchanged does not itself invalidate
state. Never choose the nearest compatible-looking strategy ID.

V1 supplies no implicit state migration. Explicit future migrations must be
registered for an exact source/target pair, pure, versioned, independently
tested, and applied only while paused with no pending execution. Preserve the
original checkpoint and append migration provenance. Parameter/strategy changes
require flat, paused, no pending execution, a new instance/configuration epoch,
warmup, and next-candle entry readiness.

For corrupted/incompatible indicator state with unchanged configuration, try a
verified compatible prior checkpoint and replay retained inputs in recovery mode.
If none exists, warm up from verified history only when strategy memory can be
safely reconstructed from history and the authoritative position snapshot.
Otherwise block readiness with an explicit reason; never discard a real/paper
position to make restoration succeed. Reconstruction writes a new processing
epoch, links the superseded checkpoint, and emits no historical trade intents.

For revised market data, identify the earliest affected input; use a compatible
checkpoint strictly before it or rebuild from adequate verified history.
Keep the original event/observation timeline for audit; corrective reconstruction
is a separate epoch using data known as of the correction, not an alteration
of historical strategy decisions. Resume entries only after recovery/readiness
and the next eligible newly closed trigger candle.

### 15.7 One root npm workspace

Choose npm workspaces rooted at algo-trading, with a private root package and:

```json
{
  "private": true,
  "workspaces": [
    "strategies",
    "sampleBot",
    "controller/api",
    "controller/web"
  ]
}
```

Name the strategy package @algo-trading/strategies, initially private version
0.1.0, ESM with emitted JavaScript and declarations. Export only the package
root (definitions/catalog), ./contracts (types), and ./parameters (browser-safe
schema/validation utilities). No consumer imports src paths. Use exact dependency
"@algo-trading/strategies": "0.1.0"; npm links the matching local workspace.
Do not use a workspace:* protocol unsupported by the selected npm version.

Use one root package-lock.json and npm ci at the root. Migrate the existing
sampleBot and controller lockfiles with npm, reviewing dependency resolution
and preserving compatible pinned versions. Do not change framework versions
to force deduplication; the bot currently uses NestJS 12 while the API uses 11.
Remove nested install authority only as part of the tested workspace migration.

The controller directory becomes a script convenience wrapper, not a second
workspace root: remove its own workspaces field and delegate its commands to
the root using npm --prefix .. and explicit @controller/api/@controller/web
selectors. Preserve documented controller build/lint/test:e2e entry points.
Keep existing bot scripts usable with the library built as a prerequisite.

Build in explicit order: strategy package, then samplebot and controller
consumers. Do not rely on npm workspace traversal to infer a dependency DAG.
Development must build/watch library output before starting consumers. CI
must test a clean root install, package exports/declarations, bot integration,
controller validation/editor and the packed artifact. Update any container or
deployment build contexts to include workspace manifests and strategy output;
do not deploy a consumer with a dangling local workspace link.

### 15.8 Economics: BTC perpetual testnet, paper execution

Initial target profile:

```text
venue: hyperliquid
network: testnet
instrument: BTC perpetual, verified linear convention
executionMode: paper
economicModel: paper-linear-v1
reportingCurrency: USDC (paper units; not a real testnet account balance)
funding: excluded
margin/liquidation: unsupported
```

No exchange orders are authorized. Testnet quotes do not turn simulated fills
into actual exchange fills, and testnet performance is not evidence of mainnet
liquidity or profitability. Currency/contract metadata must be verified before
activation; do not relabel existing USD-named paper history as USDC without an
explicit profile migration and preserved original denomination.

Represent economic observations with currency, asOf, valuationSource and a
coverage discriminator:

```typescript
type EconomicComponent =
  | { readonly status: "known"; readonly value: Money;
      readonly asOf: number; readonly valuationSource: string }
  | { readonly status: "excluded" | "unavailable" | "not_applicable";
      readonly reason: string };
interface PositionEconomics {
  readonly model: "paper-linear-v1";
  readonly positionId: string;
  readonly grossRealized: EconomicComponent;
  readonly unrealizedPricePnl: EconomicComponent;
  readonly feesPaid: EconomicComponent;
  readonly settledFunding: EconomicComponent;
  readonly accruedFunding: EconomicComponent;
  readonly estimatedClosingFees: EconomicComponent;
  readonly modeledNetIfClosed: EconomicComponent;
  readonly fundingInclusiveNet: EconomicComponent;
}
```

P&L components are signed positive for gains; feesPaid/estimatedClosingFees are
positive costs. A future funding cash flow is signed positive when received.
In v1, both funding fields are excluded, not known zero, and fundingInclusiveNet
is unavailable. modeledNetIfClosed is explicitly labeled net of modeled costs,
excluding funding. Do not collapse unsupported economics into a successful
funding-inclusive risk check.

For base quantity q and direction s (+1 long, -1 short), price P&L is
s * q * (exitPrice - entryPrice). Use the executable bid for valuing long exits
and ask for short exits, with adverse modeled slippage to estimate a fill.
If using that fill for unrealizedPricePnl, do not subtract spread/slippage again.
Store quote price, modeled fill, fees and slippage diagnostics separately.
Test stop/target triggers against raw bid/ask, including equality; only then
compute the adverse-slippage fill. If a fresh quote gaps through a stop, use
that quote's modeled fill, not the missed stop price. Quote outages record
unknown intervening execution conditions rather than reconstructed fills.

Under the initial full-close model:

- Balance decreases by entry fee on opening; no spot-style principal debit.
- On close, balance changes by gross realized price P&L minus exit fee.
- Per-trade modeled net equals gross realized price P&L minus entry and exit
  fees. Do not subtract the entry fee a second time from account balance.
- Equity equals balance plus open-position price P&L under the documented
  valuation basis. Estimated closing fees affect liquidation-value reporting,
  not already-booked balance.
- Available/reserved cash in the risk model is a conservative sizing constraint,
  not exchange free margin. Leverage, real collateral tiers and liquidation
  checks remain unsupported and cannot be advertised as implemented.

Use decimal.js for new risk/accounting arithmetic, with 40 significant digits,
ROUND_HALF_EVEN for intermediate arithmetic, and canonical decimal-string I/O.
Round executable
quantity down to the declared step; do not round intermediate indicator values
or price-distance calculations to display precision. Indicators remain finite
JavaScript numbers. For paper-linear-v1 keep modeled prices and fees at the
calculation precision, with no display-based quantization; quantity uses the
declared step. A future venue-order adapter must separately implement actual
price ticks and fee settlement precision, not infer them from display formatting.

Preserve the existing binary-number calculations and original journal during
the first extraction. Decimal arithmetic, v2 economics and the bid/ask-trigger
policy are explicit follow-up migration stages with boundary tests. The current
paper executor compares stops/targets with a slippage-adjusted price, not the
raw bid/ask: switching to the accepted quote-trigger rule is a behavior change.
Test threshold equality, gaps, long/short symmetry, fee attribution, rounding,
zero/invalid prices, and the absence of funding-inclusive claims before rollout.

### 15.9 Technical acceptance evidence

Implementation is not accepted merely because these types compile. Require:

- Contract/schema tests covering defaults without mutation, unknown fields,
  cross-field errors, unsupported form features, state round trips, and pure
  deterministic init/warmup/feed/risk behavior.
- Multi-stream boundary tests (including the existing 5m/15m combination),
  recovery-only decisions, and exact next-candle startup semantics.
- Replica-set tests killing/restarting the test runner at each commit boundary;
  failed/unknown commits, concurrent revision conflicts, outbox replay and
  reservation release must not lose a checkpoint or duplicate a paper fill.
- Migration tests preserving legacy paper balances/journal attribution; no
  silent network/currency change or state reuse across incompatible versions.
- Decimal/cost regression tests distinguishing baseline behavior from explicit
  v2 changes, including revised bid/ask trigger semantics.
- Clean root npm ci, explicit build order, package import/pack smoke tests,
  and unchanged consumer command usability.

This section finalizes the target design, not the current implementation.
Subsequent behavior changes require their own validation; this extraction
does not reconfigure MongoDB, migrate existing data, or start testnet services.

## 16. Timing, retry, and warmup proposal: pending validation

Recorded on 2026-09-30 at the user's request as a proposal to validate, not an
approved operating policy. No code, configuration, or running service is changed.
Separate the behavior-preserving extraction profile from a subsequent candidate
operating profile. Do not activate candidate values automatically or interpret
their presence here as measured testnet performance.

### 16.1 Candidate timing profile

Initial scope: BTC linear perpetual testnet market data, paper execution, and
the supported 5m/15m candle streams.

| Parameter | Candidate value | Interpretation |
| --- | --- | --- |
| Quote polling with an open position | 2 seconds | Protection independent of candle evaluation |
| Quote polling while flat | 5 seconds | Monitoring; obtain another quote before execution when required |
| Maximum quote age | 5 seconds | From market event timestamp, not HTTP response receipt |
| First closed-candle fetch | Close boundary + 2 seconds | Publication allowance, not proof of finality |
| Maximum candle lateness for entry | 30 seconds | Later data updates state without retroactive entry |
| Entry intention validity | 30 seconds from trigger close | Not restarted by delivery, persistence, retry, or risk approval |
| Quote request timeout | 3 seconds | Avoid monopolizing protection with a slow request |
| Candle request timeout | 5 seconds | Separate budget from quote acquisition |

The proposed 30-second entry window applies explicitly to both supported
trigger timeframes; it is not a universal percentage-of-timeframe rule.
At the exact entry-expiry boundary, entry is disallowed. A quote is acceptable
only if its age is at most five seconds, it is not future-dated, and all other
validation passes; approval must still be unexpired at execution.
Successful HTTP responses do not make stale, incomplete, future, or out-of-order
data valid. Persistence and risk evaluation consume the same validity budget.

For a trigger closing at 12:15:00, delivery at 12:15:04 is eligible, delivery at
12:15:25 leaves only five seconds, and delivery at 12:15:31 is recovery-only.
An eight-second-old quote cannot authorize an entry even with a fresh candle.

The current schema defaults are ten seconds for monitoring, quote age, and
HTTP timeout; the current strategy's trigger staleness boundary is five minutes.
Actual saved configuration may differ. Preserve the baseline during extraction;
the candidate timings require separate tests and explicit activation.

### 16.2 Candidate retry and scheduling policy

| Request | Attempts per cycle, including initial attempt | Delays following failures |
| --- | --- | --- |
| Quote | 2 | One retry after 250-500 ms |
| Closed candles | 4 | 1, 2, 4 seconds, each with +/-20% jitter |

Retry transport errors, timeouts, HTTP 429 and 5xx responses. Do not retry
invalid requests or authentication/configuration failures automatically.
Missing final candles can be retried within the retrieval budget; invalid OHLC
must remain a visible data-quality failure, never be accepted to exhaust retries.
For 429, respect Retry-After and coordinate rate limiting across venue requests.
Server-directed waits override local delay targets; if a wait crosses entry
expiry, only state recovery remains possible.

Use one retry owner, not multiplied SDK and bot retry loops. Cancel timed-out
requests where supported. Allow at most one request in flight per stream;
skip overdue polling slots rather than queuing bursts. Candle retries/backfill
must not block quote/protection acquisition. A shared bot market-data service
supplies monitoring, risk and execution instead of duplicating requests.
Enforce the venue's aggregate request budget, including other bot traffic.

After exhausting candle retries, attempt recovery every 15 seconds, subject
to rate limits. This never revives an expired signal. After continuity/state
are recovered, wait for the next eligible newly closed trigger candle.

After exhausting a quote cycle, continue subsequent polling cycles rather than
permanently stopping protection. Report degraded protection after more than
five seconds without a valid quote, and raise an operational alert after
30 seconds. Never claim a stop fill during the missing-data interval.
An open position continues to receive protection attempts while entries are
paused; data and persistence errors remain operationally visible.

### 16.3 Baseline warmup and numerical regression

Preserve the current EMA/ATR cold-start history:

| Stream | Closed candles |
| --- | --- |
| Trend, 15m | 200 |
| Entry, 5m | 120 |

Preserve the existing EMA seed (SMA of the first period closes), ATR seed
(mean of the first period true ranges, using a preceding candle), operation
order, and absence of additional intermediate rounding. These history counts
are a reproducibility baseline, not proof of convergence for all allowed
parameter combinations.

Test a sequence of updates as well as the first warmed-up value. A rolling
window recomputed from a fresh seed is not equivalent to continuous incremental
updates. Capture which existing consumer uses which path before migrating it.

Candidate batch/incremental numerical tolerance for price-unit indicators:

```text
abs(a - b) <= 1e-10 + 1e-12 * max(abs(a), abs(b))
```

Require identical decisions on regression fixtures as well as numeric agreement.
Test equalities, crossovers, and threshold-adjacent values. Do not insert an
epsilon into trading rules merely to hide failing comparisons.

### 16.4 Candidate parameter-derived warmup profile

For a subsequent profile, start with attenuation of an initial seed difference
by a factor no greater than 1e-6:

```text
k = ceil(log(1e-6) / log(1 - alpha))
EMA: alpha = 2 / (period + 1)
Wilder ATR: alpha = 1 / period
```

With the current default periods:

| Indicator | Updates after seed | Total candles |
| --- | --- | --- |
| EMA 50 | 346 | 396 |
| EMA 20 | 139 | 159 |
| ATR 14 | 187 | 202, including the preceding candle for true range |

The resulting initial candidate is 400 trend candles at 15m and 210 entry
candles at 5m, allowing for the preceding values needed by signal rules.
These counts are not universal constants. Derive requirements again when
periods change; reject an unsupported history request rather than silently
truncating it. The current adapter's request-count limit must be considered
when qualifying larger configurations.

The attenuation factor bounds the remaining fraction of a seed difference
under the same subsequent inputs, not an absolute price error or identical
signals. It is not a convergence formula for multi-stage ADX smoothing;
qualify such indicators separately if introduced.

Proposed empirical qualification: compare the candidate history with a
reference at least twice as long, aligned at the same final candle, over the
last 20 output bars:

- EMA: maximum absolute difference <= 0.01 basis point of the positive
  reference price for that bar (1e-6 times that price).
- ATR: maximum relative difference <= 1e-4 (0.01%) when reference ATR is
  sufficiently away from zero. Define and test an explicit absolute tolerance
  and near-zero switch before qualifying near-zero cases; never divide by
  a near-zero value or silently mark them converged.
- Report and analyze any decision differences, especially at signal boundaries.

The near-zero ATR absolute threshold is deliberately not yet quantified; it
is a validation item, not permission for a silent default. If qualification
fails, increase history and repeat. Check the reference itself against longer
history; twice the candidate length is an initial comparison, not ground truth.
Use multiple representative periods, including low volatility and sharp moves.

This is a configuration/profile qualification test, not an obligation to fetch
twice the history at every restart. A qualified profile declares its tested
history requirement; a compatible checkpoint avoids unnecessary cold starts.

### 16.5 Validation and promotion gates

Before promoting any candidate to an approved runtime profile:

- Measure candle publication latency, quote age, request latency, rate-limit
  incidence and request budgets on testnet; report sample coverage and tails.
- Inject transport failures, slow responses, 429/5xx errors, duplicate delivery,
  gaps and DB delays. Test immediately before, at, and after expiry boundaries.
- Verify quote acquisition/protection is not starved by backfill and retries
  do not overlap or multiply across layers.
- Verify no stale/expired entry executes, including after slow persistence
  or risk evaluation; position protection reports degradation accurately.
- Pass baseline regression first, then qualify candidate initialization and
  record changed indicator values/decisions as a separate behavior change.
- Resolve the near-zero ATR comparison threshold and any required history
  access changes before claiming warmup qualification.

If measurements fail the proposed limits, block entries and review the profile;
do not automatically widen thresholds. Record evidence and explicit approval
before activation. No profitability or mainnet execution-quality claim follows
from these operational tests.
