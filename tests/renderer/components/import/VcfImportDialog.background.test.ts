/**
 * An import sent to the background must still tell the user how it ended, and
 * the dialog must show it when reopened (audit: a failed background import left
 * no trace at all).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import VcfImportDialog from '../../../../src/renderer/src/components/import/VcfImportDialog.vue'
import { AppStateKey, createAppState } from '../../../../src/renderer/src/composables/useAppState'
import { useDatabaseStore } from '../../../../src/renderer/src/stores/databaseStore'
import { createMockApi, type MockApi } from '../../../utils/mock-api'

const vuetify = createVuetify({ components, directives })

const previewFile = {
  filePath: '/data/index.vcf',
  fileName: 'index.vcf',
  defaultVariantType: 'snv-indel',
  annotationType: 'none',
  callerName: null,
  variantCountEstimate: 10,
  samples: ['S'],
  annotationFields: [],
  infoFields: [],
  detectedGenomeBuild: 'GRCh38',
  buildDetection: {
    suggested: 'GRCh38',
    confidence: 'definitive',
    evidence: [],
    excluded: [],
    excludedBuilds: [],
    conflict: false,
    conflicts: []
  }
}

describe('VcfImportDialog import in the background', () => {
  let wrapper: VueWrapper<InstanceType<typeof VcfImportDialog>>
  let api: MockApi
  const showSnack = vi.fn()
  let finish!: { resolve: (value: unknown) => void; reject: (error: unknown) => void }

  beforeEach(async () => {
    showSnack.mockClear()
    const pinia = createPinia()
    setActivePinia(pinia)
    api = createMockApi()
    window.api = api as unknown as typeof window.api
    api.import.enrollDroppedFiles.mockResolvedValue(['/data/index.vcf'])
    api.import.vcfMultiPreview.mockResolvedValue({
      files: [previewFile],
      siblingBedFiles: [],
      suggestedCaseName: 'Index'
    })
    api.import.startMultiFile = vi.fn(
      () => new Promise((resolve, reject) => (finish = { resolve, reject }))
    )
    wrapper = mount(VcfImportDialog, {
      props: { open: true, 'onCase-imported': () => showSnack('Case imported', 'success') },
      global: {
        plugins: [vuetify, pinia],
        provide: { [AppStateKey as symbol]: { ...createAppState(), showSnack } },
        stubs: {
          GenomeBuildField: defineComponent({
            setup(_, { expose }) {
              expose({ validate: () => true })
              return () => h('i')
            }
          }),
          VcfFileList: true,
          ImportFilterOptions: true
        }
      },
      attachTo: document.body
    })
    await flushPromises()

    const drop = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(drop, 'dataTransfer', { value: { files: [new File(['x'], 'i.vcf')] } })
    document.body.querySelector('.drop-zone')!.dispatchEvent(drop)
    await flushPromises()
    await clickButton(/^\s*Import \d/)
    expect(api.import.startMultiFile).toHaveBeenCalledOnce()
    await wrapper.setProps({ open: false })
  })

  afterEach(() => {
    wrapper.unmount()
    document.body.innerHTML = ''
  })

  async function clickButton(label: RegExp): Promise<void> {
    const button = [...document.body.querySelectorAll('button')].findLast((el) =>
      label.test(el.textContent ?? '')
    )
    button!.click()
    await flushPromises()
  }

  const result = (files: unknown[]) => ({
    caseId: 1,
    totalVariants: 7,
    totalSkipped: 0,
    elapsed: 5,
    files
  })

  it('reports a failure and shows it when the dialog is opened again', async () => {
    finish.reject(new Error('disk full'))
    await flushPromises()

    expect(showSnack).toHaveBeenCalledWith(
      expect.stringContaining('disk full'),
      'error',
      expect.objectContaining({ timeout: -1 })
    )
    showSnack.mock.lastCall![2].action.callback()
    expect(wrapper.emitted('update:open')?.at(-1)).toEqual([true])

    await wrapper.setProps({ open: true })
    await flushPromises()
    expect(document.body.textContent).toContain('disk full')

    // Seen now: the next opening starts a new import.
    await wrapper.setProps({ open: false })
    await wrapper.setProps({ open: true })
    await flushPromises()
    expect(document.body.textContent).not.toContain('disk full')
    expect(document.body.querySelector('.drop-zone')).not.toBeNull()
  })

  it('does not show the end of the last attempt while the next one runs', async () => {
    await wrapper.setProps({ open: true })
    finish.reject(new Error('The import was cancelled'))
    await flushPromises()
    expect(document.body.textContent).toContain('The import was cancelled')

    await clickButton(/^\s*Import \d/)
    expect(api.import.startMultiFile).toHaveBeenCalledTimes(2)
    expect(document.body.textContent).not.toContain('The import was cancelled')
  })

  it('names the files that failed in an otherwise successful run', async () => {
    finish.resolve(
      result([
        { filePath: '/data/index.vcf', variantType: 'snv', variantCount: 7 },
        { filePath: '/data/sv.vcf', variantType: 'sv', variantCount: 0, error: 'Bad header' }
      ])
    )
    await flushPromises()

    // Last, so the success message of the shell does not replace it.
    expect(showSnack.mock.lastCall).toEqual([
      expect.stringContaining('sv.vcf'),
      'error',
      expect.objectContaining({ timeout: -1 })
    ])
    await wrapper.setProps({ open: true })
    await flushPromises()
    const failed = document.body.querySelector('[data-testid="import-failed-files"]')
    expect(failed?.textContent).toContain('sv.vcf')
    expect(failed?.textContent).toContain('Bad header')
  })

  it('keeps no result, whose case has another meaning, for the next database', async () => {
    useDatabaseStore().revision = 1
    await flushPromises()
    finish.resolve(result([]))
    await flushPromises()
    useDatabaseStore().revision = 2
    await flushPromises()
    await wrapper.setProps({ open: true })
    await flushPromises()
    expect(document.body.querySelector('[data-testid="import-failed-files"]')).toBeNull()
    expect(document.body.querySelector('.drop-zone')).not.toBeNull()
  })

  it('names the files a cancel kept out of the case', async () => {
    finish.resolve(result([]))
    await flushPromises()

    expect(showSnack.mock.lastCall![0]).toContain('Not imported: index.vcf')
    await wrapper.setProps({ open: true })
    await flushPromises()
    const missing = document.body.querySelector('[data-testid="import-failed-files"]')
    expect(missing?.textContent).toMatch(/index\.vcf\s+was not imported: the import was cancelled/)
  })

  it('announces no case when the import was cancelled before there was one', async () => {
    finish.resolve({ ...result([]), caseId: 0, totalVariants: 0 })
    await flushPromises()

    expect(wrapper.emitted('case-imported')).toBeUndefined()
    expect(showSnack.mock.calls.map(([message]) => message)).toEqual([
      expect.stringContaining('The import was cancelled. No case was created.')
    ])
  })

  it('adds nothing to the success message when every file was imported', async () => {
    finish.resolve(result([{ filePath: '/data/index.vcf', variantType: 'snv', variantCount: 7 }]))
    await flushPromises()
    expect(showSnack.mock.calls).toEqual([['Case imported', 'success']])
  })
})
