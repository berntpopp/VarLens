import { BaseRepository, laterStamp } from './BaseRepository'
import type { GeneReferenceDb } from './GeneReferenceDb'
import { sqlPlaceholders } from './sql-utils'
import {
  assertPanelsExist,
  resolvePanelGeneRegions,
  resolvePanelGeneStatus,
  mergeOverlappingIntervals
} from '../../shared/filters/panel-intervals'

// ── Types ────────────────────────────────────────────────────

import type {
  GenomicInterval,
  PanelResolutionStatus,
  CreatePanelInput,
  PanelRow,
  PanelWithCount,
  PanelGeneRow,
  ActivePanelRow
} from '../../shared/types/panels'
export type {
  GenomicInterval,
  CreatePanelInput,
  PanelRow,
  PanelWithCount,
  PanelGeneRow,
  ActivePanelRow
}

// ── Repository ───────────────────────────────────────────────

export class PanelRepository extends BaseRepository {
  createPanel(input: CreatePanelInput): PanelRow {
    const now = Date.now()
    return this.execFirst<PanelRow>(
      this.kysely
        .insertInto('panels')
        .values({
          name: input.name,
          description: input.description ?? null,
          version: input.version ?? null,
          source: input.source,
          source_id: input.sourceId ?? null,
          source_metadata: input.sourceMetadata ? JSON.stringify(input.sourceMetadata) : null,
          created_at: now,
          updated_at: now
        })
        .returningAll()
    ) as PanelRow
  }

  /** Both or neither: an empty panel left behind would restrict nothing once activated. */
  createPanelWithGenes(
    input: CreatePanelInput,
    genes: Array<{ hgncId: string; symbol: string }>
  ): PanelRow {
    return this.runTransaction(() => {
      const panel = this.createPanel(input)
      this.setGenes(panel.id, genes)
      return panel
    })
  }

  listPanels(): PanelWithCount[] {
    return this.execAll<PanelWithCount>(
      this.kysely
        .selectFrom('panels as p')
        .leftJoin('panel_genes as pg', 'p.id', 'pg.panel_id')
        .selectAll('p')
        .select(({ fn }) => fn.count<number>('pg.id').as('gene_count'))
        .groupBy('p.id')
        .orderBy('p.name')
    )
  }

  getPanel(id: number): PanelRow | null {
    return (
      this.execFirst<PanelRow>(this.kysely.selectFrom('panels').selectAll().where('id', '=', id)) ??
      null
    )
  }

  updatePanel(
    id: number,
    updates: {
      name?: string
      description?: string | null
      version?: string | null
      genes?: Array<{ hgncId: string; symbol: string }>
    }
  ): PanelRow | null {
    const updateObj: Record<string, string | null> = {}
    if (updates.name !== undefined) updateObj.name = updates.name
    if (updates.description !== undefined) updateObj.description = updates.description
    if (updates.version !== undefined) updateObj.version = updates.version

    return this.runTransaction(() => {
      const updated = this.execFirst<PanelRow>(
        this.kysely
          .updateTable('panels')
          .set({ ...updateObj, updated_at: laterStamp() })
          .where('id', '=', id)
          .returningAll()
      )
      if (updated === undefined) return null
      if (updates.genes !== undefined) this.replaceGenes(id, updates.genes)
      return updated
    })
  }

  deletePanel(id: number): void {
    this.execRun(this.kysely.deleteFrom('panels').where('id', '=', id))
  }

  setGenes(panelId: number, genes: Array<{ hgncId: string; symbol: string }>): void {
    this.runTransaction(() => {
      this.replaceGenes(panelId, genes)
      this.execRun(
        this.kysely
          .updateTable('panels')
          .set({ updated_at: laterStamp() })
          .where('id', '=', panelId)
      )
    })
  }

  private replaceGenes(panelId: number, genes: Array<{ hgncId: string; symbol: string }>): void {
    this.execRun(this.kysely.deleteFrom('panel_genes').where('panel_id', '=', panelId))
    const insertStmt = this.db.prepare(
      'INSERT OR IGNORE INTO panel_genes (panel_id, hgnc_id, symbol) VALUES (?, ?, ?)'
    )
    for (const gene of genes) insertStmt.run(panelId, gene.hgncId, gene.symbol)
  }

  getGenes(panelId: number): PanelGeneRow[] {
    return this.execAll<PanelGeneRow>(
      this.kysely
        .selectFrom('panel_genes')
        .selectAll()
        .where('panel_id', '=', panelId)
        .orderBy('symbol')
    )
  }

  duplicatePanel(id: number, newName: string): PanelRow {
    return this.runTransaction(() => {
      const original = this.getPanel(id)
      if (!original) throw new Error(`Panel ${id} not found`)

      const copy = this.createPanel({
        name: newName,
        description: original.description,
        version: original.version,
        source: original.source,
        sourceId: original.source_id,
        sourceMetadata:
          original.source_metadata != null ? JSON.parse(original.source_metadata) : null
      })

      const genes = this.getGenes(id)
      if (genes.length > 0) {
        const insertStmt = this.db.prepare(
          'INSERT OR IGNORE INTO panel_genes (panel_id, hgnc_id, symbol) VALUES (?, ?, ?)'
        )
        for (const gene of genes) {
          insertStmt.run(copy.id, gene.hgnc_id, gene.symbol)
        }
      }

      return copy
    })
  }

  activatePanel(caseId: number, panelId: number, paddingBp: number = 5000): void {
    const now = Date.now()
    this.db
      .prepare(
        `INSERT OR REPLACE INTO case_active_panels (case_id, panel_id, padding_bp, activated_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(caseId, panelId, paddingBp, now)
  }

  deactivatePanel(caseId: number, panelId: number): void {
    this.execRun(
      this.kysely
        .deleteFrom('case_active_panels')
        .where('case_id', '=', caseId)
        .where('panel_id', '=', panelId)
    )
  }

  getActivePanelsForCase(caseId: number): ActivePanelRow[] {
    const rows = this.db
      .prepare(
        `SELECT cap.case_id, cap.panel_id, cap.padding_bp, cap.activated_at,
                p.name AS panel_name,
                COUNT(pg.id) AS gene_count
         FROM case_active_panels cap
         JOIN panels p ON cap.panel_id = p.id
         LEFT JOIN panel_genes pg ON p.id = pg.panel_id
         WHERE cap.case_id = ?
         GROUP BY cap.panel_id
         ORDER BY p.name`
      )
      .all(caseId) as ActivePanelRow[]
    return rows
  }

  /**
   * Compute merged genomic intervals for gene panel filtering.
   *
   * 1. Collects distinct HGNC IDs from the given panel IDs; a panel that does
   *    not exist is an error, not a panel without genes
   * 2. Looks up coordinates from the gene reference database
   * 3. Applies padding and the build's contig names, sorts and merges overlapping intervals
   */
  computeIntervals(
    panelIds: number[],
    assembly: string,
    paddingBp: number,
    geneRefDb: GeneReferenceDb
  ): GenomicInterval[] {
    if (panelIds.length === 0) return []

    // Get all distinct hgnc_ids from panel_genes for the given panel IDs
    const placeholders = sqlPlaceholders(panelIds.length)
    const existing = this.db
      .prepare(`SELECT id FROM panels WHERE id IN (${placeholders})`)
      .pluck()
      .all(...panelIds) as number[]
    assertPanelsExist(panelIds, new Set(existing))
    const rows = this.db
      .prepare(`SELECT DISTINCT hgnc_id FROM panel_genes WHERE panel_id IN (${placeholders})`)
      .all(...panelIds) as Array<{ hgnc_id: string }>

    // Padding, contig names, merging and the "genes but no regions" error
    // are shared with the PostgreSQL resolver so both backends derive
    // identical regions and fail identically (issue #447).
    return resolvePanelGeneRegions(
      rows.map((r) => r.hgnc_id),
      assembly,
      paddingBp,
      (hgncIds, build) => geneRefDb.getCoordinatesForGenes(hgncIds, build)
    )
  }

  /**
   * Which genes of the given panels have no coordinates in `assembly` and are
   * therefore left out by {@link computeIntervals}. Same panel-gene set, same
   * coordinate lookup; shared with PostgreSQL through `resolvePanelGeneStatus`.
   */
  getResolutionStatus(
    panelIds: number[],
    assembly: string,
    geneRefDb: Pick<GeneReferenceDb, 'getCoordinatesForGenes'>
  ): PanelResolutionStatus {
    const rows =
      panelIds.length === 0
        ? []
        : (this.db
            .prepare(
              `SELECT DISTINCT hgnc_id, symbol FROM panel_genes
               WHERE panel_id IN (${sqlPlaceholders(panelIds.length)})`
            )
            .all(...panelIds) as Array<{ hgnc_id: string; symbol: string }>)
    return resolvePanelGeneStatus(rows, assembly, (hgncIds, build) =>
      geneRefDb.getCoordinatesForGenes(hgncIds, build)
    )
  }
}

// Re-exported for existing importers; the implementation is shared with the
// PostgreSQL backend in src/shared/filters/panel-intervals.ts.
export { mergeOverlappingIntervals }
