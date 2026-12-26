/**
 * Pure business logic for batch-import IPC handlers.
 *
 * All functions take explicit dependencies (db, callbacks) as parameters
 * and never touch IPC/Electron APIs directly. This makes them testable
 * without mocking Electron internals.
 */
import { basename } from 'path'
import { randomUUID } from 'node:crypto'
import { errorForLog } from '../error-for-log'
import { AppError, ConflictError, ImportFileError } from '../errors'
import { mainLogger } from '../../services/MainLogger'
import { jobRunner } from '../../services/jobs/runner'
import { expandSampleChoices } from '../../import/batch-utils'
import { TempDirectoryManager } from '../../import'
import {
  extractZipOffThread,
  isZipEncryptedOffThread,
  testZipPasswordOffThread
} from '../../import/zip-worker-client'
import { ImportWorkerClient } from '../../workers/import-worker-client'
import { importDataReport } from '../../import/unranked-clinvar'
import type { ImportDataReport, ZipExtraction } from '../../../shared/types/import'
import { API_CONFIG } from '../../../shared/config'
import type { BatchImportStartOptions } from '../../../shared/types/batch-import'
import type { FileImportRequest } from '../../../shared/types/import-worker'
import type { DatabaseService } from '../../database/DatabaseService'
import { readDb } from '../../database/read-db'
import type { BatchFileComplete, BatchProgress, DuplicateChoice } from '../../../shared/types/api'
import { formatErrorMessage } from '../../../shared/errors/format-error-message'
import { BatchFileEventReporter } from './batch-import-file-events'
import {
  createCohortStaleAnnouncer,
  invalidateCohortReadCaches,
  settleCohortSummaryAfterImport,
  type CohortStaleAnnouncer,
  type EmitCohortStale
} from './cohort-summary-settle'

/** Callbacks for emitting events to the renderer during batch import. */
export interface BatchImportCallbacks {
  onProgress?: (data: BatchProgress) => void
  onComplete?: (data: BatchImportResult) => void
  /** One file is done (imported, skipped or failed); an imported case is visible now. */
  onFileComplete?: (data: BatchFileComplete) => void
  /**
   * The cohort summary is out of date (`is_stale: true`, possibly with rebuild
   * progress), then current again. Not part of a batch whose worker keeps the
   * summary exact after every file: fires as soon as the worker gives that up
   * (see `summary-stale` in import-worker.ts) or when its upkeep failed.
   */
  onCohortStale?: EmitCohortStale
}

// Track current batch import for cancellation
let workerClient: ImportWorkerClient | null = null

// ZIP extraction utilities (adm-zip work runs in a worker thread)
interface ActiveZipExtraction {
  manager: TempDirectoryManager
  enrolledPaths: string[]
  revokeEnrollment?: (filePath: string) => void
}
const zipExtractions = new Map<string, ActiveZipExtraction>()
const orphanedZipExtractions = new Set<string>()
const MAX_ACTIVE_ZIP_EXTRACTIONS = 4

/**
 * Check which files have duplicate case names in the database.
 */
export async function checkDuplicateFiles(
  getDb: () => DatabaseService,
  filePaths: string[],
  stripText?: string
): Promise<{
  files: Array<{ filePath: string; fileName: string; caseName: string; isDuplicate: boolean }>
  duplicateCount: number
}> {
  try {
    const db = getDb()
    const result = await readDb(db, 'cases:duplicates', filePaths, stripText)

    return {
      files: result.files.map((f) => ({
        filePath: f.filePath,
        fileName: f.fileName,
        caseName: f.caseName,
        isDuplicate: f.isDuplicate
      })),
      duplicateCount: result.duplicateCount
    }
  } catch (error) {
    // A DB/lookup failure here is not the same as "no duplicates found" — let
    // it propagate so wrapHandler structures it and the caller sees an error
    // instead of a falsely-empty duplicate check.
    mainLogger.error(`checkDuplicates error: ${errorForLog(error)}`, 'import')
    throw error
  }
}

/** Result payload returned by {@link startBatchImport}. */
export interface BatchImportResult {
  succeeded: number
  failed: number
  skipped: number
  cancelled: boolean
  details: Array<
    ImportDataReport & {
      filePath: string
      fileName: string
      status: string
      caseName?: string
      variantCount?: number
      error?: string
    }
  >
}

/** Params tracked on the `import_batch` job (see {@link JobRunner}). */
interface BatchImportParams {
  files: FileImportRequest[]
}

/**
 * Start batch import with a pre-determined duplicate strategy.
 * Delegates to import worker thread.
 *
 * The actual worker run is enqueued on the shared {@link jobRunner} under the
 * `import_batch` kind, which enforces single-flight (message "A batch import is
 * already in progress") and routes cancellation to {@link ImportWorkerClient.cancel}.
 *
 * The cohort is not flagged stale for the batch: the worker merges each file
 * into the cohort summary before it reports the file done.
 */
export async function startBatchImport(
  getDb: () => DatabaseService,
  filePaths: string[],
  duplicateStrategy: DuplicateChoice,
  stripText: string | undefined,
  callbacks: BatchImportCallbacks,
  fallbackGenomeBuild?: string,
  { fieldProfile, samples }: BatchImportStartOptions = {}
): Promise<BatchImportResult> {
  const entries = expandSampleChoices(
    filePaths.map((inputPath) => ({ inputPath, fileName: basename(inputPath) || 'unknown' })),
    samples
  )
  let db: DatabaseService | undefined
  let fileEvents: BatchFileEventReporter | undefined
  const stale = createCohortStaleAnnouncer(callbacks.onCohortStale)
  try {
    db = getDb()

    // Build FileImportRequest array with duplicate info
    const wholeFiles = entries.flatMap((e) => (e.sample === undefined ? [e.inputPath] : []))
    const duplicates = await readDb(db, 'cases:duplicates', wholeFiles, stripText)
    const checked = new Map(duplicates.files.map((file) => [file.filePath, file]))
    const existing = await readDb(
      db,
      'cases:existingNames',
      entries.flatMap(({ caseName }) => (caseName === undefined ? [] : [caseName]))
    )
    const files = entries.map(({ inputPath, fileName, sample, caseName }): FileImportRequest => {
      const target =
        caseName === undefined
          ? checked.get(inputPath)!
          : { caseName, isDuplicate: existing.has(caseName) }
      return {
        filePath: inputPath,
        caseName: target.caseName,
        isDuplicate: target.isDuplicate,
        duplicateStrategy,
        fallbackGenomeBuild,
        fieldProfile,
        ...(sample === undefined ? {} : { displayName: fileName, vcfSelectedSamples: [sample] })
      }
    })

    const database = db
    const events = new BatchFileEventReporter(files, (event) => {
      // An imported file changed the summary the cohort filter metadata is
      // cached from; drop it before the renderer is told to refresh.
      if (event.status === 'success') invalidateCohortReadCaches(database)
      callbacks.onFileComplete?.(event)
    })
    fileEvents = events
    const handle = jobRunner.enqueue<BatchImportParams, BatchImportResult>(
      'import_batch',
      { files },
      async (ctx, p) => {
        const client = new ImportWorkerClient()
        workerClient = client
        ctx.registerCancel(() => client.cancel())
        try {
          return await runBatchWorker(database, p.files, callbacks, client, stale, events)
        } finally {
          if (workerClient === client) workerClient = null
        }
      }
    )
    return await handle.result
  } catch (error) {
    mainLogger.error(`batch-import:start error: ${errorForLog(error)}`, 'import')
    // A worker that died mid-batch may have left the summary behind.
    if (db !== undefined) {
      await settleCohortSummaryAfterImport(db, callbacks.onCohortStale, undefined, stale)
    }
    // Files done before the worker died stay imported: only the others failed.
    const details = entries.map(({ inputPath, fileName }, index) => ({
      filePath: inputPath,
      fileName,
      ...(fileEvents?.outcomes[index] ?? {
        status: 'failed' as const,
        error: formatBatchImportError(error)
      })
    }))
    const count = (status: string): number => details.filter((d) => d.status === status).length
    return {
      succeeded: count('success'),
      failed: count('failed'),
      skipped: count('skipped'),
      cancelled: false,
      details
    }
  }
}

function formatBatchImportError(error: unknown): string {
  return formatErrorMessage(error, 'Unknown error')
}

/**
 * Run the import worker for a prepared batch and resolve to the aggregated
 * result, reporting every imported, skipped and failed file on the way.
 */
function runBatchWorker(
  db: DatabaseService,
  files: FileImportRequest[],
  callbacks: BatchImportCallbacks,
  client: ImportWorkerClient,
  stale: CohortStaleAnnouncer,
  fileEvents: BatchFileEventReporter
): Promise<BatchImportResult> {
  return new Promise((resolve, reject) => {
    client.start({
      files,
      dbPath: db.getPath(),
      encryptionKey: db.getEncryptionKey(),
      throttleMs: API_CONFIG.PROGRESS_THROTTLE_MS,
      onProgress: (msg) => {
        fileEvents.reached(msg.fileIndex)
        const progress: BatchProgress = {
          currentIndex: msg.fileIndex,
          totalFiles: msg.totalFiles,
          currentFileName: msg.fileName,
          overallPercent: msg.overallPercent,
          fileProgress: {
            phase: msg.phase,
            count: msg.variantCount,
            elapsed: 0,
            skipped: msg.skipped
          }
        }
        callbacks.onProgress?.(progress)
      },
      onFileComplete: (msg) => {
        fileEvents.imported(msg)
      },
      // From here on a refreshed cohort view lacks the files still to come.
      onSummaryStale: () => stale.announce(),
      onComplete: (msg) => {
        // Internal variant frequency counts and the cohort summary are
        // maintained inside the import worker (per case, on the worker's
        // write connection).
        fileEvents.finish(msg.results)

        // Send final progress
        callbacks.onProgress?.({
          currentIndex: msg.results.details.length,
          totalFiles: msg.results.details.length,
          currentFileName: '',
          overallPercent: 100
        })

        // Build a plain-data result object. Use JSON round-trip to
        // guarantee structured-clone compatibility.
        const batchResult = JSON.parse(
          JSON.stringify({
            succeeded: msg.results.succeeded,
            failed: msg.results.failed,
            skipped: msg.results.skipped,
            cancelled: msg.results.cancelled,
            details: msg.results.details.map((d) => ({
              filePath: d.filePath,
              fileName: d.fileName,
              status: d.status,
              caseName: d.caseName,
              variantCount: d.variantCount,
              error: d.error,
              ...importDataReport(d)
            }))
          })
        )

        // Normally a no-op beyond dropping cached metadata. If the worker's
        // summary upkeep fell back and left the summary stale, the renderer
        // learns it here and the batch ends once the rebuild has run.
        void settleCohortSummaryAfterImport(db, callbacks.onCohortStale, undefined, stale).finally(
          () => {
            // Notify renderer globally that import completed
            callbacks.onComplete?.(batchResult)
            resolve(batchResult)
          }
        )
      },
      onError: (msg) => {
        if (msg.fileIndex === -1) {
          // Fatal error
          reject(new Error(msg.error))
        } else {
          fileEvents.failed(msg.fileIndex, msg.error)
        }
      }
    })
  })
}

/**
 * Cancel the current batch import.
 */
export function cancelBatchImport(): void {
  if (workerClient !== null) {
    workerClient.cancel()
  }
}

/**
 * Inspect a ZIP archive picked for import: is any entry encrypted?
 *
 * Shared by desktop `batch-import:selectZip` and the web upload flow. Do not
 * derive this from `testZipPassword(path, '')`: that returns
 * `success: false` for an archive with no encrypted entry at all, which made
 * the web client report every plain ZIP as password-protected (P-08).
 */
export async function inspectZip(zipPath: string): Promise<{ isEncrypted: boolean }> {
  return { isEncrypted: await isZipEncryptedOffThread(zipPath) }
}

/**
 * Test a ZIP file password.
 *
 * `ZipExtractor.testPassword` already distinguishes a genuine wrong-password
 * outcome (returns `false`) from an unopenable/corrupt archive (throws). Do
 * not re-collapse that distinction here: a corrupt archive must propagate as
 * an error, not be reported as "incorrect password".
 */
export async function testZipPassword(
  zipPath: string,
  password: string
): Promise<{ success: boolean }> {
  try {
    const success = await testZipPasswordOffThread(zipPath, password)
    return { success }
  } catch (error) {
    mainLogger.error(`batch-import:testZipPassword error: ${errorForLog(error)}`, 'import')
    throw error
  }
}

/**
 * Extract files from a ZIP archive.
 */
export async function extractZip(
  zipPath: string,
  password?: string,
  onExtractedFile?: (filePath: string) => Promise<void>,
  onRemoveExtractedFile?: (filePath: string) => void
): Promise<ZipExtraction> {
  const manager = new TempDirectoryManager()
  const extractionId = randomUUID()
  try {
    retryOrphanedZipCleanups()
    if (zipExtractions.size >= MAX_ACTIVE_ZIP_EXTRACTIONS) {
      throw new ConflictError(
        'Too many active ZIP extractions; clean up an existing extraction first'
      )
    }
    const targetDir = manager.create()
    const extraction: ActiveZipExtraction = { manager, enrolledPaths: [] }
    zipExtractions.set(extractionId, extraction)

    const result = await extractZipOffThread(zipPath, targetDir, password)

    // Partial extraction is not a safe success state: the renderer cannot
    // know whether a missing case is optional, corrupt, or failed to write.
    // Fail the whole archive on any candidate error; the catch below removes
    // the temporary directory so already-written files cannot be imported.
    if (result.errors.length > 0) {
      throw new ImportFileError(
        `ZIP extraction failed for ${result.errors.length} candidate ` +
          `entr${result.errors.length === 1 ? 'y' : 'ies'}: ${result.errors.join('; ')}`
      )
    }

    if (onExtractedFile !== undefined) {
      extraction.revokeEnrollment = onRemoveExtractedFile
      for (const extractedFile of result.extractedFiles) {
        extraction.enrolledPaths.push(extractedFile)
        await onExtractedFile(extractedFile)
      }
    }

    return JSON.parse(
      JSON.stringify({
        files: result.extractedFiles,
        errors: result.errors,
        ignored: result.ignored,
        extractionId
      })
    )
  } catch (error) {
    // A genuinely empty/all-benign extraction is reported by ZipExtractor.extract
    // as a normal resolved result ({ extractedFiles: [], errors: [] }) — it
    // never reaches this catch. Anything that lands here (unreadable/corrupt
    // archive, fs failure, or the all-entries-failed case thrown above) is an
    // infrastructure fault and must not be reshaped into a fake-success
    // zero-file result.
    mainLogger.error(`batch-import:extractZip error: ${errorForLog(error)}`, 'import')
    try {
      cleanupZipTemp(extractionId)
    } catch (cleanupError) {
      orphanedZipExtractions.add(extractionId)
      const cleanupMessage = formatErrorMessage(cleanupError, 'cleanup failed')
      const message = `${formatErrorMessage(error, 'ZIP extraction failed')}; temporary-file cleanup also failed: ${cleanupMessage}`
      // Entry names in a message for the user stay out of the logs only while its type says so.
      if (error instanceof AppError) {
        throw Object.assign(new ImportFileError(message), { cause: cleanupError })
      }
      throw new Error(message, { cause: cleanupError })
    }
    throw error
  }
}

/**
 * Clean up temporary ZIP extraction directory.
 */
export function cleanupZipTemp(extractionId: string): void {
  const extraction = zipExtractions.get(extractionId)
  if (extraction === undefined) return

  revokeExtractedPaths(extraction)
  try {
    extraction.manager.cleanup()
  } catch (error) {
    orphanedZipExtractions.add(extractionId)
    throw error
  }
  zipExtractions.delete(extractionId)
  orphanedZipExtractions.delete(extractionId)
}

/**
 * Remove every ZIP extraction still held (quit time, #562). A failed removal is
 * logged and the rest still run; the startup sweep catches what remains.
 */
export function cleanupAllZipExtractions(): void {
  for (const extractionId of [...zipExtractions.keys()]) {
    try {
      cleanupZipTemp(extractionId)
    } catch (error) {
      mainLogger.error(
        `Failed to remove ZIP extraction ${extractionId}: ${formatErrorMessage(error, 'cleanup failed')}`,
        'import'
      )
    }
  }
}

function retryOrphanedZipCleanups(): void {
  for (const extractionId of [...orphanedZipExtractions]) {
    cleanupZipTemp(extractionId)
  }
}

function revokeExtractedPaths(extraction: ActiveZipExtraction): void {
  if (extraction.revokeEnrollment !== undefined) {
    for (const filePath of extraction.enrolledPaths) {
      extraction.revokeEnrollment(filePath)
    }
  }
  extraction.enrolledPaths = []
  extraction.revokeEnrollment = undefined
}
