/**
 * Long operations started over HTTP, tracked from accept to outcome.
 *
 * An import, a case deletion or a gene-burden analysis does not hold its
 * request open (a proxy or load-balancer timeout would cut it, and a browser
 * reload would lose the result). The start call registers the run here and
 * answers at once with its run id. The outcome then travels three ways:
 *
 *   - the `complete` event of its kind carries the result, or only the news
 *     that there is one (a result too large for the event ring)
 *   - the `failed` event carries the error
 *   - the status call returns either for the run id, for a client that
 *     reconnects or missed the event; without a run id, the state and the
 *     `details` of the user's latest run, for a page that knows no id
 *
 * Runs are kept in memory, as the work itself is: after a server restart a
 * run is `unknown`. What a stopped import or deletion left behind is cleaned
 * up by their own recovery. Settled runs are kept long enough for a client to
 * come back.
 */
import type { ImportResult, MultiFileImportResult } from '../../main/ipc/handlers/import-logic'
import type { BatchResult } from '../../shared/types/api'
import type { AssociationResults } from '../../main/statistics/types'
import type { CaseDeleteJobResult } from '../../shared/types/case-delete-job'
import type { SerializableError } from '../../shared/types/errors'
import {
  WEB_EVENT_ASSOCIATION_COMPLETE,
  WEB_EVENT_ASSOCIATION_FAILED,
  WEB_EVENT_BATCH_IMPORT_COMPLETE,
  WEB_EVENT_BATCH_IMPORT_FAILED,
  WEB_EVENT_CASE_DELETE_COMPLETE,
  WEB_EVENT_CASE_DELETE_FAILED,
  WEB_EVENT_IMPORT_COMPLETE,
  WEB_EVENT_IMPORT_FAILED
} from './web-event-types'

/** `jobId` is set where the job is known when the run is accepted (batches). */
type TrackedStatus<R> =
  | { state: 'running'; jobId?: string }
  | { state: 'completed'; jobId?: string; result: R }
  | { state: 'failed'; jobId?: string; error: SerializableError }

export type WebRunStatus<R> = TrackedStatus<R> | { state: 'unknown' }

/** A run without its result, which can be large. */
export type LatestWebRun =
  | { state: 'running' | 'completed' | 'failed'; runId: string; details?: object }
  | { state: 'unknown' }

/** What a start call answers with. */
export interface RunAccepted {
  accepted: true
  runId: string
  jobId?: string
}

interface TrackedRun<R> {
  userId: number
  runId: string
  status: TrackedStatus<R>
  details?: object
  settledAt: number | null
}

interface WebRunOptions {
  /** `withResult`: the complete event carries the result, not only the run id. */
  events: { complete: string; failed: string; withResult: boolean }
  /** A settled run stays readable this long. */
  ttlMs: number
  /** Upper bounds on tracked runs; the oldest settled ones go first. */
  maxRuns: number
  maxRunsPerUser: number
}

const runKey = (userId: number, runId: string): string => `${userId}\u0000${runId}`

export class WebRuns<R> {
  private readonly runs = new Map<string, TrackedRun<R>>()
  private readonly ending = new Set<Promise<void>>()

  constructor(
    readonly options: WebRunOptions,
    private readonly now: () => number = Date.now
  ) {}

  /**
   * True while this user has a tracked run with that id. Run ids are scoped
   * to their user: another user's id is neither visible nor "in use", so no
   * answer of the server reveals that it exists.
   */
  has(runId: string, userId: number): boolean {
    this.prune()
    return this.runs.has(runKey(userId, runId))
  }

  /** `details` describe the run to its user; the owner of the object may update it. */
  start(
    runId: string,
    userId: number,
    { jobId, details }: { jobId?: string; details?: object } = {}
  ): void {
    this.prune()
    this.runs.set(runKey(userId, runId), {
      userId,
      runId,
      status: { state: 'running', ...(jobId !== undefined ? { jobId } : {}) },
      ...(details !== undefined ? { details } : {}),
      settledAt: null
    })
  }

  complete(runId: string, userId: number, result: R): void {
    this.settle(runKey(userId, runId), (status) => ({ ...status, state: 'completed', result }))
  }

  fail(runId: string, userId: number, error: SerializableError): void {
    this.settle(runKey(userId, runId), (status) => ({ ...status, state: 'failed', error }))
  }

  /**
   * The run as its owner may see it. Somebody else's run and an unknown run
   * look the same, so a run id cannot be probed. An admin without a run of
   * that id sees the one of whoever has it.
   */
  status(runId: string, viewer: { userId: number; isAdmin: boolean }): WebRunStatus<R> {
    this.prune()
    const own = this.runs.get(runKey(viewer.userId, runId))
    if (own !== undefined) return own.status
    if (!viewer.isAdmin) return { state: 'unknown' }
    for (const run of this.runs.values()) {
      if (run.runId === runId) return run.status
    }
    return { state: 'unknown' }
  }

  /** The run this user started last, by whichever page. */
  latest(userId: number): LatestWebRun {
    this.prune()
    const run = [...this.runs.values()].filter((candidate) => candidate.userId === userId).pop()
    if (run === undefined) return { state: 'unknown' }
    const { runId, details } = run
    return { state: run.status.state, runId, ...(details !== undefined ? { details } : {}) }
  }

  /** `end` settles when nothing is left to do for the run, its audit row included. */
  follow(end: Promise<void>): void {
    this.ending.add(end)
    void end.finally(() => this.ending.delete(end))
  }

  /**
   * Server shutdown: the runs still write their audit rows after their job has
   * stopped. Returns the users of the runs that did not end in time.
   */
  async whenEnded(timeoutMs: number): Promise<number[]> {
    if (this.ending.size === 0) return []
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs)
    })
    const first = await Promise.race([Promise.all(this.ending), timeout])
    clearTimeout(timer)
    if (first !== 'timeout') return []
    return [...this.runs.values()]
      .filter((run) => run.status.state === 'running')
      .map((run) => run.userId)
  }

  private settle(
    key: string,
    next: (status: { jobId?: string }) => Exclude<TrackedStatus<R>, { state: 'running' }>
  ): void {
    const run = this.runs.get(key)
    if (run === undefined) return
    const { jobId } = run.status
    run.status = next(jobId !== undefined ? { jobId } : {})
    run.settledAt = this.now()
    this.prune()
    // Without further calls nothing else would let go of the result.
    setTimeout(() => this.prune(), this.options.ttlMs + 1).unref()
  }

  private prune(): void {
    const cutoff = this.now() - this.options.ttlMs
    for (const [key, run] of this.runs) {
      if (run.settledAt !== null && run.settledAt < cutoff) this.runs.delete(key)
    }
    const perUser = new Map<number, number>()
    for (const { userId } of this.runs.values()) {
      perUser.set(userId, (perUser.get(userId) ?? 0) + 1)
    }
    const { maxRuns, maxRunsPerUser } = this.options
    const settled = [...this.runs.entries()]
      .filter(([, run]) => run.settledAt !== null)
      .sort((a, b) => (a[1].settledAt ?? 0) - (b[1].settledAt ?? 0))
    for (const [key, { userId }] of settled) {
      const own = perUser.get(userId) ?? 0
      if (this.runs.size <= maxRuns && own <= maxRunsPerUser) continue
      this.runs.delete(key)
      perUser.set(userId, own - 1)
    }
  }
}

const HOUR_MS = 60 * 60 * 1000
/** Results of a few hundred bytes to a few hundred kilobytes. */
const SMALL_RESULTS = { ttlMs: HOUR_MS, maxRuns: 200, maxRunsPerUser: 200 }

/** Process-wide, like the JobRunner most of the runs execute on. */
export const batchImportRuns = new WebRuns<BatchResult>({
  ...SMALL_RESULTS,
  events: {
    complete: WEB_EVENT_BATCH_IMPORT_COMPLETE,
    failed: WEB_EVENT_BATCH_IMPORT_FAILED,
    withResult: true
  }
})
export const importRuns = new WebRuns<ImportResult | MultiFileImportResult>({
  ...SMALL_RESULTS,
  events: {
    complete: WEB_EVENT_IMPORT_COMPLETE,
    failed: WEB_EVENT_IMPORT_FAILED,
    withResult: true
  }
})
export const caseDeleteRuns = new WebRuns<CaseDeleteJobResult>({
  ...SMALL_RESULTS,
  events: {
    complete: WEB_EVENT_CASE_DELETE_COMPLETE,
    failed: WEB_EVENT_CASE_DELETE_FAILED,
    withResult: true
  }
})
/** One row per gene (20,000 genes: 10 MB of JSON), so few are kept, and not for long. */
export const associationRuns = new WebRuns<AssociationResults>({
  ttlMs: 10 * 60 * 1000,
  maxRuns: 6,
  maxRunsPerUser: 2,
  events: {
    complete: WEB_EVENT_ASSOCIATION_COMPLETE,
    failed: WEB_EVENT_ASSOCIATION_FAILED,
    withResult: false
  }
})

/**
 * Server shutdown: waits for every run that is still ending, see
 * {@link WebRuns.whenEnded}. Returns those that did not, without any detail of
 * a case: their audit rows may be missing.
 */
export async function allRunsEnded(
  timeoutMs: number
): Promise<Array<{ operation: string; userId: number }>> {
  const kinds = {
    'batch import': batchImportRuns,
    import: importRuns,
    'case deletion': caseDeleteRuns,
    'burden analysis': associationRuns
  }
  const unfinished = await Promise.all(
    Object.entries(kinds).map(async ([operation, runs]) =>
      (await runs.whenEnded(timeoutMs)).map((userId) => ({ operation, userId }))
    )
  )
  return unfinished.flat()
}
