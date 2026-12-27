import { describe, expect, it, vi } from 'vitest'

const cleanupState = vi.hoisted(() => ({
  calls: 0,
  failNext: true,
  nextDirectory: 0
}))

vi.mock('../../../src/main/import/zip-worker-client', () => ({
  extractZipOffThread: async (zipPath: string) => {
    if (zipPath === 'broken.zip') throw new Error('archive decode failed')
    if (zipPath === 'partial.zip') {
      return { extractedFiles: [], errors: ['Mustermann_Erika.vcf: write failed'], totalEntries: 1 }
    }
    return { extractedFiles: [], errors: [], totalEntries: 0 }
  },
  testZipPasswordOffThread: async () => false
}))

vi.mock('../../../src/main/import', () => ({
  TempDirectoryManager: class {
    create(): string {
      cleanupState.nextDirectory += 1
      return `/tmp/mock-zip-${cleanupState.nextDirectory}`
    }

    cleanup(): void {
      cleanupState.calls += 1
      if (cleanupState.failNext) {
        cleanupState.failNext = false
        throw new Error('directory is busy')
      }
    }
  }
}))

import { errorForLog, errorStackForLog } from '../../../src/main/ipc/error-for-log'
import { cleanupZipTemp, extractZip } from '../../../src/main/ipc/handlers/batch-import-logic'

describe('batch-import orphaned ZIP cleanup', () => {
  it('retries an unreturned extraction cleanup before accepting another extraction', async () => {
    await expect(extractZip('broken.zip')).rejects.toThrow(/cleanup also failed/)
    expect(cleanupState.calls).toBe(1)

    const next = await extractZip('next.zip')

    expect(cleanupState.calls).toBe(2)
    cleanupZipTemp(next.extractionId)
    expect(cleanupState.calls).toBe(3)
  })

  it('names the entry to the user but not in the log when the cleanup fails too', async () => {
    cleanupState.failNext = true

    const error: unknown = await extractZip('partial.zip').catch((e: unknown) => e)

    expect((error as Error).message).toMatch(/Mustermann_Erika.*cleanup also failed/)
    expect(errorForLog(error)).not.toContain('Mustermann')
    expect(errorStackForLog(error)).not.toContain('Mustermann')
  })
})
