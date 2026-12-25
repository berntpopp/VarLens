/**
 * Fills the compound-het index of the cohort (shared/sql/compound-het-index-sql.ts) in the
 * background, for both backends: one job at a time for each database, and a pause after
 * a failure. Until it is done, searches read the carriers.
 *
 * It starts soon after the index becomes incomplete, not at the first search: whoever
 * imports, deletes, changes a family or writes with another version, the database notes it,
 * and `watchCompoundHetIndex` looks there every few seconds.
 */
import { compoundHetModes } from '../../shared/sql/compound-het-index-sql'
import { mainLogger } from '../services/MainLogger'
import { jobRunner } from '../services/jobs/runner'

const RETRY_AFTER_FAILURE_MS = 5 * 60 * 1000
/** With so few variant rows to read, waiting for the index is faster than reading the carriers. */
const SHORT_FILL_ROWS = 200_000
const SEARCH_WAIT_MS = 3_000
const WATCH_INTERVAL_MS = 5_000

const running = new Map<string, Promise<void>>()
const retryAt = new Map<string, number>()

function start(database: string, fill: () => Promise<void>): Promise<void> | undefined {
  const active = running.get(database)
  if (active !== undefined || Date.now() < (retryAt.get(database) ?? 0)) return active
  const task = fill()
    .catch((error: unknown) => {
      retryAt.set(database, Date.now() + RETRY_AFTER_FAILURE_MS)
      const message = error instanceof Error ? error.message : String(error)
      mainLogger.error(`The compound-het index could not be filled: ${message}`, 'cohort')
    })
    .finally(() => running.delete(database))
  running.set(database, task)
  return task
}

/**
 * Before a cohort search on a `database` whose index misses `rowsLeft` variant rows: starts
 * `fill`. A compound-het search waits when they are few, any other goes on at once.
 */
export async function fillCompoundHetIndexFor(
  search: { inheritance_modes?: readonly string[] },
  database: string,
  rowsLeft: number,
  fill: () => Promise<void>
): Promise<void> {
  const task = start(database, fill)
  if (task === undefined || rowsLeft > SHORT_FILL_ROWS) return
  if (compoundHetModes(search.inheritance_modes).length === 0) return
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, SEARCH_WAIT_MS)
  })
  await Promise.race([task, timeout])
  clearTimeout(timer)
}

/**
 * Calls `startIfNeeded` every few seconds until the returned function is called, but not
 * during an import or a deletion of this process: each of its cases needs the lock.
 */
export function watchCompoundHetIndex(startIfNeeded: () => Promise<void>): () => void {
  let timer: NodeJS.Timeout
  let isStopped = false
  const isBusy = (): boolean =>
    jobRunner.list({ status: 'running' }).some(({ kind }) => /import|delete/.test(kind))
  const look = async (): Promise<void> => {
    // A database that does not answer now is asked again; the next search says why.
    if (!isBusy()) await startIfNeeded().catch(() => undefined)
    if (!isStopped) schedule()
  }
  const schedule = (): void => {
    timer = setTimeout(() => void look(), WATCH_INTERVAL_MS)
    timer.unref()
  }
  schedule()
  return () => {
    isStopped = true
    clearTimeout(timer)
  }
}

/** Wait for the job of `database`, if one runs (tests). */
export async function awaitCompoundHetFill(database: string): Promise<void> {
  await running.get(database)
}
