import { onMounted, onUnmounted, ref, watch } from 'vue'

import { EVENTS_RESYNC_DOM_EVENT } from '../../../shared/ipc/domains/jobs'
import { leadingTrailingThrottle } from '../utils/leadingTrailingThrottle'
import { useApiService } from './useApiService'

/** Deletions started by this session that are not settled yet (kept by `useCaseDeletion`). */
export const caseDeletionsRunning = ref(0)

/** At most one check per interval, however many changes are reported. */
export const CASES_CHANGED_INTERVAL_MS = 1000

/**
 * Calls `onChange` when the stored cases may have changed, by this or any
 * other session. Every import and deletion ends with the summary event, which
 * reaches all sessions (`jobs:changed` reaches only the job's owner), and one of
 * many cases announces each of them on the way (web). While
 * this session deletes, its own list is ahead of the database, so the call
 * waits until the deletion is settled.
 */
export function useStoredCasesChanged(onChange: () => void): void {
  const { api } = useApiService()
  const throttled = leadingTrailingThrottle(() => {
    if (caseDeletionsRunning.value === 0) onChange()
  }, CASES_CHANGED_INTERVAL_MS)
  const unsubscribe: Array<(() => void) | undefined> = []

  onMounted(() => {
    unsubscribe.push(
      api?.cohort?.onSummaryRebuilt?.((status) => {
        if (!status.is_stale) throttled.call()
      }),
      api?.caseMetadata?.onChanged?.(({ kind }) => {
        if (kind === 'stored' || kind === 'any') throttled.call()
      })
    )
    // Events were missed while the connection was down.
    window.addEventListener(EVENTS_RESYNC_DOM_EVENT, throttled.call)
  })
  watch(caseDeletionsRunning, (running) => {
    if (running === 0) throttled.call()
  })
  onUnmounted(() => {
    for (const stop of unsubscribe) stop?.()
    window.removeEventListener(EVENTS_RESYNC_DOM_EVENT, throttled.call)
    throttled.cancel()
  })
}
