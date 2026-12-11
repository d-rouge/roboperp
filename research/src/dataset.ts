import { createHash } from "node:crypto";
import type {
  BookSnapshot, Candle, FundingPoint, MissingBar, ResearchDataset,
} from "./types.js";

const CANDLE_5M = 300_000;
const CANDLE_15M = 900_000;

function stable(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) =>
    `${JSON.stringify(key)}:${stable(record[key])}`).join(",")}}`;
}

export function datasetHash(dataset: ResearchDataset): string {
  const { meta, ...body } = dataset;
  const { datasetHash: _ignored, ...stableMeta } = meta;
  return createHash("sha256").update(stable({ meta: stableMeta, ...body })).digest("hex");
}

function finitePositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function validCandle(candle: Candle, duration: number): string | null {
  if (!Number.isSafeInteger(candle.openTime) || candle.openTime % duration !== 0) {
    return "open time is not UTC-aligned";
  }
  if (candle.closeTime !== candle.openTime + duration) return "close time is not exclusive";
  if (![candle.open, candle.high, candle.low, candle.close].every(finitePositive)) {
    return "OHLC must be finite and positive";
  }
  if (candle.low > Math.min(candle.open, candle.close)
    || candle.high < Math.max(candle.open, candle.close)) {
    return "OHLC range is inconsistent";
  }
  if (candle.volume !== undefined
    && (typeof candle.volume !== "number" || !Number.isFinite(candle.volume) || candle.volume < 0)) {
    return "volume must be finite and nonnegative";
  }
  const marks = [candle.markOpen, candle.markHigh, candle.markLow, candle.markClose];
  if (marks.some((value) => value !== undefined) && !marks.every(finitePositive)) {
    return "mark OHLC must be complete when present";
  }
  if (candle.markLow !== undefined && candle.markHigh !== undefined
    && (candle.markLow > Math.min(candle.markOpen!, candle.markClose!)
      || candle.markHigh < Math.max(candle.markOpen!, candle.markClose!))) {
    return "mark OHLC range is inconsistent";
  }
  return null;
}

export function validateDataset(dataset: ResearchDataset): string[] {
  const errors: string[] = [];
  const meta = dataset.meta;
  if (!meta?.id || !meta.version || !meta.market || !meta.source) {
    errors.push("dataset metadata is incomplete");
  }
  if (!meta?.provenance?.source || !meta.provenance.fetchedAt) {
    errors.push("dataset provenance is incomplete");
  }
  if (!Array.isArray(dataset.candles5m) || dataset.candles5m.length < 2) {
    errors.push("at least two 5m candles are required");
    return errors;
  }
  if (!Array.isArray(dataset.funding) || !Array.isArray(dataset.books)
    || !Array.isArray(dataset.missingBars)) {
    errors.push("funding, books and missingBars must be arrays");
    return errors;
  }
  dataset.candles5m.forEach((candle, index) => {
    const invalid = validCandle(candle, CANDLE_5M);
    if (invalid) errors.push(`candles5m[${index}]: ${invalid}`);
    if (index > 0 && candle.openTime !== dataset.candles5m[index - 1].closeTime) {
      errors.push(`candles5m[${index}]: series is not continuous`);
    }
  });
  const from = dataset.candles5m[0].openTime;
  const to = dataset.candles5m.at(-1)!.closeTime;
  const missing = new Set<number>();
  dataset.missingBars.forEach((bar, index) => {
    if (!Number.isSafeInteger(bar.openTime) || bar.openTime % CANDLE_5M !== 0
      || bar.openTime < from || bar.openTime >= to || !bar.reason) {
      errors.push(`missingBars[${index}]: invalid bar or reason`);
    }
    if (missing.has(bar.openTime)) errors.push(`missingBars[${index}]: duplicate bar`);
    missing.add(bar.openTime);
  });
  dataset.funding.forEach((point, index) => {
    if (!Number.isSafeInteger(point.time) || point.time <= 0
      || point.time % CANDLE_5M !== 0 || !Number.isFinite(point.rate)) {
      errors.push(`funding[${index}]: invalid or unaligned point`);
    }
    if (index > 0 && point.time <= dataset.funding[index - 1].time) {
      errors.push(`funding[${index}]: values must be strictly ordered`);
    }
  });
  let previousBook = -1;
  dataset.books.forEach((book, index) => {
    if (!Number.isSafeInteger(book.time) || book.time <= previousBook) {
      errors.push(`books[${index}]: timestamps must be increasing`);
    }
    previousBook = book.time;
    if (!book.bid.length || !book.ask.length) errors.push(`books[${index}]: empty side`);
    for (const level of [...book.bid, ...book.ask]) {
      if (!finitePositive(level.px) || !finitePositive(level.sz)) {
        errors.push(`books[${index}]: invalid level`);
        break;
      }
    }
    const bestBid = book.bid[0]?.px;
    const bestAsk = book.ask[0]?.px;
    if (bestBid !== undefined && bestAsk !== undefined && bestBid >= bestAsk) {
      errors.push(`books[${index}]: crossed book`);
    }
  });
  if (meta.datasetHash && meta.datasetHash !== datasetHash(dataset)) {
    errors.push("datasetHash does not match the canonical body");
  }
  return errors;
}

/** Aggregate contiguous 5m candles into 15m trend candles. */
export function aggregate15m(candles: readonly Candle[]): Candle[] {
  const groups = new Map<number, Candle[]>();
  for (const candle of candles) {
    const openTime = Math.floor(candle.openTime / CANDLE_15M) * CANDLE_15M;
    const group = groups.get(openTime) ?? [];
    group.push(candle);
    groups.set(openTime, group);
  }
  const result: Candle[] = [];
  for (const [openTime, group] of [...groups].sort(([left], [right]) => left - right)) {
    if (group.length !== 3
      || group[0].openTime !== openTime
      || group[1].openTime !== openTime + CANDLE_5M
      || group[2].openTime !== openTime + 2 * CANDLE_5M) {
      throw new Error(`Incomplete 15m candle at ${openTime}`);
    }
    const mark = group.every((candle) => candle.markOpen !== undefined);
    result.push({
      openTime,
      closeTime: openTime + CANDLE_15M,
      open: group[0].open,
      high: Math.max(...group.map((candle) => candle.high)),
      low: Math.min(...group.map((candle) => candle.low)),
      close: group[2].close,
      volume: group.reduce((total, candle) => total + (candle.volume ?? 0), 0),
      ...(mark ? {
        markOpen: group[0].markOpen,
        markHigh: Math.max(...group.map((candle) => candle.markHigh!)),
        markLow: Math.min(...group.map((candle) => candle.markLow!)),
        markClose: group[2].markClose,
      } : {}),
    });
  }
  return result;
}

export function fundingBetween(
  funding: readonly FundingPoint[], after: number, until: number,
): FundingPoint[] {
  return funding.filter((point) => point.time > after && point.time <= until);
}

export function nearestBook(
  books: readonly BookSnapshot[], atOrAfter: number, before: number,
): BookSnapshot | null {
  return books.find((book) => book.time >= atOrAfter && book.time < before) ?? null;
}
