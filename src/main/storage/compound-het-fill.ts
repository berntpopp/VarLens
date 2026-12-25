/**
 * Fills the compound-het index of the cohort (shared/sql/compound-het-index-sql.ts) in the
 * background, for both backends: one job at a time for each database, and a pause after
 * a failure. Until it is done, searches read the carriers.
 */
import { compoundHetModes } from '../../shared/sql/compound-het-index-sql'
import { mainLogger } from '../services/MainLogger'

const RETRY_AFTER_FAILURE_MS = 5 * 60 * 1000
/** A search waits so long for the index before it reads the carriers, which takes as long. */
const SEARCH_WAIT_MS = 15_000

/** Settles once nothing of it uses the database any more, also after `stop`. */
export type CompoundHetFill = (stop: AbortSignal) => Promise<void>

interface Job {
  over: Promise<void>
  stop: AbortController
}

const running = new Map<string, Job>()
const retryAt = new Map<string, number>()
/** How many steps want the database for themselves now. */
const held = new Map<string, number>()

function start(database: string, fill: CompoundHetFill): Job | undefined {
  if (held.has(database)) return undefined
  const active = running.get(database)
  if (active !== undefined || Date.now() < (retryAt.get(database) ?? 0)) return active
  const stop = new AbortController()
  const over = fill(stop.signal)
    .catch((error: unknown) => {
      if (stop.signal.aborted) return // it goes on where it was, with the next search
      retryAt.set(database, Date.now() + RETRY_AFTER_FAILURE_MS)
      const message = error instanceof Error ? error.message : String(error)
      mainLogger.error(`The compound-het index could not be filled: ${message}`, 'cohort')
    })
    .finally(() => running.delete(database))
  const job = { over, stop }
  running.set(database, job)
  return job
}

/**
 * Before a cohort search on a `database` whose index misses a case or a family: starts
 * `fill`. A compound-het search waits for it a while, any other goes on at once.
 */
export async function fillCompoundHetIndexFor(
  search: { inheritance_modes?: readonly string[] },
  database: string,
  fill: CompoundHetFill
): Promise<void> {
  const job = start(database, fill)
  if (job === undefined || compoundHetModes(search.inheritance_modes).length === 0) return
  let timer: NodeJS.Timeout | undefined
  const noLonger = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, SEARCH_WAIT_MS)
    job.stop.signal.addEventListener('abort', () => resolve())
  })
  await Promise.race([job.over, noLonger])
  clearTimeout(timer)
}

export interface CompoundHetFillHold {
  /** Settles when the job that ran is over; missing when none did. */
  stopped?: Promise<void>
  release: () => void
}

/**
 * For a step that needs `database` for itself, or closes it: stops the job, and none
 * starts before `release`.
 */
export function holdCompoundHetFill(database: string): CompoundHetFillHold {
  held.set(database, (held.get(database) ?? 0) + 1)
  const job = running.get(database)
  job?.stop.abort()
  return {
    stopped: job?.over,
    release: () => {
      const others = (held.get(database) ?? 1) - 1
      if (others === 0) held.delete(database)
      else held.set(database, others)
    }
  }
}

/** Wait for the job of `database`, if one runs (tests). */
export async function awaitCompoundHetFill(database: string): Promise<void> {
  await running.get(database)?.over
}
