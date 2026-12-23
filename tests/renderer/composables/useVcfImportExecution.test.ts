/** A VCF import of several samples that is cancelled from outside the wizard. */
import { ref } from 'vue'
import { describe, expect, it, vi } from 'vitest'

import { useVcfImportExecution } from '../../../src/renderer/src/composables/useVcfImportExecution'
import { DATABASE_CONFIG } from '../../../src/shared/config'
import type { BatchResult, WindowAPI } from '../../../src/shared/types/api'

function runWith(
  answers: object[],
  isCancellationRequested: () => boolean = () => false
): {
  start: ReturnType<typeof vi.fn>
  summary: { value: BatchResult }
  importComplete: ReturnType<typeof vi.fn>
  onImported: ReturnType<typeof vi.fn>
  onStopped: ReturnType<typeof vi.fn>
  reset: ReturnType<typeof vi.fn>
  run: () => Promise<void>
} {
  const start = vi.fn()
  for (const answer of answers) {
    if (answer instanceof Error) start.mockRejectedValueOnce(answer)
    else start.mockResolvedValueOnce(answer)
  }
  const importComplete = vi.fn()
  const onImported = vi.fn()
  const onStopped = vi.fn()
  const reset = vi.fn()
  const summary = ref<BatchResult>({
    succeeded: 0,
    failed: 0,
    skipped: 0,
    cancelled: false,
    details: []
  })
  const { startVcfImport } = useVcfImportExecution({
    api: { import: { start } } as unknown as WindowAPI,
    importStore: {
      isActive: false,
      dialogOpen: false,
      startImport: vi.fn(),
      importComplete,
      importError: vi.fn(),
      reset
    },
    state: {
      filePath: ref('/data/family.vcf'),
      selectedSamples: ref(['S1', 'S2', 'S3']),
      genomeBuild: ref(null),
      caseNames: ref(new Map()),
      fieldProfile: ref({} as never),
      step: ref(2),
      totalFiles: ref(0),
      currentIndex: ref(0),
      overallPercent: ref(0),
      variantCount: ref(0),
      currentFileName: ref(''),
      cancelError: ref(''),
      summary
    },
    authority: {
      begin: () => 1,
      isTerminal: () => false,
      isCancellationRequested
    },
    onImported,
    onStopped
  })
  return { start, summary, importComplete, onImported, onStopped, reset, run: startVcfImport }
}

const outcomes = (summary: BatchResult): Record<string, string> =>
  Object.fromEntries(summary.details.map(({ fileName, status }) => [fileName, status]))

describe('useVcfImportExecution', () => {
  it.each([
    ['stops the running sample', { caseId: 0, variantCount: 0 }, 'cancelled', 1],
    ['comes too late for the running sample', { caseId: 8, variantCount: 5 }, 'success', 2]
  ])('a cancel in the wizard that %s keeps what was imported', async (_, second, s2, cases) => {
    const calls: { start?: ReturnType<typeof vi.fn> } = {}
    const { start, summary, onImported, run } = runWith(
      [{ caseId: 7, variantCount: 12 }, second],
      () => (calls.start?.mock.calls.length ?? 0) >= 2
    )
    calls.start = start
    await run()

    expect(start).toHaveBeenCalledTimes(2)
    expect(summary.value).toMatchObject({ cancelled: true, succeeded: cases, failed: 0 })
    expect(outcomes(summary.value)).toEqual({ S1: 'success', S2: s2, S3: 'cancelled' })
    expect(onImported).toHaveBeenCalledWith(cases)
  })

  it('starts no further sample when the server says the cancel came too late', async () => {
    const { start, summary, run } = runWith([{ caseId: 7, variantCount: 12, cancelled: true }])
    await run()

    expect(start).toHaveBeenCalledTimes(1)
    expect(outcomes(summary.value)).toEqual({ S1: 'success', S2: 'cancelled', S3: 'cancelled' })
  })

  it('reports an import cancelled elsewhere as cancelled and starts no further sample', async () => {
    // Background tasks, an admin or a shutdown: the answer is a result without a case.
    const { start, summary, importComplete, onImported, run } = runWith([
      { caseId: 7, variantCount: 12 },
      { caseId: 0, variantCount: 0 },
      { caseId: 8, variantCount: 5 }
    ])
    await run()

    expect(start).toHaveBeenCalledTimes(2)
    expect(summary.value).toMatchObject({ cancelled: true, succeeded: 1, failed: 0 })
    expect(outcomes(summary.value)).toEqual({ S1: 'success', S2: 'cancelled', S3: 'cancelled' })
    expect(importComplete).toHaveBeenCalledWith(expect.objectContaining({ cancelled: true }))
    // The first sample is a case now: the case list has to show it.
    expect(onImported).toHaveBeenCalledWith(1)
  })

  it('imports nothing into another database, and says what is missing', async () => {
    const { start, importComplete, onStopped, reset, run } = runWith([
      { caseId: 7, variantCount: 12 },
      new Error(DATABASE_CONFIG.MESSAGES.OTHER_SHOWN),
      { caseId: 8, variantCount: 5 }
    ])
    await run()

    expect(start).toHaveBeenCalledTimes(2)
    expect(onStopped).toHaveBeenCalledExactlyOnceWith(['S2', 'S3'])
    expect(importComplete).not.toHaveBeenCalled()
    expect(reset).toHaveBeenCalledOnce()
  })

  it('counts a sample without variants as imported', async () => {
    const { summary, run } = runWith([
      { caseId: 1, variantCount: 0 },
      { caseId: 2, variantCount: 3 },
      { caseId: 3, variantCount: 3 }
    ])
    await run()
    expect(summary.value).toMatchObject({ cancelled: false, succeeded: 3 })
  })
})
