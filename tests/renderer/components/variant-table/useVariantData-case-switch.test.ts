/**
 * Regression: P0-3 stuck skeleton (ui-ux-audit-2026-10-06).
 *
 * Case A → Cohort → pick case B in the sidebar → SNV/Indel tab showed a
 * skeleton forever and never queried. The case switch happened while the
 * table was hidden (KeepAlive-deactivated / Shortlist tab), `resetState()`
 * cleared rows and set loading, and nothing ever issued the query because
 * Vuetify's `update:options` does not fire when page/sort are unchanged.
 *
 * Uses the real useOffsetPagination so the behaviour boundary (which queries
 * reach the API) is what is asserted.
 */
import { nextTick, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { withSetup, flushPromises } from '../../../utils/test-helpers'
import type { Variant, VariantFilter } from '../../../../src/shared/types/api'
import { useSettingsStore } from '../../../../src/renderer/src/stores/settingsStore'

const queryMock = vi.fn()

vi.mock('../../../../src/renderer/src/composables/useApiService', () => ({
  useApiService: () => ({ api: { variants: { query: queryMock } } })
}))

vi.mock('../../../../src/renderer/src/composables/useAnnotations', () => ({
  useAnnotations: () => ({
    loadAnnotationsBatch: vi.fn(),
    build: () => null,
    clearCache: vi.fn()
  })
}))

import { useVariantData } from '../../../../src/renderer/src/components/variant-table/useVariantData'

function rowsFor(caseId: number): Variant[] {
  return [{ id: caseId * 100, case_id: caseId, chr: '1', pos: 1, ref: 'A', alt: 'T' } as Variant]
}

function ok<T>(data: T): T {
  return data
}

describe('useVariantData case switch while hidden (P0-3)', () => {
  let app: { unmount: () => void } | undefined

  beforeEach(() => {
    setActivePinia(createPinia())
    useSettingsStore().prefetchEnabled = false
    // Every page is full with its one row, so that only a count tells the total.
    useSettingsStore().itemsPerPage = 1
    queryMock.mockReset()
    queryMock.mockImplementation(async (caseId: number) =>
      ok({ data: rowsFor(caseId), total_count: caseId * 10, unfiltered_count: caseId * 10 })
    )
  })

  afterEach(() => {
    app?.unmount()
    app = undefined
  })

  function setup() {
    const caseId = ref(1)
    const filters = ref<Omit<VariantFilter, 'case_id'>>({ variant_type: 'snv' })
    const active = ref(true)
    const onCountsUpdate = vi.fn()
    const [data, appInstance] = withSetup(() =>
      useVariantData({ caseId, filters, active, onCountsUpdate, onSortUpdate: vi.fn() })
    )
    app = appInstance
    return { caseId, filters, active, data, onCountsUpdate }
  }

  /** Requests for rows; the total is asked for with a request of no rows. */
  const pageQueries = () => queryMock.mock.calls.filter((c) => c[3] !== 0)
  const queriedCases = () => pageQueries().map((c) => c[0] as number)

  it('queries the new case when the table becomes visible again', async () => {
    const { caseId, active, data } = setup()
    await data.loadCachedPage() // initial Vuetify update:options
    expect(data.variants.value.map((v) => v.case_id)).toEqual([1])

    active.value = false // navigate to Cohort (KeepAlive deactivates)
    caseId.value = 2 // pick case B in the sidebar
    await flushPromises()

    active.value = true // land back on the SNV/Indel tab
    await flushPromises()

    expect(queriedCases()).toContain(2)
    expect(data.loading.value).toBe(false)
    expect(data.variants.value.map((v) => v.case_id)).toEqual([2])
    expect(data.totalCount.value).toBe(20)
  })

  it('reloads on a visible case switch without relying on update:options', async () => {
    const { caseId, data } = setup()
    await data.loadCachedPage()

    caseId.value = 2
    await flushPromises()

    expect(queriedCases()).toEqual([1, 2])
    expect(data.loading.value).toBe(false)
    expect(data.variants.value.map((v) => v.case_id)).toEqual([2])
  })

  it('applies filter changes made while hidden once visible again', async () => {
    const { filters, active, data } = setup()
    await data.loadCachedPage()

    active.value = false
    filters.value = { variant_type: 'snv', search_query: 'BRCA2' }
    await nextTick()
    expect(pageQueries()).toHaveLength(1)

    active.value = true
    await flushPromises()

    expect(pageQueries()).toHaveLength(2)
    expect(pageQueries()[1][1]).toMatchObject({ search_query: 'BRCA2' })
  })

  it('reloads the current page in place without resetting to page 1 when hidden', async () => {
    const { active, data } = setup()
    await data.loadCachedPage()
    data.page.value = 4
    await data.loadCachedPage()
    queryMock.mockClear()

    active.value = false
    await data.refetchCurrentPage()
    expect(data.page.value).toBe(4)
    expect(pageQueries()).toHaveLength(1)

    active.value = true
    await flushPromises()
    expect(data.page.value).toBe(4)
    expect(pageQueries()).toHaveLength(1)
  })

  it('reports the new case unfiltered total, not the previous case total', async () => {
    const { caseId, data, onCountsUpdate } = setup()
    await data.loadCachedPage()
    queryMock.mockImplementation(async (id: number) =>
      // Same filtered total as case 1 so the totalCount watcher alone would not fire.
      ok({ data: rowsFor(id), total_count: 10, unfiltered_count: 99 })
    )
    caseId.value = 2
    await flushPromises()

    expect(onCountsUpdate).toHaveBeenLastCalledWith({ filtered: 10, total: 99, state: 'known' })
  })

  it('shows the rows while the count runs and after it failed', async () => {
    let failCount!: (error: Error) => void
    queryMock.mockImplementation((id: number, _filters, _offset, limit: number) =>
      limit === 0
        ? new Promise((_, reject) => (failCount = reject))
        : Promise.resolve({ data: rowsFor(id), total_count: 0, unfiltered_count: 99 })
    )
    const { data, onCountsUpdate } = setup()
    await data.loadCachedPage()
    expect(data.variants.value).toHaveLength(1)
    expect(data.loading.value).toBe(false)
    expect(data.countState.value).toBe('counting')

    failCount(new Error('canceling statement due to statement timeout'))
    await flushPromises()
    expect(data.variants.value).toHaveLength(1)
    expect(data.loadError.value).toBeNull()
    expect(onCountsUpdate.mock.lastCall?.[0]).toMatchObject({ total: 99, state: 'unavailable' })
  })

  it('guards unfilteredCount against out-of-order query responses on case switch (#665)', async () => {
    let resolveCase1!: (val: unknown) => void
    let resolveCase2!: (val: unknown) => void

    queryMock.mockImplementation((id: number, _filters, _offset, limit: number) => {
      if (limit === 0) return Promise.resolve(ok({ data: [], total_count: id * 10 }))
      if (id === 1) {
        return new Promise((resolve) => {
          resolveCase1 = () =>
            resolve(ok({ data: rowsFor(1), total_count: 10, unfiltered_count: 100 }))
        })
      }
      if (id === 2) {
        return new Promise((resolve) => {
          resolveCase2 = () =>
            resolve(ok({ data: rowsFor(2), total_count: 20, unfiltered_count: 200 }))
        })
      }
      return Promise.resolve(ok({ data: [], total_count: 0, unfiltered_count: 0 }))
    })

    const { caseId, data, onCountsUpdate } = setup()
    void data.loadCachedPage()
    await nextTick()

    // Switch to case 2 while case 1 query is still pending
    caseId.value = 2
    await flushPromises()

    // Case 2 resolves first
    resolveCase2(null)
    await flushPromises()
    expect(onCountsUpdate).toHaveBeenLastCalledWith({ filtered: 20, total: 200, state: 'known' })

    // Now Case 1 slow response arrives out-of-order
    resolveCase1(null)
    await flushPromises()

    // Case 1 response MUST NOT overwrite Case 2 counts!
    expect(onCountsUpdate).toHaveBeenLastCalledWith({ filtered: 20, total: 200, state: 'known' })
  })

  it('guards unfilteredCount against out-of-order query responses on A -> B -> A switch (#665)', async () => {
    let resolveVisit1CaseA!: (val: unknown) => void
    let resolveCaseB!: (val: unknown) => void
    let resolveVisit2CaseA!: (val: unknown) => void
    let queryCall = 0

    queryMock.mockImplementation((id: number, _filters, _offset, limit: number) => {
      if (limit === 0) return Promise.resolve(ok({ data: [], total_count: id === 2 ? 20 : 15 }))
      queryCall++
      if (id === 1 && queryCall === 1) {
        return new Promise((resolve) => {
          resolveVisit1CaseA = () =>
            resolve(ok({ data: rowsFor(1), total_count: 10, unfiltered_count: 999 }))
        })
      }
      if (id === 2) {
        return new Promise((resolve) => {
          resolveCaseB = () =>
            resolve(ok({ data: rowsFor(2), total_count: 20, unfiltered_count: 200 }))
        })
      }
      if (id === 1 && queryCall > 2) {
        return new Promise((resolve) => {
          resolveVisit2CaseA = () =>
            resolve(ok({ data: rowsFor(1), total_count: 15, unfiltered_count: 250 }))
        })
      }
      return Promise.resolve(ok({ data: [], total_count: 0, unfiltered_count: 0 }))
    })

    const { caseId, data, onCountsUpdate } = setup()
    void data.loadCachedPage()
    await nextTick()

    // Switch A -> B
    caseId.value = 2
    await flushPromises()

    // Case B resolves
    resolveCaseB(null)
    await flushPromises()
    expect(onCountsUpdate).toHaveBeenLastCalledWith({ filtered: 20, total: 200, state: 'known' })

    // Switch B -> A
    caseId.value = 1
    await flushPromises()

    // Visit 2 to Case A resolves with unfiltered_count: 250
    resolveVisit2CaseA(null)
    await flushPromises()
    expect(onCountsUpdate).toHaveBeenLastCalledWith({ filtered: 15, total: 250, state: 'known' })

    // Visit 1 to Case A resolves late with stale unfiltered_count: 999
    resolveVisit1CaseA(null)
    await flushPromises()

    // unfilteredCount MUST remain 250 (not overwritten by stale 999)
    expect(onCountsUpdate).toHaveBeenLastCalledWith({ filtered: 15, total: 250, state: 'known' })
  })
})
