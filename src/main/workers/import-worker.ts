import { resetImportDataReport, takeImportDataReport } from '../import/import-data-report'
import { emptyReplacementError, noteRowSkipped, takeImportWarnings } from '../import/import-outcome'
import { parentPort, workerData } from 'worker_threads'
import type { Database as DatabaseType } from 'better-sqlite3-multiple-ciphers'
import { basename } from 'node:path'

import type { ImportDataReport } from '../../shared/types/import'
import type {
  FileImportRequest,
  WorkerMessage,
  MainMessage
} from '../../shared/types/import-worker'
import { DATABASE_CONFIG } from '../../shared/config'
import { replacementCaseName } from '../../shared/utils/case-name'
import { detectFormat } from '../import/format-detection'
import { abandonSources, isAbandoned, resetSources, sourceStats } from '../import/source-file'
import { loadImportFilters } from '../import/vcf/import-filters'
import { parseVcfHeader } from '../import/vcf/vcf-header-parser'
import { resolveImportGenomeBuild } from '../import/vcf/resolve-genome-build'
import { resolveVcfSelectedSampleColumn } from '../import/vcf/vcf-line-parser'
import { resolveBatchSize } from '../import/bounded-batcher'
import { clearImportSession, type ImportSummarySession } from '../database/cohort-summary-case-add'
import { SET_IMPORT_SESSION_OPEN_SQL } from '../database/cohort-summary-case-add-sql'
import { checkpointBetweenFiles, checkpointWal, openWorkerDatabase, restoreFts } from './worker-db'
import { runWithWriteLock } from './write-lock'
import { startImportSession } from './import-session-start'
import {
  finalizeInterruptedImportFts,
  postTerminalMessageAfterCleanup,
  type ImportFtsFinalizationState
} from './import-finalization'
import { RECREATE_INDEXES, sessionIndexesMissing } from './import-index-sql'
import { prepareStatements } from './import-pipeline'
import { appendFileToCase, streamFileIntoCase } from './import-append'
import { FieldProfileResolver } from '../../shared/utils/import-field-profile'
import { ftsTriggersComplete } from '../database/fts-trigger-management'
import { ImportSkipTracker } from './import-skip-tracker'
import { classifyWorkerError } from '../storage/import-worker-errors'

export interface ImportWorkerPort {
  postMessage: (message: WorkerMessage) => void
}

/** How long the last checkpoint of a cancelled import waits for readers and writers. */
const CANCELLED_CHECKPOINT_WAIT_MS = 500

let cancelled = false
// Resolved on the main thread (Electron's `app` is absent here), as for db-worker.
const geneRefDbPath = (workerData as { geneRefDbPath?: string } | null)?.geneRefDbPath

export async function runImportSession(
  msg: Extract<MainMessage, { type: 'start' }>,
  port: ImportWorkerPort,
  isCancelled: () => boolean = () => cancelled
): Promise<void> {
  let db: DatabaseType | null = null
  let terminalMessage: WorkerMessage | undefined
  let sessionStarted = false
  const ftsFinalizationState: ImportFtsFinalizationState = {
    ftsTriggersDropped: false,
    ftsRebuilt: false
  }

  try {
    // Reject a bad batch size before the database is opened or touched.
    const batchSize = resolveBatchSize(msg.batchSize, DATABASE_CONFIG.BATCH_INSERT_SIZE)
    db = openWorkerDatabase(msg.dbPath, msg.encryptionKey)

    // Opened below, once the leftovers of a dead worker are gone.
    const summaryRef: { session?: ImportSummarySession } = {}
    const stmts = prepareStatements(db, () => summaryRef.session?.keepSessionOpen())

    const workerDb = db
    const started = await runWithWriteLock(
      workerDb,
      () =>
        startImportSession(workerDb, {
          fileCount: msg.files.length,
          discardCaseIds: msg.discardCaseIds ?? [],
          deleteCase: (caseId) => void stmts.deleteCase.run(caseId),
          onSummaryStale: () => reportStaleSummary(port)
        }),
      // A recovery run (no files) has nothing to cancel.
      { isCancelled: () => msg.files.length > 0 && isCancelled() }
    )
    if (!started.done) {
      // Cancelled while another job held the write lock: nothing was touched.
      terminalMessage = {
        type: 'complete',
        results: {
          succeeded: 0,
          failed: 0,
          skipped: 0,
          cancelled: true,
          details: msg.files.map(cancelledResult)
        }
      }
      return
    }
    sessionStarted = true
    const { summary, keepIndexes, keepsFtsTriggers } = started.value
    let { ftsWatermark } = started.value
    summaryRef.session = summary
    ftsFinalizationState.ftsTriggersDropped = !keepsFtsTriggers

    /** A step of a file: not run (false) once the user cancelled. */
    const write = async (work: () => void): Promise<boolean> =>
      (await runWithWriteLock(workerDb, work, { isCancelled })).done
    // Tidying up waits for the lock even after a cancel, but only briefly when
    // the next session or start can do it as well (import-recovery.ts): a case
    // never published is hidden. Dropped indexes and triggers must come back.
    let tidyUntil: number | undefined
    const tidy = async (work: () => void): Promise<boolean> => {
      let tried = false // a free lock is used however long the tidying takes
      const giveUp = (): boolean => {
        if (!isCancelled() || !keepIndexes || !keepsFtsTriggers) return false
        tidyUntil ??= Date.now() + DATABASE_CONFIG.BUSY_TIMEOUT_MS
        const isOver = tried && Date.now() >= tidyUntil
        tried = true
        return isOver
      }
      return (await runWithWriteLock(workerDb, work, { isCancelled: giveUp })).done
    }
    /** A step of the session end: the imported cases count, whatever becomes of it. */
    const finishStep = (work: () => void): Promise<boolean> =>
      tidy(work).catch((e: unknown) => {
        console.warn('[import-worker] Failed to finish the import session:', String(e))
        return false
      })

    const totalFiles = msg.files.length
    const importedInBatch = new Set<string>()
    const results: Array<
      ImportDataReport & {
        filePath: string
        fileName: string
        caseName: string
        status: 'success' | 'failed' | 'skipped' | 'cancelled'
        variantCount?: number
        error?: string
        errorCode?: string
        userMessage?: string
      }
    > = []
    let succeeded = 0
    let failed = 0
    let skipped = 0
    let lastProgressTime = 0

    for (let fileIndex = 0; fileIndex < totalFiles; fileIndex++) {
      if (isCancelled()) {
        results.push(...msg.files.slice(fileIndex).map(cancelledResult))
        break
      }

      const file = msg.files[fileIndex]
      resetImportDataReport()
      const fileName = file.displayName ?? basename(file.filePath)
      const startTime = Date.now()
      const skipTracker = new ImportSkipTracker()
      const onProgress = (count: number): void => {
        const now = Date.now()
        if (now - lastProgressTime >= msg.throttleMs) {
          lastProgressTime = now
          const progressMsg: WorkerMessage = {
            type: 'progress',
            fileIndex,
            totalFiles,
            fileName,
            overallPercent: Math.round(((fileIndex + 0.5) / totalFiles) * 100),
            phase: 'inserting',
            variantCount: count,
            skipped: skipTracker.count
          }
          port.postMessage(progressMsg)
        }
      }
      const onSkip = (reason: string): void => {
        noteRowSkipped(reason)
        if (skipTracker.record(reason)) {
          console.warn(`[import-worker] Record skipped in file ${fileIndex + 1}:`, reason)
        }
      }
      const skipCancelled = (): void => void results.push(cancelledResult(file))
      /** Tell the main process the file is in: only then does it count as imported. */
      const reportImported = (caseId: number, variantCount: number): void => {
        checkpointBetweenFiles(workerDb)
        const extra = takeImportDataReport('import-worker', variantCount)
        port.postMessage({
          type: 'file-complete',
          fileIndex,
          result: {
            caseId,
            caseName: file.caseName,
            variantCount,
            skipped: skipTracker.count,
            skipReasons: skipTracker.reasons,
            ...extra,
            elapsed: Date.now() - startTime
          }
        })
        results.push({
          filePath: file.filePath,
          fileName,
          caseName: file.caseName,
          status: 'success',
          variantCount,
          ...extra
        })
        succeeded++
      }

      try {
        if (file.appendToCaseId !== undefined) {
          // Multi-file case: rows go into the published case (import-append.ts).
          // Named as a replacement: after a crash the client runs a recovery
          // session (FTS, indexes) that must not delete the published case.
          port.postMessage({
            type: 'case-started',
            fileIndex,
            caseId: file.appendToCaseId,
            replacement: true
          })
          const added = await appendFileToCase({
            db: workerDb,
            summary,
            file,
            caseId: file.appendToCaseId,
            batchSize,
            stmts,
            isCancelled,
            onProgress,
            onSkip,
            geneRefDbPath
          })
          if (added === null) skipCancelled()
          else reportImported(file.appendToCaseId, added)
          continue
        }
        // Validate file existence and accessibility before touching database or deleting existing case (F02)
        const fileStat = await sourceStats(file.filePath)
        if (!fileStat.isFile()) {
          throw new Error(`File is not a regular file: ${file.filePath}`)
        }
        const fileSize = fileStat.size
        // Before any case is created or replaced: an unreadable BED file fails the file.
        const vcfFilters = await loadImportFilters(file.vcfFilters)

        // Handle duplicates (database + in-batch)
        const existing = stmts.getCaseByName.get(file.caseName) as { id: number } | undefined
        const isInBatchDuplicate = importedInBatch.has(file.caseName)

        if (existing || file.isDuplicate || isInBatchDuplicate) {
          if (file.duplicateStrategy === 'skip') {
            results.push({
              filePath: file.filePath,
              fileName,
              caseName: file.caseName,
              status: 'skipped',
              error: 'Duplicate case name'
            })
            skipped++
            continue
          } else if (existing) {
            // Fail fast on what the head of the file shows. The old case stays
            // until its replacement is published (#493).
            if ((await detectFormat(file.filePath)).format === 'vcf') {
              const { header } = await parseVcfHeader(file.filePath)
              resolveVcfSelectedSampleColumn(header.samples, file.vcfSelectedSamples?.[0])
            }
          }
        }

        const formatInfo = await detectFormat(file.filePath, file.vcfSelectedSamples?.[0])
        // Before any case is created: a file without a usable build fails here.
        const genomeBuild = await resolveImportGenomeBuild({
          filePath: file.filePath,
          isVcf: formatInfo.format === 'vcf',
          explicit: file.vcfGenomeBuild,
          fallback: file.fallbackGenomeBuild
        })
        // Create case record
        const caseResult = await runWithWriteLock(
          workerDb,
          () =>
            stmts.insertCase.run(
              // cases.name is UNIQUE: a replacement is filled under a temporary name.
              existing ? replacementCaseName(file.caseName, existing.id) : file.caseName,
              file.filePath,
              fileSize,
              Date.now(),
              genomeBuild
            ),
          { isCancelled }
        )
        if (!caseResult.done) {
          skipCancelled()
          continue
        }
        const caseId = Number(caseResult.value.lastInsertRowid)
        port.postMessage({
          type: 'case-started',
          fileIndex,
          caseId,
          ...(existing ? { replacement: true } : {})
        })

        let variantCount = 0
        // What the case has contributed outside its own rows so far: nothing
        // until it is published, then its part of the cohort summary.
        let published = false

        try {
          // Emit parsing phase progress
          sendProgress(
            port,
            fileIndex,
            totalFiles,
            fileName,
            Math.round((fileIndex / totalFiles) * 100),
            'parsing',
            0,
            0
          )

          const fields = new FieldProfileResolver(file.fieldProfile)
          variantCount = await streamFileIntoCase({
            file,
            formatInfo,
            caseId,
            batchSize,
            stmts,
            isCancelled,
            onProgress,
            onSkip,
            vcfFilters,
            fields,
            geneRefDbPath
          })

          // A file that yields nothing (wrong sample, no genotypes, header only)
          // is no replacement: the catch below drops the empty case instead.
          if (existing && variantCount === 0 && !isCancelled())
            throw emptyReplacementError(file.caseName, takeImportWarnings(0))

          // The file's rows are committed: publish the case before anyone is
          // told the file is done. ONE transaction: its cohort-summary state
          // (merged, or flagged stale) and the flip from 'provisional' to
          // 'ready'. Crash recovery deletes a provisional case without touching
          // the summary, so a provisional case must have contributed nothing.
          const isPublished = await write(() => {
            stmts.finishBulkInsert(caseId, variantCount)
            try {
              const source = basename(file.filePath)
              stmts.insertDataInfo.run(caseId, source, formatInfo.format, fields.dictionary())
            } catch (e) {
              console.warn(
                '[import-worker] Failed to insert data_info provenance:',
                e instanceof Error ? e.message : String(e)
              )
            }
            if (existing) {
              // In the publishing transaction: the old case goes, with its
              // summary contribution, only if the new one arrives.
              // Indexed rows go without their triggers: rebuild at the end.
              ftsWatermark = null
              summary.replaceCase(existing.id, () => stmts.deleteCase.run(existing.id))
              workerDb.prepare('UPDATE cases SET name = ? WHERE id = ?').run(file.caseName, caseId)
            }
            summary.addCase(caseId, totalFiles - fileIndex - 1)
          })
          if (!isPublished) {
            // Cancelled: the case may hold only part of its file. Remove it
            // rather than reporting a truncated case as a successful import.
            await tidy(() => summary.discardCase(() => stmts.deleteCase.run(caseId)))
            skipCancelled()
            continue
          }
          published = true
          reportImported(caseId, variantCount)
          importedInBatch.add(file.caseName)
        } catch (importError) {
          // The published replacement of an overwritten case stays, though its
          // file is reported failed: the case it replaced is already gone (#493).
          if (published && existing) throw importError
          // The case goes, and with it everything it already contributed.
          const deleteCase = (): void => void stmts.deleteCase.run(caseId)
          await tidy(() =>
            published ? summary.replaceCase(caseId, deleteCase) : summary.discardCase(deleteCase)
          )
          throw importError
        }
      } catch (error) {
        if (isAbandoned(error)) {
          skipCancelled()
          continue
        }
        const errorMsg = error instanceof Error ? error.message : String(error)
        const errorStack = error instanceof Error ? error.stack : undefined

        const { code: errorCode, userMessage } = classifyWorkerError(error)
        results.push({
          filePath: file.filePath,
          fileName,
          caseName: file.caseName,
          status: 'failed',
          error: errorMsg,
          ...(errorCode !== undefined ? { errorCode, userMessage } : {})
        })
        failed++

        const workerErrorMsg: WorkerMessage = {
          type: 'error',
          fileIndex,
          error: errorMsg,
          phase: 'import',
          stack: errorStack
        }
        port.postMessage(workerErrorMsg)
      }
    }

    // Indexes first: rebuildFts runs the global ANALYZE, and sqlite_stat1 only
    // gets rows for indexes that exist at that moment.
    sendProgress(port, totalFiles, totalFiles, '', 99, 'finalizing', 0, 0)
    await finishStep(() => recreateSessionIndexes(workerDb))
    checkpointWal(db)
    let ftsRebuilt = false
    const ftsStepDone = await finishStep(() => {
      if (keepsFtsTriggers && ftsTriggersComplete(workerDb)) {
        try {
          workerDb.exec('ANALYZE')
        } catch (e) {
          console.warn('[import-worker] Failed to ANALYZE:', String(e))
        }
        ftsRebuilt = true
      } else {
        ftsRebuilt = restoreFts(workerDb, ftsWatermark)
      }
    })
    checkpointWal(db)
    ftsFinalizationState.ftsRebuilt = ftsStepDone && ftsRebuilt
    await finishStep(() => {
      summary.finish(false)
      if (ftsFinalizationState.ftsRebuilt) clearImportSession(workerDb)
      else workerDb.exec(SET_IMPORT_SESSION_OPEN_SQL)
    })

    const completeMsg: WorkerMessage = {
      type: 'complete',
      results: { succeeded, failed, skipped, cancelled: isCancelled(), details: results }
    }
    terminalMessage = completeMsg
  } catch (fatalError) {
    // Index/trigger recreation is repeated unconditionally in the finally block below

    const { code: errorCode, userMessage } = classifyWorkerError(fatalError)
    terminalMessage = {
      type: 'error',
      fileIndex: -1,
      error: fatalError instanceof Error ? fatalError.message : String(fatalError),
      phase: 'fatal',
      stack: fatalError instanceof Error ? fatalError.stack : undefined,
      ...(errorCode !== undefined ? { errorCode, userMessage } : {})
    }
  } finally {
    if (db !== null && sessionStarted)
      await restoreAfterSession(db, ftsFinalizationState, isCancelled())
    postTerminalMessageAfterCleanup(
      terminalMessage,
      () => {
        if (db) {
          try {
            db.pragma('synchronous = NORMAL')
            db.pragma('wal_autocheckpoint = 1000')
            db.pragma('foreign_keys = ON')
          } catch (e) {
            console.warn(
              '[import-worker] Failed to restore pragmas after import:',
              e instanceof Error ? e.message : String(e)
            )
          }
          try {
            db.close()
          } catch (e) {
            console.warn(
              '[import-worker] Failed to close database:',
              e instanceof Error ? e.message : String(e)
            )
          }
        }
      },
      (message) => port.postMessage(message)
    )
  }
}

if (parentPort) {
  const port = parentPort
  port.on('message', async (msg: MainMessage) => {
    if (msg.type === 'cancel') {
      cancelled = true
      abandonSources()
      return
    }

    if (msg.type === 'start') {
      cancelled = false
      resetSources()
      await runImportSession(msg, port, () => cancelled)
    }
  })
}

/**
 * Safety net for an import that failed or was cancelled: what the session
 * dropped comes back. A no-op after an orderly end. Never throws.
 */
async function restoreAfterSession(
  db: DatabaseType,
  state: ImportFtsFinalizationState,
  isCancelled: boolean
): Promise<void> {
  try {
    if (sessionIndexesMissing(db) || (state.ftsTriggersDropped && !state.ftsRebuilt)) {
      await runWithWriteLock(db, () => {
        // Before the FTS finalizer, whose ANALYZE must see the indexes.
        recreateSessionIndexes(db)
        finalizeInterruptedImportFts(db, state)
      })
    }
    if (isCancelled) db.pragma(`busy_timeout = ${CANCELLED_CHECKPOINT_WAIT_MS}`)
    db.pragma('wal_checkpoint(TRUNCATE)')
  } catch (e) {
    console.warn(
      '[import-worker] Failed to restore the database after the import:',
      e instanceof Error ? e.message : String(e)
    )
  }
}

/** Best effort: the flag in the database is what counts. */
function reportStaleSummary(port: ImportWorkerPort): void {
  try {
    port.postMessage({ type: 'summary-stale' })
  } catch (e) {
    console.warn(
      '[import-worker] Failed to report the stale cohort summary:',
      e instanceof Error ? e.message : String(e)
    )
  }
}

function cancelledResult(file: FileImportRequest): {
  filePath: string
  fileName: string
  caseName: string
  status: 'cancelled'
} {
  return {
    filePath: file.filePath,
    fileName: file.displayName ?? basename(file.filePath),
    caseName: file.caseName,
    status: 'cancelled'
  }
}

/** Recreate the indexes dropped for the bulk insert (idempotent, best-effort). */
function recreateSessionIndexes(db: DatabaseType): void {
  try {
    db.exec(RECREATE_INDEXES)
  } catch (e) {
    console.warn('[import-worker] Failed to recreate indexes:', String(e))
  }
}

function sendProgress(
  port: ImportWorkerPort,
  fileIndex: number,
  totalFiles: number,
  fileName: string,
  overallPercent: number,
  phase: string,
  variantCount: number,
  skipped: number
): void {
  port.postMessage({
    type: 'progress',
    fileIndex,
    totalFiles,
    fileName,
    overallPercent,
    phase,
    variantCount,
    skipped
  })
}
