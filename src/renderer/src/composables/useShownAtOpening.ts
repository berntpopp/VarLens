/**
 * What a menu showed when it opened. While it is open, a live update may bring
 * another user's change; a choice made by then must not count as made in view
 * of it.
 */
export function useShownAtOpening<T>(current: () => T) {
  let opened: { shown: T } | null = null
  return {
    onMenu: (isOpen: boolean): void => {
      opened = isOpen ? { shown: current() } : null
    },
    /** Undefined while the menu is closed, as for a change by keyboard: what is shown now counts. */
    shown: (): T | undefined => opened?.shown
  }
}
