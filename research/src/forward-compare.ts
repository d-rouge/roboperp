import type { Direction } from "./types.js";

interface JournalEventLike {
  type?: string;
  tradeId?: string;
  direction?: Direction;
  timestamp?: number;
  price?: number;
  quantity?: number;
  fee?: number;
  funding?: number;
  realizedPnl?: number | null;
  reason?: string;
}

export interface ForwardTrade {
  tradeId: string;
  direction: Direction;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  fee: number;
  funding: number;
  netPnl: number;
  reason: string;
}

export interface ForwardComparison {
  matched: number;
  unmatchedPaper: string[];
  unmatchedExchange: string[];
  paperNetPnl: number;
  exchangeNetPnl: number;
  pnlDeltaUsd: number;
  feeDeltaUsd: number;
  fundingDeltaUsd: number;
  meanEntryShortfallBps: number | null;
  meanExitShortfallBps: number | null;
  executionShortfallUsd: number;
  directionMismatches: string[];
  notes: string[];
}

function sign(direction: Direction): number {
  return direction === "LONG" ? 1 : -1;
}

/**
 * Converts exported execution journal events into comparable trade summaries.
 * Malformed pairs are skipped rather than guessed; callers should compare the
 * exported trade ids and keep the journal as the source of truth.
 */
export function tradesFromJournal(events: readonly JournalEventLike[]): ForwardTrade[] {
  const opens = new Map<string, JournalEventLike>();
  const partials = new Map<string, { fee: number; funding: number; netPnl: number }>();
  const trades: ForwardTrade[] = [];
  for (const event of events) {
    if (!event.tradeId) continue;
    if (event.type === "OPEN") {
      opens.set(event.tradeId, event);
      partials.delete(event.tradeId);
      continue;
    }
    if (event.type === "REDUCE") {
      // A partial exit keeps the trade open; its realized P&L and fees belong
      // to the same trade summary as the final close.
      if (!opens.has(event.tradeId)) continue;
      const partial = partials.get(event.tradeId) ?? { fee: 0, funding: 0, netPnl: 0 };
      partial.fee += event.fee ?? 0;
      partial.funding += event.funding ?? 0;
      partial.netPnl += event.realizedPnl ?? 0;
      partials.set(event.tradeId, partial);
      continue;
    }
    if (event.type !== "CLOSE") continue;
    const open = opens.get(event.tradeId);
    if (!open || open.direction !== event.direction
      || typeof open.timestamp !== "number" || typeof event.timestamp !== "number"
      || typeof open.price !== "number" || typeof event.price !== "number"
      || typeof open.quantity !== "number" || open.quantity <= 0) continue;
    const partial = partials.get(event.tradeId);
    trades.push({
      tradeId: event.tradeId,
      direction: open.direction as Direction,
      entryTime: open.timestamp,
      exitTime: event.timestamp,
      entryPrice: open.price,
      exitPrice: event.price,
      quantity: open.quantity,
      fee: (open.fee ?? 0) + (partial?.fee ?? 0) + (event.fee ?? 0),
      funding: (partial?.funding ?? 0) + (event.funding ?? 0),
      netPnl: (partial?.netPnl ?? 0) + (event.realizedPnl ?? 0),
      reason: event.reason ?? "EXTERNAL",
    });
    opens.delete(event.tradeId);
    partials.delete(event.tradeId);
  }
  return trades.sort((left, right) => left.entryTime - right.entryTime);
}

/**
 * Compares paper decisions with real testnet execution by trade id.
 *
 * Positive entry shortfall means the paper fill was worse than live for that
 * direction. This is an operational comparison, not evidence of an edge.
 */
export function compareForward(
  paper: readonly ForwardTrade[],
  exchange: readonly ForwardTrade[],
): ForwardComparison {
  const paperById = new Map(paper.map((trade) => [trade.tradeId, trade]));
  const exchangeById = new Map(exchange.map((trade) => [trade.tradeId, trade]));
  const unmatchedPaper = paper.filter((trade) => !exchangeById.has(trade.tradeId))
    .map((trade) => trade.tradeId);
  const unmatchedExchange = exchange.filter((trade) => !paperById.has(trade.tradeId))
    .map((trade) => trade.tradeId);
  const directionMismatches: string[] = [];
  const entryBps: number[] = [];
  const exitBps: number[] = [];
  let executionShortfallUsd = 0;
  let feeDeltaUsd = 0;
  let fundingDeltaUsd = 0;
  let matched = 0;
  for (const paperTrade of paper) {
    const live = exchangeById.get(paperTrade.tradeId);
    if (!live) continue;
    matched += 1;
    if (live.direction !== paperTrade.direction) {
      directionMismatches.push(paperTrade.tradeId);
      continue;
    }
    const direction = sign(paperTrade.direction);
    entryBps.push((paperTrade.entryPrice - live.entryPrice) * direction
      / live.entryPrice * 10_000);
    exitBps.push((live.exitPrice - paperTrade.exitPrice) * direction
      / live.exitPrice * 10_000);
    executionShortfallUsd += Math.abs(paperTrade.entryPrice - live.entryPrice)
      * Math.min(paperTrade.quantity, live.quantity);
    feeDeltaUsd += live.fee - paperTrade.fee;
    fundingDeltaUsd += live.funding - paperTrade.funding;
  }
  const average = (values: number[]): number | null => values.length
    ? values.reduce((total, value) => total + value, 0) / values.length : null;
  const paperNetPnl = paper.reduce((total, trade) => total + trade.netPnl, 0);
  const exchangeNetPnl = exchange.reduce((total, trade) => total + trade.netPnl, 0);
  return {
    matched,
    unmatchedPaper,
    unmatchedExchange,
    paperNetPnl,
    exchangeNetPnl,
    pnlDeltaUsd: exchangeNetPnl - paperNetPnl,
    feeDeltaUsd,
    fundingDeltaUsd,
    meanEntryShortfallBps: average(entryBps),
    meanExitShortfallBps: average(exitBps),
    executionShortfallUsd,
    directionMismatches,
    notes: [
      "Testnet liquidity and matching differ from mainnet; this comparison is operational only.",
      "Unmatched trades are listed explicitly and are not silently dropped.",
    ],
  };
}
