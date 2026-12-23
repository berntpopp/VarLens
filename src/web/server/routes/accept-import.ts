/**
 * `import:start` and `import:startMultiFile`: accept the import and see it
 * through without a request (accept-run.ts).
 */
import type { FastifyReply, FastifyRequest } from 'fastify'

import {
  assertNoActiveImport,
  type ImportCallbacks,
  type ImportResult,
  type MultiFileImportResult
} from '../../../main/ipc/handlers/import-logic'
import { ErrorCode } from '../../../shared/types/errors'
import { recordRunAudit } from '../audit'
import { logThrownError, toThrownWebError } from '../dispatcher-errors'
import { WEB_EVENT_COHORT_SUMMARY_REBUILT, WEB_EVENT_IMPORT_PROGRESS } from '../web-event-types'
import { importRuns } from '../web-runs'
import { acceptRun, type RunEnd } from './accept-run'
import type { DispatcherDeps } from './types'
import { holdWebUploads } from './upload-staging'

type ImportOutcome = 'completed' | 'partial' | 'failed' | 'cancelled'

interface ImportToAccept<T> {
  key: 'import:start' | 'import:startMultiFile'
  runId: unknown
  /** Upload refs the import reads. */
  uploads: unknown[]
  run: (callbacks: ImportCallbacks) => Promise<T>
  outcomeOf: (result: T) => ImportOutcome
  /** The result as the browser may see it. */
  toAnswer: (result: T) => T
}

export function acceptImport<T extends ImportResult | MultiFileImportResult>(
  { runId, ...job }: ImportToAccept<T>,
  request: FastifyRequest,
  reply: FastifyReply,
  deps: DispatcherDeps
): Promise<unknown> {
  const start = (userId: number): Promise<RunEnd<T>> => {
    assertNoActiveImport()
    return seeThrough(job, userId, request, deps)
  }
  return acceptRun({ key: job.key, runs: importRuns, runId, start }, request, reply, deps)
}

/** Starts the import before it first awaits; ends once the outcome is audited. */
async function seeThrough<T extends ImportResult | MultiFileImportResult>(
  { key, uploads, run, outcomeOf, toAnswer }: Omit<ImportToAccept<T>, 'runId'>,
  userId: number,
  { log }: FastifyRequest,
  deps: DispatcherDeps
): Promise<RunEnd<T>> {
  const { events } = deps
  // Everybody is told that the cohort summary is stale until the import ends.
  events.publish(undefined, WEB_EVENT_COHORT_SUMMARY_REBUILT, { is_stale: true })
  const releaseUploads = holdWebUploads(uploads)
  let outcome: ImportOutcome = 'failed'
  let caseId = 0
  let end: RunEnd<T>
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

  const auditProblem = await recordRunAudit(deps, log, {
    key,
    ...(outcome !== 'completed' ? { outcome } : {}),
    ...(caseId !== 0 ? { target: { case_id: caseId } } : {})
  })
  // Like every write, an import must not report success without its audit row.
  if (auditProblem === undefined || caseId === 0) return end
  const body = {
    code: ErrorCode.UNKNOWN,
    message: 'audit row missing',
    userMessage: auditProblem
  }
  return { failure: { status: 500, body } }
}
