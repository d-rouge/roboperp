import assert from "node:assert/strict";
import { test } from "node:test";
import { NestFactory } from "@nestjs/core";
import { ConfigService } from "@nestjs/config";
import { getConnectionToken } from "@nestjs/mongoose";
import { createConnection } from "mongoose";

const uri = `mongodb://127.0.0.1:27017/samplebot_safety_it_${process.pid}_${Date.now()}`;
process.env.MONGODB_URI = uri;

const { AppModule } = await import("../dist/app.module.js");
const { ExecutionIntentService } = await import("../dist/safety/execution-intent.service.js");
const { OwnershipService } = await import("../dist/safety/ownership.service.js");
const { CapitalAllocationService } = await import("../dist/capital/capital-allocation.service.js");
const { BotsService } = await import("../dist/bots/bots.service.js");
const { RuntimeStateService } = await import("../dist/safety/runtime-state.service.js");
const { AccountRiskService } = await import("../dist/safety/account-risk.service.js");

test("MongoDB: intents transition once and only one owner can hold the fence", async () => {
  let app;
  try {
    // First boot seeds the immutable initial allocation.
    app = await NestFactory.createApplicationContext(AppModule, { logger: false });
    const seeded = await app.get(CapitalAllocationService).list();
    assert.equal(seeded.length, 1);
    assert.equal(seeded[0].reason, "initial");
    await app.close();
    app = undefined;

    // A controller deposit is stored as a pending adjustment and becomes the
    // next immutable epoch on the following startup.
    const setup = await createConnection(uri).asPromise();
    try {
      await setup.collection("bots").updateOne(
        { _id: "sampleBot" },
        { $set: { pendingCapitalAdjustment: {
          adjustmentUsd: 500, requestedAt: Date.now(), note: "integration deposit",
        } } },
      );
    } finally {
      await setup.close();
    }
    app = await NestFactory.createApplicationContext(AppModule, { logger: false });
    const allocations = await app.get(CapitalAllocationService).list();
    assert.equal(allocations.length, 2);
    assert.equal(allocations[1].startingBalanceUsd, allocations[0].startingBalanceUsd + 500);
    assert.equal(allocations[1].reason, "deposit");
    assert.equal(allocations[1].effectiveFrom >= allocations[0].effectiveFrom, true);
    assert.equal((await app.get(getConnectionToken()).db.collection("bots")
      .findOne({ _id: "sampleBot" })).pendingCapitalAdjustment, undefined);

    const runtime = app.get(RuntimeStateService);
    await app.get(BotsService).publishSafety(runtime.snapshot());
    const published = await app.get(getConnectionToken()).db.collection("bots")
      .findOne({ _id: "sampleBot" });
    assert.equal(published.safety.exposure.status, "FLAT");
    assert.equal(published.safety.entriesAllowed, true);

    const intents = app.get(ExecutionIntentService);
    const signalId = "BTC:1800000000000:LONG";
    const input = {
      signalId,
      market: "BTC",
      direction: "LONG",
      quantity: 0.5,
      price: 100,
      stop: 98,
      target: 104,
      sizeDecimals: 5,
      entryClientOrderId: "0x1111111111111111111111111111111111111111111111111111111111111111",
      stopClientOrderId: "0x2222222222222222222222222222222222222222222222222222222222222222",
      targetClientOrderId: "0x3333333333333333333333333333333333333333333333333333333333333333",
      openedAt: 1_800_000_000_000,
      epoch: 1,
    };
    const created = await intents.prepare(input);
    assert.equal(created.created, true);
    const replay = await intents.prepare(input);
    assert.equal(replay.created, false);
    assert.equal(replay.intent.state, "PREPARED");
    assert.equal(replay.intent._id, created.intent._id);

    const id = created.intent._id;
    await intents.transition(id, ["PREPARED"], "PROTECTED");
    assert.equal((await intents.read(id)).state, "PROTECTED");
    assert.equal(await intents.hasBlockingFault(), false);
    await assert.rejects(
      intents.transition(id, ["PREPARED"], "CLOSED"),
      /is PROTECTED/,
    );
    await intents.transition(id, ["PROTECTED"], "CLOSED");
    assert.equal(await intents.findActiveForSignal(signalId), null);
    assert.equal(await intents.findActiveForSignal("BTC:1800000000000:SHORT"), null);

    const owner = app.get(OwnershipService);
    const epoch = await owner.ensureOwned();
    assert.equal(typeof epoch, "number");
    assert.equal(await owner.ensureOwned(), epoch);

    const contender = new OwnershipService(
      app.get(getConnectionToken()),
      app.get(ConfigService),
    );
    assert.equal(await contender.ensureOwned(), null);
    assert.equal(contender.currentEpoch, null);

    // Graceful shutdown releases immediately; the contender can take over.
    await owner.onModuleDestroy();
    const nextEpoch = await contender.ensureOwned();
    assert.equal(typeof nextEpoch, "number");
    assert.ok(nextEpoch > epoch);
    await contender.onModuleDestroy();
  } finally {
    if (app) await app.close();
    const cleanup = await createConnection(uri).asPromise();
    try {
      await cleanup.dropDatabase();
    } finally {
      await cleanup.close();
    }
  }
});

test("MongoDB: the account risk guard reserves atomically and fails closed", async () => {
  let app;
  try {
    app = await NestFactory.createApplicationContext(AppModule, { logger: false });
    const connection = app.get(getConnectionToken());
    const account = "0xc60A35cfCf13374C588e156e7d52459125Ff5D03";
    const snapshot = {
      accountValueUsd: 10_000, marginUsedUsd: 1_000, notionalUsd: 400,
      unrealizedPnlUsd: 0, openPositions: 1, asOf: Date.now(), source: "venue",
    };
    const venue = { async accountSnapshot() { return { ...snapshot }; } };
    const config = new ConfigService({
      EXECUTION_MODE: "exchange",
      MAX_ACCOUNT_NOTIONAL_USD: 1_000,
      MAX_MARGIN_UTILIZATION: 0.5,
      MAX_ACCOUNT_OPEN_POSITIONS: 2,
      MAX_ACCOUNT_DAILY_LOSS: 0,
      ACCOUNT_RISK_LOCK_MS: 5_000,
      ACCOUNT_RISK_RESERVATION_TTL_MS: 60_000,
    });
    const guard = new AccountRiskService(venue, connection, config);
    const input = (tradeId) => ({
      botName: "sampleBot", network: "testnet", accountAddress: account,
      market: "BTC", tradeId, notionalUsd: 400, marginUsd: 100,
    });

    const first = await guard.checkAndReserve(input("a"));
    assert.equal(first.allowed, true);
    assert.equal(typeof first.reservationId, "string");
    assert.equal((await guard.status()).state, "allowed");

    // Retrying the same trade id reuses the reservation instead of counting it twice.
    const retry = await guard.checkAndReserve(input("a"));
    assert.deepEqual(retry, { allowed: true, reservationId: first.reservationId });

    // The in-flight reservation counts against the aggregate limit.
    assert.deepEqual(await guard.checkAndReserve(input("b")), {
      allowed: false, reason: "account_notional_limit", reservationId: null,
    });
    await guard.release(first.reservationId);
    const afterRelease = await guard.checkAndReserve(input("b"));
    assert.equal(afterRelease.allowed, true);
    await guard.release(afterRelease.reservationId);

    // The daily baseline is the first equity read of the UTC day.
    const dailyConfig = new ConfigService({
      EXECUTION_MODE: "exchange",
      MAX_ACCOUNT_NOTIONAL_USD: 0,
      MAX_MARGIN_UTILIZATION: 1,
      MAX_ACCOUNT_OPEN_POSITIONS: 0,
      MAX_ACCOUNT_DAILY_LOSS: 0.05,
      ACCOUNT_RISK_LOCK_MS: 5_000,
      ACCOUNT_RISK_RESERVATION_TTL_MS: 60_000,
    });
    const dailyVenue = { async accountSnapshot() { return { ...snapshot }; } };
    const daily = new AccountRiskService(dailyVenue, connection, dailyConfig);
    const dailyInput = (tradeId) => ({
      ...input(tradeId), accountAddress: "0x0000000000000000000000000000000000000001",
    });
    const baseline = await daily.checkAndReserve(dailyInput("d1"));
    assert.equal(baseline.allowed, true);
    await daily.release(baseline.reservationId);
    snapshot.accountValueUsd = 9_000;
    assert.deepEqual(await daily.checkAndReserve(dailyInput("d2")), {
      allowed: false, reason: "account_daily_loss_limit", reservationId: null,
    });

    // An unreadable venue never becomes "account is flat".
    const unavailable = new AccountRiskService({
      async accountSnapshot() { throw new Error("venue down"); },
    }, connection, config);
    assert.deepEqual(await unavailable.checkAndReserve(input("c")), {
      allowed: false, reason: "account_state_unavailable", reservationId: null,
    });
  } finally {
    if (app) await app.close();
    const cleanup = await createConnection(uri).asPromise();
    try {
      await cleanup.dropDatabase();
    } finally {
      await cleanup.close();
    }
  }
});
