/**
 * The two halves of a call that does not hold its request open (web-runs.ts):
 * accept the operation and answer with its run id, and report where it stands.
 */
import { randomUUID } from 'node:crypto'

import type { FastifyReply, FastifyRequest } from 'fastify'

import { BatchImportRunIdSchema } from '../../../shared/ipc/domains/batch-import-schemas'
import type { SerializableError } from '../../../shared/types/errors'
import { logThrownError, toThrownWebError } from '../dispatcher-errors'
import { recordOperationMetrics } from '../operation-metrics'
import type { RunAccepted, WebRuns } from '../web-runs'
import type { DispatcherDeps, OverrideHandler } from './types'

/** How an operation ended, as the browser may see it. */
export type RunEnd<R> = { result: R } | { failure: { status: number; body: SerializableError } }

interface RunToAccept<R> {
  /** Dispatcher key, for the log and the metrics. */
  key: string
  runs: WebRuns<R>
  /** Chosen by the client, so that it can ask for the run even if this answer is lost. */
  runId: unknown
  /** What the user is told about the run besides its state, see WebRuns.latest. */
  details?: object
  /** Looks something up before the start; what it returns is the answer (a refusal). */
  check?: () => Promise<unknown>
  /** Throws at once when the operation is refused; a later rejection is the run's failure. */
  start: (userId: number) => Promise<RunEnd<R>>
}

export async function acceptRun<R extends object>(
  { key, runs, runId: rawRunId, details, check, start }: RunToAccept<R>,
  request: FastifyRequest,
  reply: FastifyReply,
  { events, metrics }: DispatcherDeps
): Promise<unknown> {
  const parsedRunId = BatchImportRunIdSchema.safeParse(rawRunId ?? randomUUID())
  const userId = request.session?.user?.id
  if (!parsedRunId.success || userId === undefined) {
    reply.code(400)
    return { error: 'invalid-run-id', message: 'runId is invalid' }
  }
  const runId = parsedRunId.data
  const accepted: RunAccepted = { accepted: true, runId }
  // The same call delivered twice: the run it asks for is already there.
  if (runs.has(runId, userId)) return accepted
  if (check !== undefined) {
    const refusal = await check()
    if (refusal !== undefined) return refusal
    if (runs.has(runId, userId)) return accepted
  }

  const work = start(userId)
  runs.start(runId, userId, { details })
  const { complete, failed, withResult } = runs.options.events
  const settle = (end: RunEnd<R>): void => {
    if ('failure' in end) {
      const { status, body: error } = end.failure
      recordOperationMetrics({ metrics, key, statusCode: status, result: error })
      runs.fail(runId, userId, error)
      events.publish(userId, failed, { runId, error })
    } else {
      recordOperationMetrics({ metrics, key, statusCode: 200, result: end.result })
      runs.complete(runId, userId, end.result)
      events.publish(userId, complete, withResult ? { ...end.result, runId } : { runId })
    }
  }
  runs.follow(
    work.then(settle, (error: unknown) => {
      const failure = toThrownWebError(error)
      logThrownError(request.log, error, failure, key)
      settle({ failure })
    })
  )
  return accepted
}

/** Where a run stands, or without a run id the user's latest. Owner-checked inside the registry. */
export function runStatusHandler<R>(runs: WebRuns<R>): OverrideHandler {
  return {
    handle(args, request, reply) {
      const user = request.session.user
      if (args.length === 0 && user !== undefined) return runs.latest(user.id)
      const parsedRunId = BatchImportRunIdSchema.safeParse(args[0])
      if (!parsedRunId.success || user === undefined) {
        reply.code(400)
        return { error: 'invalid-run-id', message: 'runId is invalid' }
      }
      return runs.status(parsedRunId.data, { userId: user.id, isAdmin: user.role === 'admin' })
    }
  }
}
