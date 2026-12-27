import { SESSION_ENDED_DOM_EVENT } from '../../shared/ipc/domains/jobs'

/**
 * The server knows this session no longer. Loading the page again meets the page gate's
 * redirect to /login, or a new session that began in another tab.
 */
export function sessionEnded(): void {
  const event = new CustomEvent(SESSION_ENDED_DOM_EVENT, { cancelable: true })
  if (globalThis.window?.dispatchEvent?.(event) === false) return
  globalThis.location?.reload()
}
