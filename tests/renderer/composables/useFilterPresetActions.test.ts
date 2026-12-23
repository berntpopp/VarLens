/**
 * Presets that filter by what a case has (tags, scope, inheritance), in the case
 * view and in the cohort view: the family and the annotation scope differ there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, ref } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createViewFilterState } from '../../../src/shared/filters/filterDefaults'
import type { FilterState } from '../../../src/shared/types/filters'
import { AppStateKey } from '../../../src/renderer/src/composables/useAppState'
import { useFilterPresetActions } from '../../../src/renderer/src/composables/useFilterPresetActions'
import { __resetFilterPresetStoreForTest } from '../../../src/renderer/src/composables/useFilterPresetStore'
import { createMockApi } from '../../utils/mock-api'
import { createQueryPinia, queryPlugins } from '../helpers/with-queries'

const preset = (id: number, name: string, filterJson: Partial<FilterState>) => ({
  id,
  name,
  description: null,
  filterJson,
  kind: 'filter',
  isBuiltIn: false,
  isVisible: true,
  sortOrder: id,
  createdAt: 0,
  updatedAt: 0
})
const PRESETS = [
  preset(1, 'De novo', { inheritanceModes: ['de_novo'], maxGnomadAf: 0.01 }),
  preset(2, 'Starred here', { starredOnly: true, annotationScope: 'case' }),
  preset(3, 'Starred anywhere', { starredOnly: true, annotationScope: 'all' }),
  preset(4, 'Family 5', { inheritanceModes: ['de_novo'], analysisGroupId: 5 }),
  preset(5, 'CADD 20', { minCadd: 20 }),
  preset(6, 'CADD 30', { minCadd: 30 })
]

let host: VueWrapper
let getForCase: ReturnType<typeof vi.fn>
const showSnack = vi.fn()

beforeEach(() => {
  __resetFilterPresetStoreForTest()
  showSnack.mockReset()
  window.api = createMockApi() as unknown as typeof window.api
  window.api.presets.list = vi.fn(async () => PRESETS) as never
  getForCase = vi.fn(async () => null)
  window.api.analysisGroups.getForCase = getForCase as never
})
afterEach(() => host.unmount())

async function open(view: 'case' | 'cohort') {
  const filters = ref(createViewFilterState(view))
  let actions!: ReturnType<typeof useFilterPresetActions>
  const Host = defineComponent({
    setup() {
      actions = useFilterPresetActions({
        view,
        filters,
        impactPresets: ref<string[]>([]),
        canUsePresets: async () => true,
        caseId: view === 'case' ? () => 11 : undefined
      })
      return () => null
    }
  })
  host = mount(Host, {
    global: {
      plugins: queryPlugins(createQueryPinia()),
      provide: { [AppStateKey as symbol]: { showSnack } }
    }
  })
  await actions.loadPresets()
  const toggle = async (id: number) => {
    await actions.handlePresetToggle(id)
    await flushPromises()
  }
  return { filters, actions, toggle }
}

describe('a segregation preset', () => {
  it('uses the family of the open case', async () => {
    getForCase.mockResolvedValue({ id: 3, name: 'Smith' })
    const { filters, actions, toggle } = await open('case')
    await toggle(4)
    expect(getForCase).toHaveBeenCalledWith(11)
    expect(filters.value).toMatchObject({ inheritanceModes: ['de_novo'], analysisGroupId: 3 })
    expect(actions.isPresetActive(4)).toBe(true)
  })

  it('is not applied to a case without a family, and the user is told', async () => {
    const { filters, actions, toggle } = await open('case')
    await toggle(1)
    expect(actions.isPresetActive(1)).toBe(false)
    expect(filters.value).toEqual(createViewFilterState('case'))
    expect(showSnack).toHaveBeenCalledWith(expect.stringContaining('"De novo"'), 'warning')
  })

  it('uses any family in the cohort view, or the one it was saved with', async () => {
    const { filters, toggle } = await open('cohort')
    await toggle(1)
    expect(filters.value).toMatchObject({ inheritanceModes: ['de_novo'], analysisGroupId: null })
    await toggle(1)
    await toggle(4)
    expect(filters.value.analysisGroupId).toBe(5)
    await toggle(4)
    expect(filters.value).toEqual(createViewFilterState('cohort'))
    expect(getForCase).not.toHaveBeenCalled()
  })
})

describe('filters set by hand', () => {
  it('stay when a preset is turned on and off', async () => {
    const { filters, toggle } = await open('cohort')
    const byHand = { inheritanceModes: ['de_novo'], analysisGroupId: 7, tagIds: [3] }
    Object.assign(filters.value, byHand)
    await toggle(5)
    expect(filters.value).toMatchObject({ ...byHand, minCadd: 20 })
    await toggle(5)
    expect(filters.value).toMatchObject({ ...byHand, minCadd: null })
  })

  it('do not end the presets that together set another field', async () => {
    const { filters, actions, toggle } = await open('cohort')
    await toggle(5)
    await toggle(6)
    filters.value.starredOnly = true
    await flushPromises()
    expect([actions.isPresetActive(5), actions.isPresetActive(6)]).toEqual([true, true])
    filters.value.minCadd = 10
    await flushPromises()
    expect([actions.isPresetActive(5), actions.isPresetActive(6)]).toEqual([false, false])
  })
})

// In the case view the scope also decides where a new star, class or comment is saved.
describe('the annotation scope of a preset', () => {
  it.each([
    [3, 'case', 'All'],
    [2, 'all', 'Case']
  ] as const)('case view: preset %i keeps the scope %s, and says so', async (id, own, saved) => {
    const { filters, actions, toggle } = await open('case')
    filters.value.annotationScope = own
    await toggle(id)
    expect(filters.value).toMatchObject({ starredOnly: true, annotationScope: own })
    expect(actions.isPresetActive(id)).toBe(true)
    expect(showSnack).toHaveBeenCalledWith(expect.stringContaining(`scope ${saved}.`), 'warning')
    filters.value.minCadd = 5
    await flushPromises()
    expect(actions.isPresetActive(id)).toBe(true)
    await toggle(id)
    expect(filters.value).toMatchObject({ starredOnly: false, annotationScope: own })
    expect(showSnack).toHaveBeenCalledTimes(1)
  })

  it('cohort view: is set, and the scope from before comes back, also in a new filter bar', async () => {
    const first = await open('cohort')
    await first.toggle(2)
    expect(first.filters.value).toMatchObject({ starredOnly: true, annotationScope: 'case' })
    host.unmount()
    const { filters, toggle } = await open('cohort')
    Object.assign(filters.value, first.filters.value)
    await toggle(2)
    expect(filters.value).toMatchObject({ starredOnly: false, annotationScope: 'all' })
    expect(showSnack).not.toHaveBeenCalled()
  })

  it('stays as the user sets it after the preset has ended', async () => {
    const { filters, actions, toggle } = await open('cohort')
    await toggle(2)
    filters.value.starredOnly = false
    await flushPromises()
    expect(actions.isPresetActive(2)).toBe(false)
    await toggle(1)
    expect(filters.value.annotationScope).toBe('case')
  })
})
