/**
 * The cohort table pages through useCohortData's cursor-aware query: the
 * keyset cursor a page returns is sent with the request for the page that
 * directly follows it, so deep paging does not fall back to OFFSET.
 *
 * Also pins the interaction-gate contract the table already honoured: one
 * visible-page query per sort, and no stale render when an older response
 * arrives after a newer one.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { defineComponent, h, nextTick, ref } from 'vue'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import { createMockApi } from '../../utils/mock-api'
import { installCapabilities } from '../helpers/capabilities'
import ChangedElsewhereNotice from '../../../src/renderer/src/components/table-state/ChangedElsewhereNotice.vue'
import type { AnnotationChangeEvent } from '../../../src/shared/types/annotation-events'
import type { CaseChangeEvent } from '../../../src/shared/types/case-events'
import CohortTable from '../../../src/renderer/src/components/CohortTable.vue'
import { FiltersKey, createFilters } from '../../../src/renderer/src/composables/useFilters'
import {
  bumpFamilyRevision,
  resetAnalysisGroupsState,
  useAnalysisGroups
} from '../../../src/renderer/src/composables/useAnalysisGroups'
import { AppStateKey, createAppState } from '../../../src/renderer/src/composables/useAppState'
import { notifyPhenotypeChanged } from '../../../src/renderer/src/composables/phenotypeChanges'
import { bumpPanelRevision } from '../../../src/renderer/src/composables/usePanelRevision'
import { useSettingsStore } from '../../../src/renderer/src/stores/settingsStore'
import { _resetAnnotationsForTesting } from '../../../src/renderer/src/composables/useAnnotations'
import { presetFieldsIn } from '../../../src/renderer/src/utils/filters/presetApplication'
import { COHORT_CARRIER_LIMIT } from '../../../src/renderer/src/config/proteinViewConfig'

const vuetify = createVuetify({ components, directives })

/** Stands in for the Vuetify server table: exposes the rows and emits update:options. */
const CohortDataTableStub = defineComponent({
  name: 'CohortDataTable',
  props: {
    variants: { type: Array, default: () => [] },
    page: { type: Number, default: 1 },
    totalCount: { type: Number, default: 0 },
    countState: { type: String, default: 'known' },
    sortBy: { type: Array, default: () => [] }
  },
  emits: ['update:options', 'update:page', 'update:sortBy'],
  setup(props, { expose, slots }) {
    expose({
      isRowMenuOpen,
      columnActiveFilters: [],
      clearAllColumnFilters: () => {},
      clearColumnFilter: () => {}
    })
    return () =>
      h('div', [
        h('div', { class: 'rows' }, JSON.stringify(props.variants)),
        slots['footer-notice']?.()
      ])
  }
})
/** The user has the class or tag menu of a row open. */
const isRowMenuOpen = ref(false)

type Query = Record<string, unknown>

function row(id: string): Record<string, unknown> {
  return {
    variant_key: id,
    chr: 'chr1',
    pos: Number(id.replace(/\D/g, '')) || 1,
    ref: 'A',
    alt: 'G'
  }
}

describe('CohortTable paging', () => {
  let wrapper: VueWrapper
  let pinia: Pinia
  let getVariants: ReturnType<typeof vi.fn>
  let filtersCtx: ReturnType<typeof createFilters>
  const listeners = new Set<(event: AnnotationChangeEvent) => void>()
  const caseListeners = new Set<(event: CaseChangeEvent) => void>()

  /** Requests for rows. The total is asked for with a request of no rows, see `counts`. */
  function queries(): Query[] {
    return getVariants.mock.calls.map((call) => call[0] as Query).filter((q) => q.limit !== 0)
  }

  function counts(): Query[] {
    return getVariants.mock.calls.map((call) => call[0] as Query).filter((q) => q.limit === 0)
  }

  function table(): VueWrapper {
    return wrapper.findComponent(CohortDataTableStub) as unknown as VueWrapper
  }

  /** What Vuetify does on a page / sort change: update the model, then emit update:options. */
  async function goToPage(page: number): Promise<void> {
    await table().vm.$emit('update:page', page)
    await table().vm.$emit('update:options')
    await flushPromises()
  }

  async function sortBy(key: string): Promise<void> {
    await table().vm.$emit('update:sortBy', [{ key, order: 'asc' }])
    await nextTick()
    await table().vm.$emit('update:options')
    await flushPromises()
  }

  function shownRows(): string[] {
    return (JSON.parse(wrapper.find('.rows').text()) as Array<{ variant_key: string }>).map(
      (v) => v.variant_key
    )
  }

  beforeEach(resetAnalysisGroupsState)
  beforeEach(async () => {
    pinia = createPinia()
    setActivePinia(pinia)
    // The capability store fails closed: cohort queries need a document.
    installCapabilities()
    _resetAnnotationsForTesting()
    const api = createMockApi()
    window.api = api as unknown as typeof window.api
    getVariants = vi.fn(async (params: Query) => {
      const offset = (params.offset as number | undefined) ?? 0
      const limit = params.limit as number
      return {
        data: limit === 0 ? [] : [row(`v${offset}`)],
        total_count: 1000,
        next_cursor: `cursor-after-${offset + limit}`
      }
    })
    window.api.cohort.getVariants = getVariants as never
    window.api.variants.onAnnotationChanged = (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
    window.api.caseMetadata.onChanged = (listener) => {
      caseListeners.add(listener)
      return () => caseListeners.delete(listener)
    }
    // Adjacent-page prefetch is exercised separately; keep the default flow deterministic.
    useSettingsStore(pinia).prefetchEnabled = false
    // Every page is full with its one row, so that only a count tells the total.
    useSettingsStore(pinia).autoFitPageSize = false
    useSettingsStore(pinia).itemsPerPage = 1

    filtersCtx = createFilters()
    wrapper = mount(CohortTable, {
      global: {
        plugins: [vuetify, pinia],
        provide: { [FiltersKey as symbol]: filtersCtx },
        stubs: {
          CohortDataTable: CohortDataTableStub,
          CohortFilterBar: true,
          AnnotationDialogs: true
        }
      }
    })
    await flushPromises()
    // Vuetify's server table emits update:options once on mount.
    await table().vm.$emit('update:options')
    await flushPromises()
  })

  afterEach(() => {
    wrapper.unmount()
    vi.restoreAllMocks()
  })

  it('sends the cursor of the previous page with the next page request', async () => {
    const limit = queries()[0].limit as number
    expect(queries()[0]).not.toHaveProperty('cursor')

    await goToPage(2)
    await goToPage(3)

    expect(queries()).toHaveLength(3)
    expect(queries()[1]).toMatchObject({ offset: limit, cursor: `cursor-after-${limit}` })
    expect(queries()[2]).toMatchObject({ offset: 2 * limit, cursor: `cursor-after-${2 * limit}` })
    expect(shownRows()).toEqual([`v${2 * limit}`])
  })

  // Typed filters are applied after a pause: they may change while rows are on their way.
  it('counts with the filters of the rows, not with those chosen meanwhile', async () => {
    let answer!: (page: unknown) => void
    getVariants.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
    filtersCtx.filters.value.minCadd = 2
    filtersCtx.filters.value.inheritanceModes = ['heterozygous']
    await wrapper.findComponent({ name: 'CohortFilterBar' }).vm.$emit('filter-change')
    await flushPromises()
    filtersCtx.filters.value.minCadd = 25
    filtersCtx.filters.value.inheritanceModes.push('homozygous')
    answer({ data: [row('v0')], total_count: 0 })
    await flushPromises()

    expect(counts().at(-1)).toMatchObject({ cadd_min: 2, inheritance_modes: ['heterozygous'] })
  })

  // #485: the exported file must contain exactly the rows the table shows.
  it('exports with the same filter params as the table query', async () => {
    const exportCohort = vi.fn(async () => ({ success: true, filePath: '/tmp/cohort.xlsx' }))
    window.api.export.cohort = exportCohort as never
    filtersCtx.filters.value.starredOnly = true
    filtersCtx.filters.value.activePanelIds = [7]
    await table().vm.$emit('column-filters-change', {
      cadd_phred: { operator: '>=', value: 25 }
    })
    await vi.waitFor(() => expect(queries().at(-1)).toHaveProperty('column_filters'))

    await wrapper.findComponent({ name: 'CohortFilterBar' }).vm.$emit('export')
    await flushPromises()

    const tableFilters = { ...(queries().at(-1) as Query) }
    for (const paging of ['limit', 'offset', 'sort_by', 'sort_order', '_count_needed', 'cursor']) {
      delete tableFilters[paging]
    }
    expect(tableFilters).toMatchObject({
      starred_only: true,
      active_panel_ids: [7],
      column_filters: { cadd_phred: { operator: '>=', value: 25 } }
    })
    expect(exportCohort.mock.calls[0][0]).toEqual(tableFilters)
  })

  it('reports a cut export as incomplete, with the number of missing rows', async () => {
    window.api.export.cohort = vi.fn(async () => ({
      success: true,
      filePath: '/tmp/cohort.xlsx',
      truncated: true,
      rowCount: 1_048_575,
      totalCount: 1_200_000
    })) as never

    await wrapper.findComponent({ name: 'CohortFilterBar' }).vm.$emit('export')
    await flushPromises()

    const snackbar = wrapper.findComponent({ name: 'VSnackbar' })
    expect(snackbar.props()).toMatchObject({ modelValue: true, color: 'warning', timeout: -1 })
    const text = document.body.textContent ?? ''
    expect(text).toContain('Incomplete export')
    expect(text).toContain('first 1,048,575 of 1,200,000 variants')
  })

  it('protein view: the gene carriers query keeps the active filters but not the search', async () => {
    filtersCtx.filters.value.starredOnly = true
    filtersCtx.searchTerm.value = 'chr22:29539391'
    await flushPromises()

    const exposed = wrapper.vm as unknown as {
      queryGeneCarriers: (gene: string) => Promise<{ rows: unknown[]; total: number }>
    }
    const carriers = await exposed.queryGeneCarriers('THOC5')

    // The total says when the plot shows only the top rows by carriers.
    expect(carriers).toEqual({ rows: [row('v0')], total: 1000 })
    const sent = queries().at(-1) as Query
    expect(sent).toMatchObject({
      gene_symbol: 'THOC5',
      starred_only: true,
      limit: COHORT_CARRIER_LIMIT,
      _count_needed: true
    })
    expect(sent).not.toHaveProperty('search_term')
  })

  it('lets a DSL CADD condition replace the CADD header filter instead of conflicting', async () => {
    // The bar exposes DSL conditions under the DSL key `cadd`; the header uses `cadd_phred`.
    const BarWithDsl = defineComponent({
      name: 'CohortFilterBar',
      emits: ['filter-change'],
      setup(_, { expose }) {
        expose({ dslColumnFilters: { cadd: { operator: '>=', value: 30 } } })
        return () => h('div')
      }
    })
    wrapper.unmount()
    wrapper = mount(CohortTable, {
      global: {
        plugins: [vuetify, pinia],
        provide: { [FiltersKey as symbol]: filtersCtx },
        stubs: {
          CohortDataTable: CohortDataTableStub,
          CohortFilterBar: BarWithDsl,
          AnnotationDialogs: true
        }
      }
    })
    await flushPromises()
    await table().vm.$emit('column-filters-change', {
      cadd_phred: { operator: '>=', value: 25 }
    })
    await vi.waitFor(() => expect(queries().at(-1)).toHaveProperty('column_filters'))

    expect(queries().at(-1)?.column_filters).toEqual({
      cadd_phred: { operator: '>=', value: 30 }
    })
  })

  it('counts once per filter set, and apart from the rows', async () => {
    await goToPage(2)

    expect(queries().map((query) => query._count_needed)).toEqual([false, false])
    expect(queries()[1]).toHaveProperty('cursor')
    expect(counts()).toHaveLength(1)
    expect(counts()[0]).toMatchObject({ _count_needed: true })
    expect(counts()[0]).not.toHaveProperty('cursor')
  })

  it('shows the rows, and pages on, while the count runs and after it failed', async () => {
    let failCount!: (error: Error) => void
    getVariants.mockImplementation(async (params: Query) => {
      if (params.limit === 0) return new Promise((_, reject) => (failCount = reject))
      return { data: [row(`v${(params.offset as number | undefined) ?? 0}`)], total_count: 0 }
    })
    filtersCtx.filters.value.inheritanceModes = ['compound_het']
    const bar = wrapper.findComponent({ name: 'CohortFilterBar' })
    await bar.vm.$emit('filter-change')
    await flushPromises()
    expect(shownRows()).toEqual(['v0'])
    expect(table().props('countState')).toBe('counting')

    failCount(new Error('canceling statement due to statement timeout'))
    await flushPromises()
    expect(shownRows()).toEqual(['v0'])
    expect(table().props('countState')).toBe('unavailable')
    expect(bar.attributes('count-state') ?? bar.attributes('countstate')).toBe('unavailable')
    expect(wrapper.find('.query-error-alert').exists()).toBe(false)

    await goToPage(2)
    expect(shownRows()).toEqual(['v1'])
  })

  it('does not send a cursor of another sort order', async () => {
    await sortBy('gene_symbol')
    const afterSort = queries().at(-1) as Query

    expect(afterSort).toMatchObject({ sort_by: 'gene_symbol' })
    expect(afterSort).not.toHaveProperty('cursor')
  })

  it('issues exactly one visible-page query per sort', async () => {
    const before = queries().length

    await sortBy('gene_symbol')

    expect(queries().length - before).toBe(1)
  })

  // The filter bar reports a typed filter 250 ms later; the table may ask before that.
  it.each([
    ['page', () => goToPage(5)],
    ['sort', () => sortBy('pos')],
    [
      'live refresh',
      () => (wrapper.vm as unknown as { softRefresh(): Promise<void> }).softRefresh()
    ]
  ])('a %s change right after a filter change shows page 1 with the new total', async (_, act) => {
    await goToPage(4)
    getVariants.mockImplementation(async (params: Query) => ({
      data: params.offset === undefined ? [row('v0')] : [],
      total_count: 3
    }))
    filtersCtx.filters.value.starredOnly = true
    await nextTick()

    await act()
    await flushPromises()

    expect(queries().at(-1)).toMatchObject({ starred_only: true })
    expect(counts().at(-1)).toMatchObject({ starred_only: true })
    expect(table().props('page')).toBe(1)
    expect(table().props('totalCount')).toBe(3)
    expect(shownRows()).toEqual(['v0'])
  })

  it('prefetches the adjacent page with the cursor too', async () => {
    useSettingsStore(pinia).prefetchEnabled = true
    const limit = queries()[0].limit as number
    await goToPage(2)

    // The prefetch runs when the renderer is idle.
    const next = await vi.waitFor(() => {
      const query = queries().find((q) => q.offset === 2 * limit)
      expect(query).toBeDefined()
      return query
    })
    expect(next).toMatchObject({ cursor: `cursor-after-${2 * limit}`, _count_needed: false })
  })

  it.each([
    ['compound_het', false],
    ['autosomal_recessive', true]
  ])('%s: the adjacent page is read before it is asked for: %s', async (mode, isRead) => {
    useSettingsStore(pinia).prefetchEnabled = true
    filtersCtx.filters.value.inheritanceModes = [mode]
    await wrapper.findComponent({ name: 'CohortFilterBar' }).vm.$emit('filter-change')
    // Adjacent pages are read when the renderer is idle.
    await new Promise((resolve) => setTimeout(resolve, 100))
    const ofMode = queries().filter((q) => (q.inheritance_modes as string[])?.includes(mode))
    expect(ofMode.map((q) => q.offset ?? 0)).toEqual(isRead ? [0, ofMode[0].limit] : [0])
  })

  it('renders the newest request when an older response arrives late', async () => {
    const limit = queries()[0].limit as number
    let releaseSlow!: () => void
    getVariants.mockImplementationOnce(
      (params: Query) =>
        new Promise((resolve) => {
          releaseSlow = () =>
            resolve({ data: [row(`slow${params.offset as number}`)], total_count: 1000 })
        })
    )

    // Page 2 is slow; the user moves on to page 3 before it answers.
    await table().vm.$emit('update:page', 2)
    await table().vm.$emit('update:options')
    await goToPage(3)
    expect(shownRows()).toEqual([`v${2 * limit}`])

    releaseSlow()
    await flushPromises()
    expect(shownRows()).toEqual([`v${2 * limit}`])
  })

  // #455: the cap of the cohort drawer reaches the table query and the export.
  it('sends the carrier cap with the table query and the export', async () => {
    const exportCohort = vi.fn(async () => ({ success: true, filePath: '/tmp/cohort.xlsx' }))
    window.api.export.cohort = exportCohort as never

    const bar = wrapper.findComponent({ name: 'CohortFilterBar' })

    filtersCtx.filters.value.maxCarriers = 3
    // What the real filter bar does after a state change.
    await bar.vm.$emit('filter-change')
    await vi.waitFor(() => expect(queries().at(-1)).toMatchObject({ carrier_count_max: 3 }))

    await bar.vm.$emit('export')
    await flushPromises()
    expect(exportCohort.mock.calls[0][0]).toMatchObject({ carrier_count_max: 3 })

    filtersCtx.filters.value.maxCarriers = null
    await bar.vm.$emit('filter-change')
    await vi.waitFor(() => expect(queries().at(-1)).not.toHaveProperty('carrier_count_max'))
  })

  // #554: a preset's carrier minimum reaches the table query and the export.
  it('sends the carrier minimum of a preset with the table query and the export', async () => {
    const exportCohort = vi.fn(async () => ({ success: true, filePath: '/tmp/cohort.xlsx' }))
    window.api.export.cohort = exportCohort as never
    const bar = wrapper.findComponent({ name: 'CohortFilterBar' })

    Object.assign(filtersCtx.filters.value, presetFieldsIn('cohort', { minCarriers: 3 }))
    await bar.vm.$emit('filter-change')
    await vi.waitFor(() => expect(queries().at(-1)).toMatchObject({ carrier_count_min: 3 }))

    await bar.vm.$emit('export')
    await flushPromises()
    expect(exportCohort.mock.calls[0][0]).toMatchObject({ carrier_count_min: 3 })
  })

  // #530 parity: a failed refresh labels the rows still shown as previous results.
  it('labels stale rows after a failed refresh and retries with the current filters', async () => {
    getVariants.mockRejectedValueOnce(new Error('HTTP 500'))
    filtersCtx.filters.value.maxCarriers = 3
    await wrapper.findComponent({ name: 'CohortFilterBar' }).vm.$emit('filter-change')
    await flushPromises()

    const alert = wrapper.find('.query-error-alert')
    expect(alert.text()).toContain('Showing previous results')
    expect(alert.text()).toContain('HTTP 500')
    expect(shownRows()).toEqual(['v0'])

    await alert.find('button').trigger('click')
    await flushPromises()
    expect(queries().at(-1)).toMatchObject({ carrier_count_max: 3 })
    expect(wrapper.find('.query-error-alert').exists()).toBe(false)
  })

  // The data changed (import, annotation, edited panel) while pages were loaded.
  it('refreshes from page 1 without the cursors of the old data', async () => {
    const limit = queries()[0].limit as number
    let releaseOld!: () => void
    getVariants.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseOld = () => resolve({ data: [row('v7')], total_count: 1, next_cursor: 'old' })
        })
    )
    await table().vm.$emit('update:page', 2)
    await table().vm.$emit('update:options')
    await flushPromises()

    await (wrapper.vm as unknown as { refresh: () => Promise<void> }).refresh()
    releaseOld() // must neither be shown nor leave its cursor behind
    await flushPromises()
    expect(counts()).toHaveLength(2)
    expect(queries().at(-1)).not.toHaveProperty('offset') // page 1
    expect(shownRows()).toEqual(['v0'])

    getVariants.mockClear()
    await goToPage(3)
    expect(queries()).toHaveLength(1)
    expect(queries()[0].offset).toBe(2 * limit)
    expect(queries()[0]).not.toHaveProperty('cursor')
  })

  it('reloads when the genes of an active panel are edited, and only then', async () => {
    bumpPanelRevision()
    await flushPromises()
    expect(queries()).toHaveLength(1)

    filtersCtx.filters.value.activePanelIds = [7]
    await wrapper.findComponent({ name: 'CohortFilterBar' }).vm.$emit('filter-change')
    await flushPromises()
    expect(queries()).toHaveLength(2)

    bumpPanelRevision()
    await flushPromises()
    expect(queries()).toHaveLength(3)
    expect(queries()[2]).toMatchObject({ active_panel_ids: [7] })
    expect(counts().at(-1)).toMatchObject({ active_panel_ids: [7] })
    expect(queries()[2]).not.toHaveProperty('cursor')
  })

  it('reloads when a family is edited while a segregation filter is on, and only then', async () => {
    filtersCtx.filters.value.inheritanceModes = ['homozygous']
    await wrapper.findComponent({ name: 'CohortFilterBar' }).vm.$emit('filter-change')
    await flushPromises()
    getVariants.mockClear()
    bumpFamilyRevision()
    await flushPromises()
    expect(queries()).toHaveLength(0)

    filtersCtx.filters.value.inheritanceModes = ['de_novo']
    await wrapper.findComponent({ name: 'CohortFilterBar' }).vm.$emit('filter-change')
    await flushPromises()
    expect(queries()).toHaveLength(1)
    bumpFamilyRevision()
    await flushPromises()
    expect(queries()).toHaveLength(2)
    expect(queries()[1]).toMatchObject({ inheritance_modes: ['de_novo'] })
    expect(counts()).toHaveLength(2)
  })

  describe('annotations changed elsewhere (web)', () => {
    const appState = createAppState()
    const notice = () => wrapper.findComponent(ChangedElsewhereNotice)
    const announce = async (event: Partial<AnnotationChangeEvent>): Promise<void> => {
      const whole = { caseId: 1, variantId: 1, kind: 'star', elsewhere: true, ...event } as const
      for (const listener of listeners) listener(whole)
      await vi.advanceTimersByTimeAsync(20_000)
    }
    async function filterBy(change: Partial<typeof filtersCtx.filters.value>): Promise<void> {
      Object.assign(filtersCtx.filters.value, change)
      await wrapper.findComponent({ name: 'CohortFilterBar' }).vm.$emit('filter-change')
      await flushPromises()
      getVariants.mockClear()
    }

    // The runtime is looked up when a table starts, so it is mounted again as the web app.
    beforeEach(async () => {
      wrapper.unmount()
      ;(window as { __VARLENS_WEB__?: boolean }).__VARLENS_WEB__ = true
      wrapper = mount(CohortTable, {
        global: {
          plugins: [vuetify, pinia],
          provide: { [FiltersKey as symbol]: filtersCtx, [AppStateKey as symbol]: appState },
          stubs: {
            CohortDataTable: CohortDataTableStub,
            CohortFilterBar: true,
            AnnotationDialogs: true
          }
        }
      })
      await flushPromises()
      await table().vm.$emit('update:options')
      await flushPromises()
      getVariants.mockClear()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    })
    afterEach(() => {
      vi.useRealTimers()
      isRowMenuOpen.value = false
      delete (window as { __VARLENS_WEB__?: boolean }).__VARLENS_WEB__
    })

    it('a list filtered by them keeps its rows and says so', async () => {
      await filterBy({ starredOnly: true })
      await announce({})
      expect(queries()).toHaveLength(0)
      expect(notice().props('outOfDate')).toBe(true)

      notice().vm.$emit('refresh')
      await flushPromises()
      expect(queries()).toHaveLength(1)
      expect(notice().props('outOfDate')).toBe(false)
    })

    it('another filter makes the notice go', async () => {
      await filterBy({ starredOnly: true })
      await announce({})
      await filterBy({ starredOnly: false })
      expect(notice().props('outOfDate')).toBe(false)
    })

    it('a class or star needs no other rows without such a filter', async () => {
      await announce({ kind: 'acmg' })
      expect(queries()).toHaveLength(0)
      expect(notice().props('outOfDate')).toBe(false)
    })

    it.each<[string, Partial<typeof filtersCtx.filters.value>, string, boolean]>([
      ['a class, filtered by star', { starredOnly: true }, 'acmg', false],
      ['a class, filtered by class', { acmgClassifications: ['Benign'] }, 'acmg', true],
      ['a transcript, filtered by star', { starredOnly: true }, 'transcript', false],
      ['a transcript, filtered by gene', { geneSymbol: 'TTN' }, 'transcript', true],
      ['a transcript, filtered by effect', { funcs: ['stop_gained'] }, 'transcript', true],
      ['a deleted tag, of the unreviewed', { unreviewedHotOnly: true }, 'tag-list', true]
    ])('is marked only by what its filters read: %s', async (_name, filters, kind, out) => {
      await filterBy(filters)
      await announce({ kind: kind as AnnotationChangeEvent['kind'] })
      expect(notice().props('outOfDate')).toBe(out)
      // A list that may stay shows the new gene and effect; a marked one keeps its rows.
      expect(queries()).toHaveLength(kind === 'transcript' && !out ? 1 : 0)
    })

    it('a list found by a search keeps its rows when a transcript changes, and says so', async () => {
      filtersCtx.searchTerm.value = 'TTN'
      await filterBy({})
      await announce({ kind: 'transcript' })
      expect(queries()).toHaveLength(0)
      expect(notice().props('outOfDate')).toBe(true)
    })

    it('a list sorted by phenotype keeps its rows when the terms of a case change', async () => {
      await sortBy('phenotype_score')
      getVariants.mockClear()
      notifyPhenotypeChanged(5, 'hpo', true)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(queries()).toHaveLength(0)
      expect(notice().props('outOfDate')).toBe(true)
    })

    describe('the details panel of a row', () => {
      const open = { ...row('v7'), transcript: 'NM_1', genome_build: 'GRCh38', variant_type: 'snv' }
      const switched = { ...open, transcript: 'NM_2', gene_symbol: 'TTN' }
      const shown = () => appState.selectedPanelVariant.value
      beforeEach(() => (appState.selectedPanelVariant.value = open as never))
      afterEach(() => appState.closePanelWithoutAsking())

      it('follows a transcript although the list stays as it is', async () => {
        await filterBy({ geneSymbol: 'TTN' })
        getVariants.mockResolvedValue({ data: [row('v8'), switched], total_count: 2 })
        await announce({ kind: 'transcript' })
        expect(queries()).toEqual([
          expect.objectContaining({
            column_filters: {
              chr: { operator: '=', value: 'chr1' },
              pos: { operator: '=', value: 7 }
            }
          })
        ])
        expect(shown()).toMatchObject({ transcript: 'NM_2', gene_symbol: 'TTN' })
        expect(shownRows()).toEqual(['v0'])
      })

      it('follows it when its row is not on the page any more', async () => {
        getVariants.mockImplementation(async (params: Query) => ({
          data: params.column_filters === undefined ? [row('v0')] : [switched],
          total_count: 2
        }))
        await announce({ kind: 'transcript' })
        expect(shown()).toMatchObject({ transcript: 'NM_2' })
      })
    })

    it('a list filtered by a tag keeps its rows when tags change', async () => {
      await filterBy({ tagIds: [3] })
      await announce({ kind: 'tag' })
      expect(queries()).toHaveLength(0)
      expect(notice().props('outOfDate')).toBe(true)
    })

    it.each<[string, Partial<typeof filtersCtx.filters.value>, CaseChangeEvent]>([
      ['its panel', { activePanelIds: [7] }, { caseId: null, kind: 'panels', id: 7 }],
      [
        'its family',
        { inheritanceModes: ['de_novo'], analysisGroupId: 3 },
        { caseId: null, kind: 'families', id: 3 }
      ],
      [
        'any family, where none is chosen',
        { inheritanceModes: ['de_novo'] },
        { caseId: null, kind: 'families', id: 8 }
      ],
      ['a sex', { inheritanceModes: ['x_hemizygous'] }, { caseId: 5, kind: 'sex' }]
    ])('keeps its rows when somebody changes %s, and says so', async (_name, filters, event) => {
      await filterBy(filters)
      const change = async (changed: CaseChangeEvent): Promise<void> => {
        for (const listener of caseListeners) listener({ ...changed, elsewhere: true })
        await vi.advanceTimersByTimeAsync(20_000)
      }
      await change({ caseId: 5, kind: 'metadata' })
      await change({ caseId: null, kind: 'presets', id: event.id })
      expect(notice().props('outOfDate')).toBe(false)
      await change(event)
      expect(queries()).toHaveLength(0)
      expect(notice().props('outOfDate')).toBe(true)
      notice().vm.$emit('refresh')
      await flushPromises()
      expect(queries()).toHaveLength(1)
      expect(notice().props('outOfDate')).toBe(false)
    })

    it.each<[string, Partial<typeof filtersCtx.filters.value>, CaseChangeEvent]>([
      ['another panel', { activePanelIds: [7] }, { caseId: null, kind: 'panels', id: 8 }],
      [
        'a family, filtered by genotype',
        { inheritanceModes: ['homozygous'] },
        { caseId: null, kind: 'families', id: 3 }
      ],
      ['a sex, not filtered by inheritance', {}, { caseId: 5, kind: 'sex' }]
    ])('says nothing without need: %s', async (_name, filters, event) => {
      await filterBy(filters)
      for (const listener of caseListeners) listener({ ...event, elsewhere: true })
      await vi.advanceTimersByTimeAsync(20_000)
      expect(notice().props('outOfDate')).toBe(false)
    })

    it('a family whose parent is complete now was left out: says so', async () => {
      const list = (unfinished_members?: unknown[]) =>
        vi.fn(async () => [
          { id: 3, name: 'F3', group_type: 'family', unfinished_members }
        ]) as never
      window.api.analysisGroups.list = list([{ case_name: 'Dad', role: 'father' }])
      await filterBy({ inheritanceModes: ['de_novo'] })
      expect(notice().props('outOfDate')).toBe(false)
      window.api.analysisGroups.list = list()
      await useAnalysisGroups().loadGroups()
      await flushPromises()
      expect(queries()).toHaveLength(0)
      expect(notice().props('outOfDate')).toBe(true)
    })

    it('a family that was incomplete already when the list was read: says nothing', async () => {
      const list = (unfinished_members?: unknown[]) =>
        vi.fn(async () => [
          { id: 3, name: 'F3', group_type: 'family', unfinished_members }
        ]) as never
      window.api.analysisGroups.list = list()
      await useAnalysisGroups().loadGroups()
      window.api.analysisGroups.list = list([{ case_name: 'Dad', role: 'father' }])
      await filterBy({ inheritanceModes: ['de_novo'] })
      expect(notice().props('outOfDate')).toBe(false)
      window.api.analysisGroups.list = list()
      await useAnalysisGroups().loadGroups()
      await flushPromises()
      expect(notice().props('outOfDate')).toBe(true)
    })

    // Which rows a tag concerns only the server can tell.
    it('any number of tag changes loads the page once', async () => {
      for (let i = 0; i < 50; i++) {
        for (const listener of listeners) {
          listener({ caseId: i, variantId: i, kind: 'tag', elsewhere: true })
        }
      }
      expect(queries()).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(queries()).toHaveLength(1)
    })

    it('the rows are not exchanged under an open menu', async () => {
      isRowMenuOpen.value = true
      await announce({ kind: 'tag' })
      expect(queries()).toHaveLength(0)
      isRowMenuOpen.value = false
      await flushPromises()
      expect(queries()).toHaveLength(1)
    })
  })
})
