# Deployment and release checklist

Use this before enabling exchange execution and after changing execution
semantics, strategy parameters, risk controls, MongoDB topology, or the
Hyperliquid SDK.

## Repository gates

- [ ] `npm run build`
- [ ] `npm run typecheck`
- [ ] `npm run lint` (the known `BotConfigurationPage` purity warning is
      informational)
- [ ] `npm test` (strategies, research, sampleBot, controller API, web)
- [ ] `npm run test:e2e`
- [ ] Mongo-backed integration tests:
      `MONGODB_URI=mongodb://127.0.0.1:27017/roboperp_it npm run test:integration --workspace samplebot`
      These run in CI in the `startup` job.
- [ ] Startup smoke for both processes:
      `npm run smoke -- --name bot --command "node sampleBot/dist/main.js" --url http://127.0.0.1:3010/health`
      and the API equivalent on `/api/health`.
- [ ] `research` gate report exists only if a strategy/edge claim is made. A
      passing gate is an engineering result, not a profitability claim.

## Configuration review

- [ ] `EXECUTION_MODE`, `HYPERLIQUID_NETWORK`, `MARKET`,
      `OPERATION_CONTEXT` match the intended account.
- [ ] Account and agent public addresses match; the agent key is in the secret
      manager only and is not present in the image, repo, command line or logs.
- [ ] `PAPER_CAPITAL_USD`/allocation and `PERPETUAL_LEVERAGE` match the approved
      risk decision.
- [ ] Per-bot limits: `RISK_PER_TRADE`, `MAX_DAILY_LOSS`, `MAX_DAILY_TRADES`,
      `COOLDOWN_CANDLES`, `MAX_DRAWDOWN_PCT`, `MAX_SPREAD_BPS`, `MAX_ATR_PCT`.
- [ ] Account limits: `MAX_ACCOUNT_NOTIONAL_USD`, `MAX_MARGIN_UTILIZATION`,
      `MAX_ACCOUNT_OPEN_POSITIONS`, `MAX_ACCOUNT_DAILY_LOSS`.
- [ ] `PAPER_EXIT_SLIPPAGE_BPS` and `PAPER_PARTIAL_EXIT_RATIO` are intentional
      for drills/qualification (default full exit, entry slippage).
- [ ] `ALERT_WEBHOOK_URL` points to the independent alert channel; the receiver
      is tested and the owner/escalation path is known.
- [ ] `MONGODB_URI` uses the intended database; no local fallback is active.

## Infrastructure

- [ ] MongoDB replication/failover is configured and tested; majority write
      concern is in effect for `execution_intents` and safety-critical writes.
- [ ] Backup and restore drill completed for `bots`, `execution_events`,
      `execution_intents`, `execution_leases`, `capital_allocations`,
      `account_risk_*`, `market_candles`, `market_data_consumers`.
- [ ] TTL monitors are enabled for leases, candles, cursors, account locks and
      reservations.
- [ ] DNS, TLS, clock synchronization (NTP) and timeout budgets are verified.
- [ ] Only one process owns a given bot/account/market/mode at a time.
- [ ] The bot API is not exposed publicly (it is unauthenticated by design).
- [ ] Controller auth is required outside local development; cookies use TLS.

## Startup verification

- [ ] `/live` answers.
- [ ] `/health` returns `ok` only after reconciliation; record `serviceState`,
      `exposure`, `ownershipEpoch`, `unresolvedIntents`.
- [ ] `/status` shows the expected `portfolio` limits and `marketMonitor`
      freshness (`running`, `lastPollAt`, `lastError`).
- [ ] Strategy starts paused and `entriesAllowed=false` while any prerequisite
      is missing.
- [ ] `account_risk_daily` has today's baseline after the first check.

## Testnet gate (before mainnet)

- [ ] IOC partial fills, order status by client id, protection acceptance and
      cancellation.
- [ ] Stop/target durability after a restart; orphan-order detection.
- [ ] Mark-trigger behavior and trigger-to-fill gap.
- [ ] Manual close and liquidation classification (`EXTERNAL`/`LIQUIDATION`),
      never mislabeled `STOP`/`TARGET`.
- [ ] Lost acknowledgement through a controlled proxy; DB failover; restart
      while protected and unprotected.
- [ ] Kill/flatten drill with a human on call.
- [ ] Paper-vs-testnet comparison exported from the journal; unmatched trades
      remain visible.

## Mainnet canary (explicit authorization only)

- [ ] Separate credentials and account/network confirmation.
- [ ] Fixed small allocation and leverage; single active instance.
- [ ] External alerts proven end-to-end.
- [ ] Venue/journal reconciled at startup and throughout.
- [ ] Pre-set stop conditions: protection uptime, reconciliation lag, execution
      shortfall, daily mark-to-market drawdown, incident count.
- [ ] Rollback pauses entries; it does not claim to flatten unless the venue
      confirms flat.

## After release

- [ ] Record the deployment version/commit, config hashes and operator approval.
- [ ] Monitor the first reconciliation cycles and the account guard usage.
- [ ] Repeat this checklist after any SDK, strategy, risk, accounting or MongoDB
      topology change.
