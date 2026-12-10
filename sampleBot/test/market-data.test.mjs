import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpRequestError } from "@nktkas/hyperliquid";
import { HyperliquidMarketDataAdapter } from "../dist/market-data/hyperliquid-market-data.adapter.js";

const now = 1_800_000_000_000;
const durations = { "5m": 300_000, "15m": 900_000 };

function candles({ coin, interval, startTime, endTime }) {
  const duration = durations[interval];
  return Array.from(
    { length: (endTime + 1 - startTime) / duration },
    (_, index) => {
      const t = startTime + index * duration;
      return {
        t, T: t + duration - 1, s: coin, i: interval,
        o: "100", h: "110", l: "90", c: "105", v: "12.5", n: 8,
      };
    },
  );
}

function book() {
  return {
    coin: "BTC",
    time: now - 500,
    levels: [[{ px: "100", sz: "2", n: 1 }], [{ px: "101", sz: "3", n: 1 }]],
  };
}

function adapter(overrides = {}) {
  const calls = [];
  const client = {
    async meta() {
      calls.push("meta");
      return { universe: [{ name: "BTC", szDecimals: 5 }] };
    },
    async candleSnapshot(params) {
      calls.push(params);
      return candles(params);
    },
    async l2Book() {
      calls.push("book");
      return book();
    },
    ...overrides,
  };
  const config = {
    get: () => undefined,
    getOrThrow(key) {
      const values = { MARKET: "BTC", MARKET_QUOTE_MAX_AGE_MS: 10_000 };
      return values[key];
    },
  };
  return { market: new HyperliquidMarketDataAdapter(client, config), calls };
}

test("recupera storico chiuso e quotazioni BTC perpetual", async () => {
  const { market, calls } = adapter();
  const { trend, signal } = await market.loadInitialCandles(now);
  assert.equal(trend.length, 200);
  assert.equal(signal.length, 120);
  assert.equal(trend.at(-1).closeTime, Math.floor(now / 900_000) * 900_000);
  assert.equal(signal.at(-1).closeTime, Math.floor(now / 300_000) * 300_000);
  assert.deepEqual(calls.map((call) => typeof call === "string" ? call : call.interval),
    ["meta", "15m", "5m"]);
  assert.equal(calls[1].endTime, trend.at(-1).closeTime - 1);
  assert.equal(calls[2].startTime, signal[0].openTime);
  await market.loadInitialCandles(now);
  assert.equal(calls.filter((call) => call === "meta").length, 1);
  assert.deepEqual(await market.getTopOfBook(now), {
    market: "BTC", szDecimals: 5,
    timestamp: now - 500, bid: 100, bidSize: 2, ask: 101, askSize: 3,
  });
});

test("rifiuta storico con candele mancanti, duplicate, aperte o valori errati", async (t) => {
  for (const [name, change, message] of [
    ["missing", (items) => items.slice(1), /Incomplete/],
    ["duplicate", (items) => [items[0], items[0], ...items.slice(2)], /Discontinuous/],
    ["open", (items) => { items.at(-1).T += 1; return items; }, /incomplete/],
    ["OHLC", (items) => { items[0].h = "99"; return items; }, /OHLC/],
    ["non-numeric value", (items) => { items[0].c = "NaN"; return items; }, /Invalid value/],
    ["non-string price", (items) => { items[0].c = 105; return items; }, /Invalid value/],
  ]) {
    await t.test(name, async () => {
      const { market } = adapter({ candleSnapshot: async (params) => change(candles(params)) });
      await assert.rejects(market.getClosedCandles("5m", 3, now), message);
    });
  }
});

test("rifiuta conteggi invalidi prima di effettuare richieste", async () => {
  const { market, calls } = adapter();
  await assert.rejects(market.getClosedCandles("5m", 501, now), RangeError);
  await assert.rejects(market.getClosedCandles("15m", 0, now), RangeError);
  assert.equal(calls.length, 0);
});

test("recupera le ultime candele chiuse dopo un nuovo intervallo", async () => {
  const { market } = adapter();
  const before = await market.getClosedCandles("5m", 2, now);
  const after = await market.getClosedCandles("5m", 2, now + 300_000);
  assert.equal(after[0].openTime, before[1].openTime);
  assert.equal(after[1].closeTime, before[1].closeTime + 300_000);
});

test("rifiuta mercato non perpetual o delistato", async () => {
  const { market } = adapter({ meta: async () => ({ universe: [{ name: "BTC", isDelisted: true }] }) });
  await assert.rejects(market.loadInitialCandles(now), /unavailable/);
});

test("controlla la freschezza del book dopo la risposta di rete", async () => {
  const { market } = adapter({
    l2Book: async () => ({ ...book(), time: Date.now() }),
  });
  assert.ok((await market.getTopOfBook()).timestamp > 0);
});

test("rifiuta order book assente, vecchio, futuro o incrociato", async (t) => {
  for (const [name, value] of [
    ["assente", null],
    ["livello vuoto", { ...book(), levels: [[null], [{ px: "101", sz: "3" }]] }],
    ["obsoleto", { ...book(), time: now - 10_001 }],
    ["futuro", { ...book(), time: now + 1 }],
    ["incrociato", { ...book(), levels: [[{ px: "102", sz: "2" }], [{ px: "101", sz: "3" }]] }],
  ]) {
    await t.test(name, async () => {
      const { market } = adapter({ l2Book: async () => value });
      await assert.rejects(market.getTopOfBook(now), /Order book/);
    });
  }
});

test("propaga un errore di trasporto senza restituire dati fittizi", async () => {
  const cause = new Error("rete indisponibile");
  const { market } = adapter({ l2Book: async () => { throw cause; } });
  await assert.rejects(market.getTopOfBook(now),
    (error) => error.message.includes("Hyperliquid request failed") && error.cause === cause);
});

test("ritenta una risposta HTTP 429 prima di leggere lo storico", async () => {
  let attempts = 0;
  const { market } = adapter({
    async candleSnapshot(params) {
      attempts++;
      if (attempts === 1) {
        throw new HttpRequestError({ response: new Response(null, { status: 429 }) });
      }
      return candles(params);
    },
  });
  assert.equal((await market.getClosedCandles("5m", 2, now)).length, 2);
  assert.equal(attempts, 2);
});
