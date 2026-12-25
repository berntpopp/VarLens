import type { DatabaseService } from './DatabaseService'
import { mainLogger } from '../services/MainLogger'
import { getGeneReferenceDb } from './geneReferenceLoader'
import {
  runSessionRead,
  type SessionRead,
  type SessionReadArgs,
  type SessionReadResult
} from './session-reads'
import {
  runSessionWrite,
  type SessionWrite,
  type SessionWriteArgs,
  type SessionWriteResult
} from './session-writes'

/** The threads that have connections to the open database (SqliteStorageSession). */
export interface OffThread {
  read<T extends SessionRead>(name: T, args: SessionReadArgs<T>): Promise<SessionReadResult<T>>
  write<T extends SessionWrite>(name: T, args: SessionWriteArgs<T>): Promise<SessionWriteResult<T>>
}

/** A read of the open database that does not block the app; see session-reads.ts. */
export async function readDb<T extends SessionRead>(
  db: DatabaseService,
  name: T,
  ...args: SessionReadArgs<T>
): Promise<SessionReadResult<T>> {
  if (db.offThread !== undefined && db.offThread !== null) return db.offThread.read(name, args)
  return runSessionRead({ db, geneReference: getGeneReferenceDb }, name, args)
}

/** Likewise a write, in turn with all others; see session-writes.ts. */
export async function writeDb<T extends SessionWrite>(
  db: DatabaseService,
  name: T,
  ...args: SessionWriteArgs<T>
): Promise<SessionWriteResult<T>> {
  if (db.offThread !== undefined && db.offThread !== null) return db.offThread.write(name, args)
  return runSessionWrite(db, name, args)
}

/** What an opened database needs first; nothing when that cannot be found out. */
export async function readStartupState(
  db: DatabaseService
): Promise<SessionReadResult<'startup:state'>> {
  if (db.offThread === undefined || db.offThread === null) {
    return { isInterrupted: db.hasInterruptedImports(), needsRebuild: db.needsStartupRebuild() }
  }
  try {
    return await db.offThread.read('startup:state', [])
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    mainLogger.warn(`Failed to check what the database needs: ${message}`, 'database')
    return { isInterrupted: false, needsRebuild: false }
  }
}
