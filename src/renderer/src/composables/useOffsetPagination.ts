/**
 * Shared composable for offset-based pagination with v-data-table-server.
 *
 * Replaces cursor-based pagination. Uses simple OFFSET = (page - 1) * limit.
 * Maps directly to Vuetify's page-number model — no cursor cache or gap-filling.
 *
 * The total is a request of its own, sent once the rows are on screen: counting
 * a cohort can take far longer than reading a page of it, and may hit the
 * server's time limit. A slow or failed count never holds back or hides rows.
 *
 * DRY: Both case (VariantTable) and cohort (CohortTable) views use this composable.
 */

import { ref, shallowRef, watch, computed, type Ref } from 'vue'
import { useSettingsStore } from '../stores/settingsStore'
import { APP_CONFIG } from '../../../shared/config'
import { logService } from '../services/LogService'
import { formatError } from '../utils/ipc-result'
import { createPageCache, runWhenIdle } from './pageCache'
import { useViewStatePending, type ViewRoute } from './useUrlState'
import { useSortUrlParam } from './useViewUrlBindings'

export interface SortItem {
  key: string
  order: boolean | 'asc' | 'desc'
}

/** Normalized sort item with strict 'asc'/'desc' order (IPC-safe). */
export interface NormalizedSortItem {
  key: string
  order: 'asc' | 'desc'
}

/** Normalize Vuetify's boolean sort orders to 'asc'/'desc' for IPC safety. */
const normalizeOrder = (order: SortItem['order']): 'asc' | 'desc' => {
  if (order === 'desc' || order === false) return 'desc'
  return 'asc'
}

const normalizeSortBy = (items: SortItem[]): NormalizedSortItem[] =>
  items.map(({ key, order }) => ({ key, order: normalizeOrder(order) }))

export interface OffsetPageResult<T> {
  data: T[]
  /** The rows of all pages, when reading this one told it. */
  total?: number
  /**
   * Count the rows of all pages for the filters this page was read with, whatever the
   * filters are by now. Not asked when a short page tells it.
   */
  count?: () => Promise<number>
}

/** `counting`: the rows are on screen, their total is not known yet. */
export type CountState = 'known' | 'counting' | 'unavailable'

export interface UseOffsetPaginationOptions<T> {
  /** Fetch a single page. sortBy is already normalized to 'asc'/'desc' (IPC-safe). */
  fetchPage: (params: {
    offset: number
    limit: number
    sortBy: NormalizedSortItem[]
  }) => Promise<OffsetPageResult<T>>
  /** Called when sort state changes (e.g. to update "has sort" indicator) */
  onSortChange?: (hasSort: boolean) => void
  /** Additional gate for background prefetch work while a kept-alive view is hidden. */
  prefetchEnabled?: Ref<boolean>
  /**
   * Serialized filter key. When provided, it is included in prefetch cache keys
   * so that cached results from a previous filter set are never served after a
   * filter change. The cache is also cleared automatically when this value changes.
   */
  filterKey?: Ref<string>
  /**
   * Mirror sort keys into the URL query (`?sort=`) for this view. Page queries
   * also wait while the view's URL state is still being applied (one query on open).
   */
  urlSortRoute?: ViewRoute
  /**
   * Called when the underlying data changed (the refetch* methods), before the
   * new request: drop whatever was derived from earlier responses, such as
   * keyset cursors.
   */
  onDataChanged?: () => void
  /** Called when another list is asked for, or the same one after a data change. */
  onListReplaced?: () => void
  /** Called when the requested page is on screen, or its request has failed. */
  onPageSettled?: () => void
}

export function useOffsetPagination<T>(options: UseOffsetPaginationOptions<T>) {
  const settingsStore = useSettingsStore()

  // Table state — bind to v-data-table-server via v-model
  const page = ref(1)
  const itemsPerPage = ref(settingsStore.itemsPerPage)
  const sortBy = ref<SortItem[]>([])
  if (options.urlSortRoute !== undefined) useSortUrlParam(options.urlSortRoute, sortBy)
  const viewStatePending =
    options.urlSortRoute === undefined ? null : useViewStatePending(options.urlSortRoute)
  let heldLoad = false
  const itemsPerPageOptions = [...APP_CONFIG.ITEMS_PER_PAGE_OPTIONS]

  // Result state
  const items = shallowRef<T[]>([]) as Ref<T[]>
  /** Rows the pager may page through: the total, or a lower bound while that is unknown. */
  const totalCount = ref(0)
  /** The last total that was known; the current one when `countState` is `known`. */
  const resultCount = ref(0)
  const countState = ref<CountState>('known')
  const loading = ref(true)
  const error = ref<Error | null>(null)

  // Sort change detection (prevents spurious reloads on reference changes)
  let prevSortSerialized = ''

  // Known total of the current filters: page navigation does not count again.
  // Invalidated via resetCount() when filters change.
  let cachedTotalCount: number | null = null

  // Page cache (LRU, reads do not evict): fetched and prefetched pages keyed
  // by offset + page size + sort + filter key, so prev/next/back navigation
  // within one filter set is served without a round trip. Cleared on any
  // filter, sort or page-size change and on every reload.
  const pageCache = createPageCache<Promise<OffsetPageResult<T>>>(8)

  function buildPrefetchKey(offset: number): string {
    const sortKey = JSON.stringify(normalizeSortBy(sortBy.value))
    const fKey = options.filterKey?.value ?? ''
    return `${offset}:${itemsPerPage.value}:${sortKey}:${fKey}`
  }

  const prefetchAllowed = (): boolean =>
    settingsStore.prefetchEnabled && options.prefetchEnabled?.value !== false

  /** Fire-and-forget: fetch one page into the cache. */
  function prefetchPage(offset: number): void {
    if (offset < 0 || offset >= totalCount.value) return
    const key = buildPrefetchKey(offset)
    if (pageCache.has(key)) return
    const promise = options
      .fetchPage({
        offset,
        limit: itemsPerPage.value,
        sortBy: normalizeSortBy(sortBy.value)
      })
      .catch((err) => {
        // Drop failed entries so the normal fetch path runs when requested
        if (pageCache.get(key) === promise) pageCache.delete(key)
        throw err
      })
    // Nobody may ever ask for this page: its failure is then not an unhandled
    // rejection. A reader of the cached promise still sees it.
    promise.catch(() => undefined)
    pageCache.set(key, promise)
  }

  /** After a page settles, warm the next and previous pages when idle. */
  function prefetchAdjacentPages(): void {
    if (!prefetchAllowed()) return
    runWhenIdle(() => {
      if (!prefetchAllowed() || loading.value) return
      const offset = (page.value - 1) * itemsPerPage.value
      prefetchPage(offset + itemsPerPage.value)
      prefetchPage(offset - itemsPerPage.value)
    })
  }

  // Sync items-per-page to settings store and invalidate prefetch cache
  watch(itemsPerPage, (v) => {
    settingsStore.itemsPerPage = v
    pageCache.clear()
  })

  // Clear prefetch cache when filter key changes so stale pre-fetched results
  // are never served after a filter change.
  if (options.filterKey) {
    watch(options.filterKey, () => {
      pageCache.clear()
      options.onListReplaced?.()
    })
  }

  // ─── Request ordering ─────────────────────────────────────────────────────
  // Several sources can call loadCachedPage concurrently (Vuetify update:options,
  // filter watchers, case switches). Every call gets a monotonically
  // increasing id; only the most recent call may commit results or clear the
  // loading flag (latest-request-wins, same pattern as useShortlistQuery).
  // The transport has no abort support, so stale responses are dropped.
  let latestRequestId = 0
  // An identical request already in flight is joined instead of re-issued,
  // except after a data change (see dropPreChangeResults).
  let inFlight: { signature: string; promise: Promise<void> } | null = null
  // Filter key of the most recently issued request (see reloadIfFiltersChanged).
  let lastIssuedFilterKey: string | undefined

  // Bumped when the rows to count change: only the count of the current ones counts.
  let countGeneration = 0
  let countRequested = false
  // The data changed, not the filters: the old total stays on screen until it is counted again.
  let keepsOldTotal = false

  const setTotal = (total: number): void => {
    cachedTotalCount = total
    keepsOldTotal = false
    totalCount.value = total
    resultCount.value = total
    countState.value = 'known'
  }

  async function requestCount(count: () => Promise<number>): Promise<void> {
    countRequested = true
    const generation = countGeneration
    try {
      const total = await count()
      if (generation !== countGeneration || cachedTotalCount !== null) return
      if (!Number.isFinite(total) || total < 0) throw new Error(`Invalid total: ${total}`)
      setTotal(total)
    } catch (err) {
      if (generation !== countGeneration || cachedTotalCount !== null) return
      countState.value = 'unavailable'
      logService.warn(
        `Counting the rows failed: ${formatError(err, 'unknown error')}`,
        'pagination'
      )
    }
  }

  /** No new rows came for the count that was dropped: it is not coming either. */
  const dropPendingCount = (): void => {
    if (countState.value === 'counting') countState.value = 'unavailable'
  }

  /** Settle or ask for the total, now that the rows at `offset` are on screen. */
  const updateTotal = (offset: number, result: OffsetPageResult<T>, limit: number): void => {
    if (cachedTotalCount !== null) {
      totalCount.value = cachedTotalCount
      return
    }
    if (result.total !== undefined) {
      setTotal(result.total)
      return
    }
    const rowCount = result.data.length
    // A page that is not full is the last one.
    if (rowCount < limit && (rowCount > 0 || offset === 0)) {
      setTotal(offset + rowCount)
      return
    }
    // One row more than seen so far keeps the next page within reach. An empty page
    // is behind the last one: without a total, step back to the page before it.
    const seen = countRequested || keepsOldTotal ? totalCount.value : 0
    if (rowCount > 0) totalCount.value = Math.max(seen, offset + rowCount + 1)
    else if (countState.value === 'unavailable') totalCount.value = offset
    if (!countRequested && result.count !== undefined) {
      if (!keepsOldTotal) countState.value = 'counting'
      void requestCount(result.count)
    }
  }

  async function runRequest(requestId: number, offset: number): Promise<void> {
    const key = buildPrefetchKey(offset)
    const limit = itemsPerPage.value
    const isCurrent = (): boolean => requestId === latestRequestId

    try {
      // Serve from the page cache first (kept for later revisits)
      const cached = pageCache.get(key)
      if (cached) {
        try {
          const result = await cached
          if (!isCurrent()) return
          items.value = result.data
          updateTotal(offset, result, limit)
          error.value = null
          prefetchAdjacentPages()
          return
        } catch (e) {
          logService.warn(
            'Prefetch failed, falling back to normal fetch: ' + formatError(e, 'unknown error'),
            'pagination'
          )
          if (!isCurrent()) return
        }
      }

      const result = await options.fetchPage({
        offset,
        limit,
        sortBy: normalizeSortBy(sortBy.value)
      })
      if (!isCurrent()) return

      items.value = result.data
      updateTotal(offset, result, limit)
      error.value = null
      pageCache.set(key, Promise.resolve(result))
      prefetchAdjacentPages()
    } catch (err) {
      if (!isCurrent()) return
      // Keep the previous rows and total visible; surface the error instead.
      // unwrapIpcResult throws a plain SerializableError, so String(err)
      // would surface "[object Object]" in the table's error banner.
      if (cachedTotalCount === null && !countRequested) dropPendingCount()
      error.value = err instanceof Error ? err : new Error(formatError(err, 'Failed to load data.'))
    } finally {
      if (isCurrent()) {
        loading.value = false
        options.onPageSettled?.()
      }
    }
  }

  /**
   * Show the current page, from the page cache when it was fetched before.
   * Use as @update:options handler, never after a data change (refetch*).
   * Reads page/sortBy/itemsPerPage from reactive refs (set by Vuetify v-model).
   */
  const loadCachedPage = (): Promise<void> => {
    if (viewStatePending?.value === true) {
      heldLoad = true
      return Promise.resolve()
    }
    // A page or sort click can arrive before the paused reload of a filter
    // change: it is then the first request for that filter set, so the total
    // and the page number of the previous one no longer apply.
    if (lastIssuedFilterKey !== undefined && options.filterKey?.value !== lastIssuedFilterKey) {
      resetCount()
      page.value = 1
    }
    const offset = (page.value - 1) * itemsPerPage.value
    const signature = buildPrefetchKey(offset)
    if (inFlight !== null && inFlight.signature === signature) {
      return inFlight.promise
    }

    const requestId = ++latestRequestId
    lastIssuedFilterKey = options.filterKey?.value
    loading.value = true
    const promise = runRequest(requestId, offset).finally(() => {
      if (inFlight?.promise === promise) inFlight = null
    })
    inFlight = { signature, promise }
    return promise
  }

  /**
   * Invalidate the cached total count.
   * Call this whenever filters change so the next loadCachedPage re-queries COUNT(*).
   */
  const resetCount = (): void => {
    cachedTotalCount = null
    countGeneration++
    countRequested = false
    keepsOldTotal = false
  }

  /**
   * Reset to page 1 and query for the current filters. Only for filter changes:
   * echoes of the same change join the request already in flight.
   */
  const reloadForFilterChange = async (): Promise<void> => {
    pageCache.clear()
    resetCount()
    page.value = 1
    await loadCachedPage()
  }

  /** The data changed: nothing asked before this point may be shown or cached. */
  const dropPreChangeResults = (): void => {
    pageCache.clear()
    const hadTotal = cachedTotalCount !== null || keepsOldTotal
    resetCount()
    keepsOldTotal = hadTotal
    inFlight = null // never join a query that started before the change
    options.onDataChanged?.()
    options.onListReplaced?.()
  }

  /** Rows of other pages changed: ask for those again when they are opened. */
  const forgetOtherPages = (): void => pageCache.clear()

  /**
   * Refetch the page the user is on after the underlying data changed (for
   * example a case was imported). Keeps the page number, and the rows stay on
   * screen until the fresh ones arrive.
   */
  const refetchCurrentPage = async (): Promise<void> => {
    dropPreChangeResults()
    await loadCachedPage()
  }

  /** Refetch from page 1 after the underlying data changed. */
  const refetchFromFirstPage = async (): Promise<void> => {
    dropPreChangeResults()
    page.value = 1
    await loadCachedPage()
  }

  /**
   * Reload only when the filter key differs from the last issued request.
   * Lets several filter-change sources (Clear, debounced chips, column
   * filters) converge on one query. Without a filterKey it always reloads.
   */
  const reloadIfFiltersChanged = async (): Promise<void> => {
    if (options.filterKey !== undefined && options.filterKey.value === lastIssuedFilterKey) return
    await reloadForFilterChange()
  }

  if (viewStatePending !== null) {
    watch(viewStatePending, (pending) => {
      if (pending || !heldLoad) return
      heldLoad = false
      void loadCachedPage()
    })
  }

  // Watch sort changes — reset page and clear the page cache.
  // Computed key avoids deep traversal of sortBy array objects.
  const sortKey = computed(() =>
    normalizeSortBy(sortBy.value)
      .map((s) => `${s.key}:${s.order}`)
      .join(',')
  )
  watch(sortKey, (serialized) => {
    if (serialized === prevSortSerialized) return
    prevSortSerialized = serialized
    pageCache.clear()
    page.value = 1
    options.onSortChange?.(sortBy.value.length > 0)
  })

  const resetSort = (): void => {
    sortBy.value = []
  }

  const resetState = (): void => {
    latestRequestId++ // any in-flight response belongs to the previous scope
    inFlight = null
    loading.value = true // show loading immediately to prevent "no data" flash
    items.value = []
    setTotal(0)
    error.value = null
    page.value = 1
    sortBy.value = []
    prevSortSerialized = ''
    resetCount()
    pageCache.clear()
    options.onListReplaced?.()
  }

  return {
    // Table state (v-model bindings for v-data-table-server)
    page,
    itemsPerPage,
    sortBy,
    itemsPerPageOptions,

    // Result state
    items,
    totalCount,
    resultCount,
    countState,
    loading,
    error,

    // Methods
    loadCachedPage,
    reloadForFilterChange,
    forgetOtherPages,
    refetchCurrentPage,
    refetchFromFirstPage,
    reloadIfFiltersChanged,
    resetCount,
    resetSort,
    resetState
  }
}
