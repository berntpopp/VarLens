/**
 * VarLens web server entrypoint — Postgres-only.
 *
 * The web mode requires VARLENS_PG_URL and refuses to boot without it.
 * Desktop SQLite stays untouched in src/main/.
 *
 *   - Fastify app with Pino JSON logging
 *   - `/livez` (process-only), `/readyz` (DB readiness), `/healthz` (readiness alias)
 *   - SIGTERM/SIGINT graceful shutdown
 *   - Postgres-backed StorageSession (cases, variants) and
 *     PostgresWebAuthService (auth)
 *   - Session-secret material lives under VARLENS_RECOVERY_KEY_DIR
 *     (default `/data`)
 *   - Fail-loud boot: missing VARLENS_PG_URL aborts before any port
 *     is bound; missing VARLENS_RECOVERY_KEY_DIR (when admin bootstrap
 *     is requested) likewise.
 *
 * Two consumers:
 *   - tests import `buildApp` directly (no listen/signals)
 *   - production runs `node out/web/server.cjs` via main()
 */

import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'path'

import Fastify, {
  LogController,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions
} from 'fastify'

import { getPostgresStorageConfig } from '../main/storage/config'
import { createPostgresStorageSession } from '../main/storage/postgres/createPostgresStorageSession'
import type { PostgresStorageSession } from '../main/storage/postgres/PostgresStorageSession'
import type { StorageSession } from '../main/storage/session'
import { AdminAlreadyExistsError, PostgresWebAuthService } from './auth/PostgresWebAuthService'
import { resolveAuthUserCacheTtlMs } from './auth/user-lookup-cache'
import { resolveTrustProxy } from './server/instance-settings'
import { recordAuthAudit } from './server/audit'
import { buildDispatcher, registerDispatcher } from './server/dispatcher'
import { assertParityAtStartup } from './server/method-resolution'
import { registerSessions } from './server/auth'
import { registerEventStream, WebEventHub } from './server/events'
import { revalidateStreamSession } from './server/event-stream-session'
import { SessionRevocations } from './server/session-revocation'
import { registerLoginRoute, resolveAppPathPrefix } from './server/login-route'
import { registerPageGate } from './server/page-gate'
import { PlatformIdentityService } from './server/platform-identity'
import { readPlatformIdentityConfig } from './server/platform-identity-config'
import { registerPlatformIdentityRoutes } from './server/platform-identity-routes'
import { registerWebRateLimit } from './server/rate-limit'
import {
  serializeErrorForTechnicalLog,
  serializeRequestForTechnicalLog
} from './server/request-logging'
import { registerExportDownloadRoutes } from './server/routes/export-download'
import { clearStagedUploads, registerImportUploadRoutes } from './server/routes/upload-staging'
import { registerOpenApi } from './server/routes/openapi'
import { registerErrorHandler } from './server/dispatcher-errors'
import { createShutdown } from './server/shutdown'
import { registerStatic } from './server/static'
import { registerResponseCompression } from './server/compression'
import { registerRobotsTxt } from './server/robots'
import { createWebRuntimeServices } from './server/runtime-services'
import { createWebReferenceServices } from './server/reference-services/create'
import { WebAssociationRuns } from './server/association/web-association-runs'
import { PostgresAssociationDataBuilder } from '../main/storage/postgres/PostgresAssociationDataBuilder'
import { prewarmHpoIndex } from '../main/services/phenotype/hpo-similarity-db'
import {
  type AppMetrics,
  createAppMetricsFromEnv,
  registerRequestMetrics,
  startMetricsServer
} from './server/metrics'
import pkg from '../../package.json'

/**
 * Admin bootstrap on first boot. A pre-computed Argon2id hash is
 * required; plaintext bootstrap passwords are refused before boot.
 *
 * Tests construct this directly; production reads from env via
 * `readAdminEnv()` below.
 */
export interface AdminBootstrapOptions {
  username: string
  /** Pre-computed Argon2id hash. */
  passwordHash: string
  /** Plaintext password. Refused if passed by legacy callers. */
  password?: string
  displayName?: string
  /**
   * Whether the bootstrapped admin must rotate its password on first login.
   * Defaults to `true` (secure default). Set `false` only for local dev via
   * `VARLENS_ADMIN_MUST_CHANGE_PASSWORD=false` so a stable default dev
   * credential survives without a forced rotation.
   */
  mustChangePassword?: boolean
}

/**
 * Empty-object options is intentional: every parameter the web server
 * needs comes from the env (VARLENS_PG_URL, VARLENS_RECOVERY_KEY_DIR,
 * VARLENS_ADMIN_*).
 * Tests can still pass `admin` to override the env-driven path.
 */
export interface BuildAppOptions {
  admin?: AdminBootstrapOptions
  metrics?: AppMetrics
  logger?: FastifyServerOptions['logger']
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const appPathPrefix = resolveAppPathPrefix()
  const platformIdentityConfig = readPlatformIdentityConfig(process.env)
  const platformIdentity =
    platformIdentityConfig === null
      ? undefined
      : new PlatformIdentityService(platformIdentityConfig)

  // Validate Postgres config BEFORE building the app; any later
  // failure path means we'd hold a partially-spun Fastify instance,
  // which the SIGTERM tests can't cleanly tear down.
  const pgConfig = getPostgresStorageConfig(process.env)
  if (pgConfig === null) {
    throw new Error(
      'VARLENS_PG_URL must be set. The web server is Postgres-only; ' +
        'set it to the Postgres connection URL before starting the server.'
    )
  }

  const app = Fastify({
    genReqId: () => randomUUID(),
    // Pinned, not inherited. Fastify 5 already defaults this to false, but the
    // default has changed across majors and `true` resolves to the `request-id`
    // header — which would let a client choose its own request ID and forge or
    // collide log correlation. Stating it explicitly means a future Fastify
    // default flip cannot silently re-enable header trust.
    requestIdHeader: false,
    // Off unless the operator names the reverse proxy; then `request.ip` (login
    // rate-limit key, request log) is the forwarded client, not the proxy.
    // Cast: Fastify's types omit the hop count its runtime (proxy-addr) accepts.
    trustProxy: resolveTrustProxy(process.env) as false | string,
    logController: new LogController({ requestIdLogLabel: 'request_id' }),
    logger: options.logger ?? {
      level: process.env.VARLENS_LOG_LEVEL ?? (process.env.VITEST === 'true' ? 'silent' : 'info'),
      serializers: {
        req: serializeRequestForTechnicalLog,
        err: (error) => serializeErrorForTechnicalLog(error)
      }
    }
  })
  const metrics = options.metrics ?? createAppMetricsFromEnv()
  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id)
    // Patient data must not stay in a browser or proxy cache.
    if (request.routeOptions.url?.startsWith('/api/') === true) {
      reply.header('cache-control', 'no-store')
    }
  })
  // Registered on the root context before any route so every buffered text
  // reply (JSON API, login page) is eligible; static streams are skipped.
  registerResponseCompression(app)
  registerErrorHandler(app)
  registerRequestMetrics(app, metrics)
  await registerWebRateLimit(app)

  const session: PostgresStorageSession = await createPostgresStorageSession(pgConfig)
  // Share the storage session's pool with the auth service so we open
  // exactly one connection pool per process. The public getPool()
  // accessor (added in the QA round on Step 4) makes this contract
  // type-checked rather than a structural cast.
  const pool = session.getPool()
  const authService = new PostgresWebAuthService({
    pool,
    schema: pgConfig.schema,
    userCacheTtlMs: resolveAuthUserCacheTtlMs(process.env)
  })

  if (options.admin !== undefined) {
    await maybeBootstrapAdmin(authService, options.admin, app.log)
  }

  const revocations = new SessionRevocations()
  await registerSessions(app, {
    authService,
    revocations,
    ...(platformIdentity !== undefined ? { platformIdentity } : {})
  })
  await registerOpenApi(app)
  const events = new WebEventHub()
  const runtime = createWebRuntimeServices({
    pool,
    schema: pgConfig.schema,
    events,
    logger: app.log
  })

  // Login wall: the `/login` page itself + the preHandler that redirects
  // unauthenticated GETs to it. Registered before the dispatcher and
  // static handler so the explicit `/login` route wins over the SPA
  // fallback, and so the gate runs before any route handler ships
  // bytes. `/api/*`, `/livez`, `/readyz`, `/healthz`, and `/login*`
  // are passthrough.
  if (platformIdentity !== undefined) {
    registerPlatformIdentityRoutes(app, {
      identity: platformIdentity,
      authService,
      appPathPrefix,
      audit: async (event) => {
        await recordAuthAudit(
          { session: session as StorageSession } as Parameters<typeof recordAuthAudit>[0],
          {
            action_type: event.action,
            username: event.subject ?? 'platform-login-attempt',
            ...(event.subject !== undefined ? { actor: event.subject } : {}),
            ...(event.role !== undefined ? { role: event.role } : {}),
            success: event.action === 'auth_login_success',
            ...(event.reason !== undefined ? { reason: event.reason } : {})
          }
        )
      }
    })
  }
  registerRobotsTxt(app)
  registerLoginRoute(app, { platformAuthEnabled: platformIdentity !== undefined })
  registerPageGate(app, {
    appPathPrefix,
    loginPath: platformIdentity !== undefined ? '/auth/platform/start' : '/login',
    ...(platformIdentity !== undefined
      ? {
          platformCallbackPath: platformIdentity.config.callbackPath,
          requirePlatformAuth: true
        }
      : {})
  })

  const dispatcherDeps = {
    session: session as StorageSession,
    authService,
    events,
    metrics,
    auditBuffer: runtime.auditBuffer,
    jobs: runtime.jobs,
    sessions: revocations,
    referenceServices: createWebReferenceServices({
      pool,
      schema: pgConfig.schema,
      session: session as StorageSession
    }),
    association: new WebAssociationRuns({
      builder: new PostgresAssociationDataBuilder(pool, pgConfig.schema),
      events
    })
  }
  const { overrides } = buildDispatcher(dispatcherDeps)
  // Parity manifest startup assertion (spec §4.2): production refuses to boot
  // when a shared method is unserved or a desktop-only method is served.
  assertParityAtStartup(overrides, {
    production: process.env.NODE_ENV !== 'development' && process.env.NODE_ENV !== 'test',
    warn: (message) => app.log.warn(message)
  })
  // Staged uploads are indexed in memory: files left by a previous process are orphans.
  await clearStagedUploads()
  registerImportUploadRoutes(app, dispatcherDeps)
  registerExportDownloadRoutes(app, dispatcherDeps)
  registerDispatcher(app, dispatcherDeps, overrides)
  registerEventStream(app, events, {
    revalidate: (request, openedAt) =>
      revalidateStreamSession(request, authService, revocations, platformIdentity, openedAt)
  })

  // Liveness answers as soon as the event loop does: it must not depend on
  // Postgres, or a DB outage would get the pod restarted instead of merely
  // pulled out of the Service. Readiness carries the DB check; `/healthz`
  // stays as an alias of readiness for existing probes and smoke checks.
  app.get('/livez', { schema: { hide: true } }, async () => {
    return { status: 'ok', version: pkg.version }
  })

  const readinessHandler = async (_request: FastifyRequest, reply: FastifyReply) => {
    const open = await isPostgresHealthy(pool)
    metrics.setDatabaseHealthy(open)
    if (!open) {
      reply.code(503)
      return { status: 'unhealthy', version: pkg.version, db: { open: false } }
    }
    return { status: 'ok', version: pkg.version, db: { open: true } }
  }

  app.get('/readyz', { schema: { hide: true } }, readinessHandler)
  app.get('/healthz', { schema: { hide: true } }, readinessHandler)

  await registerStatic(app)

  // Resume case deletions a previous process left half-done (the cases are
  // already hidden from readers; only the purge remains).
  runtime.resumeInterruptedWork()

  // Fastify waits for every open request before onClose, so the event streams
  // have to end here. Running work is told to stop now; onClose waits for it.
  app.addHook('preClose', async () => {
    dispatcherDeps.association.cancelAll()
    runtime.stopWork()
    events.closeAll()
  })

  app.addHook('onClose', async () => {
    // Drain buffered audit rows and stop job runners while the pool is
    // still open; only then close the storage session.
    dispatcherDeps.referenceServices.close()
    try {
      await runtime.close()
    } catch (err) {
      app.log.error({ err }, 'error closing web runtime services')
    }
    try {
      await session.close()
    } catch {
      // ignore close errors during shutdown
    }
  })

  return app
}

interface BootstrapLogger {
  info: (obj: object, msg?: string) => void
  warn: (obj: object, msg?: string) => void
  fatal: (obj: object, msg?: string) => void
}

/**
 * Validates `VARLENS_RECOVERY_KEY_DIR`. Kept around because the
 * session-secret file (`web-session-secret`) lives in this directory
 * and `auth.ts` resolves the same env var. The recovery-key *file*
 * (`admin-recovery-key.txt`) was deleted in the 2026-security pass —
 * it was plaintext on disk that no consumer code read.
 */
function validateRecoveryKeyDir(): void {
  const raw = process.env.VARLENS_RECOVERY_KEY_DIR
  if (raw === undefined || raw.trim() === '') return
  if (!isAbsolute(raw.trim())) {
    throw new Error(
      `VARLENS_RECOVERY_KEY_DIR must be an absolute path; got: ${JSON.stringify(raw)}`
    )
  }
}

async function maybeBootstrapAdmin(
  authService: PostgresWebAuthService,
  admin: AdminBootstrapOptions,
  log: BootstrapLogger
): Promise<void> {
  validateRecoveryKeyDir()

  if (typeof admin.password === 'string' && admin.password !== '') {
    throw new Error(
      'VARLENS_ADMIN_PASSWORD plaintext bootstrap is not supported. ' +
        'Generate a hash with `npm run varlens:hash-password` and set VARLENS_ADMIN_PASSWORD_HASH.'
    )
  }

  // Steady-state pre-check: if an admin already exists, the env vars
  // are stale (operator forgot to blank them after first boot) — log
  // loudly that we're ignoring them and return. The partial unique
  // index in migration 0007 still guarantees race-safety on truly
  // concurrent first-user calls; this is a fast-path.
  if (await authService.hasAdmin()) {
    log.warn(
      {
        event: 'admin-bootstrap',
        action: 'env-rotation-ignored',
        username: admin.username
      },
      'VARLENS_ADMIN_* set but an admin already exists — env-based rotation is NOT supported; ignoring.'
    )
    log.info({ event: 'admin-bootstrap', action: 'skipped', reason: 'admin-exists' })
    return
  }

  // Hash-only bootstrap. The web server never needs to see the
  // bootstrap password at any process boundary.
  const useHash = typeof admin.passwordHash === 'string' && admin.passwordHash !== ''
  if (!useHash) {
    throw new Error(
      'admin bootstrap: VARLENS_ADMIN_PASSWORD_HASH is required. ' +
        'Generate a hash with `npm run varlens:hash-password` and set VARLENS_ADMIN_PASSWORD_HASH.'
    )
  }

  const mustChangePassword = admin.mustChangePassword ?? true

  try {
    await authService.createFirstUserFromHash(
      admin.username,
      admin.displayName ?? admin.username,
      admin.passwordHash,
      mustChangePassword
    )
  } catch (createErr) {
    // Race-loser branch: a concurrent first-user call beat us to the
    // partial unique index. The hasAdmin() pre-check above covers the
    // steady-state case; this branch covers exactly the race window.
    if (createErr instanceof AdminAlreadyExistsError) {
      log.warn(
        {
          event: 'admin-bootstrap',
          action: 'env-rotation-ignored-race',
          username: admin.username
        },
        'admin bootstrap raced an existing admin INSERT — env-based rotation is NOT supported; ignoring.'
      )
      log.info({ event: 'admin-bootstrap', action: 'skipped', reason: 'admin-exists' })
      return
    }
    throw createErr
  }

  // The bootstrapped admin is created with must_change_password=TRUE.
  // The dispatcher's pre-rotation gate enforces that this user can
  // only call auth:changePassword and auth:logout — so even though a
  // login succeeds with the bootstrap credentials, the resulting
  // session has zero application-surface access until the user picks
  // a new password. There is no exposure window where the bootstrap
  // password could read or write any data.
  log.info(
    {
      event: 'admin-bootstrap',
      action: 'created',
      username: admin.username,
      mustChangePassword,
      via: 'hash'
    },
    mustChangePassword
      ? 'admin created — must rotate on first login (via hash)'
      : 'admin created WITHOUT forced rotation (VARLENS_ADMIN_MUST_CHANGE_PASSWORD=false; dev only) (via hash)'
  )
}

/**
 * Liveness probe that bounds itself: kubernetes / load-balancer probes
 * expect /healthz to return quickly. A wedged Postgres or exhausted
 * pool would otherwise block on `pool.query` indefinitely (pg's
 * default has no statement timeout) and the orchestrator would not
 * see a 503 in time to evict the pod. Cap at 1.5s — well under the
 * typical 5s probe deadline.
 */
async function isPostgresHealthy(pool: import('pg').Pool): Promise<boolean> {
  const HEALTH_PROBE_TIMEOUT_MS = 1500
  let timer: NodeJS.Timeout | undefined
  const probe = pool.query('SELECT 1').then(
    () => true,
    () => false
  )
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), HEALTH_PROBE_TIMEOUT_MS)
  })
  try {
    return await Promise.race([probe, deadline])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Resolve admin-bootstrap credentials from env. Plaintext bootstrap
 * (`VARLENS_ADMIN_PASSWORD`) is refused even if
 * a hash is also present, because process env is inspectable in the
 * container runtime.
 *
 * Returns undefined when no usable credential is set, in which case
 * the boot path skips the bootstrap entirely (admin must already
 * exist or the user surface stays unreachable).
 */
function readAdminEnv(): AdminBootstrapOptions | undefined {
  const username = process.env.VARLENS_ADMIN_USERNAME
  const passwordHash = process.env.VARLENS_ADMIN_PASSWORD_HASH
  const password = process.env.VARLENS_ADMIN_PASSWORD
  const displayName = process.env.VARLENS_ADMIN_DISPLAY_NAME
  const passwordSet = typeof password === 'string' && password !== ''

  if (passwordSet) {
    throw new Error(
      'VARLENS_ADMIN_PASSWORD plaintext bootstrap is not supported. ' +
        'Generate a hash with `npm run varlens:hash-password` and set VARLENS_ADMIN_PASSWORD_HASH.'
    )
  }

  if (typeof username !== 'string' || username.trim() === '') {
    return undefined
  }

  const hashSet = typeof passwordHash === 'string' && passwordHash.trim() !== ''
  if (!hashSet) {
    return undefined
  }

  // Secure default: forced rotation on first login. Only an explicit
  // `false`/`0` (dev) opts out so a stable default dev credential survives.
  const mustChangeRaw = process.env.VARLENS_ADMIN_MUST_CHANGE_PASSWORD
  const mustChangePassword = !(mustChangeRaw === 'false' || mustChangeRaw === '0')

  return {
    username: username.trim(),
    passwordHash: (passwordHash as string).trim(),
    displayName:
      typeof displayName === 'string' && displayName.trim() !== '' ? displayName.trim() : undefined,
    mustChangePassword
  }
}

async function main(): Promise<void> {
  const portRaw = process.env.VARLENS_WEB_PORT ?? '0'
  const port = Number(portRaw)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(
      `VARLENS_WEB_PORT must be an integer in [0, 65535]; got: ${JSON.stringify(portRaw)}`
    )
  }
  const host = process.env.VARLENS_WEB_HOST ?? '0.0.0.0'
  const metricsPortRaw = process.env.VARLENS_METRICS_PORT ?? '9090'
  const metricsPort = Number(metricsPortRaw)
  if (!Number.isInteger(metricsPort) || metricsPort < 0 || metricsPort > 65535) {
    throw new Error(
      `VARLENS_METRICS_PORT must be an integer in [0, 65535]; got: ${JSON.stringify(metricsPortRaw)}`
    )
  }
  const metricsHost = process.env.VARLENS_METRICS_HOST ?? '0.0.0.0'
  const metricsPath = process.env.VARLENS_METRICS_PATH ?? '/metrics'
  const metricsEnabled = process.env.VARLENS_METRICS_ENABLED !== '0'
  const metrics = createAppMetricsFromEnv()

  const app = await buildApp({ admin: readAdminEnv(), metrics })

  // Load the HPO index before serving, not inside the first hpo_resnik shortlist (#631).
  prewarmHpoIndex()
  await app.listen({ port, host })
  const metricsServer = metricsEnabled
    ? await startMetricsServer({ metrics, host: metricsHost, port: metricsPort, path: metricsPath })
    : undefined

  const address = app.server.address()
  const boundPort = address !== null && typeof address === 'object' ? address.port : port
  app.log.info({ port: boundPort }, 'listening')
  if (metricsServer !== undefined) {
    const metricsAddress = metricsServer.address()
    const boundMetricsPort =
      metricsAddress !== null && typeof metricsAddress === 'object'
        ? metricsAddress.port
        : metricsPort
    app.log.info({ port: boundMetricsPort, path: metricsPath }, 'metrics listening')
  }

  const shutdown = createShutdown({ app, metricsServer })
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM')
  })
  process.once('SIGINT', () => {
    void shutdown('SIGINT')
  })
}

declare const require: NodeJS.Require
declare const module: NodeJS.Module
if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  main().catch((err) => {
    const payload = {
      level: 50,
      time: Date.now(),
      msg: 'fatal: web server failed to start',
      err: err instanceof Error ? { message: err.message, stack: err.stack } : String(err)
    }
    process.stderr.write(JSON.stringify(payload) + '\n')
    process.exit(1)
  })
}
