<p align="center">
  <img src="./image/otaku-logo.png" alt="Otaku — Non-Custodial Solana Wallet Backend" width="100%" />
</p>

<h1 align="center">Otaku Serverless</h1>

<p align="center">
  <strong>Open-source, 100% non-custodial, pure-Bun backend powering the Otaku Solana Seeker mobile wallet.</strong>
</p>

<p align="center">
  <a href="https://github.com/adaption-studio/otaku-app-backend/actions/workflows/ci.yml">
    <img src="https://github.com/adaption-studio/otaku-app-backend/actions/workflows/ci.yml/badge.svg" alt="CI & Security Pipeline" />
  </a>
  <img src="https://img.shields.io/badge/Runtime-Pure%20Bun%20%E2%89%A51.3.13-f472b6?logo=bun&logoColor=white" alt="Pure Bun" />
  <img src="https://img.shields.io/badge/TypeScript-Zero%20any%20%7C%20Zero%20unknown-3178c6?logo=typescript&logoColor=white" alt="Strict TypeScript" />
  <img src="https://img.shields.io/badge/Security-OWASP%20Top%2010%20(2025)%20%2B%20Semgrep-16a34a" alt="OWASP Top 10 2025" />
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="MIT License" />
  </a>
</p>

---

## Overview

**`otaku-serverless`** is a lightweight, high-throughput financial backend engineered using **zero Node/Express/ORM bloat**.

- **100% Non-Custodial**: Private keys, BIP-39 mnemonics, and Seed Vault signing buffers live exclusively inside the user's mobile hardware keystore (StrongBox / TEE). This backend never accepts, generates, caches, or logs private keys.
- **100% Pure Bun**: Built directly on `Bun.serve` (HTTP + WebSockets + Pub/Sub), `Bun.SQL` (PostgreSQL 17), `Bun.RedisClient` (dual Redis 7.2+ cache/queue), `Bun.S3Client` (Cloudflare R2 / S3), `Bun.cron`, WebCrypto Ed25519/HMAC, and `bun test`.
- **Zero TypeScript Cheating**: Mechanically enforced via `tsc --noEmit`, Oxlint, vendored `anti-slop`, and custom `strict-types` rules — **zero** `any`, **zero** `unknown`, **zero** type assertions (`as` / `<T>`), **zero** `!` non-null assertions, and **zero** suppression directives.
- **Hardened Against OWASP Top 10 (2025)**: Every endpoint, WebSocket upgrade, database migration, and CI pipeline enforces defense-in-depth controls verified by automated F.I.R.S.T. security regression tests and Semgrep SAST.

---

## Architecture

```mermaid
flowchart LR
  Mobile["Otaku Solana Seeker App\n(Seed Vault / StrongBox)"] -->|HTTPS + Bearer JWT| API["otaku-api\n(Bun.serve HTTP + WS)"]
  Mobile -->|WSS otaku.jwt| API

  API -->|Bun.SQL| PG["PostgreSQL 17\n(pgvector)"]
  API -->|Bun.RedisClient| RCache["Redis-Cache\n(allkeys-lru, 512MB)"]
  API -->|Bun.RedisClient| RQueue["Redis-Queue\n(noeviction + AOF)"]
  API -->|Bun.S3Client Presign| R2["Cloudflare R2\n(user-avatar)"]
  Mobile -.->|Direct Presigned PUT| R2

  API -->|Method-Allowlisted RPC| Helius["Solana RPC\n(Helius Primary + Fallback)"]
  API -->|Swap v2 + Prediction v1| Jupiter["Jupiter API\n(api.jup.ag)"]
  API -->|REST + Shared WS Relay| Phoenix["Phoenix Trade Perps\n(perp-api.phoenix.trade)"]
```

### Target Production Stack (< 4 GB RAM, Platform-Agnostic)

| Component                    | Role                                                                                      | Memory Target      |
| :--------------------------- | :---------------------------------------------------------------------------------------- | :----------------- |
| `otaku-api` (Bun)            | HTTP API, RPC Proxy, WebSocket Hub & Phoenix WS Relay                                     | ~256–512 MB        |
| `otaku-worker` (Bun)         | Background jobs, webhooks & scheduled `Bun.cron` tasks                                    | ~128–256 MB        |
| PostgreSQL 17 (`pgvector`)   | Wallets, profiles, rotating auth sessions, referrals, gamification                        | ~1.0–1.5 GB        |
| Redis-Cache (`7.2+`)         | Volatile market/quote/orderbook cache (`allkeys-lru`, diskless)                           | ~512 MB            |
| Redis-Queue (`7.2+`)         | SIWS nonces, rate limits, `Idempotency-Key` locks, `jti` revocations (`noeviction` + AOF) | ~256–512 MB        |
| Cloudflare R2 (or Garage S3) | Direct presigned avatar storage (`user-avatar`)                                           | External / ~128 MB |

---

## Implemented API & Realtime Surface

### Health & Readiness

- `GET /health/live` — Process liveness probe with hardened security headers.
- `GET /health/ready` — Dependency readiness probe (`PostgreSQL`, `Redis-Cache`, `Redis-Queue`).

### Authentication & Referrals (SIWS Ed25519)

- `POST /api/v1/auth/challenge` — Issues 128-bit CSPRNG, domain-bound SIWS challenge (`300s` TTL, single-use `GETDEL`).
- `POST /api/v1/auth/verify` — Verifies Ed25519 signature; returns `404 WALLET_NOT_FOUND` for unregistered wallets.
- `POST /api/v1/wallet/register` — Registers a new non-custodial wallet and issues a `15m` access JWT + rotating refresh token.
- `POST /api/v1/auth/refresh` — Single-use refresh-token rotation with token-family replay detection (revokes entire family on reuse).
- `POST /api/v1/auth/logout` — Revokes access `jti` and current session.
- `DELETE /api/v1/auth/delete-account` — Transactional account deletion and session revocation.
- `POST /api/v1/referral/validate` — Validates a referral code (`Redis-Cache` backed).
- `POST /api/v1/referral/register` — Idempotent, atomic referral claim with self-referral guard & point awards.
- `GET /api/v1/referral/me` — Authenticated user's referral code, count, and earned points.

### User Profile, Cloudflare R2 Avatars & Gamification

- `GET /api/v1/user/profile` & `PATCH /api/v1/user/profile` — Profile metadata, username, locale, currency, and alert preferences.
- `GET /api/v1/user/username/check?username=...` — Case-insensitive username availability check.
- `POST /api/v1/user/avatar/presign` — Generates a `120s` Cloudflare R2 SigV4 `PUT` URL via native `Bun.S3Client` (`jpeg`/`png`/`webp`, `<= 5 MB`, wallet-scoped key).
- `POST /api/v1/user/avatar/confirm` — Verifies wallet ownership & S3 object size via `HEAD`, saves public URL, and removes replaced avatars.
- `GET /api/v1/gamification/stats`, `GET /api/v1/gamification/rank`, `GET /api/v1/gamification/leaderboard` — User points, rank, tier, and leaderboard.

### Zero-Polling Portfolio, NFTs, Wallet History, `.sol` Domains & Helius Webhooks

- `GET /api/v1/portfolio` (`?no_cache=true`) — Fetches wallet token & NFT/cNFT holdings via Helius DAS `getAssetsByOwner` (`60m` cache invalidated automatically on transaction webhooks), values tokens from **shared CoinGecko Pro Redis cache** (`90s` TTL, up to `500` mints/batch + Onchain DEX fallback), and enriches Solana NFT collections with CoinGecko `/nfts/{id}` floor prices (`1h` cache).
- `GET /api/v1/portfolio/balance-history` — 7-day portfolio USD time series recorded via zero-RPC-cost write-behind snapshots.
- `GET /api/v1/nfts/collections/:id` — CoinGecko Pro Solana NFT collection floor price, 24h volume, market cap, banner, and social links.
- `GET /api/v1/wallet/transactions` (`?limit=20&before=<cursor>`) — Decoded SOL & SPL transfer history via Helius Parsed Events (`POST /v1/parsed-events/transaction-history`).
- `GET /api/v1/wallet/resolve-domain` (`?domain=vitalik.sol`) — Pure-Bun on-chain Bonfida SNS Name Registry PDA derivation & resolution (`24h` cache).
- `POST /api/v1/webhooks/solana` — Constant-time authenticated Helius Enhanced Webhook receiver (auto-synced on wallet signup/deletion across `100,000`-address shards) that evicts stale wallet caches and pushes `wallet.portfolio.invalidate` over WebSockets.

### Market Discovery & Token Lists (CoinGecko Pro + Jupiter Tokens v2)

- `GET /api/v1/market/trending`, `/gainers`, `/volume`, `/stocks`, `/market-cap`, and `GET /api/v1/new-tokens` — Global `Redis-Cache` backed (`60s–180s` TTL + `15m` stale-on-error fallback) Solana token discovery with `audit.isSus` scam-token filtering and automatic 11-currency conversion (`USD`, `SOL`, `EUR`, `GBP`, `JPY`, `NGN`, `INR`, `BRL`, `VND`, `PHP`, `PKR`).

### Curated Solana dApp Directory & Expo Push Notifications

- `GET /api/v1/dapps/explore`, `GET /api/v1/dapps/list`, `GET /api/v1/dapps/categories`, `POST /api/v1/dapps/visit` — 46-dApp curated Solana catalog with category filtering, search, and visit-ranked discovery (strictly allowlisted catalog domains).
- `POST /api/v1/push/register` & `POST /api/v1/push/unregister` — Authenticated Expo Push device token management with automatic `DeviceNotRegistered` pruning and `transactionAlerts` preference enforcement via `otaku-worker` (`Redis Streams` + `Bun.cron`).

### AI Assistant, Structured Output Tool Calling, Chat History & Memory (Vercel AI SDK + Azure AI Foundry)

- `POST /api/v1/chat` — Authenticated SSE streaming assistant (`ai` + `@ai-sdk/openai` targeting Azure AI Foundry OpenAI v1 `/openai/v1` with `deepseek-v4-pro`). Streams structured `Output.object({ schema: otakuAgentResponseSchema })` envelopes (`chat`, `token_info`, `token_list`) and executes 9 non-custodial tools powered by CoinGecko Pro, Helius DAS, Jupiter Tokens v2, and Bonfida SNS (`agentMemory`, `getMarketData`, `getTokenDetails`, `searchTokens`, `checkTokenSafety`, `analyzeWallet`, `getWalletTransactionHistory`, `resolveSolanaDomain`, `getNftCollection`).
- `GET / POST /api/v1/chats`, `GET / DELETE /api/v1/chats/:id`, `POST /api/v1/chats/:id/sync` — Persistent per-wallet chat sessions and UI message history in PostgreSQL.
- `GET / PUT / DELETE /api/v1/ai/memory` — Persistent per-wallet AI memory namespace.

### Docker Deployment (Render, Railway, Coolify, Fly.io, or Any Container Host)

This repository ships a single, platform-agnostic multi-stage [Dockerfile](./Dockerfile) (`oven/bun:1.3.13-slim`, non-root `bun` user). Deploy `otaku-api` and `otaku-worker` as independent services with your managed PostgreSQL 17 and Redis 7.2+ databases:

```bash
# Build once
docker build -t otaku-serverless .

# Run database migrations (release / pre-deploy command)
docker run --rm --env-file .env otaku-serverless bun src/entrypoints/migrate.ts

# Run API service (default CMD, honors $PORT)
docker run -p 3000:3000 --env-file .env otaku-serverless

# Run Background Worker service (separate container / service)
docker run --env-file .env otaku-serverless bun src/entrypoints/worker.ts
```

- **Render / Railway / Coolify**: Point your API service at `Dockerfile` (default command), your Worker service at the same `Dockerfile` with start command `bun src/entrypoints/worker.ts`, and set `bun src/entrypoints/migrate.ts` as your pre-deploy / release command.
- **Single vs. Split Redis**: Setting only `REDIS_URL` works out of the box on Render/Railway; optionally set `REDIS_CACHE_URL` (`allkeys-lru`) and `REDIS_QUEUE_URL` (`noeviction` + AOF) to isolate cache from queues.

### Secured Solana JSON-RPC Proxy

- `GET /api/v1/wallet/rpc-url` & `POST /api/v1/rpc/token` — Exchanges a Bearer JWT for a short-lived (`300s`), HMAC-scoped RPC gateway URL without exposing upstream Helius keys.
- `POST /api/v1/rpc` — Authenticated JSON-RPC proxy featuring:
  - Strict method allowlist (blocks `getProgramAccounts`, admin, and heavy-scan abuse with `403`).
  - Automatic **SIMD-0385** `maxSupportedTransactionVersion: 1` injection on `getTransaction`.
  - `<= 400ms` single-flight `getLatestBlockhash` coalescing (`solana-dev`).
  - Automatic primary (Helius) → fallback failover with `10s` `AbortSignal.timeout`.

### Jupiter Swap v2 (`https://api.jup.ag/swap/v2`)

- `POST /api/v1/token/quote` — Cached (`5s`) swap quote via `GET /swap/v2/order`.
- `POST /api/v1/token/swap` — Builds unsigned swap transaction with `taker` derived strictly from verified JWT.
- `POST /api/v1/token/submit-transaction` — Idempotent execution via `POST /swap/v2/execute` (or direct Solana RPC broadcast for plain transfers), pushing live `wallet.portfolio.invalidate` WebSocket events.

### Jupiter Prediction Market v1 (`https://api.jup.ag/prediction/v1`)

- `GET /api/v1/prediction-markets` — Cached (`15s`) event discovery, live/trending filters, and keyword search.
- `GET /api/v1/prediction-markets/:id` — Cached (`10s`) event/market detail with automatic event → market fallback.
- `GET /api/v1/prediction-markets/positions` — Authenticated user positions (JWT-derived `ownerPubkey`).
- `POST /api/v1/prediction-markets/orders`, `/orders/quote`, `/orders/build` — Quotes and builds unsigned YES/NO buy or sell order transactions (wallet-scoped quote cache).
- `POST /api/v1/prediction-markets/orders/submit` — Idempotent signed order execution via `POST /prediction/v1/execute`.
- `POST /api/v1/prediction-markets/positions/:positionPubkey/close` & `/claim` — Unsigned close-position and payout-claim transactions.

### Phoenix Trade Perpetuals (`https://perp-api.phoenix.trade`)

- `GET /api/v1/perps/markets` — Cached (`10s`) perpetual markets & latest stats snapshot.
- `GET /api/v1/perps/markets/:symbol/orderbook`, `/candles`, `/funding` — Cached orderbooks (`2s`), OHLCV candles (`10s`), and funding overviews (`15s`).
- `GET /api/v1/perps/trader/state` & `/trader/orders` — Authenticated trader positions, margin state, and paginated order history.
- `POST /api/v1/perps/register/build` & `/register/submit` — Delegated trader onboarding (`/v1/exchange/build-register-ixs` & `/send-register-ixs`).
- `POST /api/v1/perps/orders/{market,limit,stop-loss,cancel}` — Idempotent unsigned isolated perp order & conditional order builders (`/v1/ix/*`) with JWT-enforced `authority`.

### Native Bun WebSocket Live Streams

- `GET /api/v1/realtime/wallet` & `GET /api/v1/realtime/streams` — Authenticated via `Sec-WebSocket-Protocol: otaku.<jwt>` or `Authorization: Bearer <jwt>` (with `jti` revocation and CSWSH `Origin` allowlist checks prior to upgrade):
  - Raw `"ping"` / `"pong"` heartbeats.
  - `?lastEventId=...` replay from a bounded per-wallet event buffer.
  - Live `wallet.portfolio.invalidate` events pushed after swaps, predictions, and perp actions.
  - Shared, ref-counted upstream relay to `wss://perp-api.phoenix.trade/v1/ws` supporting `l2Book`, `fills`, `candles`, `allMids`, `marketStatsV2`, and JWT-bound `traderState` channels (max `16` streams per socket, `4 KB` frame cap).

---

## Quick Start

### Prerequisites

- [Bun](https://bun.sh) `>= 1.3.13`
- PostgreSQL `17` (`pgvector` recommended)
- Redis `7.2+` (one shared instance for local dev, or separate cache & queue instances in production)
- Cloudflare R2 (or local Garage / MinIO S3 bucket)

### 1. Clone & Install

```bash
git clone https://github.com/adaption-studio/otaku-app-backend.git
cd otaku-app-backend
bun install
```

> `bun install` automatically runs `scripts/setup-hooks.ts` to activate `.githooks/` (`pre-commit` lint and `pre-push` lint + typecheck + test + audit).

### 2. Configure Environment

```bash
cp .env.example .env
```

Edit `.env` with your local PostgreSQL, Redis, Cloudflare R2 (`S3_REGION=auto`, `S3_BUCKET=user-avatar`), Solana RPC (Helius), Jupiter, and Phoenix settings. Never commit `.env`.

### 3. Run Database Migrations & Start Services

```bash
bun run db:migrate     # Advisory-locked PostgreSQL migrations with SHA-256 checksum verification
bun run dev:api        # Start HTTP + WebSocket API server with hot reload
bun run dev:worker     # Start background cron & queue worker
```

---

## Quality Gates & Security Pipeline

All local hooks and GitHub Actions CI jobs enforce identical gates:

```bash
bun run lint           # Oxlint + vendored anti-slop + strict-types (0 warnings, 0 errors)
bun run lint:fix       # Autofix formatting & spacing
bun run typecheck      # Strict TypeScript 7 verification (tsc --noEmit)
bun run test:coverage  # F.I.R.S.T. unit, E2E & OWASP regression suite (>= 85% coverage gate)
bun run audit          # Supply-chain vulnerability scan (bun audit)
bun run pre-push       # Full local gate executed automatically on git push
```

CI ([.github/workflows/ci.yml](./.github/workflows/ci.yml)) runs SHA-pinned actions with least-privilege permissions across three parallel jobs:

1. **Pure-Bun Lint, Typecheck & Coverage** (`bun install --frozen-lockfile`, `lint`, `typecheck`, `test:coverage`).
2. **Supply-Chain & Dependency Vulnerability Scan** (`bun audit` + `dependency-review-action` with permissive license allowlist on PRs + weekly scheduled scans + Dependabot with 7-day cooldown).
3. **Semgrep SAST & OWASP Top 10 Scan** (digest-pinned `semgrep/semgrep:1.189.0` running `p/default`, `p/owasp-top-ten`, `p/typescript`, `p/secrets`, `p/security-audit`, and custom project rules in [.semgrep.yml](./.semgrep.yml) with SARIF upload to GitHub Code Scanning).

---

## Contributing

Read [AGENTS.md](./AGENTS.md) before opening a pull request. Every contribution must adhere to:

- **Pure Bun** runtime primitives only.
- **Zero TypeScript cheating** (no `any`, `unknown`, `as`, `!`, or suppression comments).
- **Clean Code** dependency direction (`transport` → `application` → `domain` ← `infrastructure`).
- **OWASP Top 10 (2025)** post-implementation security audit & F.I.R.S.T. regression tests.

---

## License

Licensed under the [MIT License](./LICENSE).
