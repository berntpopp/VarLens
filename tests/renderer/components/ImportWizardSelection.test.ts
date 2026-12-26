/**
 * Import wizard: Back, then another source. Nothing chosen for the first
 * selection may reach the import of the second, whatever the two kinds are.
 */
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isRef } from 'vue'

import type { ImportSourceMode } from '../../../src/renderer/src/components/import/ImportSourceSelector.vue'
import BatchReviewPhase from '../../../src/renderer/src/components/batch-import/BatchReviewPhase.vue'
import ImportSourceSelector from '../../../src/renderer/src/components/import/ImportSourceSelector.vue'
import ImportWizard from '../../../src/renderer/src/components/import/ImportWizard.vue'
import type { ImportWizardState } from '../../../src/renderer/src/composables/useImportWizardState'
import { useDatabaseStore } from '../../../src/renderer/src/stores/databaseStore'
import { IMPORT_MESSAGES } from '../../../src/shared/config/import.config'
import { createMockApi, type MockApi } from '../../utils/mock-api'

const vuetify = createVuetify({ components, directives })

describe('ImportWizard after Back and another selection', () => {
  let api: MockApi
  let wrapper: VueWrapper

  beforeEach(() => {
    setActivePinia(createPinia())
    api = createMockApi()
    window.api = api as never
    api.import.selectFile = vi.fn().mockResolvedValue('/old.vcf')
    api.import.vcfPreview = vi.fn().mockResolvedValue({
      fileformat: 'VCFv4.2',
      samples: ['OLD'],
      variantCountEstimate: 1,
      annotationType: 'none',
      detectedGenomeBuild: 'GRCh38',
      buildDetection: {
        suggested: 'GRCh38',
        confidence: 'definitive',
        evidence: [
          { kind: 'contig-lengths', build: 'GRCh38', detail: 'chr1', strength: 'definitive' }
        ],
        excluded: []
      },
      infoFields: [],
      annotationFields: []
    })
    api.batchImport.selectFiles = vi.fn().mockResolvedValue(['/a.vcf', '/b.vcf'])
    api.batchImport.selectFolder = vi.fn().mockResolvedValue(['/folder/c.vcf', '/folder/d.vcf'])
    api.batchImport.selectZip = vi
      .fn()
      .mockResolvedValue({ filePath: '/cases.zip', isEncrypted: false })
    api.batchImport.extractZip = vi.fn().mockResolvedValue({
      files: ['/zip/e.vcf', '/zip/f.vcf'],
      errors: [],
      ignored: { count: 0, names: [] },
      extractionId: '11111111-1111-4111-8111-111111111111'
    })
    api.batchImport.checkDuplicates = vi.fn((paths: string[]) =>
      Promise.resolve({
        files: paths.map((filePath) => ({
          filePath,
          fileName: filePath.split('/').at(-1)!,
          caseName: filePath,
          isDuplicate: false,
          build: { suggested: 'GRCh38', confidence: 'definitive' as const }
        })),
        duplicateCount: 0
      })
    ) as never
    api.import.start = vi.fn(() => new Promise(() => undefined)) as never
    api.batchImport.start = vi.fn(() => new Promise(() => undefined)) as never
  })
  afterEach(() => {
    wrapper.unmount()
    document.body.innerHTML = ''
  })

  const state = (): ImportWizardState =>
    (wrapper.vm as unknown as { state: ImportWizardState }).state

  async function open(): Promise<void> {
    wrapper = mount(ImportWizard, { global: { plugins: [vuetify] }, attachTo: document.body })
    ;(wrapper.vm as unknown as { show: () => void }).show()
    await flushPromises()
  }
  async function select(mode: ImportSourceMode): Promise<void> {
    wrapper.findComponent(ImportSourceSelector).vm.$emit('select', mode)
    await flushPromises()
    await flushPromises()
    expect(state().step.value).toBe(2)
  }
  async function click(label: RegExp): Promise<void> {
    const button = [...document.body.querySelectorAll('button')].findLast((el) =>
      label.test(el.textContent ?? '')
    )
    button!.click()
    await flushPromises()
  }

  /** Every choice of the wizard's state as plain data. */
  const choices = (): unknown =>
    JSON.parse(
      JSON.stringify(
        Object.fromEntries(
          Object.entries(state()).flatMap(([key, value]) =>
            isRef(value) ? [[key, value.value instanceof Map ? [...value.value] : value.value]] : []
          )
        )
      )
    )

  function changeEveryChoice(): void {
    const s = state()
    s.vcfSelectedSamples.value = ['OLD']
    s.vcfGenomeBuild.value = 'GRCh37'
    s.vcfCaseNames.value = new Map([['OLD', 'Old case']])
    s.vcfNamesValid.value = false
    s.fieldProfile.value = { ...s.fieldProfile.value, changed: true } as never
    s.batchFallbackBuild.value = 'GRCh37'
    s.duplicateStrategy.value = 'overwrite' as never
    s.stripText.value = 'old'
  }

  const KINDS: ImportSourceMode[] = ['single', 'files', 'folder', 'zip']
  const PAIRS = KINDS.flatMap((from) => KINDS.map((to) => [from, to] as const))

  it.each(PAIRS)('%s, Back, %s starts like a first selection', async (from, to) => {
    await open()
    await select(to)
    const fresh = choices()
    wrapper.unmount()
    setActivePinia(createPinia())

    await open()
    await select(from)
    changeEveryChoice()
    await flushPromises()
    await click(/^\s*Back/)
    await select(to)
    expect(choices()).toEqual(fresh)
  })

  it.each(KINDS)('checks no names again when "%s" follows a text to remove', async (to) => {
    await open()
    await select('files')
    vi.useFakeTimers()
    wrapper.findComponent(BatchReviewPhase).vm.$emit('update:stripText', 'old')
    await click(/^\s*Back/)
    vi.mocked(api.batchImport.checkDuplicates).mockClear()
    await select(to)
    const checks = to === 'single' ? 0 : 1
    expect(api.batchImport.checkDuplicates).toHaveBeenCalledTimes(checks)
    vi.mocked(api.batchImport.checkDuplicates).mockRejectedValue(new Error('network'))
    await vi.advanceTimersByTimeAsync(400)
    vi.useRealTimers()
    expect(api.batchImport.checkDuplicates).toHaveBeenCalledTimes(checks)
    expect(state().step.value).toBe(2)
  })

  describe('when another database is opened', () => {
    const openDatabase = async (): Promise<void> => {
      useDatabaseStore().revision += 1
      await flushPromises()
    }

    it.each(KINDS)('asks for the files again after "%s"', async (mode) => {
      await open()
      await openDatabase()
      await select(mode)
      const chosen = state().step.value
      changeEveryChoice()
      await openDatabase()
      expect(chosen).toBe(2)
      expect(state()).toMatchObject({
        step: { value: 1 },
        selectedFilePaths: { value: [] },
        duplicateStrategy: { value: 'skip' },
        vcfSelectedSamples: { value: [] }
      })
      expect(document.body.textContent).toContain(IMPORT_MESSAGES.databaseSwitched)
      expect(api.batchImport.cleanupZipTemp).toHaveBeenCalledTimes(mode === 'zip' ? 1 : 0)
    })

    it('ignores the answer of a name check in the database that was open before', async () => {
      let answer!: (value: unknown) => void
      api.batchImport.checkDuplicates = vi.fn(() => new Promise((r) => (answer = r))) as never
      await open()
      await openDatabase()
      wrapper.findComponent(ImportSourceSelector).vm.$emit('select', 'files')
      await flushPromises()
      await openDatabase()
      answer({ files: [], duplicateCount: 0 })
      await flushPromises()
      expect(state().step.value).toBe(1)
    })

    it('does not show the summary of a background import into the database before', async () => {
      let finish!: (value: unknown) => void
      api.batchImport.start = vi.fn(() => new Promise((r) => (finish = r))) as never
      await open()
      await openDatabase()
      await select('files')
      await click(/^\s*Import 2 files/)
      await click(/Continue in Background/)
      finish({ succeeded: 2, failed: 0, skipped: 0, cancelled: false, details: [] })
      await flushPromises()
      expect(state().step.value).toBe(4)
      await openDatabase()
      ;(wrapper.vm as unknown as { show: () => void }).show()
      await flushPromises()
      expect(state().step.value).toBe(1)
      expect(document.body.textContent).not.toContain('Succeeded')
      expect(document.body.textContent).not.toContain(IMPORT_MESSAGES.databaseSwitched)
    })

    it('keeps the selection when the database at startup becomes known', async () => {
      await open()
      await select('files')
      await openDatabase()
      expect(state().step.value).toBe(2)
    })
  })

  it.each([
    ['files', ['/a.vcf', '/b.vcf']],
    ['folder', ['/folder/c.vcf', '/folder/d.vcf']],
    ['zip', ['/zip/e.vcf', '/zip/f.vcf']]
  ] as const)('imports the files of "%s" after a VCF, not the VCF', async (mode, paths) => {
    await open()
    await select('single')
    await click(/^\s*Back/)
    await select(mode)
    await click(/^\s*Import 2 files/)
    expect(api.import.start).not.toHaveBeenCalled()
    expect(vi.mocked(api.batchImport.start).mock.calls[0][0]).toEqual(paths)
  })

  it('imports the VCF chosen after a ZIP archive', async () => {
    await open()
    await select('zip')
    await click(/^\s*Back/)
    await select('single')
    await click(/^\s*Import 1 sample/)
    expect(api.batchImport.start).not.toHaveBeenCalled()
    expect(vi.mocked(api.import.start).mock.calls[0][0]).toBe('/old.vcf')
  })
})
