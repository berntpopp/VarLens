/** What a running or finished batch import means for the import status store. */
import type { BatchFileDetail, BatchProgressEvent, BatchResult } from '../../../../shared/types/api'

export const emptyBatchResult = (): BatchResult => ({
  succeeded: 0,
  failed: 0,
  skipped: 0,
  cancelled: false,
  details: []
})

/** The result with a case name for every file; failed files only have a file name. */
export function withCaseNames<T extends BatchResult>(
  result: T
): T & { details: (BatchFileDetail & { caseName: string })[] } {
  return {
    ...result,
    details: result.details.map((d) => ({ ...d, caseName: d.caseName ?? d.fileName }))
  }
}

export const batchStoreProgress = (progress: BatchProgressEvent) => ({
  fileIndex: progress.currentIndex,
  totalFiles: progress.totalFiles,
  fileName: progress.currentFileName,
  overallPercent: progress.overallPercent,
  phase: progress.fileProgress?.phase ?? 'inserting',
  skipped: 0,
  variantCount: progress.fileProgress?.count ?? 0
})
