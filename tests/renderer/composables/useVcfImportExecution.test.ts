/** A VCF import of several samples that is cancelled from outside the wizard. */
import { ref } from 'vue'
import { describe, expect, it, vi } from 'vitest'

import { useVcfImportExecution } from '../../../src/renderer/src/composables/useVcfImportExecution'
import type { BatchResult, WindowAPI } from '../../../src/shared/types/api'

function runWith(answers: object[]): {
  start: ReturnType<typeof vi.fn>
  summary: { value: BatchResult }
  importComplete: ReturnType<typeof vi.fn>
  onImported: ReturnType<typeof vi.fn>
  run: () => Promise<void>
} {
  const start = vi.fn()
  answers.forEach((answer) => start.mockResolvedValueOnce(answer))
  const importComplete = vi.fn()
  const onImported = vi.fn()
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
      importError: vi.fn()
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
      isCancellationRequested: () => false,
      completeCancelled: vi.fn()
    },
    onImported
  })
  return { start, summary, importComplete, onImported, run: startVcfImport }
}

describe('useVcfImportExecution', () => {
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
    expect(summary.value.details.map(({ fileName }) => fileName)).toEqual(['S1'])
    expect(importComplete).toHaveBeenCalledWith(expect.objectContaining({ cancelled: true }))
    // The first sample is a case now: the case list has to show it.
    expect(onImported).toHaveBeenCalledWith(1)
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
