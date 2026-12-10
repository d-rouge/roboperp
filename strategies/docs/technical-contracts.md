> Part of the strategy library specification. Start from the [README](../README.md).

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
