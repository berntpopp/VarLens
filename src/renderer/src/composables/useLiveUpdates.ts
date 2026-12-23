import { onScopeDispose, ref, type Ref } from 'vue'

import { EVENTS_INTERRUPTED_DOM_EVENT } from '../../../shared/ipc/domains/jobs'

/** Web mode: true while changes made by others do not arrive. Always false on the desktop. */
export function useLiveUpdatesInterrupted(): Ref<boolean> {
  const isInterrupted = ref(false)
  const update = (event: Event): void => {
    isInterrupted.value = (event as CustomEvent<boolean>).detail
  }
  window.addEventListener(EVENTS_INTERRUPTED_DOM_EVENT, update)
  onScopeDispose(() => window.removeEventListener(EVENTS_INTERRUPTED_DOM_EVENT, update))
  return isInterrupted
}
