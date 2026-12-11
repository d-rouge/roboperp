import { readFile, writeFile } from "node:fs/promises";
import { runBacktest } from "./backtest.js";
import { datasetHash, validateDataset } from "./dataset.js";
import { compareForward, tradesFromJournal } from "./forward-compare.js";
import { evaluateGate } from "./gate.js";
import type { BacktestConfig, Preregistration, ResearchDataset } from "./types.js";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function required(name: string): string {
  const value = arg(name);
  if (!value) throw new Error(`Missing --${name}`);
  return value;
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command === "run") {
    const dataset = await readJson<ResearchDataset>(required("dataset"));
    const errors = validateDataset(dataset);
    if (errors.length) throw new Error(`Invalid dataset: ${errors.join("; ")}`);
    const config = await readJson<BacktestConfig>(required("config"));
    const report = runBacktest(dataset, config, {
      usedForTuning: process.argv.includes("--tuning"),
      codeVersion: arg("code-version") ?? "unversioned",
    });
    const out = required("out");
    await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify({
      event: "backtest_complete", out, datasetHash: report.dataset.hash,
      trades: report.metrics.tradeCount, expectancyR: report.metrics.expectancyR,
      usedForTuning: report.usedForTuning,
    }));
    return;
  }
  if (command === "gate") {
    const report = await readJson<Parameters<typeof evaluateGate>[0]>(required("report"));
    const prereg = await readJson<Preregistration>(required("preregistration"));
    const result = evaluateGate(report, prereg);
    const out = arg("out");
    if (out) await writeFile(out, `${JSON.stringify(result, null, 2)}\n`);
    console.log(JSON.stringify(result));
    if (!result.passed) process.exitCode = 1;
    return;
  }
  if (command === "compare") {
    const paper = await readJson<Parameters<typeof compareForward>[0]>(required("paper"));
    const exchange = await readJson<Parameters<typeof compareForward>[1]>(required("exchange"));
    const result = compareForward(paper, exchange);
    const out = arg("out");
    if (out) await writeFile(out, `${JSON.stringify(result, null, 2)}\n`);
    console.log(JSON.stringify(result));
    return;
  }
  if (command === "export-journal") {
    const body = await readJson<unknown>(required("input"));
    const events = Array.isArray(body)
      ? body : typeof body === "object" && body !== null && Array.isArray((body as { items?: unknown }).items)
        ? (body as { items: unknown[] }).items : null;
    if (!events) throw new Error("Journal export must be an array or an object with items[]");
    const trades = tradesFromJournal(events as Parameters<typeof tradesFromJournal>[0]);
    const out = required("out");
    await writeFile(out, `${JSON.stringify(trades, null, 2)}\n`);
    console.log(JSON.stringify({ event: "journal_trades_exported", out, trades: trades.length }));
    return;
  }
  if (command === "hash") {
    const dataset = await readJson<ResearchDataset>(required("dataset"));
    const errors = validateDataset(dataset);
    if (errors.length) throw new Error(`Invalid dataset: ${errors.join("; ")}`);
    console.log(datasetHash(dataset));
    return;
  }
  throw new Error("Usage: cli.js <run|gate|compare|export-journal|hash> ...");
}

void main();
