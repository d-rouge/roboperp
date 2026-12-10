import assert from "node:assert/strict";
import { test } from "node:test";
import { NestFactory } from "@nestjs/core";
import { getConnectionToken } from "@nestjs/mongoose";
import { createConnection } from "mongoose";

const dbName = `samplebot_it_${process.pid}_${Date.now()}`;
const uri = `mongodb://127.0.0.1:27017/${dbName}`;
process.env.MONGODB_URI = uri;

const { AppModule } = await import("../dist/app.module.js");
const { JournalService } = await import("../dist/journal/journal.service.js");
const { PaperExecutionService } = await import("../dist/paper-execution/paper-execution.service.js");

test("MongoDB: unique events, restart with an open position, and pause while unavailable", async () => {
  let app;
  try {
    app = await NestFactory.createApplicationContext(AppModule, { logger: false });
    const paper = app.get(PaperExecutionService);
    const journal = app.get(JournalService);
    const candleClose = Math.floor(Date.now() / 300_000) * 300_000;
    const timestamp = candleClose + 1000;
    const candle = {
      openTime: candleClose - 300_000, closeTime: candleClose,
      open: 100, high: 110, low: 90, close: 105, volume: 1, trades: 1,
    };
    const signal = {
      id: `BTC:${candle.openTime}:LONG`, market: "BTC", direction: "LONG",
      candle, previousCandle: candle, trendCloseTime: candleClose,
      indicators: {
        trendFastEma: 110, trendSlowEma: 105,
        signalEma: 100, previousSignalEma: 100, atr: 2,
      },
    };
    const entry = {
      timestamp, bid: 100, ask: 101, bidSize: 50, askSize: 50,
    };
    const opened = await paper.open(signal, entry, timestamp);
    assert.equal(opened.executed, true);
    assert.equal((await journal.list()).length, 1);
    await assert.rejects(journal.append(opened.event), /duplicato/);
    await app.close();
    app = await NestFactory.createApplicationContext(AppModule, { logger: false });
    const restarted = app.get(PaperExecutionService);
    assert.equal((await restarted.replay()).position.tradeId, signal.id);
    assert.equal((await restarted.open(signal, entry, timestamp)).executed, false);

    await app.get(getConnectionToken()).close();
    const exit = {
      timestamp: timestamp + 1000, bid: 95, ask: 96, bidSize: 50, askSize: 50,
    };
    await assert.rejects(restarted.close(exit, exit.timestamp));
    await app.close();
    app = await NestFactory.createApplicationContext(AppModule, { logger: false });
    const resumed = app.get(PaperExecutionService);
    assert.equal((await resumed.replay()).position.tradeId, signal.id);
    const closed = await resumed.close(exit, exit.timestamp);
    assert.equal(closed.executed, true);
    assert.equal(closed.event.reason, "STOP");
    assert.equal((await app.get(JournalService).list()).length, 2);
    assert.equal((await resumed.close(exit, exit.timestamp)).reason, "no_position");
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
