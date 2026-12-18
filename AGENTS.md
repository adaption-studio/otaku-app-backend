# AGENTS.md

Authoritative engineering constitution for **`otaku-serverless`** — the open-source, high-performance, non-custodial backend powering the Otaku Solana Seeker mobile wallet.

Every contributor and AI coding agent MUST read and obey these rules before writing, modifying, or reviewing any file in this repository.

---

## 1. Product Scope & Open-Source Standards

- **100% Non-Custodial User Seed Vault**: User private keys, BIP-39 mnemonics, Seed Vault tokens, and primary wallet signing buffers exist exclusively inside the mobile device's hardware keystore (StrongBox / TEE). This backend **never** accepts, generates, logs, caches, or stores user Seed Vault private keys.
- **Autonomous Agent Server Wallets (`/api/v1/agents*`)**: User-deployed autonomous monitoring/trading agents run inside `otaku-worker` as lightweight coroutines dispatched via Redis Streams, Helius webhooks, CoinGecko intelligence, Jupiter Swap v2, and Vercel AI SDK v7. Each agent is provisioned an isolated **Coinbase CDP Server Wallet** (`@coinbase/cdp-sdk`), strictly separate from the user's non-custodial wallet, with JWT-enforced withdrawals back to the owner's public key only. AI assistant chat/voice remains `/api/v1/chat`, `/api/v1/chats*`, `/api/v1/ai/voice`, and `/api/v1/ai/memory`.
- **Open-Source Hygiene**:
  - Zero hardcoded API keys, RPC URLs with embedded tokens, webhook secrets, internal IPs, or personal data anywhere in source, tests, fixtures, or commit history.
  - Every environment variable must be documented in `.env.example` with safe placeholder values and validated at startup.
  - Preserve third-party licenses and provenance notices (including `tools/oxlint/anti-slop/vendor/**` and `UPSTREAM.md`).
- **Resource Budget**: The full production stack (`otaku-api`, `otaku-worker`, PostgreSQL 17, Redis 7.2+, and S3-compatible object storage) must remain platform-agnostic (deployable via Docker on Render, Railway, Coolify, Fly.io, or any container host) and run comfortably within **< 4 GB total RAM**.

---

## 2. Pure Bun Mandate

**Bun (`>= 1.3.13`) is the sole runtime, server, database driver, cache driver, object-storage client, scheduler, bundler, test runner, and package manager.**

| Concern | Required Pure-Bun Primitive | Forbidden Alternatives |
| :--- | :--- | :--- |
| Package Manager & Lockfile | `bun install`, `bun add`, `bun audit`, `bun.lock` | `npm`, `npx`, `yarn`, `pnpm`, `package-lock.json`, `pnpm-lock.yaml` |
| HTTP, Routing & SSE | `Bun.serve({ routes, fetch, error })`, `BunRequest<Path>`, `server.timeout(req, 0)` | `express`, `fastify`, `koa`, `nestjs`, `node:http` servers |
| WebSockets & Pub/Sub | `Bun.serve({ websocket })`, `server.upgrade()`, `ServerWebSocket<T>`, `server.publish()` | `ws`, `socket.io`, `uWebSockets.js` npm wrappers |
| PostgreSQL 17 (`pgvector`) | `Bun.SQL` (`import { SQL } from "bun"`) tagged templates & `sql.begin()` transactions | `pg`, `typeorm`, `prisma`, `sequelize`, raw string-concatenated SQL |
| Redis 7.2+ (Cache, Streams, Pub/Sub) | `Bun.RedisClient` (`import { RedisClient } from "bun"`), `.duplicate()`, `.send()` | `ioredis`, `redis` (`node-redis`), `bullmq` Node socket stacks |
| S3 Object Storage (Garage / MinIO / R2) | `Bun.S3Client` (`import { S3Client } from "bun"`), synchronous `.presign()` | `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`, `minio` SDK |
| Cron & Scheduled Jobs | `Bun.cron(schedule, handler, { tz: "UTC" })` (`using` `CronJob`) | `node-cron`, `cron`, external crontab wrappers |
| Cryptography & Hashing | WebCrypto `crypto.subtle` (Ed25519, HMAC-SHA256), `Bun.CryptoHasher`, `Bun.password`, `Bun.randomUUIDv7()` | `bcrypt`, `jsonwebtoken`, `uuid`, `axios` |
| Testing | `bun test` (`bun:test`) | `jest`, `vitest`, `mocha`, `ts-node` |

---

## 3. Strict TypeScript — Zero `any`, Zero `unknown`, Zero Type Cheating

Type safety in a financial backend is non-negotiable and mechanically enforced by `tsc` (`bun run typecheck`), `anti-slop`, and `tools/oxlint/strict-types`.

### Strictly Forbidden Constructs

1. **Zero `any`**: Never write `any`, `Array<any>`, `Promise<any>`, or `Record<K, any>`.
2. **Zero `unknown`**: Never write `unknown` in parameters, return types, variables, generics, catch clauses, or type aliases.
3. **Zero Type Assertions / Casts**: Never write `value as SomeType`, `value as const`, or `<SomeType>value`. Use `satisfies` to verify conformance without casting or widening.
4. **Zero Non-Null Assertions**: Never write `value!`. Handle optionality explicitly through control-flow narrowing or discriminated unions.
5. **Zero Compiler Directives**: Never write `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, `eslint-disable`, or `oxlint-disable`.
6. **Zero Broad Bag Types**: Never use `object`, `Function`, `{}` as a value type, or open-ended untyped dictionaries.
7. **Zero Runtime `typeof` Type Laundering**: Do not scatter `typeof x === "string"` across domain logic (`anti-slop/no-runtime-typeof`). Decode untrusted payloads once at the I/O boundary into typed domain values.
8. **Zero `"shape"` in Identifiers**: Never use the substring `shape` in any variable, function, class, or type name (`anti-slop/no-shape-in-symbol-names`); name symbols for their domain role (`Contract`, `Payload`, `Schema`, `Envelope`).

### Required Idioms Instead

- **Decode at the Boundary**: Validate every external input (`req.json()`, URL search params, headers, `Bun.env`, `Bun.SQL` rows, `RedisClient` replies, third-party HTTP/WS payloads) at the adapter boundary using `zod` schemas (`schema.safeParse(...)`), immediately returning a typed domain value or a typed `Result<T, E>`.
- **Implicit Catch + `instanceof`**: Write `catch (error)` with **no** type annotation and narrow via `error instanceof AppError` or `error instanceof Error`.
- **Linear Pipelines**: Avoid `.filter(...).map(...)` double allocation (`anti-slop/no-array-filter-map`) and quadratic spread/copy reducers (`oxc/no-accumulating-spread`, `anti-slop/no-reduce-accumulator-copy`). Mutate a fresh local array/map inside a single loop or use iterator helpers.

---

## 4. Clean Code Craftsmanship (`martin-clean-code`)

Apply Robert C. Martin's Clean Code principles across every module:

1. **Boy Scout Rule & LeBlanc's Law**: Leave every touched file cleaner than you found it. *Later equals never* — do not defer cleanup behind `TODO` hacks.
2. **Small, Focused Functions (SRP & Stepdown Rule)**:
   - Every function does **one thing** at **one level of abstraction**.
   - Files read top-down like newspaper articles: high-level policy at the top, lower-level steps beneath.
   - **0–2 parameters preferred**. When a function needs 3+ inputs, accept a single named domain command/query object. **Never use boolean flag parameters** — split into two intention-revealing functions instead.
   - **Command-Query Separation (CQS)**: A method either mutates state or answers a question, never both.
3. **Intention-Revealing Naming**:
   - Classes/types are domain nouns (`ChallengeNonceStore`, `SwapQuoteUseCase`); functions are precise verbs (`issueChallenge`, `verifyEd25519Signature`).
   - No encodings (`IWalletRepo`, `m_token`, `dataObj`), no disinformation, one word per concept across the codebase (`fetch` vs `find` vs `resolve` used consistently).
4. **Comments & Dead Code**:
   - Express intent through naming and structure rather than explanatory comments.
   - Comments are reserved strictly for non-obvious security invariants, protocol wire formats, or external API quirks.
   - **Delete commented-out code and unused exports immediately** — Git preserves history.
5. **Never Return `null`; Never Pass `null` in Domain Logic**:
   - Return discriminated `Result<T, E>` / `Option<T>` objects, Special Case objects, or empty `readonly` arrays at domain boundaries instead of `null`. (Adapters interacting with `Bun.RedisClient` or `Bun.serve` convert external `null` immediately at the boundary.)
6. **Boundaries & Wrapping Third-Party APIs**:
   - Wrap Jupiter, CoinGecko, Phoenix Trade, Vercel AI SDK, Solana RPC, and Expo Push behind narrow domain ports (`src/domain/*/ports.ts`) implemented by concrete adapters (`src/infrastructure/*`).
   - Vendor DTOs and HTTP status quirks never leak past `src/infrastructure/*`.
   - Pin third-party contract assumptions with **learning tests**.
7. **Separate Construction from Use (Dependency Injection)**:
   - Domain and application modules **never** instantiate infrastructure clients (`new SQL()`, `new RedisClient()`, `new S3Client()`) or read `Bun.env`.
   - Construction happens exclusively in composition roots (`src/entrypoints/api.ts`, `src/entrypoints/worker.ts`, and test harnesses).
   - **Never mock modules** (`mock.module` is banned by `anti-slop/no-module-mocking`). Inject fake/in-memory port implementations in tests.
8. **F.I.R.S.T. Testing & Simple Design**:
   - Every feature ships with **Fast, Independent, Repeatable, Self-Validating, Timely** unit/integration tests (`bun test`), asserting one domain concept per test through readable test builders.
   - Follow the **Four Rules of Simple Design**: (1) Passes all tests, (2) Zero duplication (DRY), (3) Expresses intent clearly, (4) Minimizes unnecessary classes and methods.

---

## 5. Directory Architecture

```text
.
├── .github/
│   ├── dependabot.yml               # Weekly Bun + GitHub Actions updates (7-day cooldown)
│   └── workflows/
│       └── ci.yml                   # SHA-pinned CI: tests, bun audit & digest-pinned Semgrep SAST
├── .githooks/                       # Pure-Bun pre-commit (lint) & pre-push gates (LF enforced)
├── .gitattributes                   # LF enforcement for hooks, shell scripts & SQL migrations
├── .semgrep.yml                     # Custom non-custodial & OWASP Top 10 Semgrep rules
├── AGENTS.md                        # Engineering constitution (this file)
├── README.md                        # Public open-source documentation & API reference
├── image/                           # Brand assets (otaku-logo.png)
├── package.json                     # Pure-Bun scripts & minimal dependencies
├── bun.lock                         # Text lockfile (sole lockfile)
├── bunfig.toml                      # Hardened Bun config (7-day minimumReleaseAge, 85% coverage)
├── tsconfig.json                    # Strict TypeScript 7 Bun configuration
├── .oxlintrc.json                   # Oxlint + anti-slop + strict-types config
├── .env.example                     # Documented environment contract (placeholders only)
├── scripts/
│   ├── lint.ts                      # Pure-Bun Oxlint runner with Node TS plugin support
│   └── setup-hooks.ts               # Pure-Bun Git core.hooksPath installer (prepare hook)
├── tools/
│   └── oxlint/
│       ├── anti-slop/               # Vendored anti-slop ruleset (preserve provenance)
│       └── strict-types/            # Project rule banning any, unknown, casts, !, ts-ignore
└── src/
    ├── shared/                      # Result/Option, AppError, strict recursive JsonValue schemas
    ├── config/                      # Startup env schema decoding (sole reader of Bun.env)
    ├── security/                    # Base58, SIWS Ed25519, JWT HS256, Scoped RPC tokens, HMAC, headers
    ├── domain/                      # Pure ports & value objects (auth, health, perps, prediction, profile, realtime, referral, rpc, shared, swap)
    ├── application/                 # Pure use cases orchestrating domain ports (zero I/O imports)
    ├── infrastructure/              # Bun.SQL (postgres/), Bun.RedisClient (redis/), Bun.S3Client (storage/), Solana RPC, Jupiter, Phoenix, logging, memory/
    ├── transport/                   # Bun.serve HTTP routes (http/) & native WebSocket hub (ws/realtimeHub.ts)
    ├── entrypoints/                 # Composition roots: api.ts, worker.ts & migrate.ts
    └── __tests__/                   # F.I.R.S.T. unit, contract, E2E & OWASP regression suites
```

**Dependency Rule**: `transport` → `application` → `domain` ← `infrastructure`. `domain` and `application` depend only on `shared` and inward types — never on `infrastructure`, `transport`, or `config`.

---

## 6. OWASP Top 10 (2025) Mandatory Security Controls

Consult `.agents/skills/owasp-top-10/SKILL.md` and `references/01..10` whenever touching auth, networking, persistence, webhooks, or error handling:

- **A01:2025 Broken Access Control**:
  - Deny by default: every `/api/v1/*` route and WebSocket upgrade requires verified Bearer JWT (`or otaku.<jwt>` subprotocol) authentication unless explicitly registered in the public route table.
  - Derive wallet ownership (`walletId`, `publicKey`, `taker`, `ownerPubkey`, `authority`, and `traderState` WS subscriptions) strictly from the verified JWT subject — never trust client-supplied wallet fields in body/query (IDOR prevention).
  - Restrict CORS origins and browser WebSocket `Origin` headers (CSWSH prevention) to explicit allowlists; reject wildcard `*` on authenticated endpoints.
  - Keep `TRUST_PROXY_HEADERS=false` by default so spoofed `CF-Connecting-IP` / `X-Forwarded-For` headers cannot bypass IP rate limits unless explicitly enabled behind a trusted reverse proxy.
  - Enforce an explicit Solana JSON-RPC method allowlist on `/api/v1/rpc` and wallet-scoped key prefixes (`avatars/<walletId>/...`) on S3 avatar confirmations.
- **A02:2025 Security Misconfiguration**:
  - Apply hardened response headers on every HTTP response (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Strict-Transport-Security`, `Cache-Control: no-store` on authenticated responses, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`).
  - Fail fast on boot if any required secret or connection URL is missing, weak (`< 32 bytes` entropy for signing keys), or uses a `change_me_` placeholder in production (including S3 credentials).
  - Enforce explicit `maxRequestBodySize` on `Bun.serve`, streaming per-route payload caps (`64 KB` JSON / `128 KB` RPC) before buffering, and bounded WebSocket frames (`4 KB` / max `16` dynamic topics per socket).
- **A03:2025 Software Supply Chain Failures**:
  - Commit `bun.lock` and install in CI/Docker with `bun install --frozen-lockfile`.
  - Enforce `minimumReleaseAge = 604800` (7 days) in `bunfig.toml` and Dependabot cooldowns; pin GitHub Actions to full commit SHAs and container scanners (`semgrep/semgrep`) to immutable digests.
  - Run `bun audit` and Semgrep SAST in CI and pre-push; pin `oxlint` and `@oxlint/plugins` to identical exact versions.
- **A04:2025 Cryptographic Failures**:
  - Verify Solana wallet ownership with WebCrypto **Ed25519** over domain-bound SIWS challenge messages.
  - Hash refresh tokens with **SHA-256 / Argon2id** (`Bun.CryptoHasher` / `Bun.password`) before PostgreSQL storage — never store raw refresh tokens.
  - Compare MACs, webhook signatures, and secrets exclusively in constant time (`crypto.timingSafeEqual`).
- **A05:2025 Injection & SSRF**:
  - Execute all SQL exclusively via `Bun.SQL` tagged template literals (`sql\`SELECT ... WHERE id = ${id}\``); never interpolate raw strings into SQL.
  - Enforce strict Zod input validation (length caps, Base58 regex for Solana pubkeys/signatures, positive decimal bounds for token amounts) at every HTTP/WS boundary.
  - Outbound `fetch()` calls may connect **only** to configured upstream origins (Jupiter, CoinGecko, Phoenix, Solana RPC, LLM provider, Expo Push) — never fetch user-supplied URLs directly (SSRF prevention).
- **A06:2025 Insecure Design**:
  - Enforce fixed/sliding-window rate limits in `Redis-Queue` per IP and per `walletId` across every auth, profile, RPC proxy, swap, prediction, perp, and AI endpoint.
  - Enforce payload-bound `Idempotency-Key` locks (`SET key value EX 86400 NX` bound to SHA-256 request payload hash, rejecting mismatched replays with `409 CONFLICT`) on all mutating endpoints.
  - Isolate `Redis-Cache` (`allkeys-lru`) from `Redis-Queue` (`noeviction` + AOF) so cache spikes cannot drop jobs, auth nonces, or rate-limit counters.
- **A07:2025 Authentication Failures**:
  - SIWS challenges use 128+ bits of CSPRNG entropy, bind domain + timestamp + expiration (`300s` TTL), and are consumed atomically on first verification (`GETDEL`).
  - Access tokens are short-lived (`15m`, `expiresIn: 900`) with `jti` revocation check; refresh tokens rotate on every `/auth/refresh` call with token-family reuse detection that revokes the entire session family on replay.
  - Scoped Solana RPC gateway tokens (`RPC_TOKEN_SECRET`, `300s` TTL) are verified in constant time and never expose upstream Helius API keys.
- **A08:2025 Software or Data Integrity Failures**:
  - Verify cryptographic HMAC signatures and timestamp replay windows on all inbound webhooks (`/api/v1/webhooks/solana`, `/api/v1/webhooks/coingecko`) over the **raw** request bytes before JSON parsing.
  - Verify migration SQL SHA-256 checksums under PostgreSQL advisory locks, and verify uploaded S3 avatar existence and byte size via `HEAD` before committing CDN URLs.
- **A09:2025 Security Logging & Alerting Failures**:
  - Emit structured JSON logs with `requestId`, `timestamp`, `level`, `event`, `statusCode`, and `durationMs`.
  - Log all auth failures (`security.access_denied`), refresh-token reuse detections, webhook signature failures, and rate-limit blocks (`security.rate_limited`).
  - **Redaction Rule**: Never log `Authorization` headers, `otaku.<jwt>` subprotocols, `?api-key=` / `?token=` query secrets, refresh tokens, push tokens, or user chat bodies.
- **A10:2025 Mishandling of Exceptional Conditions**:
  - Wrap all multi-step database mutations in `sql.begin()` transactions that roll back completely and fail closed on error.
  - Install a central HTTP & WebSocket error boundary that logs internal diagnostics privately while returning sanitized, stable `{ success: false, error, code, requestId }` envelopes — **never** expose stack traces, SQL errors, or upstream API keys to clients.
  - Always set `AbortSignal.timeout(...)` on outbound upstream `fetch()` calls and release connections/streams in `finally` blocks.

### 6.1 Mandatory Post-Implementation Security Audit Protocol

After **every** new feature, endpoint, adapter, or schema implementation — and **before** reporting the task as Done — the agent MUST perform an explicit **OWASP Top 10 (2025) Codebase Audit**:

1. **Load & Cross-Check**: Consult [.agents/skills/owasp-top-10/SKILL.md](./.agents/skills/owasp-top-10/SKILL.md) and the relevant normative checklists (`references/01-broken-access-control.md` through `references/10-mishandling-exceptional-conditions.md`).
2. **Audit Every Touched File Against `A01:2025`–`A10:2025`**:
   - Verify access control & trust boundaries (proxy headers, JWT subject ownership, CORS).
   - Verify payload size limits before buffering, secret/entropy guards, and dependency hygiene.
   - Verify constant-time crypto, single-use tokens/nonces, parameterized SQL, SSRF allowlists, rate-limit coverage on every route, idempotency payload binding, log redaction, and fail-closed transaction rollbacks.
3. **Remediate & Add Regression Tests Immediately**: Fix every identified weakness and add F.I.R.S.T. security regression tests in the same turn before finishing.
4. **Report Audit Matrix**: Include a concise `A01`–`A10` audit summary in the completion response confirming what was verified and hardened.

---

## 7. Solana Protocol Rules (`solana-dev`)

- Always pass `maxSupportedTransactionVersion: 1` when querying transactions/blocks on Solana RPC (SIMD-0385 Transaction v1 compatibility).
- Never cache `getLatestBlockhash` for longer than **30 seconds** (`<= 400ms` single-flight coalescing on the RPC proxy; `<= 30s` on server-built transactions).
- Account for standard ATA rent (`2,039,280 lamports`) in any sponsored/gasless fee quote so the platform never incurs a net SOL deficit.

---

## 8. Commands & Definition of Done

A change is **Done** only when all CLI checks pass with zero warnings/errors, formatting is idempotent, **and** the Section 6.1 OWASP Top 10 (2025) post-implementation audit passes with zero open findings:

```bash
bun install                  # Install dependencies from bun.lock & configure .githooks/
bun run hooks:install        # Re-install pure-Bun Git pre-commit & pre-push hooks
bun run db:migrate           # Run advisory-locked, checksum-verified PostgreSQL migrations
bun run lint                 # Oxlint + anti-slop + strict-types check
bun run lint:fix             # Autofix readable spacing & verify idempotency
bun run typecheck            # Strict TypeScript compiler verification (tsc --noEmit)
bun run test:coverage        # F.I.R.S.T. unit, E2E & OWASP regression suite (>= 85% coverage)
bun run audit                # Supply-chain vulnerability check (bun audit)
bun run pre-push             # Full local gate executed automatically on git push
```
