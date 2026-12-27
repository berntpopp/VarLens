import { computed, nextTick, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { withSetup } from '../../../utils/test-helpers'
import type { Variant } from '../../../../src/shared/types/api'

const mockVariants = ref<Variant[]>([])
const mockColumnFilters = ref<Record<string, unknown>>({})
const loadAnnotationsBatchSpy = vi.fn()
const annotationBuild = ref<string | null>(null)
const clearAnnotationCacheSpy = vi.fn()
const reloadForFilterChangeSpy = vi.fn()
const cancelDebounceSpy = vi.fn()
const querySpy = vi.fn().mockResolvedValue({ data: [], total_count: 0, unfiltered_count: 0 })
let headerColumnFilters: Record<string, unknown> | undefined
let fetchPage: (args: Record<string, unknown>) => Promise<unknown>

vi.mock('../../../../src/renderer/src/composables/useApiService', () => ({
  useApiService: () => ({
    api: {
      variants: {
        query: querySpy
      }
    }
  })
}))

vi.mock('../../../../src/renderer/src/composables/useAnnotations', () => ({
  useAnnotations: () => ({
    loadAnnotationsBatch: loadAnnotationsBatchSpy,
    build: () => annotationBuild.value,
    clearCache: clearAnnotationCacheSpy
  })
}))

vi.mock('../../../../src/renderer/src/composables/useColumnFilters', () => ({
  useColumnFilters: () => ({
    columnFilters: mockColumnFilters,
    getColumnFiltersParam: () => headerColumnFilters,
    clearAllColumnFilters: () => {
      if (Object.keys(mockColumnFilters.value).length > 0) {
        mockColumnFilters.value = {}
      }
    }
  })
}))

vi.mock('../../../../src/renderer/src/composables/useDebounce', () => ({
  useDebounce: <T extends (...args: never[]) => unknown>(fn: T) => ({
    debouncedFn: fn,
    cancel: cancelDebounceSpy
  })
}))

vi.mock('../../../../src/renderer/src/composables/useOffsetPagination', () => ({
  useOffsetPagination: (options: { fetchPage: typeof fetchPage }) => ({
    ...((fetchPage = options.fetchPage), {}),
    page: ref(1),
    itemsPerPage: ref(10),
    sortBy: ref([]),
    itemsPerPageOptions: [10, 25, 50],
    items: mockVariants,
    totalCount: ref(0),
    loading: ref(false),
    loadCachedPage: vi.fn(),
    reloadForFilterChange: reloadForFilterChangeSpy,
    resetSort: vi.fn(),
    resetState: vi.fn()
  })
}))

import { useVariantData } from '../../../../src/renderer/src/components/variant-table/useVariantData'

function makeVariant(id: number): Variant {
  return {
    id,
    chr: '1',
    pos: 100 + id,
    ref: 'A',
    alt: 'T'
  } as Variant
}

describe('useVariantData hidden-work gating', () => {
  let app: { unmount: () => void } | undefined

  beforeEach(() => {
    mockVariants.value = []
    mockColumnFilters.value = {}
    loadAnnotationsBatchSpy.mockReset()
    clearAnnotationCacheSpy.mockReset()
    reloadForFilterChangeSpy.mockReset()
    cancelDebounceSpy.mockReset()
  })

  afterEach(() => {
    app?.unmount()
    app = undefined
  })

  it('skips annotation hydration while inactive', async () => {
    const active = ref(false)
    const [, appInstance] = withSetup(() =>
      useVariantData({
        caseId: ref(1),
        filters: ref({}),
        active: computed(() => active.value),
        onCountsUpdate: vi.fn(),
        onSortUpdate: vi.fn()
      })
    )
    app = appInstance

    mockVariants.value = [makeVariant(1)]
    await nextTick()

    expect(loadAnnotationsBatchSpy).not.toHaveBeenCalled()
  })

  it('hydrates current variants once the table becomes active again', async () => {
    const active = ref(false)
    const [, appInstance] = withSetup(() =>
      useVariantData({
        caseId: ref(1),
        filters: ref({}),
        active: computed(() => active.value),
        onCountsUpdate: vi.fn(),
        onSortUpdate: vi.fn()
      })
    )
    app = appInstance

    mockVariants.value = [makeVariant(2)]
    await nextTick()
    active.value = true
    await nextTick()

    expect(loadAnnotationsBatchSpy).toHaveBeenCalledTimes(1)
    expect(loadAnnotationsBatchSpy).toHaveBeenCalledWith(1, [makeVariant(2)])
  })

  // The list of cases, which knows the build, may arrive after the rows (#577).
  it('loads the annotations again once the genome build of the case is known', async () => {
    annotationBuild.value = null
    const [, appInstance] = withSetup(() =>
      useVariantData({
        caseId: ref(1),
        filters: ref({}),
        active: computed(() => true),
        onCountsUpdate: vi.fn(),
        onSortUpdate: vi.fn()
      })
    )
    app = appInstance
    mockVariants.value = [makeVariant(3)]
    await nextTick()
    annotationBuild.value = 'GRCh38'
    await nextTick()
    expect(loadAnnotationsBatchSpy).toHaveBeenCalledTimes(2)
  })

  // #485: the export reuses buildQueryFilters, so it must be what the table sends.
  it('builds the same filters for the export as for the table query', async () => {
    headerColumnFilters = { cadd_phred: { operator: '>=', value: 25 } }
    const [data, appInstance] = withSetup(() =>
      useVariantData({
        caseId: ref(1),
        filters: ref({
          variant_type: 'sv',
          starred_only: true,
          active_panel_ids: [7],
          column_filters: { gene_symbol: { operator: '=', value: 'BRCA1' } }
        }),
        active: computed(() => true),
        onCountsUpdate: vi.fn(),
        onSortUpdate: vi.fn()
      })
    )
    app = appInstance

    await fetchPage({ offset: 0, limit: 10, sortBy: [], skipCount: false })

    expect(data.buildQueryFilters()).toEqual({
      variant_type: 'sv',
      starred_only: true,
      active_panel_ids: [7],
      column_filters: {
        cadd_phred: { operator: '>=', value: 25 },
        gene_symbol: { operator: '=', value: 'BRCA1' }
      }
    })
    expect(querySpy.mock.calls[0][1]).toEqual(data.buildQueryFilters())
    headerColumnFilters = undefined
  })

  it('counts with the case and the filters of the rows, not with those chosen meanwhile', async () => {
    querySpy.mockClear()
    const caseId = ref(1)
    const filters = ref({ cadd_min: 2 })
    const [, appInstance] = withSetup(() =>
      useVariantData({ caseId, filters, onCountsUpdate: vi.fn(), onSortUpdate: vi.fn() })
    )
    app = appInstance
    const page = fetchPage({ offset: 0, limit: 10, sortBy: [] }) as Promise<{
      count: () => Promise<number>
    }>
    filters.value.cadd_min = 25
    caseId.value = 2
    await (await page).count()

    expect(querySpy.mock.lastCall).toEqual([1, { cadd_min: 2 }, 0, 0])
  })

  it('does not trigger a duplicate reload when switching cases with active column filters', async () => {
    const caseId = ref(1)
    mockColumnFilters.value = { gene_symbol: { operator: '=', value: 'BRCA1' } }

    const [, appInstance] = withSetup(() =>
      useVariantData({
        caseId,
        filters: ref({}),
        active: computed(() => true),
        onCountsUpdate: vi.fn(),
        onSortUpdate: vi.fn()
      })
    )
    app = appInstance

    // Re-apply an active column filter on case 1 after initial mount cleared it.
    mockColumnFilters.value = { gene_symbol: { operator: '=', value: 'BRCA1' } }
    await nextTick()
    reloadForFilterChangeSpy.mockReset()
    cancelDebounceSpy.mockReset()

    // Switch to case 2: must cancel pending debounce and issue only one reload.
    caseId.value = 2
    await nextTick()
    await nextTick()

    expect(cancelDebounceSpy).toHaveBeenCalledTimes(1)
    expect(reloadForFilterChangeSpy).toHaveBeenCalledTimes(1)
  })
})
