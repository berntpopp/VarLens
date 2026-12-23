/**
 * Keeps the family and the tags of a filter in step with those that exist, as
 * `usePanelFilterSync` does for gene panels: one that was deleted, here or by
 * another user, cannot stay in a filter that no longer names it. The same goes
 * for one that comes with a preset or a link. The user is told, as the results
 * change with it.
 */
import { inject, watch, type Ref } from 'vue'
import { useQuery } from '@pinia/colada'
import type { FilterState } from '../../../shared/types/filters'
import { tagListQuery } from '../queries/tags'
import { useAnalysisGroups } from './useAnalysisGroups'
import { AppStateKey } from './useAppState'

export function useDeletedFilterValues(filters: Ref<FilterState>): void {
  const { groups, loaded, loadGroups } = useAnalysisGroups()
  /** Undefined until it was read. */
  const { data: tags, refetch: readTags } = useQuery(tagListQuery)
  const appState = inject(AppStateKey, null)

  function tell(what: string, name: string | undefined): void {
    const subject = name === undefined ? `A ${what}` : `The ${what} "${name}"`
    appState?.showSnack(
      `${subject} no longer exists and was removed from the filter. Results are not restricted to it any more.`,
      'warning',
      { timeout: -1 }
    )
  }

  // One that the list does not hold may be newer than the list: it is read first.
  watch(
    () => filters.value.analysisGroupId,
    (id) => {
      if (id !== null && !groups.value.some((group) => group.id === id)) void loadGroups()
    },
    { immediate: true }
  )
  watch(groups, (now, before) => {
    const id = filters.value.analysisGroupId
    if (!loaded.value || id === null || now.some((group) => group.id === id)) return
    filters.value.analysisGroupId = null
    tell('family', before.find((group) => group.id === id)?.name)
  })

  const missingTags = (): number[] =>
    tags.value === undefined
      ? []
      : filters.value.tagIds.filter((id) => !tags.value!.some((tag) => tag.id === id))
  watch(
    () => filters.value.tagIds.join(','),
    () => {
      if (missingTags().length > 0) void readTags().catch(() => undefined) // logged by the cache
    },
    { immediate: true }
  )
  watch(tags, (_now, before) => {
    const missing = missingTags()
    if (missing.length === 0) return
    filters.value.tagIds = filters.value.tagIds.filter((id) => !missing.includes(id))
    for (const id of missing) tell('tag', before?.find((tag) => tag.id === id)?.name)
  })
}
