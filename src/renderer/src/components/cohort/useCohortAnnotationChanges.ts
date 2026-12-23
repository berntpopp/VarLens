/**
 * The cohort list when annotations, gene panels or families change: saved here, a filter on them loads
 * the list again; changed elsewhere, the list stays (`useChangesElsewhere`).
 */
import { computed, type Ref } from 'vue'
import { familiesRead, useChangesElsewhere } from '../../composables/useChangesElsewhere'
import type { FilterState } from '../../../../shared/types/filters'
import { isTrioMode } from '../../../../shared/types/inheritance'
import { hasAnnotationFilters } from '../../utils/filters'
import { isWebRuntime } from '../../utils/runtime-mode'

/**
 * Every tag set in any case can concern a row here, and only the server can
 * tell which: the page is loaded again, for all of them together.
 */
const TAGS_RELOAD_MS = 10_000

export function useCohortAnnotationChanges(options: {
  filters: Ref<FilterState>
  isActive: Ref<boolean>
  isRowInUse: () => boolean
  forgetOtherPages: () => void
  refetchCurrentPage: () => Promise<void>
  /** Reloads now or once the view is shown. */
  requestReload: () => Promise<void>
}) {
  const { filters } = options
  const isFiltered = computed(
    () => hasAnnotationFilters(filters.value) || filters.value.unreviewedHotOnly === true
  )
  const isFilteredByTag = computed(
    () => filters.value.tagIds.length > 0 || filters.value.unreviewedHotOnly === true
  )
  const { isOutOfDate, markUpToDate } = useChangesElsewhere({
    caseId: () => null,
    dependsOn: ({ kind }) =>
      kind === 'tag' ? isFilteredByTag.value : kind !== 'tag-list' && isFiltered.value,
    filteredBy: () => {
      const { activePanelIds, analysisGroupId, inheritanceModes } = filters.value
      const isAnyFamily = analysisGroupId === null && inheritanceModes.some(isTrioMode)
      return {
        panels: activePanelIds,
        families: isAnyFamily ? 'any' : familiesRead(analysisGroupId, inheritanceModes),
        sex: inheritanceModes.length > 0
      }
    },
    tags: {
      readsRowsItself: false,
      forgetOtherPages: options.forgetOtherPages,
      reloadPage: options.refetchCurrentPage,
      canReload: () => options.isActive.value && !options.isRowInUse(),
      intervalMs: TAGS_RELOAD_MS
    }
  })

  return {
    isOutOfDate,
    markUpToDate,
    /** Call after a save in this table. */
    annotationSaved: (): void => {
      if (isWebRuntime() && (isFiltered.value || isFilteredByTag.value))
        void options.requestReload()
    }
  }
}
