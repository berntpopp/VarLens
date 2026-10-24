/**
 * DatabaseManager - Manages database lifecycle with encryption support
 *
 * Provides open/close/switch operations with rollback on failure.
 * Handles encryption detection and password validation.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { DatabaseService } from '../database/DatabaseService'
import {
  DatabaseError,
  DatabaseSwitchCancelledError,
  DatabaseSwitchedError,
  WrongPasswordError
} from '../database/errors'
import { AppError } from '../ipc/errors'
import { ErrorCode } from '../../shared/types/errors'
import { CancellableSwitches } from './cancellable-switches'
import { RecentDatabasesService, type RecentDatabase } from './RecentDatabasesService'
import { mainLogger } from './MainLogger'
import { DatabaseFiles, type Creation } from './drive/database-files'
import { DriveNotAnsweringError, onDrive } from './drive/drive-files'
import { DriveWatch, touch, type DriveState } from './drive/drive-watch'
import { LeftWork } from './drive/left-work'
import {
  assertNoActiveDatabaseWork,
  giveUpDatabaseWork,
  listActiveDatabaseWork
} from './jobs/database-activity'
import { SqliteStorageSession } from '../storage/sqlite/SqliteStorageSession'
import type { StorageSession } from '../storage/session'

/** A longer step on the open file, see `withLifecycleLock`. */
interface Lock {
  /** The drive was lost and the user went on: what is open now is not its business. */
  isGivenUp: boolean
  work: Promise<unknown>
  fail: (error: Error) => void
}

/** For a password change or an encryption; nobody can say how far it got. */
const LOCK_LOST =
  'The drive with the database stopped answering meanwhile. Nothing is lost, but this may still ' +
  'be finished when the drive answers again. If the new password does not open the database ' +
  'then, use the old one.'

/**
 * DatabaseManager class
 *
 * Centralized lifecycle manager for database connections.
 * Ensures safe switching between databases with rollback on failure.
 */
export class DatabaseManager {
  private currentSession: StorageSession | null = null
  /** The id of the open session, then those of earlier sessions with the same data in them. */
  private sessionIds: string[] = []
  private recentDatabases: RecentDatabasesService
  /** Tail of the lifecycle queue: open/switch/create/close run one at a time (#561). */
  private lifecycleTail: Promise<unknown> = Promise.resolve()
  /** Settles when the last `withLifecycleLock` is over. */
  private lockReleased: Promise<unknown> = Promise.resolve()
  /** Re-entrancy scope so operations inside `withLifecycleLock` don't deadlock on `serialize`. */
  private readonly lifecycleLockScope = new AsyncLocalStorage<Lock>()
  private lock: Lock | null = null
  /** The session that was open when the current IPC call began. */
  private readonly callScope = new AsyncLocalStorage<{ sessionId: string | null }>()
  /** Openings on their way that the user may cancel, see `runSwitch`. */
  private readonly switches = new CancellableSwitches()
  private readonly leftWork = new LeftWork()
  private readonly files = new DatabaseFiles(this.switches, this.leftWork)
  /** Of the drive with the open file; stays while the file is encrypted. */
  private drive: DriveWatch | null = null
  /** Told when the drive of the open database stops answering, and when it is back. */
  onDriveState: (state: DriveState) => void = () => undefined
  /** Desktop sign-in (#295): checks every session before it becomes active. */
  private openGuard: OpenGuard | undefined

  setOpenGuard(guard: OpenGuard): void {
    this.openGuard = guard
  }

  /**
   * Create a DatabaseManager
   *
   * @param recentDatabases - Service for managing recent databases list
   */
  constructor(recentDatabases: RecentDatabasesService) {
    this.recentDatabases = recentDatabases
  }

  /**
   * Open a database at the specified path
   *
   * Closes current database if open. Validates encryption password if provided. The file
   * must exist: only `createDatabase` makes a new one.
   *
   * @param dbPath - Path to the database file
   * @param key - Optional encryption key
   * @throws WrongPasswordError if password is incorrect
   * @throws DatabaseError if database cannot be opened
   */
  async open(dbPath: string, key?: string): Promise<void> {
    if (this.isInLock()) return this.openUnlocked(dbPath, key)
    return this.serialize(() => this.openUnlocked(dbPath, key))
  }

  private async openUnlocked(dbPath: string, key?: string): Promise<void> {
    assertNoActiveDatabaseWork('open a database')
    try {
      await this.closeUnlocked()
      await this.openInstead(dbPath, key)
    } catch (error) {
      if (error instanceof WrongPasswordError || error instanceof AppError) throw error

      throw new DatabaseError(
        `Failed to open database at ${dbPath}`,
        error instanceof Error ? error : undefined
      )
    }
  }

  async openSqlite(path: string, key?: string): Promise<void> {
    await this.open(path, key)
  }

  /**
   * Detect if a database is encrypted without fully opening it
   *
   * @param dbPath - Path to the database file
   * @returns Object indicating if password is needed
   * @throws DatabaseError if database cannot be read
   */
  openDetectEncryption(dbPath: string): Promise<{ needsPassword: boolean }> {
    return onDrive({ task: 'detectEncryption' }, dbPath)
  }

  detectSqliteEncryption(path: string): Promise<{ needsPassword: boolean }> {
    return this.openDetectEncryption(path)
  }

  /**
   * Create a new database at the specified path
   *
   * Opens the new database first and closes the current one after, so a failed
   * creation leaves the current database open. Creates encrypted database if key provided.
   *
   * @param dbPath - Path for the new database file
   * @param key - Optional encryption key
   * @throws DatabaseError if database cannot be created
   */
  async createDatabase(dbPath: string, key?: string): Promise<void> {
    return this.serialize(() => this.createDatabaseUnlocked(dbPath, key))
  }

  private async createDatabaseUnlocked(dbPath: string, key?: string): Promise<void> {
    await this.assertIdle('create a database')
    const creation: Creation = {}
    try {
      await this.switchDatabaseUnlocked(dbPath, key, creation)
    } catch (error) {
      if (error instanceof DatabaseSwitchCancelledError) this.files.takeBack(dbPath, creation)
      if (error instanceof AppError) throw error
      throw new DatabaseError(
        `Failed to create database at ${dbPath}`,
        error instanceof Error ? error : undefined
      )
    }
  }

  async createSqlite(path: string, key?: string): Promise<void> {
    await this.createDatabase(path, key)
  }

  /**
   * Switch to a different database with rollback on failure
   *
   * Implements safe switching: if new database fails to open,
   * the previous database is restored.
   *
   * @param newPath - Path to the database to switch to
   * @param key - Optional encryption key
   * @throws WrongPasswordError if password is incorrect
   * @throws DatabaseError if switch fails and rollback succeeds
   */
  async switchDatabase(newPath: string, key?: string): Promise<void> {
    return this.serialize(() => this.switchDatabaseUnlocked(newPath, key))
  }

  private async switchDatabaseUnlocked(
    newPath: string,
    key?: string,
    creation?: Creation
  ): Promise<void> {
    await this.assertIdle('open another database')
    try {
      this.switches.assertNotCancelled()
      if (newPath === this.getCurrentPath()) {
        const isOver = this.currentSession?.whenHungWriteIsOver?.() ?? Promise.resolve()
        await this.switches.unlessGivenUp(newPath, isOver)
      }
      await this.openInstead(newPath, key, creation)
    } catch (error) {
      if (
        error instanceof WrongPasswordError ||
        error instanceof DatabaseSwitchCancelledError ||
        error instanceof AppError
      ) {
        throw error
      }
      throw new DatabaseError(
        `Failed to switch to database at ${newPath}`,
        error instanceof Error ? error : undefined
      )
    }
  }

  private async openInstead(dbPath: string, key?: string, creation?: Creation): Promise<void> {
    // A refusal here never opens the file.
    this.openGuard?.checkKey(key)
    const session = await this.files.open(dbPath, key, creation)
    try {
      await this.openGuard?.checkSession(session)
      await this.replaceSession(session, dbPath)
    } catch (error) {
      await closeBestEffort(session)
      this.files.closed(session)
      throw error
    }
  }

  /**
   * The one place where another database becomes the open one. Until then the old one
   * stays, and afterwards nothing fails any more: a caller that got an error could
   * not tell which of the two is open. So an error means that `session` was not taken.
   */
  private async replaceSession(session: StorageSession, recentPath: string | null): Promise<void> {
    this.switches.assertNotCancelled()
    this.isInLock()
    const previous = this.currentSession
    const previousDrive = this.drive
    // It goes on for as long as the previous session is not closed.
    this.drive = null
    this.currentSession = session
    const drive = this.watchDrive(session)
    this.sessionIds = [randomUUID()]
    if (recentPath !== null) {
      try {
        this.recentDatabases.addRecent(recentPath)
      } catch (error) {
        mainLogger.warn(`Could not store the recent databases: ${text(error)}`, 'DatabaseManager')
      }
    }
    if (previous !== null) {
      await this.leftWork.closePrevious(previous, previousDrive)
      this.files.closed(previous)
    }
    // The same file again, where a change may still be stored: see `watchDrive`.
    if (recentPath !== null && this.leftWork.on(recentPath) !== undefined) drive?.lose()
  }

  /** Runs an opening that `cancelSwitch` can stop. */
  runSwitch<T>(open: () => Promise<T>): Promise<T> {
    return this.switches.run(open)
  }

  cancelSwitch(): void {
    this.switches.cancelAll()
  }

  async switchToSqlite(path: string, key?: string): Promise<void> {
    await this.switchDatabase(path, key)
  }

  async openPostgresSession(session: StorageSession): Promise<void> {
    const isPostgresSession =
      session.workspace.kind === 'postgres' && session.capabilities.backend === 'postgres'

    if (!isPostgresSession) {
      throw new DatabaseError('openPostgresSession requires a postgres-backed session')
    }

    return this.serialize(async () => {
      await this.assertIdle('open another database')
      await this.openGuard?.checkSession(session)
      await this.replaceSession(session, null)
    })
  }

  /**
   * Close the current database
   *
   * Safely closes the database connection and clears cached statements.
   * Safe to call even if no database is open.
   */
  async close(): Promise<void> {
    if (this.isInLock()) return this.closeUnlocked()
    return this.serialize(() => this.closeUnlocked())
  }

  /**
   * Hold the lifecycle lock continuously across a multi-step transition (such
   * as plaintext->encrypted migration) so no concurrent open/switch/create/close
   * can interleave between close and reopen.
   *
   * `keepsData`: what is open afterwards holds the same data under the same ids, so
   * the calls that were meant for the session before are still right in it.
   */
  async withLifecycleLock<T>(
    fn: () => Promise<T>,
    options: { keepsData?: boolean } = {}
  ): Promise<T> {
    let fail: Lock['fail'] = () => undefined
    const isLost = new Promise<never>((_, reject) => {
      fail = reject
    })
    const run = this.serialize(async () => {
      const before = this.sessionIds
      const lock: Lock = { isGivenUp: false, work: run, fail }
      this.lock = lock
      const release = this.files.keepReserved(this.currentSession)
      try {
        return await this.lifecycleLockScope.run(lock, fn)
      } finally {
        release()
        if (this.lock === lock) this.lock = null
        if (this.currentSession === null) this.watchDrive(null)
        const isReopened = this.currentSession !== null && this.sessionIds !== before
        if (options.keepsData === true && isReopened && !lock.isGivenUp) {
          this.sessionIds.push(...before)
        }
      }
    })
    this.lockReleased = run.catch(() => undefined)
    return Promise.race([run, isLost])
  }

  /** Not null, and another one each time, while the database is encrypted or its password changed. */
  getKeyChange(): object | null {
    return this.lock
  }

  /**
   * Desktop sign-in lock (#295): close and drop the key; false while work runs.
   * Inside `withLifecycleLock` it runs at once, otherwise in the lifecycle queue,
   * so a lock never interleaves with an open, switch, close or migration.
   */
  async lockSession(): Promise<boolean> {
    if (this.isInLock()) return this.lockSessionUnlocked()
    return this.serialize(() => this.lockSessionUnlocked())
  }

  private async lockSessionUnlocked(): Promise<boolean> {
    const drive = this.drive
    if (drive?.state === 'lost') {
      await giveUpDatabaseWork(new DriveNotAnsweringError(drive.path))
    }
    if (listActiveDatabaseWork().length > 0) return false
    const session = this.currentSession
    this.currentSession = null
    this.sessionIds = []
    if (session === null) {
      this.watchDrive(null)
      return true
    }
    try {
      if (drive?.state === 'lost') {
        if (session instanceof SqliteStorageSession) session.getDatabaseService().discardKey()
        const unfinished = session.giveUp?.(new DriveNotAnsweringError(drive.path)) ?? null
        if (unfinished !== null) this.leftWork.leave(drive.path, unfinished)
      } else {
        const closing =
          session instanceof SqliteStorageSession ? session.closeForLock() : session.close()
        if (drive === null) {
          await closing
        } else {
          const isLost = new Promise<void>((done) => {
            drive.onceLost(() => {
              const unfinished = session.giveUp?.(new DriveNotAnsweringError(drive.path)) ?? null
              if (unfinished !== null) this.leftWork.leave(drive.path, unfinished)
              done()
            })
          })
          await Promise.race([closing, isLost])
        }
      }
    } finally {
      this.watchDrive(null)
      this.files.closed(session)
    }
    return true
  }

  private async closeUnlocked(): Promise<void> {
    const session = this.currentSession
    if (session !== null) {
      this.currentSession = null
      this.sessionIds = []
      const closing = this.leftWork.close(session, this.drive, { waitForReads: this.lock !== null })
      await closing.finally(() => this.files.closed(session))
    }
    // In the lock the file is still in use, and opened again afterwards.
    if (this.lock === null) this.watchDrive(null)
  }

  private isInLock(): boolean {
    const lock = this.lifecycleLockScope.getStore()
    // It took too long: what is open now must stay open.
    if (lock?.isGivenUp === true) throw new DatabaseSwitchCancelledError()
    return lock !== undefined
  }

  /** `null`: no file is open. */
  private watchDrive(session: StorageSession | null): DriveWatch | null {
    this.drive?.stop()
    this.drive = null
    if (session?.workspace.kind !== 'sqlite' || session.driveLost === undefined) return null
    const { path } = session.workspace
    const drive = new DriveWatch(path, {
      // While an earlier change may still be stored, nothing else is: it could be older, or
      // the user would make it a second time because it is not shown yet.
      ask: async () => {
        await touch(path)
        await this.leftWork.on(path)
        await session.whenHungWriteIsOver?.()
      },
      isBusy: () => this.lock !== null || listActiveDatabaseWork().length > 0,
      onChange: (state) => {
        // Of the previous database, while that is still being closed.
        if (this.drive !== drive) return
        mainLogger.warn(`The drive of the open database: ${state}`, 'DatabaseManager')
        if (state === 'lost') {
          this.currentSession?.driveLost?.(new DriveNotAnsweringError(path))
          this.lock?.fail(new AppError(ErrorCode.DB_ERROR, 'The drive was lost', LOCK_LOST))
        }
        if (state === 'answers') this.currentSession?.driveIsBack?.()
        this.onDriveState(state)
      }
    })
    this.drive = drive
    return drive
  }

  /** Whether the drive of the open database answers, and what a call is told when it is lost. */
  getDrive(): { state: DriveState; refusal: AppError | null } {
    const state = this.drive?.state ?? 'answers'
    const isLost = this.drive !== null && state === 'lost'
    return { state, refusal: isLost ? new DriveNotAnsweringError(this.drive!.path) : null }
  }

  /** Work that hangs with the drive of the old database must not keep the user there. */
  private async assertIdle(action: string): Promise<void> {
    if (this.drive?.state === 'lost') {
      await giveUpDatabaseWork(new DriveNotAnsweringError(this.drive.path))
    }
    assertNoActiveDatabaseWork(action)
  }

  /** For `work` that opens or creates that file, and stores its key: refused during a deletion. */
  whileFileIsUsed<T>(dbPath: string, work: () => Promise<T>): Promise<T> {
    return this.files.whileUsed(dbPath, work)
  }

  /**
   * Runs `remove` once nothing works on that file any more. It is refused while the file is
   * open or being opened, and the other way round until the deletion is over.
   */
  whileFileIsDeleted<T>(dbPath: string, remove: () => Promise<T>): Promise<T> {
    return this.files.whileDeleted(dbPath, remove)
  }

  /** Names the open session; never used for another one, see `DatabaseInfo.sessionId`. */
  getSessionId(): string | null {
    return this.sessionIds[0] ?? null
  }

  /** Whether ids of that session mean the same in the open one. */
  isOpenSession(sessionId: string | null): boolean {
    return sessionId !== null && this.sessionIds.includes(sessionId)
  }

  /** While the database is encrypted there is none for a moment: waits for that. */
  async whenReopened(): Promise<void> {
    if (this.currentSession === null && this.drive?.state !== 'lost') await this.lockReleased
  }

  /**
   * Runs an IPC call for the database that is open now. Ids in its arguments
   * mean nothing in another one, so when that is opened while the call waits (for
   * a dialog, a count, a download), the call gets no session any more.
   */
  runForOpenDatabase<T>(call: () => T): T {
    return this.callScope.run({ sessionId: this.getSessionId() }, call)
  }

  /** The open session, or null when no database is open (capability document). */
  getCurrentSessionOrNull(): StorageSession | null {
    return this.currentSession
  }

  getCurrentSession(): StorageSession {
    const call = this.callScope.getStore()
    if (call !== undefined && !this.isSameAsAtCall(call.sessionId))
      throw new DatabaseSwitchedError()
    if (this.currentSession === null) {
      throw new DatabaseError('No database is currently open')
    }

    return this.currentSession
  }

  private isSameAsAtCall(sessionId: string | null): boolean {
    return sessionId === null ? this.currentSession === null : this.isOpenSession(sessionId)
  }

  /**
   * Get the current database service.
   *
   * SQLite-only: Postgres sessions don't expose an underlying DatabaseService.
   * The StorageSession interface no longer declares getDatabaseService(); the
   * concrete SqliteStorageSession class still has it as a public method.
   *
   * @returns Current database service
   * @throws DatabaseError if no database is open or backend is not SQLite
   */
  getCurrent(): DatabaseService {
    const session = this.getCurrentSession()
    if (session.capabilities.backend !== 'sqlite') {
      throw new DatabaseError(
        'getCurrent() is SQLite-only; use the StorageSession executors instead'
      )
    }
    // SqliteStorageSession defines getDatabaseService() as a public method
    // outside the StorageSession interface. Cast through unknown to satisfy
    // TypeScript without re-declaring the method on the interface.
    return (session as unknown as { getDatabaseService(): DatabaseService }).getDatabaseService()
  }

  /**
   * Get the current database path
   *
   * @returns Path to current database, or null if none open
   */
  getCurrentPath(): string | null {
    if (this.currentSession?.workspace.kind !== 'sqlite') {
      return null
    }

    return this.currentSession.workspace.path
  }

  /**
   * Get information about the current database
   *
   * @returns Database info object, or null if no database is open
   */
  getCurrentInfo(): {
    sessionId: string
    path: string
    name: string
    encrypted: boolean
    unencryptedMigratable: boolean
    drive?: DriveState
  } | null {
    if (this.currentSession === null) {
      return null
    }

    const sessionId = this.sessionIds[0]
    if (this.currentSession.workspace.kind === 'postgres') {
      return {
        sessionId,
        path: this.currentSession.workspace.connectionUrlRedacted,
        name: `PostgreSQL: ${this.currentSession.workspace.connectionLabel}`,
        encrypted: false,
        unencryptedMigratable: false
      }
    }

    return {
      sessionId,
      path: this.currentSession.workspace.path,
      name: this.currentSession.workspace.name,
      encrypted: this.currentSession.workspace.encrypted,
      unencryptedMigratable: !this.currentSession.workspace.encrypted,
      ...(this.drive !== null && this.drive.state !== 'answers' ? { drive: this.drive.state } : {})
    }
  }

  /**
   * Change the encryption key for the current database
   *
   * @param newPassword - New encryption password
   * Rejects with DatabaseError if no database is open, work is in progress, or the rekey fails
   */
  async rekey(newPassword: string): Promise<void> {
    const session = this.getCurrentSession()
    await this.withLifecycleLock(async () => {
      const path = this.getCurrentPath()
      if (path !== null) await this.leftWork.whenAlone(path)
      this.isInLock()
      // Another one was opened meanwhile, or this one encrypted.
      if (this.currentSession !== session) throw new DatabaseSwitchedError()
      await session.rekey(newPassword)
    })
  }

  /**
   * Get the recent databases list
   *
   * @returns Array of recent databases
   */
  getRecentDatabases(): RecentDatabase[] {
    return this.recentDatabases.getRecent()
  }

  /**
   * Remove a database from the recent list
   *
   * @param dbPath - Path to the database to remove from recent list
   */
  removeRecentDatabase(dbPath: string): void {
    this.recentDatabases.removeRecent(dbPath)
  }

  /**
   * Run a lifecycle step after every earlier one settled. Steps read the previous
   * session inside the lock, so overlapping calls cannot leak or resurrect one.
   * Public methods take the lock; the `*Unlocked` helpers never do (no re-entry deadlock).
   */
  private serialize<T>(step: () => Promise<T>): Promise<T> {
    if (this.lock !== null && this.drive?.state === 'lost') {
      // A password change or encryption hangs with the drive: it must not keep the user there.
      this.lock.isGivenUp = true
      this.leftWork.leave(this.drive.path, this.lock.work)
      this.lock = null
      this.lifecycleTail = Promise.resolve()
      this.lockReleased = Promise.resolve()
    }
    const run = this.lifecycleTail.then(async () => {
      const release = this.leftWork.holdIndexFill(this.currentSession)
      try {
        return await step()
      } finally {
        release()
      }
    })
    this.lifecycleTail = run.catch(() => undefined)
    return run
  }
}

/** Desktop sign-in checks (#295): each throws an AppError to refuse. */
export interface OpenGuard {
  /** Before the file is touched; `key` is undefined for a plaintext database. */
  checkKey(key: string | undefined): void
  /** On a new session, before it becomes current. */
  checkSession(session: StorageSession): Promise<void>
}

const text = (error: unknown): string => (error instanceof Error ? error.message : String(error))

async function closeBestEffort(session: StorageSession): Promise<void> {
  try {
    if (session instanceof SqliteStorageSession) await session.closeForLock()
    else await session.close()
  } catch (error) {
    mainLogger.warn(`Failed to close the new session: ${text(error)}`, 'DatabaseManager')
  }
}
