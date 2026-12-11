import { Inject, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { CandleHistoryService } from "../market-data/candle-history.service.js";
import type { CachedCandle } from "../market-data/candle-cache.service.js";
import { MARKET_INFO_CLIENT } from "../market-data/hyperliquid-market-data.adapter.js";
import type { MarketQuote } from "../market-data/market-data.types.js";
import { JournalService } from "../journal/journal.service.js";
import type { Direction } from "../strategy/strategy.types.js";
import type { InfoClient } from "@nktkas/hyperliquid";
import { clientOrderId, ExchangeFillUnavailableError } from "../paper-execution/hyperliquid-execution.adapter.js";
import { quantizeQuantity, quantityTolerance } from "../safety/quantity.js";
import { PaperExitCursorService } from "./paper-exit-cursor.js";
import type {
  AccountSnapshot, ClientOrderFill, ExchangeFill, ExchangeProtection, ExecutionMode, FillTotals,
  FundingCharge, OpenOrderSnapshot, ProtectiveFill,
} from "./execution-venue.js";
import { ExitHistoryUnavailableError } from "./execution-venue.js";

export { ExitHistoryUnavailableError } from "./execution-venue.js";

const CANDLE_MS = 300_000;
/**
 * The cache serves at most this many candles per request (and retains at most
 * as many), so a long-held position is scanned in bounded chunks instead of one
 * impossible window.
 */
const MAX_SCAN_BARS = 500;
/**
 * `CandleHistoryService` re-fetches the two newest closed candles on every read,
 * so only older candles are immutable enough to skip on the next cycle.
 */
const REVISABLE_CANDLES = 2;

interface LedgerPosition {
  tradeId: string;
  market: string;
  direction: Direction;
  quantity: number;
  entryPrice: number;
  openedAt: number;
  sizeDecimals?: number;
  stop: number;
  target: number;
  protectiveClientOrderIds: `0x${string}`[];
  /** Set by a partial exit so already-evaluated triggers cannot fire twice. */
  protectionEvaluatedThrough?: number;
  /** Incremented by each residual protection re-placement. */
  protectionGeneration?: number;
}

/**
 * Simulated broker: fills at the observed touch plus the configured slippage
 * and evaluates exchange-native stop/target triggers against closed candles.
 * It never signs or sends orders. State lives in the execution journal, so a
 * restart keeps the paper position and its protection, and the exit scan keeps
 * its own cursor so a long-held position only re-reads the newest candles.
 */
@Injectable()
export class PaperVenue {
  private readonly syntheticFills = new Map<number, {
    price: number;
    quantity: number;
    fee: number;
    timestamp: number;
    clientOrderId: `0x${string}`;
  }>();
  private nextOrderId = 1;
  private pendingEntry: { market: string; direction: Direction; quantity: number } | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly journal: JournalService,
    private readonly market: CandleHistoryService,
    @Inject(MARKET_INFO_CLIENT) private readonly info: Pick<InfoClient, "fundingHistory">,
    private readonly cursor: PaperExitCursorService,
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

  /**
   * Journal-derived account view for the simulated venue. It intentionally
   * reports `source: "journal"`: the portfolio guard never treats it as
   * exchange evidence.
   */
  async accountSnapshot(): Promise<AccountSnapshot> {
    const position = await this.ledger();
    const notionalUsd = position ? position.quantity * position.entryPrice : 0;
    const leverage = Math.max(1, this.config.getOrThrow<number>("PERPETUAL_LEVERAGE"));
    return {
      accountValueUsd: this.config.getOrThrow<number>("PAPER_CAPITAL_USD"),
      marginUsedUsd: notionalUsd / leverage,
      notionalUsd,
      unrealizedPnlUsd: 0,
      openPositions: position ? 1 : 0,
      asOf: Date.now(),
      source: "journal",
    };
  }

  async positionSize(market: string): Promise<number> {
    const position = await this.ledger();
    if (position) {
      this.pendingEntry = null;
      const fill = await this.protectiveFill(position);
      if (fill) {
        const remaining = position.quantity - Number(fill.sz);
        const tolerance = quantityTolerance(position.sizeDecimals ?? 5);
        if (!(remaining > tolerance)) return 0;
        return remaining * (position.direction === "LONG" ? 1 : -1);
      }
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
    this.syntheticFills.set(orderId, {
      price, quantity: filled, fee, timestamp: Date.now(), clientOrderId: orderClientId,
    });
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
    return this.totals(fill);
  }

  async findOrderFills(clientOrderId: `0x${string}`): Promise<ClientOrderFill | null> {
    for (const [orderId, fill] of this.syntheticFills) {
      if (fill.clientOrderId === clientOrderId) {
        return { ...this.totals(fill), orderIds: [orderId] };
      }
    }
    return null;
  }

  /**
   * The simulated venue derives its resting triggers from the journal, so this
   * reports the same coverage the strategy believes it installed.
   */
  async openOrders(market: string): Promise<OpenOrderSnapshot[]> {
    const position = await this.ledger();
    if (!position || position.market !== market) return [];
    if (!position.protectiveClientOrderIds.length || await this.protectiveFill(position)) return [];
    const side = position.direction === "LONG" ? "A" : "B";
    const levels = [position.stop, position.target];
    return position.protectiveClientOrderIds.map((cloid, index) => ({
      clientOrderId: cloid,
      orderId: index + 1,
      coin: position.market,
      side: side as "A" | "B",
      size: position.quantity,
      reduceOnly: true,
      isTrigger: true,
      triggerPrice: levels[index],
      isPositionTpsl: true,
    }));
  }

  private totals(fill: { price: number; quantity: number; fee: number; timestamp: number }): FillTotals {
    return {
      fee: fill.fee,
      realizedPnl: 0,
      quantity: fill.quantity,
      price: fill.price,
      timestamp: fill.timestamp,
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
    clientOrderIds?: readonly [`0x${string}`, `0x${string}`],
  ): Promise<ExchangeProtection> {
    return {
      clientOrderIds: clientOrderIds
        ? [...clientOrderIds]
        : [clientOrderId(`${tradeId}:stop`), clientOrderId(`${tradeId}:target`)],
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
    const from = Math.max(startTime, position.openedAt);
    if (from > endTime) return [];
    // Never convert a lookup failure into a zero charge: an unavailable
    // funding history is an accounting warning, not verified free funding.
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
        const price = this.priceAt(candles, entry.time);
        if (price === null) throw new Error("Funding settlement candle is unavailable");
        const amount = position.quantity * price * rate * sign;
        if (!Number.isFinite(amount) || !Number.isSafeInteger(entry.time) || entry.time <= 0) {
          throw new Error("Invalid funding charge from Hyperliquid");
        }
        return { timestamp: entry.time, amount };
      });
  }

  private async settlementCandles(startTime: number, endTime: number): Promise<CachedCandle[]> {
    const firstOpen = Math.floor(startTime / CANDLE_MS) * CANDLE_MS;
    const boundary = Math.floor(endTime / CANDLE_MS) * CANDLE_MS;
    // Hourly funding on a multi-day hold needs more candles than the cache
    // serves per request, so it is read in the same bounded chunks as the exit
    // scan instead of silently missing early settlements.
    const candles: CachedCandle[] = [];
    let open = firstOpen;
    while (open < boundary) {
      const count = Math.min(MAX_SCAN_BARS, Math.round((boundary - open) / CANDLE_MS));
      candles.push(...await this.market.getClosedCandles("5m", count, open + count * CANDLE_MS));
      open += count * CANDLE_MS;
    }
    return candles;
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
          sizeDecimals: event.position.sizeDecimals,
          stop: event.stop,
          target: event.target,
          protectiveClientOrderIds: [...(event.position.protectiveClientOrderIds ?? [])],
          protectionEvaluatedThrough: event.position.protectionEvaluatedThrough,
          protectionGeneration: event.position.protectionGeneration,
        };
      } else if (event.type === "REDUCE" && event.position) {
        position = {
          tradeId: event.position.tradeId,
          market: event.position.market,
          direction: event.position.direction,
          quantity: event.position.quantity,
          entryPrice: event.position.entryPrice,
          openedAt: event.position.openedAt,
          sizeDecimals: event.position.sizeDecimals,
          stop: event.position.stop,
          target: event.position.target,
          protectiveClientOrderIds: [...(event.position.protectiveClientOrderIds ?? [])],
          protectionEvaluatedThrough: event.position.protectionEvaluatedThrough,
          protectionGeneration: event.position.protectionGeneration,
        };
      } else if (event.type === "CLOSE") {
        position = null;
      }
    }
    return position;
  }

  private async protectiveFill(position: LedgerPosition): Promise<ProtectiveFill | null> {
    const boundary = Math.floor(Date.now() / CANDLE_MS) * CANDLE_MS;
    const entryCandleOpen = Math.floor(position.openedAt / CANDLE_MS) * CANDLE_MS;
    const scannedUntil = await this.cursor.lastScanned(position.tradeId);
    // The entry candle is deliberately included: OHLC cannot establish whether
    // the adverse move happened before or after the entry, so the paper model
    // conservatively allows the trigger (stop-first).
    let open = Math.max(entryCandleOpen,
      scannedUntil === null ? entryCandleOpen : scannedUntil + CANDLE_MS);
    while (open < boundary) {
      const count = Math.min(MAX_SCAN_BARS, Math.round((boundary - open) / CANDLE_MS));
      let candles: CachedCandle[];
      try {
        candles = await this.market.getClosedCandles("5m", count, open + count * CANDLE_MS);
      } catch (error) {
        throw new ExitHistoryUnavailableError(
          `Paper exit history is unavailable for ${position.market} at ${open}`,
          { cause: error },
        );
      }
      let lastScanned: number | null = null;
      for (const candle of candles) {
        if (candle.openTime < open || candle.openTime >= boundary) continue;
        lastScanned = candle.openTime;
        // A partial exit already consumed this interval: re-evaluating it could
        // close the residual from the same trigger that caused the reduction.
        if (position.protectionEvaluatedThrough !== undefined
          && candle.closeTime <= position.protectionEvaluatedThrough) continue;
        const fill = this.triggerFill(position, candle);
        // A trigger is never left behind the cursor: the next cycle re-reads the
        // same candles until the journal records the close.
        if (fill) return fill;
      }
      if (lastScanned === null) break;
      open = lastScanned + CANDLE_MS;
      // Only candles the cache no longer refreshes are safe to skip next time.
      const settled = Math.min(lastScanned, boundary - (REVISABLE_CANDLES + 1) * CANDLE_MS);
      if (settled >= entryCandleOpen && (scannedUntil === null || settled > scannedUntil)) {
        await this.cursor.advance(position.tradeId, settled);
      }
    }
    return null;
  }

  /** Stop-first, gap-aware trigger that replays what the journal would record. */
  private triggerFill(position: LedgerPosition, candle: CachedCandle): ProtectiveFill | null {
    const long = position.direction === "LONG";
    const stopHit = long ? candle.low <= position.stop : candle.high >= position.stop;
    const targetHit = long ? candle.high >= position.target : candle.low <= position.target;
    if (!stopHit && !targetHit) return null;
    // A trigger that gaps past its level executes at the candle open, which is
    // the first price available in that interval.
    const stopReference = (long ? candle.open <= position.stop : candle.open >= position.stop)
      ? candle.open : position.stop;
    const targetReference = (long ? candle.open >= position.target : candle.open <= position.target)
      ? candle.open : position.target;
    const reference = stopHit ? stopReference : targetReference;
    const exitPrice = reference * (long ? 1 - this.exitSlippage() : 1 + this.exitSlippage());
    const quantity = this.paperExitQuantity(position);
    const gross = (long ? exitPrice - position.entryPrice : position.entryPrice - exitPrice)
      * quantity;
    const oid = this.nextOrderId++;
    return {
      coin: position.market,
      tid: oid,
      cloid: stopHit
        ? position.protectiveClientOrderIds[0]
        : position.protectiveClientOrderIds[1],
      oid,
      px: String(exitPrice),
      sz: String(quantity),
      fee: String(exitPrice * quantity * this.feeRate()),
      closedPnl: String(gross),
      time: candle.closeTime,
      // The paper model cannot read mark-price history; record the source so
      // reports never present these exits as exchange-equivalent.
      priceSource: "trade_ohlc",
    };
  }

  /**
   * Full exit by default. `PAPER_PARTIAL_EXIT_RATIO < 1` models a partial
   * protective fill so the residual-position path is exercised in paper mode.
   */
  private paperExitQuantity(position: LedgerPosition): number {
    const ratio = this.config.get<number>("PAPER_PARTIAL_EXIT_RATIO") ?? 1;
    if (!(ratio > 0 && ratio <= 1)) throw new Error("Invalid PAPER_PARTIAL_EXIT_RATIO");
    // Model at most one partial protective fill: generation 0 is the entry
    // protection, later generations belong to the residual and exit fully.
    if (ratio >= 1 || (position.protectionGeneration ?? 0) > 0) return position.quantity;
    const decimals = position.sizeDecimals ?? 5;
    const quantity = quantizeQuantity(position.quantity * ratio, decimals);
    const tolerance = quantityTolerance(decimals);
    // A residual below one size step is not representable; close it fully.
    if (!(quantity > 0) || position.quantity - quantity <= tolerance) return position.quantity;
    return quantity;
  }

  /** Protective exits pay the configured exit slippage, not the entry value. */
  private exitSlippage(): number {
    const bps = this.config.get<number>("PAPER_EXIT_SLIPPAGE_BPS")
      ?? this.config.getOrThrow<number>("SLIPPAGE_BPS");
    if (!Number.isFinite(bps) || bps < 0) throw new Error("Invalid PAPER_EXIT_SLIPPAGE_BPS");
    return bps / 10_000;
  }
}
