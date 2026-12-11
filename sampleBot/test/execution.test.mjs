import assert from "node:assert/strict";
import { test } from "node:test";
import { ExchangeClient, InfoClient } from "@nktkas/hyperliquid";
import { privateKeyToAccount } from "viem/accounts";
import {
  clientOrderId, fundingChargesFromUpdates, ExchangeFillUnavailableError,
  HyperliquidExecutionAdapter,
} from "../dist/paper-execution/hyperliquid-execution.adapter.js";

const privateKey = `0x${"1".padStart(64, "0")}`;
const agentAddress = privateKeyToAccount(privateKey).address;
const accountAddress = "0xc60A35cfCf13374C588e156e7d52459125Ff5D03";
const universe = [{ name: "BTC", isDelisted: false, maxLeverage: 50, szDecimals: 3 }];

test("maps hyperliquid funding deltas to positive-cost charges", () => {
  const charges = fundingChargesFromUpdates([
    { time: 1_800_000_000_000, delta: { coin: "BTC", usdc: "-0.25" } },
    { time: 1_800_003_600_000, delta: { coin: "BTC", usdc: "0.10" } },
    { time: 1_800_007_200_000, delta: { coin: "ETH", usdc: "-1" } },
  ], "BTC");
  assert.deepEqual(charges, [
    { timestamp: 1_800_000_000_000, amount: 0.25 },
    { timestamp: 1_800_003_600_000, amount: -0.1 },
  ]);
});

function config(overrides = {}) {
  const values = {
    HYPERLIQUID_NETWORK: "testnet",
    MARKET_DATA_TIMEOUT_MS: 10_000,
    SLIPPAGE_BPS: 2,
    HYPERLIQUID_ACCOUNT_ADDRESS: accountAddress,
    HYPERLIQUID_AGENT_ADDRESS: agentAddress,
    HYPERLIQUID_AGENT_PRIVATE_KEY: privateKey,
    ...overrides,
  };
  return {
    getOrThrow(key) {
      if (!(key in values)) throw new Error(`Missing config ${key}`);
      return values[key];
    },
    get(key) { return values[key]; },
  };
}

test("sets isolated leverage and submits price-protected IOC orders", async (t) => {
  let leverage;
  const submitted = [];
  t.mock.method(InfoClient.prototype, "meta", async () => ({ universe }));
  t.mock.method(ExchangeClient.prototype, "updateLeverage", async (params) => {
    leverage = params;
  });
  t.mock.method(ExchangeClient.prototype, "order", async (params) => {
    submitted.push(params);
    return {
      response: { data: { statuses: [{
        filled: { oid: submitted.length, avgPx: "100.02", totalSz: "0.25" },
      }] } },
    };
  });
  const adapter = new HyperliquidExecutionAdapter(config());
  assert.equal(await adapter.setLeverage("BTC", 5), 3);
  assert.deepEqual(leverage, { asset: 0, isCross: false, leverage: 5 });

  const cloid = clientOrderId("isolated-ioc-test");
  const filled = await adapter.executeIoc(
    "BTC", "LONG", { ask: 100, bid: 99.9 }, 0.25, false, cloid,
  );
  assert.equal(filled.orderId, 1);
  assert.equal(filled.quantity, 0.25);
  assert.equal(submitted[0].grouping, "na");
  assert.deepEqual(submitted[0].orders[0], {
    a: 0, b: true, p: "100.02", s: "0.250", r: false,
    t: { limit: { tif: "Ioc" } }, c: cloid,
  });

  await adapter.executeIoc(
    "BTC", "SHORT", { ask: 100.1, bid: 100 }, 0.25, true,
    clientOrderId("reduce-only-ioc-test"),
  );
  assert.equal(submitted[1].orders[0].b, false);
  assert.equal(submitted[1].orders[0].r, true);
  assert.deepEqual(submitted[1].orders[0].t, { limit: { tif: "Ioc" } });
});

test("aggregates only matching order fills and reports delayed fill history explicitly", async (t) => {
  const orderId = 22;
  const cloid = clientOrderId("fill-aggregation-test");
  let fills = [
    { oid: orderId, cloid, px: "100", sz: "0.1", fee: "0.01", closedPnl: "0", time: 1000, tid: 1 },
    { oid: orderId, cloid, px: "102", sz: "0.15", fee: "0.015", closedPnl: "0", time: 1100, tid: 2 },
    { oid: 23, cloid, px: "200", sz: "1", fee: "1", closedPnl: "0", time: 1200, tid: 3 },
  ];
  t.mock.method(InfoClient.prototype, "userFillsByTime", async () => fills);
  const adapter = new HyperliquidExecutionAdapter(config());
  const fill = await adapter.orderFills(orderId, cloid, 900);
  assert.deepEqual({ ...fill, price: 0 }, {
    fee: 0.025, realizedPnl: 0, quantity: 0.25, price: 0, timestamp: 1100,
  });
  assert.ok(Math.abs(fill.price - 101.2) < 1e-12);

  fills = [];
  await assert.rejects(
    adapter.orderFills(orderId, cloid, 900),
    (error) => error instanceof ExchangeFillUnavailableError,
  );
});

test("pages forward past a full fill response and deduplicates by venue trade id", async (t) => {
  const cloid = clientOrderId("fill-pagination-test");
  const page = Array.from({ length: 2_000 }, (_, index) => ({
    oid: 77, cloid, px: "100", sz: "1", fee: "0.01", closedPnl: "0",
    time: 1_000 + index * 10, tid: index + 1,
  }));
  const lastPage = {
    oid: 77, cloid, px: "100", sz: "1", fee: "0.01", closedPnl: "0",
    time: page.at(-1).time + 10, tid: 2_001,
  };
  const all = [...page, lastPage];
  const calls = [];
  t.mock.method(InfoClient.prototype, "userFillsByTime", async ({ startTime }) => {
    calls.push(startTime);
    return all.filter((fill) => fill.time >= startTime).slice(0, 2_000);
  });
  const adapter = new HyperliquidExecutionAdapter(config());
  const totals = await adapter.orderFills(77, cloid, 900);
  assert.equal(totals.quantity, 2_001);
  assert.equal(calls.length, 2);
  assert.equal(calls[1], page.at(-1).time + 1);

  // A full page that cannot advance within one instant is ambiguous, not empty.
  t.mock.method(InfoClient.prototype, "userFillsByTime", async () =>
    Array.from({ length: 2_000 }, (_, index) => ({
      oid: 77, cloid, px: "100", sz: "1", fee: "0", closedPnl: "0",
      time: 5_000, tid: index + 1,
    })));
  await assert.rejects(adapter.findOrderFills(cloid, 900), /one timestamp/);
});

test("reads account-wide exposure for the portfolio guard", async (t) => {
  const position = (overrides = {}) => ({
    coin: "BTC", szi: "0.1", leverage: { type: "cross", value: 5 },
    entryPx: "100", positionValue: "500", unrealizedPnl: "2.5",
    returnOnEquity: "0.05", liquidationPx: null, marginUsed: "50", maxLeverage: 50,
    cumFunding: { allTime: "0", sinceOpen: "0", sinceChange: "0" },
    ...overrides,
  });
  t.mock.method(InfoClient.prototype, "clearinghouseState", async () => ({
    marginSummary: {
      accountValue: "1000.5", totalNtlPos: "500", totalRawUsd: "1000", totalMarginUsed: "50",
    },
    crossMarginSummary: {
      accountValue: "1000.5", totalNtlPos: "500", totalRawUsd: "1000", totalMarginUsed: "50",
    },
    crossMaintenanceMarginUsed: "10",
    withdrawable: "900",
    assetPositions: [
      { type: "oneWay", position: position() },
      { type: "oneWay", position: position({ coin: "ETH", szi: "0" }) },
    ],
    time: 1_800_000_000_000,
  }));
  const adapter = new HyperliquidExecutionAdapter(config());
  assert.deepEqual(await adapter.accountSnapshot(), {
    accountValueUsd: 1000.5,
    marginUsedUsd: 50,
    notionalUsd: 500,
    unrealizedPnlUsd: 2.5,
    openPositions: 1,
    asOf: 1_800_000_000_000,
    source: "venue",
  });
});

test("uses unified USDC availability and rejects unsupported portfolio margin", async (t) => {
  let abstraction = "unifiedAccount";
  t.mock.method(InfoClient.prototype, "userAbstraction", async () => abstraction);
  t.mock.method(InfoClient.prototype, "spotMeta", async () => ({
    tokens: [{ name: "USDC", index: 0, isCanonical: true }],
  }));
  t.mock.method(InfoClient.prototype, "spotClearinghouseState", async () => ({
    balances: [{ coin: "USDC", token: 0, total: "100", hold: "20", entryNtl: "0" }],
    tokenToAvailableAfterMaintenance: [[0, "65"]],
  }));
  const adapter = new HyperliquidExecutionAdapter(config());
  assert.equal(await adapter.availableUsd(), 65);

  abstraction = "portfolioMargin";
  await assert.rejects(adapter.availableUsd(), /Unsupported Hyperliquid account abstraction: portfolioMargin/);
});
