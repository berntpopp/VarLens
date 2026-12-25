/**
 * Pure business logic for export IPC handlers.
 *
 * All functions take explicit dependencies (db, callbacks) as parameters
 * and never touch IPC/Electron APIs directly. This makes them testable
 * without mocking Electron internals.
 */
import { extname } from 'node:path'
import { mainLogger } from '../../services/MainLogger'
import { jobRunner } from '../../services/jobs/runner'
import { giveUpChange, newChangeGate } from '../../services/drive/change-gate'
import { DriveNotAnsweringError } from '../../services/drive/drive-files'
import { keepAsStuck } from '../../services/drive/stuck-threads'
import type { JobContext } from '../../services/jobs/JobRunner'
import { ExportWorkerClient } from '../../workers/export-worker-client'
import { COHORT_EXPORT_COLUMNS } from '../../workers/cohort-export'
import type { DatabaseService } from '../../database/DatabaseService'
import type { DbPool } from '../../database/DbPool'
import type { VariantFilter } from '../../database/types'
import type { CohortSearchParams } from '../../../shared/types/cohort'
import {
  CohortSummaryRefreshingError,
  waitForCurrentCohortSummary
} from '../../../shared/errors/cohort-summary-refreshing'
import type { ExportCompletion } from '../../../shared/types/export-worker'
import type { ExportResult } from '../../../shared/ipc/domains/export'
import {
  EXPORT_COLUMNS,
  getExportColumns,
  streamToExportFile,
  type ExportColumn
} from '../../workers/export-pipeline'
import { csvEscape, formatCellValue } from '../../workers/export-renderer'
import { DEFAULT_PANEL_GENOME_BUILD } from '../../../shared/filters/panel-intervals'
import { readDb } from '../../database/read-db'
import { buildVariantFilter } from './variants-logic'
import { AppError } from '../errors'
import { ErrorCode } from '../../../shared/types/errors'

const EXPORT_HARD_LIMIT = 100_000

/** Callbacks for emitting events to the renderer during export. */
export interface ExportCallbacks {
  onProgress?: (data: { current: number; total: number }) => void
}

const CANCELLED_RESULT: ExportResult = {
  success: false,
  error: 'Export cancelled',
  cancelled: true
}

/**
 * Run an export as a tracked `export` job so it shows up in `jobs:changed`
 * and can be cancelled via `export:cancel` / `jobs:cancel`. The JobRunner's
 * per-kind single-flight rejects a second concurrent export.
 */
function runExportJob(
  label: string,
  run: (ctx: JobContext) => Promise<ExportResult>
): Promise<ExportResult> {
  return jobRunner.enqueue<{ label: string }, ExportResult>('export', { label }, (ctx) => run(ctx))
    .result
}

/**
 * Cancel the running export job, if any. Resolves `true` when a running
 * export was asked to stop.
 */
export async function cancelActiveExport(): Promise<boolean> {
  const running = jobRunner.list({ kind: 'export', status: 'running' })
  for (const job of running) await jobRunner.cancel(job.id)
  return running.length > 0
}

/** Never log the path: the default file name contains the case name. */
function logExportComplete(label: string, rowCount: number, filePath: string): void {
  const type = extname(filePath).slice(1).toLowerCase()
  const format = type === 'csv' || type === 'xlsx' ? type : 'other'
  mainLogger.info(`${label} complete: ${rowCount} rows (${format})`, 'export')
}

/**
 * A failed export for the user, whose message may name the file ("EACCES …
 * open '/x/Name_variants.xlsx'"). The technical message, which the IPC layer
 * logs, does not.
 */
function exportFailure(label: string, message: string): AppError {
  const withoutPaths = message.replace(/'.*[\\/].*'/g, "'<path>'")
  mainLogger.error(`${label} error: ${withoutPaths}`, 'export')
  return new AppError(ErrorCode.UNKNOWN, withoutPaths, message)
}

/** Bridge an export worker into a job: progress, cancel and completion. */
function runWorkerExport(
  ctx: JobContext,
  outputFilePath: string,
  callbacks: ExportCallbacks,
  start: (client: ExportWorkerClient, hooks: WorkerExportHooks) => void
): Promise<ExportResult> {
  const workerClient = new ExportWorkerClient()
  return new Promise<ExportResult>((resolve, reject) => {
    ctx.registerCancel(() => workerClient.cancel())
    start(workerClient, {
      onProgress: (current, total) => {
        ctx.reportProgress(current, total)
        callbacks.onProgress?.({ current, total })
      },
      onComplete: (completion) => {
        logExportComplete('Export', completion.rowCount, completion.filePath)
        resolve({ success: true, ...completion })
      },
      onError: (error) => {
        reject(exportFailure('Export worker', error))
      },
      onCancelled: (mayBeFinished) => {
        mainLogger.info('Export cancelled by user', 'export')
        if (mayBeFinished) reject(new DriveNotAnsweringError(outputFilePath, true))
        resolve(CANCELLED_RESULT)
      }
    })
  })
}

interface WorkerExportHooks {
  onProgress: (current: number, total: number) => void
  onComplete: (completion: ExportCompletion) => void
  onError: (error: string) => void
  onCancelled: (mayBeFinished: boolean) => void
}

/**
 * Pre-check variant count and compile export query.
 * Throws a validation {@link AppError} when the count exceeds the hard limit.
 * The count can be a whole-case `count(*)`; both run outside the main thread.
 */
export async function prepareVariantExport(
  getDb: () => DatabaseService,
  caseId: number,
  filters: Partial<VariantFilter>,
  getDbPool?: () => DbPool | null
): Promise<{
  compiled: { sql: string; parameters: readonly unknown[] }
  count: number
}> {
  const db = getDb()
  // Resolve the active gene panel exactly as the on-screen query does
  // (buildVariantFilter): the compiled export SQL only understands
  // `panel_intervals`, so an unresolved `active_panel_ids` would export the
  // whole case while the table shows the panel-restricted set (issue #447).
  const fullFilter = buildVariantFilter(caseId, filters, getDb, getDbPool)
  const dbPool = getDbPool?.() ?? null
  const count =
    dbPool !== null
      ? await dbPool.run<number>({ type: 'variants:exportCount', params: [fullFilter] })
      : db.variants.getExportCount(fullFilter)

  if (count > EXPORT_HARD_LIMIT) {
    const msg = `Export limited to ${EXPORT_HARD_LIMIT.toLocaleString()} variants. Current filter matches ${count.toLocaleString()} variants. Please narrow your filters.`
    throw new AppError(ErrorCode.VALIDATION, msg, msg)
  }

  const compiled = await readDb(db, 'variants:compileExport', fullFilter, EXPORT_HARD_LIMIT)
  return { compiled, count }
}

/**
 * Export variants to XLSX via worker thread.
 *
 * Callers must run {@link prepareVariantExport} first (before showing any
 * save-dialog) and pass the resulting `compiled` query here. This avoids a
 * redundant count query and, more importantly, ensures users are never asked
 * to pick a file path only to be told the export exceeds the hard limit.
 */
export function exportVariants(
  getDb: () => DatabaseService,
  compiled: { sql: string; parameters: readonly unknown[] },
  filters: Partial<VariantFilter>,
  caseName: string,
  outputFilePath: string,
  callbacks: ExportCallbacks
): Promise<ExportResult> {
  const db = getDb()

  return runExportJob('variants', (ctx) =>
    runWorkerExport(ctx, outputFilePath, callbacks, (client, hooks) =>
      client.start({
        dbPath: db.getPath(),
        encryptionKey: db.getEncryptionKey(),
        compiledSql: compiled.sql,
        compiledParams: compiled.parameters,
        outputFilePath,
        caseName,
        filters,
        ...hooks
      })
    )
  )
}

/** How long a cancelled export may take to remove its unfinished file. */
const CANCEL_LIMIT_MS = 2_000

/** `writing`, but only that long after a cancel: its drive may not answer any more. */
async function untilCancelled(
  writing: Promise<void>,
  signal: AbortSignal,
  giveUp: () => Error
): Promise<void> {
  const isOver = keepAsStuck()
  writing.then(isOver, isOver)
  let timer: ReturnType<typeof setTimeout> | undefined
  const isLate = new Promise<never>((_, reject) => {
    const wait = (): void => {
      timer = setTimeout(() => reject(giveUp()), CANCEL_LIMIT_MS)
    }
    if (signal.aborted) wait()
    else signal.addEventListener('abort', wait, { once: true })
  })
  try {
    await Promise.race([writing, isLate])
  } finally {
    clearTimeout(timer)
  }
}

async function exportRowsToCsv(
  rows: AsyncIterable<Record<string, unknown>>,
  outputFilePath: string,
  columns: readonly ExportColumn[],
  callbacks: ExportCallbacks,
  label: string,
  signal: AbortSignal
): Promise<ExportResult> {
  let rowCount = 0

  async function* csvLines(): AsyncGenerator<string> {
    yield `${columns.map((column) => csvEscape(column.header)).join(',')}\r\n`

    for await (const row of rows) {
      const line = columns
        .map((column) => csvEscape(formatCellValue(column.key, row[column.key])))
        .join(',')
      yield `${line}\r\n`
      rowCount += 1

      if (rowCount % 1000 === 0) {
        callbacks.onProgress?.({ current: rowCount, total: 0 })
      }
    }
  }

  try {
    const gate = newChangeGate()
    const output = { outputFilePath, encoding: 'utf8', signal, gate } as const
    await untilCancelled(streamToExportFile(csvLines(), output), signal, () =>
      giveUpChange(gate)
        ? (signal.reason as Error)
        : new DriveNotAnsweringError(outputFilePath, true)
    )
    logExportComplete(label, rowCount, outputFilePath)
    return { success: true, filePath: outputFilePath, rowCount }
  } catch (error) {
    if (error instanceof DriveNotAnsweringError) throw error
    if (signal.aborted) {
      mainLogger.info(`${label} cancelled after ${rowCount} rows`, 'export')
      return CANCELLED_RESULT
    }
    // Typed, user-facing: reported as it is rather than as a failed export.
    if (error instanceof CohortSummaryRefreshingError) throw error
    throw exportFailure(label, error instanceof Error ? error.message : String(error))
  }
}

export function exportPostgresVariants(
  rows: AsyncIterable<Record<string, unknown>>,
  outputFilePath: string,
  callbacks: ExportCallbacks,
  variantType?: string
): Promise<ExportResult> {
  return runExportJob('postgres-variants', (ctx) =>
    exportRowsToCsv(
      rows,
      outputFilePath,
      variantType !== undefined ? getExportColumns(variantType) : EXPORT_COLUMNS,
      callbacks,
      'PostgreSQL variant export',
      ctx.signal
    )
  )
}

export function exportPostgresCohort(
  rows: AsyncIterable<Record<string, unknown>>,
  outputFilePath: string,
  callbacks: ExportCallbacks
): Promise<ExportResult> {
  return runExportJob('postgres-cohort', (ctx) =>
    exportRowsToCsv(
      rows,
      outputFilePath,
      COHORT_EXPORT_COLUMNS,
      callbacks,
      'PostgreSQL cohort export',
      ctx.signal
    )
  )
}

/**
 * Resolve cohort export params exactly as the on-screen cohort query does:
 * same genome-build default, and the active gene panel turned into concrete
 * regions. The export worker runs `CohortService` directly, which only
 * understands `panel_intervals` — an unresolved `active_panel_ids` would
 * export the whole cohort while the table shows the panel-restricted set.
 */
export async function prepareCohortExportParams(
  getDb: () => DatabaseService,
  params: CohortSearchParams
): Promise<CohortSearchParams> {
  const genome_build = params.genome_build ?? DEFAULT_PANEL_GENOME_BUILD
  return readDb(getDb(), 'cohort:resolvePanels', { ...params, genome_build })
}

/**
 * Export cohort variants to XLSX. The cohort query and the
 * workbook build run in the export worker; progress is relayed and the job
 * can be cancelled.
 */
export async function exportCohort(
  getDb: () => DatabaseService,
  requestedParams: CohortSearchParams,
  outputFilePath: string,
  callbacks: ExportCallbacks = {},
  options: { refreshWaitMs?: number } = {}
): Promise<ExportResult> {
  const db = getDb()
  // The export reads the cohort summary. While it is being refreshed the file
  // would silently carry outdated values: wait a bounded time, else fail with
  // CohortSummaryRefreshingError.
  await waitForCurrentCohortSummary(() => readDb(db, 'cohort:isStale'), options.refreshWaitMs)
  const params = await prepareCohortExportParams(getDb, requestedParams)
  return runExportJob('cohort', (ctx) =>
    runWorkerExport(ctx, outputFilePath, callbacks, (client, hooks) =>
      client.startCohort({
        dbPath: db.getPath(),
        encryptionKey: db.getEncryptionKey(),
        params,
        // `params` holds the panel as regions; the info sheet names the panel.
        filters: { ...requestedParams, genome_build: params.genome_build },
        outputFilePath,
        ...hooks
      })
    )
  )
}
