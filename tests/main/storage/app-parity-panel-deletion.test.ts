// @vitest-environment happy-dom
/**
 * Deleting a gene panel that is active in both views, from the renderer's real
 * composables down to the database: the backend names the missing panel (never
 * all variants without notice), the error survives IPC and HTTP, the id leaves
 * the case and the cohort filter with a message, and the next query is whole.
 *
 * The PostgreSQL half runs with VARLENS_RUN_POSTGRES_E2E=1 and VARLENS_PG_URL.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { flushPromises } from '@vue/test-utils'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createApp, ref } from 'vue'

import { APP_BACKENDS, type AppBackend } from '../../utils/app-backends'
import { createQueryPinia } from '../../renderer/helpers/with-queries'
import { AppStateKey, createAppState } from '../../../src/renderer/src/composables/useAppState'
import { useCohortData } from '../../../src/renderer/src/composables/useCohortData'
import { createFilters } from '../../../src/renderer/src/composables/useFilters'
import { useFilterState } from '../../../src/renderer/src/composables/useFilterState'
import { usePanelFilterSync } from '../../../src/renderer/src/composables/usePanelFilterSync'
import {
  _resetPanelManagerState,
  usePanelManager
} from '../../../src/renderer/src/composables/usePanelManager'
import { installQueryCache } from '../../../src/renderer/src/queries/client'
import {
  buildFilterIpcParams,
  buildVariantFilterFromState
} from '../../../src/renderer/src/utils/filters/filterSerialization'
import { ErrorCode, isIpcError, unwrapIpcResult } from '../../../src/shared/types/errors'

/** Inside BRCA1 and inside TTN (GRCh38). */
const VARIANTS = [
  { chr: 'chr17', pos: 43100000, ref: 'A', alt: 'G', gene_symbol: 'BRCA1', gt_num: '0/1' },
  { chr: 'chr2', pos: 178600000, ref: 'A', alt: 'G', gene_symbol: 'TTN', gt_num: '0/1' }
]

describe.each(APP_BACKENDS)('deleting an active gene panel: %s', (_name, start) => {
  let app: AppBackend
  let dir: string
  let caseId: number

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'varlens-app-panels-'))
    const file = join(dir, 'case.json')
    writeFileSync(file, JSON.stringify({ samples: { S1: { variants: VARIANTS } } }))
    app = await start()
    caseId = (await app.importFile(file, 'A')).caseId
    window.api = app.api
  }, 120_000)

  afterAll(async () => {
    await app?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  /** Both views as the app wires them, over the shared panel list. */
  function mountViews() {
    _resetPanelManagerState()
    const snack = vi.fn()
    const appState = createAppState()
    appState.setSnackbarHandler(snack)
    const views = {} as {
      caseFilters: ReturnType<typeof useFilterState>['filters']
      cohortFilters: ReturnType<typeof createFilters>['filters']
      cohort: ReturnType<typeof useCohortData>
      manager: ReturnType<typeof usePanelManager>
    }
    const host = createApp({
      setup() {
        views.caseFilters = useFilterState(ref(caseId), {
          onFiltersUpdate: vi.fn(),
          onResetSort: vi.fn()
        }).filters
        views.cohortFilters = createFilters().filters
        usePanelFilterSync(views.cohortFilters)
        views.cohort = useCohortData()
        views.manager = usePanelManager()
        return () => null
      }
    })
    const pinia = createQueryPinia()
    host.use(pinia)
    installQueryCache(host, pinia)
    host.provide(AppStateKey, appState)
    host.mount(document.createElement('div'))

    const caseRows = async (): Promise<Array<string | null>> => {
      const filters = buildVariantFilterFromState(views.caseFilters.value, [])
      const page = unwrapIpcResult(await app.api.variants.query(caseId, filters, 0, 50))
      return page.data.map((v) => v.gene_symbol).sort()
    }
    const cohortRows = async (): Promise<Array<string | null>> => {
      const params = buildFilterIpcParams(views.cohortFilters.value)
      const page = await views.cohort.queryPage({
        ...params,
        limit: 50,
        sort_order: 'asc'
      } as never)
      return page.data.map((v) => v.gene_symbol).sort()
    }
    return { ...views, snack, caseRows, cohortRows, unmount: () => host.unmount() }
  }

  async function panelWith(name: string, symbol: string, hgncId: string): Promise<number> {
    const { id } = unwrapIpcResult(await app.api.panels.create({ name }))
    unwrapIpcResult(await app.api.panels.setGenes(id, [{ hgncId, symbol }]))
    return id
  }

  it.each(['in the Panel Manager', 'by somebody else'])('%s', async (where) => {
    const id = await panelWith(`Cardio ${where}`, 'BRCA1', 'HGNC:1100')
    const views = mountViews()
    await views.manager.loadPanels()
    views.caseFilters.value.activePanelIds = [id]
    views.cohortFilters.value.activePanelIds = [id]
    await flushPromises()
    expect(await views.caseRows()).toEqual(['BRCA1'])
    expect(await views.cohortRows()).toEqual(['BRCA1'])

    if (where === 'by somebody else') {
      unwrapIpcResult(await app.api.panels.delete(id))
      // Until this window hears of it, both views must refuse, not widen.
      for (const rows of [views.caseRows, views.cohortRows]) {
        const error: unknown = await rows().catch((e: unknown) => e)
        expect(isIpcError(error) && error.code).toBe(ErrorCode.VALIDATION)
        expect((error as { userMessage?: string }).userMessage).toMatch(/panel/i)
      }
      const filters = { active_panel_ids: [id], panel_padding_bp: 0 }
      await expect(app.exportCase(caseId, filters)).rejects.toThrow(/panel/i)
      await expect(app.exportCohort(filters)).rejects.toThrow(/panel/i)
      await views.manager.loadPanels()
    } else {
      const panel = views.manager.panels.value.find((p) => p.id === id)!
      await views.manager.deletePanel(id, { updated_at: [panel.updated_at] })
    }
    await flushPromises()

    expect(views.caseFilters.value.activePanelIds).toEqual([])
    expect(views.cohortFilters.value.activePanelIds).toEqual([])
    expect(views.snack.mock.calls.map(([message]) => message)).toEqual([
      expect.stringContaining(`"Cardio ${where}" no longer exists`),
      expect.stringContaining(`"Cardio ${where}" no longer exists`)
    ])
    expect(await views.caseRows()).toEqual(['BRCA1', 'TTN'])
    expect(await views.cohortRows()).toEqual(['BRCA1', 'TTN'])
    views.unmount()
  })
})
