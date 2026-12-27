/**
 * What a list of variants does when annotations, tags, transcripts, or the gene panels or
 * the family it is filtered by are changed in another tab, in another browser
 * or by another user (web mode).
 *
 * The cells follow by themselves. The list does not: where a filter or the
 * order reads annotations, the change could add or remove rows, also the one
 * the user is working on. Its rows and their order therefore stay as they are,
 * and a notice offers to refresh. Only the user's own doing (a refresh,
 * another filter, a change made in this tab) loads such a list again.
 */
import { onScopeDispose, ref, watch, type Ref } from 'vue'
import type { AnnotationChangeEvent } from '../../../shared/types/annotation-events'
import { ANY_CASE_CHANGED, type CaseChangeEvent } from '../../../shared/types/case-events'
import { isTrioMode } from '../../../shared/types/inheritance'
import { spreadDelay } from '../utils/spreadDelay'
import { useApiService } from './useApiService'
import { familyImportChanges, useAnalysisGroups } from './useAnalysisGroups'
import { onChangedElsewhere, onElsewhere } from './useAnnotationEvents'

export interface FilterDefinitions {
  panels: readonly number[]
  /** `any`: every family there is. */
  families: readonly number[] | 'any'
  /** The sex of every case (the case view follows that of its case: `phenotypeChange`). */
  sex?: boolean
}

/** Only a trio mode reads the family. */
export const familiesRead = (
  familyId: number | null | undefined,
  modes: readonly string[] | undefined
): number[] => (familyId != null && modes?.some(isTrioMode) === true ? [familyId] : [])

export interface AnnotatedList {
  /** Null: the list is of every case. */
  caseId: () => number | null
  /** Such a change can add, remove or reorder rows. */
  dependsOn: (event: AnnotationChangeEvent) => boolean
  /** The definitions that decide which rows there are, by id. */
  filteredBy: () => FilterDefinitions
  /** Tags and transcripts are part of the loaded pages. */
  tags?: {
    /** The tags of one variant are read by itself (`onTagsShown`), several come with their page. */
    readsRowsItself: boolean
    /** Pages that are kept and not shown have old tags. */
    forgetOtherPages: () => void
    reloadPage: () => unknown
    /** False while hidden or while something is open on a row. */
    canReload: () => boolean
    /** For what follows the rows on screen, while those stay as they are. */
    readOpenRow?: () => unknown
    /** At most one reload in about this time. */
    intervalMs: number
  }
}

export interface ChangesElsewhere {
  /** Rows may be missing, surplus or in another order by now. */
  isOutOfDate: Ref<boolean>
  /** Call when the list is loaded anew. */
  markUpToDate: () => void
  /** Its cells changed elsewhere; `isListAffected`: its rows or their order, too. */
  noteChange: (isListAffected: boolean) => void
}

const isOneOf = (id: number | undefined, ids: readonly number[] | 'any'): boolean =>
  ids === 'any' || (id === undefined ? ids.length > 0 : ids.includes(id))

/** The loaded pages contain what changed. */
const changesPages = ({ kind, global }: AnnotationChangeEvent): boolean =>
  kind === 'tag' || kind === 'transcript' || (kind === 'any' && global === undefined)

export function useChangesElsewhere(list: AnnotatedList): ChangesElsewhere {
  const { api } = useApiService()
  const { tags } = list
  const { loadGroups } = useAnalysisGroups()
  const isOutOfDate = ref(false)
  let isReloadDue = false
  let timer: ReturnType<typeof setTimeout> | undefined

  function reloadIfDue(): void {
    if (!isReloadDue || timer !== undefined || tags?.canReload() !== true) return
    isReloadDue = false
    void (isOutOfDate.value ? tags.readOpenRow?.() : tags.reloadPage())
  }

  function reloadLater(intervalMs: number): void {
    timer ??= setTimeout(() => {
      timer = undefined
      reloadIfDue()
    }, spreadDelay(intervalMs))
  }

  const unsubscribe = onChangedElsewhere(api, (event) => {
    const caseId = list.caseId()
    if (caseId !== null && event.caseId !== null && event.caseId !== caseId) return
    if (list.dependsOn(event)) isOutOfDate.value = true
    if (tags === undefined || !changesPages(event)) return
    tags.forgetOtherPages()
    if (event.kind === 'tag' && tags.readsRowsItself && event.variantId !== null) return
    isReloadDue = true
    reloadLater(tags.intervalMs)
  })
  const unsubscribeDefinitions = onElsewhere(
    api?.caseMetadata?.onChanged,
    ANY_CASE_CHANGED,
    ({ kind, id }: CaseChangeEvent) => {
      const { panels, families, sex } = list.filteredBy()
      const isAny = kind === 'any'
      const isAffected =
        ((isAny || kind === 'panels') && isOneOf(id, panels)) ||
        ((isAny || kind === 'families') && isOneOf(id, families)) ||
        ((isAny || kind === 'sex') && sex === true)
      if (!isAffected) return
      isOutOfDate.value = true
      tags?.forgetOtherPages()
    }
  )
  let isListNew = false // loaded after the families were last read
  watch(familyImportChanges, (changes) => {
    const wasListNew = isListNew
    isListNew = false
    const { families } = list.filteredBy()
    const isAffected = changes.some(
      // A new list leaves out the incomplete families already. One that is complete
      // by now can have become so after the rows were read.
      ({ familyId, isUnfinished }) => isOneOf(familyId, families) && !(wasListNew && isUnfinished)
    )
    if (!isAffected) return
    isOutOfDate.value = true
    tags?.forgetOtherPages()
  })
  if (tags !== undefined) watch(tags.canReload, reloadIfDue)
  onScopeDispose(() => {
    unsubscribe()
    unsubscribeDefinitions()
    clearTimeout(timer)
  })

  return {
    isOutOfDate,
    markUpToDate: () => {
      isOutOfDate.value = false
      // Which families these rows leave out, as the filter panel says.
      if (list.filteredBy().families.length === 0) return
      isListNew = true
      void loadGroups()
    },
    noteChange: (isListAffected) => {
      if (isListAffected) isOutOfDate.value = true
      tags?.forgetOtherPages()
      isReloadDue = true
      // A change of one case comes to the few who have it open, for a list of all cases to everybody.
      if (list.caseId() !== null || tags === undefined) reloadIfDue()
      else reloadLater(tags.intervalMs)
    }
  }
}
