import { describe, it, expect, vi, beforeEach } from 'vitest'
import { nextTick, ref } from 'vue'
import { createRouter, createMemoryHistory } from 'vue-router'
import { withSetup } from '../utils/test-helpers'
import {
  useAnalysisGroups,
  resetAnalysisGroupsState
} from '@renderer/composables/useAnalysisGroups'
import { useCohortData } from '@renderer/composables/useCohortData'
import { useGeneAutocomplete } from '@renderer/composables/useGeneAutocomplete'
import { installUrlStateSync, useUrlParam } from '@renderer/composables/useUrlState'
import type { WindowAPI } from '../../src/shared/types/api'
import type { FilterState } from '../../src/shared/types/filters'

const mockAnalysisGroupsApi = {
  list: vi.fn(),
  create: vi.fn(),
  delete: vi.fn(),
  get: vi.fn(),
  update: vi.fn(),
  addMember: vi.fn(),
  removeMember: vi.fn()
}

const mockCohortApi = {
  onSummaryRebuilt: vi.fn(() => () => undefined),
  getSummaryStatus: vi.fn(async () => ({ is_stale: false, last_rebuilt_at: null })),
  getVariants: vi.fn(),
  getColumnMeta: vi.fn()
}

const mockCasesApi = {
  availableBuilds: vi.fn()
}

vi.mock('@renderer/composables/useApiService', () => ({
  useApiService: () => ({
    api: {
      analysisGroups: mockAnalysisGroupsApi,
      cohort: mockCohortApi,
      cases: mockCasesApi
    }
  })
}))

vi.mock('@renderer/services/LogService', () => ({
  logService: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }
}))

function makeFilters(): FilterState {
  return {
    searchQuery: '',
    geneSymbol: '',
    consequences: [],
    funcs: [],
    clinvars: [],
    maxGnomadAf: null,
    minCadd: null,
    maxInternalAf: null,
    minCarriers: null,
    tagIds: [],
    starredOnly: false,
    hasCommentOnly: false,
    acmgClassifications: [],
    annotationScope: 'case',
    activePanelIds: [],
    panelPaddingBp: 5000,
    inheritanceModes: [],
    analysisGroupId: null,
    considerPhasing: false,
    columnFilters: {}
  }
}

describe('Domain 1 renderer regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetAnalysisGroupsState()
  })

  it('Finding 1: resetAnalysisGroupsState clears cached groups and drops stale in-flight loadGroups responses', async () => {
    let resolveStale!: (value: unknown) => void
    mockAnalysisGroupsApi.list.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStale = resolve
        })
    )

    const { groups, loadGroups } = useAnalysisGroups()
    const inflight = loadGroups()

    // Simulate switching databases while the previous DB's loadGroups is still in flight.
    resetAnalysisGroupsState()
    resolveStale([{ id: 99, name: 'Stale DB Group', group_type: 'family', member_count: 3 }])
    await inflight

    expect(groups.value).toEqual([])
  })

  it('Finding 1 (useCohortData): reset() drops stale in-flight page cursors and availableBuilds responses', async () => {
    let resolvePage!: (value: unknown) => void
    mockCohortApi.getVariants
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePage = resolve
          })
      )
      .mockResolvedValueOnce({ data: [], total_count: 0 })

    let resolveBuilds!: (value: unknown) => void
    mockCasesApi.availableBuilds.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveBuilds = resolve
        })
    )

    const [cohortData, app] = withSetup(() => useCohortData())
    const page1 = cohortData.queryPage({ offset: 0, limit: 25 })
    const buildsPromise = cohortData.loadAvailableBuilds()

    // Switch databases while both DB A requests are in flight.
    cohortData.reset()
    resolvePage({ data: [], total_count: 50, next_cursor: 'stale-db-a-cursor' })
    resolveBuilds([{ build: 'GRCh37', caseCount: 4 }])
    await Promise.all([page1, buildsPromise])

    expect(cohortData.availableBuilds.value).toEqual([])

    // Page 2 query on DB B must NOT reuse the stale cursor from DB A.
    await cohortData.queryPage({ offset: 25, limit: 25 })
    const secondCallParams = mockCohortApi.getVariants.mock.calls[1]?.[0] as { cursor?: string }
    expect(secondCallParams.cursor).toBeUndefined()
    app.unmount()
  })

  it('Finding 7: useGeneAutocomplete drops out-of-order stale suggestion responses', async () => {
    let resolveFirst!: (value: string[]) => void
    let resolveSecond!: (value: string[]) => void
    const geneSymbols = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<string[]>((resolve) => {
            resolveFirst = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<string[]>((resolve) => {
            resolveSecond = resolve
          })
      )

    const api = { variants: { geneSymbols } } as unknown as WindowAPI
    const [result, app] = withSetup(() => useGeneAutocomplete(api, ref(1), ref(makeFilters())))

    const p1 = result.searchGeneSymbols('BR')
    const p2 = result.searchGeneSymbols('BRCA')

    // Second request resolves first, then stale first request resolves later.
    resolveSecond(['BRCA1', 'BRCA2'])
    await p2
    expect(result.geneSymbolSuggestions.value).toEqual(['BRCA1', 'BRCA2'])

    resolveFirst(['BRAF', 'BRCA1'])
    await p1
    expect(result.geneSymbolSuggestions.value).toEqual(['BRCA1', 'BRCA2'])

    app.unmount()
  })

  it('Finding 10: cancelled router navigation does not poison selfNavigations for future genuine navigations', async () => {
    let blockTarget = true
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/case', name: 'case', component: { template: '<div />' } },
        { path: '/cohort', name: 'cohort', component: { template: '<div />' } }
      ]
    })

    router.beforeEach((to) => {
      if (blockTarget && to.query.q === 'blocked') {
        return false
      }
      return true
    })

    await router.push({ name: 'case' })
    await router.isReady()
    installUrlStateSync(router)
    await nextTick()

    const q = ref<string | undefined>(undefined)
    const applySpy = vi.fn((val: string | undefined) => {
      q.value = val
    })

    const [, app] = withSetup(() => {
      useUrlParam({
        route: 'case',
        key: 'q',
        priority: 1,
        history: 'replace',
        read: () => q.value,
        apply: applySpy,
        watchSource: q
      })
    })

    // Trigger a self-navigation that gets cancelled by the guard.
    q.value = 'blocked'
    await nextTick()
    await new Promise((r) => setTimeout(r, 10))
    expect(router.currentRoute.value.query.q).toBeUndefined()

    // Reset local state and allow the navigation — an external navigation to ?q=blocked
    // must trigger applySpy (not be swallowed by a leaked selfNavigations entry).
    q.value = undefined
    await nextTick()
    applySpy.mockClear()
    blockTarget = false

    await router.push({ name: 'case', query: { q: 'blocked' } })
    await nextTick()
    await new Promise((r) => setTimeout(r, 10))

    expect(applySpy).toHaveBeenCalledWith('blocked')
    app.unmount()
  })
})
