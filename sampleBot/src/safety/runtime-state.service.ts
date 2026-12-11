import { Injectable, Logger } from "@nestjs/common";
import type { ExposureSnapshot, RuntimeSnapshot, ServiceState } from "./types.js";
import { AlertService } from "./alert.service.js";

const UNKNOWN_EXPOSURE: ExposureSnapshot = {
  status: "UNVERIFIED",
  venueSize: null,
  journalSize: null,
  protection: { stop: false, target: false },
  detail: "reconciliation_has_not_run",
};

/**
 * Single source of truth for liveness-adjacent safety reporting.
 *
 * The runner, the execution path and `/health` all read the same snapshot, so
 * "entries stopped", "position protected" and "position unknown" can never be
 * silently conflated.
 */
@Injectable()
export class RuntimeStateService {
  private readonly logger = new Logger(RuntimeStateService.name);
  private baseState: ServiceState = "INITIALIZING";
  private previousBaseState: ServiceState | null = null;
  private exposure: ExposureSnapshot = UNKNOWN_EXPOSURE;
  private dbAvailable = true;
  private ownershipEpoch: number | null = null;
  private ownershipLost = false;
  private unresolvedIntents = 0;
  private oldestUnresolvedIntentAt: number | null = null;
  private scopeBlockReason: string | null = null;
  private historyUnavailable: string | null = null;
  private lastDbReadAt: number | null = null;
  private lastDbWriteAt: number | null = null;
  private lastVenueReadAt: number | null = null;
  private lastReconciliationAt: number | null = null;
  private lastQuoteAt: number | null = null;
  private lastCandleAt: number | null = null;
  private lastError: string | null = null;
  private updatedAt: number | null = null;

  constructor(private readonly alerts: AlertService) {}

  markDbRead(now = Date.now()): void {
    this.dbAvailable = true;
    this.lastDbReadAt = now;
  }

  markDbWrite(now = Date.now()): void {
    this.dbAvailable = true;
    this.lastDbWriteAt = now;
  }

  markVenueRead(now = Date.now()): void {
    this.lastVenueReadAt = now;
  }

  recordQuote(at: number): void {
    if (Number.isSafeInteger(at) && at > 0) this.lastQuoteAt = at;
  }

  recordCandle(closeTime: number): void {
    if (Number.isSafeInteger(closeTime) && closeTime > 0) this.lastCandleAt = closeTime;
  }

  markDbUnavailable(reason: string, now = Date.now()): void {
    this.dbAvailable = false;
    this.lastError = reason;
    this.updatedAt = now;
    void this.alerts.raise(
      this.exposure.status === "PROTECTED" || this.exposure.status === "FLAT" ? "warning" : "critical",
      "database_unavailable",
      "MongoDB is unavailable; new entries are blocked",
      { reason, exposure: this.exposure.status },
    );
  }

  setOwnership(epoch: number | null, lost: boolean): void {
    this.ownershipEpoch = epoch;
    this.ownershipLost = lost;
    if (lost) {
      void this.alerts.raise(
        "critical",
        "ownership_lost",
        "Execution ownership lease is no longer verified; new entries are blocked",
        { epoch },
      );
    }
  }

  /**
   * Exit candle history is unavailable: the venue position may still be known,
   * but the trigger state is not. Keep entries blocked until a successful scan.
   */
  markExitHistoryUnavailable(reason: string, now = Date.now()): void {
    const isNew = this.historyUnavailable !== reason;
    this.historyUnavailable = reason;
    this.lastError = reason;
    this.updatedAt = now;
    if (isNew) {
      void this.alerts.raise(
        "critical",
        "exit_history_unavailable",
        "Exit candle history is unavailable; new entries are blocked",
        { reason },
      );
    }
  }

  markExitHistoryAvailable(): void {
    if (this.historyUnavailable === null) return;
    this.historyUnavailable = null;
    this.lastError = null;
    void this.alerts.raise(
      "warning",
      "exit_history_restored",
      "Exit candle history is readable again",
    );
  }

  applyReconciliation(input: {
    baseState: ServiceState;
    exposure: ExposureSnapshot;
    unresolvedIntents: number;
    oldestUnresolvedIntentAt: number | null;
    scopeBlockReason?: string | null;
    dbAvailable: boolean;
    error?: string | null;
    now?: number;
  }): RuntimeSnapshot {
    const previous = this.exposure.status;
    const now = input.now ?? Date.now();
    this.previousBaseState = this.baseState;
    this.baseState = input.baseState;
    this.exposure = input.exposure;
    this.unresolvedIntents = input.unresolvedIntents;
    this.oldestUnresolvedIntentAt = input.oldestUnresolvedIntentAt;
    this.scopeBlockReason = input.scopeBlockReason ?? null;
    this.lastReconciliationAt = now;
    this.updatedAt = now;
    this.dbAvailable = input.dbAvailable;
    this.lastError = input.error ?? null;
    this.raiseExposureAlerts(previous, input.exposure);
    if (this.scopeBlockReason) {
      void this.alerts.raise("warning", "scope_entry_blocked",
        "Entries are blocked by unresolved exposure or intent in another ledger scope", {
          reason: this.scopeBlockReason,
        });
    }
    if (input.baseState === "RECONCILIATION_REQUIRED" && this.previousBaseState !== "RECONCILIATION_REQUIRED") {
      void this.alerts.raise("critical", "reconciliation_required",
        "Execution state requires reconciliation; new entries are blocked", {
          previousState: this.previousBaseState,
          unresolvedIntents: input.unresolvedIntents,
        });
    }
    return this.snapshot();
  }

  private raiseExposureAlerts(previous: ExposureSnapshot["status"], next: ExposureSnapshot): void {
    if (next.status === previous) return;
    const context = {
      previous,
      status: next.status,
      venueSize: next.venueSize,
      journalSize: next.journalSize,
      protection: next.protection,
      detail: next.detail,
    };
    if (next.status === "UNPROTECTED") {
      void this.alerts.raise("critical", "position_unprotected",
        "Open exchange exposure has no verified protective stop", context);
    } else if (next.status === "DIVERGED") {
      void this.alerts.raise("critical", "journal_exchange_divergence",
        "Exchange position and execution journal diverged", context);
    } else if (next.status === "UNVERIFIED") {
      void this.alerts.raise("critical", "exposure_unverified",
        "Open exposure could not be verified", context);
    } else if (next.status === "DEGRADED_PROTECTED") {
      void this.alerts.raise("warning", "protection_degraded",
        "Exchange position is missing one of its protective orders", context);
    } else if (next.status === "PROTECTED" && (previous === "UNPROTECTED" || previous === "UNVERIFIED")) {
      void this.alerts.raise("warning", "protection_restored",
        "Exchange protection is verified again", context);
    }
  }

  /** Reason why a new entry must not be sent, or null when entries are allowed. */
  entryBlockReason(): string | null {
    const state = this.effectiveState();
    if (this.ownershipLost) return "ownership_unverified";
    if (!this.dbAvailable) return "database_unavailable";
    if (this.historyUnavailable) return "exit_history_unavailable";
    if (this.scopeBlockReason) return this.scopeBlockReason;
    if (this.unresolvedIntents > 0) return "unresolved_execution_intent";
    if (state === "RECONCILIATION_REQUIRED") return "reconciliation_required";
    if (this.exposure.status === "DIVERGED") return "journal_exchange_divergence";
    if (this.exposure.status === "UNVERIFIED") return "exposure_unverified";
    if (this.exposure.status === "UNPROTECTED") return "position_unprotected";
    if (this.exposure.status === "DEGRADED_PROTECTED") return "position_protection_degraded";
    if (this.exposure.status !== "FLAT") return "position_open";
    if (state === "INITIALIZING") return "reconciliation_pending";
    if (state !== "READY_FOR_ENTRIES") return "entries_paused";
    return null;
  }

  entriesAllowed(): boolean {
    return this.entryBlockReason() === null;
  }

  private effectiveState(): ServiceState {
    if (this.baseState === "RECONCILIATION_REQUIRED") return "RECONCILIATION_REQUIRED";
    if (this.exposure.status === "DIVERGED") return "RECONCILIATION_REQUIRED";
    if (!this.dbAvailable) return "ENTRIES_PAUSED";
    if (this.baseState === "INITIALIZING") return "INITIALIZING";
    switch (this.exposure.status) {
      case "UNVERIFIED": return "EXPOSURE_UNVERIFIED";
      case "UNPROTECTED": return "UNPROTECTED";
      case "DEGRADED_PROTECTED": return "DEGRADED_PROTECTED";
      case "PROTECTED": return "POSITION_PROTECTED";
      case "FLAT":
        return this.ownershipLost ? "ENTRIES_PAUSED" : this.baseState;
      default: return "ENTRIES_PAUSED";
    }
  }

  snapshot(): RuntimeSnapshot {
    const state = this.effectiveState();
    return {
      state,
      entriesAllowed: this.entryBlockReason() === null,
      exposure: { ...this.exposure, protection: { ...this.exposure.protection } },
      unresolvedIntents: this.unresolvedIntents,
      oldestUnresolvedIntentAt: this.oldestUnresolvedIntentAt,
      scopeBlockReason: this.scopeBlockReason,
      historyUnavailable: this.historyUnavailable,
      ownershipEpoch: this.ownershipEpoch,
      lastDbReadAt: this.lastDbReadAt,
      lastDbWriteAt: this.lastDbWriteAt,
      lastVenueReadAt: this.lastVenueReadAt,
      lastReconciliationAt: this.lastReconciliationAt,
      lastQuoteAt: this.lastQuoteAt,
      lastCandleAt: this.lastCandleAt,
      lastError: this.lastError,
      updatedAt: this.updatedAt,
    };
  }

  /** Health endpoint view: never reports ready from journal replay alone. */
  health(now = Date.now()): { status: "ok" | "degraded" | "error"; snapshot: RuntimeSnapshot } {
    const snapshot = this.snapshot();
    const dangerous = ["UNPROTECTED", "DIVERGED", "UNVERIFIED"].includes(snapshot.exposure.status)
      || snapshot.state === "RECONCILIATION_REQUIRED";
    const staleReconciliation = snapshot.lastReconciliationAt === null
      || now - snapshot.lastReconciliationAt > 120_000;
    const status = dangerous ? "error" : (!snapshot.entriesAllowed || staleReconciliation || !this.dbAvailable)
      ? "degraded" : "ok";
    return { status, snapshot };
  }
}
