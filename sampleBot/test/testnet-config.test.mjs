import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ExchangeClient, HttpTransport } from "@nktkas/hyperliquid";
import { privateKeyToAccount } from "viem/accounts";
import { CONFIG_SCHEMA } from "../dist/config.schema.js";
import { marketInfoClient } from "../dist/market-data/market-data.module.js";
import { verifyTestnetAccess } from "../dist/market-data/check-testnet.js";
import { ObservabilityService } from "../dist/observability/observability.service.js";
import { emaAtrPullbackMetadata, strategyCatalog } from "@algo-trading/strategies";

const account = "0xc60A35cfCf13374C588e156e7d52459125Ff5D03";
const key = `0x${"1".padStart(64, "0")}`;
const agent = privateKeyToAccount(key).address;
const testnet = {
  MONGODB_URI: "mongodb://127.0.0.1:27017/samplebot",
  HYPERLIQUID_NETWORK: "testnet",
  HYPERLIQUID_ACCOUNT_ADDRESS: account,
  HYPERLIQUID_AGENT_ADDRESS: agent,
};

function config(values) {
  return {
    get: (name) => values[name],
    getOrThrow(name) {
      if (values[name] === undefined) throw new Error(`Missing ${name}`);
      return values[name];
    },
  };
}

test("requires valid account and agent addresses for testnet and configured agents", () => {
  assert.equal(CONFIG_SCHEMA.validate({ MONGODB_URI: testnet.MONGODB_URI }).error, undefined);
  assert.equal(CONFIG_SCHEMA.validate(testnet).error, undefined);
  assert.match(CONFIG_SCHEMA.validate({
    ...testnet, HYPERLIQUID_ACCOUNT_ADDRESS: undefined,
  }).error.message, /HYPERLIQUID_ACCOUNT_ADDRESS/);
  assert.match(CONFIG_SCHEMA.validate({
    ...testnet, HYPERLIQUID_AGENT_ADDRESS: "0x123",
  }).error.message, /HYPERLIQUID_AGENT_ADDRESS/);
  assert.match(CONFIG_SCHEMA.validate({
    ...testnet, HYPERLIQUID_AGENT_PRIVATE_KEY: "invalid",
  }).error.message, /HYPERLIQUID_AGENT_PRIVATE_KEY/);
  assert.match(CONFIG_SCHEMA.validate({
    MONGODB_URI: testnet.MONGODB_URI,
    HYPERLIQUID_NETWORK: "mainnet",
    HYPERLIQUID_AGENT_PRIVATE_KEY: key,
  }).error.message, /HYPERLIQUID_ACCOUNT_ADDRESS/);
});

test("initial strategy selection accepts only installed catalog IDs", () => {
  const base = { MONGODB_URI: testnet.MONGODB_URI };
  assert.equal(CONFIG_SCHEMA.validate(base).value.STRATEGY_ID, emaAtrPullbackMetadata.id);
  for (const { id } of strategyCatalog) {
    assert.equal(CONFIG_SCHEMA.validate({ ...base, STRATEGY_ID: id }).error, undefined);
  }
  assert.match(CONFIG_SCHEMA.validate({ ...base, STRATEGY_ID: "not-installed" }).error.message,
    /STRATEGY_ID/);
});

test("bot display name defaults to RoboPerp and validates explicit values", () => {
  const base = { MONGODB_URI: testnet.MONGODB_URI };
  assert.equal(CONFIG_SCHEMA.validate(base).value.BOT_DISPLAY_NAME, "RoboPerp");
  assert.equal(CONFIG_SCHEMA.validate({ ...base, BOT_DISPLAY_NAME: "customBot" }).error, undefined);
  assert.ok(CONFIG_SCHEMA.validate({ ...base, BOT_DISPLAY_NAME: " " }).error);
});

test("Info client uses selected network endpoint", async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ universe: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    for (const network of ["mainnet", "testnet"]) {
      await marketInfoClient(config({
        HYPERLIQUID_NETWORK: network,
        MARKET_DATA_TIMEOUT_MS: 1000,
      })).meta();
    }
    assert.deepEqual(urls, [
      "https://api.hyperliquid.xyz/info",
      "https://api.hyperliquid-testnet.xyz/info",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("signed testnet check queries the main account and signs only a no-op", async () => {
  const calls = [];
  const result = await verifyTestnetAccess(
    config({ ...testnet, HYPERLIQUID_AGENT_PRIVATE_KEY: key }),
    { clearinghouseState: async (params) => { calls.push(params); return {}; } },
    (wallet) => {
      assert.equal(wallet.address, agent);
      return { noop: async ({ nonce }) => {
        assert.ok(nonce <= Date.now() && nonce > Date.now() - 1000);
        calls.push("noop");
        return { status: "ok" };
      } };
    },
  );
  assert.deepEqual(calls, [{ user: account }, "noop"]);
  assert.deepEqual(result, { account, agent, signedAction: "ok" });
});

test("SDK signs a no-op on testnet without transmitting the private key", async () => {
  const originalFetch = globalThis.fetch;
  let request;
  globalThis.fetch = async (url, options) => {
    request = { url: String(url), body: JSON.parse(options.body) };
    return new Response(JSON.stringify({ status: "ok", response: { type: "default" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const transport = new HttpTransport({ isTestnet: true });
    await verifyTestnetAccess(
      config({ ...testnet, HYPERLIQUID_AGENT_PRIVATE_KEY: key }),
      { clearinghouseState: async () => ({}) },
      (wallet) => new ExchangeClient({ transport, wallet }),
    );
    assert.equal(request.url, "https://api.hyperliquid-testnet.xyz/exchange");
    assert.equal(request.body.action.type, "noop");
    assert.ok(request.body.signature);
    assert.equal(JSON.stringify(request.body).includes(key), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("rejects missing or mismatched agent credentials before any network request", async () => {
  let called = false;
  const info = { clearinghouseState: async () => { called = true; return {}; } };
  const exchangeFor = () => { called = true; return { noop: async () => ({ status: "ok" }) }; };
  await assert.rejects(verifyTestnetAccess(config(testnet), info, exchangeFor), /Set HYPERLIQUID_AGENT_PRIVATE_KEY/);
  await assert.rejects(verifyTestnetAccess(config({
    ...testnet, HYPERLIQUID_AGENT_PRIVATE_KEY: key, HYPERLIQUID_AGENT_ADDRESS: account,
  }), info, exchangeFor), /does not match/);
  await assert.rejects(verifyTestnetAccess(config({
    ...testnet, HYPERLIQUID_NETWORK: "mainnet", HYPERLIQUID_AGENT_PRIVATE_KEY: key,
  }), info, exchangeFor), /only available on testnet/);
  assert.equal(called, false);
});

test("testnet check loads the key from .env and process environment takes precedence", () => {
  const directory = mkdtempSync(join(tmpdir(), "samplebot-env-"));
  const command = fileURLToPath(new URL("../dist/market-data/check-testnet.js", import.meta.url));
  const env = { ...process.env };
  for (const name of [
    "MONGODB_URI", "HYPERLIQUID_NETWORK", "HYPERLIQUID_ACCOUNT_ADDRESS",
    "HYPERLIQUID_AGENT_ADDRESS", "HYPERLIQUID_AGENT_PRIVATE_KEY",
  ]) delete env[name];
  try {
    writeFileSync(join(directory, ".env"), [
      `MONGODB_URI=${testnet.MONGODB_URI}`,
      "HYPERLIQUID_NETWORK=testnet",
      `HYPERLIQUID_ACCOUNT_ADDRESS=${account}`,
      `HYPERLIQUID_AGENT_ADDRESS=${account}`,
      `HYPERLIQUID_AGENT_PRIVATE_KEY=${key}`,
    ].join("\n"));

    const fileOnly = spawnSync(process.execPath, [command], {
      cwd: directory, env, encoding: "utf8",
    });
    assert.equal(fileOnly.status, 1);
    assert.match(fileOnly.stderr, /private key does not match/);

    const override = spawnSync(process.execPath, [command], {
      cwd: directory,
      env: { ...env, HYPERLIQUID_AGENT_PRIVATE_KEY: "invalid" },
      encoding: "utf8",
    });
    assert.equal(override.status, 1);
    assert.match(override.stderr, /Config validation error: HYPERLIQUID_AGENT_PRIVATE_KEY/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("status reports the selected network and exchange execution mode", async () => {
  const service = new ObservabilityService(
    { readyState: 1 },
    { replay: async () => ({
      balance: 10000, position: null, closedTrades: [], lastClosedAt: null,
    }) },
    {},
    {},
    config({ MARKET: "BTC", HYPERLIQUID_NETWORK: "testnet", EXECUTION_MODE: "exchange" }),
    { isStrategyEnabled: async () => false },
  );
  const status = await service.status();
  assert.equal(status.network, "testnet");
  assert.equal(status.mode, "exchange");
  assert.equal(status.tradingEnabled, false);
});
