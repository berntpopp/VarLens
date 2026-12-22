/** The cohort table loads the global annotations of the rows it shows, one batch per page. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { defineComponent, h, KeepAlive, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { withSetup } from '../../utils/test-helpers'
import { createMockApi } from '../../utils/mock-api'
import { useCohortAnnotationLoader } from '@renderer/composables/useCohortAnnotationLoader'
import { _resetAnnotationsForTesting } from '@renderer/composables/useAnnotations'
import { clearAnnotationCache, readGlobalAnnotation } from '@renderer/composables/annotation-cache'

const PAGE_1 = [{ chr: 'chr1', pos: 100, ref: 'A', alt: 'G', variant_key: 'ignored' }]
const PAGE_2 = [{ chr: 'chr2', pos: 200, ref: 'C', alt: 'T' }]
const EMPTY = { global: null, perCase: null }

describe('useCohortAnnotationLoader', () => {
  let app: { unmount: () => void }
  let resolvers: Array<(value: unknown) => void>

  beforeEach(() => {
    vi.useFakeTimers()
    _resetAnnotationsForTesting()
    window.api = createMockApi()
    resolvers = []
    window.api.annotations.batchGet = vi.fn(
      () => new Promise((resolve) => resolvers.push(resolve))
    ) as never
  })

  afterEach(() => {
    app?.unmount()
    vi.useRealTimers()
  })

  function setup(): ReturnType<typeof useCohortAnnotationLoader> {
    const [loader, appInstance] = withSetup(() =>
      useCohortAnnotationLoader({ genomeBuild: 'GRCh38' })
    )
    app = appInstance
    return loader
  }

  it('loads the visible rows as one global batch, coordinates only', async () => {
    const { hydrate } = setup()

    hydrate(PAGE_1)
    expect(window.api.annotations.batchGet).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(150)

    expect(window.api.annotations.batchGet).toHaveBeenCalledTimes(1)
    expect(window.api.annotations.batchGet).toHaveBeenCalledWith(
      null,
      [{ chr: 'chr1', pos: 100, ref: 'A', alt: 'G' }],
      'GRCh38'
    )
    resolvers[0]({ 'chr1:100:A:G': EMPTY })
    await vi.runAllTimersAsync()
    expect(readGlobalAnnotation('GRCh38', PAGE_1[0])).toBeNull()
  })

  it('collapses rapid page changes into one batch for the last page', async () => {
    const { hydrate } = setup()

    hydrate(PAGE_1)
    await vi.advanceTimersByTimeAsync(50)
    hydrate(PAGE_2)
    await vi.advanceTimersByTimeAsync(150)

    expect(window.api.annotations.batchGet).toHaveBeenCalledTimes(1)
    expect(window.api.annotations.batchGet).toHaveBeenCalledWith(
      null,
      [{ chr: 'chr2', pos: 200, ref: 'C', alt: 'T' }],
      'GRCh38'
    )
  })

  // The rows of a batch are stored by row and time, so a late one is as good as any.
  it('keeps a batch that resolves after the table moved to another page', async () => {
    const { hydrate } = setup()

    hydrate(PAGE_1)
    await vi.advanceTimersByTimeAsync(150)
    // The table pages while the page-1 batch is still in flight.
    hydrate(PAGE_2)
    resolvers[0]({ 'chr1:100:A:G': EMPTY })
    await vi.advanceTimersByTimeAsync(150)
    resolvers[1]({ 'chr2:200:C:T': EMPTY })
    await vi.runAllTimersAsync()

    expect(readGlobalAnnotation('GRCh38', PAGE_1[0])).toBeNull()
    expect(readGlobalAnnotation('GRCh38', PAGE_2[0])).toBeNull()
  })

  // KeepAlive: opening a case emptied the cache meanwhile.
  it('loads the shown rows again when the view comes back', async () => {
    const Cohort = defineComponent({
      setup() {
        useCohortAnnotationLoader({ genomeBuild: 'GRCh38' }).hydrate(PAGE_1)
        return () => null
      }
    })
    const isShown = ref(true)
    const wrapper = mount(() => h(KeepAlive, () => (isShown.value ? h(Cohort) : null)))
    app = wrapper
    await vi.advanceTimersByTimeAsync(200)
    resolvers[0]({})
    isShown.value = false
    await vi.advanceTimersByTimeAsync(0)
    clearAnnotationCache()
    isShown.value = true
    await vi.advanceTimersByTimeAsync(200)
    expect(window.api.annotations.batchGet).toHaveBeenCalledTimes(2)
  })

  it('issues no IPC for an empty page', async () => {
    const { hydrate } = setup()

    hydrate([])
    await vi.advanceTimersByTimeAsync(150)

    expect(window.api.annotations.batchGet).not.toHaveBeenCalled()
  })
})
