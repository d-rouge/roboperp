import assert from "node:assert/strict";
import { test } from "node:test";
import { NestFactory } from "@nestjs/core";
import { getConnectionToken } from "@nestjs/mongoose";
import { createConnection } from "mongoose";

const uri = `mongodb://127.0.0.1:27017/samplebot_observability_it_${process.pid}_${Date.now()}`;
process.env.MONGODB_URI = uri;

const { AppModule } = await import("../dist/app.module.js");
const { PaperExecutionService } = await import("../dist/paper-execution/paper-execution.service.js");
const { DecisionService } = await import("../dist/observability/decision.service.js");

test("HTTP: status, journal, daily trades, and persisted rejected signals", async () => {
  let app;
  try {
    app = await NestFactory.create(AppModule, { logger: false });
    await app.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
    const get = async (path) => {
      const response = await fetch(`${base}${path}`);
      return { status: response.status, body: await response.json() };
    };
    const first = await get("/status");
    assert.equal(first.status, 200);
    assert.equal(first.body.status, "idle");
    assert.equal(first.body.automaticTrading, false);
    assert.deepEqual((await get("/health")).body, { status: "ok", journal: "ready" });

    const paper = app.get(PaperExecutionService);
    const decisions = app.get(DecisionService);
    const day = Date.parse("2026-09-24T00:00:00Z");
    const candle = {
      openTime: day + 300_000, closeTime: day + 600_000,
      open: 100, high: 110, low: 90, close: 105, volume: 1, trades: 1,
    };
    const signal = {
      id: `BTC:${candle.openTime}:LONG`, market: "BTC", direction: "LONG",
      candle, previousCandle: candle, trendCloseTime: candle.closeTime,
      indicators: {
        trendFastEma: 110, trendSlowEma: 105, signalEma: 100,
        previousSignalEma: 100, atr: 2,
      },
    };
    const noSignal = {
      trendCloseTime: candle.closeTime, signalCloseTime: candle.closeTime + 300_000,
      trendFastEma: 101.5, trendSlowEma: 99.25,
      signalEma: 100.5, previousSignalEma: 100.25, atr: 1.75,
      trendDirection: "LONG", reason: "no_pullback", signal: null,
    };
    const timestamp = candle.closeTime + 1000;
    assert.equal((await paper.open(signal, {
      timestamp, bid: 100, ask: 101, bidSize: 50, askSize: 50,
    }, timestamp)).executed, true);
    const closeTime = timestamp + 1000;
    const closed = await paper.close({
      timestamp: closeTime, bid: 95, ask: 96, bidSize: 50, askSize: 50,
    }, closeTime);
    assert.equal(closed.executed, true);

    await decisions.recordNoSignal("BTC", candle.openTime + 300_000, noSignal);
    await decisions.recordNoSignal("BTC", candle.openTime + 300_000, noSignal);
    await decisions.recordRejected(signal, timestamp, "daily_trade_limit");
    await decisions.recordRejected(signal, timestamp, "daily_trade_limit");
    await decisions.recordRejected(signal, timestamp + 1, "cooldown");

    const status = (await get("/status")).body;
    assert.equal(status.completedTrades, 1);
    assert.equal(status.balance, closed.event.balance);
    assert.equal(status.position, null);
    const metrics = (await get("/performance?date=2026-09-24")).body;
    assert.equal(metrics.completedTrades, 1);
    assert.equal(metrics.openedTrades, 1);
    assert.equal(metrics.realizedPnl, closed.event.realizedPnl);
    assert.equal(metrics.totalCompletedTrades, 1);
    assert.equal((await get("/performance?date=2026-09-25")).body.completedTrades, 0);
    const trades = (await get("/trades")).body;
    assert.equal(trades.items.length, 1);
    assert.equal(trades.items[0].type, "CLOSE");
    assert.equal(trades.items[0].tradeId, signal.id);

    const journalFirst = (await get("/journal?limit=1")).body;
    assert.equal(journalFirst.items[0].type, "CLOSE");
    assert.ok(journalFirst.nextCursor);
    const journalNext = (await get(`/journal?limit=1&before=${journalFirst.nextCursor}`)).body;
    assert.equal(journalNext.items[0].type, "OPEN");
    assert.equal(journalNext.nextCursor, null);
    assert.equal((await get(`/journal?tradeId=${encodeURIComponent(signal.id)}`)).body.items.length, 2);

    const decisionFirst = (await get("/signals/decisions?limit=1")).body;
    assert.ok(decisionFirst.nextCursor);
    const decisionNext = (await get(
      `/signals/decisions?limit=1&before=${decisionFirst.nextCursor}`,
    )).body;
    assert.notEqual(decisionFirst.items[0].decisionId, decisionNext.items[0].decisionId);
    assert.equal((await get("/signals/decisions")).body.items.length, 3);
    const allDecisions = (await get("/signals/decisions")).body.items;
    const storedNoSignal = allDecisions.find((item) => item.kind === "NO_SIGNAL");
    assert.equal(storedNoSignal.reason, "no_signal");
    assert.deepEqual(storedNoSignal.analysis, {
      reason: "no_pullback", trendDirection: "LONG",
      trendCloseTime: noSignal.trendCloseTime, signalCloseTime: noSignal.signalCloseTime,
      trendFastEma: 101.5, trendSlowEma: 99.25,
      signalEma: 100.5, previousSignalEma: 100.25, atr: 1.75,
    });
    assert.ok(allDecisions.filter((item) => item.kind === "REJECTED")
      .every((item) => item.analysis === null));
    const rejected = (await get("/signals/rejected")).body;
    assert.equal(rejected.items.length, 2);
    assert.ok(rejected.items.every((item) => item.kind === "REJECTED"));
    assert.equal((await get("/journal?limit=101")).status, 400);
    assert.equal((await get("/journal?before=not-a-cursor")).status, 400);
    assert.equal((await get("/performance?date=2026-02-30")).status, 400);

    await app.get(getConnectionToken()).close();
    const unavailable = await get("/status");
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.body.reason, "journal_unavailable");
    assert.equal((await get("/health")).status, 503);
    assert.equal((await get("/performance?date=2026-09-24")).status, 503);
    assert.equal((await get("/journal")).status, 503);
    assert.equal((await get("/signals/rejected")).status, 503);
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
