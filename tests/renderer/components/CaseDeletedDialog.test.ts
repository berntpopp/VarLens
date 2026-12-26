/** The open case disappears from the database while the user works in it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import AcmgClassificationPanel from '../../../src/renderer/src/components/AcmgClassificationPanel.vue'
import AcmgEvidenceGrid from '../../../src/renderer/src/components/acmg/AcmgEvidenceGrid.vue'
import AppDialogHost from '../../../src/renderer/src/components/AppDialogHost.vue'
import {
  AppStateKey,
  createAppState,
  type AppStateReturn
} from '../../../src/renderer/src/composables/useAppState'
import { useDatabaseStore } from '../../../src/renderer/src/stores/databaseStore'
import { createMockApi, type MockApi } from '../../utils/mock-api'
import { createQueryPinia } from '../helpers/with-queries'

describe('open case deleted elsewhere', () => {
  let api: MockApi
  let appState: AppStateReturn
  let wrapper: VueWrapper
  let stored: Array<{ id: number }>

  beforeEach(async () => {
    vi.useFakeTimers()
    stored = [{ id: 1 }, { id: 2 }]
    api = createMockApi()
    api.cases.list = vi.fn(async () => stored) as never
    window.api = api as unknown as typeof window.api
    appState = createAppState()
    /** Stands in for the views: editors of the open case, and one that is not. */
    const Editors = defineComponent(() => () => [
      appState.selectedCaseId.value === null ? null : h('textarea', { id: 'comment' }),
      appState.selectedCaseId.value === null ? null : h('textarea', { id: 'untouched' }),
      appState.selectedCaseId.value === null
        ? null
        : h(AcmgClassificationPanel, {
            evidenceJson: null,
            storedClassification: null,
            variantData: null,
            variantLabel: 'BRCA1 c.68_69del'
          }),
      h('textarea', { id: 'gene-list' })
    ])
    wrapper = mount(defineComponent({ render: () => [h(AppDialogHost), h(Editors)] }), {
      global: {
        plugins: [createVuetify({ components, directives }), createQueryPinia()],
        provide: { [AppStateKey as symbol]: appState },
        stubs: {
          ImportWizard: true,
          AppSnackbar: true,
          DisclaimerDialog: { template: '<div />', methods: { checkAndShow: () => undefined } }
        }
      },
      attachTo: document.body
    })
    appState.selectCase({ caseId: 1, caseName: 'Alpha', variantCount: 1, createdAt: 0 })
    await flushPromises()
  })

  afterEach(() => {
    wrapper.unmount()
    vi.useRealTimers()
  })

  async function changed(): Promise<void> {
    for (const [callback] of vi.mocked(api.cohort.onSummaryRebuilt).mock.calls) {
      callback({ is_stale: false })
    }
    await flushPromises()
    await vi.advanceTimersByTimeAsync(2000)
  }
  function type(id: string, text: string): void {
    const el = document.querySelector<HTMLTextAreaElement>(`#${id}`)!
    el.value = text
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const dialogText = (): string => document.querySelector('.v-dialog')?.textContent ?? ''
  const handedBack = (): string | undefined =>
    document.querySelector<HTMLTextAreaElement>('.v-overlay textarea[readonly]')?.value

  it('closes the case, says so and hands back what was typed in it', async () => {
    document.querySelector<HTMLTextAreaElement>('#untouched')!.value = 'stored'
    type('comment', 'seen in the mother too')
    type('gene-list', 'BRCA1')
    stored = [{ id: 2 }]
    await changed()

    expect(appState.selectedCaseId.value).toBeNull()
    expect(dialogText()).toContain('Alpha')
    expect(handedBack()).toBe('seen in the mother too')
  })

  it('hands back ACMG criteria that were chosen but not applied, with their notes', async () => {
    const [pathogenic, benign] = wrapper.findAllComponents(AcmgEvidenceGrid)
    pathogenic.vm.$emit('code-click', 'PVS1')
    pathogenic.vm.$emit('code-click', 'PM2')
    benign.vm.$emit('code-click', 'BP4')
    await flushPromises()
    const notes = wrapper.find<HTMLTextAreaElement>('textarea[placeholder="Evidence notes..."]')
    await notes.setValue('absent from gnomAD')
    type('comment', 'seen in the mother too')
    stored = [{ id: 2 }]
    await changed()

    expect(handedBack()?.split('\n')).toEqual([
      'ACMG classification of BRCA1 c.68_69del',
      expect.stringMatching(/^Likely pathogenic · \d+ pts · PVS1, PM2, BP4$/),
      'Criteria: PVS1 (very strong), PM2 (supporting), BP4 (supporting)',
      'Notes: absent from gnomAD',
      '',
      'seen in the mother too'
    ])
  })

  it('says nothing about text when none was typed', async () => {
    stored = []
    await changed()
    expect(dialogText()).toContain('Alpha')
    expect(handedBack()).toBeUndefined()
  })

  it('leaves the case open while it is stored or its state is unknown', async () => {
    await changed()
    api.cases.list = vi.fn().mockRejectedValue(new Error('offline'))
    await changed()
    expect(appState.selectedCaseId.value).toBe(1)
    expect(dialogText()).toBe('')
  })

  it('does not judge a case by the list of the database that was open before', async () => {
    let answer!: (cases: typeof stored) => void
    api.cases.list = vi.fn(() => new Promise((resolve) => (answer = resolve))) as never
    await changed()
    useDatabaseStore().revision += 2
    answer([{ id: 2 }])
    await vi.advanceTimersByTimeAsync(2000)
    expect(appState.selectedCaseId.value).toBe(1)
  })

  it('does not close the panel of the cohort view, but the case on the way back', async () => {
    appState.setActiveTab('cohort')
    stored = [{ id: 2 }]
    await changed()
    expect(appState.selectedCaseId.value).toBe(1)

    appState.setActiveTab('case')
    await vi.advanceTimersByTimeAsync(2000)
    expect(appState.selectedCaseId.value).toBeNull()
    expect(dialogText()).toContain('Alpha')
  })

  it('stays quiet when an import of this session replaced the case', async () => {
    stored = [{ id: 3 }]
    const done = changed()
    appState.selectCase({ caseId: 3, caseName: 'Alpha', variantCount: 1, createdAt: 0 })
    await done
    expect(appState.selectedCaseId.value).toBe(3)
    expect(dialogText()).toBe('')
  })
})
