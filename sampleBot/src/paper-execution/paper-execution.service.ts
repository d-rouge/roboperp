import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JournalService } from "../journal/journal.service.js";
import { ExecutionLedgerService } from "../journal/execution-ledger.service.js";
import { replayJournal } from "../journal/replay.js";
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
  EXECUTION_VENUE, ExitHistoryUnavailableError, type ExecutionMode, type ExecutionVenue,
  type ProtectiveFill,
} from "../execution/execution-venue.js";
import { ExecutionIntentService } from "../safety/execution-intent.service.js";
import { OwnershipLostError, OwnershipService } from "../safety/ownership.service.js";
import { RuntimeStateService } from "../safety/runtime-state.service.js";
import { AccountRiskService } from "../safety/account-risk.service.js";
import { quantitiesMatch, quantityTolerance } from "../safety/quantity.js";

export type PaperResult =
  | { executed: true; event: JournalEvent }
  | { executed: false; reason: string };

type CloseReason = JournalEvent["reason"];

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
    @Optional() private readonly ledger?: ExecutionLedgerService,
    @Optional() private readonly intents?: ExecutionIntentService,
    @Optional() private readonly ownership?: OwnershipService,
    @Optional() private readonly runtime?: RuntimeStateService,
    @Optional() private readonly accountRisk?: AccountRiskService,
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
      // Runtime readiness never depends on Play: a database outage, an
      // unresolved intent or unverified exposure blocks the order here even if
      // every journal-level check passed.
      const safetyBlock = this.runtime?.entryBlockReason();
      if (safetyBlock) return { executed: false, reason: safetyBlock };
      const epoch = await this.acquireOwnership(now, "entry");
      if (epoch === null) return { executed: false, reason: "ownership_unverified" };

      if (this.intents) {
        const active = await this.intents.findActiveForSignal(signal.id);
        if (active) return { executed: false, reason: `intent_${active.state.toLowerCase()}` };
        if (await this.intents.hasBlockingFault()) return { executed: false, reason: "submission_unknown" };
      }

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

      // Account-wide guard: read the venue and reserve the planned exposure
      // before the IOC. The reservation covers only this in-flight attempt;
      // once the order reaches the venue its clearinghouse state counts it.
      const portfolio = await this.accountRisk?.checkAndReserve({
        botName: this.config.getOrThrow<string>("BOT_NAME"),
        network: this.config.getOrThrow<"mainnet" | "testnet">("HYPERLIQUID_NETWORK"),
        accountAddress: this.config.get<string>("HYPERLIQUID_ACCOUNT_ADDRESS") ?? null,
        market: signal.market,
        tradeId: signal.id,
        notionalUsd: plan.quantity * plan.price,
        marginUsd: requiredMargin,
      });
      if (portfolio && !portfolio.allowed) {
        return { executed: false, reason: portfolio.reason ?? "account_risk_blocked" };
      }

      const entryClientOrderId = clientOrderId(`${signal.id}:entry`);
      const protectiveClientOrderIds = [
        clientOrderId(`${signal.id}:stop`), clientOrderId(`${signal.id}:target`),
      ] as [`0x${string}`, `0x${string}`];
      const distance = signal.indicators.atr * this.config.getOrThrow<number>("STOP_ATR_MULTIPLIER");
      const long = signal.direction === "LONG";

      // Durable intent before the exchange call, so a lost acknowledgement can
      // always be recovered from the client order id.
      let intentId: string | null = null;
      let keepReservation = false;
      let exchangeOrder!: Awaited<ReturnType<ExecutionVenue["executeIoc"]>>;
      try {
        if (this.intents) {
          const { intent, created } = await this.intents.prepare({
            signalId: signal.id,
            market: signal.market,
            direction: signal.direction,
            quantity: plan.quantity,
            price: plan.price,
            stop: plan.stop,
            target: plan.target,
            sizeDecimals,
            entryClientOrderId,
            stopClientOrderId: protectiveClientOrderIds[0],
            targetClientOrderId: protectiveClientOrderIds[1],
            openedAt: plan.timestamp,
            epoch: epoch ?? 0,
          });
          if (!created) {
            // Another writer reached the durable record first. Never send a second
            // IOC for a signal whose intent already exists.
            return { executed: false, reason: `intent_${intent.state.toLowerCase()}` };
          }
          intentId = intent._id;
          this.runtime?.markDbWrite();
        }

        try {
          exchangeOrder = await this.exchange.executeIoc(
            signal.market, signal.direction, executableQuote, plan.quantity, false, entryClientOrderId,
          );
        } catch (error) {
          const recovered = await this.observeAmbiguousEntry(
            intentId, signal, plan, entryClientOrderId, sizeDecimals, plan.timestamp - 60_000, error,
          );
          if (!recovered) {
            // The IOC may still exist at the venue. Leave the reservation to its
            // short TTL instead of assuming the order was never accepted.
            keepReservation = true;
            return { executed: false, reason: "submission_unknown" };
          }
          exchangeOrder = recovered;
        }
      } finally {
        if (!keepReservation) {
          await this.accountRisk?.release(portfolio?.reservationId ?? null);
        }
      }
      if (!Number.isFinite(exchangeOrder.quantity) || exchangeOrder.quantity <= 0 ||
        exchangeOrder.quantity > plan.quantity || !Number.isFinite(exchangeOrder.price) ||
        exchangeOrder.price <= 0) {
        await this.requireReconciliation(intentId, "invalid_ioc_fill");
        throw new Error("Hyperliquid returned an invalid IOC fill; manual exchange reconciliation is required");
      }
      await this.transitionIntent(intentId, ["PREPARED", "SUBMISSION_UNKNOWN"], "ENTRY_FILLED", {
        exchangeOrderId: exchangeOrder.orderId,
        filledQuantity: exchangeOrder.quantity,
        filledPrice: exchangeOrder.price,
      });

      const provisionalStop = exchangeOrder.price + (long ? -distance : distance);
      const provisionalTarget = exchangeOrder.price + (long ? distance : -distance)
        * this.config.getOrThrow<number>("TARGET_R_MULTIPLIER");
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

      await this.transitionIntent(intentId, ["ENTRY_FILLED"], "PROTECTION_PENDING");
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
        await this.requireReconciliation(intentId, "protection_failed");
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
          const tolerance = quantityTolerance(sizeDecimals);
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
          await this.transitionIntent(intentId, ["RECONCILIATION_REQUIRED"], "FLAT_PENDING_ACCOUNTING");
          const openEvent = this.openEvent(signal, quote, plan, fill, position, state.balance, context);
          await this.appendEvent(openEvent);
          await this.appendEvent(this.closeEvent(
            position, state.balance - fill.fee,
            { ...closeFill, funding: 0, fundingCharges: [] }, executableQuote, "EMERGENCY",
            null, {
              fillClientOrderIds: [clientOrderId(`${position.tradeId}:emergency-close`)],
            },
          ));
          await this.transitionIntent(intentId, ["FLAT_PENDING_ACCOUNTING"], "CLOSED");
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
          intentId, provisionalPosition, executableQuote, sizeDecimals, now, error,
        );
      }
      const tolerance = quantityTolerance(sizeDecimals);
      if (fill.quantity > plan.quantity || fill.quantity <= 0 ||
        Math.abs(fill.quantity - exchangeOrder.quantity) > tolerance ||
        Math.abs(fill.price - exchangeOrder.price) > Math.max(1e-6, exchangeOrder.price * 1e-8)) {
        return await this.cancelAndRecoverUnjournaledEntry(
          intentId, provisionalPosition, executableQuote, sizeDecimals, now,
          new Error("Hyperliquid fill history does not match the approved IOC fill"),
        );
      }
      const exchangeSize = await this.exchange.positionSize(signal.market);
      const expectedSize = fill.quantity * (signal.direction === "LONG" ? 1 : -1);
      if (Math.sign(exchangeSize) !== Math.sign(expectedSize) ||
        Math.abs(exchangeSize - expectedSize) > tolerance) {
        await this.requireReconciliation(intentId, "entry_position_diverged");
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
        // A failed write may still have committed. Retrying the idempotent
        // append reads the event back before any emergency compensation.
        await this.appendEvent(event);
        this.runtime?.markDbWrite();
      } catch (journalError) {
        try {
          await this.appendEvent(event);
          this.runtime?.markDbWrite();
        } catch {
          return await this.cancelAndRecoverUnjournaledEntry(
            intentId, position, executableQuote, sizeDecimals, now, journalError,
          );
        }
      }
      await this.transitionIntent(intentId, ["PROTECTION_PENDING"], "PROTECTED");
      return { executed: true, event };
    });
  }

  /**
   * A fresh quote is optional for exit reconciliation: protective fills and the
   * venue position are enough to close the position. A quote is only required
   * for a marketable emergency order.
   */
  async close(quote?: MarketQuote, now = Date.now()): Promise<PaperResult> {
    return this.exclusive(async () => {
      try {
      if (quote) this.validateQuote(quote, now);
      const state = await this.replay();
      const position = state.position;
      if (!position) return { executed: false, reason: "no_position" };
      if (position.market !== this.config.getOrThrow<string>("MARKET")
        || (quote?.market !== undefined && quote.market !== position.market)) {
        return { executed: false, reason: "position_market_mismatch" };
      }
      if (!position.protectiveClientOrderIds) {
        await this.requireReconciliation(
          this.intentIdFor(position.tradeId), "journal_position_has_no_protection", true,
        );
        throw new Error("Open exchange position has no registered protective orders");
      }
      const sizeDecimals = position.sizeDecimals ?? 5;
      const tolerance = quantityTolerance(sizeDecimals);
      const exchangeSize = await this.exchange.positionSize(position.market);
      this.runtime?.markExitHistoryAvailable();
      const signedExpected = position.quantity * (position.direction === "LONG" ? 1 : -1);
      if (exchangeSize !== 0) {
        if (Math.sign(exchangeSize) !== Math.sign(signedExpected)
          || Math.abs(exchangeSize) > Math.abs(signedExpected) + tolerance) {
          await this.requireReconciliation(this.intentIdFor(position.tradeId), "position_diverged", true);
          throw new Error("Exchange position diverged from the strategy journal; manual reconciliation is required");
        }
        if (Math.abs(exchangeSize) < Math.abs(signedExpected) - tolerance) {
          return await this.reducePartial(position, state, quote, sizeDecimals, exchangeSize);
        }
        return await this.holdVerifiedPosition(position, sizeDecimals);
      }

      const intentId = this.intentIdFor(position.tradeId);
      await this.transitionIntent(intentId, ["PROTECTED", "PROTECTION_PENDING"], "FLAT_PENDING_ACCOUNTING");
      const fills = await this.exchange.protectiveFills(
        position.market, position.openedAt, position.protectiveClientOrderIds,
      );
      if (!fills.length) {
        await this.requireReconciliation(intentId, "venue_flat_without_protective_fill");
        throw new Error("Exchange position closed without a matching protective-order fill");
      }
      const quantity = fills.reduce((total, fill) => total + Number(fill.sz), 0);
      const notional = fills.reduce((total, fill) => total + Number(fill.px) * Number(fill.sz), 0);
      const fee = fills.reduce((total, fill) => total + Number(fill.fee), 0);
      const gross = fills.reduce((total, fill) => total + Number(fill.closedPnl), 0);
      // Funding is a venue ledger update: paper computes it, exchange reports
      // the real hourly debits with their own timestamps. A prior partial exit
      // already settled funding through its own close time.
      const closeTime = Math.max(...fills.map((fill) => fill.time));
      let fundingCharges: { timestamp: number; amount: number }[] = [];
      let fundingUnavailable = false;
      try {
        fundingCharges = await this.exchange.fundingCharges(
          position.market, position.fundingSettledThrough ?? position.openedAt, closeTime,
        );
      } catch (error) {
        fundingUnavailable = true;
        this.logger.error(JSON.stringify({
          event: "funding_evidence_unavailable",
          tradeId: position.tradeId,
          message: error instanceof Error ? error.message : String(error),
        }));
      }
      const funding = fundingCharges.reduce((total, charge) => total + charge.amount, 0);
      if (![quantity, notional, fee, gross, funding].every(Number.isFinite) ||
        quantity <= 0 || Math.abs(quantity - position.quantity) > tolerance) {
        await this.requireReconciliation(intentId, "protective_fill_mismatch");
        throw new Error("Protective-order fills do not reconcile with the closed exchange position");
      }

      // Attribute the exit from venue order ids, never by elimination.
      const stopCloid = position.protectiveClientOrderIds[0];
      const targetCloid = position.protectiveClientOrderIds[1];
      const reason: CloseReason = fills.some((fill) => fill.cloid === stopCloid)
        ? "STOP"
        : fills.some((fill) => fill.cloid === targetCloid) ? "TARGET" : "EXTERNAL";

      const closeQuote = quote ?? this.derivedExitQuote(position, notional / quantity, closeTime);
      const exitCandle = await this.exitCandleAt(closeTime);
      const event = this.closeEvent(position, state.balance, {
        timestamp: closeTime,
        quantity, price: notional / quantity, fee, realizedPnl: gross, funding, fundingCharges,
      }, closeQuote, reason, exitCandle, {
        fundingUnavailable,
        quoteSource: quote ? "observed" : "fill_derived",
        exitPriceSource: this.exitPriceSource(fills),
        candleUnavailable: this.market !== undefined && exitCandle === null,
        fillIds: [...new Set(fills.map((fill) => fill.tid)
          .filter((id): id is number => Number.isSafeInteger(id)))],
        fillClientOrderIds: [...new Set(fills.map((fill) => fill.cloid)
          .filter((id): id is `0x${string}` => id !== undefined))],
      });
      await this.appendEvent(event);
      await this.transitionIntent(intentId, ["FLAT_PENDING_ACCOUNTING"], "CLOSED");
      this.runtime?.markDbWrite();
      if (fundingUnavailable) {
        this.logger.error(JSON.stringify({
          event: "close_recorded_without_funding_evidence", tradeId: position.tradeId,
        }));
      }
      return { executed: true, event };
      } catch (error) {
        if (error instanceof ExitHistoryUnavailableError) {
          this.runtime?.markExitHistoryUnavailable(error.message);
          return { executed: false, reason: "exit_history_unavailable" };
        }
        throw error;
      }
    });
  }

  private mode(): ExecutionMode {
    return this.config.getOrThrow<ExecutionMode>("EXECUTION_MODE");
  }

  /**
   * Records whether an exit price came from a venue fill or from simulated
   * trade OHLC. Mixed or unknown evidence is never upgraded to "venue".
   */
  private exitPriceSource(
    fills: readonly ProtectiveFill[],
  ): "venue_fill" | "trade_ohlc" | "unknown" {
    if (fills.length > 0 && fills.every((fill) => fill.priceSource === "venue_fill")) {
      return "venue_fill";
    }
    if (fills.some((fill) => fill.priceSource === "trade_ohlc")) return "trade_ohlc";
    return "unknown";
  }

  /**
   * A protective exit filled only part of the position. The journal records the
   * closed part as a REDUCE event, keeps the same trade open with the residual
   * quantity, and re-installs stop/target at the residual size. Evidence that
   * does not match a registered protective fill is left to reconciliation
   * instead of being guessed as an external reduction.
   */
  private async reducePartial(
    position: OpenPosition,
    state: PaperState,
    quote: MarketQuote | undefined,
    sizeDecimals: number,
    exchangeSize: number,
  ): Promise<PaperResult> {
    const intentId = this.intentIdFor(position.tradeId);
    const tolerance = quantityTolerance(sizeDecimals);
    const reduction = position.quantity - Math.abs(exchangeSize);
    if (!(reduction > tolerance)) {
      await this.requireReconciliation(intentId, "partial_reduction_below_quantum", true);
      throw new Error(
        "Exchange position is smaller than the journal position by less than one quantity step; "
        + "manual reconciliation is required",
      );
    }
    const protectiveIds = position.protectiveClientOrderIds;
    if (!protectiveIds) {
      await this.requireReconciliation(intentId, "journal_position_has_no_protection", true);
      throw new Error("Open exchange position has no registered protective orders");
    }
    const fills = await this.exchange.protectiveFills(
      position.market, position.openedAt, protectiveIds,
    );
    if (!fills.length) {
      await this.requireReconciliation(intentId, "partial_reduction_without_protective_fill", true);
      throw new Error(
        "Exchange position was partially reduced outside the registered protections; "
        + "manual reconciliation is required",
      );
    }
    const quantity = fills.reduce((total, fill) => total + Number(fill.sz), 0);
    const notional = fills.reduce((total, fill) => total + Number(fill.px) * Number(fill.sz), 0);
    const fee = fills.reduce((total, fill) => total + Number(fill.fee), 0);
    const gross = fills.reduce((total, fill) => total + Number(fill.closedPnl), 0);
    const closeTime = Math.max(...fills.map((fill) => fill.time));
    if (![quantity, notional, fee, gross, closeTime].every(Number.isFinite)
      || quantity <= 0 || !Number.isSafeInteger(closeTime) || closeTime <= position.openedAt
      || Math.abs(quantity - reduction) > tolerance) {
      await this.requireReconciliation(intentId, "partial_protective_fill_mismatch", true);
      throw new Error("Protective-order fills do not reconcile with the reduced exchange position");
    }

    let fundingCharges: { timestamp: number; amount: number }[] = [];
    let fundingUnavailable = false;
    try {
      fundingCharges = await this.exchange.fundingCharges(
        position.market, position.fundingSettledThrough ?? position.openedAt, closeTime,
      );
    } catch (error) {
      fundingUnavailable = true;
      this.logger.error(JSON.stringify({
        event: "funding_evidence_unavailable",
        tradeId: position.tradeId,
        message: error instanceof Error ? error.message : String(error),
      }));
    }
    const funding = fundingCharges.reduce((total, charge) => total + charge.amount, 0);
    if (!Number.isFinite(funding)) {
      await this.requireReconciliation(intentId, "partial_funding_invalid", true);
      throw new Error("Funding evidence for the partial exit is invalid");
    }

    const [stopCloid, targetCloid] = protectiveIds;
    const reason: CloseReason = fills.some((fill) => fill.cloid === stopCloid)
      ? "STOP"
      : fills.some((fill) => fill.cloid === targetCloid) ? "TARGET" : "EXTERNAL";
    const attributedEntryFee = position.entryFee * (quantity / position.quantity);
    const residualQuantity = position.quantity - quantity;
    const generation = (position.protectionGeneration ?? 0) + 1;
    const residualIds = [
      clientOrderId(`${position.tradeId}:r${generation}:stop`),
      clientOrderId(`${position.tradeId}:r${generation}:target`),
    ] as [`0x${string}`, `0x${string}`];
    const residual: OpenPosition = {
      ...position,
      quantity: residualQuantity,
      entryFee: position.entryFee - attributedEntryFee,
      protectiveClientOrderIds: residualIds,
      protectionGeneration: generation,
      fundingSettledThrough: closeTime,
      protectionEvaluatedThrough: closeTime,
    };
    const exitQuote = quote ?? this.derivedExitQuote(position, notional / quantity, closeTime);
    const exitCandle = await this.exitCandleAt(closeTime);
    const event = this.reduceEvent(position, state.balance, {
      timestamp: closeTime,
      quantity,
      price: notional / quantity,
      fee,
      realizedPnl: gross,
      funding,
      fundingCharges,
    }, exitQuote, reason, exitCandle, residual, {
      fundingUnavailable,
      quoteSource: quote ? "observed" : "fill_derived",
      exitPriceSource: this.exitPriceSource(fills),
      candleUnavailable: this.market !== undefined && exitCandle === null,
      fillIds: [...new Set(fills.map((fill) => fill.tid)
        .filter((id): id is number => Number.isSafeInteger(id)))],
      fillClientOrderIds: [...new Set(fills.map((fill) => fill.cloid)
        .filter((id): id is `0x${string}` => id !== undefined))],
    });
    await this.appendEvent(event);
    this.runtime?.markDbWrite();
    if (fundingUnavailable) {
      this.logger.error(JSON.stringify({
        event: "partial_exit_recorded_without_funding_evidence", tradeId: position.tradeId,
      }));
    }

    try {
      await this.replaceProtection(position, residual, sizeDecimals);
    } catch (error) {
      await this.requireReconciliation(intentId, "residual_protection_failed", true);
      this.logger.error(JSON.stringify({
        event: "residual_protection_failed",
        tradeId: position.tradeId,
        message: error instanceof Error ? error.message : String(error),
      }));
      throw new Error(
        "Partial exit was recorded but the residual position could not be re-protected; "
        + "manual reconciliation is required",
        { cause: error },
      );
    }
    return { executed: true, event };
  }

  /**
   * The venue still holds exactly the journal quantity. Verify that both
   * protective orders are resting and restore them if the venue lost one
   * without a fill; an entry must never be authorized against a bare position.
   */
  private async holdVerifiedPosition(
    position: OpenPosition, sizeDecimals: number,
  ): Promise<PaperResult> {
    const protectiveIds = position.protectiveClientOrderIds;
    if (!protectiveIds) {
      await this.requireReconciliation(
        this.intentIdFor(position.tradeId), "journal_position_has_no_protection", true,
      );
      throw new Error("Open exchange position has no registered protective orders");
    }
    const open = await this.exchange.openOrders(position.market);
    const resting = new Set(open.map((order) => order.clientOrderId));
    if (protectiveIds.every((id) => resting.has(id))) {
      return { executed: false, reason: "exchange_position_open" };
    }
    try {
      const stale = protectiveIds.filter((id) => resting.has(id));
      if (stale.length) await this.exchange.cancelByClientOrderIds(position.market, stale);
      const protection = await this.exchange.placeProtection(
        position.market, position.direction, position.quantity, position.stop, position.target,
        sizeDecimals, position.tradeId, protectiveIds,
      );
      if (protection.clientOrderIds.some((id, index) => id !== protectiveIds[index])) {
        throw new Error("Exchange returned unexpected protective order identifiers");
      }
    } catch (error) {
      await this.requireReconciliation(
        this.intentIdFor(position.tradeId), "protection_restore_failed", true,
      );
      throw new Error(
        "Open exchange position is missing a protective order and it could not be restored",
        { cause: error },
      );
    }
    this.logger.warn(JSON.stringify({ event: "protection_restored", tradeId: position.tradeId }));
    return { executed: false, reason: "protection_restored" };
  }

  private async replaceProtection(
    previous: OpenPosition, residual: OpenPosition, sizeDecimals: number,
  ): Promise<void> {
    const residualIds = residual.protectiveClientOrderIds;
    if (!residualIds) throw new Error("Residual position has no protective order ids");
    const open = await this.exchange.openOrders(residual.market);
    const resting = new Set(open.map((order) => order.clientOrderId));
    const stale = (previous.protectiveClientOrderIds ?? []).filter((id) => resting.has(id));
    if (stale.length) await this.exchange.cancelByClientOrderIds(residual.market, stale);
    if (residualIds.every((id) => resting.has(id))) return;
    const protection = await this.exchange.placeProtection(
      residual.market, residual.direction, residual.quantity, residual.stop, residual.target,
      sizeDecimals, residual.tradeId, residualIds,
    );
    if (protection.clientOrderIds.some((id, index) => id !== residualIds[index])) {
      throw new Error("Exchange returned unexpected residual protective order identifiers");
    }
  }

  private reduceEvent(
    position: OpenPosition,
    balance: number,
    fill: {
      timestamp: number; quantity: number; price: number; fee: number;
      realizedPnl: number; funding: number;
      fundingCharges: { timestamp: number; amount: number }[];
    },
    quote: MarketQuote,
    reason: CloseReason,
    exitCandle: MarketCandle | null,
    residual: OpenPosition,
    provenance: {
      fundingUnavailable?: boolean;
      quoteSource?: "observed" | "fill_derived";
      exitPriceSource?: "venue_fill" | "trade_ohlc" | "unknown";
      candleUnavailable?: boolean;
      fillIds?: number[];
      fillClientOrderIds?: string[];
    } = {},
  ): JournalEvent {
    if (![fill.timestamp, fill.quantity, fill.price, fill.fee, fill.realizedPnl, fill.funding]
      .every(Number.isFinite) ||
      !Number.isSafeInteger(fill.timestamp) || fill.timestamp <= 0 ||
      fill.quantity <= 0 || fill.price <= 0 || fill.fee < 0 || !(fill.quantity < position.quantity)) {
      throw new Error("Invalid Hyperliquid partial-exit fills");
    }
    const observedExit = position.direction === "LONG" ? quote.bid : quote.ask;
    const attributedEntryFee = position.entryFee * (fill.quantity / position.quantity);
    const realizedPnl = fill.realizedPnl - attributedEntryFee - fill.fee - fill.funding;
    const fillIds = [...(provenance.fillIds ?? [])].sort((left, right) => left - right);
    return {
      botName: this.config.getOrThrow<string>("BOT_NAME"),
      network: this.config.getOrThrow<"mainnet" | "testnet">("HYPERLIQUID_NETWORK"),
      mode: this.mode(),
      eventId: fillIds.length
        ? `${position.tradeId}:REDUCE:${fillIds.join("-")}`
        : `${position.tradeId}:REDUCE:${fill.timestamp}:${fill.quantity}`,
      tradeId: position.tradeId,
      type: "REDUCE",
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
      fundingUnavailable: provenance.fundingUnavailable ?? false,
      quoteSource: provenance.quoteSource ?? "observed",
      exitPriceSource: provenance.exitPriceSource ?? "unknown",
      candleUnavailable: provenance.candleUnavailable ?? false,
      fillIds: provenance.fillIds ?? [],
      fillClientOrderIds: provenance.fillClientOrderIds ?? [],
      exitCandle,
      balance: balance + fill.realizedPnl - fill.fee - fill.funding,
      stop: position.stop,
      target: position.target,
      indicators: position.signal.indicators,
      reason,
      realizedPnl,
      position: residual,
    };
  }

  async replay(): Promise<PaperState> {
    return this.ledger ? this.ledger.replay() : replayJournal(this.journal, this.config);
  }

  private async acquireOwnership(now: number, action: string): Promise<number | null | undefined> {
    if (!this.ownership) return undefined;
    try {
      const epoch = await this.ownership.assertOwned(now);
      this.runtime?.setOwnership(epoch, false);
      return epoch;
    } catch (error) {
      this.runtime?.setOwnership(this.ownership.currentEpoch, true);
      if (error instanceof OwnershipLostError) {
        this.logger.error(JSON.stringify({ event: "ownership_lost", action, message: error.message }));
        return null;
      }
      throw error;
    }
  }

  private async transitionIntent(
    intentId: string | null,
    from: Parameters<ExecutionIntentService["transition"]>[1],
    to: Parameters<ExecutionIntentService["transition"]>[2],
    patch: Parameters<ExecutionIntentService["transition"]>[3] = {},
  ): Promise<void> {
    if (!this.intents || !intentId) return;
    await this.intents.transition(intentId, from, to, patch);
    this.runtime?.markDbWrite();
  }

  private async requireReconciliation(
    intentId: string | null, detail: string, includeProtected = false,
  ): Promise<void> {
    if (!this.intents || !intentId) return;
    const from = includeProtected
      ? ["PREPARED", "SUBMISSION_UNKNOWN", "ENTRY_FILLED", "PROTECTION_PENDING", "PROTECTED",
        "FLAT_PENDING_ACCOUNTING", "RECONCILIATION_REQUIRED"] as const
      : ["PREPARED", "SUBMISSION_UNKNOWN", "ENTRY_FILLED", "PROTECTION_PENDING"] as const;
    try {
      await this.intents.transition(intentId, from, "RECONCILIATION_REQUIRED", { lastError: detail });
    } catch {
      // Already reconciled by another path; the alert below still fires.
    }
    this.logger.error(JSON.stringify({ event: "reconciliation_required", detail }));
  }

  private intentIdFor(tradeId: string): string | null {
    return this.intents ? this.intents.intentId(tradeId) : null;
  }

  /**
   * Resolves a lost IOC acknowledgement by client order id. It never retries the
   * order: either the venue proves the fill exists, or the intent stays
   * SUBMISSION_UNKNOWN and entries are blocked.
   */
  private async observeAmbiguousEntry(
    intentId: string | null,
    signal: StrategySignal,
    plan: EntryPlan,
    entryClientOrderId: `0x${string}`,
    sizeDecimals: number,
    startTime: number,
    cause: unknown,
  ): Promise<Awaited<ReturnType<ExecutionVenue["executeIoc"]>> | null> {
    const detail = cause instanceof Error ? cause.message : String(cause);
    if (!this.intents || !intentId) throw cause;
    try {
      const fill = await this.exchange.findOrderFills(entryClientOrderId, startTime);
      if (!fill) {
        await this.transitionIntent(intentId, ["PREPARED", "SUBMISSION_UNKNOWN"], "SUBMISSION_UNKNOWN", {
          attempts: 1, lastError: `acknowledgement_lost: ${detail}`,
        });
        this.logger.error(JSON.stringify({
          event: "entry_submission_unknown", tradeId: signal.id, message: detail,
        }));
        return null;
      }
      const tolerance = quantityTolerance(sizeDecimals);
      if (fill.quantity <= 0 || fill.quantity > plan.quantity + tolerance
        || !Number.isFinite(fill.price) || fill.price <= 0) {
        await this.requireReconciliation(intentId, "ambiguous_fill_out_of_bounds");
        return null;
      }
      await this.transitionIntent(intentId, ["PREPARED", "SUBMISSION_UNKNOWN"], "ENTRY_FILLED", {
        exchangeOrderId: fill.orderIds[0] ?? null,
        filledQuantity: fill.quantity,
        filledPrice: fill.price,
        filledFee: fill.fee,
      });
      return {
        orderId: fill.orderIds[0] ?? 0,
        price: fill.price,
        quantity: fill.quantity,
        fee: fill.fee,
        realizedPnl: fill.realizedPnl,
        clientOrderId: entryClientOrderId,
      };
    } catch (lookupError) {
      await this.transitionIntent(intentId, ["PREPARED", "SUBMISSION_UNKNOWN"], "SUBMISSION_UNKNOWN", {
        attempts: 1,
        lastError: `ambiguity_unresolved: ${lookupError instanceof Error ? lookupError.message : String(lookupError)}`,
      }).catch(() => undefined);
      this.logger.error(JSON.stringify({
        event: "entry_submission_unknown",
        tradeId: signal.id,
        message: detail,
        lookup: lookupError instanceof Error ? lookupError.message : String(lookupError),
      }));
      return null;
    }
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

  private derivedExitQuote(position: OpenPosition, price: number, timestamp: number): MarketQuote {
    return {
      market: position.market, timestamp, bid: price, ask: price, bidSize: 0, askSize: 0,
    };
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
      quoteSource: "observed",
      candleUnavailable: this.market !== undefined && context === undefined,
      context: context ? {
        trendCandles: [...context.trend.slice(-10)],
        entryCandles: [...context.signal.slice(-20)],
      } : undefined,
      position,
    };
  }

  private async recoverUnjournaledEntry(
    intentId: string | null,
    position: OpenPosition, quote: MarketQuote, sizeDecimals: number, now: number, cause: unknown,
  ): Promise<never> {
    try {
      const exchangeSize = await this.exchange.positionSize(position.market);
      const expectedSize = position.quantity * (position.direction === "LONG" ? 1 : -1);
      if (Math.abs(exchangeSize - expectedSize) > quantityTolerance(sizeDecimals)) {
        throw new Error("Exchange position does not match the IOC fill; refusing to reduce an unverified position");
      }
      await this.emergencyClose(position, quote, sizeDecimals, now);
    } catch (recoveryError) {
      await this.requireReconciliation(intentId, "unjournaled_entry_close_failed");
      throw new AggregateError(
        [cause, recoveryError],
        "Entry fill reconciliation failed and the emergency close could not be verified",
      );
    }
    await this.transitionIntent(intentId, ["ENTRY_FILLED", "PROTECTION_PENDING", "PROTECTED"],
      "FLAT_PENDING_ACCOUNTING").catch(() => undefined);
    await this.transitionIntent(intentId, ["FLAT_PENDING_ACCOUNTING"], "CLOSED").catch(() => undefined);
    throw new Error("Entry was emergency-closed because its exchange fills could not be reconciled", { cause });
  }

  private async cancelAndRecoverUnjournaledEntry(
    intentId: string | null,
    position: OpenPosition, quote: MarketQuote, sizeDecimals: number, now: number, cause: unknown,
  ): Promise<never> {
    try {
      await this.exchange.cancelByClientOrderIds(
        position.market, position.protectiveClientOrderIds ?? [],
      );
    } catch (cancelError) {
      this.logger.error(`Unable to cancel protections for ${position.tradeId}: ${String(cancelError)}`);
    }
    return this.recoverUnjournaledEntry(intentId, position, quote, sizeDecimals, now, cause);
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
    if (fill.quantity <= 0 || !quantitiesMatch(fill.quantity, position.quantity, sizeDecimals)) {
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
    reason: CloseReason,
    exitCandle: MarketCandle | null = null,
    provenance: {
      fundingUnavailable?: boolean;
      quoteSource?: "observed" | "fill_derived";
      exitPriceSource?: "venue_fill" | "trade_ohlc" | "unknown";
      candleUnavailable?: boolean;
      fillIds?: number[];
      fillClientOrderIds?: string[];
    } = {},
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
      fundingUnavailable: provenance.fundingUnavailable ?? false,
      quoteSource: provenance.quoteSource ?? "observed",
      exitPriceSource: provenance.exitPriceSource ?? "unknown",
      candleUnavailable: provenance.candleUnavailable ?? false,
      fillIds: provenance.fillIds ?? [],
      fillClientOrderIds: provenance.fillClientOrderIds ?? [],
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

  /** Idempotent append: an identical existing event is success, a conflict is a fault. */
  private async appendEvent(event: JournalEvent): Promise<void> {
    const journal = this.journal as JournalService & {
      appendIdempotent?: (value: JournalEvent) => Promise<void>;
    };
    if (typeof journal.appendIdempotent === "function") {
      await journal.appendIdempotent(event);
      return;
    }
    await this.journal.append(event);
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
