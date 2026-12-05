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
import { ErrorCode, type SerializableError } from '../../shared/types/errors'
import { httpStatusForErrorCode } from '../../shared/errors/error-status'
import {
  applyJsonResponseHeaders,
  safeIdentifier,
  toSerializableWebError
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
import type { AppMetrics, OperationMetricName } from './metrics'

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

/**
 * Dispatcher keys that count as one user-visible operation in
 * `varlens_operation_events_total`. Deliberately an explicit allowlist rather
 * than an `import:` / `batch-import:` prefix match: progress polls, cancels,
 * previews and file pickers share those prefixes, so a prefix match turns the
 * import counter into a request counter with no relation to how many imports
 * actually ran.
 */
export const OPERATION_METRIC_KEYS: Record<string, OperationMetricName> = {
  'import:start': 'import',
  'import:startMultiFile': 'import',
  'batch-import:start': 'batch-import'
}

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
    // sanitised SerializableError built by toSerializableWebError. The
    // status comes from the error code (parity spec §4.4): a name clash is
    // a 409, an ownership failure a 403, and only real faults stay 500.
    const serialized = toSerializableWebError(error)
    const status = httpStatusForErrorCode(serialized.code)
    reply.code(status)
    if (status >= 500) reply.log.error({ err: error }, 'web dispatcher: handler threw')
    else reply.log.info({ code: serialized.code }, 'web dispatcher: handler rejected request')
    return serialized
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

function operationMetricForKey(key: string): OperationMetricName | undefined {
  return OPERATION_METRIC_KEYS[key]
}

function recordDispatcherOperationMetrics(params: {
  metrics: AppMetrics | undefined
  key: string
  statusCode: number
  result: unknown
}): void {
  const operation = operationMetricForKey(params.key)
  if (operation === undefined) return
  const failed = params.statusCode >= 400 || resultLooksLikeFailure(params.result)
  params.metrics?.recordOperationEvent({
    operation,
    result: failed ? 'error' : 'success',
    failureClass: failed ? failureClassForResult(params.result, params.statusCode) : undefined
  })
}

/**
 * A non-empty `errors[]` is not considered a failure when some variants were imported:
 * import results carry per-row warnings there, so a partial import that skipped a few
 * malformed rows still succeeded as an operation. However, if variantCount is 0 or
 * missing, a non-empty `errors[]` indicates a total failure.
 */
function resultLooksLikeFailure(result: unknown): boolean {
  if (result === null || typeof result !== 'object') return false
  const body = result as Record<string, unknown>
  if (typeof body.error === 'string' && body.error.trim() !== '') return true
  if (typeof body.code === 'string' && body.code.trim() !== '') return true
  if (
    Array.isArray(body.errors) &&
    body.errors.length > 0 &&
    (typeof body.variantCount !== 'number' || body.variantCount === 0)
  ) {
    return true
  }
  return false
}

function failureClassForResult(result: unknown, statusCode: number): string {
  if (result !== null && typeof result === 'object') {
    const body = result as Record<string, unknown>
    const raw =
      typeof body.error === 'string'
        ? body.error
        : typeof body.code === 'string'
          ? body.code
          : undefined
    const mapped = mapKnownFailureClass(raw)
    if (mapped !== undefined) return mapped
  }
  if (statusCode === 400) return 'validation'
  if (statusCode === 401) return 'unauthenticated'
  if (statusCode === 403) return 'forbidden'
  if (statusCode === 404) return 'not-found'
  if (statusCode >= 500) return 'server-error'
  return 'unknown'
}

function mapKnownFailureClass(raw: string | undefined): string | undefined {
  switch (raw) {
    case 'FORBIDDEN_ORIGIN':
      return 'forbidden-origin'
    case 'NOT_FOUND':
      return 'not-found'
    case 'UNAUTHENTICATED':
      return 'unauthenticated'
    case 'UNKNOWN':
      return 'server-error'
    case 'upload-not-found':
      return 'upload-not-found'
    default:
      return undefined
  }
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
    const parsed = schema.safeParse(args)
    if (!parsed.success) {
      reply.code(400)
      return {
        code: ErrorCode.INVALID_PARAMETERS,
        message: `invalid arguments for ${key}`,
        userMessage: 'Invalid request.'
      } satisfies SerializableError
    }
    if (isReadTaskType(key)) {
      const task = { type: key, params: parsed.data } as StorageReadTask
      return deps.session.getReadExecutor().execute(task)
    }
    const task = { type: key, params: parsed.data } as StorageWriteTask
    return deps.session.getWriteExecutor().execute(task)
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

        const invoke = resolveInvocation(key, args, request, reply, deps, override)
        if (invoke === undefined) {
          reply.code(404)
          return {
            code: ErrorCode.NOT_FOUND,
            message: 'unknown method',
            userMessage: 'Unknown API method.',
            details: { domain: safeIdentifier(domain), method: safeIdentifier(method) }
          } satisfies SerializableError
        }

        // One wrapper for every method: role check from the security map,
        // request context (actor) for the handler, then the audit rule.
        const result = await secure(key, request, reply, deps, invoke, invokeAsIpcResult)
        recordDispatcherOperationMetrics({
          metrics: deps.metrics,
          key,
          statusCode: reply.statusCode,
          result
        })
        return result
      })
  )
}
