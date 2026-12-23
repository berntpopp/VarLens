/**
 * What a list of variants does when annotations or tags are changed in another
 * tab, in another browser or by another user (web mode).
 *
 * The cells follow by themselves. The list does not: where a filter or the
 * order reads annotations, the change could add or remove rows, also the one
 * the user is working on. Its rows and their order therefore stay as they are,
 * and a notice offers to refresh. Only the user's own doing (a refresh,
 * another filter, a change made in this tab) loads such a list again.
 */
import { onScopeDispose, ref, watch, type Ref } from 'vue'
import type { AnnotationChangeEvent } from '../../../shared/types/annotation-events'
import { spreadDelay } from '../utils/spreadDelay'
import { useApiService } from './useApiService'
import { onChangedElsewhere } from './useAnnotationEvents'

export interface AnnotatedList {
  /** Null: the list is of every case. */
  caseId: () => number | null
  /** Such a change can add, remove or reorder rows. */
  dependsOn: (event: AnnotationChangeEvent) => boolean
  /** The tags of rows are part of the loaded pages. */
  tags?: {
    /** One variant is read by itself (`onTagsShown`), several come with their page. */
    readsRowsItself: boolean
    /** Pages that are kept and not shown have old tags. */
    forgetOtherPages: () => void
    reloadPage: () => unknown
    /** False while hidden or while something is open on a row. */
    canReload: () => boolean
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

const changesTags = ({ kind, global }: AnnotationChangeEvent): boolean =>
  kind === 'tag' || (kind === 'any' && global === undefined)

export function useChangesElsewhere(list: AnnotatedList): ChangesElsewhere {
  const { api } = useApiService()
  const { tags } = list
  const isOutOfDate = ref(false)
  let isReloadDue = false
  let timer: ReturnType<typeof setTimeout> | undefined

  function reloadIfDue(): void {
    if (!isReloadDue || timer !== undefined || tags?.canReload() !== true) return
    isReloadDue = false
    if (!isOutOfDate.value) void tags.reloadPage()
  }

  const unsubscribe = onChangedElsewhere(api, (event) => {
    const caseId = list.caseId()
    if (caseId !== null && event.caseId !== null && event.caseId !== caseId) return
    if (list.dependsOn(event)) isOutOfDate.value = true
    if (tags === undefined || !changesTags(event)) return
    tags.forgetOtherPages()
    if (tags.readsRowsItself && event.variantId !== null) return
    isReloadDue = true
    timer ??= setTimeout(() => {
      timer = undefined
      reloadIfDue()
    }, spreadDelay(tags.intervalMs))
  })
  if (tags !== undefined) watch(tags.canReload, reloadIfDue)
  onScopeDispose(() => {
    unsubscribe()
    clearTimeout(timer)
  })

  return {
    isOutOfDate,
    markUpToDate: () => (isOutOfDate.value = false),
    noteChange: (isListAffected) => {
      if (isListAffected) isOutOfDate.value = true
      tags?.forgetOtherPages()
      isReloadDue = true
      reloadIfDue()
    }
  }
}
