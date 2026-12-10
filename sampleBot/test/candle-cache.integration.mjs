import assert from "node:assert/strict";
import { test } from "node:test";
import { createConnection } from "mongoose";
import { CandleCacheService, candleRetentionMs, CONSUMER_LEASE_MS } from "../dist/market-data/candle-cache.service.js";
import { CandleHistoryService } from "../dist/market-data/candle-history.service.js";
import { HyperliquidMarketDataAdapter } from "../dist/market-data/hyperliquid-market-data.adapter.js";
import { ConfigService } from "@nestjs/config";
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { MongooseModule } from "@nestjs/mongoose";

const database = `samplebot_candle_cache_it_${process.pid}_${Date.now()}`;
const uri = `mongodb://127.0.0.1:27017/${database}`;
const stream = { instrumentId: "hyperliquid:testnet:perpetual:BTC", timeframe: "5m", priceSource: "trades" };
const duration = 300000;
const at = Math.floor(Date.now() / duration) * duration;
const candle = (closeTime, close = 105) => ({
  openTime: closeTime - duration, closeTime,
  open: 100, high: 110, low: 90, close, volume: 10, trades: 2,
});

test("MongoDB: unique candles, source ordering, dynamic TTL, leases and history reuse", async () => {
  const connection = await createConnection(uri, { serverSelectionTimeoutMS: 3000 }).asPromise();
  try {
    const cache = new CandleCacheService(connection);
    await cache.onModuleInit();
    const records = connection.db.collection("market_candles");
    const consumers = connection.db.collection("market_data_consumers");
    const indexes = await records.indexes();
    assert.ok(indexes.some((index) => index.unique && index.key.instrumentId === 1 && index.key.openTime === 1));
    assert.ok(indexes.some((index) => index.key.expiresAt === 1 && index.expireAfterSeconds === 0));
    const initialRetention = await cache.retain(stream, "small", 120);
    assert.equal(initialRetention, 12 * 3600000);
    await Promise.all(Array.from({ length: 8 }, () =>
      cache.save(stream, [candle(at)], initialRetention, at + 100, at + 200)));
    assert.equal(await records.countDocuments(stream), 1);
    let saved = await records.findOne(stream);
    assert.ok(saved.expiresAt instanceof Date);
    assert.equal(saved.expiresAt.getTime(), at + initialRetention);
    await assert.rejects(records.insertOne({ ...saved, _id: undefined }), (error) => error.code === 11000);

    await cache.save(stream, [candle(at, 106)], initialRetention, at + 300, at + 400);
    await cache.save(stream, [candle(at, 104)], initialRetention, at + 150, at + 500);
    saved = await records.findOne(stream);
    assert.equal(saved.close, 106);
    assert.equal(saved.sourceRequestedAt, at + 300);
    assert.equal(saved.sourceObservedAt, at + 400);

    const extended = await cache.retain(stream, "large", 200);
    assert.equal(extended, candleRetentionMs("5m", 200));
    saved = await records.findOne(stream);
    assert.equal(saved.expiresAt.getTime(), at + extended);
    assert.equal(await cache.retain(stream, "small", 2), extended);
    await cache.save(stream, [candle(at)], initialRetention, at + 600, at + 700);
    assert.equal((await records.findOne(stream)).expiresAt.getTime(), at + extended);
    await consumers.updateOne({ consumerId: "large" }, { $set: { expiresAt: new Date(Date.now() - 1) } });
    assert.equal(await cache.retain(stream, "small", 2), initialRetention);
    assert.equal((await records.findOne(stream)).expiresAt.getTime(), at + extended);
    await records.updateOne(stream, { $set: { expiresAt: new Date(Date.now() - 1) } });
    await cache.retain(stream, "small", 2);
    assert.deepEqual(await cache.read(stream, at - duration, at), []);
    assert.ok((await consumers.findOne({ consumerId: "small" })).expiresAt.getTime() > Date.now());
    assert.ok((await consumers.findOne({ consumerId: "small" })).expiresAt.getTime() <= Date.now() + CONSUMER_LEASE_MS);

    const network = { ...stream, instrumentId: "hyperliquid:mainnet:perpetual:BTC" };
    const spot = { ...stream, instrumentId: "hyperliquid:testnet:spot:@1" };
    const timeframe = { ...stream, timeframe: "15m" };
    const at15 = Math.floor(at / 900000) * 900000;
    await cache.save(network, [candle(at)], initialRetention, at + 800, at + 900);
    await cache.save(spot, [candle(at)], initialRetention, at + 800, at + 900);
    await cache.save(timeframe, [{ ...candle(at15), openTime: at15 - 900000 }], extended, at + 800, at + 900);
    assert.equal((await cache.read(network, at - duration, at)).length, 1);
    assert.equal((await cache.read(spot, at - duration, at)).length, 1);
    assert.equal((await cache.read(timeframe, at15 - 900000, at15)).length, 1);
    await assert.rejects(cache.save(stream, [{ ...candle(at), high: 99 }], initialRetention, at + 800, at + 900), /OHLC/);

    const requests = [];
    const config = new ConfigService({
      MARKET: "ETH", OPERATION_CONTEXT: "perpetual", HYPERLIQUID_NETWORK: "testnet",
      TREND_FAST_EMA: 20, TREND_SLOW_EMA: 50, SIGNAL_EMA: 20, ATR_PERIOD: 14,
    });
    const adapter = new HyperliquidMarketDataAdapter({
      meta: async () => ({ universe: [{ name: "ETH", szDecimals: 4 }] }),
      async candleSnapshot(request) {
        requests.push(request);
        const step = request.interval === "15m" ? 900000 : duration;
        return Array.from({ length: (request.endTime + 1 - request.startTime) / step }, (_, i) => ({
          t: request.startTime + i * step, T: request.startTime + (i + 1) * step - 1,
          s: request.coin, i: request.interval, o: "100", h: "110", l: "90", c: "105", v: "10", n: 2,
        }));
      },
    }, config);
    const history = new CandleHistoryService(adapter, cache, config);
    await history.onApplicationBootstrap();
    try {
      const cold = await history.loadInitialCandles();
      const warm = await history.loadInitialCandles();
      assert.deepEqual([cold.trend.length, cold.signal.length, warm.trend.length, warm.signal.length], [200, 120, 200, 120]);
      assert.deepEqual(requests.map((request) => (request.endTime + 1 - request.startTime)
        / (request.interval === "15m" ? 900000 : duration)), [200, 120, 2, 2]);
      assert.equal(await records.countDocuments({ instrumentId: "hyperliquid:testnet:perpetual:ETH" }), 320);
      assert.equal(cold.trend[0].sourceObservedAt, warm.trend[0].sourceObservedAt);
      const restarted = new CandleHistoryService(adapter, cache, config);
      await restarted.getClosedCandles("5m", 120);
      assert.equal((requests.at(-1).endTime + 1 - requests.at(-1).startTime) / duration, 2);

      // Exercise Nest injection and lifecycle against the same persisted cache.
      class CacheTestModule {}
      Module({
        imports: [MongooseModule.forRoot(uri)],
        providers: [
          { provide: ConfigService, useValue: config },
          { provide: HyperliquidMarketDataAdapter, useValue: adapter },
          CandleCacheService, CandleHistoryService,
        ],
      })(CacheTestModule);
      const app = await NestFactory.createApplicationContext(CacheTestModule, { logger: false });
      try {
        const injected = app.get(CandleHistoryService);
        assert.equal((await injected.loadInitialCandles()).trend.length, 200);
        assert.equal((requests.at(-2).endTime + 1 - requests.at(-2).startTime) / 900000, 2);
      } finally {
        await app.close();
      }
    } finally {
      await history.onModuleDestroy();
    }
  } finally {
    // Only the uniquely named database created by this test is removed.
    await connection.dropDatabase();
    await connection.close();
  }
});
