/**
 * DatabaseManager - Manages database lifecycle with encryption support
 *
 * Provides open/close/switch operations with rollback on failure.
 * Handles encryption detection and password validation.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import Database from 'better-sqlite3-multiple-ciphers'
import { closeSync, openSync, readSync } from 'node:fs'
import { DatabaseService } from '../database/DatabaseService'
import { DatabaseError, WrongPasswordError } from '../database/errors'
import { isNotADatabaseError } from '../database/sqlite-error'
import { AppError, InvalidParametersError } from '../ipc/errors'
import { DATABASE_CONFIG } from '../../shared/config'
import { RecentDatabasesService, type RecentDatabase } from './RecentDatabasesService'
import { mainLogger } from './MainLogger'
import { createSqliteStorageSession } from '../storage/sqlite/createSqliteStorageSession'
import { SqliteStorageSession } from '../storage/sqlite/SqliteStorageSession'
import { migrateSqliteOffThread } from '../database/migrate-off-thread'
import { assertNoActiveDatabaseWork, listActiveDatabaseWork } from './jobs/database-activity'
import type { StorageSession } from '../storage/session'

/**
 * DatabaseManager class
 *
 * Centralized lifecycle manager for database connections.
 * Ensures safe switching between databases with rollback on failure.
 */
export class DatabaseManager {
  private currentSession: StorageSession | null = null
  private recentDatabases: RecentDatabasesService
  /** Tail of the lifecycle queue: open/switch/create/close run one at a time (#561). */
  private lifecycleTail: Promise<unknown> = Promise.resolve()
  /** Re-entrancy scope so operations inside `withLifecycleLock` don't deadlock on `serialize`. */
  private readonly lifecycleLockScope = new AsyncLocalStorage<boolean>()
  /** Desktop sign-in (#295): checks every session before it becomes active. */
  private openGuard: OpenGuard | undefined

  setOpenGuard(guard: OpenGuard): void {
    this.openGuard = guard
  }

  /** With a guard, an AppError (a refusal among them) keeps its code and message. */
  private keepsOwnMessage(error: unknown): boolean {
    return this.openGuard !== undefined && error instanceof AppError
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
      this.currentSession = newSession
      this.recentDatabases.addRecent(dbPath)
    } catch (error) {
      if (error instanceof WrongPasswordError || this.keepsOwnMessage(error)) {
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
    try {
      await this.switchDatabaseUnlocked(dbPath, key)
    } catch (error) {
      if (this.keepsOwnMessage(error)) throw error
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
    const previousSession = this.currentSession
    let newSession: StorageSession | null = null

    try {
      newSession = await this.createSqliteSession(newPath, key)
      this.currentSession = newSession
      this.recentDatabases.addRecent(newPath)

      if (previousSession !== null) {
        try {
          await previousSession.close()
        } catch (error) {
          mainLogger.warn(
            'Failed to close previous session during database switch: ' +
              (error instanceof Error ? error.message : String(error)),
            'DatabaseManager'
          )
        }
      }
    } catch (error) {
      this.currentSession = previousSession

      if (error instanceof WrongPasswordError || this.keepsOwnMessage(error)) {
        throw error
      }

      if (newSession !== null && newSession !== previousSession) {
        try {
          await newSession.close()
        } catch (closeError) {
          mainLogger.warn(
            'Failed to close newly created session after switch failure: ' +
              (closeError instanceof Error ? closeError.message : String(closeError)),
            'DatabaseManager'
          )
        }
      }

      throw new DatabaseError(
        `Failed to switch to database at ${newPath}`,
        error instanceof Error ? error : undefined
      )
    }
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
      await this.openGuard?.checkSession(session)
      await this.closeUnlocked()
      this.currentSession = session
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
   */
  async withLifecycleLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.serialize(() => this.lifecycleLockScope.run(true, fn))
  }

  /**
   * Desktop sign-in lock (#295): close and drop the key; false while work runs.
   * Inside `withLifecycleLock` it runs at once, otherwise in the lifecycle queue,
   * so a lock never interleaves with an open, switch, close or migration.
   */
  async lock(): Promise<boolean> {
    if (this.lifecycleLockScope.getStore() === true) return this.lockUnlocked()
    return this.serialize(() => this.lockUnlocked())
  }

  private async lockUnlocked(): Promise<boolean> {
    if (listActiveDatabaseWork().length > 0) return false
    const session = this.currentSession
    this.currentSession = null
    if (session instanceof SqliteStorageSession) await session.closeForLock()
    else await session?.close()
    return true
  }

  private async closeUnlocked(): Promise<void> {
    if (this.currentSession !== null) {
      const session = this.currentSession
      this.currentSession = null
      await session.close()
    }
  }

  /** The open session, or null when no database is open (capability document). */
  getCurrentSessionOrNull(): StorageSession | null {
    return this.currentSession
  }

  getCurrentSession(): StorageSession {
    if (this.currentSession === null) {
      throw new DatabaseError('No database is currently open')
    }

    return this.currentSession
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
    path: string
    name: string
    encrypted: boolean
    unencryptedMigratable: boolean
  } | null {
    if (this.currentSession === null) {
      return null
    }

    if (this.currentSession.workspace.kind === 'postgres') {
      return {
        path: this.currentSession.workspace.connectionUrlRedacted,
        name: `PostgreSQL: ${this.currentSession.workspace.connectionLabel}`,
        encrypted: false,
        unencryptedMigratable: false
      }
    }

    return {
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
    await this.getCurrentSession().rekey(newPassword)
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
    // A refusal here never opens the file.
    this.openGuard?.checkKey(key)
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
    const session = createSqliteStorageSession(dbPath, key)
    try {
      await this.openGuard?.checkSession(session)
    } catch (error) {
      await session.closeForLock().catch((closeError: unknown) => {
        const reason = closeError instanceof Error ? closeError.message : String(closeError)
        mainLogger.warn(`Closing a refused database failed: ${reason}`, 'DatabaseManager')
      })
      throw error
    }
    return session
  }
}

/** Desktop sign-in checks (#295): each throws an AppError to refuse. */
export interface OpenGuard {
  /** Before the file is touched; `key` is undefined for a plaintext database. */
  checkKey(key: string | undefined): void
  /** On a new session, before it becomes current. */
  checkSession(session: StorageSession): Promise<void>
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
