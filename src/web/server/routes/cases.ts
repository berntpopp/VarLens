import type { FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'

import { ForbiddenError } from '../../../main/ipc/errors'
import type { StorageReadTask } from '../../../main/storage/read-executor'
import type { StorageWriteTask } from '../../../main/storage/write-executor'
import type { CaseDeleteTarget } from '../../../shared/types/case-delete-job'
import { ErrorCode, type SerializableError } from '../../../shared/types/errors'
import { CaseIdSchema, CaseSearchParamsSchema } from '../../../shared/types/ipc-schemas'
import { CaseNotFoundError } from '../jobs/case-delete-jobs'
import { WEB_EVENT_COHORT_SUMMARY_REBUILT } from '../web-event-types'
import { caseDeleteRuns } from '../web-runs'
import { acceptRun, runStatusHandler } from './accept-run'
import type { DispatcherDeps, OverrideHandler } from './types'

const CaseIdArraySchema = z.array(z.number().int().positive()).min(1).max(10_000)
/** Mirrors the desktop `cases:startDelete` schema (src/main/ipc/handlers/cases.ts). */
const CaseDeleteTargetSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('ids'), ids: CaseIdArraySchema }).strict(),
  z.object({ mode: z.literal('all') }).strict()
])

function badRequest(message: string): SerializableError {
  return { code: ErrorCode.INVALID_PARAMETERS, message, userMessage: 'Invalid case selection.' }
}

function notFound(message: string): SerializableError {
  return { code: ErrorCode.NOT_FOUND, message, userMessage: 'This case no longer exists.' }
}

/**
 * Deleting every case is admin-only in web (multi-user, shared data). Bulk
 * deletes of selected cases follow the normal write rules.
 */
function assertMayDeleteAll(request: FastifyRequest, target: CaseDeleteTarget): void {
  if (target.mode !== 'all' || request.session?.user?.role === 'admin') return
  throw new ForbiddenError(
    `user ${request.session?.user?.username ?? '?'} may not delete all cases`,
    'Only administrators can delete all cases.'
  )
}

/** Start the background `case_delete` job as a run whose outcome is read later. */
function acceptDelete(
  target: CaseDeleteTarget,
  { runId, check }: { runId: unknown; check?: () => Promise<unknown> },
  request: FastifyRequest,
  reply: FastifyReply,
  deps: DispatcherDeps
): Promise<unknown> {
  return acceptRun(
    {
      key: 'cases:delete',
      runs: caseDeleteRuns,
      runId,
      check,
      start: (userId) => {
        const handle = deps.jobs!.caseDelete.start(target, userId)
        return handle.result.then((result) => ({ result }))
      }
    },
    request,
    reply,
    deps
  )
}

/**
 * Case deletion in web mode runs as the shared `case_delete` job
 * (src/shared/types/case-delete-job.ts) on lock-free Postgres phases:
 *
 *   cases:startDelete(target) → { jobId }  returns immediately; progress via
 *                                         `jobs:changed` SSE, cancel via
 *                                         `jobs:cancel`
 *   cases:delete / deleteBatch / deleteAll  run the same job; the call answers
 *                                         with a run id, and the number of
 *                                         deleted cases or the error follows
 *                                         by event or `cases:statusOfDelete`
 *                                         (the web client waits for it)
 *
 * Deleting all cases (`deleteAll`, `startDelete({ mode: 'all' })`) is
 * admin-only: 403 FORBIDDEN for other roles.
 *
 * The case disappears from every read as soon as its hide phase commits.
 * Without a job runner (unit tests) `cases:delete` falls back to the write task.
 */
export function buildCasesOverrides(): Record<string, OverrideHandler> {
  return {
    'cases:list': {
      async handle(_args, _request, _reply, { session }) {
        return await session.listCases()
      }
    },

    // Not autorouted: the executor binds `limit` as given, so raw args such as
    // `{}` would run `LIMIT NULL` and return every case.
    'cases:query': {
      async handle(args, _request, reply, { session }) {
        const parsed = CaseSearchParamsSchema.safeParse(args[0])
        if (!parsed.success) {
          reply.code(400)
          return {
            code: ErrorCode.INVALID_PARAMETERS,
            message: 'invalid case search parameters',
            userMessage: 'Invalid case search.'
          } satisfies SerializableError
        }
        return await session
          .getReadExecutor()
          .execute({ type: 'cases:query', params: [parsed.data] } as StorageReadTask)
      }
    },

    'cases:startDelete': {
      async handle(args, request, reply, deps) {
        const parsed = CaseDeleteTargetSchema.safeParse(args[0])
        if (!parsed.success) {
          reply.code(400)
          return badRequest('invalid delete target')
        }
        if (deps.jobs === undefined) {
          reply.code(501)
          return badRequest('background case deletion is not available')
        }
        assertMayDeleteAll(request, parsed.data)
        const handle = deps.jobs.caseDelete.start(parsed.data, request.session?.user?.id)
        return { jobId: handle.id }
      }
    },

    'cases:delete': {
      async handle(args, request, reply, deps) {
        const validated = CaseIdSchema.safeParse(args[0])
        if (!validated.success) {
          reply.code(400)
          return { error: 'invalid-case-id', message: 'Invalid case id' }
        }

        const { jobs } = deps
        if (jobs !== undefined) {
          const check = async (): Promise<unknown> => {
            try {
              await jobs.caseDelete.assertDeletable(validated.data)
              return undefined
            } catch (error) {
              if (!(error instanceof CaseNotFoundError)) throw error
              reply.code(404)
              return notFound(error.message)
            }
          }
          const target = { mode: 'ids' as const, ids: [validated.data] }
          return acceptDelete(target, { runId: args[1], check }, request, reply, deps)
        }

        const result = await deps.session
          .getWriteExecutor()
          .execute({ type: 'cases:delete', params: [validated.data] } as StorageWriteTask)
        deps.events.publish(undefined, WEB_EVENT_COHORT_SUMMARY_REBUILT, { is_stale: true })
        deps.events.publish(undefined, WEB_EVENT_COHORT_SUMMARY_REBUILT, { is_stale: false })
        return result
      }
    },

    'cases:deleteBatch': {
      async handle(args, request, reply, deps) {
        const parsed = CaseIdArraySchema.safeParse(args[0])
        if (!parsed.success || deps.jobs === undefined) {
          reply.code(parsed.success ? 501 : 400)
          return badRequest('invalid case ids')
        }
        const target = { mode: 'ids' as const, ids: parsed.data }
        return acceptDelete(target, { runId: args[1] }, request, reply, deps)
      }
    },

    'cases:deleteAll': {
      async handle(args, request, reply, deps) {
        if (deps.jobs === undefined) {
          reply.code(501)
          return badRequest('background case deletion is not available')
        }
        assertMayDeleteAll(request, { mode: 'all' })
        return acceptDelete({ mode: 'all' }, { runId: args[0] }, request, reply, deps)
      }
    },

    // Web only: where a deletion stands, for a client that missed the event.
    'cases:statusOfDelete': runStatusHandler(caseDeleteRuns)
  }
}
