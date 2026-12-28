/**
 * DatabaseService - Core database service for Varlens
 *
 * Manages SQLite connection, schema initialization, and exposes typed repositories.
 * Uses better-sqlite3-multiple-ciphers for synchronous database access.
 * Repositories use Kysely compile+execute helpers (`execAll`, `execFirst`, `execRun`)
 * for type-safe query building.
 */

import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as DatabaseType } from 'better-sqlite3-multiple-ciphers'
import { initializeSchema } from './schema'
import { AppError } from '../ipc/errors'
import { ErrorCode } from '../../shared/types/errors'
import { runMigrations } from './migrations'
import { TransactionError } from './errors'
import { DATABASE_CONFIG } from '../../shared/config'
import { mainLogger } from '../services/MainLogger'
import type { Kysely } from 'kysely'
import type { VarlensDatabase } from '../../shared/types/database-schema'
import { createRepositories, type Repositories } from './createRepositories'
import type { CaseRepository } from './CaseRepository'
import type { TranscriptRepository } from './TranscriptRepository'
import type { AnnotationRepository } from './AnnotationRepository'
import type { MetadataRepository } from './MetadataRepository'
import type { TagRepository } from './TagRepository'
import type { VariantRepository } from './VariantRepository'
import type { DatabaseOverviewService } from './DatabaseOverviewService'
import type { AuditLogRepository } from './AuditLogRepository'
import type { GeneListRepository } from './GeneListRepository'
import { AuthService } from '../services/auth'
import type { CohortSummaryService } from './CohortSummaryService'
import type { CohortService } from './cohort'
import type { FilterPresetRepository } from './FilterPresetRepository'
import type { PanelRepository } from './PanelRepository'
import type { AnalysisGroupRepository } from './AnalysisGroupRepository'
import type { ShortlistService } from './ShortlistService'
import { assertNotHexLiteralKey } from './sqlcipher-key-guard'
import { applyConnectionPragmas } from './connection-pragmas'
import { rekeyOffThread } from './migrate-off-thread'
import { openingError } from './opening-error'
import { writeDb, type OffThread } from './read-db'
import { finishDatabase } from './session-writes'
import { needsStartupRebuild } from './startup-rebuild-check'
import { hasInterruptedImports } from '../workers/import-recovery'

/** Written for the user; the causes never hold a key (`quoteSqlLiteral`). */
function rekeyError(cause: unknown): AppError {
  const message = cause instanceof Error ? cause.message : String(cause)
  let reason = message
  if (/ENOSPC|disk is full/i.test(message)) {
    reason = 'It needs as much free disk space as the database file.'
  } else if (/database is locked/i.test(message)) {
    reason = 'The database is in use by another program.'
  }
  return new AppError(
    ErrorCode.DB_ERROR,
    `The database password was not changed; the old one still works. ${reason}`
  )
}

interface OpenConnection {
  db: DatabaseType
  repos: Repositories
}

/** How long after the opening the cleanup of a session with threads of its own runs. */
const FIRST_CLEANUP_MS = 10_000

/**
 * DatabaseService class
 *
 * The open SQLite database: its path and key, the signed-in user, and a connection with
 * repositories for the calling thread.
 *
 * SQLite reads files synchronously, so in the app the main process must not use that
 * connection: the file may be on a network drive that stops answering. There the session
 * sets `offThread`, everything asks its threads (`readDb`, `writeDb`, the executors), and
 * the connection is never opened. Unit tests use it directly.
 */
export class DatabaseService {
  private connection: OpenConnection | null = null
  private isClosed = false
  private _currentUser: { id: number; username: string; role: string } | null = null
  private cleanupTimers: Array<ReturnType<typeof setTimeout>> = []
  private readonly authService = new AuthService(() => this.database)

  /** Set by the session when it has threads with connections of their own. */
  offThread: OffThread | null = null

  /**
   * Create a new DatabaseService instance
   *
   * @param dbPath - Path to SQLite database file. Defaults to ':memory:' for testing.
   * @param _encryptionKey - Optional encryption key for encrypted databases.
   * @param isPrepared - A worker opened and migrated the file: nothing is opened here.
   * @throws DatabaseError if database initialization fails
   */
  constructor(
    private readonly dbPath: string = ':memory:',
    private _encryptionKey?: string,
    isPrepared = false
  ) {
    if (this.isEncrypted()) assertNotHexLiteralKey(_encryptionKey!)
    if (!isPrepared) {
      try {
        const db = new Database(dbPath)

        // Key first, then page size / WAL / performance pragmas (shared with
        // the migration worker so both open the file identically).
        applyConnectionPragmas(db, _encryptionKey)

        // Initialize database schema (tables, indexes, FTS5)
        initializeSchema(db)

        // Run version-tracked migrations for v0.4.0+ features
        runMigrations(db)

        this.connection = { db, repos: createRepositories(db) }
      } catch (error) {
        throw openingError(error, { dbPath })
      }
    }
    this.scheduleCacheCleanup()
  }

  private get open(): OpenConnection {
    if (this.connection !== null) return this.connection
    if (this.isClosed) throw new Error('The database connection is not open')
    if (this.offThread !== null) {
      mainLogger.warn(`Database opened in the main process: ${new Error().stack}`, 'database')
    }
    const db = new Database(this.dbPath, { fileMustExist: true })
    try {
      applyConnectionPragmas(db, this._encryptionKey)
      this.connection = { db, repos: createRepositories(db) }
    } catch (error) {
      db.close()
      throw error
    }
    return this.connection
  }

  private get repos(): Repositories {
    return this.open.repos
  }

  // ── Repository getters ──────────────────────────────────────

  get cases(): CaseRepository {
    return this.repos.cases
  }

  get variants(): VariantRepository {
    return this.repos.variants
  }

  get transcripts(): TranscriptRepository {
    return this.repos.transcripts
  }

  get annotations(): AnnotationRepository {
    return this.repos.annotations
  }

  get metadata(): MetadataRepository {
    return this.repos.metadata
  }

  get tags(): TagRepository {
    return this.repos.tags
  }

  get overview(): DatabaseOverviewService {
    return this.repos.overview
  }

  get auditLog(): AuditLogRepository {
    return this.repos.auditLog
  }

  get geneLists(): GeneListRepository {
    return this.repos.geneLists
  }

  get auth(): AuthService {
    return this.authService
  }

  get cohort(): CohortService {
    return this.repos.cohort
  }

  get cohortSummary(): CohortSummaryService {
    return this.repos.cohortSummary
  }

  get filterPresets(): FilterPresetRepository {
    return this.repos.filterPresets
  }

  get panels(): PanelRepository {
    return this.repos.panels
  }

  get storedRecords(): Repositories['storedRecords'] {
    return this.repos.storedRecords
  }

  get analysisGroups(): AnalysisGroupRepository {
    return this.repos.analysisGroups
  }

  /**
   * ShortlistService — orchestrator for the unified case Shortlist tab.
   * Exposes `getShortlist(params)` for the `variants:shortlist` IPC
   * handler. Added in Wave 3 of the unified-shortlist rollout.
   */
  get shortlistService(): ShortlistService {
    return this.repos.shortlistService
  }

  get user(): { id: number; username: string; role: string } | null {
    return this._currentUser
  }

  setCurrentUser(user: { id: number; username: string; role: string } | null): void {
    this._currentUser = user
  }

  isAccountsEnabled(): boolean {
    return this.auth.isAccountsEnabled()
  }

  // ── Housekeeping ───────────────────────────────────────────

  /** Expired entries of the API cache, soon after the opening and in long sessions. */
  private scheduleCacheCleanup(): void {
    const cleanUp = (): void => {
      if (this.isClosed || (this.offThread === null && this.connection === null)) return
      writeDb(this, 'api-cache:deleteExpired').catch((error: unknown) =>
        mainLogger.warn(
          `Failed to clean up expired API cache entries: ${
            error instanceof Error ? error.message : String(error)
          }`,
          'database'
        )
      )
    }
    this.cleanupTimers = [
      setTimeout(cleanUp, FIRST_CLEANUP_MS),
      setInterval(cleanUp, DATABASE_CONFIG.CACHE_CLEANUP_INTERVAL_MS)
    ]
    // They must not keep the app alive on quit.
    for (const timer of this.cleanupTimers) timer.unref()
  }

  /** See startup-rebuild-check.ts; `readStartupState` asks outside the main thread. */
  needsStartupRebuild(): boolean {
    return this.checkOrFalse('startup rebuild status', needsStartupRebuild)
  }

  /**
   * True when an import was cut off before its case was published: the case
   * is still 'provisional' (workers/import-recovery.ts). Only meaningful
   * while no import is running.
   */
  hasInterruptedImports(): boolean {
    return this.checkOrFalse('interrupted imports', hasInterruptedImports)
  }

  private checkOrFalse(what: string, check: (db: DatabaseType) => boolean): boolean {
    try {
      return check(this.database)
    } catch (e) {
      mainLogger.warn(
        `Failed to check for ${what}: ${e instanceof Error ? e.message : String(e)}`,
        'database'
      )
      return false
    }
  }

  /** After a change that the cached column ranges of this connection do not know. */
  invalidateColumnMetaCache(): void {
    this.connection?.repos.cohort.invalidateColumnMetaCache()
  }

  // ── Utility methods ─────────────────────────────────────────

  /**
   * Execute a function within a write transaction (IMMEDIATE, see BaseRepository)
   */
  runTransaction<T>(fn: () => T): T {
    try {
      return this.database.transaction(fn).immediate()
    } catch (error) {
      throw new TransactionError('Transaction failed', error instanceof Error ? error : undefined)
    }
  }

  /**
   * Check if this database is encrypted
   */
  isEncrypted(): boolean {
    return this._encryptionKey !== undefined && this._encryptionKey !== ''
  }

  /**
   * Get the path to the database file
   */
  getPath(): string {
    return this.dbPath
  }

  /**
   * Get the encryption key (for worker thread usage)
   */
  getEncryptionKey(): string | undefined {
    return this._encryptionKey
  }

  /**
   * Change the encryption key of this database file (`rekeyed-copy.ts`), in a worker.
   * On failure the file and the key are the old ones.
   *
   * Nobody may have the file open: callers go through `SqliteStorageSession.rekey()`,
   * which stops the read pool and the writer thread first. `beforeSwap` may veto after
   * the long part.
   */
  async rekey(newPassword: string, beforeSwap: () => void = () => undefined): Promise<void> {
    assertNotHexLiteralKey(newPassword)
    this.connection?.db.close()
    this.connection = null
    try {
      const params = { dbPath: this.dbPath, oldKey: this._encryptionKey, newKey: newPassword }
      await rekeyOffThread(params, beforeSwap)
    } catch (error) {
      throw rekeyError(error)
    }
    this._encryptionKey = newPassword
  }

  isOpen(): boolean {
    return !this.isClosed
  }

  /**
   * Drop this service's copy of the encryption key (desktop sign-in lock,
   * #295). JavaScript cannot zero a string; dropping the last reference is
   * what discarding means.
   */
  discardKey(): void {
    this._encryptionKey = undefined
  }

  /**
   * Close the database connection
   */
  close(): void {
    for (const timer of this.cleanupTimers) clearTimeout(timer)
    this.isClosed = true
    if (this.connection === null) return
    const { db, repos } = this.connection
    repos.kysely.destroy().catch((e) => {
      mainLogger.warn(
        `Kysely destroy failed during close: ${e instanceof Error ? e.message : String(e)}`,
        'database'
      )
    })
    try {
      finishDatabase(db)
    } catch (e) {
      mainLogger.warn(
        'Failed to optimize/checkpoint on close: ' + (e instanceof Error ? e.message : String(e)),
        'database'
      )
    } finally {
      db.close()
    }
  }

  /**
   * Get the underlying database instance (for testing/advanced use)
   */
  get database(): DatabaseType {
    return this.open.db
  }

  /**
   * Get the Kysely query builder instance
   */
  get kysely(): Kysely<VarlensDatabase> {
    return this.repos.kysely
  }
}
