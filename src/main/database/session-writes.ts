/**
 * Small writes of the main process itself, by name: they run on the writer thread like
 * the changes that users make, see session-reads.ts. Call them with `writeDb`.
 */
import type { Database as DatabaseType } from 'better-sqlite3-multiple-ciphers'
import { DATABASE_CONFIG } from '../../shared/config'
import { apiCacheOf, type ApiCachePrefix } from '../services/api/ApiCache'
import type { CaseRepository } from './CaseRepository'

/** A DatabaseService, or the repositories of the writer thread. */
export interface WriteSource {
  database: DatabaseType
  cases: Pick<CaseRepository, 'insertImportFile'>
}

type ImportFileRow = Parameters<CaseRepository['insertImportFile']>[0]

/** Before the last connection is closed: up-to-date statistics and an empty log. */
export function finishDatabase(db: DatabaseType): void {
  // Cap ANALYZE sampling so optimize finishes quickly even on large tables
  db.pragma(`analysis_limit = ${DATABASE_CONFIG.ANALYSIS_LIMIT}`)
  // Analyse tables whose statistics have gone stale since the connection opened
  db.pragma('optimize')
  // Merge the WAL back into the main DB file so the next open is fast
  db.pragma('wal_checkpoint(TRUNCATE)')
}

const WRITES = {
  'api-cache:set': (db: WriteSource, key: string, data: string, ttlDays?: number) =>
    apiCacheOf(db.database).set(key, data, ttlDays),
  'api-cache:clear': (db: WriteSource, prefix: ApiCachePrefix) =>
    apiCacheOf(db.database).clearByPrefix(prefix),
  'api-cache:deleteExpired': (db: WriteSource) => apiCacheOf(db.database).cleanupExpired(),
  finish: (db: WriteSource) => finishDatabase(db.database),
  'import-file:record': (db: WriteSource, row: ImportFileRow) => {
    db.cases.insertImportFile(row)
  }
}

export type SessionWrite = keyof typeof WRITES
export type SessionWriteArgs<T extends SessionWrite> =
  Parameters<(typeof WRITES)[T]> extends [WriteSource, ...infer P] ? P : []
export type SessionWriteResult<T extends SessionWrite> = ReturnType<(typeof WRITES)[T]>

/** In the thread that has the connection. */
export function runSessionWrite<T extends SessionWrite>(
  db: WriteSource,
  name: T,
  args: SessionWriteArgs<T>
): SessionWriteResult<T> {
  const write = WRITES[name] as unknown as (
    db: WriteSource,
    ...args: unknown[]
  ) => SessionWriteResult<T>
  return write(db, ...args)
}
