/**
 * Waiting for the SQLite write lock in the bulk workers (import, delete,
 * summary rebuild). They wait for each other for as long as a whole rebuild
 * takes. A `busy_timeout` of that length blocks the thread inside SQLite: a
 * cancel message is not read and the app cannot quit until the lock is free.
 * Here the wait is many short attempts with the event loop running in between.
 *
 * Only taking the lock is retried, never the work done under it.
 *
 * Runs inside worker threads: no MainLogger / Electron imports.
 */
import type { Database as DatabaseType } from 'better-sqlite3-multiple-ciphers'
import { DATABASE_CONFIG } from '../../shared/config'

/** One attempt inside SQLite, and the pause for the event loop after it. */
const ATTEMPT_MS = 200
const PAUSE_MS = 20

export interface LockWait {
  /** Polled while waiting; true ends the wait. The work under the lock does not poll it. */
  isCancelled?: () => boolean
  timeoutMs?: number
}

export type LockedRun<T> = { done: true; value: T } | { done: false }

const isBusy = (e: unknown): boolean =>
  e instanceof Error && 'code' in e && String(e.code).startsWith('SQLITE_BUSY')

/**
 * Open a write transaction. False when cancelled while waiting (none is open
 * then); throws SQLite's busy error once `timeoutMs` is over.
 */
export async function beginWrite(db: DatabaseType, wait: LockWait = {}): Promise<boolean> {
  const { isCancelled = () => false, timeoutMs = DATABASE_CONFIG.BULK_WORKER_LOCK_WAIT_MS } = wait
  const deadline = Date.now() + timeoutMs
  const busyTimeout = db.pragma('busy_timeout', { simple: true }) as number
  for (;;) {
    if (isCancelled()) return false
    db.pragma(`busy_timeout = ${Math.min(ATTEMPT_MS, timeoutMs)}`)
    try {
      db.exec('BEGIN IMMEDIATE')
      return true
    } catch (e) {
      if (!isBusy(e) || Date.now() >= deadline) throw e
    } finally {
      db.pragma(`busy_timeout = ${busyTimeout}`)
    }
    await new Promise((resolve) => setTimeout(resolve, PAUSE_MS))
  }
}

/**
 * Run `work` in one write transaction, or not at all (`done: false`) when
 * cancelled while waiting for the lock. Inside a transaction the caller
 * already holds, `work` simply joins it.
 */
export async function runWithWriteLock<T>(
  db: DatabaseType,
  work: () => T,
  wait: LockWait = {}
): Promise<LockedRun<T>> {
  if (db.inTransaction) return { done: true, value: work() }
  if (!(await beginWrite(db, wait))) return { done: false }
  try {
    const value = work()
    db.exec('COMMIT')
    return { done: true, value }
  } catch (e) {
    if (db.inTransaction) db.exec('ROLLBACK')
    throw e
  }
}
