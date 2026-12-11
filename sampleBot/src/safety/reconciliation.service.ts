import { Inject, Injectable, Logger, Optional, type OnApplicationBootstrap } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { PaperState } from "../risk/risk.types.js";
import { ExecutionLedgerService } from "../journal/execution-ledger.service.js";
import { EXECUTION_VENUE, type ExecutionVenue, type OpenOrderSnapshot } from "../execution/execution-venue.js";
import type { ExecutionIntentRecord } from "./execution-intent.schema.js";
import { ExecutionIntentService } from "./execution-intent.service.js";
import { OwnershipService } from "./ownership.service.js";
import { RuntimeStateService } from "./runtime-state.service.js";
import { ScopeGuardService } from "./scope-guard.service.js";
import type { ExposureSnapshot, RuntimeSnapshot, ServiceState } from "./types.js";
import { quantityTolerance } from "./quantity.js";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Exchange-first reconciliation.
 *
 * It never needs candles, a fresh order book, or Play: position size and
 * protective coverage come from the venue, and the journal is only compared
 * against that verified view. A read failure produces an explicit
 * `UNVERIFIED`/`DIVERGED` status, never an assumed flat position.
 */
@Injectable()
export class ReconciliationService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ReconciliationService.name);

  constructor(
    @Inject(EXECUTION_VENUE) private readonly venue: ExecutionVenue,
    private readonly ledger: ExecutionLedgerService,
    private readonly intents: ExecutionIntentService,
    private readonly ownership: OwnershipService,
    private readonly runtime: RuntimeStateService,
    private readonly config: ConfigService,
    @Optional() private readonly scopeGuard?: ScopeGuardService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    // Ownership must be resolved before any exchange work, and exposure must be
    // reconciled before the bot can report itself ready for entries.
    try {
      const epoch = await this.ownership.acquire();
      this.runtime.setOwnership(epoch, false);
    } catch (error) {
      this.runtime.setOwnership(null, true);
      this.logger.error(JSON.stringify({
        event: "ownership_unavailable", message: message(error),
      }));
    }
    await this.reconcile();
  }

  async reconcile(now = Date.now()): Promise<RuntimeSnapshot> {
    // Retry acquisition as well as renewal: a restart can race the previous
    // process's TTL, and entries must resume without requiring a second restart.
    const epoch = await this.ownership.ensureOwned(now);
    this.runtime.setOwnership(epoch, epoch === null);

    const market = this.config.getOrThrow<string>("MARKET");
    let venueSize: number | null = null;
    let venueError: string | null = null;
    try {
      venueSize = await this.venue.positionSize(market);
      this.runtime.markVenueRead(now);
    } catch (error) {
      venueError = message(error);
    }

    let ledger: PaperState | null = null;
    let dbError: string | null = null;
    try {
      ledger = await this.ledger.replay();
      this.runtime.markDbRead(now);
    } catch (error) {
      dbError = message(error);
    }

    let unresolved: ExecutionIntentRecord[] = [];
    if (!dbError) {
      try {
        unresolved = await this.intents.listUnresolved();
      } catch (error) {
        dbError = message(error);
      }
    }

    let scopeBlockReason: string | null = null;
    if (this.scopeGuard) {
      try {
        scopeBlockReason = await this.scopeGuard.blockReason();
      } catch {
        scopeBlockReason = "scope_guard_unavailable";
      }
    }
    const exposure = await this.classify({ market, venueSize, venueError, ledger, dbError, unresolved, now });
    // A verified protected venue position heals an intent whose transition was
    // interrupted; the journal position and the venue evidence must agree.
    if (!dbError && ledger?.position && exposure.status === "PROTECTED") {
      for (const intent of unresolved.filter((candidate) =>
        candidate.tradeId === ledger.position!.tradeId
        && (candidate.state === "ENTRY_FILLED" || candidate.state === "PROTECTION_PENDING"))) {
        try {
          await this.intents.transition(intent._id, ["ENTRY_FILLED", "PROTECTION_PENDING"], "PROTECTED");
          // Keep this cycle's summary consistent with the healed record.
          intent.state = "PROTECTED";
        } catch (error) {
          this.logger.warn(JSON.stringify({
            event: "intent_heal_failed", intentId: intent._id, message: message(error),
          }));
        }
      }
    }
    // Both sources agree the position is gone: a still-active intent is stale,
    // not an open trade. It is closed from verified venue evidence only.
    if (!dbError && ledger && ledger.position === null && venueSize === 0) {
      for (const intent of unresolved.filter((candidate) =>
        candidate.state === "PROTECTED" || candidate.state === "FLAT_PENDING_ACCOUNTING")) {
        try {
          // FLAT_PENDING_ACCOUNTING is only complete when its CLOSE event is
          // visible. A venue-flat recovery without journal accounting must stay
          // pending and keep entries blocked.
          if (intent.state === "FLAT_PENDING_ACCOUNTING"
            && !await this.ledger.hasCloseEvent(intent.tradeId)) continue;
          await this.intents.transition(
            intent._id, ["PROTECTED", "FLAT_PENDING_ACCOUNTING"], "CLOSED",
          );
          unresolved = unresolved.filter((candidate) => candidate._id !== intent._id);
        } catch (error) {
          this.logger.warn(JSON.stringify({
            event: "intent_close_failed", intentId: intent._id, message: message(error),
          }));
        }
      }
    }
    const blocking = unresolved.filter((intent) =>
      intent.state === "SUBMISSION_UNKNOWN" || intent.state === "RECONCILIATION_REQUIRED");
    const staleAfter = this.config.getOrThrow<number>("INTENT_STALE_MS");
    const stale = unresolved.filter((intent) => now - intent.openedAt > staleAfter
      && intent.state !== "PROTECTED");
    const baseState: ServiceState = dbError || venueError
      ? "ENTRIES_PAUSED"
      : blocking.length || stale.length || exposure.status === "DIVERGED" || scopeBlockReason
        ? "RECONCILIATION_REQUIRED"
        // A journal position in a venue-flat state is pending accounting: the
        // bot must not treat that as a clean starting point for a new entry.
        : exposure.status === "FLAT" && ledger !== null && ledger.position === null
          && unresolved.length === 0
          ? "READY_FOR_ENTRIES"
          : "ENTRIES_PAUSED";

    const snapshot = this.runtime.applyReconciliation({
      baseState,
      exposure,
      unresolvedIntents: unresolved.length,
      oldestUnresolvedIntentAt: unresolved.length ? unresolved[0].openedAt : null,
      scopeBlockReason,
      dbAvailable: dbError === null,
      error: venueError ?? dbError,
      now,
    });
    if (venueError || dbError) {
      this.logger.warn(JSON.stringify({
        event: "reconciliation_degraded",
        venueError,
        dbError,
        exposure: exposure.status,
      }));
    }
    return snapshot;
  }

  private async classify(input: {
    market: string;
    venueSize: number | null;
    venueError: string | null;
    ledger: PaperState | null;
    dbError: string | null;
    unresolved: ExecutionIntentRecord[];
    now: number;
  }): Promise<ExposureSnapshot> {
    const { market, venueSize, venueError, ledger, dbError } = input;
    if (venueError) {
      return {
        status: "UNVERIFIED",
        venueSize: null,
        journalSize: ledger?.position ? signed(ledger) : null,
        protection: { stop: false, target: false },
        detail: `venue_unavailable: ${venueError}`,
      };
    }
    if (dbError || !ledger) {
      return {
        status: "UNVERIFIED",
        venueSize,
        journalSize: null,
        protection: { stop: false, target: false },
        detail: `journal_unavailable: ${dbError ?? "unknown"}`,
      };
    }

    const position = ledger.position;
    if (!position && venueSize === 0) {
      // Both sources agree on flat. A young in-flight intent is still visible
      // through `unresolvedIntents`, which blocks entries without raising a
      // false divergence alarm.
      return {
        status: "FLAT", venueSize, journalSize: 0,
        protection: { stop: false, target: false }, detail: "flat",
      };
    }
    if (!position && venueSize !== 0) {
      return {
        status: "DIVERGED", venueSize, journalSize: 0,
        protection: { stop: false, target: false },
        detail: "exchange_exposure_without_journal_position",
      };
    }
    if (position && venueSize === 0) {
      return {
        status: "FLAT", venueSize, journalSize: signed(ledger),
        protection: { stop: false, target: false },
        detail: "venue_flat_journal_open_pending_accounting",
      };
    }
    if (!position) {
      return {
        status: "UNVERIFIED", venueSize, journalSize: null,
        protection: { stop: false, target: false }, detail: "unclassifiable_state",
      };
    }

    const journalSize = signed(ledger);
    const tolerance = quantityTolerance(position.sizeDecimals ?? 5);
    if (Math.sign(venueSize!) !== Math.sign(journalSize)
      || Math.abs(venueSize! - journalSize) > tolerance) {
      return {
        status: "DIVERGED", venueSize, journalSize,
        protection: { stop: false, target: false },
        detail: Math.abs(venueSize!) > Math.abs(journalSize)
          ? "exchange_exposure_exceeds_journal"
          : "partial_reduction_pending_accounting",
      };
    }

    const protective = position.protectiveClientOrderIds;
    if (!protective || protective.length !== 2) {
      return {
        status: "UNPROTECTED", venueSize, journalSize,
        protection: { stop: false, target: false },
        detail: "journal_position_has_no_registered_protection",
      };
    }

    let open: OpenOrderSnapshot[];
    try {
      open = await this.venue.openOrders(market);
    } catch (error) {
      return {
        status: "UNVERIFIED", venueSize, journalSize,
        protection: { stop: false, target: false },
        detail: `protection_lookup_failed: ${message(error)}`,
      };
    }

    const stop = this.covered(open, protective[0], position.stop, position, venueSize!);
    const target = this.covered(open, protective[1], position.target, position, venueSize!);
    return {
      status: stop && target ? "PROTECTED" : stop ? "DEGRADED_PROTECTED" : "UNPROTECTED",
      venueSize,
      journalSize,
      protection: { stop, target },
      detail: stop && target ? "verified" : stop ? "target_missing" : "stop_missing",
    };
  }

  private covered(
    open: readonly OpenOrderSnapshot[],
    clientOrderId: `0x${string}`,
    intendedPrice: number,
    position: NonNullable<PaperState["position"]>,
    venueSize: number,
  ): boolean {
    const order = open.find((candidate) => candidate.clientOrderId === clientOrderId);
    if (!order || !order.reduceOnly || !order.isTrigger || order.triggerPrice === null) return false;
    const expectedSide = position.direction === "LONG" ? "A" : "B";
    if (order.side !== expectedSide) return false;
    const tolerance = quantityTolerance(position.sizeDecimals ?? 5);
    if (order.size + tolerance < Math.abs(venueSize)) return false;
    const priceTolerance = Math.max(Math.abs(intendedPrice) * 1e-6, 1e-9);
    return Math.abs(order.triggerPrice - intendedPrice) <= priceTolerance;
  }
}

function signed(ledger: PaperState): number {
  const position = ledger.position!;
  return position.quantity * (position.direction === "LONG" ? 1 : -1);
}
