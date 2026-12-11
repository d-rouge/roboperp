# Risk controls and portfolio guard

This document describes every limit that can block a new entry, where the data
comes from, and how to reconstruct a decision after the fact. Limits are
defence in depth: a blocked entry is not a flatten instruction, and a passing
check is not a profit or loss-cap guarantee.

## Decision order

`PaperExecutionService.open()` evaluates, in order:

1. quote validation, journal replay, Play/settings and runtime readiness;
2. ownership lease and unresolved intent checks;
3. venue position for the bot's market (no second entry);
4. strategy/risk sizing (`RiskService.evaluate`);
5. exchange available balance;
6. **account-wide portfolio guard** (`AccountRiskService.checkAndReserve`);
7. durable execution intent, IOC, protection and journal append.

A failure at any step returns `{ executed: false, reason }` except ambiguous IOC
outcomes, which remain `submission_unknown` and keep the account reservation
until its TTL. The reason is also written to the bounded `/journal`/`/status`
surface and the process log.

## Per-bot limits

| Config | Meaning | Failure reason |
| --- | --- | --- |
| `RISK_PER_TRADE` | Sizing target from balance and stop distance. Not a maximum loss under gaps. | — |
| `MAX_DAILY_LOSS` | Fraction of allocated capital lost on **closed** trades today. | `daily_loss_limit` |
| `MAX_DAILY_TRADES` | Entries opened today (UTC). | `daily_trade_limit` |
| `COOLDOWN_CANDLES` | Closed candles after the last close. | `cooldown` |
| `MAX_DRAWDOWN_PCT` | `(peakBalance - balance) / peakBalance`. | `drawdown_limit` |
| `MAX_SPREAD_BPS` | Entry spread relative to mid. | `spread_limit` |
| `MAX_ATR_PCT` | ATR relative to mid. | `volatility_limit` |
| `MAX_ACCOUNT_NOTIONAL_USD` | Also caps a **single** entry's notional. | `order_below_minimum`/sizing |
| `MAX_MARGIN_UTILIZATION` | Also caps a single entry's margin use. | `order_below_minimum`/sizing |

Per-bot daily loss uses realized journal P&L. A bot with an open position rejects
new entries as `position_open` before the daily check, so per-bot unrealized P&L
cannot mask a fresh entry. Account-wide unrealized P&L is covered by the
portfolio guard below.

## Account-wide portfolio guard

The guard is **only active in `EXECUTION_MODE=exchange`** and only when at least
one account limit is configured. Paper mode keeps the per-bot limits and its
simulated account, but cannot prove real account exposure.

### Limits

| Config | Meaning | Disabled by |
| --- | --- | --- |
| `MAX_ACCOUNT_NOTIONAL_USD` | Existing notional + in-flight reservations + planned notional. | `0` |
| `MAX_MARGIN_UTILIZATION` | `(margin used + reserved + planned) / account value`. | `1` |
| `MAX_ACCOUNT_OPEN_POSITIONS` | Venue positions + in-flight reservations + this entry. | `0` |
| `MAX_ACCOUNT_DAILY_LOSS` | `(day-start equity - current equity) / day-start equity`. | `0` |
| `ACCOUNT_RISK_LOCK_MS` | Account-wide mutex lifetime for one check. | — |
| `ACCOUNT_RISK_RESERVATION_TTL_MS` | TTL for an in-flight entry reservation. | — |

### Data source

`HyperliquidExecutionAdapter.accountSnapshot()` reads
`clearinghouseState` for `HYPERLIQUID_ACCOUNT_ADDRESS`:

- `marginSummary.accountValue` → equity (includes unrealized P&L);
- `marginSummary.totalMarginUsed` → margin;
- each non-zero `assetPositions[].positionValue` → notional;
- `assetPositions[].unrealizedPnl` → unrealized P&L (reported, not separately
  capped);
- non-zero positions → open position count;
- `time` → `asOf`.

The snapshot is account-wide, so two bots on different markets cannot hide each
other. The venue remains the final authority: this guard prevents policy
breaches, while exchange margin rejection remains the backstop.

### Atomic check and reservation

Entries are infrequent, so a short-lived Mongo mutex makes the check atomic
across processes:

1. acquire `account_risk_locks` `_id = "<network>:<account>"` with a compare-and-set
   on `expiresAt`; an expired lock is taken over; three short retries;
2. read the venue snapshot and active reservations
   (`expiresAt > now`);
3. establish or read today's baseline in `account_risk_daily`;
4. evaluate the limits in a fixed order;
5. insert `account_risk_reservations` `_id = "<account>:<bot>:<tradeId>"`;
6. release the lock.

The reservation covers the IOC window only. Once the order reaches the venue,
`clearinghouseState` counts the position. The caller releases the reservation
after the IOC attempt. If the process dies after reserving, the TTL removes it;
the venue position is still counted by the next snapshot. A retried entry with
the same trade id keeps the existing reservation and is not double counted.

The daily baseline is the first account value read on that UTC day. A restart
does not reset it. A stale document from a previous day is replaced on the next
check.

### Blocking reasons

| Reason | Meaning |
| --- | --- |
| `account_state_unavailable` | Venue read failed; entries fail closed. |
| `account_risk_check_busy` | The account mutex could not be acquired after retries. |
| `account_risk_unconfigured` | Exchange mode but no account address. |
| `account_state_invalid` | Non-finite/negative amounts, zero planned notional. |
| `account_equity_unavailable` | Account value is zero or negative. |
| `account_notional_limit` | Aggregate notional would exceed the limit. |
| `account_margin_utilization_limit` | Aggregate margin ratio would exceed the limit. |
| `account_position_limit` | Simultaneous positions would exceed the limit. |
| `account_daily_loss_limit` | UTC-day equity loss reached the limit. |
| `account_daily_baseline_unavailable` | Today's baseline could not be read. |

### Observability

`GET /status` includes:

```json
{
  "portfolio": {
    "enabled": true,
    "state": "allowed | blocked | unavailable | not_checked | disabled",
    "reason": null,
    "source": "venue",
    "asOf": 1800000000000,
    "usage": {
      "accountValueUsd": 10000,
      "marginUsedUsd": 1000,
      "notionalUsd": 4000,
      "unrealizedPnlUsd": -100,
      "openPositions": 1,
      "reservedNotionalUsd": 0,
      "reservedMarginUsd": 0
    },
    "limits": { "maxNotionalUsd": 10000, "maxMarginUtilization": 0.5,
      "maxOpenPositions": 3, "maxDailyLossPct": 0.05 },
    "daily": { "day": "2026-12-11", "startEquityUsd": 10000, "lossPct": 0.01 }
  }
}
```

`portfolio` is the **last decision**, not a live venue poll. A fresh entry attempt
refreshes it. Process-log events:

- `account_risk_blocked` — `{ reason, detail }`;
- `account_risk_unavailable` — `{ accountKey, reason }`;
- `account_risk_lock_failed` / `account_risk_lock_release_failed`;
- `account_risk_index_failed`, `account_risk_release_failed`.

Collections to inspect:

- `account_risk_reservations` — in-flight entries, TTL `expiresAt`;
- `account_risk_locks` — account mutex, TTL `expiresAt`;
- `account_risk_daily` — daily equity baseline.

### Known limitations

- The mutex serialises cooperating bots using the same MongoDB. A bot with
  different credentials, clock, or database is outside the guard.
- The daily baseline starts at the first read of the day, not at 00:00 UTC. A
  bot started later measures from that point. It still includes unrealized P&L.
- The guard does not model funding-rate spikes, mark-price deviation, or book
  depth; the per-bot spread/ATR limits and the exchange margin engine remain the
  available backstops.
- Paper mode is not aggregated across bots and never counts as venue evidence.

## Tests

- `test/account-risk.test.mjs` — pure limit arithmetic and precedence.
- `test/execution.test.mjs` — venue account snapshot parsing.
- `test/safety.integration.mjs` — Mongo lock/reservation, limit blocking,
  release, daily baseline and fail-closed venue errors.
- `test/risk-limits.test.mjs` — per-bot sizing and quality guards.
