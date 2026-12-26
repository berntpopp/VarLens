/**
 * What the case list can be filtered by, next to its search: cohort groups
 * (`useCaseMetadata`) and the HPO terms assigned across all cases.
 */
import { ref, watch, type Ref } from 'vue'
import { unwrapIpcResult } from '../../../shared/types/errors'
import { logService } from '../services/LogService'
import { formatError } from '../utils/ipc-result'
import { useApiService } from './useApiService'
import { isOneOf, useCaseChanges } from './useCaseEvents'
import { useCaseMetadata } from './useCaseMetadata'

export function useCaseFilterOptions(selectedCohortIds: Ref<number[]>) {
  const { api } = useApiService()
  const { cohortGroupsCache } = useCaseMetadata()
  const availableHpoTerms = ref<Array<{ hpo_id: string; label: string }>>([])

  async function loadHpoTerms(): Promise<void> {
    if (!api) return
    try {
      const terms = unwrapIpcResult(await api.caseMetadata.distinctHpoTerms())
      availableHpoTerms.value = terms.map((t) => ({
        hpo_id: t.hpo_id,
        label: `${t.hpo_label} (${t.hpo_id})`
      }))
    } catch (e) {
      logService.warn('Failed to load HPO terms: ' + formatError(e), 'case-list')
      availableHpoTerms.value = []
    }
  }
  useCaseChanges((changes) => {
    if (changes.some((change) => isOneOf(change, 'hpo'))) void loadHpoTerms()
  })

  // A group that was deleted, here or elsewhere, is no longer a filter.
  watch(cohortGroupsCache, (groups) => {
    const kept = selectedCohortIds.value.filter((id) => groups.some((g) => g.id === id))
    if (kept.length < selectedCohortIds.value.length) selectedCohortIds.value = kept
  })

  return { availableHpoTerms, loadHpoTerms }
}
