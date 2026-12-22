/**
 * Pure business logic for panels IPC handlers.
 *
 * All functions take explicit dependencies (db, geneRef, clients) as parameters
 * and never touch IPC/Electron APIs directly. This makes them testable
 * without mocking Electron internals.
 */
import { mainLogger } from '../../services/MainLogger'
import { canonicalContig } from '../../../shared/utils/contig'
import type { PanelAppSearchResponse } from '../../../shared/types/panels'
import type { DatabaseService } from '../../database/DatabaseService'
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

// ============================================================
// BED File Export (logic only — dialog + file write stay in handler)
// ============================================================

/** Result of BED content generation. */
export interface BedContent {
  lines: string[]
  panelName: string
  geneCount: number
}

/**
 * Generate BED file content for a panel's genes.
 * Returns the BED lines; file dialog and write are handled by the caller.
 */
export function generateBedContent(
  panelId: number,
  assembly: string,
  paddingBp: number,
  getDb: () => DatabaseService,
  geneRef: GeneReferenceDb
): BedContent {
  const db = getDb()
  const panel = db.panels.getPanel(panelId)
  if (!panel) throw new Error(`Panel ${panelId} not found`)

  const genes = db.panels.getGenes(panelId)
  if (genes.length === 0) {
    throw new Error('Panel has no genes to export')
  }

  // Get coordinates from gene reference DB
  const hgncIds = genes.map((g) => g.hgnc_id)
  const coordsMap = geneRef.getCoordinatesForGenes(hgncIds, assembly)

  if (coordsMap.size === 0) {
    throw new Error(`No coordinates found for assembly ${assembly}`)
  }

  // Build BED lines (0-based half-open format)
  const bedLines: string[] = []
  bedLines.push(`track name="${panel.name}" description="Gene panel: ${panel.name}"`)

  for (const gene of genes) {
    const coords = coordsMap.get(gene.hgnc_id)
    if (!coords) continue

    const chr = canonicalContig(coords.chromosome, assembly)
    const bedStart = Math.max(0, coords.start_pos - 1 - paddingBp)
    const bedEnd = coords.end_pos + paddingBp

    bedLines.push(`${chr}\t${bedStart}\t${bedEnd}\t${gene.symbol}`)
  }

  mainLogger.info(
    `Generated BED content for panel "${panel.name}" (${coordsMap.size} genes)`,
    'panels'
  )

  return { lines: bedLines, panelName: panel.name, geneCount: coordsMap.size }
}
