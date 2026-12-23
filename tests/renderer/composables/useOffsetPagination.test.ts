/**
 * Unit tests for useOffsetPagination composable.
 *
 * Verifies pagination state management and that items are stored as a
 * shallow-reactive array (not deep reactive) for performance.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { isReactive, ref } from 'vue'
import { setActivePinia, createPinia } from 'pinia'
import { withSetup, flushPromises } from '../../utils/test-helpers'
import { useOffsetPagination as useSplitPagination } from '@renderer/composables/useOffsetPagination'
import type { UseOffsetPaginationOptions } from '@renderer/composables/useOffsetPagination'
import { useSettingsStore } from '@renderer/stores/settingsStore'
import { logService } from '@renderer/services/LogService'

type MockItem = { id: number; name: string; nested: { value: number } }

/** Let idle-scheduled prefetches (requestIdleCallback / setTimeout fallback) run. */
async function flushIdle(): Promise<void> {
  await flushPromises()
  await new Promise((resolve) => setTimeout(resolve, 30))
  await flushPromises()
}

/** What a mocked `fetchPage` answers here: a page, and the total to count from then on. */
interface OffsetPageResult<T> {
  data: T[]
  total_count: number
}

function makeFetchPage(items: MockItem[], total: number) {
  return vi
    .fn()
    .mockResolvedValue({ data: items, total_count: total } as OffsetPageResult<MockItem>)
}

/**
 * The composable with pages of one row, unless a test says otherwise: the one-row
 * pages of the mocks are then full, so their total is counted, not inferred.
 */
function useOffsetPagination<T>(
  options: Omit<UseOffsetPaginationOptions<T>, 'fetchPage' | 'fetchCount'> & {
    fetchPage: (params: never) => Promise<OffsetPageResult<T>>
  }
) {
  let total = 0
  let requests = 0
  const result = useSplitPagination<T>({
    ...options,
    fetchPage: async (params) => {
      const request = ++requests
      const answer = await options.fetchPage(params as never)
      if (request === requests) total = answer.total_count
      return { data: answer.data }
    },
    fetchCount: () => Promise.resolve(total)
  })
  result.itemsPerPage.value = 1
  return result
}

describe('useOffsetPagination', () => {
  let app: { unmount: () => void }

  beforeEach(() => {
    setActivePinia(createPinia())
  })

  afterEach(() => {
    if (app) app.unmount()
  })

  it('returns empty items and zero totalCount initially', () => {
    const fetchPage = makeFetchPage([], 0)
    const [result, appInstance] = withSetup(() => useOffsetPagination({ fetchPage }))
    app = appInstance

    expect(result.items.value).toEqual([])
    expect(result.totalCount.value).toBe(0)
    expect(result.loading.value).toBe(true)
    expect(result.error.value).toBeNull()
  })

  it('loads items and totalCount after loadCachedPage', async () => {
    const mockItems: MockItem[] = [
      { id: 1, name: 'Alpha', nested: { value: 10 } },
      { id: 2, name: 'Beta', nested: { value: 20 } }
    ]
    const fetchPage = makeFetchPage(mockItems, 42)
    const [result, appInstance] = withSetup(() => useOffsetPagination({ fetchPage }))
    app = appInstance
    result.itemsPerPage.value = 2

    await result.loadCachedPage()
    await flushPromises()

    expect(result.items.value).toHaveLength(2)
    expect(result.items.value[0].id).toBe(1)
    expect(result.totalCount.value).toBe(42)
    expect(result.loading.value).toBe(false)
  })

  it('items array is NOT deeply reactive (shallowRef behaviour)', async () => {
    const mockItems: MockItem[] = [{ id: 1, name: 'Alpha', nested: { value: 10 } }]
    const fetchPage = makeFetchPage(mockItems, 1)
    const [result, appInstance] = withSetup(() => useOffsetPagination({ fetchPage }))
    app = appInstance

    await result.loadCachedPage()
    await flushPromises()

    // The individual item objects must NOT be reactive proxies.
    // With shallowRef the array itself is tracked but its elements are plain objects.
    const firstItem = result.items.value[0]
    expect(isReactive(firstItem)).toBe(false)
    expect(isReactive(firstItem.nested)).toBe(false)
  })

  it('clears items on resetState', async () => {
    const mockItems: MockItem[] = [{ id: 1, name: 'Alpha', nested: { value: 10 } }]
    const fetchPage = makeFetchPage(mockItems, 1)
    const [result, appInstance] = withSetup(() => useOffsetPagination({ fetchPage }))
    app = appInstance

    await result.loadCachedPage()
    await flushPromises()
    expect(result.items.value).toHaveLength(1)

    result.resetState()
    expect(result.items.value).toEqual([])
    expect(result.totalCount.value).toBe(0)
    expect(result.page.value).toBe(1)
  })

  it('resets to page 1 on reloadForFilterChange', async () => {
    const fetchPage = makeFetchPage([], 0)
    const [result, appInstance] = withSetup(() => useOffsetPagination({ fetchPage }))
    app = appInstance

    result.page.value = 5
    await result.reloadForFilterChange()
    await flushPromises()

    expect(result.page.value).toBe(1)
    expect(fetchPage).toHaveBeenCalled()
  })

  it('refetchCurrentPage refetches the page the user is on, with a fresh count', async () => {
    let total = 100
    const fetchPage = vi.fn(async ({ offset }: { offset: number }) => ({
      data: [{ id: offset + 1 }, { id: offset + 2 }],
      total_count: total
    }))
    const [result, appInstance] = withSetup(() => useOffsetPagination({ fetchPage }))
    app = appInstance

    result.itemsPerPage.value = 2
    result.page.value = 3
    await result.loadCachedPage()
    await flushPromises()
    expect(result.totalCount.value).toBe(100)
    fetchPage.mockClear()

    total = 140
    const reload = result.refetchCurrentPage()
    // The rows on screen stay until the fresh ones arrive.
    expect(result.items.value.map((row) => row.id)).toEqual([5, 6])
    await reload
    await flushPromises()

    expect(result.page.value).toBe(3)
    expect(fetchPage).toHaveBeenCalledWith(expect.objectContaining({ offset: 4, limit: 2 }))
    // Only the current page is re-queried with a count; page 1 is not loaded.
    expect(fetchPage.mock.calls.filter(([params]) => params.offset === 0)).toEqual([])
    expect(result.totalCount.value).toBe(140)
    expect(result.items.value.map((row) => row.id)).toEqual([5, 6])
  })

  it('sets error ref when fetchPage rejects', async () => {
    const fetchPage = vi.fn().mockRejectedValue(new Error('network error'))
    const [result, appInstance] = withSetup(() => useOffsetPagination({ fetchPage }))
    app = appInstance

    await result.loadCachedPage()
    await flushPromises()

    expect(result.error.value).toBeInstanceOf(Error)
    expect(result.error.value?.message).toBe('network error')
    expect(result.items.value).toEqual([])
    expect(result.totalCount.value).toBe(0)
  })
})

describe('predictive pre-fetch', () => {
  let app: { unmount: () => void }

  beforeEach(() => {
    setActivePinia(createPinia())
  })

  afterEach(() => {
    if (app) app.unmount()
  })

  it('pre-fetches page N+1 after loading page N when enabled', async () => {
    // 3 pages of 1 item each (total=3), start on page 1
    const mockItems: MockItem[] = [{ id: 1, name: 'Alpha', nested: { value: 10 } }]
    const fetchPage = makeFetchPage(mockItems, 3)

    const [result, appInstance] = withSetup(() => {
      const settings = useSettingsStore()
      settings.prefetchEnabled = true
      return useOffsetPagination({ fetchPage })
    })
    app = appInstance

    result.itemsPerPage.value = 1
    result.page.value = 1

    await result.loadCachedPage()
    await flushIdle()

    // fetchPage should have been called twice:
    // once for page 1 (offset 0) and once for the pre-fetch of page 2 (offset 1)
    expect(fetchPage).toHaveBeenCalledTimes(2)
    expect(fetchPage).toHaveBeenCalledWith(expect.objectContaining({ offset: 0, limit: 1 }))
    expect(fetchPage).toHaveBeenCalledWith(expect.objectContaining({ offset: 1, limit: 1 }))
  })

  it('does not pre-fetch when prefetchEnabled is false', async () => {
    const mockItems: MockItem[] = [{ id: 1, name: 'Alpha', nested: { value: 10 } }]
    const fetchPage = makeFetchPage(mockItems, 3)

    const [result, appInstance] = withSetup(() => {
      const settings = useSettingsStore()
      settings.prefetchEnabled = false
      return useOffsetPagination({ fetchPage })
    })
    app = appInstance

    result.itemsPerPage.value = 1
    result.page.value = 1

    await result.loadCachedPage()
    await flushIdle()

    // Only the primary fetch — no pre-fetch
    expect(fetchPage).toHaveBeenCalledTimes(1)
  })

  it('does not pre-fetch when hidden-work gating disables it', async () => {
    const mockItems: MockItem[] = [{ id: 1, name: 'Alpha', nested: { value: 10 } }]
    const fetchPage = makeFetchPage(mockItems, 3)
    const prefetchEnabled = ref(false)

    const [result, appInstance] = withSetup(() => {
      const settings = useSettingsStore()
      settings.prefetchEnabled = true
      return useOffsetPagination({ fetchPage, prefetchEnabled })
    })
    app = appInstance

    result.itemsPerPage.value = 1
    result.page.value = 1

    await result.loadCachedPage()
    await flushIdle()

    expect(fetchPage).toHaveBeenCalledTimes(1)
  })

  it('serves pre-fetched data from cache on next page navigation', async () => {
    const page1Items: MockItem[] = [{ id: 1, name: 'Alpha', nested: { value: 10 } }]
    const page2Items: MockItem[] = [{ id: 2, name: 'Beta', nested: { value: 20 } }]

    // fetchPage returns different data based on offset
    const fetchPage = vi.fn().mockImplementation(({ offset }: { offset: number }) => {
      if (offset === 0) {
        return Promise.resolve({ data: page1Items, total_count: 2 } as OffsetPageResult<MockItem>)
      }
      return Promise.resolve({ data: page2Items, total_count: 2 } as OffsetPageResult<MockItem>)
    })

    const [result, appInstance] = withSetup(() => {
      const settings = useSettingsStore()
      settings.prefetchEnabled = true
      return useOffsetPagination({ fetchPage })
    })
    app = appInstance

    result.itemsPerPage.value = 1

    // Load page 1 — triggers pre-fetch of page 2
    result.page.value = 1
    await result.loadCachedPage()
    await flushIdle()

    // fetchPage called twice: page 1 + pre-fetch page 2
    expect(fetchPage).toHaveBeenCalledTimes(2)

    // Navigate to page 2 — should use the cached pre-fetch
    result.page.value = 2
    await result.loadCachedPage()
    await flushIdle()

    // Still 2 calls — page 2 was served from cache
    // (page 3 pre-fetch would be a new call, but total = 2 so page 3 offset=2 >= total)
    expect(fetchPage).toHaveBeenCalledTimes(2)
    expect(result.items.value[0].id).toBe(2)
  })

  it('clears cache on sort change', async () => {
    const mockItems: MockItem[] = [{ id: 1, name: 'Alpha', nested: { value: 10 } }]
    const fetchPage = makeFetchPage(mockItems, 3)

    const [result, appInstance] = withSetup(() => {
      const settings = useSettingsStore()
      settings.prefetchEnabled = true
      return useOffsetPagination({ fetchPage })
    })
    app = appInstance

    result.itemsPerPage.value = 1
    result.page.value = 1

    // Load page 1 — triggers pre-fetch of page 2
    await result.loadCachedPage()
    await flushIdle()

    const callsAfterFirstLoad = fetchPage.mock.calls.length // 2 (fetch + pre-fetch)
    expect(callsAfterFirstLoad).toBe(2)

    // Change sort — cache should be cleared
    result.sortBy.value = [{ key: 'name', order: 'asc' }]
    await flushIdle()

    // Load page 1 again after sort change — must issue a fresh fetch (not use stale cache)
    result.page.value = 1
    await result.loadCachedPage()
    await flushIdle()

    // At least one new fetch should have occurred after the sort change
    expect(fetchPage.mock.calls.length).toBeGreaterThan(callsAfterFirstLoad)

    // The fetch after sort change should use the new sort key
    const callsAfterSort = fetchPage.mock.calls.slice(callsAfterFirstLoad)
    const sortedCall = callsAfterSort.find(
      (call: Parameters<typeof fetchPage>[0][]) =>
        (call[0] as Parameters<typeof fetchPage>[0]).sortBy?.length > 0
    )
    expect(sortedCall).toBeDefined()
  })

  it('does not pre-fetch when already on the last page', async () => {
    const mockItems: MockItem[] = [{ id: 1, name: 'Alpha', nested: { value: 10 } }]
    // total=1, itemsPerPage=1: only one page exists
    const fetchPage = makeFetchPage(mockItems, 1)

    const [result, appInstance] = withSetup(() => {
      const settings = useSettingsStore()
      settings.prefetchEnabled = true
      return useOffsetPagination({ fetchPage })
    })
    app = appInstance

    result.itemsPerPage.value = 1
    result.page.value = 1

    await result.loadCachedPage()
    await flushIdle()

    // Only the primary fetch — no next page to pre-fetch
    expect(fetchPage).toHaveBeenCalledTimes(1)
  })
})

describe('request ordering and resilience', () => {
  let app: { unmount: () => void }

  beforeEach(() => {
    setActivePinia(createPinia())
    // Isolate the request-ordering contract from background prefetch calls.
    useSettingsStore().prefetchEnabled = false
  })

  afterEach(() => {
    if (app) app.unmount()
  })

  function deferred<T>() {
    let resolve!: (v: T) => void
    let reject!: (e: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  const row = (id: number): MockItem => ({ id, name: `r${id}`, nested: { value: id } })

  it('latest request wins: a slow earlier response never overwrites a newer one', async () => {
    const slow = deferred<OffsetPageResult<MockItem>>()
    const fast = deferred<OffsetPageResult<MockItem>>()
    const fetchPage = vi.fn().mockReturnValueOnce(slow.promise).mockReturnValueOnce(fast.promise)
    const [result, appInstance] = withSetup(() => useOffsetPagination({ fetchPage }))
    app = appInstance

    result.page.value = 5
    const first = result.loadCachedPage()
    result.page.value = 1
    const second = result.loadCachedPage()

    fast.resolve({ data: [row(1)], total_count: 100 })
    await second
    expect(result.items.value.map((r) => r.id)).toEqual([1])
    expect(result.loading.value).toBe(false)

    slow.resolve({ data: [row(999)], total_count: 7 })
    await first
    await flushPromises()

    expect(result.items.value.map((r) => r.id)).toEqual([1])
    expect(result.totalCount.value).toBe(100)
  })

  it('keeps loading=true while a newer request is still pending', async () => {
    const first = deferred<OffsetPageResult<MockItem>>()
    const second = deferred<OffsetPageResult<MockItem>>()
    const fetchPage = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const [result, appInstance] = withSetup(() => useOffsetPagination({ fetchPage }))
    app = appInstance

    const p1 = result.loadCachedPage()
    result.page.value = 2
    const p2 = result.loadCachedPage()

    first.resolve({ data: [row(1)], total_count: 10 })
    await p1
    expect(result.loading.value).toBe(true)
    expect(result.items.value).toEqual([])

    second.resolve({ data: [row(2)], total_count: 10 })
    await p2
    expect(result.loading.value).toBe(false)
    expect(result.items.value.map((r) => r.id)).toEqual([2])
  })

  it('keeps previous rows and total on error', async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({ data: [row(1), row(2)], total_count: 2 })
      .mockRejectedValueOnce(new Error('boom'))
    const [result, appInstance] = withSetup(() => useOffsetPagination({ fetchPage }))
    app = appInstance

    await result.loadCachedPage()
    await result.reloadForFilterChange()

    expect(result.error.value?.message).toBe('boom')
    expect(result.items.value.map((r) => r.id)).toEqual([1, 2])
    expect(result.totalCount.value).toBe(2)
  })

  it('turns a thrown SerializableError into a readable message, never "[object Object]"', async () => {
    // unwrapIpcResult throws the plain SerializableError object, not an Error.
    const ipcError = {
      code: 'DATABASE_ERROR',
      message: 'relation "cohort_variant_summary" does not exist',
      userMessage: 'The cohort index is not available yet.'
    }
    const fetchPage = vi.fn().mockRejectedValue(ipcError)
    const [result, appInstance] = withSetup(() => useOffsetPagination({ fetchPage }))
    app = appInstance

    await result.loadCachedPage()

    expect(result.error.value).toBeInstanceOf(Error)
    expect(result.error.value?.message).toBe('The cohort index is not available yet.')
  })

  it('falls back to a generic message for an opaque thrown object', async () => {
    const fetchPage = vi.fn().mockRejectedValue({ unexpected: true })
    const [result, appInstance] = withSetup(() => useOffsetPagination({ fetchPage }))
    app = appInstance

    await result.loadCachedPage()

    expect(result.error.value?.message).toBe('Failed to load data.')
  })

  it('logs a readable reason when a prefetched page fails with a SerializableError', async () => {
    const warn = vi.spyOn(logService, 'warn').mockImplementation(() => {})
    let rejectPrefetch: (reason: unknown) => void = () => {}
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({ data: [row(1)], total_count: 5000 })
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectPrefetch = reject
          })
      )
      .mockResolvedValue({ data: [row(2)], total_count: 5000 })
    const [result, appInstance] = withSetup(() => {
      useSettingsStore().prefetchEnabled = true
      return useOffsetPagination({ fetchPage })
    })
    app = appInstance
    result.itemsPerPage.value = 1

    await result.loadCachedPage()
    await flushIdle() // next page is now being prefetched
    result.page.value = 2
    const pending = result.loadCachedPage()
    rejectPrefetch({ code: 'DATABASE_ERROR', message: 'raw', userMessage: 'Query timed out.' })
    await pending

    expect(warn).toHaveBeenCalledWith(
      'Prefetch failed, falling back to normal fetch: Query timed out.',
      'pagination'
    )
    expect(result.items.value.map((r) => r.id)).toEqual([2])
    warn.mockRestore()
  })

  it('never exposes NaN/undefined totals: without a valid count there is none', async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({ data: [row(1)], total_count: 40 })
      .mockResolvedValueOnce({ data: [row(2)], total_count: undefined })
      .mockResolvedValueOnce({ data: [row(3)], total_count: Number.NaN })
    const [result, appInstance] = withSetup(() => useOffsetPagination({ fetchPage }))
    app = appInstance

    await result.loadCachedPage()
    await flushPromises()
    expect(result.countState.value).toBe('known')
    for (const id of [2, 3]) {
      await result.reloadForFilterChange()
      await flushPromises()
      expect(result.items.value.map((r) => r.id)).toEqual([id])
      expect(result.countState.value).toBe('unavailable')
      expect(result.resultCount.value).toBe(40) // the last known one
      expect(result.totalCount.value).toBe(2) // this full page, and maybe a next one
    }
  })

  it('keeps the cached total when the count cache is reset mid-flight', async () => {
    const pending = deferred<OffsetPageResult<MockItem>>()
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({ data: [row(1)], total_count: 30 })
      .mockReturnValueOnce(pending.promise)
    const [result, appInstance] = withSetup(() => useOffsetPagination({ fetchPage }))
    app = appInstance

    await result.loadCachedPage()
    result.page.value = 2
    const p = result.loadCachedPage()
    result.resetCount() // filter change races in
    pending.resolve({ data: [row(2)], total_count: 30 })
    await p
    await flushPromises()

    expect(Number.isFinite(result.totalCount.value)).toBe(true)
    expect(result.totalCount.value).toBe(30)
  })

  it('keeps the last known total visible while a fresh count is pending', async () => {
    const pending = deferred<OffsetPageResult<MockItem>>()
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({ data: [row(1)], total_count: 30 })
      .mockReturnValueOnce(pending.promise)
    const [result, appInstance] = withSetup(() => useOffsetPagination({ fetchPage }))
    app = appInstance

    await result.loadCachedPage()
    const p = result.reloadForFilterChange()
    expect(result.totalCount.value).toBe(30)
    pending.resolve({ data: [row(2)], total_count: 12 })
    await p
    expect(result.totalCount.value).toBe(12)
  })

  it('coalesces identical in-flight requests into one fetch', async () => {
    const pending = deferred<OffsetPageResult<MockItem>>()
    const fetchPage = vi.fn().mockReturnValue(pending.promise)
    const [result, appInstance] = withSetup(() => useOffsetPagination({ fetchPage }))
    app = appInstance

    const a = result.loadCachedPage()
    const b = result.loadCachedPage()
    pending.resolve({ data: [row(1)], total_count: 1 })
    await Promise.all([a, b])

    expect(fetchPage).toHaveBeenCalledTimes(1)
    expect(result.items.value.map((r) => r.id)).toEqual([1])
  })

  it.each(['refetchCurrentPage', 'refetchFromFirstPage'] as const)(
    '%s neither joins, shows nor caches a query that started before the data change',
    async (refetch) => {
      const beforeChange = deferred<OffsetPageResult<MockItem>>()
      const fetchPage = vi
        .fn()
        .mockReturnValueOnce(beforeChange.promise)
        .mockResolvedValue({ data: [row(2)], total_count: 2 })
      const onDataChanged = vi.fn()
      const [result, appInstance] = withSetup(() =>
        useOffsetPagination({ fetchPage, onDataChanged })
      )
      app = appInstance

      const older = result.loadCachedPage()
      expect(onDataChanged).not.toHaveBeenCalled()
      const fresh = result[refetch]() // the data changed while `older` was running
      expect(onDataChanged).toHaveBeenCalledTimes(1)
      beforeChange.resolve({ data: [row(1)], total_count: 1 })
      await Promise.all([older, fresh])

      expect(fetchPage).toHaveBeenCalledTimes(2)
      expect(result.items.value.map((r) => r.id)).toEqual([2])
      expect(result.totalCount.value).toBe(2)
      await result.loadCachedPage()
      expect(result.items.value.map((r) => r.id)).toEqual([2])
    }
  )

  it('a failed prefetch nobody waits for is not an unhandled rejection', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const fetchPage = vi
        .fn()
        .mockResolvedValueOnce({ data: [row(1)], total_count: 5000 })
        .mockRejectedValue(new Error('prefetch failed'))
      const [result, appInstance] = withSetup(() => {
        useSettingsStore().prefetchEnabled = true
        return useOffsetPagination({ fetchPage })
      })
      app = appInstance
      result.itemsPerPage.value = 1

      await result.loadCachedPage()
      await flushIdle()

      expect(fetchPage).toHaveBeenCalledTimes(2)
      expect(unhandled).not.toHaveBeenCalled()
      expect(result.error.value).toBeNull()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })
})

describe('page cache, adjacent prefetch and filter-change convergence', () => {
  let app: { unmount: () => void }

  beforeEach(() => {
    setActivePinia(createPinia())
  })

  afterEach(() => {
    if (app) app.unmount()
  })

  const pageOf = (offset: number): OffsetPageResult<MockItem> => ({
    data: [{ id: offset, name: `o${offset}`, nested: { value: offset } }],
    total_count: 100
  })

  it('keeps pages after reading them: back/forward navigation costs no extra requests', async () => {
    const fetchPage = vi
      .fn()
      .mockImplementation(({ offset }: { offset: number }) => Promise.resolve(pageOf(offset)))
    const [result, appInstance] = withSetup(() => {
      useSettingsStore().prefetchEnabled = true
      return useOffsetPagination({ fetchPage })
    })
    app = appInstance
    result.itemsPerPage.value = 1
    await flushIdle()

    await result.loadCachedPage() // page 1 + idle prefetch of page 2
    await flushIdle()
    result.page.value = 2
    await result.loadCachedPage() // cached; idle prefetch of page 3 (page 1 already cached)
    await flushIdle()
    const afterForward = fetchPage.mock.calls.length
    result.page.value = 1
    await result.loadCachedPage() // back: served from cache (not evicted on read)
    result.page.value = 2
    await result.loadCachedPage()
    await flushIdle()

    expect(fetchPage.mock.calls.length).toBe(afterForward)
    expect(result.items.value[0].id).toBe(1)
    const offsets = fetchPage.mock.calls.map((c) => (c[0] as { offset: number }).offset)
    expect(offsets).toEqual([0, 1, 2])
  })

  it('prefetches the previous page too when landing mid-range', async () => {
    const fetchPage = vi
      .fn()
      .mockImplementation(({ offset }: { offset: number }) => Promise.resolve(pageOf(offset)))
    const [result, appInstance] = withSetup(() => {
      useSettingsStore().prefetchEnabled = true
      return useOffsetPagination({ fetchPage })
    })
    app = appInstance
    result.itemsPerPage.value = 1
    await flushIdle()
    result.page.value = 5
    await result.loadCachedPage()
    await flushIdle()

    const offsets = fetchPage.mock.calls.map((c) => (c[0] as { offset: number }).offset)
    expect(offsets.sort((x, y) => x - y)).toEqual([3, 4, 5])
  })

  it('reloadIfFiltersChanged issues one request for several sources of the same change', async () => {
    const filterKey = ref('{}')
    const fetchPage = vi.fn().mockResolvedValue(pageOf(0))
    const [result, appInstance] = withSetup(() => {
      useSettingsStore().prefetchEnabled = false
      return useOffsetPagination({ fetchPage, filterKey })
    })
    app = appInstance
    await result.loadCachedPage()
    expect(fetchPage).toHaveBeenCalledTimes(1)

    // Clear: the direct call, the debounced filter emission and the column
    // filter emission all converge on the same filter key.
    filterKey.value = '{"cleared":true}'
    await Promise.all([
      result.reloadIfFiltersChanged(),
      result.reloadIfFiltersChanged(),
      result.loadCachedPage()
    ])
    await result.reloadIfFiltersChanged()

    expect(fetchPage).toHaveBeenCalledTimes(2)
  })
})
