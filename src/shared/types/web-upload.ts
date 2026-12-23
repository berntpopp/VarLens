/** `skipped`: the server refused this one file; the rest of the selection still uploads. */
export type WebUploadStatus = 'started' | 'progress' | 'complete' | 'error' | 'skipped' | 'aborted'

/** One status report of the web upload client (`src/web/client/uploads.ts`). */
export interface WebUploadReport {
  status: WebUploadStatus
  fileName: string
  fileIndex: number
  totalFiles: number
  loadedBytes: number
  totalBytes: number | null
  percent: number | null
  message?: string
}
