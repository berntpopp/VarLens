import { ConflictError } from '../../ipc/errors'
import { keepAsStuck } from '../drive/stuck-threads'
import { jobRunner } from './runner'
import { describeRunningWork } from './running-work'

/**
 * What is currently using the database from outside the session's own
 * connections (main connection, read pool, writer thread).
 *
 * Imports, exports, deletes and association runs are `jobRunner` jobs. The
 * cohort-summary rebuild worker is not (it is also spawned at startup and
 * after imports, outside any job), so it registers here instead.
 *
 * Operations that need the database file to themselves (re-key, migration)
 * or that replace the open session (open, create, switch) refuse to start
 * while this list is non-empty -- see `assertNoActiveDatabaseWork`.
 */
let untrackedWorkers = new Set<{ label: string; work: Promise<unknown> }>()

/** Register a database worker that runs outside the JobRunner until `work` settles. */
export function trackDatabaseWorker<T>(label: string, work: Promise<T>): Promise<T> {
  const entry = { label, work }
  untrackedWorkers.add(entry)
  const release = (): void => void untrackedWorkers.delete(entry)
  work.then(release, release)
  return work
}

/** Human-readable labels of everything currently working against the database. */
export function listActiveDatabaseWork(): string[] {
  const jobs = jobRunner.list({ status: 'running' }).map((job) => job.kind.replace(/_/g, ' '))
  return [...new Set([...jobs, ...[...untrackedWorkers].map(({ label }) => label)])]
}

/** Throws while anything is working against the database. `action` completes "VarLens cannot ...". */
export function assertNoActiveDatabaseWork(action: string): void {
  const active = listActiveDatabaseWork()
  if (active.length > 0) {
    const names = describeRunningWork([...untrackedWorkers].map(({ label }) => label))
    throw new ConflictError(
      `Cannot ${action} while work is in progress (${active.join(', ')})`,
      `VarLens cannot ${action} yet. Still running: ${names.map(({ name }) => name).join(', ')}. ` +
        'Wait until that is finished and try again.'
    )
  }
}

/**
 * The drive of the database does not answer, and the user opens another one. What works
 * against the old one is cancelled and not waited for: its threads may hang for ever.
 */
export async function giveUpDatabaseWork(error: Error): Promise<void> {
  for (const job of jobRunner.list({ status: 'running' })) {
    jobRunner.giveUp(job.id, error)
  }
  for (const { work } of untrackedWorkers) {
    const isOver = keepAsStuck()
    work.then(isOver, isOver)
  }
  untrackedWorkers = new Set()
  // A job is only marked as ended after whoever started it was told.
  await jobRunner.waitForIdle()
}
