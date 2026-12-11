import assert from "node:assert/strict";
import { test } from "node:test";
import { StrategyRunnerService } from "../dist/paper-execution/strategy-runner.service.js";

const runnerConfig = () => ({
  values: {
    MARKET_MONITOR_INTERVAL_MS: 60_000,
    CANDLE_PUBLICATION_GRACE_MS: 3_000,
    SIGNAL_VALIDITY_MS: 300_000,
    CANDLE_RETRY_BASE_MS: 2_000,
    CANDLE_RETRY_MAX_MS: 30_000,
  },
  getOrThrow(key) { return this.values[key]; },
  get() { return undefined; },
});

/** Runs one failing candle evaluation and the next cycle after the retry delay. */
async function failingCycle(error) {
  const originalNow = Date.now;
  let now = 1_800_000_000_000;
  let calls = 0;
  const records = [];
  Date.now = () => now;
  try {
    const runner = new StrategyRunnerService(
      { isStrategyEnabled: async () => true },
      {
        async step() {
          calls += 1;
          if (calls > 1) throw error;
          return { action: "NONE" };
        },
      },
      runnerConfig(),
      { record: async (level, event, payload) => records.push({ level, event, payload }) },
    );
    runner.logger.log = () => {};
    runner.logger.warn = () => {};
    runner.logger.error = () => {};

    await runner.runCycle();
    now += 304_000; // next 5m candle closed plus publication grace
    await runner.runCycle();
    const afterFailure = calls;
    const errors = records.filter((entry) => entry.event === "strategy_execution_error");
    const firstError = errors[0];
    now += 2_000; // first retry delay
    await runner.runCycle();
    return {
      afterFailure,
      afterRetry: calls,
      firstError,
      errorCount: records.filter((entry) => entry.event === "strategy_execution_error").length,
    };
  } finally {
    Date.now = originalNow;
  }
}

test("a retryable order-book failure keeps the candle pending and records why", async () => {
  const transport = Object.assign(
    new Error("Unknown HTTP request error: fetch failed"),
    { name: "HttpRequestError" },
  );
  const run = await failingCycle(new Error("Hyperliquid request failed (order book)", {
    cause: transport,
  }));
  assert.equal(run.afterFailure, 2);
  assert.equal(run.afterRetry, 3, "the same candle is retried");
  assert.equal(run.errorCount, 2, "both attempts are logged");
  assert.equal(run.firstError.level, "error");
  assert.equal(run.firstError.payload.retryable, "retryable");
  assert.equal(run.firstError.payload.cause, "Unknown HTTP request error: fetch failed");
  assert.equal(run.firstError.payload.errorName, "Error");
});

test("a malformed evaluation is permanent, consumes the candle and records it", async () => {
  const run = await failingCycle(new Error("Signal series is malformed"));
  assert.equal(run.afterFailure, 2);
  assert.equal(run.afterRetry, 2, "the candle is consumed instead of retried");
  assert.equal(run.errorCount, 1);
  assert.equal(run.firstError.payload.retryable, "permanent");
  assert.equal(run.firstError.payload.cause, undefined);
});

test("play starts evaluations, stop suspends them, and position management continues", async () => {
  const originalNow = Date.now;
  let now = 1_800_000_000_000;
  let enabled = false;
  const calls = [];
  Date.now = () => now;
  try {
    const runner = new StrategyRunnerService(
      { isStrategyEnabled: async () => enabled },
      {
        async step(allowNewEntries, requireEnabled) {
          calls.push([allowNewEntries, requireEnabled]);
          return { action: "NONE" };
        },
      },
      { getOrThrow: () => 10_000 },
    );
    runner.logger.log = () => {};

    await runner.runCycle();
    enabled = true;
    // Evaluation is keyed to a closed candle: wait for the next 5m candle to
    // close and its publication grace to pass.
    now = Math.floor(now / 300_000) * 300_000 + 300_000 + 10_000;
    await runner.runCycle();
    enabled = false;
    now += 10_000;
    await runner.runCycle();

    assert.deepEqual(calls, [
      [false, false],
      [true, true],
      [false, false],
    ]);
  } finally {
    Date.now = originalNow;
  }
});
