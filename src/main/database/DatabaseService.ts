/**
 * DatabaseService - Core database service for Varlens
 *
 * Manages SQLite connection, schema initialization, and exposes typed repositories.
 * Uses better-sqlite3-multiple-ciphers for synchronous database access.
 * Repositories use Kysely compile+execute helpers (`execAll`, `execFirst`, `execRun`)
 * for type-safe query building.
 */

import { realpathSync } from 'node:fs'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as DatabaseType } from 'better-sqlite3-multiple-ciphers'
import { initializeSchema } from './schema'
import { AppError } from '../ipc/errors'
import { ErrorCode } from '../../shared/types/errors'
import { runMigrations } from './migrations'
import { DatabaseError, TransactionError } from './errors'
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
import type { AuthService } from '../services/auth'
import type { CohortSummaryService } from './CohortSummaryService'
import type { CohortService } from './cohort'
import type { FilterPresetRepository } from './FilterPresetRepository'
import type { PanelRepository } from './PanelRepository'
import type { AnalysisGroupRepository } from './AnalysisGroupRepository'
import type { ShortlistService } from './ShortlistService'
import { assertNotHexLiteralKey } from './sqlcipher-key-guard'
import { applyConnectionPragmas } from './connection-pragmas'
import { requestDeleteJournalMode } from './journal-mode'
import { buildRekeyedCopyOffThread } from './migrate-off-thread'
import { removeRekeyLeftovers, swapInRekeyedCopy } from './rekeyed-copy'
import { isImportSessionOpen } from './cohort-summary-case-add'
import { isCohortSummaryStale } from './cohort-summary-case-removal'
import { sessionIndexesMissing } from '../workers/import-index-sql'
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

/**
 * DatabaseService class
 *
 * Provides database initialization, repository access, and transaction support.
 * Designed for Electron main process usage with optional path override for testing.
 */
export class DatabaseService {
  private db: DatabaseType
  private _kysely: Kysely<VarlensDatabase>
  private dbPath: string
  private encrypted: boolean
  private _encryptionKey?: string

  // Repositories — created via shared factory, accessed via public getters
  private _repos: Repositories
  private _currentUser: { id: number; username: string; role: string } | null = null
  private _cacheCleanupTimer: ReturnType<typeof setInterval> | null = null

  /**
   * Create a new DatabaseService instance
   *
   * @param dbPath - Path to SQLite database file. Defaults to ':memory:' for testing.
   * @param encryptionKey - Optional encryption key for encrypted databases.
   * @throws DatabaseError if database initialization fails
   */
  constructor(dbPath: string = ':memory:', encryptionKey?: string) {
    this.dbPath = dbPath
    this.encrypted = encryptionKey !== undefined && encryptionKey !== ''
    this._encryptionKey = encryptionKey

    if (this.encrypted) {
      assertNotHexLiteralKey(encryptionKey!)
    }

    try {
      this.db = new Database(dbPath)

      // Key first, then page size / WAL / performance pragmas (shared with
      // the migration worker so both open the file identically).
      applyConnectionPragmas(this.db, encryptionKey)

      // Initialize database schema (tables, indexes, FTS5)
      initializeSchema(this.db)

      // Run version-tracked migrations for v0.4.0+ features
      runMigrations(this.db)

      // Initialize repositories via shared factory (also creates Kysely instance)
      this._repos = createRepositories(this.db)
      this._kysely = this._repos.kysely

      // Defer heavy housekeeping to after the constructor returns so the
      // window can render while these run on the next event-loop tick.
      this._deferredInit()
    } catch (error) {
      // A migration that stops with a message for the user (no disk space) keeps it.
      if (error instanceof AppError) throw error
      throw new DatabaseError(
        `Failed to initialize database at ${dbPath}`,
        error instanceof Error ? error : undefined
      )
    }
  }

  // ── Repository getters ──────────────────────────────────────

  get cases(): CaseRepository {
    return this._repos.cases
  }

  get variants(): VariantRepository {
    return this._repos.variants
  }

  get transcripts(): TranscriptRepository {
    return this._repos.transcripts
  }

  get annotations(): AnnotationRepository {
    return this._repos.annotations
  }

  get metadata(): MetadataRepository {
    return this._repos.metadata
  }

  get tags(): TagRepository {
    return this._repos.tags
  }

  get overview(): DatabaseOverviewService {
    return this._repos.overview
  }

  get auditLog(): AuditLogRepository {
    return this._repos.auditLog
  }

  get geneLists(): GeneListRepository {
    return this._repos.geneLists
  }

  get auth(): AuthService {
    return this._repos.auth
  }

  get cohort(): CohortService {
    return this._repos.cohort
  }

  get cohortSummary(): CohortSummaryService {
    return this._repos.cohortSummary
  }

  get filterPresets(): FilterPresetRepository {
    return this._repos.filterPresets
  }

  get panels(): PanelRepository {
    return this._repos.panels
  }

  get storedRecords(): Repositories['storedRecords'] {
    return this._repos.storedRecords
  }

  get analysisGroups(): AnalysisGroupRepository {
    return this._repos.analysisGroups
  }

  /**
   * ShortlistService — orchestrator for the unified case Shortlist tab.
   * Exposes `getShortlist(params)` for the `variants:shortlist` IPC
   * handler. Added in Wave 3 of the unified-shortlist rollout.
   */
  get shortlistService(): ShortlistService {
    return this._repos.shortlistService
  }

  get user(): { id: number; username: string; role: string } | null {
    return this._currentUser
  }

  setCurrentUser(user: { id: number; username: string; role: string } | null): void {
    this._currentUser = user
  }

  isAccountsEnabled(): boolean {
    return this._repos.auth.isAccountsEnabled()
  }

  // ── Deferred initialisation ────────────────────────────────

  /**
   * Run non-critical housekeeping after the constructor returns so that
   * the Electron window can render without waiting for these operations.
   *
   * Uses process.nextTick so the work executes on the very next event-loop
   * turn — still on the main thread (better-sqlite3 is synchronous) but
   * after the BrowserWindow has had a chance to show.
   *
   * NOTE: Cohort summary rebuild is no longer performed here. It is
   * handled asynchronously via a worker thread after IPC handlers are
   * registered (see cohort.ts `triggerStartupRebuildIfNeeded`).
   */
  /**
   * Best-effort expired API cache cleanup with `busy_timeout = 0` so an active
   * import writer never blocks the main thread for 5 seconds (F-39).
   */
  private cleanupExpiredApiCache(contextLabel: string): void {
    if (!this.db.open || this.db.inTransaction) return
    let prevTimeout: number | null = null
    try {
      const current = this.db.pragma('busy_timeout', { simple: true })
      if (typeof current === 'number') prevTimeout = current
      this.db.pragma('busy_timeout = 0')
      this.db.prepare('DELETE FROM api_cache WHERE expires_at < ?').run(Date.now())
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code
      if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') {
        // Another writer (e.g. import worker) holds the write lock; try again next interval.
        return
      }
      mainLogger.warn(
        `${contextLabel}: ` + (e instanceof Error ? e.message : String(e)),
        'database'
      )
    } finally {
      if (prevTimeout !== null && this.db.open) {
        try {
          this.db.pragma(`busy_timeout = ${prevTimeout}`)
        } catch {
          // ignore if closed
        }
      }
    }
  }

  private _deferredInit(): void {
    process.nextTick(() => {
      this.cleanupExpiredApiCache('Failed to clean up expired API cache entries')
    })

    // Schedule periodic cache cleanup to prevent unbounded growth during long sessions
    this._cacheCleanupTimer = setInterval(() => {
      this.cleanupExpiredApiCache('Periodic API cache cleanup failed (DB may be closed)')
    }, DATABASE_CONFIG.CACHE_CLEANUP_INTERVAL_MS)
    // Prevent the timer from keeping the Node.js event loop alive during quit
    this._cacheCleanupTimer.unref()
  }

  /**
   * Check whether the cohort summary tables need a startup rebuild.
   *
   * Returns true when variants exist and the summary is empty or flagged
   * stale — never built, cleared, or outdated — or when an import
   * session died before its orderly end (`import_session_open` marker).
   * Uses lightweight EXISTS queries instead of COUNT(*).
   */
  needsStartupRebuild(): boolean {
    try {
      const summaryRow = this.db.prepare('SELECT 1 FROM cohort_variant_summary LIMIT 1').get()
      const variantRow = this.db.prepare('SELECT 1 FROM variants LIMIT 1').get()
      // An import session that never reached its orderly end leaves the
      // summary in an unknown state (cohort-summary-case-add.ts); one killed
      // before it set its marker leaves only its dropped indexes missing.
      if (isImportSessionOpen(this.db) || sessionIndexesMissing(this.db)) return true
      if (variantRow === undefined) return false
      // Empty, or flagged stale (a migration, or a writer that could not patch it).
      return summaryRow === undefined || isCohortSummaryStale(this.db)
    } catch (e) {
      mainLogger.warn(
        'Failed to check startup rebuild status: ' + (e instanceof Error ? e.message : String(e)),
        'database'
      )
      return false
    }
  }

  /**
   * True when an import was cut off before its case was published: the case
   * is still 'provisional' (workers/import-recovery.ts). Only meaningful
   * while no import is running.
   */
  hasInterruptedImports(): boolean {
    try {
      return hasInterruptedImports(this.db)
    } catch (e) {
      mainLogger.warn(
        'Failed to check for interrupted imports: ' + (e instanceof Error ? e.message : String(e)),
        'database'
      )
      return false
    }
  }

  // ── Utility methods ─────────────────────────────────────────

  /**
   * Execute a function within a write transaction (IMMEDIATE, see BaseRepository)
   */
  runTransaction<T>(fn: () => T): T {
    try {
      return this.db.transaction(fn).immediate()
    } catch (error) {
      throw new TransactionError('Transaction failed', error instanceof Error ? error : undefined)
    }
  }

  /**
   * Check if this database is encrypted
   */
  isEncrypted(): boolean {
    return this.encrypted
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
   * Change the encryption key of this database file (`rekeyed-copy.ts`).
   *
   * A worker re-keys a copy while this connection stays open for reads, then
   * the copy replaces the file and every repository is rebuilt on a new
   * connection. On failure the file, key and connection are the old ones.
   *
   * Needs this to be the ONLY open connection: callers go through
   * `SqliteStorageSession.rekey()`, which stops the read pool and the writer
   * thread first. `beforeSwap` may veto after the long part.
   */
  async rekey(newPassword: string, beforeSwap: () => void = () => undefined): Promise<void> {
    assertNotHexLiteralKey(newPassword)
    const oldKey = this._encryptionKey
    const dbPath = realpathSync(this.dbPath)

    try {
      const mode = requestDeleteJournalMode(this.db)
      if (mode !== 'delete') throw new Error('database is locked')
      // A write here would be missing from the copy; fail it instead of losing it.
      this.db.pragma('query_only = ON')
      const version = this.db.pragma('data_version', { simple: true })
      await buildRekeyedCopyOffThread({ dbPath, oldKey, newKey: newPassword })

      beforeSwap()
      if (this.db.pragma('data_version', { simple: true }) !== version) {
        throw new Error('The database was changed by another program')
      }
      this.db.close()
      swapInRekeyedCopy(dbPath, () => this.reconnect(newPassword))
    } catch (error) {
      removeRekeyLeftovers(dbPath)
      if (this.db.open) {
        this.db.pragma('query_only = OFF')
        this.db.pragma('journal_mode = WAL')
      } else {
        this.reconnect(oldKey)
      }
      throw rekeyError(error)
    }
  }

  /** Open the (current) file again and rebuild everything that holds the connection. */
  private reconnect(encryptionKey: string | undefined): void {
    const db = new Database(this.dbPath, { fileMustExist: true })
    try {
      applyConnectionPragmas(db, encryptionKey)
      db.prepare('SELECT count(*) FROM sqlite_master').get()
    } catch (error) {
      db.close()
      throw error
    }
    this.db = db
    this._repos = createRepositories(db)
    this._kysely = this._repos.kysely
    this._encryptionKey = encryptionKey
    this.encrypted = encryptionKey !== undefined && encryptionKey !== ''
  }

  /**
   * Close the database connection
   */
  close(): void {
    if (this._cacheCleanupTimer !== null) {
      clearInterval(this._cacheCleanupTimer)
      this._cacheCleanupTimer = null
    }
    this._kysely.destroy().catch((e) => {
      mainLogger.warn(
        `Kysely destroy failed during close: ${e instanceof Error ? e.message : String(e)}`,
        'database'
      )
    })
    try {
      // Cap ANALYZE sampling so optimize finishes quickly even on large tables
      this.db.pragma(`analysis_limit = ${DATABASE_CONFIG.ANALYSIS_LIMIT}`)
      // Analyse tables whose statistics have gone stale since the connection opened
      this.db.pragma('optimize')
      // Merge the WAL back into the main DB file so the next open is fast
      this.db.pragma('wal_checkpoint(TRUNCATE)')
    } catch (e) {
      mainLogger.warn(
        'Failed to optimize/checkpoint on close: ' + (e instanceof Error ? e.message : String(e)),
        'database'
      )
    } finally {
      this.db.close()
    }
  }

  /**
   * Get the underlying database instance (for testing/advanced use)
   */
  get database(): DatabaseType {
    return this.db
  }

  /**
   * Get the Kysely query builder instance
   */
  get kysely(): Kysely<VarlensDatabase> {
    return this._kysely
  }
}
