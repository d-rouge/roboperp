# Operational runbooks

These procedures assume the bot API is reachable at `http://127.0.0.1:3000`
and MongoDB is the shared controller database. Stop always means **pause new
entries**; it never flattens exposure. Every recovery step must end in either a
verified flat account or a visible protected/unverified position with entries
blocked.

## First response for any incident

1. Read `GET /health` (503 on error) and `GET /status`.
   - `entriesAllowed`, `serviceState`, `exposure.status`, `scopeBlockReason`,
     `historyUnavailable`, `portfolio`, `marketMonitor`.
2. Confirm the process is the expected owner: `ownershipEpoch` and the
   `execution_leases` document.
3. Stop the strategy (`POST /bots/:name/strategy` with Play off) while keeping
   reconciliation running.
4. Do not restart repeatedly. Each restart may change ownership/epochs and can
   obscure the original failure. Capture `/health`, `/status`, recent logs, and
   the journal first.
5. Never place a manual order unless the venue position, protection and
   remaining size are known.

Useful Mongo reads (replace the bot/network/mode):

```js
db.bots.findOne({ _id: "sampleBot" }, { safety: 1, settings: 1, apiWallet: 1 })
db.execution_intents.find({ botName: "sampleBot", state: { $ne: "CLOSED" } })
db.execution_events.find({ botName: "sampleBot", network: "testnet", mode: "exchange" })
  .sort({ timestamp: -1, _id: -1 }).limit(20)
db.execution_leases.find({ botName: "sampleBot" })
db.account_risk_reservations.find({ accountKey: /testnet:/ })
db.account_risk_daily.find({})
```

## MongoDB unavailable

**Detect:** `/health` 503 `journal_unavailable`; `database_unavailable` in
`/status`; `database_unavailable` log event.

**Do:** treat entries as blocked. Exchange-native stops may still work; do not
assume they do. Do not attempt to reconstruct state from memory. Restore
MongoDB, then restart the bot and let startup reconciliation run before Play.

**Verify:** `/health` returns `executionJournal: ready`; `exposure.status` is
`FLAT` or `PROTECTED`; `lastDbReadAt`/`lastDbWriteAt` are fresh.

## Venue/Info API unavailable or unauthorized

**Detect:** `exposure_unverified`, `submission_unknown`,
`execution_agent_unavailable`, repeated `market_monitor_error`, or
`account_state_unavailable`.

**Do:** stop new entries. If a position exists, check the venue independently
(web UI/API) for position and open orders. If the venue is reachable and the bot
is not, restart only after the API is healthy. If the venue is unreachable, page
the operator; do not submit blind orders.

**Verify:** redemption of `UNVERIFIED` to `FLAT`/`PROTECTED` after a successful
reconciliation; `venueSize` equals `journalSize`; both protective orders are
present.

## Unprotected or degraded position

**Detect:** `exposure.status` `UNPROTECTED` or `DEGRADED_PROTECTED`;
`position_unprotected` / `protection_degraded` alerts.

**Do:** stop entries (already blocked). Inspect open orders by client order id.
Restore only with a verified quantity and a fresh executable quote. Never cancel
the last working protective order before a replacement is accepted. If the
venue cannot be verified, page the operator and prepare a manual reduce-only
flatten.

**Verify:** `PROTECTED` and both stop/target present at the residual size.

## Reconciliation required / journal divergence

**Detect:** `RECONCILIATION_REQUIRED`, `journal_exchange_divergence`,
`exposure.status=DIVERGED`, unresolved intents older than `INTENT_STALE_MS`.

**Do:** do not delete intents or journal events. Compare the latest journal
`OPEN`/`REDUCE` residual with the venue position and open orders. If the venue
is flat and the accounting is missing, use the documented reconciliation path
only after confirming fills; otherwise keep entries blocked and escalate.

**Verify:** no unresolved intent, no divergence, `lastReconciliationAt` fresh.

## Exit candle history unavailable (paper)

**Detect:** `historyUnavailable` in `/status`; `exit_history_unavailable` alert.

**Do:** entries stay blocked. Check the candle cache/provider and MongoDB TTLs.
The cursor has not advanced over the failing window. Restore history and let the
next reconciliation scan succeed; do not fabricate candles.

**Verify:** `historyUnavailable: null`; the next `/status` returns a normal
`serviceState`.

## Partial fill / residual position

**Detect:** latest journal event is `REDUCE`; `/status.position.quantity` is the
residual; `openTrade` is non-null.

**Do:** treat the trade as open. Verify the re-placed protection covers the
residual. Do not assume the trade is closed because a `REDUCE` exists.

**Verify:** both protective orders exist at the residual size; the next close
appends `CLOSE`, not a second `REDUCE` from the same fill ids.

## Account-wide guard blocked

**Detect:** entry reason `account_notional_limit`,
`account_margin_utilization_limit`, `account_position_limit`,
`account_daily_loss_limit`, `account_state_unavailable`,
`account_risk_check_busy`.

**Do:** check `/status.portfolio` (usage, limits, daily baseline) and the
`account_risk_*` collections. Do not bypass by restarting with a larger limit
without an explicit risk decision. If the reason is `account_state_unavailable`
or `busy`, restore the venue/DB and retry; do not assume flat.

**Verify:** `portfolio.state=allowed` after a fresh entry attempt.

## Lost agent credentials / key mismatch

**Detect:** startup failure or `execution_agent_unavailable`.

**Do:** restore the secret from the secret manager; never paste it into logs,
chat, Mongo, or a tracked file. Re-run `npm run testnet:check` (testnet) or the
equivalent mainnet authorization check before enabling exchange execution.

**Verify:** startup registers `apiWallet.status=configured`; a testnet `noop`
succeeds.

## Forced flatten (last resort)

Only when exposure is unverified/unprotected and the operator explicitly
authorizes it:

1. Confirm the venue position size, market, side, and open orders.
2. Stop the bot (`strategyEnabled=false`) and wait for the runner to idle.
3. Submit a **reduce-only marketable** order for exactly the verified residual
   size from an independent, authorized channel.
4. Verify the venue is flat and there are no orphan reduce-only orders.
5. Record the action and reconcile the journal; do not invent a `CLOSE` event.

Do not automate this on every outage: execution may be impossible or may
increase risk.

## Ownership lost / two processes

**Detect:** `ownership_lost`, `ownership_unverified`, `ownershipEpoch` changes,
or two processes logging the same bot.

**Do:** stop the non-owner immediately. Do not delete the lease to "force" a
takeover; the fencing epoch is monotonic. Confirm only one process is configured
for the account/market/mode. Restart the surviving process and verify
reconciliation.

## Alerting and escalation

Alerts are written to the process log and optionally posted to
`ALERT_WEBHOOK_URL` with `ALERT_DEDUP_MS` deduplication. There is no automated
acknowledgement or escalation timer yet; the on-call procedure must define:

- primary owner and backup;
- response time for `critical` (unprotected/divergence/unverified/DB down)
  versus `warning`;
- escalation to the human operator if no acknowledgement within the agreed
  window;
- a manual "acknowledged" note in the incident record.

Do not silence the webhook or the process log to suppress noise; fix the
underlying state or record an explicit, time-bounded exception.

## Post-incident

Capture `/health`, `/status`, logs, journal tail, intents, leases, reservations
and venue state. Re-run `npm test`, `npm run test:e2e`, the Mongo-backed
integration tests and the startup smoke test before re-enabling entries. If the
incident involved fills or protection, complete the testnet gate items before
returning to mainnet.
