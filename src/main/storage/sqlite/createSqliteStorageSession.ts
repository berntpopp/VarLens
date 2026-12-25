import { DatabaseService } from '../../database/DatabaseService'
import { DbPool } from '../../database/DbPool'
import { removeRekeyLeftovers } from '../../database/rekeyed-copy'
import { WrongPasswordError } from '../../database/errors'
import { tryResolveGeneRefDbPath } from '../../database/geneReferenceLoader'
import { isNotADatabaseError } from '../../database/sqlite-error'
import { getWorkerThreads } from '../../ipc/dbPoolManager'
import { SqliteStorageSession } from './SqliteStorageSession'
import { prewarmHpoIndexInPool } from '../../services/phenotype/hpo-similarity-db'

const hasKey = (key?: string): key is string => key !== undefined && key.length > 0

/** Worker-bundle overrides for tests; production resolves both next to the main bundle. */
export interface SqliteStorageSessionWorkerPaths {
  dbWorkerPath?: string
  writeWorkerPath?: string | null
}

/** Opens and migrates the file here, in the calling thread. */
function openHere(dbPath: string, key?: string): DatabaseService {
  // A wrong/missing key against an actually-encrypted file fails INSIDE the
  // DatabaseService constructor (the `journal_mode` pragma is what triggers
  // SQLite's read validation).
  let databaseService: DatabaseService
  try {
    databaseService = new DatabaseService(dbPath, key)
  } catch (error) {
    if (hasKey(key) && isNotADatabaseError(error)) throw new WrongPasswordError()
    throw error
  }
  try {
    databaseService.database.prepare('SELECT count(*) FROM sqlite_master').get()
  } catch (error) {
    databaseService.close()
    throw hasKey(key) && isNotADatabaseError(error) ? new WrongPasswordError() : error
  }
  // The database opens, so what an interrupted password change left is garbage.
  removeRekeyLeftovers(dbPath)
  return databaseService
}

/**
 * `isPrepared`: a worker opened and migrated the file (`migrateSqliteOffThread`), so that
 * the calling thread does not touch it.
 */
export function createSqliteStorageSession(
  dbPath: string,
  key?: string,
  workerPaths: SqliteStorageSessionWorkerPaths = {},
  isPrepared = false
): SqliteStorageSession {
  const databaseService = isPrepared
    ? new DatabaseService(dbPath, key, true)
    : openHere(dbPath, key)

  const geneRefDbPath = tryResolveGeneRefDbPath()

  const configuredWorkerThreads = getWorkerThreads()
  const maxThreads = configuredWorkerThreads > 0 ? configuredWorkerThreads : undefined
  const dbPool = new DbPool()

  dbPool.init(dbPath, key, {
    ...(maxThreads !== undefined ? { maxThreads } : {}),
    ...(geneRefDbPath !== undefined ? { geneRefDbPath } : {}),
    ...(workerPaths.dbWorkerPath !== undefined ? { workerPath: workerPaths.dbWorkerPath } : {})
  })

  prewarmHpoIndexInPool(dbPool)

  return new SqliteStorageSession({
    databaseService,
    dbPool,
    ...(workerPaths.writeWorkerPath !== undefined
      ? { writeWorkerPath: workerPaths.writeWorkerPath }
      : {})
  })
}
