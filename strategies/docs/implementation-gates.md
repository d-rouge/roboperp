> Part of the strategy library specification. Start from the [README](../README.md).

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

