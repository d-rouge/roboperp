/**
 * Explicit runtime safety states.
 *
 * Liveness (`ok`), entry readiness and exposure safety are independent
 * properties: a bot can be alive, correctly refusing new entries, and hold a
 * verified protected position at the same time.
 */
export type ServiceState =
  | "INITIALIZING"
  | "READY_FOR_ENTRIES"
  | "ENTRIES_PAUSED"
  | "POSITION_PROTECTED"
  | "DEGRADED_PROTECTED"
  | "EXPOSURE_UNVERIFIED"
  | "UNPROTECTED"
  | "RECONCILIATION_REQUIRED";

/**
 * Exchange exposure as last verified by the venue, never inferred from the
 * journal alone.
 */
export type ExposureStatus =
  | "FLAT"
  | "PROTECTED"
  | "DEGRADED_PROTECTED"
  | "UNPROTECTED"
  | "UNVERIFIED"
  | "DIVERGED";

/** Durable lifecycle of one entry decision. */
export type ExecutionIntentState =
  | "PREPARED"
  | "SUBMISSION_UNKNOWN"
  | "ENTRY_FILLED"
  | "PROTECTION_PENDING"
  | "PROTECTED"
  | "FLAT_PENDING_ACCOUNTING"
  | "RECONCILIATION_REQUIRED"
  | "CLOSED";

export const TERMINAL_INTENT_STATES: readonly ExecutionIntentState[] = ["CLOSED"];

/** States where an operator or the reconciliation path must resolve exposure. */
export const UNRESOLVED_INTENT_STATES: readonly ExecutionIntentState[] = [
  "PREPARED",
  "SUBMISSION_UNKNOWN",
  "ENTRY_FILLED",
  "PROTECTION_PENDING",
  "PROTECTED",
  "FLAT_PENDING_ACCOUNTING",
  "RECONCILIATION_REQUIRED",
];

export interface ProtectionCoverage {
  stop: boolean;
  target: boolean;
}

export interface ExposureSnapshot {
  status: ExposureStatus;
  /** Signed exchange position size, or null when the venue could not be read. */
  venueSize: number | null;
  /** Signed journal position size, or null when the journal could not be read. */
  journalSize: number | null;
  protection: ProtectionCoverage;
  detail: string;
}

export interface RuntimeSnapshot {
  state: ServiceState;
  entriesAllowed: boolean;
  exposure: ExposureSnapshot;
  unresolvedIntents: number;
  oldestUnresolvedIntentAt: number | null;
  /** Cross-market/mode guard, e.g. an open position in another ledger. */
  scopeBlockReason: string | null;
  /** Set when exit candle history cannot be read; entries stay blocked. */
  historyUnavailable: string | null;
  ownershipEpoch: number | null;
  lastDbReadAt: number | null;
  lastDbWriteAt: number | null;
  lastVenueReadAt: number | null;
  lastReconciliationAt: number | null;
  lastQuoteAt: number | null;
  lastCandleAt: number | null;
  lastError: string | null;
  updatedAt: number | null;
}
