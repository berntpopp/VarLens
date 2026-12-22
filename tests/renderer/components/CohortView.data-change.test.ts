/**
 * What the cohort view keeps when the data behind it changes: an import or a
 * deleted case reloads the table with the user's filters, only another
 * database drops them.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, inject, ref } from 'vue'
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
import { useDatabaseStore } from '../../../src/renderer/src/stores/databaseStore'

const vuetify = createVuetify({ components, directives })

describe('CohortView data changes', () => {
  let filters: UseFiltersReturn
  let database: ReturnType<typeof useDatabaseStore>
  const refresh = vi.fn()
  const dataGeneration = ref(0)

  const CohortTableStub = defineComponent({
    name: 'CohortTable',
    setup(_, { expose }) {
      filters = inject(FiltersKey) as UseFiltersReturn
      expose({ refresh, softRefresh: vi.fn() })
      return () => h('div')
    }
  })

  async function mountView(databasePath: string | null) {
    const pinia = createPinia()
    setActivePinia(pinia)
    installCapabilities()
    window.api = createMockApi() as unknown as typeof window.api
    database = useDatabaseStore()
    database.currentPath = databasePath
    const wrapper = mount(CohortView, {
      global: {
        plugins: [vuetify, pinia],
        provide: { [AppStateKey as symbol]: { dataGeneration } as unknown as AppStateReturn },
        stubs: { CohortTable: CohortTableStub, GeneBurdenView: true }
      }
    })
    await flushPromises()
    filters.filters.value.starredOnly = true
    refresh.mockClear()
    return wrapper
  }

  async function dataChanged(databasePath?: string): Promise<void> {
    if (databasePath !== undefined) database.currentPath = databasePath
    dataGeneration.value++
    await flushPromises()
    expect(refresh).toHaveBeenCalled()
  }

  beforeEach(() => {
    refresh.mockClear()
  })

  it('keeps the filters when a case was imported or deleted', async () => {
    const wrapper = await mountView('/data/a.db')
    await dataChanged()
    expect(filters.filters.value.starredOnly).toBe(true)
    wrapper.unmount()
  })

  it('keeps the filters of a linked view when the database path first resolves', async () => {
    const wrapper = await mountView(null)
    await dataChanged('/data/a.db')
    expect(filters.filters.value.starredOnly).toBe(true)
    wrapper.unmount()
  })

  it('drops the filters with the database they were chosen in', async () => {
    const wrapper = await mountView('/data/a.db')
    await dataChanged('/data/b.db')
    expect(filters.filters.value.starredOnly).toBe(false)
    wrapper.unmount()
  })
})
