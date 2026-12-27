/**
 * Composable for gene burden association analysis.
 *
 * Wraps CohortAPI association methods and case metadata loading
 * with typed access via useApiService (no window.api casting).
 */

import { computed } from 'vue'
import { useApiService } from './useApiService'
import { useCapabilityStore } from '../stores/capabilityStore'
import { logService } from '../services/LogService'
import { unwrapIpcResult } from '../../../shared/types/errors'
import { consequenceTerms } from '../utils/association-filters'
import { formatError } from '../utils/ipc-result'
import type { CaseWithCohorts, WindowAPI } from '../../../shared/types/api'
import type { EarlierAssociationRun } from '../../../shared/types/association-api'

interface CaseInfo {
  id: number
  name: string
  status: string | null
  sex: string | null
  cohortIds: number[]
  genomeBuild?: string
}

interface CohortGroup {
  id: number
  name: string
}

/** Rows per request: the most the case query accepts. */
const CASE_PAGE_SIZE = 1000

/**
 * Every case of the database, newest first. A group that silently misses cases gives wrong
 * statistics, so this reads page after page until one is not full. Pages follow the case name,
 * which is unique: cases imported together can share a creation time, and pages cut through
 * equal keys can repeat or lose a row.
 */
async function queryAllCases(query: WindowAPI['cases']['query']): Promise<CaseWithCohorts[]> {
  const byId = new Map<number, CaseWithCohorts>()
  for (let offset = 0; ; offset += CASE_PAGE_SIZE) {
    const page = unwrapIpcResult(
      await query({
        limit: CASE_PAGE_SIZE,
        offset,
        sort_by: 'name',
        sort_order: 'asc',
        _count_needed: false
      })
    ).data
    // An import between two pages shifts the later ones; the id keeps a case from counting twice.
    for (const row of page) byId.set(row.id, row)
    if (page.length < CASE_PAGE_SIZE) break
  }
  return [...byId.values()].sort((a, b) => b.created_at - a.created_at)
}

export function useAssociation() {
  const { api } = useApiService()
  // Association runs in both runtimes (web: per-user runs on Postgres). The
  // capability still decides availability, so a session without it (e.g. no
  // capability document yet) shows the reason instead of failing.
  const capabilities = useCapabilityStore()
  const unavailableReason = computed(() => capabilities.capabilityReason('cohortAssociation'))

  async function runAssociation(config: unknown): Promise<unknown> {
    if (!api) throw new Error('API not available')
    capabilities.requireCapability('cohortAssociation')
    return unwrapIpcResult(await api.cohort.runAssociation(config))
  }

  /**
   * Follows the user's analysis that another page started (before a reload, in
   * another tab) and resolves with its result. Null when there is none.
   */
  async function resumeAssociation(
    onFound: (run: EarlierAssociationRun) => void
  ): Promise<unknown> {
    if (!api || !capabilities.canUse('cohortAssociation')) return null
    let found = false
    try {
      return unwrapIpcResult(
        await api.cohort.resumeAssociation((run) => {
          found = true
          onFound(run)
        })
      )
    } catch (e) {
      if (found) throw e
      logService.warn(
        'Failed to look for an earlier analysis: ' + formatError(e, 'unknown error'),
        'association'
      )
      return null
    }
  }

  function cancelAssociation(): void {
    if (!api || !capabilities.canUse('cohortAssociation')) return
    api.cohort.cancelAssociation().catch((e) => {
      logService.warn(
        'Failed to cancel association: ' + formatError(e, 'unknown error'),
        'association'
      )
    })
  }

  function onAssociationProgress(
    callback: (progress: { completed: number; total: number }) => void
  ): () => void {
    if (!api || !capabilities.canUse('cohortAssociation')) return () => {}
    return api.cohort.onAssociationProgress(callback)
  }

  async function loadCasesWithMetadata(): Promise<{
    cases: CaseInfo[]
    cohortGroups: CohortGroup[]
  }> {
    if (!api) return { cases: [], cohortGroups: [] }

    const cohortsResult = await api.caseMetadata.listCohorts()
    const cohorts = unwrapIpcResult(cohortsResult)

    if (typeof api.cases.query === 'function') {
      const rawCases = await queryAllCases((params) => api.cases.query(params))
      const cases: CaseInfo[] = rawCases.map((c) => ({
        id: c.id,
        name: c.name,
        status: c.affected_status ?? null,
        sex: c.sex ?? null,
        cohortIds: c.cohort_ids ?? [],
        genomeBuild: c.genome_build ?? 'GRCh38'
      }))
      return { cases, cohortGroups: cohorts }
    }

    const caseListResult = await api.cases.list()
    const caseList = unwrapIpcResult(caseListResult)
    const cases = await Promise.all(
      caseList.map(async (c: { id: number; name: string }) => {
        try {
          const fullMeta = unwrapIpcResult(await api.caseMetadata.getFullMetadata(c.id))
          return {
            id: c.id,
            name: c.name,
            status: fullMeta?.metadata?.affected_status ?? null,
            sex: fullMeta?.metadata?.sex ?? null,
            cohortIds: fullMeta?.cohorts?.map((co: CohortGroup) => co.id) ?? []
          }
        } catch (e) {
          logService.warn(
            `Failed to load metadata for case ${c.id}: ` + formatError(e, 'unknown error'),
            'association'
          )
          return { id: c.id, name: c.name, status: null, sex: null, cohortIds: [] }
        }
      })
    )
    return { cases, cohortGroups: cohorts }
  }

  /** Consequence terms to offer for the `func` filter, from the terms stored in the database. */
  async function loadConsequenceTerms(): Promise<string[]> {
    if (!api) return []
    try {
      const meta = unwrapIpcResult(await api.cohort.getColumnMeta())
      return consequenceTerms(meta.find((column) => column.key === 'func')?.distinctValues)
    } catch (e) {
      logService.warn(
        'Failed to load the consequence terms: ' + formatError(e, 'unknown error'),
        'association'
      )
      return consequenceTerms(undefined)
    }
  }

  return {
    runAssociation,
    resumeAssociation,
    cancelAssociation,
    onAssociationProgress,
    loadCasesWithMetadata,
    loadConsequenceTerms,
    unavailableReason
  }
}
