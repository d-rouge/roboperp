# Paper execution model and provenance

The paper broker (`PaperVenue`) is a deterministic simulator. It never signs or
sends an order. It exists to exercise the same journal, risk and safety code as
the exchange broker, not to claim exchange-equivalent fills.

## Entry

- The entry reference is the observed ask for a LONG and the bid for a SHORT.
- The limit is the reference moved by `SLIPPAGE_BPS`.
- If the quote carries `askLevels`/`bidLevels`, the IOC walks the real observed
  book and fills only levels inside the protection band at their size-weighted
  price. A thin side yields a partial entry; the size is never invented from
  the touch alone.
- Without levels, the full requested size fills at the slippage-adjusted limit.
- Fees use `FEE_BPS` on filled notional.

## Protective exits

- Triggers are evaluated on **closed 5m trade candles** only. The paper model
  cannot read a mark-price history; there is no silent fallback to a different
  source.
- The candle containing the entry is included. OHLC cannot establish whether the
  adverse move happened before or after the entry, so the model is
  conservatively stop-first.
- If both stop and target are inside one candle, the stop wins.
- A gap through the level fills at the candle open (the first available price),
  otherwise at the level itself, then applies `PAPER_EXIT_SLIPPAGE_BPS`
  (defaults to `SLIPPAGE_BPS`). This models trigger-to-execution gap.
- The entry candle and the two newest closed candles are re-read; older scanned
  candles are skipped via `paper_exit_cursors`. A trigger is not left behind the
  cursor: it is re-read until the journal records the exit.
- If candle history cannot be fetched, the venue throws
  `ExitHistoryUnavailableError`. The execution service records
  `exit_history_unavailable`, blocks new entries, and raises a critical alert
  until a later scan succeeds. It does not advance the cursor and does not
  pretend the position is flat.

## Partial exits and residual positions

`PAPER_PARTIAL_EXIT_RATIO` (default `1`) applies to the first protective trigger
of a position:

- `1` — full exit, one `CLOSE` event (the historical behavior);
- `<1` — the first trigger fills that fraction (quantized to the market size
  precision), the journal appends a `REDUCE` event, and the same trade stays open
  with the residual position and freshly generated protective ids. Later
  triggers exit the residual fully.

`REDUCE` semantics:

- `quantity` is the **closed** part, not the remaining size;
- `position` is the residual `OpenPosition`;
- the entry fee is attributed pro rata: `entryFee * closedQuantity / quantity`;
- `realizedPnl` is net of the attributed entry fee, exit fee and funding;
- replay keeps the position open and credits the balance.

This mirrors exchange partial fills and is covered by both paper and exchange
tests.

## Accounting and provenance

Journal events record:

- `fillIds` — venue trade ids used for idempotent deduplication;
- `fillClientOrderIds` — protective/entry client order ids;
- `quoteSource` — `observed` or `fill_derived`;
- `candleUnavailable` — the exit candle could not be snapshotted;
- `fundingUnavailable` — the venue funding history was unavailable;
- `exitPriceSource` — `venue_fill`, `trade_ohlc`, or `unknown`.

Paper exits set `exitPriceSource: "trade_ohlc"`. Exchange protective fills set
`"venue_fill"`. Mixed or missing evidence is reported as `"unknown"`, never
upgraded. Reports must use this field before comparing paper and testnet fills.

Funding is charged hourly from the real funding history. A lookup failure is an
explicit `fundingUnavailable` close, not a silent zero. Funding settlement
prices use the same candle paging as exits.

## Limits of the model

- No mark-price trigger history, no liquidation engine, no order-book impact
  beyond the observed entry levels, no queue position, no partial protective
  fills on the venue side except the configured ratio, and no exchange
  outages/latency.
- The model is deterministic for a given candle/quote stream and clock. It is
  suitable for drills and regression tests, not for a profitability claim.
- The strategy runner still requires a live quote for entries. Exit
  reconciliation does not require a book; a quote is only needed for a
  marketable emergency close.
- `MarketMonitorService` is read-only and never feeds entries.

## Tests

- `test/paper-venue.test.mjs` — book walking, stop-first, gaps, cursor, funding,
  partial exit/residual, unreadable history.
- `test/trading.test.mjs` — exchange-side partial fill, mismatch and protection
  restore.
- `test/capital.test.mjs` — replay of `OPEN`/`REDUCE`/`CLOSE` accounting.
