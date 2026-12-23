/**
 * Per-user cohort association runs on the web server.
 *
 * Desktop allows one association analysis at a time (JobRunner single-flight)
 * and cancels "the" running one. A shared server must scope both to the user:
 * each user has at most one run, `cancel` only stops the caller's own run,
 * and a server-wide cap bounds the CPU spent on statistics. Progress is
 * pushed to the caller's SSE stream as `cohort:geneBurdenProgress`, the same
 * event name the desktop renderer subscribes to.
 */
import type { PostgresAssociationDataBuilder } from '../../../main/storage/postgres/PostgresAssociationDataBuilder'
import type { AssociationBatch, AssociationConfig } from '../../../main/statistics/types'
import type { WebEventHub } from '../events'
import { WEB_EVENT_ASSOCIATION_PROGRESS } from '../web-event-types'

export const DEFAULT_MAX_CONCURRENT_ASSOCIATION_RUNS = 2
/** Server shutdown: a run that does not stop within this time is given up. */
const STOP_GRACE_MS = 1000

export class AssociationBusyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AssociationBusyError'
  }
}

/** The server is stopping and the run did not react, e.g. because the database blocks its query. */
export class AssociationInterruptedError extends Error {
  constructor() {
    super('The association analysis was interrupted by a server shutdown')
    this.name = 'AssociationInterruptedError'
  }
}

export interface AssociationRunContext {
  signal: AbortSignal
  onProgress: (progress: { completed: number; total: number }) => void
  readGenes: (config: AssociationConfig) => AsyncIterable<AssociationBatch>
}

export class WebAssociationRuns {
  private readonly active = new Map<
    number,
    { controller: AbortController; giveUp: (reason: AssociationInterruptedError) => void }
  >()
  private readonly maxConcurrent: number

  constructor(
    private readonly options: {
      builder: Pick<PostgresAssociationDataBuilder, 'batches'>
      events: Pick<WebEventHub, 'publish'>
      maxConcurrent?: number
    }
  ) {
    this.maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_ASSOCIATION_RUNS
  }

  /** Throws {@link AssociationBusyError} while the user may not start a run. */
  assertFree(userId: number): void {
    if (this.active.has(userId)) {
      throw new AssociationBusyError('An association analysis is already running')
    }
    if (this.active.size >= this.maxConcurrent) {
      throw new AssociationBusyError(
        'The server is already running the maximum number of association analyses. Try again shortly.'
      )
    }
  }

  /** Run `execute` as the user's single association run. */
  async run<T>(userId: number, execute: (ctx: AssociationRunContext) => Promise<T>): Promise<T> {
    this.assertFree(userId)
    const controller = new AbortController()
    let giveUp: (reason: AssociationInterruptedError) => void = () => undefined
    const givenUp = new Promise<never>((_resolve, reject) => {
      giveUp = reject
    })
    this.active.set(userId, { controller, giveUp })
    try {
      const work = execute({
        signal: controller.signal,
        onProgress: (progress) =>
          this.options.events.publish(userId, WEB_EVENT_ASSOCIATION_PROGRESS, progress),
        readGenes: (config) =>
          this.options.builder.batches(
            config.groupA_ids,
            config.groupB_ids,
            config.filters,
            config.covariates
          )
      })
      return await Promise.race([work, givenUp])
    } finally {
      if (this.active.get(userId)?.controller === controller) this.active.delete(userId)
    }
  }

  /** Cancel the caller's own run. Returns whether one was running. */
  cancel(userId: number): boolean {
    const run = this.active.get(userId)
    if (run === undefined) return false
    run.controller.abort()
    return true
  }

  /**
   * Stop every run (server shutdown). One that waits for the database cannot
   * stop; it is given up early enough for its audit row to be written.
   */
  cancelAll(graceMs = STOP_GRACE_MS): void {
    for (const { controller } of this.active.values()) controller.abort()
    setTimeout(() => {
      for (const { giveUp } of this.active.values()) giveUp(new AssociationInterruptedError())
    }, graceMs).unref()
  }
}
