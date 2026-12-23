import { ref, shallowRef, computed, watch, markRaw, onScopeDispose, toRaw, type Ref } from 'vue'
import type { AnnotationChangeEvent, Variant, VariantFilter } from '../../../../shared/types/api'
import type { ColumnFilterMeta } from '../../../../shared/types/column-filters'
import { useOffsetPagination, type CountState } from '../../composables/useOffsetPagination'
import { useAnnotations } from '../../composables/useAnnotations'
import { logService } from '../../services/LogService'
import { useColumnFilters } from '../../composables/useColumnFilters'
import { phenotypeChange } from '../../composables/phenotypeChanges'
import { useDebounce } from '../../composables/useDebounce'
import { useDeferredReload } from '../../composables/useDeferredReload'
import { useApiService } from '../../composables/useApiService'
import { activeMaxInternalAf } from '../../utils/filters/thresholds'
import { familyRevisionKey } from '../../composables/useAnalysisGroups'
import { panelRevisionKey } from '../../composables/usePanelRevision'
import { recheckPanelsAfterRows } from '../../queries/panels'
import { onTagsShown } from '../../queries/tag-use'
import { followTranscripts, withTranscript } from '../../queries/transcript-use'
import {
  familiesRead,
  readsTranscripts,
  useChangesElsewhere
} from '../../composables/useChangesElsewhere'
import { useCohortSummaryStale } from '../../composables/useSummaryFreshness'
import { isWebRuntime } from '../../utils/runtime-mode'
import { stripVueProxies } from '../../utils/stripVueProxies'
import { traceStart, traceEnd } from '../../services/PerfTrace'
import type { PerfBudgetKey } from '../../../../shared/config/perf-budgets'
import { unwrapIpcResult } from '../../../../shared/types/errors'
import { PHENOTYPE_SCORE_KEY } from '../../../../shared/sql/phenotype-score-sql'

export interface VariantCounts {
  /** Rows the filters keep, as last known; see `state`. */
  filtered: number
  total: number
  state: CountState
}

interface UseVariantDataOptions {
  caseId: Ref<number>
  filters: Ref<Omit<VariantFilter, 'case_id'>>
  active?: Ref<boolean>
  /** Optional external column metadata (e.g. from useFilterState). Avoids duplicate IPC call. */
  columnMeta?: Ref<ColumnFilterMeta[]>
  onCountsUpdate: (counts: VariantCounts) => void
  onSortUpdate: (hasSort: boolean) => void
  /** A menu is open on a row: the rows are not loaded anew just now. */
  isRowInUse?: () => boolean
}

/** A bulk change of tags elsewhere reloads the page, at most this often. */
const TAGS_RELOAD_MS = 2000

export function useVariantData(options: UseVariantDataOptions) {
  const {
    caseId,
    filters,
    active = ref(true),
    columnMeta: externalColumnMeta,
    onCountsUpdate,
    onSortUpdate,
    isRowInUse = () => false
  } = options
  const { api } = useApiService()

  // Flow-level tracing: track active user-flow trace across watchers
  let activeFlowTraceId: string | null = null
  let activeFlowBudget: PerfBudgetKey | undefined = undefined

  // Annotations
  const {
    loadAnnotationsBatch,
    clearCache: clearAnnotationCache,
    build: annotationBuild,
    outdatedCount,
    ...annotationMethods
  } = useAnnotations()

  // Column filters
  const columnFilterState = useColumnFilters()
  const { getColumnFiltersParam, clearAllColumnFilters } = columnFilterState

  // Serialized filter key — used to scope the prefetch cache so stale results
  // from a previous filter set are never served after a filter change. Editing
  // the genes of an active panel or a family changes the query too (revisions).
  const filterKey = computed(
    () =>
      `${JSON.stringify(toRaw(filters.value))}|${panelRevisionKey(filters.value.active_panel_ids)}|${familyRevisionKey(filters.value.inheritance_modes)}`
  )

  // Domain-specific state (declared before useOffsetPagination so fetchPage closure can capture them)
  const unfilteredCount = ref(0)
  const selectedVariantId = ref<number | null>(null)
  // Flag: request unfiltered count to be piggybacked on the next page load
  let needsUnfilteredCount = true
  let caseGeneration = 0
  // Bumped when the data changed: a cursor of an older response is not kept.
  let cursorGeneration = 0

  // Keyset paging (web/Postgres; shared/types/variant-paging.ts): remember the
  // cursor that resumes after each fetched page, keyed by the next page's
  // offset + filter/sort/page-size scope, so next-page loads and prefetches
  // seek instead of scanning OFFSET rows. Desktop ignores the cursor.
  const pageCursors = new Map<string, string>()
  const MAX_PAGE_CURSORS = 64

  // The filters of the table query; the export sends the same ones (#485).
  // Deep-cloned to strip Vue reactive proxies for IPC serialization.
  const buildQueryFilters = (): Omit<VariantFilter, 'case_id'> => {
    const colFilters = getColumnFiltersParam()
    const rawFilters = filters.value
    return stripVueProxies({
      ...rawFilters,
      ...(colFilters !== undefined || rawFilters.column_filters !== undefined
        ? {
            // Merge: header filters first, DSL filters override for same column
            column_filters: {
              ...(colFilters ?? {}),
              ...(rawFilters.column_filters ?? {})
            }
          }
        : {})
    })
  }

  // Shared offset pagination
  const {
    page,
    itemsPerPage,
    sortBy,
    itemsPerPageOptions,
    items: variants,
    totalCount,
    resultCount,
    countState,
    loading,
    error: loadError,
    loadCachedPage: loadCachedPage,
    reloadForFilterChange,
    forgetOtherPages,
    refetchCurrentPage,
    refetchFromFirstPage,
    resetSort,
    resetState
  } = useOffsetPagination<Variant>({
    urlSortRoute: 'case',
    fetchPage: async ({ offset, limit, sortBy: sortItems }) => {
      if (!api) {
        logService.warn('API not available - running outside Electron', 'variants')
        return { data: [] }
      }

      const queriedCase = caseId.value
      const plainFilters = buildQueryFilters()
      const shouldFetchUnfiltered = needsUnfilteredCount
      const requestGeneration = caseGeneration
      const requestCursorGeneration = cursorGeneration
      const cursorScope = `${caseId.value}|${limit}|${JSON.stringify(sortItems)}|${JSON.stringify(plainFilters)}|${panelRevisionKey(plainFilters.active_panel_ids)}`
      const result = unwrapIpcResult(
        await api.variants.query(
          queriedCase,
          plainFilters,
          offset,
          limit,
          sortItems,
          true, // the total is a request of its own (`count`)
          shouldFetchUnfiltered,
          pageCursors.get(`${cursorScope}@${offset}`) ?? ''
        )
      )
      if (requestGeneration === caseGeneration) {
        if (result.next_cursor !== undefined && requestCursorGeneration === cursorGeneration) {
          if (pageCursors.size >= MAX_PAGE_CURSORS) pageCursors.clear()
          pageCursors.set(`${cursorScope}@${offset + limit}`, result.next_cursor)
        }

        if (shouldFetchUnfiltered && result.unfiltered_count !== undefined) {
          unfilteredCount.value = result.unfiltered_count
          needsUnfilteredCount = false
        }
      }

      const total = result.counted ? result.total_count : undefined
      return {
        data: markRaw(result.data),
        total,
        // A page of no rows: only the count is read.
        count: async () =>
          unwrapIpcResult(await api.variants.query(queriedCase, plainFilters, 0, 0)).total_count
      }
    },
    onSortChange: onSortUpdate,
    // Header filters scope the request too (as in the cohort table); the reload
    // watcher below stays on `filterKey` so header-filter typing stays debounced.
    filterKey: computed(
      () => filterKey.value + JSON.stringify(columnFilterState.columnFilters.value)
    ),
    prefetchEnabled: active,
    onDataChanged: () => {
      cursorGeneration++
      pageCursors.clear()
    },
    onListReplaced: () => markUpToDate(),
    onPageSettled: () => recheckPanelsAfterRows(filters.value.active_panel_ids)
  })

  /** The filters or the order read what changed: rows may come, go or move. */
  function listReads({ kind, global }: Pick<AnnotationChangeEvent, 'kind' | 'global'>): boolean {
    const f = filters.value
    const is = (...kinds: Array<typeof kind>): boolean => kind === 'any' || kinds.includes(kind)
    // Comments count in both scopes; global stars and classes only in the "All" scope.
    const isInScope = global === undefined || f.annotation_scope === 'all'
    return (
      (is('tag', 'tag-list') && global === undefined && (f.tag_ids?.length ?? 0) > 0) ||
      (is('comment') && f.has_comment === true) ||
      (is('star') && isInScope && f.starred_only === true) ||
      (is('acmg') && isInScope && (f.acmg_classifications?.length ?? 0) > 0) ||
      (is('transcript') &&
        readsTranscripts({
          texts: [f.gene_symbol, f.search_query, f.consequence],
          terms: [f.consequences, f.funcs],
          modes: f.inheritance_modes,
          columns: buildQueryFilters().column_filters,
          sortBy: sortBy.value
        }))
    )
  }
  const { isOutOfDate, markUpToDate, noteChange } = useChangesElsewhere({
    caseId: () => caseId.value,
    dependsOn: listReads,
    filteredBy: () => ({
      panels: filters.value.active_panel_ids ?? [],
      families: familiesRead(filters.value.analysis_group_id, filters.value.inheritance_modes)
    }),
    tags: {
      readsRowsItself: true,
      forgetOtherPages,
      reloadPage: () => refetchCurrentPage(),
      canReload: () => active.value && !isRowInUse(),
      intervalMs: TAGS_RELOAD_MS
    }
  })

  // Phenotype scores are cells of the loaded pages.
  watch(phenotypeChange, (change) => {
    if (change?.elsewhere !== true || (change.caseId ?? caseId.value) !== caseId.value) return
    const { column_filters: columns, inheritance_modes: modes } = buildQueryFilters()
    noteChange(
      sortBy.value.some(({ key }) => key === PHENOTYPE_SCORE_KEY) ||
        columns?.[PHENOTYPE_SCORE_KEY] !== undefined ||
        (change.input === 'sex' && (modes?.length ?? 0) > 0)
    )
  })

  /** Saved in this tab, in the table or in the details panel: a filter on it loads the list again. */
  function annotationSaved(): void {
    if (!isWebRuntime()) return
    if ((['star', 'comment', 'acmg'] as const).some((kind) => listReads({ kind }))) {
      void refetchCurrentPage()
    }
  }
  const unsubscribe = isWebRuntime()
    ? api?.variants.onAnnotationChanged?.((event) => {
        const isOwn = event.elsewhere !== true && event.caseId === caseId.value
        // A switched transcript is reported by the details panel.
        const isReported = event.kind === 'tag' || event.kind === 'transcript'
        if (isOwn && !isReported && listReads(event)) void refetchCurrentPage()
      })
    : undefined
  onScopeDispose(() => unsubscribe?.())

  // A page on its way may have been read before the change: then its rows count as shown.
  onTagsShown(
    (ofCase, variantId) =>
      ofCase === caseId.value && (loading.value || variants.value.some((v) => v.id === variantId))
  )

  followTranscripts({
    isShown: (variantId) => variants.value.some((v) => v.id === variantId),
    show: (variantId, fields) =>
      (variants.value = markRaw(withTranscript(variants.value, variantId, fields)))
  })

  // Use external columnMeta if provided (from useFilterState), otherwise internal ref
  const columnMeta = externalColumnMeta ?? shallowRef<ColumnFilterMeta[]>([])

  // Row props for zebra striping and selection highlighting
  const getRowProps = ({ item, index }: { item: Variant; index: number }) => {
    let className = ''
    if (index % 2 === 1) className = 'variant-row--striped'
    const selected = item.id === selectedVariantId.value
    if (selected) {
      className = className ? className + ' variant-row--selected' : 'variant-row--selected'
    }
    // a11y: expose the selected row and make it the focus-return target
    return selected
      ? { class: className, 'aria-current': 'true', tabindex: 0 }
      : { class: className }
  }

  // Update counts when variants load. Watch both totals: a case switch can land
  // on the same filtered total while the unfiltered total changes.
  watch([resultCount, unfilteredCount, countState], ([filtered, total, state]) => {
    onCountsUpdate({ filtered, total, state })
  })

  // Work requested while hidden (KeepAlive / Shortlist tab) is replayed on show (P0-3).
  const { requestReload, markPending, isPending } = useDeferredReload(active, reloadForFilterChange)

  // Debounced reload when per-column filters change (declared before caseId
  // watcher so case switches can cancel pending timers and ignore the empty
  // object created by clearAllColumnFilters).
  const { debouncedFn: debouncedColumnFilterReload, cancel: cancelColumnFilterReload } =
    useDebounce(reloadForFilterChange, 300)
  let clearedColumnFiltersRef: unknown = null

  // Reset state on case change; unfiltered count is fetched with the first page load
  watch(
    caseId,
    (newCaseId, oldCaseId) => {
      caseGeneration++
      selectedVariantId.value = null
      cancelColumnFilterReload?.()
      clearAllColumnFilters()
      clearedColumnFiltersRef = columnFilterState.columnFilters.value
      pageCursors.clear()

      if (newCaseId !== undefined && newCaseId !== 0) {
        if (import.meta.env.DEV) {
          if (activeFlowTraceId !== null) {
            traceEnd(activeFlowTraceId, activeFlowBudget)
          }
          activeFlowTraceId = traceStart('case-switch')
          activeFlowBudget = 'CASE_SWITCH'
        }
        resetState()
        clearAnnotationCache()
        needsUnfilteredCount = true
        // The initial mount is loaded by Vuetify's first update:options; any
        // later case switch must issue its own query (now or when visible).
        if (oldCaseId !== undefined) void requestReload()
      }
    },
    { immediate: true }
  )

  // Reload when filters change (serialized key avoids deep reactive traversal)
  watch(filterKey, () => {
    if (!active.value) {
      markPending()
      return
    }
    if (import.meta.env.DEV) {
      if (activeFlowTraceId !== null) {
        traceEnd(activeFlowTraceId, activeFlowBudget)
      }
      activeFlowTraceId = traceStart('filter-apply')
      activeFlowBudget = 'FILTER_APPLY'
    }
    reloadForFilterChange()
  })

  watch(columnFilterState.columnFilters, (newVal) => {
    if (clearedColumnFiltersRef !== null && newVal === clearedColumnFiltersRef) {
      clearedColumnFiltersRef = null
      return
    }
    clearedColumnFiltersRef = null
    if (!active.value) {
      markPending()
      return
    }
    debouncedColumnFilterReload()
  })

  // Load annotations when the rows change, when another session changed some,
  // and when the case's genome build becomes known: the global annotations
  // belong to one build (#577).
  watch(
    [variants, annotationBuild, outdatedCount],
    async ([newVariants]) => {
      if (!active.value) return
      if (newVariants.length > 0 && caseId.value !== undefined && caseId.value !== 0) {
        await loadAnnotationsBatch(caseId.value, newVariants)
      }
      // Flow complete: data fetched + annotations hydrated
      if (import.meta.env.DEV && activeFlowTraceId !== null) {
        traceEnd(activeFlowTraceId, activeFlowBudget)
        activeFlowTraceId = null
      }
    },
    { immediate: true }
  )

  watch(
    active,
    async (isActive) => {
      // A pending reload replaces the rows; the variants watcher hydrates those.
      if (!isActive || isPending()) return
      if (variants.value.length === 0 || caseId.value === undefined || caseId.value === 0) return
      await loadAnnotationsBatch(caseId.value, variants.value)
    },
    { immediate: false }
  )

  // The carrier frequency and carrier cap read the cohort summary (#555):
  // say when it is being rebuilt, and reload a query that filters on them.
  const usesSummaryFigures = (): boolean =>
    activeMaxInternalAf(filters.value.max_internal_af) !== null ||
    (filters.value.carrier_count_max ?? 0) >= 1
  const cohortSummaryStale = useCohortSummaryStale(() => {
    if (usesSummaryFigures()) void refetchFromFirstPage()
  })
  const summaryStale = computed(() => cohortSummaryStale.value && usesSummaryFigures())

  return {
    // Table state
    variants,
    totalCount,
    countState,
    loading,
    /** Last query failure; rows/count from the previous success stay visible (#530). */
    loadError,
    page,
    itemsPerPage,
    sortBy,
    itemsPerPageOptions,
    selectedVariantId,
    columnMeta,
    /** The query filters on summary figures that are being rebuilt. */
    summaryStale,
    /** The query filters on annotations that were changed elsewhere since. */
    isOutOfDate,
    /** Call after a save in the table. */
    annotationSaved,

    // Methods
    loadCachedPage,
    /** The data changed (annotation, transcript, triage): ask the backend again. */
    refetchCurrentPage,
    buildQueryFilters,
    resetSort,
    getRowProps,

    // Column filters (pass through)
    ...columnFilterState,

    // Annotations (pass through)
    ...annotationMethods,
    loadAnnotationsBatch,
    clearAnnotationCache
  }
}
