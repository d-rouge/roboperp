import assert from "node:assert/strict";
import { test } from "node:test";
import { ObservabilityService } from "../dist/observability/observability.service.js";
import { parsePage } from "../dist/observability/pagination.js";

const day = Date.parse("2026-09-24T00:00:00Z");
const state = {
  balance: 9935,
  position: null,
  openedAt: [day - 1000, day + 1, day + 3000],
  closedTrades: [
    { timestamp: day - 1, pnl: -20 },
    { timestamp: day + 2000, pnl: 15 },
    { timestamp: day + 4000, pnl: -30 },
    { timestamp: day + 86_400_000, pnl: -30 },
  ],
  processedSignals: [],
  lastClosedAt: day + 86_400_000,
};

const closeEvents = state.closedTrades.map((trade) => ({
  type: "CLOSE", timestamp: trade.timestamp, realizedPnl: trade.pnl,
  funding: 0, fundingCharges: [],
}));

function service(connection = { readyState: 1 }, events = closeEvents, replay = async () => state) {
  return new ObservabilityService(
    connection,
    { replay },
    { page: async () => ({ items: [], nextCursor: null }), list: async () => events },
    { page: async () => ({ items: [], nextCursor: null }) },
    { getOrThrow: (key) => ({
      MARKET: "BTC", HYPERLIQUID_NETWORK: "testnet", BOT_NAME: "sampleBot",
      EXECUTION_MODE: "exchange",
    })[key] },
    { isStrategyEnabled: async () => false },
  );
}

test("counts completed trades and realized P&L by UTC closing day", async () => {
  const result = await service().performance("2026-09-24");
  assert.deepEqual(result, {
    date: "2026-09-24",
    openedTrades: 2,
    completedTrades: 2,
    wins: 1,
    losses: 1,
    pricePnl: -15,
    funding: 0,
    fundingUnavailable: false,
    realizedPnl: -15,
    totalCompletedTrades: 4,
    currentBalance: 9935,
  });
  const other = await service().performance("2026-09-25");
  assert.equal(other.completedTrades, 1);
});

test("attributes hourly funding to the UTC day it was charged", async () => {
  const closeAt = day + 2 * 3_600_000;
  const chargedAt = day + 86_400_000 + 1_000;
  const events = [{
    type: "CLOSE", timestamp: closeAt, realizedPnl: -5, funding: 3,
    fundingCharges: [{ timestamp: chargedAt, amount: 3 }],
  }];
  const localState = {
    ...state, openedAt: [day + 1], closedTrades: [{ timestamp: closeAt, pnl: -5 }], balance: 9_995,
  };
  const dayOne = await service({ readyState: 1 }, events, async () => localState)
    .performance("2026-09-24");
  assert.equal(dayOne.pricePnl, -2);
  assert.equal(dayOne.funding, 0);
  assert.equal(dayOne.realizedPnl, -2);

  const dayTwo = await service({ readyState: 1 }, events, async () => localState)
    .performance("2026-09-25");
  assert.equal(dayTwo.pricePnl, 0);
  assert.equal(dayTwo.funding, 3);
  assert.equal(dayTwo.realizedPnl, -3);
});

test("reports exchange mode and the persisted strategy state", async () => {
  const result = await service().status();
  assert.equal(result.status, "idle");
  assert.equal(result.mode, "exchange");
  assert.equal(result.automaticTrading, false);
  assert.equal(result.completedTrades, 4);
  assert.deepEqual(await service().health(), { status: "ok", executionJournal: "ready" });
});

test("journal failures never return success-shaped health or performance data", async () => {
  await assert.rejects(service({ readyState: 0 }).status(), (error) => error.status === 503);
  await assert.rejects(service({ readyState: 0 }).performance("2026-09-24"),
    (error) => error.status === 503);
});

test("enforces bounded pagination and strict MongoDB cursors", () => {
  assert.equal(parsePage().limit, 50);
  assert.equal(parsePage("100", "507f1f77bcf86cd799439011").before.toHexString(),
    "507f1f77bcf86cd799439011");
  for (const bad of ["0", "101", "2.5", "1e2", "nan", ""]) {
    assert.throws(() => parsePage(bad), (error) => error.status === 400);
  }
  assert.throws(() => parsePage("1", "invalid"), (error) => error.status === 400);
});
