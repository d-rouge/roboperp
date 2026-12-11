# Datasets

Place immutable, provenance-stamped datasets here as `*.json`. They are
git-ignored because they can be large and must be versioned in an external,
auditable store. Record the dataset id, version, hash and source in the report
and pre-registration.

Do not copy the operational `market_candles` cache into this directory. The cache
is rolling and is not an audit-grade research dataset.
