/**
 * Another database is opened while the app shows the first one. Its ids belong
 * to other cases, so nothing chosen in the first may still be there: the shell
 * and the cohort view are the real ones, with cases 1 to 3 in both databases.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, inject } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { PiniaColada } from '@pinia/colada'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import { createMemoryHistory, createRouter } from 'vue-router'

import App from '../../src/renderer/src/App.vue'
import CohortView from '../../src/renderer/src/views/CohortView.vue'
import AssociationConfigPanel from '../../src/renderer/src/components/association/AssociationConfigPanel.vue'
import { AppStateKey, type AppStateReturn } from '../../src/renderer/src/composables/useAppState'
import { FiltersKey, type UseFiltersReturn } from '../../src/renderer/src/composables/useFilters'
import { useCaseMetadata } from '../../src/renderer/src/composables/useCaseMetadata'
import { useShortlistRankingDialog } from '../../src/renderer/src/composables/useShortlistRankingDialog'
import { _resetUrlStateForTesting } from '../../src/renderer/src/composables/useUrlState'
import { useDatabaseStore } from '../../src/renderer/src/stores/databaseStore'
import { useSettingsStore } from '../../src/renderer/src/stores/settingsStore'
import { createMockApi } from '../utils/mock-api'
import { installCapabilities } from './helpers/capabilities'

const SETTINGS = {
  groupA_ids: [1],
  groupB_ids: [2],
  primary_test: 'fisher',
  weight_scheme: 'uniform',
  covariates: [],
  filters: {},
  max_threads: 1
}
const RESULT = {
  results: [],
  warnings: [],
  elapsed_ms: 1,
  primary_test: 'fisher',
  non_autosomal_variants: 0
}

const casesOf = (database: string) =>
  [1, 2, 3].map((id) => ({
    id,
    name: `${database}-${id}`,
    variant_count: 1,
    created_at: id,
    cohort_ids: []
  }))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

describe('opening another database', () => {
  enableAutoUnmount(afterEach)

  let open: 'alpha' | 'beta'
  let state: AppStateReturn
  let filters: UseFiltersReturn
  let wrapper: ReturnType<typeof mount>
  let router: ReturnType<typeof createRouter>

  const Shell = (name: string) => ({ name, template: '<div />' })
  /** Stands for all that is chosen in the case view. */
  const CaseView = defineComponent({
    name: 'CaseViewStub',
    setup() {
      state = inject(AppStateKey)!
      return () => h('div')
    }
  })
  const CohortTable = defineComponent({
    name: 'CohortTable',
    setup(_, { expose }) {
      filters = inject(FiltersKey)!
      expose({ refresh: vi.fn(), softRefresh: vi.fn() })
      return () => h('div')
    }
  })

  const burden = () => wrapper.findComponent({ name: 'GeneBurdenView' })
  const offered = () =>
    (wrapper.findComponent(AssociationConfigPanel).props('allCases') as { name: string }[])
      .map(({ name }) => name)
      .sort()
  const showTab = async (index: number): Promise<void> => {
    await wrapper.findAll('.cohort-tabs .v-tab')[index].trigger('click')
    await flushPromises()
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 5; i++) {
      await flushPromises()
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }

  /** What the picker does; the shell's view follows without its event. */
  async function switchToBeta(): Promise<void> {
    open = 'beta'
    await useDatabaseStore().openDatabase('/beta.db')
    await settle()
  }

  beforeEach(async () => {
    localStorage.clear()
    _resetUrlStateForTesting()
    open = 'alpha'
    const pinia = createPinia()
    setActivePinia(pinia)
    installCapabilities()
    const api = createMockApi() as unknown as typeof window.api
    window.api = api
    const info = () => ({ path: `/${open}.db`, name: open, encrypted: false })
    api.database.info = vi.fn(async () => info()) as never
    api.database.open = vi.fn(async () => ({ success: true, info: info() })) as never
    api.database.recentList = vi.fn(async () => []) as never
    api.system.getCapabilities = vi.fn(async () => Promise.reject(new Error('kept'))) as never
    api.cases.list = vi.fn(async () => casesOf(open)) as never
    api.cases.query = vi.fn(async () => ({ data: casesOf(open), total_count: 3 })) as never
    api.cases.availableBuilds = vi.fn(async () => [{ build: 'GRCh38', caseCount: 3 }]) as never
    api.caseMetadata.listCohorts = vi.fn(async () => []) as never
    api.cohort.getColumnMeta = vi.fn(async () => []) as never
    api.cohort.runAssociation = vi.fn(async () => RESULT) as never
    api.cohort.resumeAssociation = vi.fn(async () => null) as never
    api.cohort.onAssociationProgress = vi.fn(() => () => {}) as never

    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/case', name: 'case', component: CaseView },
        { path: '/cohort', name: 'cohort', component: CohortView }
      ]
    })
    await router.push('/case')
    wrapper = mount(App, {
      attachTo: document.body,
      global: {
        plugins: [createVuetify({ components, directives }), pinia, PiniaColada, router],
        stubs: {
          AppToolbar: Shell('AppToolbar'),
          AppFooter: Shell('AppFooter'),
          CaseList: defineComponent({
            name: 'CaseList',
            setup(_, { expose }) {
              expose({ selectCase: () => false, refreshCases: vi.fn() })
              return () => h('div')
            }
          }),
          BuildReviewBanner: Shell('BuildReviewBanner'),
          BackgroundJobsPanel: Shell('BackgroundJobsPanel'),
          VariantDetailsPanel: Shell('VariantDetailsPanel'),
          AppDialogHost: defineComponent({
            name: 'AppDialogHost',
            setup(_, { expose }) {
              expose({ showDeleteAllCases: async () => true, showSnackbar: vi.fn() })
              return () => h('div')
            }
          }),
          ProteinViewHost: Shell('ProteinViewHost'),
          ViewTransitionOverlay: Shell('ViewTransitionOverlay'),
          ManhattanPlot: true,
          VolcanoPlot: true,
          CohortTable
        }
      }
    })
    await settle()
  })

  async function openBurdenTab(): Promise<void> {
    state.setActiveTab('cohort')
    await settle()
    await showTab(1)
    await settle()
  }

  it.each([
    ['Gene Burden', 1],
    ['Variants', 0]
  ])('starts the gene burden view anew when it was left on %s', async (_tab, leftOn) => {
    await openBurdenTab()
    expect(offered()).toEqual(['alpha-1', 'alpha-2', 'alpha-3'])
    wrapper.findComponent(AssociationConfigPanel).vm.$emit('run', SETTINGS)
    await settle()
    expect(burden().text()).toContain('Table')
    await showTab(leftOn)

    await switchToBeta()
    await openBurdenTab()

    expect(offered()).toEqual(['beta-1', 'beta-2', 'beta-3'])
    expect(burden().text()).not.toContain('Table')
  })

  it('does not show the answer of an analysis or a case list of the other database', async () => {
    const analysis = deferred<unknown>()
    window.api.cohort.runAssociation = vi.fn(() => analysis.promise) as never
    await openBurdenTab()
    wrapper.findComponent(AssociationConfigPanel).vm.$emit('run', SETTINGS)
    const lateCases = deferred<unknown>()
    window.api.cases.query = vi.fn(() => lateCases.promise) as never
    void (burden().vm as unknown as { refresh: () => Promise<void> }).refresh()
    await settle()

    window.api.cases.query = vi.fn(async () => ({ data: casesOf(open), total_count: 3 })) as never
    await switchToBeta()
    await openBurdenTab()
    analysis.resolve(RESULT)
    lateCases.resolve({ data: casesOf('alpha'), total_count: 3 })
    await settle()

    expect(offered()).toEqual(['beta-1', 'beta-2', 'beta-3'])
    expect(burden().text()).not.toContain('Table')
  })

  it('mounts everything that shows the contents of a database anew', async () => {
    state.selectedPanelVariant.value = { id: 1 } as never
    state.panelOpen.value = true
    state.openProteinView({ id: 1 } as never)
    await settle()
    const names = [
      'CaseList',
      'BuildReviewBanner',
      'CaseViewStub',
      'VariantDetailsPanel',
      'AppDialogHost',
      'ProteinViewHost'
    ]
    const uids = () => names.map((name) => wrapper.findComponent({ name }).vm.$.uid)
    const before = uids()
    await switchToBeta()
    uids().forEach((uid, i) => expect(uid, names[i]).not.toBe(before[i]))
  })

  it('mounts the views once when the last database is reopened at startup', async () => {
    const store = useDatabaseStore()
    useSettingsStore().$patch({ reopenLastDatabase: true, lastDatabasePath: '/beta.db' })
    store.isStartupSettled = false
    await settle()
    const views = ['CaseList', 'BuildReviewBanner', 'CaseViewStub']
    for (const name of views) expect(wrapper.findComponent({ name }).exists(), name).toBe(false)
    await switchToBeta()
    for (const name of views) expect(wrapper.findComponent({ name }).exists(), name).toBe(false)
    store.isStartupSettled = true
    await settle()
    for (const name of views) expect(wrapper.findComponent({ name }).exists(), name).toBe(true)
  })

  it('asks about an unsaved ACMG draft before another database is opened', async () => {
    const leave = vi.fn(() => Promise.resolve(false))
    state.panelOpen.value = true
    state.setPanelLeaveGuard(leave)
    const result = await useDatabaseStore().openDatabase('/beta.db')
    expect(leave).toHaveBeenCalledOnce()
    expect(result.success).toBe(false)
    expect(window.api.database.open).not.toHaveBeenCalled()
  })

  it('drops what the shell and the shared modules keep by id', async () => {
    window.api.caseMetadata.getFullMetadata = vi.fn(async () => ({
      metadata: { affected_status: 'affected' },
      cohorts: [],
      hpoTerms: []
    })) as never
    await useCaseMetadata().loadMetadata(1)
    state.selectCase({ caseId: 1, caseName: 'alpha-1' })
    await settle()
    state.selectedPanelVariant.value = { id: 1 } as never
    state.panelOpen.value = true
    state.carrierTarget.value = { caseId: 1 } as never
    state.openProteinView({ id: 1 } as never)
    useShortlistRankingDialog().open(7)

    await switchToBeta()

    expect(state.selectedCaseId.value).toBeNull()
    expect(state.selectedPanelVariant.value).toBeNull()
    expect(state.panelOpen.value).toBe(false)
    expect(state.carrierTarget.value).toBeNull()
    expect(state.proteinViewOpen.value).toBe(false)
    expect(state.proteinViewRequest.value).toBeNull()
    expect(useShortlistRankingDialog().state).toEqual({ open: false, presetId: null })
    expect(useCaseMetadata().getMetadata(1)).toBeUndefined()
    expect(router.currentRoute.value.fullPath).toBe('/case')
  })

  it('leaves the case open there when all cases of the last one were deleted', async () => {
    const deletion = deferred<unknown>()
    window.api.cases.deleteAll = vi.fn(() => deletion.promise) as never
    await wrapper.findComponent({ name: 'AppToolbar' }).vm.$emit('delete-all-cases')
    await settle()
    expect(window.api.cases.deleteAll).toHaveBeenCalled()

    await switchToBeta()
    state.selectCase({ caseId: 2, caseName: 'beta-2' })
    deletion.resolve(3)
    await settle()

    expect(state.selectedCaseId.value).toBe(2)
  })

  it("does not carry a view's filters over through the URL", async () => {
    state.setActiveTab('cohort')
    await settle()
    const first = filters
    filters.filters.value.tagIds = [5]
    await settle()
    expect(router.currentRoute.value.fullPath).toContain('tagIds')

    await switchToBeta()
    state.setActiveTab('cohort')
    await settle()

    expect(filters).not.toBe(first)
    expect(filters.filters.value.tagIds).toEqual([])
    expect(router.currentRoute.value.query).toEqual({ build: 'GRCh38' })
  })

  it('does not open a case of a link that was looked up in the other database', async () => {
    const cases = deferred<unknown>()
    window.api.cases.list = vi.fn(() => cases.promise) as never
    await router.push('/case?case=2')
    await settle()
    expect(window.api.cases.list).toHaveBeenCalled()

    await switchToBeta()
    cases.resolve(casesOf('alpha'))
    await settle()

    expect(state.selectedCaseId.value).toBeNull()
    expect(router.currentRoute.value.fullPath).toBe('/case')
  })
})
