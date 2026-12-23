/** useOffsetPagination: a slow or failed count never holds back or hides the rows. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { withSetup, flushPromises } from '../../utils/test-helpers'
import { useOffsetPagination } from '@renderer/composables/useOffsetPagination'
import { useSettingsStore } from '@renderer/stores/settingsStore'
import { logService } from '@renderer/services/LogService'

describe('the count is a request of its own', () => {
  let app: { unmount: () => void }

  beforeEach(() => {
    setActivePinia(createPinia())
    useSettingsStore().prefetchEnabled = false
  })

  afterEach(() => {
    if (app) app.unmount()
  })

  /** `total` rows, two a page; every count waits for the test to settle it. */
  function mount(total: number) {
    const counts: Array<{ resolve: (n: number) => void; reject: (e: unknown) => void }> = []
    const state = { total }
    const fetchCount = vi.fn(
      () => new Promise<number>((resolve, reject) => counts.push({ resolve, reject }))
    )
    const fetchPage = vi.fn(async ({ offset, limit }: { offset: number; limit: number }) => ({
      data: Array.from({ length: Math.max(0, Math.min(limit, state.total - offset)) }, (_, i) => ({
        id: offset + i
      })),
      count: fetchCount
    }))
    const [result, appInstance] = withSetup(() => useOffsetPagination({ fetchPage }))
    app = appInstance
    result.itemsPerPage.value = 2
    return { result, counts, state, fetchPage, fetchCount }
  }

  it('shows the rows while their count is still running, with the next page in reach', async () => {
    const { result, counts } = mount(7)
    await result.loadCachedPage()

    expect(result.items.value).toHaveLength(2)
    expect(result.loading.value).toBe(false)
    expect(result.countState.value).toBe('counting')
    expect(result.totalCount.value).toBe(3)

    counts[0].resolve(7)
    await flushPromises()
    expect(result.countState.value).toBe('known')
    expect(result.totalCount.value).toBe(7)
    expect(result.resultCount.value).toBe(7)
  })

  it('keeps the rows and pages on when only the count fails', async () => {
    const warn = vi.spyOn(logService, 'warn').mockImplementation(() => {})
    const { result, counts, fetchCount } = mount(4)
    await result.loadCachedPage()
    counts[0].reject({ code: 'DATABASE_ERROR', message: 'raw', userMessage: 'Query timed out.' })
    await flushPromises()

    expect(result.error.value).toBeNull()
    expect(result.items.value).toHaveLength(2)
    expect(result.countState.value).toBe('unavailable')
    expect(warn).toHaveBeenCalledWith('Counting the rows failed: Query timed out.', 'pagination')

    result.page.value = 2
    await result.loadCachedPage()
    expect(result.items.value.map((r) => r.id)).toEqual([2, 3])
    // The page behind the last one is empty: that leads back, and is no reason to count again.
    result.page.value = 3
    await result.loadCachedPage()
    expect(result.totalCount.value).toBe(4)
    expect(fetchCount).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('does not count what a short page tells', async () => {
    const { result, fetchCount } = mount(1)
    await result.loadCachedPage()
    expect(result.countState.value).toBe('known')
    expect(result.totalCount.value).toBe(1)
    expect(fetchCount).not.toHaveBeenCalled()
  })

  it('ignores the count of earlier filters', async () => {
    const { result, counts, state } = mount(9)
    await result.loadCachedPage()
    state.total = 5
    await result.reloadForFilterChange()
    counts[0].resolve(9)
    await flushPromises()
    expect(result.countState.value).toBe('counting')
    counts[1].resolve(5)
    await flushPromises()
    expect(result.totalCount.value).toBe(5)
  })

  it('counts once for all pages and sort orders of the same filters', async () => {
    const { result, counts, fetchCount } = mount(9)
    await result.loadCachedPage()
    result.page.value = 2
    await result.loadCachedPage()
    expect(result.countState.value).toBe('counting')
    counts[0].resolve(9)
    await flushPromises()
    result.sortBy.value = [{ key: 'id', order: 'desc' }]
    await flushPromises()
    await result.loadCachedPage()
    expect(fetchCount).toHaveBeenCalledTimes(1)
    expect(result.totalCount.value).toBe(9)
  })

  it('keeps the old total in place while a reload of the same list counts again', async () => {
    const { result, counts, state } = mount(9)
    await result.loadCachedPage()
    counts[0].resolve(9)
    await flushPromises()
    state.total = 7
    await result.refetchCurrentPage()
    expect(result.countState.value).toBe('known')
    expect(result.totalCount.value).toBe(9)
    counts[1].resolve(7)
    await flushPromises()
    expect(result.totalCount.value).toBe(7)

    await result.refetchCurrentPage()
    await result.reloadForFilterChange()
    expect(result.countState.value).toBe('counting')
    expect(result.totalCount.value).toBe(3)
  })

  it('takes the total that came with the page', async () => {
    const { result, fetchPage, fetchCount } = mount(9)
    fetchPage.mockResolvedValueOnce({ data: [{ id: 0 }, { id: 1 }], total: 9 } as never)
    await result.loadCachedPage()
    expect(result.countState.value).toBe('known')
    expect(result.totalCount.value).toBe(9)
    expect(fetchCount).not.toHaveBeenCalled()
  })
})
