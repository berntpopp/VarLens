import type { DatabaseService } from '../../database/DatabaseService'
import type { DbPool } from '../../database/DbPool'
import { DatabaseError } from '../../database/errors'
import { readDb } from '../../database/read-db'
import { AppError } from '../../ipc/errors'
import { DriveNotAnsweringError } from '../../services/drive/drive-files'
import { mainLogger } from '../../services/MainLogger'
import { DATABASE_CONFIG } from '../../../shared/config'
import { ErrorCode } from '../../../shared/types/errors'
import { assertNoActiveDatabaseWork } from '../../services/jobs/database-activity'
import type { Case } from '../../../shared/types/database'
import type { StorageImportExecutor } from '../import-executor'
import type { StorageReadExecutor } from '../read-executor'
import type { StorageSession } from '../session'
import type { StorageCapabilities, StorageHealth, WorkspaceRef } from '../types'
import type { StorageWriteExecutor } from '../write-executor'
import { SqliteImportExecutor } from './SqliteImportExecutor'
import { SqliteReadExecutor } from './SqliteReadExecutor'
import { SqliteWriteExecutor } from './SqliteWriteExecutor'
import {
  withPhenotypeScores,
  withPhenotypeWriteScores,
  type PhenotypeScoreReadExecutor
} from '../phenotype-score-executor'

/** Once the drive answers again: so long the write that hung may take to go on. */
const HUNG_WRITE_LIMIT_MS = 5_000

interface SqliteStorageSessionOptions {
  databaseService: DatabaseService
  dbPool: DbPool | null
  /** Override for tests; see `SqliteWriteExecutorOptions.workerPath`. */
  writeWorkerPath?: string | null
}

export const SQLITE_CAPABILITIES: StorageCapabilities = {
  backend: 'sqlite',
  workspace: {
    localFileLifecycle: true,
    hostedConnectionLifecycle: false,
    encryptionAtRest: true,
    migrations: true,
    healthDiagnostics: true
  },
  cases: {
    list: true,
    query: true,
    deleteOne: true,
    deleteMany: true,
    deleteAll: true,
    overview: true
  },
  imports: {
    json: true,
    vcf: true,
    multiFileVcf: true,
    bedFilters: true,
    cancellation: true
  },
  variants: {
    query: true,
    searchQuery: true,
    legacySearch: true,
    filterOptions: true,
    columnMeta: true,
    typeCounts: true,
    typesPresent: true,
    geneSymbols: true,
    panelFilters: true,
    tagFilters: true,
    commentFilters: true,
    acmgFilters: true,
    annotationFilters: true,
    inheritanceFilters: true,
    analysisGroupFilters: true,
    phasingFilters: true
  },
  workflow: {
    tags: true,
    annotations: true,
    caseComments: true,
    caseMetrics: true,
    filterPresets: true,
    panels: true,
    geneLists: true,
    regionFiles: true,
    analysisGroups: true,
    auditLog: true
  },
  cohort: {
    query: true,
    summary: true,
    rebuild: true,
    carriers: true,
    geneBurden: true,
    columnMeta: true
  },
  export: {
    variants: true,
    cohort: true,
    streaming: true
  }
}

export class SqliteStorageSession implements StorageSession {
  readonly capabilities = SQLITE_CAPABILITIES
  workspace: WorkspaceRef

  private readonly databaseService: DatabaseService
  private readonly dbPool: DbPool | null
  private readonly readExecutor: PhenotypeScoreReadExecutor
  private readonly writeExecutor: SqliteWriteExecutor
  private readonly publicWriteExecutor: StorageWriteExecutor
  private readonly importExecutor: StorageImportExecutor
  private isGivenUp = false

  constructor(options: SqliteStorageSessionOptions) {
    this.databaseService = options.databaseService
    this.dbPool = options.dbPool
    this.writeExecutor = new SqliteWriteExecutor(
      this.databaseService,
      options.writeWorkerPath !== undefined ? { workerPath: options.writeWorkerPath } : {}
    )
    this.readExecutor = withPhenotypeScores(
      new SqliteReadExecutor(this.databaseService, this.dbPool),
      this.writeExecutor
    )
    this.publicWriteExecutor = withPhenotypeWriteScores(this.writeExecutor, this.readExecutor)
    if (this.dbPool?.hasWorkers() === true && this.writeExecutor.usesWorker) {
      const [pool, writer] = [this.dbPool, this.writeExecutor]
      this.databaseService.offThread = {
        read: (name, args) => pool.read(name, args),
        write: (name, args) => writer.executeSessionWrite(name, args)
      }
    }
    const { auth } = this.databaseService
    auth.setWriter((op) => this.writeExecutor.executeAuthWrite(op))
    auth.setUserReader((username) => readDb(this.databaseService, 'accounts:user', username))
    this.importExecutor = new SqliteImportExecutor({
      getDatabaseService: () => this.databaseService,
      // `getSession` is a deferred closure: it is only invoked at import time
      // (after construction completes), so this self-reference is safe.
      // Required because SqliteImportExecutor.importMultiFile delegates to
      // startMultiFileImport, which calls back into the session for the
      // first-file startImport call.
      getSession: () => this
    })

    const dbPath = this.databaseService.getPath()

    this.workspace = {
      kind: 'sqlite',
      path: dbPath,
      name: dbPath.split(/[\\/]/).pop() ?? 'varlens.db',
      encrypted: this.databaseService.isEncrypted()
    }
  }

  getDatabaseService(): DatabaseService {
    return this.databaseService
  }

  getReadExecutor(): StorageReadExecutor {
    return this.readExecutor
  }

  getWriteExecutor(): StorageWriteExecutor {
    return this.publicWriteExecutor
  }

  getImportExecutor(): StorageImportExecutor {
    return this.importExecutor
  }

  async listCases(): Promise<Case[]> {
    if (this.dbPool !== null) {
      return (await this.dbPool.run({ type: 'cases:list', params: [] })) as Case[]
    }

    return this.databaseService.cases.getAllCases()
  }

  getDbPool(): DbPool | null {
    return this.dbPool
  }

  getEncryptionKey(): string | undefined {
    return this.databaseService.getEncryptionKey()
  }

  needsStartupRebuild(): boolean {
    return this.databaseService.needsStartupRebuild()
  }

  /**
   * Change the database password.
   *
   * The file is replaced by a copy under the new key, so nobody may have it open.
   * So: refuse while a job or rebuild worker is using the file, then — inside the
   * write queue, with the writer thread stopped and the read pool suspended — let a
   * worker build the copy and swap it in. Reads
   * and writes issued meanwhile wait and then run against the new key; on
   * failure they run against the unchanged old one.
   *
   * An empty password is refused: it would decrypt the database, which is not
   * a supported operation (the IPC schema rejects it too).
   */
  async rekey(newPassword: string): Promise<void> {
    if (newPassword === '') {
      throw new DatabaseError(
        'The new database password must not be empty; removing encryption is not supported.'
      )
    }
    assertNoActiveDatabaseWork('change the database password')

    await this.writeExecutor.runExclusive(async () => {
      try {
        await this.dbPool?.suspend()
        // A job may have started while the writer and pool drained, or while the
        // copy was built; from the last check on the swap is synchronous.
        const assertUnused = (): void => {
          if (this.isGivenUp) throw new Error('The drive of the database does not answer.')
          assertNoActiveDatabaseWork('change the database password')
        }
        assertUnused()
        await this.databaseService.rekey(newPassword, assertUnused)
      } finally {
        // Always: the session must never be left without a working pool. The
        // key is the new one only if the re-key succeeded.
        this.dbPool?.resume(this.databaseService.getEncryptionKey())
        // A plaintext database that was just given a password is encrypted now.
        if (this.workspace.kind === 'sqlite') {
          this.workspace = { ...this.workspace, encrypted: this.databaseService.isEncrypted() }
        }
      }
    })
  }

  async close({ waitForReads } = { waitForReads: false }): Promise<void> {
    if (waitForReads) await this.dbPool?.suspend()
    await this.dbPool?.destroy()
    if (this.databaseService.offThread !== null) {
      await this.writeExecutor.executeSessionWrite('finish', []).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        mainLogger.warn(`Failed to optimize/checkpoint on close: ${message}`, 'database')
      })
    }
    await this.writeExecutor.close()
    this.databaseService.close()
  }

  /**
   * The drive does not answer. Reads fail with `error` at once, and so does every write
   * that was not started; the one that was is answered when the drive is back.
   */
  driveLost(error: Error): void {
    if (this.dbPool !== null) {
      this.dbPool.refusal = error
      this.dbPool.giveUpWorkers(error)
    }
    this.writeExecutor.refuse(error)
  }

  driveIsBack(): void {
    if (this.dbPool !== null) this.dbPool.refusal = null
    this.writeExecutor.resume()
  }

  /** Before `driveIsBack`. Until then nobody knows whether that write is stored. */
  whenHungWriteIsOver(): Promise<void> {
    const unsaved = new DriveNotAnsweringError(this.databaseService.getPath())
    return this.writeExecutor.whenHungWriteIsOver(unsaved, HUNG_WRITE_LIMIT_MS)
  }

  /** Instead of `close` when the drive does not answer: waits for nothing. */
  giveUp(error: Error): Promise<void> | null {
    this.isGivenUp = true
    this.driveLost(error)
    const unfinished = this.writeExecutor.giveUp(
      error,
      new AppError(
        ErrorCode.DB_ERROR,
        'The drive did not confirm a write',
        DATABASE_CONFIG.MESSAGES.NOT_CONFIRMED
      )
    )
    this.databaseService.close()
    return unfinished
  }

  /**
   * Desktop sign-in lock (#295): close and drop every copy of the key. The
   * key goes first and new reads wait, so a writer or read pool that a late
   * call respawns finds no key (a re-key already queued may still hand the
   * readers its new key until the pool ends a moment later). Every step runs
   * even when an earlier one fails.
   */
  async closeForLock(): Promise<void> {
    this.databaseService.discardKey()
    let failure: unknown
    for (const step of [
      () => this.dbPool?.suspend(),
      () => this.writeExecutor.close(),
      () => this.dbPool?.destroy(),
      () => this.databaseService.close()
    ]) {
      try {
        await step()
      } catch (error) {
        failure ??= error
      }
    }
    if (failure !== undefined) throw failure
  }

  async health(): Promise<StorageHealth> {
    const startedAt = Date.now()

    try {
      await readDb(this.databaseService, 'accounts:state', null)

      return {
        ok: true,
        backend: 'sqlite',
        roundTripMs: Date.now() - startedAt
      }
    } catch (error) {
      return {
        ok: false,
        backend: 'sqlite',
        message: error instanceof Error ? error.message : String(error),
        roundTripMs: Date.now() - startedAt
      }
    }
  }
}
