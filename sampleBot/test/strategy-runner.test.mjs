import assert from "node:assert/strict";
import { test } from "node:test";
import { StrategyRunnerService } from "../dist/paper-execution/strategy-runner.service.js";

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
    await runner.runCycle();
    enabled = false;
    await runner.runCycle();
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
