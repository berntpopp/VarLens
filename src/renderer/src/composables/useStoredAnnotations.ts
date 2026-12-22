/**
 * The stored annotations of one variant, loaded before anything edits them.
 *
 * The annotation cache reads as `null` both for "nothing stored" and for "not
 * loaded", and a failed load is only logged. An editor that starts from such a
 * null replaces the stored comment or evidence on save, so every writer asks
 * here first whether the stored value is known.
 */
import { computed, ref, watch, type ComputedRef } from 'vue'
import type { AnnotationScope } from '../../../shared/types/annotations'
import {
  annotationCache,
  getAnnotationCacheEpoch,
  getPerCaseByVariantId,
  hasLoadedPerCaseByVariantId,
  hasPerCaseByVariantId,
  isKeyLoading,
  unloadedSlotOf,
  variantKey,
  type VariantCoords
} from './annotation-cache'
import { useAnnotations, type UseAnnotationsOptions } from './useAnnotations'

/** `caseId: null` addresses the global annotation only. */
export interface StoredAnnotationTarget extends VariantCoords {
  caseId: number | null
  variantId?: number
  /** Only the case's own annotation matters (default: the global one too). */
  perCaseOnly?: boolean
}

export type StoredAnnotationState = 'loading' | 'ready' | 'failed'

type AnnotationLoads = Pick<
  ReturnType<typeof useAnnotations>,
  'getAnnotations' | 'loadAnnotations' | 'loadGlobalAnnotations'
>

/** What a row edits: its global annotation, and its case's in the case scope. */
export function storedTargetOf(
  row: (VariantCoords & { id?: number }) | null,
  caseId: number | null,
  scope: AnnotationScope
): StoredAnnotationTarget | null {
  if (row === null) return null
  const { chr, pos, ref: r, alt } = row
  return { chr, pos, ref: r, alt, variantId: row.id, caseId: scope === 'case' ? caseId : null }
}

function isPerCaseKnown(caseId: number, variantId: number | undefined, key: string): boolean {
  if (variantId === undefined) {
    return annotationCache.value.has(key) && unloadedSlotOf(key) !== 'perCase'
  }
  // A pending write on a row that was never loaded caches only its own fields.
  if (hasPerCaseByVariantId(caseId, variantId)) {
    return hasLoadedPerCaseByVariantId(caseId, variantId)
  }
  return getPerCaseByVariantId(caseId, variantId, key) !== undefined
}

/** `scoped`: the annotation the target's scope writes, its case's or the global one. */
type StoredSlot = 'global' | 'scoped'

function isSlotKnown(
  { getAnnotations }: AnnotationLoads,
  target: StoredAnnotationTarget,
  slot: StoredSlot
): boolean {
  void annotationCache.value // the bookkeeping read below is not reactive by itself
  const { chr, pos, ref: r, alt, caseId, variantId } = target
  const key = variantKey(target)
  return slot === 'scoped' && caseId !== null
    ? isPerCaseKnown(caseId, variantId, key)
    : getAnnotations(chr, pos, r, alt) !== undefined && unloadedSlotOf(key) !== 'global'
}

const isKnown = (annotations: AnnotationLoads, target: StoredAnnotationTarget): boolean =>
  isSlotKnown(annotations, target, 'scoped') &&
  (target.perCaseOnly === true || isSlotKnown(annotations, target, 'global'))

/** True until the cache is cleared or taken over by another scope. */
function sinceNow(): () => boolean {
  const epoch = getAnnotationCacheEpoch()
  return () => epoch === getAnnotationCacheEpoch()
}

/** Resolves once no load of this variant is in flight (the table loads its page in batches). */
function loadSettled(key: string): Promise<void> {
  return new Promise((resolve) => {
    const stop = watch(
      () => isKeyLoading(key),
      (busy) => {
        if (busy) return
        resolve()
        void Promise.resolve().then(() => stop())
      },
      { immediate: true, flush: 'sync' }
    )
  })
}

/**
 * Loads the target unless its stored values are known; false when they stay
 * unknown. `isCurrent`: the view still shows the target's scope. A load for
 * one it left would clear the cache of the next.
 */
export async function ensureStoredAnnotations(
  annotations: AnnotationLoads,
  target: StoredAnnotationTarget,
  isCurrent: () => boolean = sinceNow()
): Promise<boolean> {
  if (isKnown(annotations, target)) return true
  const { chr, pos, ref: r, alt, caseId, variantId } = target
  const key = variantKey(target)
  // A load in flight makes a second one return at once: wait for its result first.
  await loadSettled(key)
  if (isKnown(annotations, target)) return true
  if (!isCurrent()) return false
  if (caseId === null) await annotations.loadGlobalAnnotations(chr, pos, r, alt)
  else await annotations.loadAnnotations(caseId, chr, pos, r, alt, variantId)
  await loadSettled(key)
  return isKnown(annotations, target)
}

export interface UseStoredAnnotationsOptions extends UseAnnotationsOptions {
  /** A dialog's open state: nothing is loaded while closed, and each opening starts anew. */
  active?: () => boolean
}

/** Tracks one editor's target: loads it, and says whether it may be edited. */
export function useStoredAnnotations(
  target: () => StoredAnnotationTarget | null,
  { active = () => true, ...options }: UseStoredAnnotationsOptions = {}
): {
  state: ComputedRef<StoredAnnotationState>
  retry: () => Promise<void>
  /** `read()` while that slot is known, else what it last read for this target. */
  keepKnown: <T>(slot: StoredSlot, read: () => T) => ComputedRef<T | null>
} {
  const annotations = useAnnotations(options)

  const opening = ref(0)
  watch(active, (isActive) => isActive && opening.value++, { flush: 'sync' })
  const targetKey = computed(() => {
    const t = target()
    if (t === null) return null
    return `${opening.value}:${t.caseId ?? ''}:${t.variantId ?? ''}:${variantKey(t)}`
  })
  const known = computed(() => {
    const t = target()
    return t !== null && isKnown(annotations, t)
  })
  // Once known, a cache eviction must not close an editor in use. Nor is it
  // loaded again: a cleared cache may serve another build now (#577).
  const wasKnown = computed<string | null>((previous) =>
    known.value ? targetKey.value : previous === targetKey.value ? previous : null
  )
  const loading = ref(false)

  let latest = 0
  async function retry(): Promise<void> {
    const t = target()
    const run = ++latest
    loading.value = t !== null && !known.value
    if (t !== null) await ensureStoredAnnotations(annotations, t)
    if (run === latest) loading.value = false
  }

  watch(targetKey, () => active() && void retry(), { immediate: true })

  const state = computed<StoredAnnotationState>(() => {
    if (targetKey.value !== null && wasKnown.value === targetKey.value) return 'ready'
    return loading.value || targetKey.value === null ? 'loading' : 'failed'
  })

  function keepKnown<T>(slot: StoredSlot, read: () => T): ComputedRef<T | null> {
    const last = computed<{ key: string | null; value: T | null }>((previous) => {
      const t = target()
      if (t !== null && isSlotKnown(annotations, t, slot)) {
        return { key: targetKey.value, value: read() }
      }
      return previous?.key === targetKey.value ? previous : { key: null, value: null }
    })
    return computed(() => last.value.value)
  }

  return { state, retry, keepKnown }
}
