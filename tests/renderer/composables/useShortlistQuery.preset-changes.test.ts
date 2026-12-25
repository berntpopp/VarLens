/**
 * The shown shortlist follows its ranking preset: saving an edited ranking
 * recomputes it, and deleting the ranking moves on to another one. Runs the
 * real preset store and query cache against a mocked `window.api`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setActivePinia, type Pinia } from 'pinia'
import { getCurrentInstance, ref } from 'vue'

import { AppStateKey } from '../../../src/renderer/src/composables/useAppState'
import { useShortlistQuery } from '../../../src/renderer/src/composables/useShortlistQuery'
import {
  readChangedPresets,
  useFilterPresetStore
} from '../../../src/renderer/src/composables/useFilterPresetStore'
import type { FilterPreset, FilterPresetUpdate } from '../../../src/shared/types/filter-presets'
import { createMockApi } from '../../utils/mock-api'
import { flushPromises } from '../../utils/test-helpers'
import { withQueries } from '../helpers/with-queries'

const ranking = (topN: number) => ({ shortlist: { topN, rankConfig: { weights: {} } } })
const preset = (id: number, topN: number): FilterPreset =>
  ({
    id,
    name: `Ranking ${id}`,
    description: null,
    filterJson: ranking(topN),
    kind: 'shortlist',
    isBuiltIn: false,
    isVisible: true,
    sortOrder: id,
    createdAt: 0,
    updatedAt: 0
  }) as unknown as FilterPreset

describe('useShortlistQuery — changes of the selected ranking', () => {
  let stored: FilterPreset[]
  const snack = vi.fn()
  const shortlist = vi.fn(async ({ presetId }: { presetId: number }) => ({
    rows: [],
    totalCandidates: 0,
    presetUsed: null,
    elapsedMs: 1,
    topN: (stored.find((p) => p.id === presetId)?.filterJson as ReturnType<typeof ranking>)
      .shortlist.topN
  }))

  beforeEach(() => {
    shortlist.mockClear()
    snack.mockClear()
    stored = [preset(1, 50), preset(2, 20)]
    const api = createMockApi()
    api.presets.list = vi.fn(async () => structuredClone(stored))
    api.presets.update = vi.fn(async (id: number, updates: FilterPresetUpdate) => {
      stored = stored.map((p) => (p.id === id ? ({ ...p, ...updates } as FilterPreset) : p))
      return stored.find((p) => p.id === id)
    })
    api.presets.delete = vi.fn(async (id: number) => {
      stored = stored.filter((p) => p.id !== id)
    })
    api.variants.shortlist = shortlist
    api.variants.onAnnotationChanged = vi.fn(() => () => {})
    ;(window as unknown as { api: unknown }).api = api
  })

  async function setup() {
    const host = withQueries(() => {
      getCurrentInstance()!.appContext.app.provide(AppStateKey, { showSnack: snack } as never)
      return { query: useShortlistQuery(ref(1)), store: useFilterPresetStore() }
    })
    await settle()
    expect(host.result.query.selectedPresetId.value).toBe(1)
    return host
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 5; i++) await flushPromises()
  }

  const shownTopN = (query: ReturnType<typeof useShortlistQuery>) =>
    (query.result.value as unknown as { topN: number } | null)?.topN

  it('recomputes when the shown ranking is edited', async () => {
    const { result, unmount } = await setup()
    await result.store.updatePreset(1, {
      filterJson: ranking(5) as unknown as FilterPresetUpdate['filterJson']
    })
    await settle()
    expect(shownTopN(result.query)).toBe(5)
    unmount()
  })

  describe('by another user', () => {
    async function changeElsewhere(pinia: Pinia, change: () => void): Promise<void> {
      change()
      setActivePinia(pinia) // the app has only one
      await readChangedPresets()
      await settle()
    }
    const edit = (updates: object) => () => {
      stored = stored.map((p) => (p.id === 1 ? ({ ...p, ...updates } as FilterPreset) : p))
    }

    it('an edited ranking keeps its rows until it is refreshed', async () => {
      const { result, pinia, unmount } = await setup()
      await changeElsewhere(pinia, edit({ name: 'Renamed' }))
      expect(result.query.isOutOfDate.value).toBe(false)
      await changeElsewhere(pinia, edit({ filterJson: ranking(5) }))
      expect(shortlist).toHaveBeenCalledOnce()
      expect(shownTopN(result.query)).toBe(50)
      expect(result.query.isOutOfDate.value).toBe(true)

      await result.query.refresh()
      expect(shownTopN(result.query)).toBe(5)
      expect(result.query.isOutOfDate.value).toBe(false)

      // The own edit after that recomputes as before.
      await result.store.updatePreset(1, {
        filterJson: ranking(7) as unknown as FilterPresetUpdate['filterJson']
      })
      await settle()
      expect(shownTopN(result.query)).toBe(7)
      unmount()
    })

    it('a deleted ranking is replaced by another, and the user is told', async () => {
      const { result, pinia, unmount } = await setup()
      await changeElsewhere(pinia, () => (stored = stored.filter((p) => p.id !== 1)))
      expect(result.query.selectedPresetId.value).toBe(2)
      expect(snack.mock.calls[0]?.[0]).toContain('"Ranking 2" is shown now')
      unmount()
    })
  })

  it('does not recompute when only the name changes', async () => {
    const { result, unmount } = await setup()
    await result.store.updatePreset(1, { name: 'Renamed' })
    await settle()
    expect(shortlist).toHaveBeenCalledOnce()
    unmount()
  })

  it('selects another ranking when the shown one is deleted', async () => {
    const { result, unmount } = await setup()
    const [first, second] = stored
    await result.store.deletePreset(first)
    await settle()
    expect(result.query.selectedPresetId.value).toBe(2)
    expect(shownTopN(result.query)).toBe(20)

    await result.store.deletePreset(second)
    await settle()
    expect(result.query.selectedPresetId.value).toBeNull()
    expect(result.query.result.value).toBeNull()
    unmount()
  })
})
