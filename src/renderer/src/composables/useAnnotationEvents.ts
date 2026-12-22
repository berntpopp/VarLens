/**
 * Web mode: annotations saved in another tab or browser of this user are
 * announced by the server (`variants:annotationChanged`). The rows of that case
 * are read again when a view shows them. Writes of other users and to global
 * annotations are not announced; `useAcmgUndo` reads the row before it writes.
 */
import { onMounted, onUnmounted } from 'vue'
import { EVENTS_RESYNC_DOM_EVENT } from '../../../shared/ipc/domains/jobs'
import { isWebRuntime } from '../utils/runtime-mode'
import { outdateCase } from './annotation-cache'
import { useApiService } from './useApiService'

export function useAnnotationEvents(): void {
  const { api } = useApiService()
  if (!isWebRuntime()) return
  let unsubscribe: (() => void) | undefined
  /** Events were missed while the connection was down. */
  const outdateAll = (): void => outdateCase(null)

  onMounted(() => {
    unsubscribe = api?.variants.onAnnotationChanged(({ caseId }) => outdateCase(caseId))
    window.addEventListener(EVENTS_RESYNC_DOM_EVENT, outdateAll)
  })
  onUnmounted(() => {
    unsubscribe?.()
    window.removeEventListener(EVENTS_RESYNC_DOM_EVENT, outdateAll)
  })
}
