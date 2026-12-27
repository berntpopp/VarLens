import { expect, it, vi } from 'vitest'

import type { DatabaseService } from '../../../../src/main/database/DatabaseService'
import { appendFilesInWorker } from '../../../../src/main/ipc/handlers/import-logic-append'
import type { ImportWorkerCallbacks } from '../../../../src/main/workers/import-worker-client'

// The worker ends every session with a "finalizing" progress message whose
// fileIndex is the file count. Passing it on threw in the main process: a
// multi-file import showed an "Unexpected Error" dialog and waited behind it.
it('reports progress for its own files only, not for the end of the worker session', async () => {
  const onProgress = vi.fn()
  const start = (callbacks: ImportWorkerCallbacks): void => {
    const progress = (fileIndex: number, phase: string, variantCount: number): void =>
      callbacks.onProgress({
        type: 'progress',
        fileIndex,
        totalFiles: 1,
        fileName: '',
        overallPercent: 99,
        phase,
        variantCount,
        skipped: 0
      })
    progress(0, 'inserting', 7)
    progress(1, 'finalizing', 0)
    callbacks.onComplete({
      type: 'complete',
      results: { succeeded: 1, failed: 0, skipped: 0, cancelled: false, details: [] }
    })
  }

  await appendFilesInWorker({
    db: { getPath: () => 'x.db', getEncryptionKey: () => undefined } as unknown as DatabaseService,
    caseId: 1,
    filePaths: ['b.vcf'],
    onProgress,
    createWorkerClient: () => ({ start, cancel: vi.fn() }) as never
  })

  expect(onProgress.mock.calls).toEqual([[0, 7, 0]])
})
