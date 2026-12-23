/**
 * Loads the global annotations of the rows the cohort table shows. The load
 * is debounced so rapid paging does not issue overlapping IPC calls.
 */

import { getCurrentInstance, onActivated, onDeactivated, watch } from 'vue'
import { useAnnotations, type UseAnnotationsOptions } from './useAnnotations'
import { useDebounce } from './useDebounce'
import type { VariantCoords } from './annotation-cache'

const HYDRATE_DEBOUNCE_MS = 150

export function useCohortAnnotationLoader(options: UseAnnotationsOptions = {}): {
  hydrate: (rows: VariantCoords[]) => void
} {
  const { loadGlobalAnnotationsBatch, outdatedCount } = useAnnotations(options)

  const { debouncedFn: debouncedLoad } = useDebounce((rows: VariantCoords[]) => {
    if (rows.length > 0) void loadGlobalAnnotationsBatch(rows)
  }, HYDRATE_DEBOUNCE_MS)

  let isHidden = false
  let shownRows: VariantCoords[] = []
  /** Call whenever the visible cohort rows change. */
  function hydrate(rows: VariantCoords[]): void {
    shownRows = rows
    debouncedLoad(rows)
  }
  // Back from the case view (KeepAlive): opening a case emptied the cache, so
  // the rows still shown are loaded again (known ones are skipped).
  if (getCurrentInstance() !== null) {
    onActivated(() => {
      isHidden = false
      hydrate(shownRows)
    })
    onDeactivated(() => (isHidden = true))
  }

  watch(outdatedCount, () => !isHidden && hydrate(shownRows))

  return { hydrate }
}
