/**
 * Pure business logic for panels IPC handlers.
 *
 * All functions take explicit dependencies (db, geneRef, clients) as parameters
 * and never touch IPC/Electron APIs directly. This makes them testable
 * without mocking Electron internals.
 */
import type { PanelAppSearchResponse } from '../../../shared/types/panels'
import type { GeneReferenceDb } from '../../database/GeneReferenceDb'
import type { PanelAppClient } from '../../services/api/PanelAppClient'
import type { StorageSession } from '../../storage/session'

// Session-based (backend-neutral) panel creation from external sources and
// BED generation, shared by desktop-on-Postgres and the web server.
export {
  importPanelAppForSession,
  generateStringDbForSession,
  generateBedContentForSession
} from './panels-session'

// ============================================================
// Panel Reads
// ============================================================

export function listPanels(getSession: () => StorageSession): Promise<unknown> {
  return getSession().getReadExecutor().execute({ type: 'panels:list', params: [] })
}

/**
 * Fetches panel + genes via the storage executor so it works on both the
 * Postgres and SQLite backends without branching on session.capabilities.backend.
 */
export async function getPanelWithGenes(
  id: number,
  getSession: () => StorageSession
): Promise<unknown> {
  const session = getSession()
  const panel = await session.getReadExecutor().execute({ type: 'panels:get', params: [id] })
  if (panel === null) return null
  const genes = await session.getReadExecutor().execute({ type: 'panels:getGenes', params: [id] })
  return { ...(panel as object), genes }
}

export function getGenes(panelId: number, getSession: () => StorageSession): Promise<unknown> {
  return getSession()
    .getReadExecutor()
    .execute({ type: 'panels:getGenes', params: [panelId] })
}

export function getActivePanelsForCase(
  caseId: number,
  getSession: () => StorageSession
): Promise<unknown> {
  return getSession()
    .getReadExecutor()
    .execute({ type: 'panels:activeForCase', params: [caseId] })
}

// ============================================================
// Gene Reference Queries
// ============================================================

export function validateSymbols(symbols: string[], geneRef: GeneReferenceDb): unknown {
  return geneRef.validateSymbols(symbols)
}

export function autocomplete(query: string, limit: number, geneRef: GeneReferenceDb): unknown {
  return geneRef.autocomplete(query, limit)
}

// ============================================================
// PanelApp Integration
// ============================================================

export async function searchPanelApp(
  keyword: string,
  region: 'uk' | 'aus' | 'both',
  client: PanelAppClient
): Promise<PanelAppSearchResponse> {
  return client.searchPanels(keyword, region)
}
