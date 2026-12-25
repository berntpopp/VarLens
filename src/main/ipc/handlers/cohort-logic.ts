/**
 * Pure business logic for cohort IPC handlers.
 *
 * All functions take explicit dependencies (db, pool, callbacks) as parameters
 * and never touch IPC/Electron APIs directly. This makes them testable
 * without mocking Electron internals.
 */
import { assertDisjointGroups } from './association-logic'
import { Worker } from 'worker_threads'
import { resolve } from 'node:path'
import { mainLogger } from '../../services/MainLogger'
import type { CohortService } from '../../database/cohort'
import type { DatabaseService } from '../../database/DatabaseService'
import { readDb, readStartupState } from '../../database/read-db'
import type { DbPool } from '../../database/DbPool'
import type {
  RebuildPhase,
  RebuildWorkerRequest,
  RebuildWorkerResponse
} from '../../workers/rebuild-summary-worker'
import { leaveBehind } from '../../services/drive/stuck-threads'
import { fillCompoundHetIndexFor } from '../../storage/compound-het-fill'
import type { StorageSession } from '../../storage/session'
import { AssociationEngine } from '../../statistics/AssociationEngine'
import { jobRunner } from '../../services/jobs/runner'
import { trackDatabaseWorker } from '../../services/jobs/database-activity'
import { resolveCohortPanelOnCallingThread } from './panelIntervalHelper'
import { DEFAULT_PANEL_GENOME_BUILD } from '../../../shared/filters/panel-intervals'
import { convertBigInts } from '../../utils/convertBigInts'
import type { ValidatedCohortSearchParams } from '../../../shared/types/ipc-schemas'
import type { CohortVariantIdentity } from '../../../shared/types/cohort'
import type { AssociationConfig } from '../../statistics/types'

type GetSession = () => StorageSession

/** Progress payload emitted during a cohort summary rebuild. */
export interface CohortRebuildProgressData {
  phase: RebuildPhase
  phase_index: number
  phase_total: number
  label: string
}

/** Callbacks for emitting events to the renderer during cohort operations. */
export interface CohortCallbacks {
  onSummaryStale?: (data: { is_stale: boolean }) => void
  onSummaryFresh?: (data: { is_stale: boolean }) => void
  /**
   * Optional phase-progress callback. Fires between SQL statements inside
   * the rebuild worker — see `rebuild-summary-worker.ts` for the 3-phase
   * breakdown. If unset, progress events are silently dropped (worker keeps
   * sending them — the cost is a handful of postMessage calls per rebuild).
   */
  onSummaryProgress?: (data: CohortRebuildProgressData) => void
}

// Keep a reference for cancellation
let activeEngine: AssociationEngine | null = null

function getPostgresSession(getSession?: GetSession): StorageSession | undefined {
  if (getSession === undefined) return undefined

  const session = getSession()
  return session.capabilities.backend === 'postgres' ? session : undefined
}

/**
 * Spawn a worker thread to rebuild the cohort summary.
 * Returns a Promise that resolves on success and rejects on error.
 *
 * @param dbPath Absolute path to the SQLite database file
 * @param encryptionKey Optional DB encryption key
 * @param onProgress Optional callback fired on each phase boundary inside
 *   the worker. Unset = progress events silently dropped on the main side.
 *   Does NOT settle the Promise — only the terminal `complete` / `error`
 *   messages do that.
 */
const activeRebuilds = new Map<
  string,
  { promise: Promise<void>; listeners: Set<(data: CohortRebuildProgressData) => void> }
>()

export function spawnRebuildWorker(
  dbPath: string,
  encryptionKey?: string,
  onProgress?: (data: CohortRebuildProgressData) => void
): Promise<void> {
  // Single-flight per database path: concurrent rebuild requests (e.g. startup
  // rebuild + manual click) join the in-flight worker instead of racing.
  const existing = activeRebuilds.get(dbPath)
  if (existing !== undefined) {
    if (onProgress !== undefined) existing.listeners.add(onProgress)
    return existing.promise
  }

  const listeners = new Set<(data: CohortRebuildProgressData) => void>()
  if (onProgress !== undefined) listeners.add(onProgress)

  const dispatchProgress = (data: CohortRebuildProgressData): void => {
    for (const listener of listeners) {
      try {
        listener(data)
      } catch {
        // Ignore individual callback failures so the rebuild continues.
      }
    }
  }

  // Not a JobRunner job (it also runs at startup and after imports), so it
  // registers itself: a re-key must not start while this worker is writing.
  const promise = trackDatabaseWorker(
    'cohort summary rebuild',
    runRebuildWorker(dbPath, encryptionKey, dispatchProgress)
  ).finally(() => {
    if (activeRebuilds.get(dbPath)?.promise === promise) {
      activeRebuilds.delete(dbPath)
    }
  })

  activeRebuilds.set(dbPath, { promise, listeners })
  return promise
}

function runRebuildWorker(
  dbPath: string,
  encryptionKey?: string,
  onProgress?: (data: CohortRebuildProgressData) => void,
  /** Instead of the rebuild. After `stop` it rolls back, and rejects once its thread is gone. */
  task?: { name: RebuildWorkerRequest['task']; stop: AbortSignal }
): Promise<void> {
  return new Promise<void>((promiseResolve: () => void, promiseReject: (err: Error) => void) => {
    const workerPath = resolve(__dirname, 'rebuild-summary-worker.js')
    const worker = new Worker(workerPath)
    let settled = false

    const settle = (err?: Error): void => {
      if (settled) return
      settled = true
      worker.terminate().catch((e) => {
        mainLogger.warn(`Summary rebuild worker termination failed: ${e}`, 'cohort')
      })
      if (err) {
        promiseReject(err)
      } else {
        promiseResolve()
      }
    }

    worker.on('message', (msg: RebuildWorkerResponse) => {
      if (msg.type === 'progress') {
        // Non-terminal — forward to caller, don't settle.
        onProgress?.({
          phase: msg.phase,
          phase_index: msg.phase_index,
          phase_total: msg.phase_total,
          label: msg.label
        })
        return
      }
      if (msg.type === 'complete') {
        settle()
        return
      }
      // type === 'error'
      settle(new Error(msg.error ?? 'Rebuild worker reported failure'))
    })

    worker.on('error', (err: Error) => {
      settle(err)
    })

    worker.on('exit', (code) => {
      if (!settled) {
        settle(new Error(`Rebuild worker exited unexpectedly with code ${code}`))
      }
    })

    task?.stop.addEventListener('abort', () => void leaveBehind(worker), { once: true })

    worker.postMessage({ dbPath, encryptionKey, task: task?.name } satisfies RebuildWorkerRequest)
  })
}

/**
 * Postgres-backed cohort variant query, executed via the storage read
 * executor. Shared by the desktop postgres branch and the web transport so
 * both run one implementation. Defaults `genome_build` to GRCh38 to match the
 * desktop SQLite/pool path's backward-compatibility behavior.
 */
export async function getCohortVariantsViaSession(
  params: ValidatedCohortSearchParams,
  getSession: () => StorageSession
): Promise<unknown> {
  const cohortParams = { ...params } as typeof params & { genome_build?: string }
  cohortParams.genome_build = cohortParams.genome_build ?? 'GRCh38'
  const result = await getSession()
    .getReadExecutor()
    .execute({ type: 'cohort:query', params: [cohortParams] })
  return convertBigInts(result)
}

/** Postgres-backed cohort column metadata via the storage read executor. */
export async function getCohortColumnMetaViaSession(
  getSession: () => StorageSession
): Promise<unknown> {
  return await getSession().getReadExecutor().execute({ type: 'cohort:columnMeta', params: [] })
}

/** Postgres-backed cohort summary via the storage read executor. */
export async function getCohortSummaryViaSession(
  getSession: () => StorageSession
): Promise<unknown> {
  const summary = await getSession()
    .getReadExecutor()
    .execute({ type: 'cohort:summary', params: [] })
  return convertBigInts(summary)
}

/** Postgres-backed carriers of one cohort row via the storage read executor. */
export async function getCohortCarriersViaSession(
  variant: CohortVariantIdentity,
  getSession: () => StorageSession
): Promise<unknown> {
  const carriers = await getSession()
    .getReadExecutor()
    .execute({ type: 'cohort:carriers', params: [variant] })
  return convertBigInts(carriers)
}

/** Postgres-backed cohort gene-burden via the storage read executor. */
export async function getCohortGeneBurdenViaSession(
  getSession: () => StorageSession
): Promise<unknown> {
  return await getSession().getReadExecutor().execute({ type: 'cohort:geneBurden', params: [] })
}

/** Postgres-backed cohort summary status via the storage read executor. */
export async function getCohortSummaryStatusViaSession(
  getSession: () => StorageSession
): Promise<unknown> {
  return await getSession().getReadExecutor().execute({ type: 'cohort:summaryStatus', params: [] })
}

/** Starts filling the compound-het index when a case or a family is missing. */
export async function prepareCompoundHetIndex(
  params: { inheritance_modes?: readonly string[] },
  db: DatabaseService
): Promise<void> {
  const path = db.getPath()
  const rowsLeft = path === ':memory:' ? null : await readDb(db, 'cohort:compoundHetRowsLeft')
  if (rowsLeft === null) return
  // Not `trackDatabaseWorker`: whoever needs the file does not wait for it but stops it.
  await fillCompoundHetIndexFor(params, path, rowsLeft, (stop) =>
    runRebuildWorker(path, db.getEncryptionKey(), undefined, { name: 'compound_het_index', stop })
  )
}

/**
 * Query cohort variants with optional panel filtering.
 */
export async function queryCohortVariants(
  params: ValidatedCohortSearchParams,
  getDb: () => DatabaseService,
  getDbPool?: () => DbPool | null,
  getSession?: GetSession
): Promise<unknown> {
  const postgresSession = getPostgresSession(getSession)
  if (postgresSession !== undefined) {
    return getCohortVariantsViaSession(params, () => postgresSession)
  }

  await prepareCompoundHetIndex(params, getDb())
  const pool = getDbPool?.()

  let result: ReturnType<CohortService['getCohortVariants']>
  if (pool) {
    // Pool path: the worker resolves the active panel off the main thread
    // (active_panel_ids / panel_padding_bp are forwarded as-is) for the build
    // set here. Use the client-provided build or default to GRCh38; the
    // renderer populates it from the cohort view's genome build selector.
    const cohortParams = {
      ...params,
      genome_build: params.genome_build ?? DEFAULT_PANEL_GENOME_BUILD
    }
    result = await pool.run({ type: 'cohort:variants', params: [cohortParams] })
  } else {
    // Fallback (no pool): resolve the panel on the main thread. Throws if the
    // computation fails — never treated as "no panel configured" (see
    // panelIntervalHelper.ts for the contract).
    const db = getDb()
    result = db.cohort.getCohortVariants(resolveCohortPanelOnCallingThread(db, params, 'cohort'))
  }
  return convertBigInts(result)
}

/**
 * Get column metadata for the cohort view.
 */
export async function getColumnMeta(
  getDb: () => DatabaseService,
  getDbPool?: () => DbPool | null,
  getSession?: GetSession
): Promise<unknown> {
  const postgresSession = getPostgresSession(getSession)
  if (postgresSession !== undefined) {
    return getCohortColumnMetaViaSession(() => postgresSession)
  }

  const pool = getDbPool?.()
  if (pool) {
    return await pool.run({ type: 'cohort:columnMeta', params: [] })
  }

  const db = getDb()
  return db.cohort.getColumnMeta()
}

/**
 * Get the cohort summary.
 */
export async function getCohortSummary(
  getDb: () => DatabaseService,
  getDbPool?: () => DbPool | null,
  getSession?: GetSession
): Promise<unknown> {
  const postgresSession = getPostgresSession(getSession)
  if (postgresSession !== undefined) {
    return getCohortSummaryViaSession(() => postgresSession)
  }

  const pool = getDbPool?.()
  let summary: ReturnType<CohortService['getCohortSummary']>
  if (pool) {
    summary = await pool.run({ type: 'cohort:summary', params: [] })
  } else {
    const db = getDb()
    summary = db.cohort.getCohortSummary()
  }
  // Convert BigInt values to Number for IPC serialization
  return convertBigInts(summary)
}

/**
 * Get the carriers of one cohort row.
 */
export async function getCarriers(
  variant: CohortVariantIdentity,
  getDb: () => DatabaseService,
  getDbPool?: () => DbPool | null,
  getSession?: GetSession
): Promise<unknown> {
  const postgresSession = getPostgresSession(getSession)
  if (postgresSession !== undefined) {
    return getCohortCarriersViaSession(variant, () => postgresSession)
  }

  const pool = getDbPool?.()
  let carriers: ReturnType<CohortService['getCarriers']>
  if (pool) {
    carriers = await pool.run({
      type: 'cohort:carriers',
      params: [variant]
    })
  } else {
    const db = getDb()
    carriers = db.cohort.getCarriers(variant)
  }
  // Ensure data is serializable (convert any BigInt to Number)
  return convertBigInts(carriers)
}

/**
 * Get gene burden data.
 */
export async function getGeneBurden(
  getDb: () => DatabaseService,
  getDbPool?: () => DbPool | null,
  getSession?: GetSession
): Promise<unknown> {
  const postgresSession = getPostgresSession(getSession)
  if (postgresSession !== undefined) {
    return getCohortGeneBurdenViaSession(() => postgresSession)
  }

  const pool = getDbPool?.()
  if (pool) {
    return await pool.run({ type: 'cohort:geneBurden', params: [] })
  }

  const db = getDb()
  return db.cohort.getGeneBurden()
}

/**
 * Run a gene burden comparison (association analysis).
 * Takes a progress callback instead of using event.sender directly.
 */
export async function runGeneBurdenCompare(
  config: AssociationConfig,
  getDb: () => DatabaseService,
  getDbPool?: () => DbPool | null,
  onProgress?: (data: { completed: number; total: number }) => void
): Promise<unknown> {
  // Validate no overlap between groups (preserved from pre-PR-4; runs before the
  // engine is constructed so a bad request never occupies the single-flight slot).
  assertDisjointGroups(config)

  // Single-flight gating moves to the shared JobRunner (kind 'association').
  // The 'association' single-flight message in JobRunner is identical to the
  // pre-PR-4 guard text ('An association analysis is already running').
  const handle = jobRunner.enqueue<AssociationConfig, unknown>(
    'association',
    config,
    async (ctx) => {
      let engineRef: AssociationEngine | null = null
      // Cancellation chains to engine.abort() (Pass-9 #9 — NOT terminate()).
      ctx.registerCancel(() => engineRef?.abort())

      const db = getDb()
      const pool = getDbPool?.() ?? null

      engineRef = new AssociationEngine(
        pool === null ? db.database : null,
        (completed, total) => {
          onProgress?.({ completed, total })
        },
        pool
      )
      // Preserve the module-level reference so the existing
      // cohort:cancelAssociation IPC path keeps calling activeEngine.abort().
      activeEngine = engineRef

      try {
        const results = await engineRef.run(config)
        // Deep clone for IPC serialization
        return JSON.parse(JSON.stringify(results))
      } finally {
        activeEngine = null
      }
    }
  )

  return handle.result
}

/**
 * Cancel a running gene burden comparison.
 */
export function cancelGeneBurdenCompare(): void {
  if (activeEngine) {
    activeEngine.abort()
  }
}

/**
 * Get cohort summary status.
 */
export async function getSummaryStatus(
  getDb: () => DatabaseService,
  getDbPool?: () => DbPool | null,
  getSession?: GetSession
): Promise<unknown> {
  const postgresSession = getPostgresSession(getSession)
  if (postgresSession !== undefined) {
    return getCohortSummaryStatusViaSession(() => postgresSession)
  }

  const pool = getDbPool?.()
  if (pool) {
    return await pool.run({ type: 'cohort:summaryStatus', params: [] })
  }

  const db = getDb()
  return db.cohortSummary.getStatus()
}

/**
 * Check if a startup rebuild is needed and spawn the worker if so.
 * Notifies via callbacks so the UI can show a progress indicator.
 */
export async function triggerStartupRebuildIfNeeded(
  db: DatabaseService,
  callbacks: CohortCallbacks
): Promise<void> {
  if (!(await readStartupState(db)).needsRebuild) return

  mainLogger.info(
    'Startup: cohort summary empty with existing variants — spawning rebuild worker',
    'cohort'
  )
  callbacks.onSummaryStale?.({ is_stale: true })

  try {
    await spawnRebuildWorker(db.getPath(), db.getEncryptionKey(), (progress) => {
      callbacks.onSummaryProgress?.(progress)
    })
    mainLogger.info('Startup: cohort summary rebuild completed', 'cohort')
    db.invalidateColumnMetaCache()
    callbacks.onSummaryFresh?.({ is_stale: false })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    mainLogger.error(`Startup: cohort summary rebuild failed: ${message}`, 'cohort')
    // Leave is_stale: true so the user can trigger a manual rebuild
  }
}
