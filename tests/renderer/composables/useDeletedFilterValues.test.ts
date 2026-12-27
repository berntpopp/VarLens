/**
 * A deleted family or tag must leave the filter of both views, whoever deleted
 * it and however the filter was set (drawer, preset, link), and the user must be
 * told. Real filter state, lists and presets, over a mocked `window.api`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getCurrentInstance, ref, type Ref } from 'vue'
import { flushPromises } from '@vue/test-utils'
import {
  resetAnalysisGroupsState,
  useAnalysisGroups
} from '@renderer/composables/useAnalysisGroups'
import { AppStateKey } from '@renderer/composables/useAppState'
import { useDeletedFilterValues } from '@renderer/composables/useDeletedFilterValues'
import { useFilterPresetActions } from '@renderer/composables/useFilterPresetActions'
import { resetActivePresets } from '@renderer/composables/useFilterPresetStore'
import { createFilters } from '@renderer/composables/useFilters'
import { useFilterState } from '@renderer/composables/useFilterState'
import { invalidateTags } from '@renderer/queries/tags'
import type { FilterState } from '../../../src/shared/types/filters'
import { createMockApi, type MockApi } from '../../utils/mock-api'
import { withQueries, type QueryHost } from '../helpers/with-queries'

const named = (id: number, name: string) => ({ id, name, color: '#000000', group_type: 'family' })
const snack = vi.fn()
let api: MockApi
let families: ReturnType<typeof named>[]
let tags: ReturnType<typeof named>[]
let host: QueryHost<ReturnType<typeof setup>>

function setup(view: 'case' | 'cohort') {
  getCurrentInstance()!.appContext.app.provide(AppStateKey, { showSnack: snack } as never)
  let filters: Ref<FilterState>
  if (view === 'case') {
    filters = useFilterState(ref(1), { onFiltersUpdate: vi.fn() }).filters
  } else {
    filters = createFilters().filters
    useDeletedFilterValues(filters)
  }
  const actions = useFilterPresetActions({
    view,
    filters,
    impactPresets: ref([]),
    canUsePresets: async () => true
  })
  return { filters, actions, ...useAnalysisGroups() }
}

beforeEach(() => {
  families = [named(1, 'Trio A'), named(2, 'Trio B')]
  tags = [named(1, 'Report'), named(2, 'Check')]
  api = createMockApi()
  api.analysisGroups.list = vi.fn(async () => [...families]) as never
  api.tags.list = vi.fn(async () => [...tags]) as never
  api.presets.list = vi.fn(async () =>
    [[2, 9], [3]].map((tagIds, i) => ({
      id: i + 1,
      name: 'P',
      isVisible: true,
      filterJson: { tagIds }
    }))
  ) as never
  window.api = api as unknown as typeof window.api
})
afterEach(() => {
  host.unmount()
  snack.mockReset()
  resetAnalysisGroupsState()
  resetActivePresets()
})

describe.each(['case', 'cohort'] as const)('deleted filter values in the %s view', (view) => {
  beforeEach(async () => {
    host = withQueries(() => setup(view))
    await flushPromises()
  })
  const filters = (): FilterState => host.result.filters.value

  it('a deleted family leaves the filter; a renamed one stays', async () => {
    filters().analysisGroupId = 1
    filters().inheritanceModes = ['de_novo']
    await flushPromises()
    families = [named(1, 'Renamed'), named(2, 'Trio B')]
    await host.result.loadGroups()
    await flushPromises()
    expect(filters().analysisGroupId).toBe(1)
    expect(snack).not.toHaveBeenCalled()

    families = [named(2, 'Trio B')]
    await host.result.loadGroups()
    await flushPromises()
    expect(filters().analysisGroupId).toBeNull()
    expect(snack.mock.calls.map(([text]) => text)).toEqual([
      expect.stringContaining('The family "Renamed" no longer exists')
    ])
  })

  it('a list that could not be read deletes nothing', async () => {
    filters().analysisGroupId = 1
    await flushPromises()
    api.analysisGroups.list = vi.fn(async () => Promise.reject(new Error('offline')))
    await host.result.loadGroups()
    await flushPromises()
    expect(filters().analysisGroupId).toBe(1)
  })

  it('a deleted tag leaves the filter, the others stay', async () => {
    filters().tagIds = [1, 2]
    await flushPromises()
    tags = [named(2, 'Renamed')]
    await invalidateTags(true)
    await flushPromises()
    expect(filters().tagIds).toEqual([2])
    expect(snack.mock.calls.map(([text]) => text)).toEqual([
      expect.stringContaining('The tag "Report" no longer exists')
    ])
  })

  it('a preset cannot bring a deleted tag back, but one that is newer than the list', async () => {
    await host.result.actions.handlePresetToggle(1)
    await flushPromises()
    expect(filters().tagIds).toEqual([2])
    expect(snack.mock.calls[0][0]).toContain('A tag no longer exists')

    filters().tagIds = []
    await flushPromises()
    tags = [...tags, named(3, 'New')]
    await host.result.actions.handlePresetToggle(2)
    await flushPromises()
    expect(filters().tagIds).toEqual([3])
    expect(snack).toHaveBeenCalledOnce()
  })
})
