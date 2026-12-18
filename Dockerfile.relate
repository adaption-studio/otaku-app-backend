# =============================================================================
# Relate by Neo4j Sidecar (Private Railway Service for Agent & Chat Memory)
# Speaks Neo4j Query API v2 (/db/neo4j/query/v2) over HTTP on internal port 7474.
# =============================================================================

FROM debian:bookworm-slim

ENV DO_NOT_TRACK=1 \
    PORT=7474

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl openssh-client \
    && curl -sSfL https://relatedb.ai/install.sh | bash \
    && mv /root/.local/bin/relate /usr/local/bin/relate \
    && chmod 0755 /usr/local/bin/relate \
    && relate --version \
    && apt-get purge -y --auto-remove curl openssh-client \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data

EXPOSE 7474

CMD ["sh", "-c", "test -n \"${RELATE_AUTH}\" || { echo 'RELATE_AUTH must be set to user:password' >&2; exit 1; }; exec relate serve --host 0.0.0.0 --http \"${PORT:-7474}\" --database /data/otaku-memory --auth \"${RELATE_AUTH}\""]
