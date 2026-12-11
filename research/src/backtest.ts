import { EmaAtrPullback } from "../../strategies/dist/index.js";
import { aggregate15m, datasetHash, fundingBetween, nearestBook, validateDataset } from "./dataset.js";
import { metricsFor } from "./metrics.js";
import type {
  BacktestConfig, BacktestReport, BacktestTrade, BookSnapshot, Candle, Direction,
  MissedSignal, ResearchDataset, StrategyLike, TradeFill,
} from "./types.js";

const CANDLE_MS = 300_000;

export interface BacktestOptions {
  strategy?: StrategyLike;
  usedForTuning?: boolean;
  codeVersion?: string;
  generatedAt?: string;
}

function quantize(value: number, decimals: number): number {
  const scale = 10 ** decimals;
  return Math.floor(value * scale + 1e-9) / scale;
}

function candlePrice(candle: Candle, basis: "mark" | "trade", field: "open" | "high" | "low" | "close"): number {
  if (basis === "mark") {
    const mark = field === "open" ? candle.markOpen
      : field === "high" ? candle.markHigh
        : field === "low" ? candle.markLow : candle.markClose;
    if (mark !== undefined) return mark;
  }
  return candle[field];
}

function markAt(candles: readonly Candle[], time: number): { price: number; mark: boolean } | null {
  let last: Candle | null = null;
  for (const candle of candles) {
    if (candle.openTime > time) break;
    last = candle;
  }
  if (!last) return null;
  if (time <= last.closeTime && last.markClose !== undefined) {
    return { price: last.markClose, mark: true };
  }
  return { price: last.close, mark: last.markClose !== undefined };
}

function fillFromBook(
  book: BookSnapshot,
  direction: Direction,
  requested: number,
): TradeFill {
  const levels = direction === "LONG" ? book.ask : book.bid;
  let remaining = requested;
  let notional = 0;
  let filled = 0;
  for (const level of levels) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, level.sz);
    notional += take * level.px;
    filled += take;
    remaining -= take;
  }
  if (filled <= 0) return { price: 0, quantity: 0, complete: false, source: "book" };
  return {
    price: notional / filled,
    quantity: filled,
    complete: remaining <= 1e-12,
    source: "book",
  };
}

function missingInRange(dataset: ResearchDataset, from: number, to: number): boolean {
  return dataset.missingBars.some((bar) => bar.openTime >= from && bar.openTime < to);
}

/**
 * Deterministic, event-by-event backtest.
 *
 * Look-ahead rules: a signal is computed only from candles closed at or before
 * the decision time; the entry is the first book observation after the signal
 * plus latency, otherwise the next candle open. The entry candle is managed
 * with stop-first conservatism because OHLC cannot establish intrabar order.
 */
export function runBacktest(
  dataset: ResearchDataset,
  config: BacktestConfig,
  options: BacktestOptions = {},
): BacktestReport {
  const errors = validateDataset(dataset);
  if (errors.length) throw new Error(`Invalid research dataset: ${errors.join("; ")}`);
  if (!(config.latencyMs >= 0 && config.latencyMs < CANDLE_MS)) {
    throw new Error("Latency must be nonnegative and below one 5m candle");
  }
  if (!(config.sizeDecimals >= 0 && config.sizeDecimals <= 8 && Number.isInteger(config.sizeDecimals))) {
    throw new Error("sizeDecimals must be an integer between 0 and 8");
  }
  const candles = dataset.candles5m;
  const trend = aggregate15m(candles);
  const strategy = options.strategy ?? {
    analyze: (trendWindow: readonly Candle[], signalWindow: readonly Candle[], now: number) =>
      new EmaAtrPullback({
        fastPeriod: config.parameters.fastPeriod,
        slowPeriod: config.parameters.slowPeriod,
        signalPeriod: config.parameters.signalPeriod,
        atrPeriod: config.parameters.atrPeriod,
      }, dataset.meta.market).analyze(trendWindow, signalWindow, now),
  };

  const trades: BacktestTrade[] = [];
  const missed: MissedSignal[] = [];
  const feeRate = config.feeBps / 10_000;
  const slippage = config.slippageBps / 10_000;
  let equity = config.initialCapitalUsd;
  let cooldownUntil = 0;
  let position: {
    direction: Direction;
    quantity: number;
    entryPrice: number;
    entryFee: number;
    stop: number;
    target: number;
    entryTime: number;
    entryIndex: number;
    signal: NonNullable<ReturnType<StrategyLike["analyze"]>["signal"]>;
    decisionPrice: number;
    entrySource: TradeFill["source"];
    entryCandleAmbiguity: boolean;
    fundingIncomplete: boolean;
    riskUsd: number;
  } | null = null;
  const entriesByDay = new Map<string, number>();

  for (let index = 0; index < candles.length; index++) {
    const candle = candles[index];
    const day = new Date(candle.closeTime).toISOString().slice(0, 10);

    if (position && index >= position.entryIndex) {
      const basis = config.stopBasis;
      const open = candlePrice(candle, basis, "open");
      const high = candlePrice(candle, basis, "high");
      const low = candlePrice(candle, basis, "low");
      const usedTrade = basis === "mark" && candle.markLow === undefined;
      const exitBasis = usedTrade ? "trade" : basis;
      const long = position.direction === "LONG";
      const stopHit = long ? low <= position.stop : high >= position.stop;
      const targetHit = long ? high >= position.target : low <= position.target;
      const exit = stopHit ? "STOP" : targetHit ? "TARGET" : null;
      if (exit) {
        const reference = exit === "STOP"
          ? (long ? Math.min(open, position.stop) : Math.max(open, position.stop))
          : (long ? Math.max(open, position.target) : Math.min(open, position.target));
        const exitPrice = reference * (long ? 1 - slippage : 1 + slippage);
        const exitFee = exitPrice * position.quantity * feeRate;
        const fundingPoints = fundingBetween(dataset.funding, position.entryTime, candle.closeTime);
        let funding = 0;
        let fundingIncomplete = position.fundingIncomplete;
        for (const point of fundingPoints) {
          const mark = markAt(candles, point.time);
          if (!mark) {
            fundingIncomplete = true;
            continue;
          }
          if (!mark.mark) fundingIncomplete = true;
          funding += position.quantity * mark.price * point.rate * (long ? 1 : -1);
        }
        const gross = (exitPrice - position.entryPrice) * position.quantity * (long ? 1 : -1);
        const net = gross - position.entryFee - exitFee - funding;
        trades.push({
          tradeId: position.signal.id,
          direction: position.direction,
          signalTime: position.signal.candle.closeTime,
          decisionPrice: position.decisionPrice,
          entryTime: position.entryTime,
          exitTime: candle.closeTime,
          entryPrice: position.entryPrice,
          exitPrice,
          quantity: position.quantity,
          fee: position.entryFee + exitFee,
          funding,
          grossPnl: gross,
          netPnl: net,
          rMultiple: position.riskUsd > 0 ? net / position.riskUsd : 0,
          reason: exit,
          entrySource: position.entrySource,
          stopBasis: exitBasis,
          entryCandleAmbiguity: position.entryCandleAmbiguity,
          fundingIncomplete,
          executionShortfallUsd: Math.abs(position.entryPrice - position.decisionPrice)
            * position.quantity,
        });
        equity += net;
        cooldownUntil = candle.closeTime + config.cooldownCandles * CANDLE_MS;
        position = null;
      }
    }

    const latest = candles[index];
    const trendWindow = trend
      .filter((entry) => entry.closeTime <= latest.closeTime)
      .slice(-config.parameters.trendBars);
    const signalWindow = candles
      .slice(Math.max(0, index - config.parameters.entryBars + 1), index + 1);
    if (trendWindow.length < config.parameters.trendBars
      || signalWindow.length < config.parameters.entryBars) {
      continue;
    }
    const decisionTime = latest.closeTime + config.latencyMs;
    const analysis = strategy.analyze(trendWindow, signalWindow, decisionTime);
    if (!analysis.signal) continue;
    const signal = analysis.signal;
    if (position) {
      missed.push({
        signalId: signal.id, time: latest.closeTime, direction: signal.direction,
        reason: "position_open",
      });
      continue;
    }
    if (latest.closeTime < cooldownUntil) {
      missed.push({
        signalId: signal.id, time: latest.closeTime, direction: signal.direction,
        reason: "cooldown",
      });
      continue;
    }
    const entries = entriesByDay.get(day) ?? 0;
    if (entries >= config.maxTradesPerDay) {
      missed.push({
        signalId: signal.id, time: latest.closeTime, direction: signal.direction,
        reason: "daily_trade_limit",
      });
      continue;
    }
    const next = candles[index + 1];
    if (!next) {
      missed.push({
        signalId: signal.id, time: latest.closeTime, direction: signal.direction,
        reason: "no_next_candle",
      });
      continue;
    }
    if (missingInRange(dataset, trendWindow[0].openTime, next.closeTime)) {
      missed.push({
        signalId: signal.id, time: latest.closeTime, direction: signal.direction,
        reason: "missing_bar",
      });
      continue;
    }

    const long = signal.direction === "LONG";
    const reference = next.open;
    const distance = signal.indicators.atr * config.stopAtrMultiplier;
    if (!(distance > 0) || !Number.isFinite(reference) || reference <= 0) continue;
    const stop = reference + (long ? -distance : distance);
    const target = reference + (long ? distance : -distance) * config.targetRMultiplier;
    const stopExit = stop * (long ? 1 - slippage : 1 + slippage);
    const riskPerUnit = Math.abs(reference - stopExit) + feeRate * (reference + stopExit);
    const riskBudget = equity * config.riskPerTrade;
    const maxByRisk = riskBudget / riskPerUnit;
    const maxByLeverage = equity * config.leverage / reference;
    const maxByNotional = config.maxNotionalUsd > 0
      ? config.maxNotionalUsd / reference : Number.POSITIVE_INFINITY;
    const requested = quantize(Math.min(maxByRisk, maxByLeverage, maxByNotional), config.sizeDecimals);
    if (!(requested > 0)) {
      missed.push({
        signalId: signal.id, time: latest.closeTime, direction: signal.direction,
        reason: "sizing_below_minimum",
      });
      continue;
    }
    const book = nearestBook(dataset.books, decisionTime, next.closeTime);
    const fill = book
      ? fillFromBook(book, signal.direction, requested)
      : {
        price: reference * (long ? 1 + slippage : 1 - slippage),
        quantity: requested,
        complete: true,
        source: "candle_open" as const,
      };
    if (!(fill.quantity > 0) || !Number.isFinite(fill.price) || fill.price <= 0) {
      missed.push({
        signalId: signal.id, time: latest.closeTime, direction: signal.direction,
        reason: "insufficient_book_depth",
      });
      continue;
    }
    const entryPrice = fill.price;
    const entryFee = entryPrice * fill.quantity * feeRate;
    const filledStop = entryPrice + (long ? -distance : distance);
    const filledTarget = entryPrice + (long ? distance : -distance) * config.targetRMultiplier;
    const riskUsd = fill.quantity * Math.abs(entryPrice - filledStop) + entryFee;
    position = {
      direction: signal.direction,
      quantity: fill.quantity,
      entryPrice,
      entryFee,
      stop: filledStop,
      target: filledTarget,
      entryTime: book?.time ?? next.openTime,
      entryIndex: index + 1,
      signal,
      decisionPrice: reference,
      entrySource: fill.source,
      entryCandleAmbiguity: true,
      fundingIncomplete: dataset.funding.length > 0
        && !candles.some((entry) => entry.markClose !== undefined),
      riskUsd,
    };
    entriesByDay.set(day, entries + 1);
  }

  if (position) {
    const last = candles.at(-1)!;
    const long = position.direction === "LONG";
    const exitPrice = last.close * (long ? 1 - slippage : 1 + slippage);
    const exitFee = exitPrice * position.quantity * feeRate;
    const gross = (exitPrice - position.entryPrice) * position.quantity * (long ? 1 : -1);
    let funding = 0;
    let fundingIncomplete = position.fundingIncomplete;
    for (const point of fundingBetween(dataset.funding, position.entryTime, last.closeTime)) {
      const mark = markAt(candles, point.time);
      if (!mark) {
        fundingIncomplete = true;
        continue;
      }
      if (!mark.mark) fundingIncomplete = true;
      funding += position.quantity * mark.price * point.rate * (long ? 1 : -1);
    }
    const net = gross - position.entryFee - exitFee - funding;
    trades.push({
      tradeId: position.signal.id,
      direction: position.direction,
      signalTime: position.signal.candle.closeTime,
      decisionPrice: position.decisionPrice,
      entryTime: position.entryTime,
      exitTime: last.closeTime,
      entryPrice: position.entryPrice,
      exitPrice,
      quantity: position.quantity,
      fee: position.entryFee + exitFee,
      funding,
      grossPnl: gross,
      netPnl: net,
      rMultiple: position.riskUsd > 0 ? net / position.riskUsd : 0,
      reason: "END_OF_DATA",
      entrySource: position.entrySource,
      stopBasis: config.stopBasis,
      entryCandleAmbiguity: position.entryCandleAmbiguity,
      fundingIncomplete,
      executionShortfallUsd: Math.abs(position.entryPrice - position.decisionPrice)
        * position.quantity,
    });
    equity += net;
  }

  const metrics = metricsFor(trades, missed, config.initialCapitalUsd, datasetHash(dataset));
  const approximations = [
    "The entry candle is managed with stop-first conservatism because OHLC cannot establish intrabar order.",
    "When no book snapshot exists, the next candle open plus adverse slippage is used as a proxy fill.",
    ...(config.stopBasis === "trade" || trades.some((trade) => trade.stopBasis === "trade"
      && trade.entryPrice !== undefined)
      ? ["Some exits used trade OHLC when mark-price OHLC was unavailable."] : []),
    ...(metrics.fundingIncompleteTrades > 0
      ? ["Funding was unavailable for some trades; their net P&L is explicitly incomplete."] : []),
  ];
  return {
    reportVersion: 1,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    codeVersion: options.codeVersion ?? "unversioned",
    dataset: {
      id: dataset.meta.id,
      version: dataset.meta.version,
      hash: datasetHash(dataset),
      network: dataset.meta.network,
      market: dataset.meta.market,
      from: candles[0].openTime,
      to: candles.at(-1)!.closeTime,
    },
    config,
    usedForTuning: options.usedForTuning ?? false,
    metrics,
    trades,
    missed,
    methodology: {
      entry: "Signal at closed candle; first book observation after latency, otherwise next candle open.",
      exits: config.stopBasis === "mark"
        ? "Mark-price OHLC where available, stop-first when both levels are touched."
        : "Trade OHLC, stop-first when both levels are touched.",
      funding: "Hourly venue funding applied to the mark notional at each settlement time.",
      approximations,
    },
  };
}
