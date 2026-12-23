import {
  ref,
  computed,
  watch,
  toValue,
  inject,
  hasInjectionContext,
  getCurrentScope,
  onScopeDispose,
  type Ref,
  type MaybeRefOrGetter
} from 'vue'
import { getActivePinia } from 'pinia'
import { useApiService } from './useApiService'
import { storedChange } from './useAnnotations'
import { unwrapIpcResult } from '../../../shared/types/errors'
import type { BatchPerCaseAnnotationUpdates, WindowAPI } from '../../../shared/types/api'
import {
  caseRow,
  confirmedAnnotation,
  databaseSession,
  isAnnotationKnown,
  readAnnotation,
  readCaseAnnotation,
  type AnnotationRowRef,
  type VariantCoords
} from './annotation-cache'
import { errorText, rereadAnnotations } from './annotation-loads'
import { lateMessage, NotSentError } from './annotation-messages'
import { writeAnnotations } from './annotation-writes'
import { invalidateTags } from '../queries/tags'
import { logService } from '../services/LogService'
import { AppStateKey } from './useAppState'
import { APP_CONFIG } from '../../../shared/config/app.config'

export const MAX_BULK_TRIAGE_SELECTION = APP_CONFIG.BULK_TRIAGE_MAX

/** Tables that show rows of a case; each reloads its page after a bulk write to that case. */
const openTables = new Set<(caseId: number) => Promise<void>>()

export function _resetOpenTablesForTesting(): void {
  openTables.clear()
}

/**
 * Call at the click. The check calls a bulk class off when one of the rows has
 * another class by then than it showed. Rows that were not loaded showed none,
 * which the confirmation says.
 */
function requireSeenClasses(api: WindowAPI, rows: AnnotationRowRef[]): () => Promise<void> {
  const shown = rows.filter(isAnnotationKnown).map((row) => ({
    row,
    classes: [readAnnotation(row), confirmedAnnotation(row)].map(
      (seen) => seen?.acmg_classification ?? null
    )
  }))
  return async () => {
    if (!(await rereadAnnotations(api, rows))) {
      throw new NotSentError('The stored classes could not be loaded. Nothing was changed.')
    }
    const changed = shown.filter(
      ({ row, classes }) => !classes.includes(confirmedAnnotation(row)?.acmg_classification ?? null)
    )
    if (changed.length === 0) return
    throw new NotSentError(
      `The class of ${changed.length} selected variant(s) was changed meanwhile, so nothing was saved. Check them and apply again.`
    )
  }
}

export interface UseBulkTriageSelectionOptions<T> {
  items: Ref<readonly T[]> | (() => readonly T[])
  getItemId: (item: T) => number
  caseId: MaybeRefOrGetter<number | null | undefined>
  onTriageApplied?: () => void | Promise<void>
}

export function useBulkTriageSelection<T>(options: UseBulkTriageSelectionOptions<T>) {
  const { items, getItemId, caseId, onTriageApplied } = options
  const { api } = useApiService()
  const appState = hasInjectionContext() ? inject(AppStateKey, null) : null

  const selectedIds = ref<number[]>([])
  const lastClickedId = ref<number | null>(null)
  const isExecuting = ref(false)
  const coordsById = new Map<number, VariantCoords>()

  let selectionRev = 0
  let activeApplyId = 0

  function extractCoords(item: T): VariantCoords | null {
    if (
      item !== null &&
      typeof item === 'object' &&
      'chr' in item &&
      'pos' in item &&
      'ref' in item &&
      'alt' in item
    ) {
      const v = item as unknown as VariantCoords
      return { chr: String(v.chr), pos: Number(v.pos), ref: String(v.ref), alt: String(v.alt) }
    }
    return null
  }

  // Clear selection whenever caseId changes
  watch(
    () => toValue(caseId),
    () => {
      selectionRev += 1
      activeApplyId += 1
      isExecuting.value = false
      selectedIds.value = []
      lastClickedId.value = null
      coordsById.clear()
    }
  )

  const selectedIdSet = computed(() => new Set(selectedIds.value))
  const selectedCount = computed(() => selectedIds.value.length)
  const isSelected = (id: number): boolean => selectedIdSet.value.has(id)

  const currentItems = computed(() => toValue(items))

  async function reloadTable(writtenCaseId: number): Promise<void> {
    if (toValue(caseId) === writtenCaseId) await onTriageApplied?.()
  }
  openTables.add(reloadTable)
  if (getCurrentScope()) onScopeDispose(() => openTables.delete(reloadTable))

  const isAllSelected = computed(() => {
    const list = currentItems.value
    return list.length > 0 && list.every((item) => selectedIdSet.value.has(getItemId(item)))
  })

  const isSomeSelected = computed(() => selectedCount.value > 0 && !isAllSelected.value)

  function addItemsToSelection(candidates: Iterable<{ id: number; item?: T }>): void {
    const currentSet = new Set(selectedIds.value)
    let reachedCap = false
    const toAdd: Array<{ id: number; item?: T }> = []
    for (const entry of candidates) {
      if (!currentSet.has(entry.id)) {
        if (currentSet.size >= MAX_BULK_TRIAGE_SELECTION) {
          reachedCap = true
          break
        }
        toAdd.push(entry)
        currentSet.add(entry.id)
      }
    }
    if (reachedCap) {
      appState?.showSnack(
        `Maximum bulk selection of ${MAX_BULK_TRIAGE_SELECTION.toLocaleString('en-US')} variants reached.`,
        'warning'
      )
    }
    if (toAdd.length > 0) {
      selectionRev += 1
      for (const { id, item } of toAdd) {
        if (item !== undefined) {
          const coords = extractCoords(item)
          if (coords !== null) coordsById.set(id, coords)
        }
      }
      selectedIds.value = Array.from(currentSet)
    }
  }

  function toggleSelectAll(checked: boolean): void {
    const list = currentItems.value
    if (checked) {
      addItemsToSelection(list.map((item) => ({ id: getItemId(item), item })))
    } else {
      const currentIdsSet = new Set(list.map(getItemId))
      const nextIds = selectedIds.value.filter((id) => !currentIdsSet.has(id))
      if (nextIds.length !== selectedIds.value.length) {
        selectionRev += 1
        selectedIds.value = nextIds
        for (const id of currentIdsSet) {
          coordsById.delete(id)
        }
      }
    }
  }

  function handleRowCheckboxClick(
    id: number,
    event?: { shiftKey?: boolean; target?: EventTarget | null }
  ): void {
    const list = currentItems.value
    const idList = list.map(getItemId)
    const currentIndex = idList.indexOf(id)

    if (event?.shiftKey === true && lastClickedId.value !== null) {
      const prevIndex = idList.indexOf(lastClickedId.value)
      if (prevIndex !== -1 && currentIndex !== -1) {
        const start = Math.min(prevIndex, currentIndex)
        const end = Math.max(prevIndex, currentIndex)
        addItemsToSelection(
          list.slice(start, end + 1).map((item) => ({ id: getItemId(item), item }))
        )
      } else {
        toggleSelect(id)
      }
    } else {
      toggleSelect(id)
    }

    lastClickedId.value = id
    const target = event?.target
    if (target && typeof (target as HTMLInputElement).checked === 'boolean') {
      ;(target as HTMLInputElement).checked = selectedIdSet.value.has(id)
    }
  }

  function toggleSelect(id: number): void {
    if (selectedIdSet.value.has(id)) {
      selectionRev += 1
      selectedIds.value = selectedIds.value.filter((existing) => existing !== id)
      coordsById.delete(id)
    } else {
      const item = currentItems.value.find((it) => getItemId(it) === id)
      addItemsToSelection([{ id, item }])
      if (!selectedIdSet.value.has(id)) return
    }
    lastClickedId.value = id
  }

  function clearSelection(): void {
    if (selectedIds.value.length > 0) selectionRev += 1
    selectedIds.value = []
    lastClickedId.value = null
    coordsById.clear()
  }

  /**
   * How many selected rows show a class, which a bulk pick replaces. A row of a
   * page that was not loaded with its annotations is not counted.
   */
  function countClassified(): { count: number; isComplete: boolean } {
    const cid = toValue(caseId)
    const rows = selectedIds.value.map((id) =>
      cid === undefined || cid === null ? undefined : readCaseAnnotation(cid, id)
    )
    return {
      count: rows.filter((row) => row?.acmg_classification).length,
      isComplete: !rows.includes(undefined)
    }
  }

  /** Applies the updates to every selected row; returns how many the database changed. */
  async function applyBulkTriage(updates: BatchPerCaseAnnotationUpdates): Promise<number> {
    const cid = toValue(caseId)
    if (cid === undefined || cid === null || selectedIds.value.length === 0 || !api) {
      return 0
    }
    const session = databaseSession()
    const targetIds = [...selectedIds.value]
    const mySelectionRev = selectionRev
    const myApplyId = ++activeApplyId
    const { tag_id: tagId, ...annotationUpdates } = updates
    const change = storedChange(annotationUpdates)
    const rows = targetIds.flatMap((id) => {
      const coords = coordsById.get(id)
      return coords === undefined ? [] : [caseRow(cid, id, coords)]
    })
    const send = async (): Promise<{ updatedCount: number }> =>
      unwrapIpcResult(await api.annotations.batchUpsertPerCase(cid, targetIds, updates))

    isExecuting.value = true
    try {
      const isTagOnly = Object.keys(change).length === 0
      const { updatedCount } = await (isTagOnly
        ? send()
        : writeAnnotations(api, {
            rows,
            change,
            send,
            ...(change.acmg_classification !== undefined && {
              beforeSend: requireSeenClasses(api, rows)
            }),
            onLate: (outcome) => {
              appState?.showSnack(...lateMessage(outcome))
              for (const reload of openTables) void reload(cid)
            }
          }))
      if (databaseSession() !== session) return updatedCount
      if (tagId !== undefined && getActivePinia()) await invalidateTags(true)
      // Unless the user went on selecting meanwhile.
      if (selectionRev === mySelectionRev) clearSelection()
      await Promise.allSettled([...openTables].map((reload) => reload(cid)))
      return updatedCount
    } catch (error) {
      const message = errorText(error)
      logService.error(`Bulk triage failed: ${message}`, 'useBulkTriageSelection')
      appState?.showSnack(message, 'error')
      return 0
    } finally {
      if (activeApplyId === myApplyId) isExecuting.value = false
    }
  }

  return {
    selectedIds,
    selectedCount,
    isSelected,
    isAllSelected,
    isSomeSelected,
    isExecuting,
    toggleSelect,
    toggleSelectAll,
    handleRowCheckboxClick,
    clearSelection,
    countClassified,
    applyBulkTriage
  }
}
