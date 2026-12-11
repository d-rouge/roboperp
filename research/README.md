# Research and release qualification

This workspace turns a dataset into a deterministic backtest report and applies
a pre-registered release gate. It is deliberately separate from `sampleBot`'s
rolling operational `market_candles` cache: the cache is for live decisions, not
for audit-grade research.

**Passing an engineering gate is not evidence of profitability.** A report is
only useful when its dataset, provenance, costs, parameters and holdout window
were frozen before the run and can be reproduced independently.

## Non-negotiable rules

- Only closed candles are visible at a decision time. The engine computes the
  signal from candles closed at or before that time, then enters on the first
  book observation after latency or the next candle open.
- Missing bars are flagged with `missingBars`; an entry whose lookback or entry
  candle touches a missing bar is blocked, never synthesized.
- The entry candle is managed with stop-first conservatism because OHLC cannot
  establish whether the adverse move happened before or after entry.
- Mark-price OHLC is used for triggers when present. When it is absent, the
  report records the trade-OHLC fallback and the gate rejects it unless the
  pre-registration explicitly approved that approximation.
- Funding is charged at each venue settlement timestamp on the mark notional.
  If funding evidence is unavailable, the trade is marked
  `fundingIncomplete`, and the gate rejects the report.
- No parameter is optimized on the holdout set. Tuning runs must set
  `usedForTuning: true`, and the gate rejects such reports.

## Dataset format

A dataset is one immutable JSON document:

```json
{
  "meta": {
    "id": "btc-5m-2026h1",
    "version": "1",
    "createdAt": "2026-07-01T00:00:00.000Z",
    "network": "testnet",
    "market": "BTC",
    "source": "venue export",
    "datasetHash": "optional sha256 of the canonical body",
    "provenance": {
      "source": "Hyperliquid trades + mark price",
      "fetchedAt": "2026-07-01T00:00:00.000Z",
      "revisions": [],
      "notes": []
    },
    "assumptions": []
  },
  "candles5m": [
    {
      "openTime": 1798761600000,
      "closeTime": 1798761900000,
      "open": 100,
      "high": 101,
      "low": 99,
      "close": 100.5,
      "volume": 10,
      "markOpen": 100,
      "markHigh": 101,
      "markLow": 99,
      "markClose": 100.5
    }
  ],
  "funding": [{ "time": 1798765200000, "rate": 0.0000125 }],
  "books": [
    {
      "time": 1798761900500,
      "bid": [{ "px": 100.4, "sz": 1.2 }],
      "ask": [{ "px": 100.6, "sz": 1.1 }]
    }
  ],
  "missingBars": [{ "openTime": 1798762500000, "reason": "venue gap" }]
}
```

Requirements:

- The 5m series must start on a 15m boundary, be contiguous, and contain a
  multiple of three candles so 15m trend bars are complete.
- `markOpen`, `markHigh`, `markLow` and `markClose` are all-or-nothing per
  candle.
- Books are ordered by time and must not be crossed.
- Funding points are strictly ordered; the rate is the venue rate (positive
  means longs pay).

## Commands

Build the shared strategy package first (the test script does this):

```bash
cd research
npm test
```

Run a backtest:

```bash
node dist/cli.js run \
  --dataset datasets/btc-5m-holdout.json \
  --config datasets/btc-5m-config.json \
  --code-version "$(git rev-parse HEAD)" \
  --out reports/btc-5m-holdout.json
```

Apply the pre-registered gate:

```bash
node dist/cli.js gate \
  --report reports/btc-5m-holdout.json \
  --preregistration preregistrations/ema-atr-baseline-200-120.json \
  --out reports/btc-5m-gate.json
```

Compare paper forward decisions with real testnet execution. Export the
journal events first (an array or `{ "items": [...] }`):

```bash
node dist/cli.js export-journal \
  --input reports/paper-journal.json --out reports/paper-trades.json
node dist/cli.js export-journal \
  --input reports/testnet-journal.json --out reports/testnet-trades.json
node dist/cli.js compare \
  --paper reports/paper-trades.json \
  --exchange reports/testnet-trades.json
```

`gate` exits non-zero when the report fails. A pass means the report met the
pre-registered engineering thresholds; it does not authorize mainnet trading.

## Pre-registration

Copy `preregistrations/ema-atr-baseline-200-120.json`, remove `"template": true`,
fill the holdout window, dataset hash, frozen parameters, costs and thresholds,
and commit it before running the holdout. Do not edit it after seeing results;
create a new version instead.

The baseline history profile remains 200 trend bars / 120 entry bars (periods
20/50/20/14). Exit-rule candidates such as a time stop, trend invalidation or
trailing stop require a separate strategy version, descriptor hash, report and
approval. They must never be merged into the baseline silently.

## Gate checks

The gate verifies:

- the report was not used for tuning;
- strategy id, implementation version and parameters match the pre-registration;
- the dataset network, market, hash and holdout window match;
- fee assumptions and funding inclusion match;
- no trade lacks funding, used a non-approved trade-OHLC stop, or remained open
  at the end of data;
- trade count, expectancy R, bootstrap lower bound, profit factor, drawdown and
  worst-trade R meet the pre-registered thresholds.

## Remaining human evidence

A real qualification still requires an independently sourced, immutable holdout
dataset, a reproducible report, sensitivity/stress analysis across volatility,
funding and liquidity regimes, a supervised testnet forward run, and explicit
operator sign-off. This workspace supplies the mechanics; it cannot supply the
market evidence or the authorization.
