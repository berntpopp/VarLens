import type { StorageSession } from '../storage/session'
import { SqliteStorageSession } from '../storage/sqlite/SqliteStorageSession'
import { DriveNotAnsweringError } from './drive/drive-files'
import type { DriveWatch } from './drive/drive-watch'
import type { LeftWork } from './drive/left-work'
import { mainLogger } from './MainLogger'

/** Read-only snapshot of ownership settings read before SQLite migrations run. */
export interface ExistingDatabaseBinding {
  isAccountsEnabled: boolean
  platformIdentity: string | undefined
}

/** Desktop sign-in checks (#295): each throws an AppError to refuse. */
export interface OpenGuard {
  /** Before the file is touched; `key` is undefined for a plaintext database. */
  checkKey(key: string | undefined): void
  /** Read-only check on an existing SQLite file before write migrations run. */
  checkExisting?(binding: ExistingDatabaseBinding): void
  /** On a new session, before it becomes current. */
  checkSession(session: StorageSession): Promise<void>
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** Close a session that never became current, dropping any SQLite key copy. */
export async function closeBestEffort(session: StorageSession): Promise<void> {
  try {
    if (session instanceof SqliteStorageSession) await session.closeForLock()
    else await session.close()
  } catch (error) {
    mainLogger.warn(`Failed to close the new session: ${errorText(error)}`, 'DatabaseManager')
  }
}

/**
 * Close the open session for a desktop sign-in lock (#295). Drops the key
 * first and never hangs when the drive of the open database stopped answering
 * before or during the close.
 */
export async function closeSessionForLock(
  session: StorageSession,
  drive: DriveWatch | null,
  leftWork: LeftWork
): Promise<void> {
  const giveUpLostDrive = (path: string): void => {
    if (session instanceof SqliteStorageSession) session.getDatabaseService().discardKey()
    const unfinished = session.giveUp?.(new DriveNotAnsweringError(path)) ?? null
    if (unfinished !== null) leftWork.leave(path, unfinished)
  }

  if (drive?.state === 'lost') {
    giveUpLostDrive(drive.path)
    return
  }

  const closing = session instanceof SqliteStorageSession ? session.closeForLock() : session.close()
  if (drive === null) {
    await closing
    return
  }

  const isLost = new Promise<void>((done) => {
    drive.onceLost(() => {
      giveUpLostDrive(drive.path)
      done()
    })
  })
  await Promise.race([closing, isLost])
}
