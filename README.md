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
npm test            # strategies, research, bot, API, dashboard unit tests
npm run test:research # deterministic backtest and release-gate harness only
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
- [`sampleBot/docs/production-readiness-plan.md`](./sampleBot/docs/production-readiness-plan.md) — gaps, implementation phases, and release gates for exchange trading.
- [`research/README.md`](./research/README.md) — immutable research datasets, deterministic backtests, pre-registration and release gates.
- [`controller/README.md`](./controller/README.md)
- [`strategies/README.md`](./strategies/README.md)

### Local end-to-end check

`compose.local.yaml` overrides the published stack for a throwaway local run:
plain HTTP on `:8081`, a MongoDB container instead of Atlas, and the example
environment files (so no secrets). It exercises the same images, networks,
Traefik labels and the controller-to-bot call:

```bash
ACME_EMAIL=local@example.com CONTROLLER_HOST=controller.localhost \
  docker compose -p roboperp-local -f compose.yaml -f compose.local.yaml up -d --build
curl -s -H 'Host: controller.localhost' http://127.0.0.1:8081/api/health
docker compose -p roboperp-local -f compose.yaml -f compose.local.yaml down -v
```

The Traefik network used by the controller is pinned with
`traefik.docker.network=roboperp_edge`: the controller also joins `backend` to
reach the bot, and without the label the provider can advertise the wrong
address and every request times out with `504`.

## Publishing a test deployment

The published stack runs two application containers plus a TLS proxy:

| Service | Role |
| --- | --- |
| `traefik` | Public entrypoint on 80/443, Let's Encrypt certificates, security headers |
| `controller` | NestJS API and the compiled dashboard, the only routed service |
| `bot` | Hyperliquid strategy bot, reachable only from the controller |

MongoDB is not containerized: both processes use the same Atlas URI from their
own environment files. The controller never stores or receives the bot's agent
private key; the bot never publishes a port.

1. Copy `.env.example` to `.env` and set `ACME_EMAIL` and `CONTROLLER_HOST`. The
   host must resolve to the server and reach ports 80/443 for the ACME challenge,
   and its TLD must be in the public DNS root zone (an ICANN TLD such as `.com`,
   `.xyz`, `.io`): Let's Encrypt cannot issue certificates for onchain names such
   as `.crypto` or `.x`. Confirm the record before the first start:

   ```bash
   dig +short controller.example.com   # must print the server's public IP
   ```

2. Copy `controller/api/.env.example` to `controller/api/.env` and set
   `MONGODB_URI`, `CONTROLLER_ADMIN_PASSWORD`, and keep `COOKIE_SECURE=true`.
3. Update `sampleBot/.env` for the deployment: an Atlas `mongodb+srv` URI, the
   chosen `HYPERLIQUID_NETWORK`, the account and agent addresses, and the agent
   private key if exchange mode is used.
4. Build and start:

```bash
docker compose up -d --build
```

### Published images

`.github/workflows/containers.yml` builds both images on every pull request
(build only) and publishes them to the GitHub Container Registry on `main`, on
`v*` tags, and on manual dispatch:

```
ghcr.io/<owner>/<repo>/bot          latest, main, sha-<commit>, v1.2.3
ghcr.io/<owner>/<repo>/controller   latest, main, sha-<commit>, v1.2.3
```

The workflow builds `linux/amd64`; set the repository variable
`CONTAINER_PLATFORMS` to `linux/amd64,linux/arm64` for an ARM host. Packages are
private by default: either log the server in
(`echo "$TOKEN" | docker login ghcr.io -u <user> --password-stdin`) or make both
packages public in the package settings.

To deploy a published build instead of building on the server, point Compose at
the registry images and pull:

```bash
cat >> .env <<'EOF'
CONTROLLER_IMAGE=ghcr.io/OWNER/REPO/controller:latest
BOT_IMAGE=ghcr.io/OWNER/REPO/bot:latest
EOF
docker compose pull
docker compose up -d
```

Both images build from the repository root because the workspaces share one
lockfile and the `@algo-trading/strategies` symlink. The bot starts paused; open
`https://$CONTROLLER_HOST`, sign in with the configured administrator account,
and press Play only when the test network and account are confirmed.

Operational notes:

- The bot HTTP API has no authentication. Keep it on the private `backend`
  network and never add a `ports` mapping for the bot.
- The controller refuses to start without `CONTROLLER_ADMIN_PASSWORD` when login
  is required, and fails fast if Atlas is unreachable, so Compose restarts it
  until the database is available.
- The session cookie is `Secure`; log in over the TLS host, not over plain HTTP,
  unless `COOKIE_SECURE=false` is set for a local trial.
- `docker compose logs -f controller` surfaces login and Atlas connection errors;
  `docker compose exec controller node -e "fetch('http://127.0.0.1:3100/api/health').then(r=>console.log(r.status))"`
  checks the container health endpoint.
- `docker compose config` prints resolved environment values, including the
  bot's agent key. Do not run it in shared logs or CI output.

## License

[MIT](./LICENSE)
