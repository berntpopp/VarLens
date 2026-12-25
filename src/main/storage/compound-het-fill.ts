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
 * Before a cohort search on a `database` whose index misses a case or a family: starts
 * `fill`. A compound-het search waits for it a while, any other goes on at once.
 */
export async function fillCompoundHetIndexFor(
  search: { inheritance_modes?: readonly string[] },
  database: string,
  fill: () => Promise<void>
): Promise<void> {
  const task = start(database, fill)
  if (task === undefined || compoundHetModes(search.inheritance_modes).length === 0) return
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, SEARCH_WAIT_MS)
  })
  await Promise.race([task, timeout])
  clearTimeout(timer)
}

/** Wait for the job of `database`, if one runs (tests). */
export async function awaitCompoundHetFill(database: string): Promise<void> {
  await running.get(database)
}
