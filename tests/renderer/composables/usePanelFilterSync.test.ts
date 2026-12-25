/**
 * A deleted gene panel must leave the filter of BOTH views, and the user must
 * be told that the results are wider now (audit P1 #5). Real filter state and
 * the real shared panel list, over a mocked `window.api`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, ref, type App, type Ref } from 'vue'
import { flushPromises } from '@vue/test-utils'

import { AppStateKey, createAppState } from '@renderer/composables/useAppState'
import { createFilters } from '@renderer/composables/useFilters'
import { useFilterState } from '@renderer/composables/useFilterState'
import { usePanelFilterSync } from '@renderer/composables/usePanelFilterSync'
import { _resetPanelManagerState, usePanelManager } from '@renderer/composables/usePanelManager'
import type { FilterState } from '../../../src/shared/types/filters'
import { ErrorCode } from '../../../src/shared/types/errors'
import { createMockApi } from '../../utils/mock-api'
import { createQueryPinia } from '../helpers/with-queries'
import { installQueryCache } from '../../../src/renderer/src/queries/client'

const row = (id: number, name: string) => ({ id, name, gene_count: 1, source: 'manual' })
let stored: ReturnType<typeof row>[]
let list: ReturnType<typeof vi.fn>
let app: App | null = null
const snack = vi.fn()

/** The filter state each view owns, wired the way the view wires it. */
const VIEWS: Record<string, () => Ref<FilterState>> = {
  case: () => useFilterState(ref(1), { onFiltersUpdate: vi.fn() }).filters,
  cohort: () => {
    const { filters } = createFilters()
    usePanelFilterSync(filters)
    return filters
  }
}

function setupView(view: string) {
  let result!: { filters: Ref<FilterState>; manager: ReturnType<typeof usePanelManager> }
  const appState = createAppState()
  appState.setSnackbarHandler(snack)
  app = createApp({
    setup() {
      result = { filters: VIEWS[view](), manager: usePanelManager() }
      return () => null
    }
  })
  const pinia = createQueryPinia()
  app.use(pinia)
  installQueryCache(app, pinia)
  app.provide(AppStateKey, appState)
  app.mount(document.createElement('div'))
  return result
}

beforeEach(() => {
  _resetPanelManagerState()
  snack.mockReset()
  stored = [row(1, 'Cardio'), row(2, 'Epilepsy')]
  const api = createMockApi()
  list = vi.fn(async () => stored)
  Object.assign(api.panels, {
    list,
    delete: vi.fn(async (id: number) => {
      stored = stored.filter((p) => p.id !== id)
      return { success: true }
    })
  })
  window.api = api as unknown as typeof window.api
})

afterEach(() => app?.unmount())

describe.each(['case', 'cohort'])('usePanelFilterSync in the %s view', (view) => {
  it('drops a panel deleted in the Panel Manager and says so', async () => {
    const { filters, manager } = setupView(view)
    await manager.loadPanels()
    filters.value.activePanelIds = [1, 2]
    await flushPromises()

    await manager.deletePanel(1, {})
    await flushPromises()

    expect(filters.value.activePanelIds).toEqual([2])
    expect(snack).toHaveBeenCalledTimes(1)
    expect(snack.mock.calls[0][0]).toContain('Gene panel "Cardio" no longer exists')
  })

  it('checks a restored filter against a fresh list', async () => {
    const { filters } = setupView(view)
    filters.value.activePanelIds = [7, 2]
    await flushPromises()

    expect(filters.value.activePanelIds).toEqual([2])
    expect(snack.mock.calls[0][0]).toContain('Gene panel no longer exists')
  })

  it('keeps a panel created after the list was last read', async () => {
    const { filters, manager } = setupView(view)
    await manager.loadPanels()
    stored = [...stored, row(3, 'New')]
    filters.value.activePanelIds = [3]
    await flushPromises()

    expect(filters.value.activePanelIds).toEqual([3])
    expect(snack).not.toHaveBeenCalled()
  })

  it('never touches the filter when the panel list cannot be read', async () => {
    list.mockResolvedValue({ code: ErrorCode.DB_ERROR, message: 'busy', userMessage: 'busy' })
    const { filters } = setupView(view)
    filters.value.activePanelIds = [1]
    await flushPromises()

    expect(filters.value.activePanelIds).toEqual([1])
    expect(snack).not.toHaveBeenCalled()
  })

  it('does not take a database switch for a deletion', async () => {
    const { filters, manager } = setupView(view)
    await manager.loadPanels()
    filters.value.activePanelIds = [1]
    await flushPromises()

    _resetPanelManagerState()
    await flushPromises()

    expect(filters.value.activePanelIds).toEqual([1])
  })
})
