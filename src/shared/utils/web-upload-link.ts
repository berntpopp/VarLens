/**
 * The typed link between the web upload client (`src/web/client/uploads.ts`)
 * and the renderer's `importStatusStore`, which must not import each other.
 * Each side registers itself; on desktop there is no client, and every call
 * is a no-op.
 */
import type { WebUploadReport } from '../types/web-upload'

/** What the upload client does on request. */
export interface WebUploadClient {
  /** Abort the running upload. */
  cancel: () => void
  /** Delete staged uploads no import will use. */
  discard: (refs: readonly string[]) => void
}

let client: WebUploadClient | null = null
let onReport: ((report: WebUploadReport) => void) | null = null

export const webUploadLink = {
  /** Called by the upload client when it is loaded. */
  connectClient(uploadClient: WebUploadClient): void {
    client = uploadClient
  },
  /** Called by the import status store when it is created; the latest one listens. */
  listen(listener: (report: WebUploadReport) => void): void {
    onReport = listener
  },
  report(report: WebUploadReport): void {
    onReport?.(report)
  },
  cancel(): void {
    client?.cancel()
  },
  discard(refs: readonly string[]): void {
    client?.discard(refs)
  }
}
