import { defineQueryOptions, useQueryCache } from '@pinia/colada'

import { unwrapIpcResult } from '../../../shared/types/errors'
import type { PanelResolutionRequest } from '../../../shared/types/panels'
import { canQuery, queryApi } from './gate'
import { queryKeys } from './keys'
import { useCapabilityStore } from '../stores/capabilityStore'

/**
 * Which genes of the active panels have no coordinates for the genome build.
 * `null` (no panel active) reads nothing.
 */
export const panelResolutionQuery = defineQueryOptions(
  (request: PanelResolutionRequest | null) => ({
    key: queryKeys.panelResolution(JSON.stringify(request)),
    query: async () =>
      unwrapIpcResult(await queryApi().panels.resolutionStatus(request ?? { panelIds: [] })),
    enabled: request !== null && canQuery('workflow.panels')
  })
)

/** Ask again for the status on screen. A failure is shown by its query. */
export function refetchPanelResolution(): void {
  void useQueryCache()
    .invalidateQueries({ key: queryKeys.panelResolutionRoot() })
    .catch(() => undefined)
}

/**
 * A table shows rows restricted by these panels. Where other users can edit a
 * panel unannounced (web), the rows may follow genes the notice does not know
 * about yet, so its status is read again after them.
 */
export function recheckPanelsAfterRows(activePanelIds: readonly number[] | undefined): void {
  if ((activePanelIds?.length ?? 0) > 0 && useCapabilityStore().refetchOnFocus) {
    refetchPanelResolution()
  }
}
