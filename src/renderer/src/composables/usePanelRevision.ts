/**
 * Counts edits to gene panels (genes changed, panel deleted, imported, …).
 *
 * A panel filter is sent to the backend by panel id, so editing the genes of an
 * active panel leaves every filter value as it was. The case and the cohort
 * table add this revision to their query key while a panel filter is on, so an
 * edit reloads both tables and never reuses pages or cursors of the old genes.
 *
 * App-wide on purpose: the panel manager opens from either filter drawer and
 * from the shell, and the other view is kept alive meanwhile.
 */
import { readonly, ref } from 'vue'

const revision = ref(0)

export const panelRevision = readonly(revision)

/** Call on the panel manager's `panels-changed` event. */
export function bumpPanelRevision(): void {
  revision.value++
}

/** Key part for a query filtered by these panels; constant without a panel filter. */
export function panelRevisionKey(activePanelIds: readonly number[] | undefined): number {
  return (activePanelIds?.length ?? 0) > 0 ? revision.value : 0
}
