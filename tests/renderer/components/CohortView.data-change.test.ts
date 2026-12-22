/**
 * What the cohort view keeps when the data behind it changes: an import or a
 * deleted case reloads the table with the user's filters, genome build and
 * variant type, only another database drops them.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, inject, KeepAlive, ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import { createMockApi } from '../../utils/mock-api'
import { installCapabilities } from '../helpers/capabilities'
import CohortView from '../../../src/renderer/src/components/CohortView.vue'
import { AppStateKey, type AppStateReturn } from '../../../src/renderer/src/composables/useAppState'
import { FiltersKey, type UseFiltersReturn } from '../../../src/renderer/src/composables/useFilters'
import {
  CohortDataKey,
  type UseCohortDataReturn
} from '../../../src/renderer/src/composables/useCohortData'
import type { AvailableBuild } from '../../../src/shared/types/database'
import { useDatabaseStore } from '../../../src/renderer/src/stores/databaseStore'

const vuetify = createVuetify({ components, directives })

describe('CohortView data changes', () => {
  let filters: UseFiltersReturn
  let data: UseCohortDataReturn
  let builds: AvailableBuild[]
  let database: ReturnType<typeof useDatabaseStore>
  const refresh = vi.fn()
  const dataGeneration = ref(0)

  const CohortTableStub = defineComponent({
    name: 'CohortTable',
    setup(_, { expose }) {
      filters = inject(FiltersKey) as UseFiltersReturn
      data = inject(CohortDataKey) as UseCohortDataReturn
      expose({ refresh, softRefresh: vi.fn() })
      return () => h('div')
    }
  })

  /** `revision` is the identity of the open database; 0 = not known yet. */
  async function mountView(revision: number) {
    const pinia = createPinia()
    setActivePinia(pinia)
    installCapabilities()
    window.api = createMockApi() as unknown as typeof window.api
    window.api.cases.availableBuilds = vi.fn(async () => builds) as never
    database = useDatabaseStore()
    database.revision = revision
    database.currentPath = revision === 0 ? null : '/data/a.db'
    const shown = ref(true)
    const Host = () => h(KeepAlive, () => (shown.value ? h(CohortView) : null))
    const wrapper = mount(Host, {
      global: {
        plugins: [vuetify, pinia],
        provide: { [AppStateKey as symbol]: { dataGeneration } as unknown as AppStateReturn },
        stubs: { CohortTable: CohortTableStub, GeneBurdenView: true }
      }
    })
    await flushPromises()
    filters.filters.value.starredOnly = true
    data.genomeBuild.value = 'GRCh37'
    data.selectedVariantType.value = 'sv'
    await flushPromises()
    refresh.mockClear()
    return Object.assign(wrapper, { shown })
  }

  const scope = () => [data.genomeBuild.value, data.selectedVariantType.value]

  async function dataChanged(revision = database.revision): Promise<void> {
    database.revision = revision
    database.currentPath = '/data/a.db' // a database can be recreated at the same path
    dataGeneration.value++
    await flushPromises()
    expect(refresh).toHaveBeenCalled()
  }

  beforeEach(() => {
    builds = [
      { build: 'GRCh38', caseCount: 5 },
      { build: 'GRCh37', caseCount: 3 }
    ]
    refresh.mockClear()
  })

  it('keeps filters, genome build and variant type when a case was imported or deleted', async () => {
    const wrapper = await mountView(1)
    await dataChanged()
    expect(filters.filters.value.starredOnly).toBe(true)
    expect(scope()).toEqual(['GRCh37', 'sv'])
    wrapper.unmount()
  })

  it('falls back to a present build when the last case of the chosen one is gone', async () => {
    const wrapper = await mountView(1)
    builds = [{ build: 'GRCh38', caseCount: 5 }]
    await dataChanged()
    expect(scope()).toEqual(['GRCh38', 'sv'])
    wrapper.unmount()
  })

  it('keeps the filters of a linked view when the database is first reported', async () => {
    const wrapper = await mountView(0)
    await dataChanged(1)
    expect(filters.filters.value.starredOnly).toBe(true)
    expect(scope()).toEqual(['GRCh37', 'sv'])
    wrapper.unmount()
  })

  it('drops filters, build and type with their database, also at the same path', async () => {
    const wrapper = await mountView(1)
    await dataChanged(2)
    expect(filters.filters.value.starredOnly).toBe(false)
    expect(scope()).toEqual(['GRCh38', 'snv'])
    wrapper.unmount()
  })

  const header = (wrapper: { find: (s: string) => { text: () => string } }) =>
    wrapper.find('.cohort-header .v-select').text()

  it('follows a deletion in another session: the rebuilt summary announces it', async () => {
    const wrapper = await mountView(1)
    builds = [{ build: 'GRCh38', caseCount: 5 }]
    data.summaryStale.value = true
    await flushPromises()
    expect(scope()).toEqual(['GRCh37', 'sv'])
    data.summaryStale.value = false
    await flushPromises()
    expect(scope()).toEqual(['GRCh38', 'sv'])
    expect(refresh).toHaveBeenCalled()
    wrapper.unmount()
  })

  it('follows a deletion in another session it did not hear of while hidden', async () => {
    const wrapper = await mountView(1)
    wrapper.shown.value = false
    await flushPromises()
    builds = [{ build: 'GRCh38', caseCount: 5 }]
    wrapper.shown.value = true
    await flushPromises()
    expect(scope()).toEqual(['GRCh38', 'sv'])
    wrapper.unmount()
  })

  it('names the chosen build after all cases were deleted', async () => {
    const wrapper = await mountView(1)
    expect(header(wrapper)).toContain('GRCh37 (3 cases)')
    builds = []
    await dataChanged()
    expect(header(wrapper)).toContain('GRCh37')
    expect(header(wrapper)).not.toMatch(/cases|undefined/)
    wrapper.unmount()
  })
})
