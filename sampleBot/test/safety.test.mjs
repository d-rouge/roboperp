import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyEvaluationFailure,
  closedCandleOpenTime,
  initialCursor,
  retryDelayMs,
  scheduleDecision,
} from "../dist/safety/candle-schedule.js";
import { ReconciliationService } from "../dist/safety/reconciliation.service.js";
import { RuntimeStateService } from "../dist/safety/runtime-state.service.js";
import { quantitiesMatch, quantityTolerance, quantizeQuantity } from "../dist/safety/quantity.js";

const CANDLE_MS = 300_000;
const base = 1_800_000_000_000;
const scheduleConfig = {
  durationMs: CANDLE_MS,
  publicationGraceMs: 3_000,
  validityMs: CANDLE_MS,
  retryBaseMs: 2_000,
  retryMaxMs: 30_000,
};

function alerts() {
  const raised = [];
  return {
    raised,
    async raise(severity, code) { raised.push({ severity, code }); },
  };
}

function runtime() {
  return new RuntimeStateService(alerts());
}

function ledger(position = null) {
  return {
    balance: 10_000,
    position,
    openedAt: position ? [position.openedAt] : [],
    closedTrades: [],
    processedSignals: position ? [position.tradeId] : [],
    lastClosedAt: null,
  };
}

function longPosition(overrides = {}) {
  return {
    tradeId: "BTC:1:LONG",
    market: "BTC",
    direction: "LONG",
    quantity: 0.5,
    entryPrice: 100,
    entryFee: 0,
    sizeDecimals: 5,
    stop: 98,
    target: 104,
    openedAt: base,
    signal: { candle: { openTime: base - CANDLE_MS } },
    exchangeOrderId: 1,
    exchangeClientOrderId: "0x01",
    protectiveClientOrderIds: ["0xstop", "0xtarget"],
    ...overrides,
  };
}

function protectiveOrders(position) {
  return [
    {
      clientOrderId: position.protectiveClientOrderIds[0],
      orderId: 2, coin: "BTC", side: "A", size: position.quantity,
      reduceOnly: true, isTrigger: true, triggerPrice: position.stop, isPositionTpsl: true,
    },
    {
      clientOrderId: position.protectiveClientOrderIds[1],
      orderId: 3, coin: "BTC", side: "A", size: position.quantity,
      reduceOnly: true, isTrigger: true, triggerPrice: position.target, isPositionTpsl: true,
    },
  ];
}

function reconcileService({
  venueSize = 0, state = ledger(), orders = [], venueError, dbError,
  intents = [], hasCloseEvent = true,
} = {}) {
  const stateRuntime = runtime();
  const transitions = [];
  const service = new ReconciliationService(
    {
      async positionSize() {
        if (venueError) throw new Error(venueError);
        return venueSize;
      },
      async openOrders() {
        if (venueError) throw new Error(venueError);
        return orders;
      },
    },
    {
      async replay() {
        if (dbError) throw new Error(dbError);
        return state;
      },
      async hasCloseEvent() { return hasCloseEvent; },
    },
    {
      async listUnresolved() { return intents; },
      async transition(id, from, to) { transitions.push({ id, from, to }); },
    },
    {
      isLost: false,
      currentEpoch: 1,
      async tryReacquire() { return true; },
      async ensureOwned() { return 1; },
    },
    stateRuntime,
    {
      getOrThrow(key) {
        if (key === "MARKET") return "BTC";
        if (key === "INTENT_STALE_MS") return 120_000;
        return null;
      },
    },
  );
  return { service, stateRuntime, transitions };
}

test("closed-candle scheduling retries within validity and never resurrects expired signals", () => {
  const cursor = initialCursor(base, CANDLE_MS);
  assert.equal(cursor.lastEvaluatedCandleOpenTime, closedCandleOpenTime(base, CANDLE_MS));

  const close = base + CANDLE_MS;
  assert.deepEqual(scheduleDecision(cursor, close + 1_000, scheduleConfig), { kind: "idle" });
  assert.deepEqual(scheduleDecision(cursor, close + 3_000, scheduleConfig), {
    kind: "due", candleOpenTime: base, closeTime: close,
  });
  assert.deepEqual(scheduleDecision(cursor, close + CANDLE_MS + 1, scheduleConfig), {
    kind: "expired", candleOpenTime: base, resumeAt: close,
  });
  assert.deepEqual(
    scheduleDecision({ ...cursor, nextAttemptAt: close + 10_000 }, close + 5_000, scheduleConfig),
    { kind: "idle" },
  );
});

test("eight-decimal sizes detect a one-quantum partial reduction", () => {
  assert.equal(quantityTolerance(8), 5e-9);
  assert.equal(quantitiesMatch(1, 1, 8), true);
  assert.equal(quantitiesMatch(1.000000004, 1, 8), true);
  assert.equal(quantitiesMatch(1.00000001, 1, 8), false);
  assert.equal(quantizeQuantity(1.234567899, 8), 1.23456789);
});

test("candle retry backoff is bounded", () => {
  assert.equal(retryDelayMs(1, scheduleConfig), 2_000);
  assert.equal(retryDelayMs(2, scheduleConfig), 4_000);
  assert.equal(retryDelayMs(10, scheduleConfig), 30_000);
});

test("transport failures are retryable by shape, not by wording", () => {
  const transport = (status, reason) => Object.assign(
    new Error(status === undefined
      ? `Unknown HTTP request error: ${reason}`
      : `${status} ${reason}`),
    { name: "HttpRequestError", response: status === undefined ? undefined : { status } },
  );
  // The SDK's connection drop carries no retry keyword at all.
  assert.equal(classifyEvaluationFailure(transport(undefined, "fetch failed")), "retryable");
  assert.equal(classifyEvaluationFailure(transport(503, "Service Unavailable")), "retryable");
  assert.equal(classifyEvaluationFailure(transport(429, "Too Many Requests")), "retryable");
  assert.equal(classifyEvaluationFailure(transport(400, "Bad Request")), "permanent");

  // The market-data adapter wraps the transport error and keeps it as cause.
  const wrapped = new Error("Hyperliquid request failed (order book)", {
    cause: transport(undefined, "fetch failed"),
  });
  assert.equal(classifyEvaluationFailure(wrapped), "retryable");

  assert.equal(
    classifyEvaluationFailure(new Error("Signal series is malformed")),
    "permanent",
  );
  assert.equal(classifyEvaluationFailure(new Error("Incomplete 5m history: expected 120 candles, received 118")), "retryable");
});

test("unreadable exit history blocks entries until a successful scan", () => {
  const state = runtime();
  state.applyReconciliation({
    baseState: "READY_FOR_ENTRIES",
    exposure: {
      status: "FLAT", venueSize: 0, journalSize: 0,
      protection: { stop: false, target: false }, detail: "flat",
    },
    unresolvedIntents: 0,
    oldestUnresolvedIntentAt: null,
    dbAvailable: true,
  });
  assert.equal(state.entriesAllowed(), true);

  state.markExitHistoryUnavailable("history provider down");
  assert.equal(state.entryBlockReason(), "exit_history_unavailable");
  assert.equal(state.snapshot().historyUnavailable, "history provider down");
  assert.equal(state.health().status, "degraded");

  state.markExitHistoryAvailable();
  assert.equal(state.entryBlockReason(), null);
  assert.equal(state.snapshot().historyUnavailable, null);
});

test("runtime state fails closed on database loss, unresolved intents and unknown exposure", () => {
  const state = runtime();
  state.applyReconciliation({
    baseState: "READY_FOR_ENTRIES",
    exposure: {
      status: "FLAT", venueSize: 0, journalSize: 0,
      protection: { stop: false, target: false }, detail: "flat",
    },
    unresolvedIntents: 0,
    oldestUnresolvedIntentAt: null,
    dbAvailable: true,
  });
  assert.equal(state.entriesAllowed(), true);

  state.markDbUnavailable("read failed");
  assert.equal(state.entryBlockReason(), "database_unavailable");
  assert.equal(state.entriesAllowed(), false);

  state.markDbRead();
  state.applyReconciliation({
    baseState: "RECONCILIATION_REQUIRED",
    exposure: {
      status: "UNVERIFIED", venueSize: null, journalSize: null,
      protection: { stop: false, target: false }, detail: "venue unavailable",
    },
    unresolvedIntents: 1,
    oldestUnresolvedIntentAt: base,
    dbAvailable: true,
  });
  assert.equal(state.entriesAllowed(), false);
  assert.equal(state.health().status, "error");
});

test("reconciliation classifies flat, divergence, protection and venue failure", async () => {
  const flat = reconcileService();
  const flatSnapshot = await flat.service.reconcile(base);
  assert.equal(flatSnapshot.exposure.status, "FLAT");
  assert.equal(flatSnapshot.state, "READY_FOR_ENTRIES");
  assert.equal(flatSnapshot.entriesAllowed, true);

  const diverged = reconcileService({ venueSize: 0.5 });
  const divergedSnapshot = await diverged.service.reconcile(base);
  assert.equal(divergedSnapshot.exposure.status, "DIVERGED");
  assert.equal(divergedSnapshot.entriesAllowed, false);
  assert.equal(divergedSnapshot.state, "RECONCILIATION_REQUIRED");

  const unprotected = reconcileService({ venueSize: 0.5, state: ledger(longPosition()) });
  const unprotectedSnapshot = await unprotected.service.reconcile(base);
  assert.equal(unprotectedSnapshot.exposure.status, "UNPROTECTED");
  assert.equal(unprotectedSnapshot.entriesAllowed, false);
  assert.equal(unprotected.stateRuntime.health().status, "error");

  const protectedPosition = longPosition();
  const protectedRun = reconcileService({
    venueSize: 0.5,
    state: ledger(protectedPosition),
    orders: protectiveOrders(protectedPosition),
  });
  const protectedSnapshot = await protectedRun.service.reconcile(base);
  assert.equal(protectedSnapshot.exposure.status, "PROTECTED");
  assert.equal(protectedSnapshot.exposure.protection.stop, true);
  assert.equal(protectedSnapshot.exposure.protection.target, true);
  assert.equal(protectedSnapshot.entriesAllowed, false);
  assert.equal(protectedRun.stateRuntime.health().status, "degraded");

  const unknown = reconcileService({ venueError: "Info API timeout" });
  const unknownSnapshot = await unknown.service.reconcile(base);
  assert.equal(unknownSnapshot.exposure.status, "UNVERIFIED");
  assert.equal(unknownSnapshot.entriesAllowed, false);
  assert.equal(unknown.stateRuntime.entryBlockReason(), "exposure_unverified");
});

test("an eight-decimal partial reduction is classified as divergence", async () => {
  const position = longPosition({ quantity: 1, sizeDecimals: 8 });
  const { service } = reconcileService({ venueSize: 0.99999999, state: ledger(position) });
  const snapshot = await service.reconcile(base);
  assert.equal(snapshot.exposure.status, "DIVERGED");
  assert.equal(snapshot.exposure.detail, "partial_reduction_pending_accounting");
  assert.equal(snapshot.entriesAllowed, false);
});

test("a verified protected position heals an interrupted intent transition", async () => {
  const position = longPosition();
  const healed = reconcileService({
    venueSize: 0.5,
    state: ledger(position),
    orders: protectiveOrders(position),
    intents: [{
      _id: "intent-1", tradeId: position.tradeId, state: "PROTECTION_PENDING",
      openedAt: base - 10_000,
    }],
  });
  const snapshot = await healed.service.reconcile(base);
  assert.equal(snapshot.exposure.status, "PROTECTED");
  assert.deepEqual(healed.transitions, [{
    id: "intent-1", from: ["ENTRY_FILLED", "PROTECTION_PENDING"], to: "PROTECTED",
  }]);
  assert.equal(snapshot.unresolvedIntents, 1);
  assert.equal(snapshot.entriesAllowed, false);
});

test("pending accounting closes only when its CLOSE event exists", async () => {
  const intent = {
    _id: "intent-2", tradeId: "BTC:1:LONG", state: "FLAT_PENDING_ACCOUNTING",
    openedAt: base,
  };
  const missing = reconcileService({ intents: [intent], hasCloseEvent: false });
  const pending = await missing.service.reconcile(base);
  assert.equal(pending.unresolvedIntents, 1);
  assert.equal(pending.entriesAllowed, false);
  assert.deepEqual(missing.transitions, []);

  const present = reconcileService({ intents: [intent], hasCloseEvent: true });
  const closed = await present.service.reconcile(base);
  assert.equal(closed.unresolvedIntents, 0);
  assert.equal(closed.entriesAllowed, true);
  assert.deepEqual(present.transitions, [{
    id: "intent-2", from: ["PROTECTED", "FLAT_PENDING_ACCOUNTING"], to: "CLOSED",
  }]);
});

test("journal-open with a venue-flat position is pending accounting, not a clean entry state", async () => {
  const position = longPosition();
  const { service, stateRuntime } = reconcileService({
    venueSize: 0,
    state: ledger(position),
  });
  const snapshot = await service.reconcile(base);
  assert.equal(snapshot.exposure.status, "FLAT");
  assert.equal(snapshot.exposure.detail, "venue_flat_journal_open_pending_accounting");
  assert.equal(snapshot.state, "ENTRIES_PAUSED");
  assert.equal(snapshot.entriesAllowed, false);
  assert.equal(stateRuntime.entryBlockReason(), "entries_paused");
});
