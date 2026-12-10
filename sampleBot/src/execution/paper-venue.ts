import { Inject, Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { CandleHistoryService } from "../market-data/candle-history.service.js";
import type { CachedCandle } from "../market-data/candle-cache.service.js";
import { MARKET_INFO_CLIENT } from "../market-data/hyperliquid-market-data.adapter.js";
import type { MarketQuote } from "../market-data/market-data.types.js";
import { JournalService } from "../journal/journal.service.js";
import type { Direction } from "../strategy/strategy.types.js";
import type { InfoClient } from "@nktkas/hyperliquid";
import { clientOrderId, ExchangeFillUnavailableError } from "../paper-execution/hyperliquid-execution.adapter.js";
import type {
  ExchangeFill, ExchangeProtection, ExecutionMode, FillTotals, FundingCharge, ProtectiveFill,
} from "./execution-venue.js";

const CANDLE_MS = 300_000;
const MAX_EVALUATED_CANDLES = 500;

interface LedgerPosition {
  tradeId: string;
  market: string;
  direction: Direction;
  quantity: number;
  entryPrice: number;
  openedAt: number;
  stop: number;
  target: number;
  protectiveClientOrderIds: `0x${string}`[];
}

/**
 * Simulated broker: fills at the observed touch plus the configured slippage
 * and evaluates exchange-native stop/target triggers against closed candles.
 * It never signs or sends orders. State lives in the execution journal, so a
 * restart keeps the paper position and its protection.
 */
@Injectable()
export class PaperVenue {
  private readonly logger = new Logger(PaperVenue.name);
  private readonly syntheticFills = new Map<number, {
    price: number;
    quantity: number;
    fee: number;
    clientOrderId: `0x${string}`;
  }>();
  private nextOrderId = 1;
  private pendingEntry: { market: string; direction: Direction; quantity: number } | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly journal: JournalService,
    private readonly market: CandleHistoryService,
    @Inject(MARKET_INFO_CLIENT) private readonly info: Pick<InfoClient, "fundingHistory">,
  ) {}

  private mode(): ExecutionMode {
    return this.config.getOrThrow<ExecutionMode>("EXECUTION_MODE");
  }

  private slippage(): number {
    return this.config.getOrThrow<number>("SLIPPAGE_BPS") / 10_000;
  }

  private feeRate(): number {
    return this.config.getOrThrow<number>("FEE_BPS") / 10_000;
  }

  async prepareMarket(): Promise<number> {
    const quote = await this.market.getTopOfBook();
    if (quote.szDecimals === undefined) {
      throw new Error("Paper venue requires size precision from market data");
    }
    return quote.szDecimals;
  }

  async availableUsd(): Promise<number> {
    return this.config.getOrThrow<number>("PAPER_CAPITAL_USD");
  }

  async positionSize(market: string): Promise<number> {
    const position = await this.ledger();
    if (position) {
      this.pendingEntry = null;
      if (await this.protectiveFill(position)) return 0;
      return position.quantity * (position.direction === "LONG" ? 1 : -1);
    }
    // The service sizes the entry before its journal event exists, so report
    // the simulated fill until the journal catches up.
    if (this.pendingEntry && this.pendingEntry.market === market) {
      return this.pendingEntry.quantity * (this.pendingEntry.direction === "LONG" ? 1 : -1);
    }
    return 0;
  }

  async executeIoc(
    market: string,
    direction: Direction,
    quote: MarketQuote,
    quantity: number,
    reduceOnly: boolean,
    orderClientId: `0x${string}`,
  ): Promise<ExchangeFill> {
    const long = direction === "LONG";
    const reference = long ? quote.ask : quote.bid;
    const limit = reference * (long ? 1 + this.slippage() : 1 - this.slippage());
    const levels = long ? quote.askLevels : quote.bidLevels;
    let filled = 0;
    let notional = 0;
    if (levels && levels.length > 0) {
      // Walk the real book like a protected IOC: only levels inside the band
      // can fill, and a thin side yields a partial fill at its weighted price.
      for (const level of levels) {
        if (long ? level.price > limit : level.price < limit) break;
        const take = Math.min(level.size, quantity - filled);
        if (!(take > 0)) break;
        filled += take;
        notional += take * level.price;
        if (filled >= quantity - 1e-12) break;
      }
    } else {
      filled = quantity;
      notional = quantity * limit;
    }
    if (!(filled > 0) || !Number.isFinite(notional)) {
      throw new Error("Paper IOC found no executable liquidity inside the protection band");
    }
    const price = notional / filled;
    const fee = price * filled * this.feeRate();
    const orderId = this.nextOrderId++;
    this.syntheticFills.set(orderId, { price, quantity: filled, fee, clientOrderId: orderClientId });
    if (reduceOnly) this.pendingEntry = null;
    else this.pendingEntry = { market: quote.market ?? market, direction, quantity: filled };
    return { orderId, price, quantity: filled, fee, realizedPnl: null, clientOrderId: orderClientId };
  }

  async orderFills(
    orderId: number,
    orderClientId: `0x${string}`,
  ): Promise<FillTotals> {
    const fill = this.syntheticFills.get(orderId);
    if (!fill || fill.clientOrderId !== orderClientId) throw new ExchangeFillUnavailableError(orderId);
    return {
      fee: fill.fee,
      realizedPnl: 0,
      quantity: fill.quantity,
      price: fill.price,
      timestamp: Date.now(),
    };
  }

  async placeProtection(
    _market: string,
    _direction: Direction,
    _quantity: number,
    _stop: number,
    _target: number,
    _sizeDecimals: number,
    tradeId: string,
  ): Promise<ExchangeProtection> {
    return {
      clientOrderIds: [clientOrderId(`${tradeId}:stop`), clientOrderId(`${tradeId}:target`)],
    };
  }

  async protectiveFills(
    market: string,
    _startTime: number,
    clientOrderIds: `0x${string}`[],
  ): Promise<ProtectiveFill[]> {
    const position = await this.ledger();
    if (!position || position.market !== market) return [];
    if (!position.protectiveClientOrderIds.some((id) => clientOrderIds.includes(id))) return [];
    const fill = await this.protectiveFill(position);
    return fill ? [fill] : [];
  }

  async fundingCharges(
    market: string, startTime: number, endTime: number,
  ): Promise<FundingCharge[]> {
    const position = await this.ledger();
    if (!position || position.market !== market) return [];
    return this.funding(position, startTime, endTime);
  }

  async cancelByClientOrderIds(): Promise<void> {
    // Simulated triggers are derived from the journal, so there is nothing to cancel.
  }

  /** Real Hyperliquid funding charges for the held interval, positive when paid. */
  private async funding(
    position: LedgerPosition, startTime: number, endTime: number,
  ): Promise<FundingCharge[]> {
    try {
      const from = Math.max(startTime, position.openedAt);
      if (from > endTime) return [];
      const history = await this.info.fundingHistory({
        coin: position.market,
        startTime: from,
        endTime,
      });
      const sign = position.direction === "LONG" ? 1 : -1;
      const candles = await this.settlementCandles(from, endTime);
      return history
        .filter((entry) => entry.time >= from && entry.time <= endTime)
        .map((entry) => {
          const rate = Number(entry.fundingRate);
          if (!Number.isFinite(rate)) throw new Error("Invalid funding rate from Hyperliquid");
          // Funding applies to the notional at the settlement instant, not at
          // entry: use the close of the candle that just ended there.
          const price = this.priceAt(candles, entry.time) ?? position.entryPrice;
          const amount = position.quantity * price * rate * sign;
          if (!Number.isFinite(amount) || !Number.isSafeInteger(entry.time) || entry.time <= 0) {
            throw new Error("Invalid funding charge from Hyperliquid");
          }
          return { timestamp: entry.time, amount };
        });
    } catch (error) {
      this.logger.warn(`Paper funding lookup failed: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  private async settlementCandles(startTime: number, endTime: number): Promise<CachedCandle[]> {
    const count = Math.min(
      MAX_EVALUATED_CANDLES,
      Math.max(2, Math.ceil(Math.max(endTime - startTime, 0) / CANDLE_MS) + 3),
    );
    return this.market.getClosedCandles("5m", count);
  }

  private priceAt(candles: readonly CachedCandle[], time: number): number | null {
    let price: number | null = null;
    for (const candle of candles) {
      if (candle.closeTime > time) break;
      price = candle.close;
    }
    return price;
  }

  private async ledger(): Promise<LedgerPosition | null> {
    const events = await this.journal.list(
      this.config.getOrThrow<string>("BOT_NAME"),
      this.config.getOrThrow<"mainnet" | "testnet">("HYPERLIQUID_NETWORK"),
      this.mode(),
    );
    let position: LedgerPosition | null = null;
    for (const event of events) {
      if (event.type === "OPEN" && event.position) {
        position = {
          tradeId: event.tradeId,
          market: event.market,
          direction: event.direction,
          quantity: event.quantity,
          entryPrice: event.price,
          openedAt: event.timestamp,
          stop: event.stop,
          target: event.target,
          protectiveClientOrderIds: [...(event.position.protectiveClientOrderIds ?? [])],
        };
      } else if (event.type === "CLOSE") {
        position = null;
      }
    }
    return position;
  }

  private async protectiveFill(position: LedgerPosition): Promise<ProtectiveFill | null> {
    const elapsed = Date.now() - position.openedAt;
    const count = Math.min(
      MAX_EVALUATED_CANDLES,
      Math.max(2, Math.ceil(Math.max(elapsed, 0) / CANDLE_MS) + 2),
    );
    const candles = await this.market.getClosedCandles("5m", count);
    const long = position.direction === "LONG";
    for (const candle of candles) {
      if (candle.openTime < position.openedAt) continue;
      const stopHit = long ? candle.low <= position.stop : candle.high >= position.stop;
      const targetHit = long ? candle.high >= position.target : candle.low <= position.target;
      if (!stopHit && !targetHit) continue;
      // A trigger that gaps past its level executes at the candle open, which
      // is the first price available in that interval.
      const stopReference = (long ? candle.open <= position.stop : candle.open >= position.stop)
        ? candle.open : position.stop;
      const targetReference = (long ? candle.open >= position.target : candle.open <= position.target)
        ? candle.open : position.target;
      const reference = stopHit ? stopReference : targetReference;
      const exitPrice = reference * (long ? 1 - this.slippage() : 1 + this.slippage());
      const gross = (long ? exitPrice - position.entryPrice : position.entryPrice - exitPrice)
        * position.quantity;
      return {
        coin: position.market,
        cloid: stopHit
          ? position.protectiveClientOrderIds[0]
          : position.protectiveClientOrderIds[1],
        oid: this.nextOrderId++,
        px: String(exitPrice),
        sz: String(position.quantity),
        fee: String(exitPrice * position.quantity * this.feeRate()),
        closedPnl: String(gross),
        time: candle.closeTime,
      };
    }
    return null;
  }
}
