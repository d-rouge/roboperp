import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateAccountRisk } from "../dist/safety/account-risk.service.js";

const snapshot = {
  accountValueUsd: 10_000,
  marginUsedUsd: 1_000,
  notionalUsd: 4_000,
  unrealizedPnlUsd: -100,
  openPositions: 1,
  asOf: 1_800_000_000_000,
  source: "venue",
};

const limits = {
  maxNotionalUsd: 10_000,
  maxMarginUtilization: 0.5,
  maxOpenPositions: 3,
  maxDailyLossPct: 0.05,
};

function reservations(overrides = {}) {
  return { count: 0, notionalUsd: 0, marginUsd: 0, ...overrides };
}

function evaluate(overrides = {}) {
  return evaluateAccountRisk({
    snapshot,
    reservations: reservations(),
    notionalUsd: 1_000,
    marginUsd: 100,
    limits,
    dailyStartEquityUsd: 10_000,
    ...overrides,
  });
}

test("allows an entry while every account limit still has room", () => {
  assert.deepEqual(evaluate(), { allowed: true });
});

test("counts in-flight reservations and the planned entry together", () => {
  assert.deepEqual(evaluate({ reservations: reservations({
    count: 1, notionalUsd: 5_001, marginUsd: 100,
  }) }), { allowed: false, reason: "account_notional_limit" });
});

test("blocks aggregate notional, margin and simultaneous positions", () => {
  assert.deepEqual(evaluate({ notionalUsd: 6_001 }), {
    allowed: false, reason: "account_notional_limit",
  });
  assert.deepEqual(evaluate({ notionalUsd: 100, marginUsd: 4_500 }), {
    allowed: false, reason: "account_margin_utilization_limit",
  });
  assert.deepEqual(evaluate({
    reservations: reservations({ count: 2 }),
    notionalUsd: 100,
    marginUsd: 10,
  }), { allowed: false, reason: "account_position_limit" });
});

test("blocks an account-wide daily loss measured from the first UTC read", () => {
  assert.deepEqual(evaluate({ dailyStartEquityUsd: 10_600 }), {
    allowed: false, reason: "account_daily_loss_limit",
  });
  assert.deepEqual(evaluate({ dailyStartEquityUsd: null }), {
    allowed: false, reason: "account_daily_baseline_unavailable",
  });
  // Exactly at the threshold counts as breached.
  assert.deepEqual(evaluate({ dailyStartEquityUsd: 10_000 / 0.95 }), {
    allowed: false, reason: "account_daily_loss_limit",
  });
});

test("fails closed on invalid or empty account state", () => {
  assert.deepEqual(evaluate({ snapshot: { ...snapshot, accountValueUsd: 0 } }), {
    allowed: false, reason: "account_equity_unavailable",
  });
  assert.deepEqual(evaluate({ snapshot: { ...snapshot, notionalUsd: Number.NaN } }), {
    allowed: false, reason: "account_state_invalid",
  });
  assert.deepEqual(evaluate({ notionalUsd: 0 }), {
    allowed: false, reason: "account_state_invalid",
  });
  assert.deepEqual(evaluate({ snapshot: { ...snapshot, openPositions: -1 } }), {
    allowed: false, reason: "account_state_invalid",
  });
});

test("a zero limit disables that specific guard", () => {
  assert.deepEqual(evaluate({
    limits: { ...limits, maxNotionalUsd: 0, maxOpenPositions: 0, maxDailyLossPct: 0 },
    notionalUsd: 1_000_000,
    marginUsd: 5_000,
    reservations: reservations({ count: 100 }),
    dailyStartEquityUsd: null,
  }), { allowed: false, reason: "account_margin_utilization_limit" });

  assert.deepEqual(evaluate({
    limits: { maxNotionalUsd: 0, maxMarginUtilization: 1, maxOpenPositions: 0, maxDailyLossPct: 0 },
    notionalUsd: 1_000_000,
    marginUsd: 100_000,
    reservations: reservations({ count: 100 }),
    dailyStartEquityUsd: null,
  }), { allowed: true });
});
