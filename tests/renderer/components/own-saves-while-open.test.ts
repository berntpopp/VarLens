/**
 * One user alone, or in another case: a save is not refused because of what the user
 * stored a moment ago, and none goes out before the stored value is read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref, type Component } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import CaseDataInfoTab from '@renderer/components/CaseDataInfoTab.vue'
import CaseFilterSnapshotControls from '@renderer/components/CaseFilterSnapshotControls.vue'
import { invalidateServerData } from '@renderer/queries/invalidation'
import { AppStateKey, createAppState } from '@renderer/composables/useAppState'
import { CASE_FILTER_SNAPSHOT_ID_TYPE } from '../../../src/shared/filters/case-filter-snapshot'
import { createFilterState } from '../../../src/shared/filters/filterDefaults'
import type { ExpectedValues } from '../../../src/shared/types/expected-values'
import { createMockApi, type MockApi } from '../../utils/mock-api'
import { refusalOf } from '../helpers/guarded-save'
import { createQueryPinia, queryPlugins } from '../helpers/with-queries'

const showSnack = vi.fn()
let api: MockApi
let wrapper: VueWrapper

async function show(component: Component, props: object, provide: object = {}): Promise<void> {
  wrapper = mount(component, {
    props,
    attachTo: document.body,
    global: {
      plugins: [createVuetify({ components, directives }), ...queryPlugins(createQueryPinia())],
      provide: { [AppStateKey as symbol]: { ...createAppState(), showSnack }, ...provide }
    }
  })
  await flushPromises()
}

beforeEach(() => {
  showSnack.mockReset()
  api = createMockApi()
  window.api = api as unknown as typeof window.api
})
afterEach(() => {
  wrapper.unmount()
  document.body.innerHTML = ''
})

describe('the platform, whose list stays open while it saves itself', () => {
  let info: Record<string, unknown>
  const save = vi.fn(async (_id: number, updates: object, expected?: ExpectedValues) => {
    const refusal = refusalOf(expected, info, updates)
    if (refusal === null) info = { ...info, ...updates }
    return refusal ?? { ...info }
  })

  beforeEach(async () => {
    save.mockClear()
    info = { case_id: 1, platform: 'Panel' }
    const none = vi.fn(async () => [])
    Object.assign(api.caseMetadata, {
      getDataInfo: vi.fn(async () => ({ ...info })),
      upsertDataInfo: save,
      listExternalIds: none,
      distinctPlatforms: none,
      distinctExternalIdTypes: none
    })
    Object.assign(api.geneLists, { list: none })
    Object.assign(api.regionFiles, { list: none })
    await show(CaseDataInfoTab, { caseId: 1 })
    await vi.waitFor(() => expect(platform().props('modelValue')).toBe('Panel'))
    platform().vm.$emit('update:menu', true)
  })
  const platform = () => wrapper.findComponent(components.VCombobox)
  /** The next save reaches the database only after `release`. */
  function holdSave(): { release: () => void } {
    const store = save.getMockImplementation()!
    const held = { release: (): void => undefined }
    const released = new Promise<void>((resolve) => (held.release = resolve))
    save.mockImplementationOnce(async (...args) => {
      await released
      return store(...args)
    })
    return held
  }
  async function typeAndPause(text: string, saves: number): Promise<void> {
    platform().vm.$emit('update:modelValue', text)
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(saves), { timeout: 3000 })
    await flushPromises()
  }

  it('stores what is typed on after a pause', async () => {
    await typeAndPause('Exo', 1)
    await typeAndPause('Exome', 2)
    expect(info.platform).toBe('Exome')
    expect(wrapper.text()).not.toContain('changed meanwhile')
  })

  it('stores the value from before when the user goes back to it', async () => {
    await typeAndPause('Genome', 1)
    await typeAndPause('Panel', 2)
    expect(info.platform).toBe('Panel')
  })

  it('stores what is typed after a save that failed', async () => {
    save.mockRejectedValueOnce(new Error('drive'))
    await typeAndPause('Exo', 1)
    platform().vm.$emit('update:modelValue', 'Panel')
    await flushPromises()
    await typeAndPause('Exome', 2)
    expect(info.platform).toBe('Exome')
    expect(wrapper.text()).not.toContain('changed meanwhile')
  })

  it.each([
    ['', false],
    [' and the data info is read again', true]
  ])('stores the old value when the user goes back to it before the answer%s', async (_, reads) => {
    const answer = holdSave()
    await typeAndPause('Exo', 1)
    platform().vm.$emit('update:modelValue', 'Panel')
    if (reads) {
      info = { ...info, data_notes: 'by another user' }
      await wrapper.vm.$.appContext.app.runWithContext(() => invalidateServerData('data-changed'))
    }
    // The pause ends, and with it the last occasion to save, before the answer.
    await new Promise((resolve) => setTimeout(resolve, 700))
    answer.release()
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    await flushPromises()
    expect(info.platform).toBe('Panel')
    expect(platform().props('modelValue')).toBe('Panel')
    expect(wrapper.text()).not.toContain('changed meanwhile')
  })

  it("replaces another user's value that arrives while a save is under way", async () => {
    const answer = holdSave()
    await typeAndPause('Exo', 1)
    info = { ...info, platform: 'Nanopore' }
    await wrapper.vm.$.appContext.app.runWithContext(() => invalidateServerData('data-changed'))
    await flushPromises()
    const replace = wrapper.findAll('button').find((b) => b.text() === 'Replace with my value')!
    // Not before the user can have read the notice.
    await vi.waitFor(() => expect(replace.attributes('disabled')).toBeUndefined())
    await replace.trigger('click')
    answer.release()
    await vi.waitFor(() => expect(info.platform).toBe('Exo'))
  })

  it("still does not replace another user's value", async () => {
    await typeAndPause('Exo', 1)
    info = { ...info, platform: 'Nanopore' }
    await typeAndPause('Exome', 2)
    expect(info.platform).toBe('Nanopore')
    expect(wrapper.text()).toContain('changed meanwhile')
  })
})

describe('the saved filter state of a case', () => {
  const snapshot = (savedAt: number): string => {
    const stamp = { genome_build: 'GRCh38', hpo_data_key: 'none', variant_count: 5 }
    return JSON.stringify({ v: 1, saved_at: savedAt, stamp, filters: {}, searchQuery: '' })
  }
  let stored: Record<number, string>
  let saves: Array<[number, 'stored' | 'refused']>
  const caseId = ref(1)
  const saveButton = () => wrapper.get('[data-testid=case-snapshot-save]')

  beforeEach(() => {
    stored = { 1: snapshot(1), 2: snapshot(2) }
    saves = []
    caseId.value = 1
    const rowOf = (id: number) => ({ id_type: CASE_FILTER_SNAPSHOT_ID_TYPE, id_value: stored[id] })
    Object.assign(api.caseMetadata, {
      listExternalIds: vi.fn(async (id: number) => [rowOf(id)]),
      upsertExternalId: vi.fn(
        async (id: number, _type: string, value: string, expected?: ExpectedValues) => {
          const refusal = refusalOf(expected, { id_value: stored[id] }, { id_value: value })
          saves.push([id, refusal === null ? 'stored' : 'refused'])
          if (refusal === null) stored[id] = value
          return refusal ?? rowOf(id)
        }
      )
    })
  })
  const showControls = () =>
    show(
      CaseFilterSnapshotControls,
      {},
      {
        filterDrawerState: {
          caseId,
          filters: ref(createFilterState()),
          selectedImpactPresets: ref([]),
          dslInput: ref('gene:TP53'),
          hasActiveFilters: ref(true)
        }
      }
    )

  it('can be saved only once the stored one is read', async () => {
    let answer = (): void => undefined
    const { listExternalIds } = window.api.caseMetadata
    const read = vi.mocked(listExternalIds).getMockImplementation()!
    vi.mocked(listExternalIds).mockImplementationOnce(async (id) => {
      await new Promise<void>((resolve) => (answer = resolve))
      return read(id)
    })
    await showControls()
    await saveButton().trigger('click')
    expect(saveButton().attributes('disabled')).toBeDefined()
    answer()
    await flushPromises()
    await saveButton().trigger('click')
    await flushPromises()
    expect(saves).toEqual([[1, 'stored']])
  })

  it('says what is wrong when the stored one could not be read', async () => {
    const { listExternalIds } = window.api.caseMetadata
    vi.mocked(listExternalIds)
      .mockRejectedValueOnce(new Error('drive'))
      .mockRejectedValueOnce(new Error('drive'))
    await showControls()
    const messages: string[] = []
    for (let i = 0; i < 3; i++) {
      await saveButton().trigger('click')
      await flushPromises()
      messages.push(showSnack.mock.lastCall?.[0])
      showSnack.mockClear()
    }
    expect(messages).toEqual([
      expect.stringContaining('could not be read'),
      expect.stringContaining('already has a saved state'),
      undefined
    ])
    expect(saves).toEqual([[1, 'stored']])
  })

  it('is not refused because of a refusal in the case the user has left', async () => {
    await showControls()
    stored[1] = snapshot(9) // another user
    let answer = (): void => undefined
    const { upsertExternalId } = window.api.caseMetadata
    const store = vi.mocked(upsertExternalId).getMockImplementation()!
    vi.mocked(upsertExternalId).mockImplementationOnce(async (...args) => {
      const result = await store(...args)
      await new Promise<void>((resolve) => (answer = resolve))
      return result
    })
    await saveButton().trigger('click')
    await flushPromises()
    caseId.value = 2
    await flushPromises()
    answer()
    await flushPromises()
    await saveButton().trigger('click')
    await flushPromises()
    expect(saves).toEqual([
      [1, 'refused'],
      [2, 'stored']
    ])
  })
})
