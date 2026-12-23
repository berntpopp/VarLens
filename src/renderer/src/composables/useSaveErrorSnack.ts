/**
 * Tell the user that a write failed, and log it.
 *
 * Returns `report(action, error)`; the action completes "Could not …". The
 * caller keeps what the user typed, so the write can be tried again.
 */

import { inject } from 'vue'
import { AppStateKey } from './useAppState'
import { logService } from '../services/LogService'
import { describeFailure } from '../utils/ipc-result'

export function useSaveErrorSnack(source: string): (action: string, error: unknown) => void {
  const appState = inject(AppStateKey, null)
  return (action, error) => {
    const message = describeFailure(`Could not ${action}`, error)
    logService.warn(message, source)
    appState?.showSnack(message, 'error')
  }
}
