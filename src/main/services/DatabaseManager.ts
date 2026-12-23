/**
 * DatabaseManager - Manages database lifecycle with encryption support
 *
 * Provides open/close/switch operations with rollback on failure.
 * Handles encryption detection and password validation.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3-multiple-ciphers'
import { closeSync, existsSync, openSync, readSync, rmSync } from 'node:fs'
import { DatabaseService } from '../database/DatabaseService'
import {
  DatabaseError,
  DatabaseSwitchCancelledError,
  DatabaseSwitchedError,
  WrongPasswordError
} from '../database/errors'
import { isNotADatabaseError } from '../database/sqlite-error'
import { InvalidParametersError } from '../ipc/errors'
import { DATABASE_CONFIG } from '../../shared/config'
import { RecentDatabasesService, type RecentDatabase } from './RecentDatabasesService'
import { mainLogger } from './MainLogger'
import { createSqliteStorageSession } from '../storage/sqlite/createSqliteStorageSession'
import { migrateSqliteOffThread } from '../database/migrate-off-thread'
import { assertNoActiveDatabaseWork } from './jobs/database-activity'
import type { StorageSession } from '../storage/session'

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
  private readonly lifecycleLockScope = new AsyncLocalStorage<boolean>()
  /** The session that was open when the current IPC call began. */
  private readonly callScope = new AsyncLocalStorage<{ sessionId: string | null }>()
  /** Openings on their way that the user may cancel, see `runSwitch`. */
  private readonly switches = new Set<{ isCancelled: boolean }>()
  private readonly switchScope = new AsyncLocalStorage<{ isCancelled: boolean }>()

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
   * Closes current database if open. Validates encryption password if provided.
   *
   * @param dbPath - Path to the database file
   * @param key - Optional encryption key
   * @throws WrongPasswordError if password is incorrect
   * @throws DatabaseError if database cannot be opened
   */
  async open(dbPath: string, key?: string): Promise<void> {
    if (this.lifecycleLockScope.getStore() === true) return this.openUnlocked(dbPath, key)
    return this.serialize(() => this.openUnlocked(dbPath, key))
  }

  private async openUnlocked(dbPath: string, key?: string): Promise<void> {
    assertNoActiveDatabaseWork('open a database')
    try {
      await this.closeUnlocked()

      const newSession = await this.createSqliteSession(dbPath, key)
      await this.replaceSession(newSession, dbPath)
    } catch (error) {
      if (error instanceof WrongPasswordError) {
        throw error
      }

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
  openDetectEncryption(dbPath: string): { needsPassword: boolean } {
    let testDb: Database.Database | null = null

    try {
      // Raw read-only probe: never creates a missing file, never migrates.
      testDb = new Database(dbPath, { fileMustExist: true, readonly: true })
      testDb.prepare('SELECT count(*) FROM sqlite_master').get()
      return { needsPassword: false }
    } catch (error) {
      if (isNotADatabaseError(error)) {
        assertNoPlaintextSignature(dbPath)
        return { needsPassword: true }
      }

      throw new DatabaseError(
        `Failed to read database at ${dbPath}`,
        error instanceof Error ? error : undefined
      )
    } finally {
      testDb?.close()
    }
  }

  detectSqliteEncryption(path: string): { needsPassword: boolean } {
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
    assertNoActiveDatabaseWork('create a database')
    const isNewFile = !existsSync(dbPath)
    try {
      await this.switchDatabaseUnlocked(dbPath, key)
    } catch (error) {
      // Its key goes too, so nobody could open what was created meanwhile.
      if (error instanceof DatabaseSwitchCancelledError && isNewFile) {
        for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true })
      }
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

  private async switchDatabaseUnlocked(newPath: string, key?: string): Promise<void> {
    assertNoActiveDatabaseWork('switch database')
    let newSession: StorageSession | null = null
    try {
      this.assertNotCancelled()
      newSession = await this.createSqliteSession(newPath, key)
      await this.replaceSession(newSession, newPath)
    } catch (error) {
      if (newSession !== null) await closeBestEffort(newSession, 'new')
      if (error instanceof WrongPasswordError || error instanceof DatabaseSwitchCancelledError) {
        throw error
      }
      throw new DatabaseError(
        `Failed to switch to database at ${newPath}`,
        error instanceof Error ? error : undefined
      )
    }
  }

  /**
   * The one place where another database becomes the open one. Until then the old one
   * stays, and afterwards nothing fails any more: a caller that got an error could
   * not tell which of the two is open. So an error means that `session` was not taken.
   */
  private async replaceSession(session: StorageSession, recentPath: string | null): Promise<void> {
    this.assertNotCancelled()
    const previous = this.currentSession
    this.currentSession = session
    this.sessionIds = [randomUUID()]
    if (recentPath !== null) {
      try {
        this.recentDatabases.addRecent(recentPath)
      } catch (error) {
        mainLogger.warn(`Could not store the recent databases: ${text(error)}`, 'DatabaseManager')
      }
    }
    if (previous !== null) await closeBestEffort(previous, 'previous')
  }

  /**
   * Runs an opening that `cancelSwitch` can stop. The work itself may hang (a network
   * drive, a server that waits for a lock) and is left alone; what it opens in the
   * end is closed again instead of replacing the open database.
   */
  async runSwitch<T>(open: () => Promise<T>): Promise<T> {
    const running = { isCancelled: false }
    this.switches.add(running)
    try {
      return await this.switchScope.run(running, open)
    } finally {
      this.switches.delete(running)
    }
  }

  cancelSwitch(): void {
    for (const running of this.switches) running.isCancelled = true
  }

  private assertNotCancelled(): void {
    if (this.switchScope.getStore()?.isCancelled === true) throw new DatabaseSwitchCancelledError()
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
      assertNoActiveDatabaseWork('switch database')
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
    if (this.lifecycleLockScope.getStore() === true) return this.closeUnlocked()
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
    const run = this.serialize(async () => {
      const before = this.sessionIds
      try {
        return await this.lifecycleLockScope.run(true, fn)
      } finally {
        const isReopened = this.currentSession !== null && this.sessionIds !== before
        if (options.keepsData === true && isReopened) this.sessionIds.push(...before)
      }
    })
    this.lockReleased = run.catch(() => undefined)
    return run
  }

  private async closeUnlocked(): Promise<void> {
    if (this.currentSession !== null) {
      const session = this.currentSession
      this.currentSession = null
      this.sessionIds = []
      await session.close()
    }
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
    if (this.currentSession === null) await this.lockReleased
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
      unencryptedMigratable: !this.currentSession.workspace.encrypted
    }
  }

  /**
   * Change the encryption key for the current database
   *
   * @param newPassword - New encryption password
   * Rejects with DatabaseError if no database is open, work is in progress, or the rekey fails
   */
  async rekey(newPassword: string): Promise<void> {
    await this.withLifecycleLock(async () => this.getCurrentSession().rekey(newPassword))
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
    const run = this.lifecycleTail.then(step)
    this.lifecycleTail = run.catch(() => undefined)
    return run
  }

  private async createSqliteSession(dbPath: string, key?: string): Promise<StorageSession> {
    // Schema + migrations run in a worker first (main stays responsive); the
    // constructor's own pass is then a no-op. On worker failure the main-thread
    // pass below runs as before and raises the canonical error.
    const migration = await migrateSqliteOffThread(dbPath, key)
    if (migration.error !== undefined && !/not a database/i.test(migration.error)) {
      mainLogger.warn(
        `Off-thread migration failed, migrating on main instead: ${migration.error}`,
        'DatabaseManager'
      )
    }
    return createSqliteStorageSession(dbPath, key)
  }
}

const text = (error: unknown): string => (error instanceof Error ? error.message : String(error))

async function closeBestEffort(session: StorageSession, which: string): Promise<void> {
  try {
    await session.close()
  } catch (error) {
    mainLogger.warn(`Failed to close the ${which} session: ${text(error)}`, 'DatabaseManager')
  }
}

/** "Not a database" from a file with a known plaintext header: damaged, not encrypted. */
function assertNoPlaintextSignature(dbPath: string): void {
  const head = Buffer.alloc(16)
  const fd = openSync(dbPath, 'r')
  try {
    readSync(fd, head, 0, head.length, 0)
  } finally {
    closeSync(fd)
  }
  // ponytail: only known signatures; random garbage still looks like ciphertext.
  if (
    DATABASE_CONFIG.NON_DATABASE_SIGNATURES.some((sig) => head.toString('latin1').startsWith(sig))
  ) {
    throw new InvalidParametersError(
      `Not an encrypted database (plaintext header): ${dbPath}`,
      DATABASE_CONFIG.MESSAGES.NOT_A_DATABASE
    )
  }
}
