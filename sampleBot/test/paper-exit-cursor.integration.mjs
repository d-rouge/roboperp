import assert from "node:assert/strict";
import { test } from "node:test";
import { NestFactory } from "@nestjs/core";
import { createConnection } from "mongoose";

const dbName = `samplebot_exit_cursor_it_${process.pid}_${Date.now()}`;
const uri = `mongodb://127.0.0.1:27017/${dbName}`;
process.env.MONGODB_URI = uri;

const { AppModule } = await import("../dist/app.module.js");
const { PaperExitCursorService } = await import("../dist/execution/paper-exit-cursor.js");

test("MongoDB: the exit cursor is monotonic, isolated per trade, and validated", async () => {
  let app;
  try {
    app = await NestFactory.createApplicationContext(AppModule, { logger: false });
    const cursor = app.get(PaperExitCursorService);

    assert.equal(await cursor.lastScanned("BTC:1:LONG"), null);
    await cursor.advance("BTC:1:LONG", 1_800_000_000_000);
    await cursor.advance("BTC:1:LONG", 1_800_000_300_000);
    // A slower concurrent scan can never move the cursor backwards.
    await cursor.advance("BTC:1:LONG", 1_800_000_150_000);
    assert.equal(await cursor.lastScanned("BTC:1:LONG"), 1_800_000_300_000);

    // Another trade keeps its own progress.
    assert.equal(await cursor.lastScanned("BTC:2:SHORT"), null);
    await cursor.advance("BTC:2:SHORT", 1_800_000_600_000);
    assert.equal(await cursor.lastScanned("BTC:1:LONG"), 1_800_000_300_000);

    // Malformed values must fail closed instead of silently restarting a scan.
    await assert.rejects(cursor.advance("BTC:1:LONG", 0), /Invalid paper exit cursor/);
    await assert.rejects(cursor.advance("BTC:1:LONG", 1.5), /Invalid paper exit cursor/);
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
