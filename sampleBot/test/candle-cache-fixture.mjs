import { candleRetentionMs, candleRevision, CONSUMER_LEASE_MS } from "../dist/market-data/candle-cache.service.js";

export function memoryCandleCache() {
  const documents = new Map();
  const leases = new Map();
  const streamKey = (stream) => `${stream.instrumentId}:${stream.timeframe}:${stream.priceSource}`;
  return {
    documents, leases,
    async retain(stream, consumerId, count, now = Date.now()) {
      const key = `${streamKey(stream)}:${consumerId}`;
      const retentionMs = Math.max(candleRetentionMs(stream.timeframe, count), leases.get(key)?.retentionMs ?? 0);
      leases.set(key, { ...stream, retentionMs, expiresAt: now + CONSUMER_LEASE_MS });
      const largest = Math.max(...[...leases.values()]
        .filter((lease) => streamKey(lease) === streamKey(stream) && lease.expiresAt > now)
        .map((lease) => lease.retentionMs));
      for (const candle of documents.values()) {
        if (streamKey(candle) === streamKey(stream) && candle.expiresAt.getTime() > now) {
          candle.expiresAt = new Date(Math.max(candle.expiresAt.getTime(), candle.closeTime + largest));
        }
      }
      return largest;
    },
    async read(stream, start, end, now = Date.now()) {
      return structuredClone([...documents.values()].filter((candle) =>
        streamKey(candle) === streamKey(stream) && candle.openTime >= start && candle.openTime < end
        && candle.expiresAt.getTime() > now).sort((a, b) => a.openTime - b.openTime));
    },
    async save(stream, candles, retentionMs, requestedAt, observedAt) {
      for (const candle of candles) {
        const key = `${streamKey(stream)}:${candle.openTime}`;
        const old = documents.get(key);
        const expiresAt = new Date(Math.max(old?.expiresAt.getTime() ?? 0, candle.closeTime + retentionMs));
        if (!old || old.sourceRequestedAt <= requestedAt) {
          documents.set(key, {
            ...stream, ...candle, sourceRequestedAt: requestedAt, sourceObservedAt: observedAt,
            revision: candleRevision(candle), expiresAt,
          });
        } else old.expiresAt = expiresAt;
      }
    },
  };
}
