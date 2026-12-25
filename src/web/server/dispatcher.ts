/**
 * Single-route HTTP dispatcher for `window.api.<domain>.<method>(...)`.
 *
 * The browser's typed `window.api` client (src/web/client/api.ts) sends
 * every `shared` parity-manifest method as `POST /api/<domain>/<method>`
 * with body `{ args: [...] }`. This file is the server side: one route resolves
 * the call against three layers, in order:
 *
 *   1. Per-domain OVERRIDES — for methods that don't fit the
 *      executor task model (auth login/logout/whoami, cases:list,
 *      database:capabilities). Override handlers receive `(args, deps)`.
 *   2. Read-task autoroute — if `<domain>:<method>` is one of the
 *      StorageReadTask types, dispatch to `getReadExecutor()`.
 *   3. Write-task autoroute — same for StorageWriteTask.
 *      Both parse `args` with the method's schema in auto-route-schemas.ts
 *      first and answer 400 on a mismatch.
 *
 * Anything else returns 404. The type sets in task-types.ts are
 * `as const satisfies` against the executor unions, so the
 * autoroute mapping cannot drift silently.
 *
 * Every resolved method then runs through `secure()` (security/secure.ts),
 * which applies the ONE security map (security/operation-security-map.ts):
 * role-gated authorization, the request context carrying the actor, and the
 * method's audit rule. A method without a policy is refused.
 *
 * Sessions / auth are wired separately as a Fastify preHandler in
 * server/auth.ts; this dispatcher assumes the caller is already
 * authenticated for everything except the few public overrides
 * marked `public: true`.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'

import type { StorageReadTask } from '../../main/storage/read-executor'
import type { StorageWriteTask } from '../../main/storage/write-executor'
import { splitExpectedArgument } from '../../main/ipc/expected-argument'
import { identifierProblem } from '../../shared/api/schemas/identifier'
import { ErrorCode, type SerializableError } from '../../shared/types/errors'
import {
  applyJsonResponseHeaders,
  logThrownError,
  safeIdentifier,
  toSerializableWebError,
  toThrownWebError
} from './dispatcher-errors'
import { AUTO_ROUTE_ARG_SCHEMAS } from './auto-route-schemas'
import { isReadTaskType, isWriteTaskType, toTaskDomain } from './task-types'
import { runAsJobActor, type JobActor } from './jobs/job-actor'
import { buildAnalysisGroupOverrides } from './routes/analysis-groups'
import { buildAnnotationOverrides } from './routes/annotations'
import { buildAuditLogOverrides } from './routes/audit-log'
import { buildAuthOverrides } from './routes/auth'
import { buildAuthAdminOverrides } from './routes/auth-admin'
import { buildBatchImportOverrides } from './routes/batch-import'
import { buildCaseMetadataOverrides } from './routes/case-metadata'
import { buildCasesOverrides } from './routes/cases'
import { buildCohortOverrides } from './routes/cohort'
import { buildDatabaseOverrides } from './routes/database'
import { buildExportOverrides } from './routes/export'
import { buildExportDownloadOverrides } from './routes/export-download'
import { buildGnomadOverrides } from './routes/gnomad'
import { buildGeneListOverrides } from './routes/gene-lists'
import { buildGeneRefOverrides } from './routes/gene-ref'
import { buildHpoDataOverrides } from './routes/hpo-data'
import { buildHpoOverrides } from './routes/hpo'
import { buildImportOverrides } from './routes/import'
import { buildJobOverrides } from './routes/jobs'
import { buildMyVariantOverrides } from './routes/myvariant'
import { buildPanelOverrides } from './routes/panels'
import { buildProteinOverrides } from './routes/protein'
import { buildReferenceServicesOverrides } from './routes/reference-services'
import { buildRegionFileOverrides } from './routes/region-files'
import { buildSpliceAiOverrides } from './routes/spliceai'
import { buildSystemOverrides } from './routes/system'
import { buildTranscriptOverrides } from './routes/transcripts'
import { buildVepOverrides } from './routes/vep'
import { buildVariantOverrides } from './routes/variants'
import type { DispatcherDeps, InvokeBody, OverrideHandler } from './routes/types'
import { secure } from './security/secure'
import {
  DispatcherErrorResponseSchema,
  DispatcherInvokeBodySchema,
  DispatcherParamsSchema
} from '../../shared/api/schemas/dispatcher'
import { announcingChange } from './annotation-events'
import { recordOperationMetrics } from './operation-metrics'

/**
 * Methods reachable to a session that still has
 * must_change_password=TRUE. Everything else returns 403 until the
 * user rotates. This is the load-bearing gate that closes the
 * bootstrap-credential exposure window: even with a valid session
 * cookie, the bootstrap user has zero application-surface access
 * until the new password is committed.
 *
 * `auth:logout` and `auth:login` are included so a user who reloads `/login`
 * mid-rotation or wants to switch accounts can re-authenticate instead of
 * being deadlocked by their own pre-rotation cookie.
 */
const PRE_ROTATION_ALLOWED = new Set<string>(['auth:changePassword', 'auth:logout', 'auth:login'])
const DEV_API_LATENCY_ENV = 'VARLENS_WEB_API_LATENCY_MS'

async function invokeAsIpcResult(
  reply: FastifyReply,
  invoke: () => Promise<unknown>
): Promise<unknown> {
  try {
    const result = await invoke()
    if (reply.statusCode >= 400) {
      const serialized = toSerializableWebError(result)
      // Handler-level role refusals (`{ error: 'admin-required' }` + 403)
      // share the security map's code, so the client sees ONE FORBIDDEN.
      if (reply.statusCode === 403 && serialized.code === ErrorCode.UNKNOWN) {
        serialized.code = ErrorCode.FORBIDDEN
      }
      return serialized
    }
    return result
  } catch (error) {
    // The stack goes to the server log only; the client gets the
    // sanitised SerializableError built by toThrownWebError. The
    // status comes from the error code (parity spec §4.4): a name clash is
    // a 409, an ownership failure a 403, and only real faults stay 500.
    const answer = toThrownWebError(error)
    reply.code(answer.status)
    logThrownError(reply.log, error, answer, 'web dispatcher')
    return answer.body
  }
}

function jobActorOf(request: FastifyRequest): JobActor | undefined {
  const user = request.session?.user
  return user === undefined
    ? undefined
    : { userId: user.id, username: user.username, role: user.role }
}

export function resolveDevApiLatencyMs(env: NodeJS.ProcessEnv = process.env): number {
  if (env.NODE_ENV !== 'development') return 0

  const raw = env[DEV_API_LATENCY_ENV]
  if (raw === undefined || raw.trim() === '') return 0

  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0 || value > 5000) {
    throw new Error(`${DEV_API_LATENCY_ENV} must be an integer between 0 and 5000; got ${raw}`)
  }
  return value
}

async function applyDevApiLatency(): Promise<void> {
  const delayMs = resolveDevApiLatencyMs()
  if (delayMs <= 0) return
  await new Promise((resolve) => setTimeout(resolve, delayMs))
}

export type { DispatcherDeps, InvokeBody, OverrideHandler } from './routes/types'

/**
 * Per-method overrides. Key shape: `<kebab-domain>:<method>`.
 *
 * Login binds the session cookie on success; logout clears it; the
 * preHandler reads `request.session.userId` to gate everything else.
 */
function buildOverrides(): Record<string, OverrideHandler> {
  return {
    ...buildAuthOverrides(),
    ...buildAuthAdminOverrides(),
    ...buildAnalysisGroupOverrides(),
    ...buildAnnotationOverrides(),
    ...buildAuditLogOverrides(),
    ...buildBatchImportOverrides(),
    ...buildCaseMetadataOverrides(),
    ...buildCasesOverrides(),
    ...buildCohortOverrides(),
    ...buildDatabaseOverrides(),
    ...buildExportOverrides(),
    ...buildExportDownloadOverrides(),
    ...buildGeneListOverrides(),
    ...buildGeneRefOverrides(),
    ...buildGnomadOverrides(),
    ...buildHpoOverrides(),
    ...buildHpoDataOverrides(),
    ...buildImportOverrides(),
    ...buildJobOverrides(),
    ...buildMyVariantOverrides(),
    ...buildPanelOverrides(),
    ...buildProteinOverrides(),
    ...buildReferenceServicesOverrides(),
    ...buildRegionFileOverrides(),
    ...buildSpliceAiOverrides(),
    ...buildSystemOverrides(),
    ...buildTranscriptOverrides(),
    ...buildVepOverrides(),
    ...buildVariantOverrides()
  }
}

const PUBLIC_OVERRIDE_KEYS = (overrides: Record<string, OverrideHandler>): Set<string> =>
  new Set(
    Object.entries(overrides)
      .filter(([, v]) => v.public === true)
      .map(([k]) => k)
  )

export function publicOverrideKeys(overrides: Record<string, OverrideHandler>): Set<string> {
  return PUBLIC_OVERRIDE_KEYS(overrides)
}

export function buildDispatcher(_deps: DispatcherDeps): {
  overrides: Record<string, OverrideHandler>
  publicMethods: Set<string>
} {
  const overrides = buildOverrides()
  return { overrides, publicMethods: publicOverrideKeys(overrides) }
}

/** Writes that store nothing to hand back, but whose contract answers `{ success }`. */
const ACKNOWLEDGED_WRITES = new Set<StorageWriteTask['type']>([
  'panels:delete',
  'panels:setGenes',
  'panels:activate',
  'panels:deactivate'
])

/**
 * Resolve `<domain>:<method>` to the function that serves it: a per-domain
 * override first, then the read / write executor autoroutes. Undefined means
 * the method does not exist (404). Authorization and audit are NOT decided
 * here — `secure()` applies the security map to whatever this returns.
 */
function resolveInvocation(
  key: string,
  args: unknown[],
  request: FastifyRequest,
  reply: FastifyReply,
  deps: DispatcherDeps,
  override: OverrideHandler | undefined
): (() => Promise<unknown>) | undefined {
  if (override !== undefined) {
    return async () => override.handle(args, request, reply, deps)
  }
  // Fail closed: an auto-route without an argument schema is not served.
  const schema = AUTO_ROUTE_ARG_SCHEMAS[key]
  if (schema === undefined || !(isReadTaskType(key) || isWriteTaskType(key))) return undefined
  return async () => {
    const { args: params, expected } = splitExpectedArgument(key, args)
    const parsed = schema.safeParse(params)
    if (!parsed.success) {
      reply.code(400)
      return {
        code: ErrorCode.INVALID_PARAMETERS,
        message: `invalid arguments for ${key}`,
        userMessage: identifierProblem(parsed.error) ?? 'Invalid request.'
      } satisfies SerializableError
    }
    if (isReadTaskType(key)) {
      const task = { type: key, params: parsed.data } as StorageReadTask
      return deps.session.getReadExecutor().execute(task)
    }
    const task = { type: key, params: parsed.data, expected } as StorageWriteTask
    const result = await deps.session.getWriteExecutor().execute(task)
    return ACKNOWLEDGED_WRITES.has(key) ? { success: true } : result
  }
}

/**
 * Register the single dispatcher route. All `POST /api/<domain>/<method>`
 * traffic from the browser lands here.
 */
export function registerDispatcher(
  app: FastifyInstance,
  deps: DispatcherDeps,
  overrides: Record<string, OverrideHandler>
): void {
  app.withTypeProvider<ZodTypeProvider>().post<{
    Params: { domain: string; method: string }
    Body: InvokeBody
  }>(
    '/api/:domain/:method',
    {
      schema: {
        hide: true,
        tags: ['web-dispatcher'],
        summary: 'Invoke a VarLens API method through the generic RPC fallback',
        description:
          'Generic RPC fallback used by the web SPA when a method does not have more specific ' +
          'OpenAPI documentation. This is compatibility coverage for the desktop preload API ' +
          'shape, not a claim that every method has a typed endpoint schema.',
        params: DispatcherParamsSchema,
        body: DispatcherInvokeBodySchema,
        response: {
          400: DispatcherErrorResponseSchema,
          401: DispatcherErrorResponseSchema,
          403: DispatcherErrorResponseSchema,
          404: DispatcherErrorResponseSchema,
          409: DispatcherErrorResponseSchema,
          500: DispatcherErrorResponseSchema,
          501: DispatcherErrorResponseSchema,
          502: DispatcherErrorResponseSchema
        }
      }
    },
    async (request, reply) =>
      // Jobs enqueued while serving this call record the caller as owner.
      runAsJobActor(jobActorOf(request), async () => {
        applyJsonResponseHeaders(reply)
        await applyDevApiLatency()

        const { domain, method } = request.params
        const args = (request.body?.args ?? []) as unknown[]

        const taskDomain = toTaskDomain(domain)
        const key = `${taskDomain}:${method}`
        const override = overrides[key]

        // Pre-rotation gate. A session that still carries
        // must_change_password gets exactly two methods reachable —
        // changePassword (the way out) and logout (the escape hatch).
        // Everything else, including reads, is 403'd. This closes the
        // bootstrap-credential exposure window completely: there is no
        // moment in which a user with the bootstrap password can call
        // any application endpoint.
        if (
          request.session?.user !== undefined &&
          request.session.mustChangePassword === true &&
          !PRE_ROTATION_ALLOWED.has(key)
        ) {
          reply.code(403)
          return {
            code: ErrorCode.UNKNOWN,
            message: 'password-rotation-required',
            userMessage:
              'Your password must be changed before any other action. ' +
              'Call auth:changePassword first.'
          } satisfies SerializableError
        }

        const resolved = resolveInvocation(key, args, request, reply, deps, override)
        if (resolved === undefined) {
          reply.code(404)
          return {
            code: ErrorCode.NOT_FOUND,
            message: 'unknown method',
            userMessage: 'Unknown API method.',
            details: { domain: safeIdentifier(domain), method: safeIdentifier(method) }
          } satisfies SerializableError
        }

        const invoke = announcingChange(key, args, request, reply, deps.events, resolved)
        // One wrapper for every method: role check from the security map,
        // request context (actor) for the handler, then the audit rule.
        const result = await secure(key, request, reply, deps, args, invoke, invokeAsIpcResult)
        // An accepted run is counted when it ends (routes/accept-run.ts).
        const { accepted } = (result ?? {}) as { accepted?: unknown }
        if (accepted !== true) {
          recordOperationMetrics({
            metrics: deps.metrics,
            key,
            statusCode: reply.statusCode,
            result
          })
        }
        return result
      })
  )
}
