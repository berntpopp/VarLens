/**
 * Test helper: the gene panel notice of a view, next to a table mounted on its
 * own. Returns the mocked `panels.resolutionStatus` behind it.
 */
import type { Pinia } from 'pinia'
import { vi, type Mock } from 'vitest'

import {
  usePanelResolutionStatus,
  type PanelResolutionScope
} from '../../../src/renderer/src/composables/usePanelResolutionStatus'
import { withQueries } from './with-queries'

export function mountPanelNotice(
  scope: PanelResolutionScope,
  pinia: Pinia
): { status: Mock; setGenes: (count: number) => void; unmount: () => void } {
  const status = vi.fn()
  const setGenes = (totalGenes: number): void => {
    status.mockResolvedValue({
      genomeBuild: 'GRCh38',
      totalGenes,
      unmappedCount: 0,
      unmappedGenes: []
    })
  }
  setGenes(1)
  window.api.panels.resolutionStatus = status as never
  const { unmount } = withQueries(() => usePanelResolutionStatus(scope), pinia)
  return { status, setGenes, unmount }
}
