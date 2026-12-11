/**
 * Closed-candle scheduling.
 *
 * Evaluation is keyed by the candle that closed, not by elapsed time since the
 * last attempt: a late publication is retried inside its validity window
 * instead of being skipped until the next interval, and a missing candle never
 * becomes a synthetic signal.
 */

export const ENTRY_CANDLE_MS = 300_000;

export interface CandleEvaluationCursor {
  lastEvaluatedCandleOpenTime: number | null;
  attempts: number;
  nextAttemptAt: number;
}

export interface CandleScheduleConfig {
  durationMs: number;
  publicationGraceMs: number;
  validityMs: number;
  retryBaseMs: number;
  retryMaxMs: number;
}

export type ScheduleDecision =
  | { kind: "idle" }
  | { kind: "due"; candleOpenTime: number; closeTime: number }
  | { kind: "expired"; candleOpenTime: number; resumeAt: number };

export function initialCursor(now: number, durationMs = ENTRY_CANDLE_MS): CandleEvaluationCursor {
  return {
    // The last fully closed candle is not re-evaluated after a restart: acting
    // on it could submit a stale signal, and the intent/journal guards already
    // prevent duplicate orders for the same signal.
    lastEvaluatedCandleOpenTime: closedCandleOpenTime(now, durationMs),
    attempts: 0,
    nextAttemptAt: 0,
  };
}

/** openTime of the most recent candle that has fully closed at `now`. */
export function closedCandleOpenTime(now: number, durationMs = ENTRY_CANDLE_MS): number {
  return Math.floor(now / durationMs) * durationMs - durationMs;
}

export function retryDelayMs(attempts: number, config: Pick<CandleScheduleConfig, "retryBaseMs" | "retryMaxMs">): number {
  const exponent = Math.max(0, Math.min(attempts - 1, 16));
  return Math.min(config.retryMaxMs, config.retryBaseMs * 2 ** exponent);
}

export function scheduleDecision(
  cursor: CandleEvaluationCursor,
  now: number,
  config: CandleScheduleConfig,
): ScheduleDecision {
  if (cursor.lastEvaluatedCandleOpenTime === null) return { kind: "idle" };
  const candleOpenTime = cursor.lastEvaluatedCandleOpenTime + config.durationMs;
  const closeTime = candleOpenTime + config.durationMs;
  const latestClosed = closedCandleOpenTime(now, config.durationMs);
  if (candleOpenTime > latestClosed) return { kind: "idle" };
  if (now < closeTime + config.publicationGraceMs) return { kind: "idle" };
  if (now > closeTime + config.validityMs) {
    // The signal window closed while data was missing. Skip forward: an entry
    // from an expired candle must never be executed later.
    return { kind: "expired", candleOpenTime, resumeAt: Math.max(candleOpenTime, latestClosed) };
  }
  if (now < cursor.nextAttemptAt) return { kind: "idle" };
  return { kind: "due", candleOpenTime, closeTime };
}

export type EvaluationFailure = "retryable" | "permanent";

/**
 * Finds the HTTP transport error in a cause chain by shape, not by wording: the
 * SDK reports a dropped connection as "Unknown HTTP request error: fetch
 * failed", which carries none of the keywords a message check would look for.
 * `status` is null when the request never received a response.
 */
function transportFailure(error: unknown): { status: number | null } | null {
  let current: unknown = error;
  for (let depth = 0; current instanceof Error && depth < 5; depth++) {
    const candidate = current as Error & { response?: { status?: number } };
    if (current.name === "HttpRequestError" || current.name === "TransportError") {
      const status = candidate.response?.status;
      return { status: typeof status === "number" ? status : null };
    }
    current = current.cause;
  }
  return null;
}

/**
 * Data loss, transport failures and venue 5xx responses are retryable inside
 * the validity window; a malformed strategy input is not. Journal/database
 * failures are retryable because the candle was never consumed.
 */
export function classifyEvaluationFailure(error: unknown): EvaluationFailure {
  const transport = transportFailure(error);
  if (transport) {
    // No response means the connection never landed, and an exhausted 429
    // retry is still transient. Other 4xx responses are the request's fault
    // (bad instrument, authorization) and must not burn the whole window.
    return transport.status === null || transport.status === 429 || transport.status >= 500
      ? "retryable"
      : "permanent";
  }
  const message = error instanceof Error
    ? `${error.name}: ${error.message} ${error.cause instanceof Error ? error.cause.message : ""}`
    : String(error);
  if (/Incomplete|Discontinuous|CandleHistory|Invalid .* candle|stale|unavailable|timeout|ECONN|ETIMEDOUT|Mongo|database/i
    .test(message)) {
    return "retryable";
  }
  return "permanent";
}
