/**
 * Keeps the active gene panels of a filter in step with the panels that exist.
 *
 * A deleted panel cannot restrict anything, so its id must not stay in a filter
 * that still says "1 panel(s)". This covers a deletion in the Panel Manager, a
 * filter restored from the URL or the per-view memory, and a deletion by
 * another web user, whichever of them the panel list shows first. Removing a
 * restriction widens the results, so the user is always told.
 *
 * Wiring (cohort parity): `useFilterState` for the case view, `CohortView` for
 * the cohort view. The panel list is the shared one of `usePanelManager`.
 */
import { inject, watch, type Ref } from 'vue'
import { AppStateKey } from './useAppState'
import { usePanelManager } from './usePanelManager'

export function usePanelFilterSync(filters: Ref<{ activePanelIds: number[] }>): void {
  const { panels, loaded, loadPanels } = usePanelManager()
  const appState = inject(AppStateKey, null)

  const missingIds = (): number[] => {
    const known = new Set(panels.value.map((panel) => panel.id))
    return filters.value.activePanelIds.filter((id) => !known.has(id))
  }

  // An id the list does not hold may belong to a panel created since: read the
  // list again before calling it deleted. The watcher below then decides.
  watch(
    () => filters.value.activePanelIds.join(','),
    () => {
      if (missingIds().length > 0) void loadPanels()
    },
    { immediate: true }
  )

  watch(panels, (_now, before) => {
    if (!loaded.value) return
    const missing = missingIds()
    if (missing.length === 0) return
    filters.value.activePanelIds = filters.value.activePanelIds.filter(
      (id) => !missing.includes(id)
    )
    const names = missing.map((id) => before.find((panel) => panel.id === id)?.name)
    appState?.showSnack(removedPanelsMessage(names), 'warning', { timeout: -1 })
  })
}

function removedPanelsMessage(names: (string | undefined)[]): string {
  const known = names.filter((name) => name !== undefined).map((name) => `"${name}"`)
  const one = names.length === 1
  const subject = one
    ? `Gene panel ${known[0] ?? ''}`.trim()
    : `${names.length} gene panels${known.length > 0 ? ` (${known.join(', ')})` : ''}`
  return (
    `${subject} no longer ${one ? 'exists and was' : 'exist and were'} removed from the filter. ` +
    `Results are not restricted to ${one ? 'it' : 'them'} any more.`
  )
}
