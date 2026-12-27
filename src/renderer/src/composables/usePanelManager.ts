/**
 * Composable for managing gene panels (CRUD operations)
 *
 * Provides reactive panel list with create, update, delete, duplicate,
 * and gene management operations via IPC.
 *
 * Failure contract: `loadPanels` reports through `error` (the list keeps its
 * last good value); every other operation logs and REJECTS, so a caller cannot
 * mistake a failed write for a saved one.
 */

import { ref } from 'vue'
import type { Ref } from 'vue'
import { useApiService } from './useApiService'
import { logService } from '../services/LogService'
import type { ExpectedValues } from '../../../shared/types/expected-values'
import { unwrapIpcResult } from '../../../shared/types/errors'
import { asRead, createReadValue, withRow } from './read-values'
import { unwrapDeleted } from './refused-saves'
import { formatError, isFromOtherDatabase } from '../utils/ipc-result'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Summary item returned from panels:list */
export interface PanelListItem {
  id: number
  name: string
  description: string | null
  version: string | null
  source: string
  source_id: string | null
  gene_count: number
  created_at: number
  updated_at: number
}

/** Input for creating a new panel */
export interface CreatePanelInput {
  name: string
  description?: string | null
  version?: string | null
  source: string
  sourceId?: string | null
  sourceMetadata?: Record<string, unknown> | null
}

/** Gene entry for panel gene management */
export interface PanelGene {
  hgncId: string
  symbol: string
}

/** What is left out stays; `genes` replaces all genes, in one step with the rest. */
export interface PanelUpdates {
  name?: string
  description?: string | null
  version?: string | null
  genes?: PanelGene[]
}

/** Return type for usePanelManager composable */
export interface UsePanelManagerReturn {
  panels: Ref<PanelListItem[]>
  /** The list was read from the open database at least once (`[]` means "none"). */
  loaded: Readonly<Ref<boolean>>
  loading: Ref<boolean>
  error: Ref<string | null>
  loadPanels: () => Promise<void>
  createPanel: (input: CreatePanelInput) => Promise<number | undefined>
  updatePanel: (id: number, updates: PanelUpdates, expected?: ExpectedValues) => Promise<void>
  /** Refused when the panel does not hold `expected`: what the user has seen of it. */
  deletePanel: (id: number, expected: ExpectedValues) => Promise<void>
  duplicatePanel: (id: number, newName: string) => Promise<number | undefined>
  /** A panel of the list as the user can have read it: without what others changed just now. */
  panelAsRead: (panel: PanelListItem) => PanelListItem
  getGenes: (panelId: number) => Promise<PanelGene[]>
}

// ---------------------------------------------------------------------------
// Shared state (singleton across all usePanelManager() calls)
// ---------------------------------------------------------------------------

const _panels = ref<PanelListItem[]>([])
const _readPanels = createReadValue<PanelListItem[]>()
const _loaded = ref(false)
const _loading = ref(false)
const _error = ref<string | null>(null)
let _loadSequence = 0

/** Forget the list: called on a database switch, and by tests. */
export function _resetPanelManagerState(): void {
  _loadSequence++
  _loaded.value = false
  _panels.value = []
  _readPanels.forget()
  _loading.value = false
  _error.value = null
}

// ---------------------------------------------------------------------------
// Composable
// ---------------------------------------------------------------------------

/**
 * Composable for gene panel CRUD operations.
 *
 * Uses shared singleton state so all consumers (PanelManagerDialog,
 * PanelFilterSection, etc.) see the same panel list and stay in sync.
 *
 * @returns Reactive panel list and management methods
 */
export function usePanelManager(): UsePanelManagerReturn {
  const { api } = useApiService()

  const panels = _panels
  const loading = _loading
  const error = _error

  /** Reads the list. A failure is kept in `error`; only another database ends what called this. */
  const readPanels = async (): Promise<void> => {
    if (!api) return

    const sequence = ++_loadSequence
    loading.value = true
    error.value = null
    try {
      const list = unwrapIpcResult(await api.panels.list())
      // A slower, older answer must not replace a newer list.
      if (sequence !== _loadSequence) return
      panels.value = list
      _readPanels.show(list)
      _loaded.value = true
    } catch (e) {
      if (isFromOtherDatabase(e)) throw e
      if (sequence !== _loadSequence) return
      const message = formatError(e)
      error.value = message
      logService.error('Failed to load panels: ' + message, 'panels')
    } finally {
      if (sequence === _loadSequence) loading.value = false
    }
  }

  /**
   * Fetch all panels from the database
   */
  const loadPanels = (): Promise<void> => readPanels().catch(() => undefined)

  /** Run a panel operation: log a failure and pass it on to the caller. */
  async function run<T>(what: string, operation: () => Promise<T>): Promise<T> {
    try {
      return await operation()
    } catch (e) {
      logService.error(`Failed to ${what}: ` + formatError(e), 'panels')
      throw e
    }
  }

  /**
   * Create a new panel and reload the list
   * @returns The new panel ID, or undefined without an API
   */
  const createPanel = async (input: CreatePanelInput): Promise<number | undefined> => {
    if (!api) return undefined

    return run('create panel', async () => {
      const result = unwrapIpcResult(
        await api.panels.create({
          name: input.name,
          description: input.description ?? null,
          version: input.version ?? null,
          source: input.source,
          sourceId: input.sourceId ?? null,
          sourceMetadata: input.sourceMetadata ?? null
        })
      )
      await readPanels()
      return result.id
    })
  }

  /**
   * Update a panel and reload the list
   */
  const updatePanel = async (
    id: number,
    updates: PanelUpdates,
    expected?: ExpectedValues
  ): Promise<void> => {
    if (!api) return

    await run('update panel', async () => {
      const saved = unwrapIpcResult(await api.panels.update({ id, ...updates }, expected))
      _readPanels.own(withRow(id, saved))
      await readPanels()
    })
  }

  /**
   * Delete a panel and reload the list
   */
  const deletePanel = async (id: number, expected: ExpectedValues): Promise<void> => {
    if (!api) return

    await run('delete panel', async () => {
      await unwrapDeleted(await api.panels.delete(id, expected), 'panel', readPanels)
      // Drop it at once: the filters follow this list, also if the reload fails.
      panels.value = panels.value.filter((panel) => panel.id !== id)
      await readPanels()
    })
  }

  /**
   * Duplicate a panel and reload the list
   * @returns The new panel ID, or undefined without an API
   */
  const duplicatePanel = async (id: number, newName: string): Promise<number | undefined> => {
    if (!api) return undefined

    return run('duplicate panel', async () => {
      const result = unwrapIpcResult(await api.panels.duplicate(id, newName))
      await readPanels()
      return result.id
    })
  }

  /**
   * Get the genes for a panel
   */
  const getGenes = async (panelId: number): Promise<PanelGene[]> => {
    if (!api) return []

    return run('get panel genes', async () => {
      const rows = unwrapIpcResult(await api.panels.getGenes(panelId))
      return rows.map((r) => ({ hgncId: r.hgnc_id, symbol: r.symbol }))
    })
  }

  return {
    panels,
    loaded: _loaded,
    loading,
    error,
    loadPanels,
    createPanel,
    updatePanel,
    deletePanel,
    duplicatePanel,
    panelAsRead: (panel) => asRead(_readPanels.read(), panel),
    getGenes
  }
}
