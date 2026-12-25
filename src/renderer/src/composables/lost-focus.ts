/**
 * A notice that switches off the button the user is on takes the focus over:
 * it would fall to the page otherwise, and the keyboard user had to start
 * from the top. Focus that is somewhere else stays there.
 */
import type { ObjectDirective } from 'vue'

let lastFocused: Element | undefined
document.addEventListener(
  'focusin',
  ({ target }) => {
    if (target instanceof Element) lastFocused = target
  },
  true
)

/** Nothing is focused any more, or a button that no longer works. */
function hasLostFocus(notice: Element): boolean {
  const active = document.activeElement
  const isNowhere = active === null || active === document.body
  const last = isNowhere ? lastFocused : active
  if (last === undefined || !last.isConnected) return false
  // A form that is being saved takes no input, and loses the focus as well.
  return (
    last.matches(':disabled') ||
    (isNowhere && last.closest('.v-overlay__content')?.contains(notice) === true)
  )
}

/** On a notice that is there only while it applies. */
export const vTakeLostFocus: ObjectDirective<HTMLElement> = {
  mounted: (notice) => {
    if (!hasLostFocus(notice)) return
    notice.tabIndex = -1
    const locked = notice.closest('[inert]')
    if (locked === null) return notice.focus()
    const unlocked = new MutationObserver(() => {
      if (locked.hasAttribute('inert')) return
      unlocked.disconnect()
      if (hasLostFocus(notice)) notice.focus()
    })
    unlocked.observe(locked, { attributeFilter: ['inert'] })
  }
}
