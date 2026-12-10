import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JournalService } from "../journal/journal.service.js";
import type { JournalEvent } from "../journal/journal.types.js";
import type { MarketCandle, MarketQuote } from "../market-data/market-data.types.js";
import { CandleHistoryService } from "../market-data/candle-history.service.js";
import { RiskService } from "../risk/risk.service.js";
import type { EntryPlan, OpenPosition, PaperState } from "../risk/risk.types.js";
import type { StrategySignal } from "../strategy/strategy.types.js";
import { BotsService } from "../bots/bots.service.js";
import {
  clientOrderId, ExchangeFillUnavailableError,
} from "./hyperliquid-execution.adapter.js";
import {
  EXECUTION_VENUE, type ExecutionMode, type ExecutionVenue,
} from "../execution/execution-venue.js";

export type PaperResult =
  | { executed: true; event: JournalEvent }
  | { executed: false; reason: string };

@Injectable()
export class PaperExecutionService {
  private readonly logger = new Logger(PaperExecutionService.name);
  private pending: Promise<void> = Promise.resolve();

  constructor(
    private readonly journal: JournalService,
    private readonly risk: RiskService,
    private readonly config: ConfigService,
    private readonly bots: BotsService,
    @Inject(EXECUTION_VENUE) private readonly exchange: ExecutionVenue,
    @Optional() private readonly market?: CandleHistoryService,
  ) {}

  async readSimulationSnapshot() {
    return this.exclusive(async () => {
      const state = await this.replay().catch((error: unknown) => {
        throw new Error("The authoritative execution journal could not be validated", { cause: error });
      });
      return {
        revision: state.processedSignals.length + state.closedTrades.length,
        observedAt: Date.now(),
        position: state.position,
        pending: [],
      };
    });
  }

  async open(
    signal: StrategySignal,
    quote: MarketQuote,
    now = Date.now(),
    context?: { trend: MarketCandle[]; signal: MarketCandle[] },
  ): Promise<PaperResult> {
    return this.exclusive(async () => {
      this.validateQuote(quote, now);
      const state = await this.replay();
      const blocked = await this.bots.entryBlockReason(true);
      if (blocked) return { executed: false, reason: blocked };
      const existingSize = await this.exchange.positionSize(signal.market);
      if (existingSize !== 0) return { executed: false, reason: "exchange_position_already_open" };
      const sizeDecimals = await this.exchange.prepareMarket(
        signal.market, this.config.getOrThrow<number>("PERPETUAL_LEVERAGE"),
      );
      const executableQuote = { ...quote, szDecimals: sizeDecimals };
      const decision = this.risk.evaluate(signal, executableQuote, state);
      if (!decision.allowed) {
        this.logger.debug(`Signal ${signal.id} rejected: ${decision.reason}`);
        return { executed: false, reason: decision.reason };
      }
      const plan = decision.plan;
      const leverage = this.config.getOrThrow<number>("PERPETUAL_LEVERAGE");
      const availableUsd = await this.exchange.availableUsd();
      const requiredMargin = plan.quantity * plan.price / leverage + plan.fee;
      if (requiredMargin > availableUsd) {
        return { executed: false, reason: "insufficient_exchange_balance" };
      }
      const entryClientOrderId = clientOrderId(`${signal.id}:entry`);
      const exchangeOrder = await this.exchange.executeIoc(
        signal.market, signal.direction, executableQuote, plan.quantity, false, entryClientOrderId,
      );
      if (!Number.isFinite(exchangeOrder.quantity) || exchangeOrder.quantity <= 0 ||
        exchangeOrder.quantity > plan.quantity || !Number.isFinite(exchangeOrder.price) ||
        exchangeOrder.price <= 0) {
        throw new Error("Hyperliquid returned an invalid IOC fill; manual exchange reconciliation is required");
      }
      const distance = signal.indicators.atr * this.config.getOrThrow<number>("STOP_ATR_MULTIPLIER");
      const long = signal.direction === "LONG";
      const provisionalStop = exchangeOrder.price + (long ? -distance : distance);
      const provisionalTarget = exchangeOrder.price + (long ? distance : -distance)
        * this.config.getOrThrow<number>("TARGET_R_MULTIPLIER");
      const protectiveClientOrderIds = [
        clientOrderId(`${signal.id}:stop`), clientOrderId(`${signal.id}:target`),
      ] as [`0x${string}`, `0x${string}`];
      const provisionalPosition: OpenPosition = {
        tradeId: signal.id,
        market: signal.market,
        direction: signal.direction,
        quantity: exchangeOrder.quantity,
        entryPrice: exchangeOrder.price,
        entryFee: 0,
        sizeDecimals,
        stop: provisionalStop,
        target: provisionalTarget,
        openedAt: plan.timestamp,
        signal,
        exchangeOrderId: exchangeOrder.orderId,
        exchangeClientOrderId: entryClientOrderId,
        protectiveClientOrderIds,
      };
      let protectionFailed = false;
      let protectionError: unknown;
      try {
        const protection = await this.exchange.placeProtection(
          signal.market, signal.direction, exchangeOrder.quantity,
          provisionalStop, provisionalTarget, sizeDecimals, signal.id,
        );
        if (protection.clientOrderIds.some((id, index) => id !== protectiveClientOrderIds[index])) {
          throw new Error("Hyperliquid returned unexpected protective order identifiers");
        }
      } catch (error) {
        protectionFailed = true;
        protectionError = error;
      }
      if (protectionFailed) {
        try {
          await this.exchange.cancelByClientOrderIds(signal.market, protectiveClientOrderIds);
        } catch (cancelError) {
          this.logger.error(`Unable to cancel incomplete protections for ${signal.id}: ${String(cancelError)}`);
        }
        try {
          const closeFill = await this.emergencyClose(provisionalPosition, executableQuote, sizeDecimals, now);
          const fill = await this.readOrderFills(
            exchangeOrder.orderId, exchangeOrder.clientOrderId, plan.timestamp - 60_000,
          );
          const tolerance = this.quantityTolerance(sizeDecimals);
          if (Math.abs(fill.quantity - exchangeOrder.quantity) > tolerance ||
            Math.abs(fill.price - exchangeOrder.price) > Math.max(1e-6, exchangeOrder.price * 1e-8)) {
            throw new Error("Emergency-closed entry does not match its exchange fill history");
          }
          const position: OpenPosition = {
            ...provisionalPosition,
            quantity: fill.quantity,
            entryPrice: fill.price,
            entryFee: fill.fee,
            stop: fill.price + (long ? -distance : distance),
            target: fill.price + (long ? distance : -distance)
              * this.config.getOrThrow<number>("TARGET_R_MULTIPLIER"),
          };
          const openEvent = this.openEvent(signal, quote, plan, fill, position, state.balance, context);
          await this.journal.append(openEvent);
          await this.journal.append(this.closeEvent(
            position, state.balance - fill.fee,
            { ...closeFill, funding: 0, fundingCharges: [] }, executableQuote, "EMERGENCY",
          ));
        } catch (closeError) {
          throw new AggregateError(
            [protectionError, closeError],
            "Protective orders failed and the emergency close could not be fully reconciled",
          );
        }
        this.logger.error(`Protective orders failed for ${signal.id}; emergency close was recorded`);
        return { executed: false, reason: "protective_orders_failed_emergency_close" };
      }
      let fill: Awaited<ReturnType<ExecutionVenue["orderFills"]>>;
      try {
        fill = await this.readOrderFills(
          exchangeOrder.orderId, exchangeOrder.clientOrderId, plan.timestamp - 60_000,
        );
      } catch (error) {
        return await this.cancelAndRecoverUnjournaledEntry(
          provisionalPosition, executableQuote, sizeDecimals, now, error,
        );
      }
      const tolerance = this.quantityTolerance(sizeDecimals);
      if (fill.quantity > plan.quantity || fill.quantity <= 0 ||
        Math.abs(fill.quantity - exchangeOrder.quantity) > tolerance ||
        Math.abs(fill.price - exchangeOrder.price) > Math.max(1e-6, exchangeOrder.price * 1e-8)) {
        return await this.cancelAndRecoverUnjournaledEntry(
          provisionalPosition, executableQuote, sizeDecimals, now,
          new Error("Hyperliquid fill history does not match the approved IOC fill"),
        );
      }
      const exchangeSize = await this.exchange.positionSize(signal.market);
      const expectedSize = fill.quantity * (signal.direction === "LONG" ? 1 : -1);
      if (Math.sign(exchangeSize) !== Math.sign(expectedSize) ||
        Math.abs(exchangeSize - expectedSize) > tolerance) {
        throw new Error("Entry fill does not reconcile with the exchange position; manual reconciliation is required");
      }
      const stop = fill.price + (long ? -distance : distance);
      const target = fill.price + (long ? distance : -distance)
        * this.config.getOrThrow<number>("TARGET_R_MULTIPLIER");
      const position: OpenPosition = {
        tradeId: signal.id,
        market: signal.market,
        direction: signal.direction,
        quantity: fill.quantity,
        entryPrice: fill.price,
        entryFee: fill.fee,
        sizeDecimals,
        stop,
        target,
        openedAt: plan.timestamp,
        signal,
        exchangeOrderId: exchangeOrder.orderId,
        exchangeClientOrderId: entryClientOrderId,
        protectiveClientOrderIds,
      };
      const event = this.openEvent(signal, quote, plan, fill, position, state.balance, context);
      try {
        await this.journal.append(event);
      } catch (journalError) {
        return await this.cancelAndRecoverUnjournaledEntry(
          position, executableQuote, sizeDecimals, now, journalError,
        );
      }
      return { executed: true, event };
    });
  }

  async close(quote: MarketQuote, now = Date.now()): Promise<PaperResult> {
    return this.exclusive(async () => {
      this.validateQuote(quote, now);
      const state = await this.replay();
      const position = state.position;
      if (!position) return { executed: false, reason: "no_position" };
      if (position.market !== this.config.getOrThrow<string>("MARKET")
        || (quote.market !== undefined && quote.market !== position.market)) {
        return { executed: false, reason: "position_market_mismatch" };
      }
      if (!position.protectiveClientOrderIds) {
        throw new Error("Open exchange position has no registered protective orders");
      }
      const exchangeSize = await this.exchange.positionSize(position.market);
      if (exchangeSize !== 0) {
        const signedExpected = position.quantity * (position.direction === "LONG" ? 1 : -1);
        if (Math.sign(exchangeSize) !== Math.sign(signedExpected) ||
          Math.abs(exchangeSize) > Math.abs(signedExpected) + 10 ** -5) {
          throw new Error("Exchange position diverged from the strategy journal; manual reconciliation is required");
        }
        if (Math.abs(exchangeSize) < Math.abs(signedExpected) - 10 ** -5) {
          const partialFills = await this.exchange.protectiveFills(
            position.market, position.openedAt, position.protectiveClientOrderIds,
          );
          if (partialFills.length) {
            throw new Error("Protective order partially filled while the position remains open; manual reconciliation is required");
          }
          throw new Error("Exchange position was partially reduced outside the registered protections; manual reconciliation is required");
        }
        return { executed: false, reason: "exchange_position_open" };
      }
      const fills = await this.exchange.protectiveFills(
        position.market, position.openedAt, position.protectiveClientOrderIds,
      );
      if (!fills.length) {
        throw new Error("Exchange position closed without a matching protective-order fill");
      }
      const quantity = fills.reduce((total, fill) => total + Number(fill.sz), 0);
      const notional = fills.reduce((total, fill) => total + Number(fill.px) * Number(fill.sz), 0);
      const fee = fills.reduce((total, fill) => total + Number(fill.fee), 0);
      const gross = fills.reduce((total, fill) => total + Number(fill.closedPnl), 0);
      // Funding is a venue ledger update: paper computes it, exchange reports
      // the real hourly debits with their own timestamps.
      const closeTime = Math.max(...fills.map((fill) => fill.time));
      const fundingCharges = await this.exchange.fundingCharges(
        position.market, position.openedAt, closeTime,
      );
      const funding = fundingCharges.reduce((total, charge) => total + charge.amount, 0);
      const tolerance = this.quantityTolerance(position.sizeDecimals ?? 5);
      if (![quantity, notional, fee, gross, funding].every(Number.isFinite) ||
        quantity <= 0 || Math.abs(quantity - position.quantity) > tolerance) {
        throw new Error("Protective-order fills do not reconcile with the closed exchange position");
      }
      const stopFill = fills.some((fill) =>
        fill.cloid === position.protectiveClientOrderIds?.[0]);
      const reason = stopFill ? "STOP" : "TARGET";
      const event = this.closeEvent(position, state.balance, {
        timestamp: closeTime,
        quantity, price: notional / quantity, fee, realizedPnl: gross, funding, fundingCharges,
      }, quote, reason, await this.exitCandleAt(closeTime));
      await this.journal.append(event);
      return { executed: true, event };
    });
  }

  private mode(): ExecutionMode {
    return this.config.getOrThrow<ExecutionMode>("EXECUTION_MODE");
  }

  async replay(): Promise<PaperState> {
    const events = await this.journal.list(
      this.config.getOrThrow<string>("BOT_NAME"),
      this.config.getOrThrow<"mainnet" | "testnet">("HYPERLIQUID_NETWORK"),
      this.mode(),
    );
    const state: PaperState = {
      balance: this.config.getOrThrow<number>("PAPER_CAPITAL_USD"),
      position: null,
      openedAt: [],
      closedTrades: [],
      processedSignals: [],
      lastClosedAt: null,
    };
    for (const event of events) {
      if (event.type === "OPEN") {
        if (state.position || !event.position || event.position.tradeId !== event.tradeId
          || event.reason !== "SIGNAL" || event.realizedPnl !== null
          || !this.equal(event.balance, state.balance - event.fee)
          || event.price !== event.position.entryPrice
          || event.quantity !== event.position.quantity
          || event.fee !== event.position.entryFee
          || event.market !== event.position.market
          || event.direction !== event.position.direction
          || event.timestamp !== event.position.openedAt
          || event.stop !== event.position.stop || event.target !== event.position.target
          || state.processedSignals.includes(event.tradeId)) {
          throw new Error(`Inconsistent execution journal on open event ${event.eventId}`);
        }
        state.position = event.position;
        state.balance = event.balance;
        state.openedAt.push(event.timestamp);
        state.processedSignals.push(event.tradeId);
      } else if (event.type === "CLOSE") {
        const position = state.position;
        if (!position || event.tradeId !== position.tradeId
          || event.position !== null || event.timestamp <= position.openedAt
          || event.quantity !== position.quantity
          || event.market !== position.market || event.direction !== position.direction
          || event.stop !== position.stop || event.target !== position.target
          || event.signalCandleTime !== position.signal.candle.openTime
          || !["STOP", "TARGET", "EMERGENCY"].includes(event.reason)) {
          throw new Error(`Inconsistent execution journal on close event ${event.eventId}`);
        }
        const gross = (event.price - position.entryPrice) * position.quantity
          * (position.direction === "LONG" ? 1 : -1);
        const funding = event.funding ?? 0;
        if (event.realizedPnl === null
          || !this.equal(event.realizedPnl, gross - position.entryFee - event.fee - funding)
          || !this.equal(event.balance, state.balance + gross - event.fee - funding)) {
          throw new Error(`Inconsistent realized P&L for event ${event.eventId}`);
        }
        state.position = null;
        state.balance = event.balance;
        state.closedTrades.push({ timestamp: event.timestamp, pnl: event.realizedPnl });
        state.lastClosedAt = event.timestamp;
      } else {
        throw new Error("Unknown event type in execution journal");
      }
    }
    return state;
  }

  private validateQuote(quote: MarketQuote, now: number): void {
    if (!Number.isSafeInteger(now) || !Number.isSafeInteger(quote.timestamp)
      || quote.timestamp > now || now - quote.timestamp
        > this.config.getOrThrow<number>("MARKET_QUOTE_MAX_AGE_MS")
      || !Number.isFinite(quote.bid) || quote.bid <= 0
      || !Number.isFinite(quote.ask) || quote.ask <= quote.bid
      || !Number.isFinite(quote.bidSize) || quote.bidSize < 0
      || !Number.isFinite(quote.askSize) || quote.askSize < 0) {
      throw new Error("Market quote is missing, invalid or stale");
    }
  }

  private equal(left: number, right: number): boolean {
    return Number.isFinite(left) && Number.isFinite(right)
      && Math.abs(left - right) < 1e-6;
  }

  private async exitCandleAt(timestamp: number): Promise<MarketCandle | null> {
    if (!this.market) return null;
    try {
      const candles = await this.market.getClosedCandles("5m", 3, timestamp + 300_000);
      return candles.find((candle) => candle.openTime <= timestamp && timestamp <= candle.closeTime)
        ?? candles.filter((candle) => candle.closeTime <= timestamp).at(-1) ?? null;
    } catch {
      return null;
    }
  }

  private quantityTolerance(sizeDecimals: number): number {
    return Math.max(1e-10, 10 ** -sizeDecimals * 1e-6);
  }

  private openEvent(
    signal: StrategySignal,
    quote: MarketQuote,
    plan: EntryPlan,
    fill: Awaited<ReturnType<ExecutionVenue["orderFills"]>>,
    position: OpenPosition,
    balance: number,
    context?: { trend: MarketCandle[]; signal: MarketCandle[] },
  ): JournalEvent {
    return {
      botName: this.config.getOrThrow<string>("BOT_NAME"),
      network: this.config.getOrThrow<"mainnet" | "testnet">("HYPERLIQUID_NETWORK"),
      mode: this.mode(),
      eventId: `${signal.id}:OPEN`,
      tradeId: signal.id,
      type: "OPEN",
      market: signal.market,
      direction: signal.direction,
      timestamp: plan.timestamp,
      quoteTimestamp: quote.timestamp,
      signalCandleTime: signal.candle.openTime,
      bid: quote.bid,
      ask: quote.ask,
      price: fill.price,
      quantity: fill.quantity,
      spread: plan.spread,
      slippage: Math.abs(fill.price - (signal.direction === "LONG" ? quote.ask : quote.bid)),
      fee: fill.fee,
      balance: balance - fill.fee,
      stop: position.stop,
      target: position.target,
      indicators: signal.indicators,
      reason: "SIGNAL",
      realizedPnl: null,
      context: context ? {
        trendCandles: [...context.trend.slice(-10)],
        entryCandles: [...context.signal.slice(-20)],
      } : undefined,
      position,
    };
  }

  private async recoverUnjournaledEntry(
    position: OpenPosition, quote: MarketQuote, sizeDecimals: number, now: number, cause: unknown,
  ): Promise<never> {
    try {
      const exchangeSize = await this.exchange.positionSize(position.market);
      const expectedSize = position.quantity * (position.direction === "LONG" ? 1 : -1);
      if (Math.abs(exchangeSize - expectedSize) > this.quantityTolerance(sizeDecimals)) {
        throw new Error("Exchange position does not match the IOC fill; refusing to reduce an unverified position");
      }
      await this.emergencyClose(position, quote, sizeDecimals, now);
    } catch (recoveryError) {
      throw new AggregateError(
        [cause, recoveryError],
        "Entry fill reconciliation failed and the emergency close could not be verified",
      );
    }
    throw new Error("Entry was emergency-closed because its exchange fills could not be reconciled", { cause });
  }

  private async cancelAndRecoverUnjournaledEntry(
    position: OpenPosition, quote: MarketQuote, sizeDecimals: number, now: number, cause: unknown,
  ): Promise<never> {
    try {
      await this.exchange.cancelByClientOrderIds(
        position.market, position.protectiveClientOrderIds ?? [],
      );
    } catch (cancelError) {
      this.logger.error(`Unable to cancel protections for ${position.tradeId}: ${String(cancelError)}`);
    }
    return this.recoverUnjournaledEntry(position, quote, sizeDecimals, now, cause);
  }

  private async readOrderFills(
    orderId: number, orderClientId: `0x${string}`, startTime: number,
  ) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.exchange.orderFills(orderId, orderClientId, startTime);
      } catch (error) {
        if (!(error instanceof ExchangeFillUnavailableError) || attempt >= 9) throw error;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  }

  private async emergencyClose(
    position: OpenPosition, quote: MarketQuote, sizeDecimals: number, now: number,
  ) {
    const closeDirection = position.direction === "LONG" ? "SHORT" : "LONG";
    const closeClientOrderId = clientOrderId(`${position.tradeId}:emergency-close`);
    const order = await this.exchange.executeIoc(
      position.market, closeDirection, quote, position.quantity, true, closeClientOrderId,
    );
    const remaining = await this.exchange.positionSize(position.market);
    if (remaining !== 0) {
      throw new Error(`Emergency reduce-only close left exchange position ${remaining}`);
    }
    const fill = await this.readOrderFills(
      order.orderId, order.clientOrderId, Math.max(position.openedAt, now - 60_000),
    );
    if (fill.quantity <= 0 || Math.abs(fill.quantity - position.quantity) > 10 ** -sizeDecimals) {
      throw new Error("Emergency close fills do not reconcile with the exchange position");
    }
    return fill;
  }

  private closeEvent(
    position: OpenPosition,
    balance: number,
    fill: {
      timestamp: number; quantity: number; price: number; fee: number;
      realizedPnl: number; funding: number;
      fundingCharges: { timestamp: number; amount: number }[];
    },
    quote: MarketQuote,
    reason: "STOP" | "TARGET" | "EMERGENCY",
    exitCandle: MarketCandle | null = null,
  ): JournalEvent {
    if (![fill.timestamp, fill.quantity, fill.price, fill.fee, fill.realizedPnl, fill.funding]
      .every(Number.isFinite) ||
      fill.quantity <= 0 || fill.price <= 0 || fill.fee < 0) {
      throw new Error("Invalid Hyperliquid close fills");
    }
    const observedExit = position.direction === "LONG" ? quote.bid : quote.ask;
    const realizedPnl = fill.realizedPnl - position.entryFee - fill.fee - fill.funding;
    return {
      botName: this.config.getOrThrow<string>("BOT_NAME"),
      network: this.config.getOrThrow<"mainnet" | "testnet">("HYPERLIQUID_NETWORK"),
      mode: this.mode(),
      eventId: `${position.tradeId}:CLOSE`,
      tradeId: position.tradeId,
      type: "CLOSE",
      market: position.market,
      direction: position.direction,
      timestamp: fill.timestamp,
      quoteTimestamp: quote.timestamp,
      signalCandleTime: position.signal.candle.openTime,
      bid: quote.bid,
      ask: quote.ask,
      price: fill.price,
      quantity: fill.quantity,
      spread: quote.ask - quote.bid,
      slippage: Math.abs(fill.price - observedExit),
      fee: fill.fee,
      funding: fill.funding,
      fundingCharges: fill.fundingCharges,
      exitCandle,
      balance: balance + fill.realizedPnl - fill.fee - fill.funding,
      stop: position.stop,
      target: position.target,
      indicators: position.signal.indicators,
      reason,
      realizedPnl,
      position: null,
    };
  }

  private async exclusive<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.pending;
    let release!: () => void;
    this.pending = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await task();
    } finally {
      release();
    }
  }
}
