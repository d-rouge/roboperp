import { Inject, Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { HttpRequestError, type InfoClient } from "@nktkas/hyperliquid";
import type { CandleSnapshotResponse } from "@nktkas/hyperliquid/api/info";
import type { CandleInterval, MarketCandle, MarketQuote } from "./market-data.types.js";
import { spotBase, validSizeDecimals, validateMarketIdentifier } from "./market-selection.js";
import type { StrategyInstrument as Instrument } from "@algo-trading/strategies/contracts";
import { CANDLE_DURATION_MS as DURATION_MS, CandleHistoryError, candleWindow } from "./candle-window.js";

export { CandleHistoryError } from "./candle-window.js";

export const MARKET_INFO_CLIENT = Symbol("MARKET_INFO_CLIENT");

function positiveNumber(value: string, label: string, allowZero = false): number {
  if (typeof value !== "string" || !/^\d+(?:\.\d+)?$/.test(value)) {
    throw new Error(`Invalid value for ${label}: ${String(value)}`);
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || (allowZero ? parsed < 0 : parsed <= 0)) {
    throw new Error(`Invalid value for ${label}: ${value}`);
  }
  return parsed;
}

function bookLevels(levels: readonly { px?: string; sz?: string }[] | undefined): { price: number; size: number }[] {
  return (levels ?? []).map((level) => {
    if (level?.px === undefined || level?.sz === undefined) {
      throw new Error("Order book level is incomplete");
    }
    return {
      price: positiveNumber(level.px, "book price"),
      size: positiveNumber(level.sz, "book size", true),
    };
  });
}

/**
 * Sums the base size available at or better than `limitPrice`. Levels are
 * ordered best first, so the walk stops at the first price outside the band
 * a protected IOC order could reach.
 */
function executableDepth(
  levels: readonly { px?: string; sz?: string }[] | undefined,
  limitPrice: number,
  side: "bid" | "ask",
): number {
  let total = 0;
  for (const level of levels ?? []) {
    if (level?.px === undefined || level?.sz === undefined) {
      throw new Error("Order book level is incomplete");
    }
    const price = positiveNumber(level.px, `${side} price`);
    const size = positiveNumber(level.sz, `${side} size`, true);
    const withinBand = side === "bid" ? price >= limitPrice : price <= limitPrice;
    if (!withinBand) break;
    total += size;
  }
  if (!Number.isFinite(total) || total <= 0) {
    throw new Error(`Order book ${side} has no executable depth inside the protection band`);
  }
  return total;
}

@Injectable()
export class HyperliquidMarketDataAdapter {
  private readonly logger = new Logger(HyperliquidMarketDataAdapter.name);
  private verified: { key: string; coin: string; market: string; szDecimals: number; baseCurrency: string } | null = null;

  constructor(
    @Inject(MARKET_INFO_CLIENT)
    private readonly client: Pick<InfoClient, "meta" | "spotMeta" | "candleSnapshot" | "l2Book">,
    private readonly config: ConfigService,
  ) {}

  async getVerifiedInstrument(): Promise<Instrument> {
    const { coin, market, baseCurrency } = await this.resolveMarket();
    const network = this.config.getOrThrow<"testnet" | "mainnet">("HYPERLIQUID_NETWORK");
    const product = this.config.get<"spot" | "perpetual">("OPERATION_CONTEXT") ?? "perpetual";
    return {
      id: `hyperliquid:${network}:${product}:${coin}`,
      venue: "hyperliquid", network, symbol: market, product,
      payoff: product === "perpetual" ? "linear" : "spot",
      baseCurrency, quoteCurrency: "USDC", settlementCurrency: "USDC",
      quantityUnit: "base", contractMultiplier: "1",
    };
  }

  async loadInitialCandles(now = Date.now()): Promise<{
    trend: MarketCandle[];
    signal: MarketCandle[];
  }> {
    const trend = await this.getClosedCandles("15m", 200, now);
    const signal = await this.getClosedCandles("5m", 120, now);
    return { trend, signal };
  }

  async getClosedCandles(
    interval: CandleInterval,
    count: number,
    now = Date.now(),
  ): Promise<MarketCandle[]> {
    const { startTime, endBoundary } = candleWindow(interval, count, now);
    const { coin } = await this.resolveMarket();
    const raw = await this.request(
      `candles ${interval}`,
      () => this.client.candleSnapshot({
        coin,
        interval,
        startTime,
        endTime: endBoundary - 1,
      }),
    );
    return this.normalizeCandles(raw, interval, count, startTime, coin);
  }

  async getTopOfBook(now?: number): Promise<MarketQuote> {
    const { coin, market, szDecimals } = await this.resolveMarket();
    const raw = await this.request("order book", () => this.client.l2Book({ coin }));
    if (!raw || raw.coin !== coin || !Array.isArray(raw.levels)
      || raw.levels.length !== 2 || !raw.levels[0]?.[0] || !raw.levels[1]?.[0]) {
      throw new Error(`Order book ${coin} missing or incomplete`);
    }
    const bid = positiveNumber(raw.levels[0][0].px, "bid");
    const ask = positiveNumber(raw.levels[1][0].px, "ask");
    const slippageBps = this.config.get<number>("SLIPPAGE_BPS") ?? 0;
    if (!Number.isFinite(slippageBps) || slippageBps < 0) {
      throw new Error("Invalid SLIPPAGE_BPS configuration");
    }
    const slippage = slippageBps / 10_000;
    const bidSize = executableDepth(raw.levels[0], bid * (1 - slippage), "bid");
    const askSize = executableDepth(raw.levels[1], ask * (1 + slippage), "ask");
    const bidLevels = bookLevels(raw.levels[0]);
    const askLevels = bookLevels(raw.levels[1]);
    const checkedAt = now ?? Date.now();
    if (bid >= ask || !Number.isSafeInteger(checkedAt) || !Number.isSafeInteger(raw.time)
      || raw.time <= 0
      || raw.time > checkedAt
      || checkedAt - raw.time > this.config.getOrThrow<number>("MARKET_QUOTE_MAX_AGE_MS")) {
      throw new Error(`Order book ${coin} crossed, future or stale`);
    }
    return {
      market, szDecimals, timestamp: raw.time, bid, bidSize, ask, askSize,
      bidLevels, askLevels,
    };
  }

  private async resolveMarket() {
    const market = this.config.getOrThrow<string>("MARKET");
    validateMarketIdentifier(market);
    const context = this.config.get<string>("OPERATION_CONTEXT") ?? "perpetual";
    const network = this.config.get<string>("HYPERLIQUID_NETWORK") ?? "mainnet";
    const key = `${network}:${context}:${market}`;
    if (this.verified?.key === key) return this.verified;
    let coin = market;
    let baseCurrency = market;
    let szDecimals: number;
    if (context === "perpetual") {
      const meta = await this.request("perpetual metadata", () => this.client.meta());
      const matches = meta?.universe?.filter((asset) => asset?.name === market);
      const asset = matches?.[0];
      if (matches?.length !== 1 || !asset || asset.isDelisted
        || (meta.collateralToken !== undefined && meta.collateralToken !== 0)) {
        throw new Error(`Native USDC perpetual market ${market} unavailable`);
      }
      if (!validSizeDecimals(asset.szDecimals)) {
        throw new Error(`Invalid size precision for perpetual market ${market}`);
      }
      szDecimals = asset.szDecimals;
    } else if (context === "spot") {
      const meta = await this.request("spot metadata", () => this.client.spotMeta());
      const baseName = spotBase(market, network);
      const matches = meta?.universe?.filter((pair) => {
        const base = meta.tokens?.find((token) => token.index === pair.tokens?.[0]);
        const quote = meta.tokens?.find((token) => token.index === pair.tokens?.[1]);
        return quote?.index === 0 && quote.name === "USDC" && base?.index !== quote.index
          && (market.startsWith("@") ? `@${pair.index}` === market : base?.name === baseName);
      });
      const pair = matches?.[0];
      const base = pair && meta.tokens?.find((token) => token.index === pair.tokens[0]);
      if (matches?.length !== 1 || !pair || !base || !Number.isSafeInteger(pair.index)
        || pair.index < 0 || !pair.name) {
        throw new Error(`USDC spot market ${market} unavailable or ambiguous`);
      }
      if (!validSizeDecimals(base.szDecimals, 8)) {
        throw new Error(`Invalid size precision for spot market ${market}`);
      }
      coin = pair.name;
      baseCurrency = base.name;
      szDecimals = base.szDecimals;
    } else {
      throw new Error("Invalid operation context");
    }
    this.verified = { key, coin, market, szDecimals, baseCurrency };
    return this.verified;
  }

  private normalizeCandles(
    raw: CandleSnapshotResponse,
    interval: CandleInterval,
    count: number,
    startTime: number,
    coin: string,
  ): MarketCandle[] {
    if (!Array.isArray(raw) || raw.length !== count) {
      throw new CandleHistoryError(`Incomplete ${interval} history: expected ${count} candles, received ${raw?.length ?? 0}`, Array.isArray(raw) ? raw.length : 0);
    }
    const duration = DURATION_MS[interval];
    return raw.map((candle, index) => {
      const expectedOpen = startTime + index * duration;
      if (!candle || candle.s !== coin || candle.i !== interval || candle.t !== expectedOpen
        || candle.T !== expectedOpen + duration - 1) {
        throw new CandleHistoryError(`Discontinuous or incomplete ${interval} candle at ${expectedOpen}`, raw.length);
      }
      const open = positiveNumber(candle.o, "open");
      const high = positiveNumber(candle.h, "high");
      const low = positiveNumber(candle.l, "low");
      const close = positiveNumber(candle.c, "close");
      const volume = positiveNumber(candle.v, "volume", true);
      if (low > Math.min(open, close) || high < Math.max(open, close) || low > high
        || !Number.isSafeInteger(candle.n) || candle.n < 0) {
        throw new Error(`Invalid ${interval} candle OHLC or trade count at ${expectedOpen}`);
      }
      return {
        openTime: expectedOpen,
        closeTime: expectedOpen + duration,
        open, high, low, close, volume, trades: candle.n,
      };
    });
  }

  private async request<T>(label: string, call: () => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await call();
      } catch (error) {
        if (error instanceof HttpRequestError && error.response?.status === 429 && attempt < 2) {
          const delayMs = 1000 * 2 ** attempt;
          this.logger.warn(`Hyperliquid rate limit (${label}); retrying in ${delayMs} ms`);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
        throw new Error(`Hyperliquid request failed (${label})`, { cause: error });
      }
    }
    throw new Error(`Hyperliquid request failed (${label}): retries exhausted`);
  }
}
