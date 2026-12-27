/**
 * Multi-file SQLite case: files 2..N are appended by the import worker in one
 * session (#551), not on the Electron main thread. The worker appends each
 * file in its own transaction (rows, variant_count, summary flag) and rebuilds
 * the cohort summary once at the session end (workers/import-append.ts).
 */
import type { DatabaseService } from '../../database/DatabaseService'
import type { onDrive } from '../../services/drive/drive-files'
import { onDriveWhileItAnswers } from '../../services/drive/drive-watch'
import { unlessAborted } from '../../utils/unless-aborted'
import { ImportWorkerClient } from '../../workers/import-worker-client'
import { trackDatabaseWorker } from '../../services/jobs/database-activity'
import { importDataReport } from '../../import/unranked-clinvar'
import { API_CONFIG } from '../../../shared/config/api.config'
import type { ImportDataReport } from '../../../shared/types/import'
import type { FileImportRequest } from '../../../shared/types/import-worker'
import type { VcfImportOptions } from './import-logic'

/** Outcome of one appended file; `error` set when it was not appended. */
export interface AppendedFile extends ImportDataReport {
  variantCount: number
  skipped: number
  error?: string
  /** A cancel kept the file from being appended. */
  cancelled?: boolean
}

export interface AppendFilesParams {
  db: DatabaseService
  caseId: number
  filePaths: string[]
  vcfOptions?: VcfImportOptions
  /** Filters as the worker takes them (it loads the BED file itself). */
  filters?: FileImportRequest['vcfFilters']
  /** Rows inserted so far into `filePaths[index]`. */
  onProgress?: (index: number, count: number, skipped: number) => void
  /** The worker flagged the cohort summary stale (it rebuilds before it ends). */
  onSummaryStale?: () => void
  signal?: AbortSignal
  createWorkerClient?: () => ImportWorkerClient
}

const NOT_IMPORTED = 'Not imported'

/**
 * Append every file to the published case in one worker session. Resolves
 * with one outcome per file, in order; each file is committed or rolled back
 * as a whole, also when the worker dies.
 */
export function appendFilesInWorker(p: AppendFilesParams): Promise<AppendedFile[]> {
  const outcomes: AppendedFile[] = p.filePaths.map(() => ({
    variantCount: 0,
    skipped: 0,
    error: NOT_IMPORTED
  }))
  const files: FileImportRequest[] = p.filePaths.map((filePath) => ({
    filePath,
    caseName: '',
    isDuplicate: false,
    duplicateStrategy: 'skip',
    appendToCaseId: p.caseId,
    vcfSelectedSamples:
      p.vcfOptions?.selectedSample != null && p.vcfOptions.selectedSample !== ''
        ? [p.vcfOptions.selectedSample]
        : undefined,
    fieldProfile: p.vcfOptions?.fieldProfile,
    vcfFilters: p.filters
  }))
  const client = (p.createWorkerClient ?? (() => new ImportWorkerClient()))()

  return trackDatabaseWorker(
    'multi-file import append',
    new Promise<AppendedFile[]>((resolve) => {
      const cancel = (): void => client.cancel()
      p.signal?.addEventListener('abort', cancel, { once: true })
      const settle = (): void => p.signal?.removeEventListener('abort', cancel)
      client.start({
        files,
        dbPath: p.db.getPath(),
        encryptionKey: p.db.getEncryptionKey(),
        throttleMs: API_CONFIG.PROGRESS_THROTTLE_MS,
        onProgress: (msg) => {
          // The session's own "finalizing" message has the file count as index.
          if (msg.fileIndex < files.length)
            p.onProgress?.(msg.fileIndex, msg.variantCount, msg.skipped)
        },
        onSummaryStale: () => p.onSummaryStale?.(),
        onFileComplete: (msg) => {
          const { variantCount, skipped } = msg.result
          outcomes[msg.fileIndex] = {
            variantCount,
            skipped: skipped ?? 0,
            ...importDataReport(msg.result)
          }
        },
        onError: (msg) => {
          if (msg.fileIndex >= 0) {
            outcomes[msg.fileIndex] = { variantCount: 0, skipped: 0, error: msg.error }
            return
          }
          // The worker died or failed as a whole: the files it reported are
          // committed, the one in flight was rolled back with the rest.
          settle()
          for (const outcome of outcomes)
            if (outcome.error === NOT_IMPORTED) outcome.error = msg.error
          resolve(outcomes)
        },
        onComplete: (msg) => {
          settle()
          msg.results.details.forEach((detail, index) => {
            if (detail.status === 'cancelled') outcomes[index].cancelled = true
          })
          resolve(outcomes)
        }
      })
    })
  )
}

/**
 * Parse the VCF header of an appended file and return its detected genome
 * build (or null if the header doesn't declare one).
 *
 * Used by the multi-file session to enforce a per-case genome build lock:
 * if a subsequent file declares a different build than the case was created
 * with, the file is refused before any variants are inserted.
 */
export const detectGenomeBuildFromFile = async (
  filePath: string,
  signal?: AbortSignal
): Promise<string | null> => (await readHeader(filePath, signal)).genomeBuild

/** Until the import is cancelled or the drive with the file is lost. */
function readHeader(
  filePath: string,
  signal?: AbortSignal
): ReturnType<typeof onDrive<'vcfHeader'>> {
  const header = onDriveWhileItAnswers('vcfHeader', filePath)
  return signal === undefined ? header : unlessAborted(signal, header)
}

/**
 * The sample every file of one multi-file import is read for: the requested
 * one, else the first sample of the first file. Left to itself each file falls
 * back to its own first column, which need not be the same person.
 */
export async function resolveCaseSample(
  firstFilePath: string | undefined,
  requested: string | undefined,
  signal: AbortSignal
): Promise<string | undefined> {
  if (requested !== undefined && requested !== '') return requested
  if (firstFilePath === undefined) return undefined
  // An unreadable first file fails in the import itself, with its own error.
  const header = await readHeader(firstFilePath, signal).catch(() => undefined)
  return header?.samples[0]
}
