# roboperp

Local exploration project for automated perpetual trading bots on Hyperliquid.

The repository is an npm workspaces monorepo with three parts:

- `strategies/` - shared strategy package: the EMA / ATR pullback definition,
  JSON Schema 2020-12 parameter descriptor, and parameter validation.
- `sampleBot/` - NestJS bot that trades a BTC perpetual through Hyperliquid.
  It registers itself (name, code-owned description, settings snapshot,
  strategy catalog, heartbeat) in the shared MongoDB `bots` collection and
  starts paused.
- `controller/` - NestJS API (`api/`) plus a React/Vite dashboard (`web/`) that
  reads the registered bots, edits their settings, and starts or stops the
  exchange strategy.

Exchange state (balances, prices, fees, funding, positions) is read-only in the
dashboard. The configured network decides whether the Info API and the order
endpoint talk to testnet or mainnet; a successful testnet action does not imply
mainnet authorization. Private keys stay process-local and are never stored in
MongoDB or returned by the controller API.

## Status

Exploratory test project: the scope, naming, and structure may change.

## Workspace layout

```
strategies/          shared strategy catalog and parameter schema
sampleBot/           Hyperliquid BTC perpetual bot (NestJS)
controller/api/      bot controller API (NestJS)
controller/web/      dashboard (React + Vite)
```

## Requirements

- Node.js >= 22.12.0
- A MongoDB instance reachable by both the bot and the controller

## Development

```bash
npm install
npm run build
```

Common workspace commands:

```bash
npm run build       # strategies, bot, API, web
npm run lint        # controller API and dashboard
npm run typecheck   # strategies, bot, API
npm test            # strategies, bot, API, dashboard unit tests
npm run test:e2e    # controller API end-to-end tests
npm run smoke       # see below: boot a service and wait for its health endpoint
```

CI runs build, lint, tests, and end-to-end tests on Node 22 and 24. Use the
version in [`.nvmrc`](./.nvmrc) for local development.

### Startup smoke test

`npm test` mocks MongoDB, so it cannot catch dependency-injection or bootstrap
failures. `scripts/smoke-startup.mjs` starts a real process and waits for its
health endpoint. Against a running MongoDB:

```bash
MONGODB_URI=mongodb://127.0.0.1:27017/roboperp_smoke PORT=3010 \
  npm run smoke -- --name bot --command "node sampleBot/dist/main.js" \
  --url http://127.0.0.1:3010/health

MONGODB_URI=mongodb://127.0.0.1:27017/roboperp_smoke PORT=3110 \
  npm run smoke -- --name api --command "node controller/api/dist/main.js" \
  --url http://127.0.0.1:3110/api/health
```

CI runs both commands in the `startup` job with a MongoDB service container.

Bot and controller instructions live in their own READMEs:

- [`sampleBot/README.md`](./sampleBot/README.md)
- [`controller/README.md`](./controller/README.md)
- [`strategies/README.md`](./strategies/README.md)

## License

[MIT](./LICENSE)
