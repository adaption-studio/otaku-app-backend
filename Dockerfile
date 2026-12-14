# =============================================================================
# Otaku Serverless — Pure-Bun Multi-Stage Production Dockerfile
# Targets both otaku-api (default) and otaku-worker (command override).
# =============================================================================

FROM oven/bun:1.3.13-slim AS deps
WORKDIR /app

COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile --production --ignore-scripts

FROM oven/bun:1.3.13-slim AS runner
WORKDIR /app

ENV NODE_ENV=production \
    APP_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000

COPY --from=deps --chown=bun:bun /app/node_modules ./node_modules
COPY --chown=bun:bun package.json bun.lock bunfig.toml tsconfig.json ./
COPY --chown=bun:bun src ./src

USER bun

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD bun -e 'fetch("http://127.0.0.1:" + (process.env.PORT || "3000") + "/health/live").then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))'

CMD ["bun", "src/entrypoints/api.ts"]
