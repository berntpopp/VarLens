/**
 * `import:start` and `import:startMultiFile`: accept the import, answer with
 * its run id, and see it through without a request (see import-runs.ts).
 */
import { randomUUID } from 'node:crypto'

import type { FastifyReply, FastifyRequest } from 'fastify'

import {
  assertNoActiveImport,
  type ImportCallbacks,
  type ImportResult,
  type MultiFileImportResult
} from '../../../main/ipc/handlers/import-logic'
import { BatchImportRunIdSchema } from '../../../shared/ipc/domains/batch-import-schemas'
import { ErrorCode } from '../../../shared/types/errors'
import { recordImportAudit } from '../audit'
import { logThrownError, toThrownWebError } from '../dispatcher-errors'
import { importRuns, type ImportAccepted, type ImportRuns } from '../import-runs'
import { recordOperationMetrics } from '../operation-metrics'
import {
  WEB_EVENT_COHORT_SUMMARY_REBUILT,
  WEB_EVENT_IMPORT_COMPLETE,
  WEB_EVENT_IMPORT_FAILED,
  WEB_EVENT_IMPORT_PROGRESS
} from '../web-event-types'
import type { DispatcherDeps, OverrideHandler } from './types'
import { holdWebUploads } from './upload-staging'

type ImportOutcome = 'completed' | 'partial' | 'failed' | 'cancelled'

interface ImportToAccept<T> {
  key: 'import:start' | 'import:startMultiFile'
  /** Chosen by the client, so that it can ask for the run even if this answer is lost. */
  runId: unknown
  /** Upload refs the import reads. */
  uploads: unknown[]
  run: (callbacks: ImportCallbacks) => Promise<T>
  outcomeOf: (result: T) => ImportOutcome
  /** The result as the browser may see it. */
  toAnswer: (result: T) => T
}

export function acceptImport<T extends ImportResult | MultiFileImportResult>(
  { runId: rawRunId, ...job }: ImportToAccept<T>,
  request: FastifyRequest,
  reply: FastifyReply,
  deps: DispatcherDeps
): ImportAccepted | { error: string; message: string } {
  const parsedRunId = BatchImportRunIdSchema.safeParse(rawRunId ?? randomUUID())
  const userId = request.session.user?.id
  if (!parsedRunId.success || userId === undefined) {
    reply.code(400)
    return { error: 'invalid-run-id', message: 'runId is invalid' }
  }
  const accepted: ImportAccepted = { accepted: true, runId: parsedRunId.data }
  // The same call delivered twice: the import it asks for is already there.
  if (importRuns.has(accepted.runId, userId)) return accepted

  assertNoActiveImport()
  importRuns.start(accepted.runId, userId)
  importRuns.follow(
    seeThrough(job, accepted.runId, userId, request, deps).catch((error: unknown) => {
      request.log.error({ err: error }, `${job.key}: the run could not be settled`)
      importRuns.fail(accepted.runId, userId, toThrownWebError(error).body)
    })
  )
  return accepted
}

/** `<domain>:status`: where a run stands. Owner-checked inside the registry. */
export function runStatusHandler<R>(runs: ImportRuns<R>): OverrideHandler {
  return {
    handle(args, request, reply) {
      const parsedRunId = BatchImportRunIdSchema.safeParse(args[0])
      const user = request.session.user
      if (!parsedRunId.success || user === undefined) {
        reply.code(400)
        return { error: 'invalid-run-id', message: 'runId is invalid' }
      }
      return runs.status(parsedRunId.data, { userId: user.id, isAdmin: user.role === 'admin' })
    }
  }
}

/** Starts the import before it first awaits; ends once the outcome is audited and readable. */
async function seeThrough<T extends ImportResult | MultiFileImportResult>(
  { key, uploads, run, outcomeOf, toAnswer }: Omit<ImportToAccept<T>, 'runId'>,
  runId: string,
  userId: number,
  { log }: FastifyRequest,
  deps: DispatcherDeps
): Promise<void> {
  const { events, metrics } = deps
  // Everybody is told that the cohort summary is stale until the import ends.
  events.publish(undefined, WEB_EVENT_COHORT_SUMMARY_REBUILT, { is_stale: true })
  const releaseUploads = holdWebUploads(uploads)
  let outcome: ImportOutcome = 'failed'
  let caseId = 0
  let end: { result: T } | { failure: ReturnType<typeof toThrownWebError> }
  try {
    const imported = await run({
      onProgress: (progress) => events.publish(userId, WEB_EVENT_IMPORT_PROGRESS, progress)
    })
    outcome = outcomeOf(imported)
    caseId = imported.caseId
    end = { result: toAnswer(imported) }
  } catch (error) {
    end = { failure: toThrownWebError(error) }
    logThrownError(log, error, end.failure, key)
  }
  // Kept for longer unless everything was imported, so that a retry needs no second upload.
  releaseUploads(outcome === 'completed')
  events.publish(undefined, WEB_EVENT_COHORT_SUMMARY_REBUILT, { is_stale: false })

  const auditProblem = await recordImportAudit(deps, log, {
    key,
    ...(outcome !== 'completed' ? { outcome } : {}),
    ...(caseId !== 0 ? { target: { case_id: caseId } } : {})
  })
  // Like every write, an import must not report success without its audit row.
  if (auditProblem !== undefined && caseId !== 0) {
    const body = {
      code: ErrorCode.UNKNOWN,
      message: 'audit row missing',
      userMessage: auditProblem
    }
    end = { failure: { status: 500, body } }
  }

  if ('failure' in end) {
    const { status, body: error } = end.failure
    recordOperationMetrics({ metrics, key, statusCode: status, result: error })
    importRuns.fail(runId, userId, error)
    events.publish(userId, WEB_EVENT_IMPORT_FAILED, { runId, error })
  } else {
    recordOperationMetrics({ metrics, key, statusCode: 200, result: end.result })
    importRuns.complete(runId, userId, end.result)
    events.publish(userId, WEB_EVENT_IMPORT_COMPLETE, { ...end.result, runId })
  }
}
