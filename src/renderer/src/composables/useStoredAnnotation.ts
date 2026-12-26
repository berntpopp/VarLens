/**
 * One stored annotation row, loaded before anything edits it.
 *
 * "Nothing stored" and "not loaded" look alike on screen, and a failed load is
 * only logged. An editor that starts from a row that was not loaded replaces
 * the stored comment or evidence on save, so every editor asks here first.
 */
import { computed, ref, watch, type ComputedRef } from 'vue'
import type { WindowAPI } from '../../../shared/types/api'
import {
  confirmedAnnotation,
  databaseSession,
  isAnnotationKnown,
  mustBeRead,
  outdatedCount,
  readAnnotation,
  rowKey,
  type AnnotationRow,
  type AnnotationRowRef
} from './annotation-cache'
import { loadAnnotationRow, rereadAnnotations } from './annotation-loads'
import { NotSentError } from './annotation-messages'
import { isFollowedUp, OtherDatabaseError } from './annotation-writes'
import { useApiService } from './useApiService'

export type StoredAnnotationState = 'loading' | 'ready' | 'failed'

/** Loads the row unless it is known; false when it stays unknown. */
export async function ensureStoredAnnotation(
  api: WindowAPI | undefined,
  row: AnnotationRowRef
): Promise<boolean> {
  // A second read, should a write have settled during the first and outdated it.
  for (let reads = 0; reads < 2 && mustBeRead(row); reads++) {
    if (!(await loadAnnotationRow(api, row))) break
  }
  return isAnnotationKnown(row)
}

/**
 * What a write in its turn finds stored, as far as this window knows; a
 * `NotSentError` when that cannot be read. The database compares it again when
 * it writes, so it is only read where the known row is missing or doubtful.
 */
export async function storedForWrite(
  api: WindowAPI,
  row: AnnotationRowRef,
  failure: string
): Promise<AnnotationRow | null> {
  const session = databaseSession()
  const isDoubtful = (): boolean => mustBeRead(row) || isFollowedUp(row)
  // A second read, should an event have outdated the first.
  for (let reads = 0; reads < 2 && isDoubtful(); reads++) {
    const isRead = await rereadAnnotations(api, [row])
    if (databaseSession() !== session) throw new OtherDatabaseError()
    if (!isRead) throw new NotSentError(failure)
  }
  const stored = confirmedAnnotation(row)
  if (stored === undefined) throw new NotSentError(failure)
  return stored
}

export interface StoredAnnotation {
  /** Editable once `ready`. `loading` also while the row is null (its build is not known yet). */
  state: ComputedRef<StoredAnnotationState>
  /** The stored row, or what was last known of it. */
  stored: ComputedRef<AnnotationRow | null>
  retry: () => Promise<void>
}

/**
 * Tracks the row one editor shows. `active` is a dialog's open state: nothing
 * is loaded while it is closed, and each opening starts anew.
 */
export function useStoredAnnotation(
  row: () => AnnotationRowRef | null,
  active: () => boolean = () => true
): StoredAnnotation {
  const { api } = useApiService()

  const opening = ref(0)
  watch(active, (isActive) => isActive && opening.value++, { flush: 'sync' })
  const target = computed(() => {
    const r = row()
    return r === null ? null : `${opening.value}:${rowKey(r)}`
  })

  // Once known, a cleared cache must not close an editor in use.
  const lastKnown = computed<{ target: string; stored: AnnotationRow | null } | null>(
    (previous) => {
      const r = row()
      if (r === null || target.value === null) return null
      if (isAnnotationKnown(r)) return { target: target.value, stored: readAnnotation(r) ?? null }
      return previous?.target === target.value ? previous : null
    }
  )

  const loading = ref(false)
  let latest = 0
  async function retry(): Promise<void> {
    const r = row()
    const run = ++latest
    loading.value = r !== null && lastKnown.value === null
    if (r !== null && mustBeRead(r)) await ensureStoredAnnotation(api, r)
    if (run === latest) loading.value = false
  }
  // Also when another session changed the row meanwhile.
  watch([target, outdatedCount], () => active() && void retry(), { immediate: true })

  return {
    state: computed(() => {
      if (lastKnown.value !== null) return 'ready'
      return loading.value || target.value === null ? 'loading' : 'failed'
    }),
    stored: computed(() => lastKnown.value?.stored ?? null),
    retry
  }
}
