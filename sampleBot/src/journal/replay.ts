import type { ConfigService } from "@nestjs/config";
import type { PaperState } from "../risk/risk.types.js";
import type { ExecutionMode } from "../execution/execution-venue.js";
import type { JournalEvent } from "./journal.types.js";

export interface JournalReader {
  list(
    botName: string,
    network: "mainnet" | "testnet",
    mode?: ExecutionMode,
  ): Promise<JournalEvent[]>;
}

/** Immutable allocation epoch used as a balance anchor during replay. */
export interface ReplayAllocationEpoch {
  effectiveFrom: number;
  startingBalanceUsd: number;
}

function equal(left: number, right: number): boolean {
  return Number.isFinite(left) && Number.isFinite(right)
    && Math.abs(left - right) < 1e-6;
}

/** Entry fee attributed to the closed part of a position, pro rata. */
function closedEntryFee(
  position: NonNullable<PaperState["position"]>,
  quantity: number,
): number {
  return position.entryFee * (quantity / position.quantity);
}

/**
 * Authoritative, pure replay of the execution journal.
 *
 * The execution path and the safety/reconciliation path both use it, so
 * accounting consistency and the "unknown journal state is never guessed" rule
 * live in exactly one place.
 */
export async function replayJournal(
  reader: JournalReader,
  config: Pick<ConfigService, "getOrThrow">,
  allocations: readonly ReplayAllocationEpoch[] = [],
  now = Date.now(),
): Promise<PaperState> {
  const events = await reader.list(
    config.getOrThrow<string>("BOT_NAME"),
    config.getOrThrow<"mainnet" | "testnet">("HYPERLIQUID_NETWORK"),
    config.getOrThrow<ExecutionMode>("EXECUTION_MODE"),
  );
  const epochs = [...allocations].sort((left, right) => left.effectiveFrom - right.effectiveFrom);
  const configured = config.getOrThrow<number>("PAPER_CAPITAL_USD");
  const initialEpoch = epochs[0]?.effectiveFrom === 0 ? epochs[0] : null;
  const state: PaperState = {
    balance: initialEpoch?.startingBalanceUsd ?? configured,
    position: null,
    openedAt: [],
    closedTrades: [],
    processedSignals: [],
    lastClosedAt: null,
    peakBalance: initialEpoch?.startingBalanceUsd ?? configured,
    capitalUsd: epochs.at(-1)?.startingBalanceUsd ?? configured,
  };
  let nextEpoch = initialEpoch ? 1 : 0;
  const applyDueEpochs = (time: number): void => {
    while (nextEpoch < epochs.length && epochs[nextEpoch].effectiveFrom <= time) {
      const epoch = epochs[nextEpoch];
      state.balance = epoch.startingBalanceUsd;
      state.capitalUsd = epoch.startingBalanceUsd;
      state.peakBalance = Math.max(state.peakBalance ?? state.balance, epoch.startingBalanceUsd);
      nextEpoch += 1;
    }
  };
  for (const event of events) {
    applyDueEpochs(event.timestamp);
    if (event.type === "OPEN") {
      if (state.position || !event.position || event.position.tradeId !== event.tradeId
        || event.reason !== "SIGNAL" || event.realizedPnl !== null
        || !equal(event.balance, state.balance - event.fee)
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
      state.peakBalance = Math.max(state.peakBalance ?? state.balance, state.balance);
      state.openedAt.push(event.timestamp);
      state.processedSignals.push(event.tradeId);
    } else if (event.type === "REDUCE") {
      const position = state.position;
      const residual = event.position;
      if (!position || !residual || event.tradeId !== position.tradeId
        || residual.tradeId !== position.tradeId
        || event.market !== position.market || event.direction !== position.direction
        || event.stop !== position.stop || event.target !== position.target
        || residual.market !== position.market || residual.direction !== position.direction
        || residual.entryPrice !== position.entryPrice
        || residual.stop !== position.stop || residual.target !== position.target
        || event.signalCandleTime !== position.signal.candle.openTime
        || !(event.quantity > 0) || !(event.quantity < position.quantity)
        || !["STOP", "TARGET", "EXTERNAL", "LIQUIDATION"].includes(event.reason)) {
        throw new Error(`Inconsistent execution journal on reduce event ${event.eventId}`);
      }
      const residualQuantity = position.quantity - event.quantity;
      if (!equal(residual.quantity, residualQuantity)
        || !equal(residual.entryFee, position.entryFee - closedEntryFee(position, event.quantity))
        || event.timestamp <= position.openedAt) {
        throw new Error(`Inconsistent residual position on reduce event ${event.eventId}`);
      }
      const gross = (event.price - position.entryPrice) * event.quantity
        * (position.direction === "LONG" ? 1 : -1);
      const funding = event.funding ?? 0;
      const entryFee = closedEntryFee(position, event.quantity);
      if (event.realizedPnl === null
        || !equal(event.realizedPnl, gross - entryFee - event.fee - funding)
        || !equal(event.balance, state.balance + gross - event.fee - funding)) {
        throw new Error(`Inconsistent realized P&L for reduce event ${event.eventId}`);
      }
      state.position = residual;
      state.balance = event.balance;
      state.peakBalance = Math.max(state.peakBalance ?? state.balance, state.balance);
      state.closedTrades.push({ timestamp: event.timestamp, pnl: event.realizedPnl });
    } else if (event.type === "CLOSE") {
      const position = state.position;
      if (!position || event.tradeId !== position.tradeId
        || event.position !== null || event.timestamp <= position.openedAt
        || event.quantity !== position.quantity
        || event.market !== position.market || event.direction !== position.direction
        || event.stop !== position.stop || event.target !== position.target
        || event.signalCandleTime !== position.signal.candle.openTime
        || !["STOP", "TARGET", "EMERGENCY", "EXTERNAL", "LIQUIDATION"].includes(event.reason)) {
        throw new Error(`Inconsistent execution journal on close event ${event.eventId}`);
      }
      const gross = (event.price - position.entryPrice) * position.quantity
        * (position.direction === "LONG" ? 1 : -1);
      const funding = event.funding ?? 0;
      if (event.realizedPnl === null
        || !equal(event.realizedPnl, gross - position.entryFee - event.fee - funding)
        || !equal(event.balance, state.balance + gross - event.fee - funding)) {
        throw new Error(`Inconsistent realized P&L for event ${event.eventId}`);
      }
      state.position = null;
      state.balance = event.balance;
      state.peakBalance = Math.max(state.peakBalance ?? state.balance, state.balance);
      state.closedTrades.push({ timestamp: event.timestamp, pnl: event.realizedPnl });
      state.lastClosedAt = event.timestamp;
    } else {
      throw new Error("Unknown event type in execution journal");
    }
  }
  // A deposit/withdrawal may be newer than the last trade; reflect it now.
  applyDueEpochs(now);
  state.capitalUsd = epochs.at(-1)?.startingBalanceUsd ?? state.capitalUsd;
  return state;
}
