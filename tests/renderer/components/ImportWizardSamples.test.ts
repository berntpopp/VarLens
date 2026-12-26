/** Import wizard: a JSON file with several samples becomes one case per chosen sample. */
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import BatchReviewPhase from '../../../src/renderer/src/components/batch-import/BatchReviewPhase.vue'
import BatchSampleList from '../../../src/renderer/src/components/batch-import/BatchSampleList.vue'
import ImportSourceSelector from '../../../src/renderer/src/components/import/ImportSourceSelector.vue'
import ImportWizard from '../../../src/renderer/src/components/import/ImportWizard.vue'
import { createMockApi, type MockApi } from '../../utils/mock-api'

const vuetify = createVuetify({ components, directives })
const NO_BUILD = { suggested: null, confidence: 'none' as const }
const FAMILY = {
  filePath: '/data/family.json',
  fileName: 'family.json',
  caseName: 'family',
  // Of the name after the file, which no case of this import gets.
  isDuplicate: true,
  build: NO_BUILD,
  samples: [{ name: 'Mother' }, { name: 'Child' }, { name: 'Twin', repeated: true }]
}
const SINGLE = {
  filePath: '/data/single.json',
  fileName: 'single.json',
  caseName: 'single',
  isDuplicate: false,
  build: NO_BUILD
}

describe('ImportWizard with a JSON file of several samples', () => {
  let mockApi: MockApi
  let wrapper: VueWrapper

  beforeEach(() => {
    setActivePinia(createPinia())
    mockApi = createMockApi()
    window.api = mockApi as never
    mockApi.cases.list = vi.fn().mockResolvedValue([{ id: 1, name: 'Child' }])
    mockApi.batchImport.start.mockReturnValue(new Promise(() => undefined))
  })
  afterEach(() => wrapper.unmount())

  async function openReview(files: object[]): Promise<void> {
    mockApi.batchImport.selectFiles = vi
      .fn()
      .mockResolvedValue(files.map((file) => (file as { filePath: string }).filePath))
    // Only the first check reads the files.
    mockApi.batchImport.checkDuplicates = vi.fn((_paths, _strip, inspect?: boolean) =>
      Promise.resolve({
        files: inspect === true ? files : files.map((f) => ({ ...f, samples: undefined })),
        duplicateCount: 1
      })
    ) as never
    wrapper = mount(ImportWizard, { global: { plugins: [vuetify] }, attachTo: document.body })
    ;(wrapper.vm as unknown as { show: () => void }).show()
    await flushPromises()
    wrapper.findComponent(ImportSourceSelector).vm.$emit('select', 'files')
    await flushPromises()
  }
  const importButton = (): HTMLButtonElement =>
    [...document.querySelectorAll('button')].find((b) => /^Import \d/.test(b.textContent.trim()))!
  const nameField = (sample: string): HTMLInputElement =>
    document.querySelector(`input[aria-label="Case name for ${sample}"]`)!
  const type = async (sample: string, name: string): Promise<void> => {
    nameField(sample).value = name
    nameField(sample).dispatchEvent(new Event('input'))
    await flushPromises()
  }
  const started = (): unknown[] => mockApi.batchImport.start.mock.calls[0]
  const list = (): ReturnType<VueWrapper['findComponent']> => wrapper.findComponent(BatchSampleList)

  it('selects every sample under its own name, except one named twice', async () => {
    await openReview([FAMILY, SINGLE])
    expect(list().props('rows')).toMatchObject([
      { sample: 'Mother', selected: true, caseName: 'Mother', isDuplicate: false },
      { sample: 'Child', selected: true, caseName: 'Child', isDuplicate: true },
      { sample: 'Twin', selected: false, repeated: true }
    ])
    expect(list().text()).toContain('Several samples of the file have this name')
    expect(wrapper.findComponent(BatchReviewPhase).props()).toMatchObject({
      fileCount: 3,
      duplicateCount: 1
    })
    expect(importButton().textContent.trim()).toBe('Import 3 cases')
  })

  it('sends the chosen samples with the names the user gave them', async () => {
    await openReview([FAMILY, SINGLE])
    await type('Mother', ' Case M ')
    wrapper.findComponent(BatchReviewPhase).vm.$emit('update:fallbackBuild', 'GRCh38')
    await flushPromises()
    importButton().click()
    await flushPromises()
    expect(started()[0]).toEqual(['/data/family.json', '/data/single.json'])
    expect(started()[5]).toMatchObject({
      samples: [
        { filePath: '/data/family.json', sample: 'Mother', caseName: 'Case M' },
        { filePath: '/data/family.json', sample: 'Child', caseName: 'Child' }
      ]
    })
  })

  it('leaves out a file none of whose samples is chosen', async () => {
    await openReview([FAMILY, SINGLE])
    for (const { key } of list().props('rows') as Array<{ key: string }>) {
      list().vm.$emit('select', key, false)
    }
    wrapper.findComponent(BatchReviewPhase).vm.$emit('update:fallbackBuild', 'GRCh38')
    await flushPromises()
    expect(importButton().textContent.trim()).toBe('Import 1 case')
    importButton().click()
    await flushPromises()
    expect(started()[0]).toEqual(['/data/single.json'])
    expect(started()[5]).toMatchObject({ samples: [] })
  })

  it.each([
    ['', 'Case name is required'],
    ['Child', 'Each sample needs its own case name'],
    ['x'.repeat(256), 'Case names have at most 255 characters']
  ])('does not import a sample named "%.10s"', async (name, message) => {
    await openReview([FAMILY])
    await type('Mother', name)
    expect(list().text()).toContain(message)
    expect(importButton().disabled).toBe(true)
  })

  it('names a file with too many samples and imports the others without it', async () => {
    const problem = 'The file holds more than 5,000 samples.'
    await openReview([{ ...FAMILY, samples: undefined, samplesProblem: problem }, SINGLE])
    const review = wrapper.findComponent(BatchReviewPhase)
    expect(review.text()).toContain(`family.json: ${problem}`)
    expect(importButton().textContent.trim()).toBe('Import 1 file')
    review.vm.$emit('update:fallbackBuild', 'GRCh38')
    await flushPromises()
    importButton().click()
    await flushPromises()
    expect(started()[0]).toEqual(['/data/single.json'])
  })

  it('neither counts a refused file as existing nor asks for its name', async () => {
    const refused = { ...FAMILY, samples: undefined, samplesProblem: 'Too many.', caseName: '' }
    await openReview([refused, SINGLE])
    expect(wrapper.findComponent(BatchReviewPhase).text()).not.toContain('already exist')
    // The annotation fields offered are those of a file that is imported.
    expect(mockApi.import.jsonPreview).toHaveBeenCalledExactlyOnceWith('/data/single.json')
    expect(importButton().disabled).toBe(false)
  })

  it('has nothing to import when the only file has too many samples', async () => {
    await openReview([{ ...FAMILY, samples: undefined, samplesProblem: 'Too many.' }])
    expect(importButton().disabled).toBe(true)
  })

  it('says which files were not checked for several samples', async () => {
    await openReview([{ ...SINGLE, samplesUnchecked: true }])
    const notice = wrapper.findComponent(BatchReviewPhase).text()
    expect(notice).toContain('single.json: Not checked for several samples')
    expect(importButton().disabled).toBe(false)
  })

  it('keeps samples and typed names when the text to remove changes', async () => {
    await openReview([FAMILY])
    await type('Mother', 'Case M')
    vi.useFakeTimers()
    wrapper.findComponent(BatchReviewPhase).vm.$emit('update:stripText', 'ild')
    await wrapper.vm.$nextTick()
    await vi.advanceTimersByTimeAsync(300)
    vi.useRealTimers()
    await flushPromises()
    expect(list().props('rows')).toMatchObject([{ caseName: 'Case M' }, { caseName: 'Ch' }, {}])
  })
})
