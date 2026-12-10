import { Injectable, type OnModuleInit } from "@nestjs/common";
import { InjectConnection } from "@nestjs/mongoose";
import type { Connection } from "mongoose";
import { createHash } from "node:crypto";
import { CANDLE_DURATION_MS, validateCandleWindow } from "./candle-window.js";
import type { CandleInterval, MarketCandle } from "./market-data.types.js";

export const CONSUMER_LEASE_MS = 5 * 60_000;
export const RETENTION_GRACE_MS = 60 * 60_000;

export interface CandleStream {
  instrumentId: string;
  timeframe: CandleInterval;
  priceSource: "trades";
}

export interface CachedCandle extends MarketCandle {
  sourceObservedAt: number;
  revision: string;
}

export interface CandleRecord extends CandleStream, CachedCandle {
  sourceRequestedAt: number;
  expiresAt: Date;
}

export interface CandleConsumer extends CandleStream {
  consumerId: string;
  requiredBars: number;
  retentionMs: number;
  expiresAt: Date;
}

export function candleRetentionMs(timeframe: CandleInterval, requiredBars: number): number {
  if (!CANDLE_DURATION_MS[timeframe] || !Number.isSafeInteger(requiredBars) || requiredBars < 1 || requiredBars > 500) {
    throw new RangeError("Invalid candle retention requirement");
  }
  return (requiredBars + Math.max(2, Math.ceil(requiredBars * 0.1)))
    * CANDLE_DURATION_MS[timeframe] + RETENTION_GRACE_MS;
}

export function candleRevision(candle: MarketCandle): string {
  return createHash("sha256").update(JSON.stringify({
    openTime: candle.openTime, closeTime: candle.closeTime,
    open: candle.open, high: candle.high, low: candle.low, close: candle.close,
    volume: candle.volume, trades: candle.trades,
  })).digest("hex");
}

@Injectable()
export class CandleCacheService implements OnModuleInit {
  constructor(@InjectConnection() private readonly connection: Connection) {}

  private get candles() {
    if (!this.connection.db || this.connection.readyState !== 1) throw new Error("Candle cache database is unavailable");
    return this.connection.db.collection<CandleRecord>("market_candles");
  }

  private get consumers() {
    if (!this.connection.db || this.connection.readyState !== 1) throw new Error("Candle cache database is unavailable");
    return this.connection.db.collection<CandleConsumer>("market_data_consumers");
  }

  async onModuleInit(): Promise<void> {
    await Promise.all([
      this.candles.createIndex({ instrumentId: 1, timeframe: 1, priceSource: 1, openTime: 1 }, { unique: true }),
      this.candles.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.consumers.createIndex({ consumerId: 1, instrumentId: 1, timeframe: 1, priceSource: 1 }, { unique: true }),
      this.consumers.createIndex({ instrumentId: 1, timeframe: 1, priceSource: 1, expiresAt: 1 }),
      this.consumers.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    ]);
  }

  async retain(stream: CandleStream, consumerId: string, requiredBars: number, now = Date.now()): Promise<number> {
    const retentionMs = candleRetentionMs(stream.timeframe, requiredBars);
    await this.consumers.updateOne({ ...stream, consumerId }, {
      $set: { expiresAt: new Date(now + CONSUMER_LEASE_MS) },
      $max: { retentionMs, requiredBars },
    }, { upsert: true });
    const largest = await this.consumers.find({ ...stream, expiresAt: { $gt: new Date(now) } })
      .sort({ retentionMs: -1 }).limit(1).next();
    if (!largest) throw new Error("Candle retention lease disappeared");
    // Extend existing documents before a larger window is read; never shorten another consumer's TTL.
    await this.candles.updateMany({ ...stream, expiresAt: { $gt: new Date(now) } }, [{ $set: {
      expiresAt: { $max: ["$expiresAt", { $toDate: { $add: ["$closeTime", largest.retentionMs] } }] },
    } }]);
    return largest.retentionMs;
  }

  async read(stream: CandleStream, startTime: number, endBoundary: number, now = Date.now()): Promise<CandleRecord[]> {
    return this.candles.find({
      ...stream, openTime: { $gte: startTime, $lt: endBoundary },
      expiresAt: { $gt: new Date(now) },
    }).sort({ openTime: 1 }).toArray();
  }

  async save(
    stream: CandleStream, candles: MarketCandle[], retentionMs: number,
    requestedAt: number, observedAt: number,
  ): Promise<void> {
    if (!candles.length) throw new Error("Cannot persist an empty candle range");
    validateCandleWindow(candles, stream.timeframe, candles.length, candles.at(-1)!.closeTime);
    if (!Number.isSafeInteger(requestedAt) || !Number.isSafeInteger(observedAt)
      || observedAt < requestedAt || candles.at(-1)!.closeTime > requestedAt) {
      throw new Error("Invalid candle source observation timestamps");
    }
    await this.candles.bulkWrite(candles.map((candle) => {
      const replace = { $lte: [{ $ifNull: ["$sourceRequestedAt", -1] }, requestedAt] };
      const values = {
        ...candle, sourceRequestedAt: requestedAt, sourceObservedAt: observedAt,
        revision: candleRevision(candle),
      };
      const fields = Object.fromEntries(Object.entries(values).map(([key, value]) => [
        key, { $cond: [replace, { $literal: value }, `$${key}`] },
      ]));
      return { updateOne: {
        filter: { ...stream, openTime: candle.openTime },
        update: [{ $set: {
          ...fields,
          ...Object.fromEntries(Object.entries(stream).map(([key, value]) => [key, { $literal: value }])),
          expiresAt: { $max: ["$expiresAt", { $literal: new Date(candle.closeTime + retentionMs) }] },
        } }],
        upsert: true,
      } };
    }), { ordered: true });
  }
}
