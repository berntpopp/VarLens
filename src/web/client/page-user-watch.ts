/**
 * Asks who is signed in whenever the user may have changed without this page being
 * told: back at the tab, back online, and as long as text of a session that is over is
 * shown. The transport acts on the answer.
 */
import { SESSION_ENDED_DOM_EVENT } from '../../shared/ipc/domains/jobs'
import { httpInvoke } from './transport'

const SIGNED_OUT_CHECK_MS = 5_000

let asking: Promise<unknown> | undefined
let signedOutTimer: ReturnType<typeof setInterval> | undefined

function ask(): void {
  // Coming back to a tab fires several events.
  asking ??= httpInvoke('auth', 'currentUser', [])
    .catch(() => undefined)
    .finally(() => (asking = undefined))
}

export function watchSignedInUser(): void {
  for (const type of ['focus', 'online', 'pageshow']) window.addEventListener(type, ask)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') ask()
  })
  window.addEventListener(SESSION_ENDED_DOM_EVENT, () => {
    signedOutTimer ??= setInterval(ask, SIGNED_OUT_CHECK_MS)
  })
}
