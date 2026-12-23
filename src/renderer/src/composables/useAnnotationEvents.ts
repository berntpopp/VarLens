/**
 * Web mode: annotations, tags and transcripts changed in another tab, in another browser or
 * by another user are announced by the server (`AnnotationChangeEvent`). What
 * this tab knows of them is out of date from then on, and what it shows is read
 * again. Lists are a matter of their own: `useChangesElsewhere`.
 *
 * Events can come in bursts, and to every open browser at once. Rows are
 * marked at once, but read again a moment later: many in one request, and not
 * by all browsers in the same instant.
 */
import { onMounted, onUnmounted } from 'vue'
import { EVENTS_RESYNC_DOM_EVENT } from '../../../shared/ipc/domains/jobs'
import {
  ANY_ANNOTATION_CHANGED,
  type AnnotationChangeEvent
} from '../../../shared/types/annotation-events'
import { invalidateTags, readChangedTags } from '../queries/tags'
import { readChangedTranscripts } from '../queries/transcripts'
import { isWebRuntime } from '../utils/runtime-mode'
import { spreadDelay } from '../utils/spreadDelay'
import { announceOutdated, outdateRows, type ChangedRows } from './annotation-cache'
import { useApiService } from './useApiService'

const GATHER_MS = 400

const rowsOf = ({ caseId, variantId, global }: AnnotationChangeEvent): ChangedRows => {
  if (global !== undefined) return { build: global.genomeBuild, at: global }
  return caseId === null ? null : { caseId, variantId }
}

/** Subscribes to the changes made elsewhere; events that were missed count as one of anything. */
export function onElsewhere<T extends { elsewhere?: boolean }>(
  subscribe: ((callback: (event: T) => void) => () => void) | undefined,
  anything: T,
  listener: (event: T) => void
): () => void {
  if (!isWebRuntime()) return () => {}
  const unsubscribe = subscribe?.((event) => {
    if (event.elsewhere === true) listener(event)
  })
  const missed = (): void => listener(anything)
  window.addEventListener(EVENTS_RESYNC_DOM_EVENT, missed)
  return () => {
    unsubscribe?.()
    window.removeEventListener(EVENTS_RESYNC_DOM_EVENT, missed)
  }
}

export const onChangedElsewhere = (
  api: ReturnType<typeof useApiService>['api'],
  listener: (event: AnnotationChangeEvent) => void
): (() => void) => onElsewhere(api?.variants.onAnnotationChanged, ANY_ANNOTATION_CHANGED, listener)

export function useAnnotationEvents(): void {
  const { api } = useApiService()
  let unsubscribe: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let areRowsOutdated = false
  let isTagListOutdated = false
  /** Variants whose tags changed, by case and variant id. */
  const taggedRows = new Map<string, Pick<AnnotationChangeEvent, 'caseId' | 'variantId'>>()
  /** Variants with another selected transcript; null: any. */
  const switchedVariants = new Set<number | null>()

  function readAgain(): void {
    timer = undefined
    if (areRowsOutdated) announceOutdated()
    if (isTagListOutdated) void invalidateTags(true)
    for (const { caseId, variantId } of taggedRows.values()) readChangedTags(caseId, variantId)
    for (const id of switchedVariants.has(null) ? [null] : switchedVariants) {
      readChangedTranscripts(id)
    }
    areRowsOutdated = isTagListOutdated = false
    taggedRows.clear()
    switchedVariants.clear()
  }

  function note(event: AnnotationChangeEvent): void {
    const { kind, caseId, variantId, global } = event
    const isAny = kind === 'any' && global === undefined
    if (kind === 'transcript' || isAny) switchedVariants.add(isAny ? null : variantId)
    if (kind !== 'tag' && kind !== 'tag-list' && kind !== 'transcript') {
      outdateRows(rowsOf(event))
      areRowsOutdated = true
    }
    if (kind === 'tag-list' || (isAny && caseId === null)) isTagListOutdated = true
    if (kind === 'tag' || isAny) taggedRows.set(`${caseId}:${variantId}`, { caseId, variantId })
    timer ??= setTimeout(readAgain, spreadDelay(GATHER_MS))
  }

  onMounted(() => (unsubscribe = onChangedElsewhere(api, note)))
  onUnmounted(() => {
    unsubscribe?.()
    clearTimeout(timer)
  })
}
