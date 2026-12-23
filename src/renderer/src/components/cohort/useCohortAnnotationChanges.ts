/**
 * The cohort list when annotations, gene panels or families change: saved here, a filter on them loads
 * the list again; changed elsewhere, the list stays (`useChangesElsewhere`).
 */
import { inject, watch, type Ref } from 'vue'
import { AppStateKey } from '../../composables/useAppState'
import {
  familiesRead,
  readsTranscripts,
  useChangesElsewhere
} from '../../composables/useChangesElsewhere'
import type { AnnotationChangeEvent } from '../../../../shared/types/annotation-events'
import type { ColumnFiltersParam } from '../../../../shared/types/column-filters'
import type { CohortVariant } from '../../../../shared/types/cohort'
import type { FilterState } from '../../../../shared/types/filters'
import { isTrioMode } from '../../../../shared/types/inheritance'
import { isWebRuntime } from '../../utils/runtime-mode'

/**
 * Every tag or transcript set in any case can concern a row here, and only the server can
 * tell which: the page is loaded again, for all of them together.
 */
const TAGS_RELOAD_MS = 10_000

export function useCohortAnnotationChanges(options: {
  filters: Ref<FilterState>
  /** Of the table's headers and of the filter drawer. */
  columnFilters: () => ColumnFiltersParam | undefined
  sortBy: Ref<ReadonlyArray<{ key: string }>>
  rows: Ref<CohortVariant[]>
  isActive: Ref<boolean>
  isRowInUse: () => boolean
  forgetOtherPages: () => void
  refetchCurrentPage: () => Promise<void>
  /** Reloads now or once the view is shown. */
  requestReload: () => Promise<void>
}) {
  const { filters } = options
  /** The filters or the order read what changed. */
  function listReads(kind: AnnotationChangeEvent['kind']): boolean {
    const f = filters.value
    const is = (...kinds: Array<typeof kind>): boolean => kind === 'any' || kinds.includes(kind)
    if (f.unreviewedHotOnly === true) return is('star', 'comment', 'acmg', 'tag', 'transcript')
    return (
      (is('tag') && f.tagIds.length > 0) ||
      (is('comment') && f.hasCommentOnly) ||
      (is('star') && f.starredOnly) ||
      (is('acmg') && f.acmgClassifications.length > 0) ||
      (is('transcript') &&
        readsTranscripts({
          texts: [f.geneSymbol, f.searchQuery],
          terms: [f.consequences, f.funcs],
          modes: f.inheritanceModes,
          columns: options.columnFilters(),
          sortBy: options.sortBy.value
        }))
    )
  }
  const { isOutOfDate, markUpToDate } = useChangesElsewhere({
    caseId: () => null,
    dependsOn: ({ kind }) => listReads(kind),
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

  // The details panel follows the row it was opened from.
  const appState = inject(AppStateKey, null)
  watch(options.rows, (rows) => {
    const open = appState?.selectedPanelVariant.value
    if (open == null || !('variant_key' in open)) return
    const row = rows.find(({ variant_key }) => variant_key === open.variant_key)
    if (row !== undefined && row.transcript !== open.transcript) appState?.updatePanelVariant(row)
  })

  return {
    isOutOfDate,
    markUpToDate,
    /** Call after a save in this table. */
    annotationSaved: (): void => {
      if (!isWebRuntime()) return
      if ((['star', 'comment', 'acmg', 'tag'] as const).some(listReads))
        void options.requestReload()
    }
  }
}
