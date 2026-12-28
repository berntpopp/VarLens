# syntax=docker/dockerfile:1.7
# VarLens — web build container.
#
# Multi-stage:
#   1. builder — installs build dependencies and produces the web bundle.
#   2. production-deps — installs only production dependencies, reuses the
#      builder's Node-ABI SQLite binary, and probes the final dependency tree.
#   3. runtime — minimal image carrying the bundle plus the production
#      modules that the bundle keeps external (fastify, pg,
#      better-sqlite3-multiple-ciphers, @node-rs/argon2, nanoid).
#
# Node version matches .nvmrc; Debian (bookworm-slim) is chosen over Alpine
# because better-sqlite3-multiple-ciphers ships glibc prebuilds. Switching
# to Alpine would require an in-image rebuild step. Dependabot updates the digests.
#
# Internal port is fixed at 8080. Operators that need a different external
# port should remap it in the runtime platform or reverse proxy rather than
# overriding VARLENS_WEB_PORT inside the container. EXPOSE and HEALTHCHECK
# are pinned to 8080 here.

# ---- Stage 1: builder -----------------------------------------------------
FROM node:24.15.0-bookworm-slim@sha256:4e6b70dd6cbfc88c8157ba19aa3d9f9cce6ba4703576d55459e45efcbc9c5f5d AS builder

WORKDIR /app

# Native deps for any optional rebuilds.
RUN apt-get update \
 && apt-get upgrade -y \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
# Skip the repo's own postinstall (it runs `@electron/rebuild` for the
# desktop ABI, which is wrong for the web container) but explicitly rebuild
# the native modules we actually need so prebuild-install fetches their
# .node binaries for system Node 24's ABI.
RUN npm ci --ignore-scripts \
 && npm rebuild better-sqlite3-multiple-ciphers @node-rs/argon2

COPY resources/gene_reference.db ./resources/gene_reference.db
COPY resources/brand/ ./resources/brand/
COPY src/ ./src/
COPY scripts/web/ ./scripts/web/
COPY vite.web.config.ts vite.web-renderer.config.ts tsconfig*.json ./
# Cache mounts persist only in a retained builder; type=gha exports layer cache,
# not this mount's payloads. Unchanged builds still reuse the entire build layer.
RUN --mount=type=cache,id=varlens-precompress,target=/app/.cache/precompress,sharing=locked \
    VARLENS_WEB_BASE=/ npm run build:web

# ---- Stage 2: production dependencies ------------------------------------
FROM node:24.15.0-bookworm-slim@sha256:4e6b70dd6cbfc88c8157ba19aa3d9f9cce6ba4703576d55459e45efcbc9c5f5d AS production-deps

WORKDIR /app

COPY package.json package-lock.json ./
# A fresh tree avoids overlayfs copying up the large development dependency
# layer just to remove it. Argon2's platform package includes its native binary;
# SQLite needs only the binary already installed for this same Node base.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY --from=builder \
    /app/node_modules/better-sqlite3-multiple-ciphers/build/Release/better_sqlite3.node \
    ./node_modules/better-sqlite3-multiple-ciphers/build/Release/better_sqlite3.node
COPY --from=builder /app/out/web ./out/web
# Migration definitions read SQL during module evaluation. Match the runtime
# layout so the bundle probe validates the same files without a source-tree fallback.
COPY --from=builder \
    /app/src/main/storage/postgres/migrations/sql \
    ./postgres-migrations

# Verify what actually ships: bundle resolves AND the native bindings
# load AND actually invoke their hot path against the production-only
# node_modules tree. This is the same set the runtime stage will copy,
# so a passing smoke here is binding. @node-rs/argon2 dispatches to
# platform-specific .node files via optional dependencies — only an
# actual `hash()` call exercises that dlopen path after the production install.
RUN node -e "(async () => { \
    require('./out/web/server.cjs'); \
    require('node:fs').accessSync('./out/web/postgres-import-worker.cjs'); \
    require('./out/web/postgres-import-worker.cjs'); \
    require('node:fs').accessSync('./out/web/provision-platform-user.cjs'); \
    require('./out/web/provision-platform-user.cjs'); \
    const Database = require('better-sqlite3-multiple-ciphers'); \
    new Database(':memory:').prepare('SELECT 1').get(); \
    const argon2 = require('@node-rs/argon2'); \
    await argon2.hash('smoke'); \
    console.log('production bundle + native bindings ok'); \
  })().catch((e) => { console.error(e); process.exit(1); })"

# ---- Stage 3: runtime -----------------------------------------------------
FROM node:24.15.0-bookworm-slim@sha256:4e6b70dd6cbfc88c8157ba19aa3d9f9cce6ba4703576d55459e45efcbc9c5f5d AS runtime

ENV NODE_ENV=production \
    VARLENS_WEB_PORT=8080 \
    VARLENS_METRICS_PORT=9090 \
    VARLENS_LOG_LEVEL=info

# Web mode is Postgres-only. The runtime must provide VARLENS_PG_URL.
# /data remains the default writable runtime directory for session-secret
# material and any future operator-mounted app state.

WORKDIR /app

# tini: PID 1 init that forwards signals and reaps zombies. Cheap insurance
# for any future subprocess (workers, native helpers) and the standard
# Docker-best-practice posture.
# Default 0 preserves local/PR BuildKit cache; publish-web.yml passes
# github.run_id so published images always pull fresh Debian security patches.
ARG APT_CACHE_BUST=0
RUN apt-get update \
 && apt-get upgrade -y \
 && apt-get install -y --no-install-recommends tini wget ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# The runtime starts `node out/web/server.cjs` and never installs anything, so
# the package manager is dead weight that carries its own vulnerabilities: the
# npm bundled with this base image ships tar 7.5.11 (CVE-2026-59873), which is
# the only CRITICAL the image scan reports. Removing it fixes the finding at the
# source instead of waiting for a base-image bump, and keeps a whole class of
# npm-bundled findings out of the runtime for good.
RUN rm -rf /usr/local/lib/node_modules/npm \
           /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm \
           /usr/local/bin/npx \
           /usr/local/bin/corepack \
           /opt/yarn-* \
           /usr/local/bin/yarn \
           /usr/local/bin/yarnpkg

# Drop to a non-root user. /data is the persistent volume mount.
RUN groupadd --system --gid 1001 varlens \
 && useradd --system --uid 1001 --gid varlens --home /app --shell /usr/sbin/nologin varlens \
 && mkdir -p /data \
 && chown varlens:varlens /data

COPY --from=builder /app/out/web ./out/web
COPY --from=production-deps /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./package.json
# Postgres migration SQL files are read at runtime by
# src/main/storage/postgres/migrations/definitions.ts. Vite bundles only
# JS, so the .sql files have to ride along separately. The migration
# resolver walks three candidate dirs; PACKAGED_SQL_DIR is
# `<resourcesPath>/postgres-migrations` and `resourcesPath` falls back
# to `process.cwd()` (= /app) outside Electron, so this lands at the
# expected `/app/postgres-migrations/` path.
COPY --from=builder \
    /app/src/main/storage/postgres/migrations/sql \
    ./postgres-migrations
# Read-only HGNC gene reference (gene panels: symbol validation/autocomplete,
# panel interval resolution for case/cohort panel filters). The web server
# looks for <cwd>/resources/gene_reference.db (override: VARLENS_GENE_REF_DB_PATH).
COPY --from=builder /app/resources/gene_reference.db ./resources/gene_reference.db
# Bundled HPO term list (same file the desktop renderer searches offline):
# `hpo:search` is served from it, so phenotype queries never leave the server.
# The web server looks for <cwd>/resources/hpo-terms.json (override:
# VARLENS_HPO_TERMS_PATH).
COPY --from=builder /app/src/renderer/src/assets/data/hpo-terms.json ./resources/hpo-terms.json

USER varlens

EXPOSE 8080 9090
VOLUME ["/data"]

# Self-describing liveness — operators do not have to re-encode the probe.
# Tied to the pinned internal port (see header).
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD wget --quiet --spider http://127.0.0.1:8080/livez || exit 1

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "out/web/server.cjs"]
