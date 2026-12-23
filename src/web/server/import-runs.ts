/**
 * Imports started over HTTP, tracked from accept to result.
 *
 * `import:start`, `import:startMultiFile` and `batch-import:start` do not hold
 * their request open for the import (a proxy or load-balancer timeout would
 * cut it, and a browser reload would lose the result). They start the import,
 * register the run here and answer at once with its run id. The result then
 * travels three ways (`<domain>` is `import` or `batch-import`):
 *
 *   - `<domain>:complete` carries it on success
 *   - `<domain>:failed` carries the error when the import rejects
 *   - `<domain>:status` returns either for the run id, for a client that
 *     reconnects, reloads, or missed the event
 *
 * Runs are kept in memory, as the jobs themselves are: after a server restart
 * a run is `unknown` and the interrupted import is cleaned up by the import
 * recovery. Settled runs are kept long enough for a client to come back.
 */
import type { ImportResult, MultiFileImportResult } from '../../main/ipc/handlers/import-logic'
import type { BatchResult } from '../../shared/types/api'
import type { SerializableError } from '../../shared/types/errors'

/** `jobId` is set where the job is known when the run is accepted (batches). */
type TrackedStatus<R> =
  | { state: 'running'; jobId?: string }
  | { state: 'completed'; jobId?: string; result: R }
  | { state: 'failed'; jobId?: string; error: SerializableError }

export type ImportRunStatus<R> = TrackedStatus<R> | { state: 'unknown' }

/** What a start call answers with. */
export interface ImportAccepted {
  accepted: true
  runId: string
  jobId?: string
}

interface TrackedRun<R> {
  userId: number
  runId: string
  status: TrackedStatus<R>
  settledAt: number | null
}

/** A settled run stays readable this long. */
export const SETTLED_RUN_TTL_MS = 60 * 60 * 1000
/** Upper bound on tracked runs; the oldest settled ones go first. */
export const MAX_TRACKED_RUNS = 200

const runKey = (userId: number, runId: string): string => `${userId}\u0000${runId}`

export class ImportRuns<R> {
  private readonly runs = new Map<string, TrackedRun<R>>()
  private readonly ending = new Set<Promise<void>>()

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * True while this user has a tracked run with that id. Run ids are scoped
   * to their user: another user's id is neither visible nor "in use", so no
   * answer of the server reveals that it exists.
   */
  has(runId: string, userId: number): boolean {
    this.prune()
    return this.runs.has(runKey(userId, runId))
  }

  start(runId: string, userId: number, jobId?: string): void {
    this.prune()
    this.runs.set(runKey(userId, runId), {
      userId,
      runId,
      status: { state: 'running', ...(jobId !== undefined ? { jobId } : {}) },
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
  status(runId: string, viewer: { userId: number; isAdmin: boolean }): ImportRunStatus<R> {
    this.prune()
    const own = this.runs.get(runKey(viewer.userId, runId))
    if (own !== undefined) return own.status
    if (!viewer.isAdmin) return { state: 'unknown' }
    for (const run of this.runs.values()) {
      if (run.runId === runId) return run.status
    }
    return { state: 'unknown' }
  }

  /** `end` settles when nothing is left to do for the run, its audit row included. */
  follow(end: Promise<void>): void {
    this.ending.add(end)
    void end.finally(() => this.ending.delete(end))
  }

  /** Server shutdown: the runs still write their audit rows after their job has stopped. */
  async whenEnded(timeoutMs: number): Promise<void> {
    if (this.ending.size === 0) return
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs)
    })
    await Promise.race([Promise.all(this.ending), timeout])
    clearTimeout(timer)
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
  }

  private prune(): void {
    const cutoff = this.now() - SETTLED_RUN_TTL_MS
    for (const [key, run] of this.runs) {
      if (run.settledAt !== null && run.settledAt < cutoff) this.runs.delete(key)
    }
    if (this.runs.size <= MAX_TRACKED_RUNS) return
    const settled = [...this.runs.entries()]
      .filter(([, run]) => run.settledAt !== null)
      .sort((a, b) => (a[1].settledAt ?? 0) - (b[1].settledAt ?? 0))
    for (const [key] of settled) {
      if (this.runs.size <= MAX_TRACKED_RUNS) break
      this.runs.delete(key)
    }
  }
}

/** Process-wide, like the JobRunner the runs execute on. */
export const batchImportRuns = new ImportRuns<BatchResult>()
export const importRuns = new ImportRuns<ImportResult | MultiFileImportResult>()
