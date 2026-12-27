/**
 * PostgreSQL gene-panel region resolver (issue #447).
 *
 * Turns the IPC-level panel request on a filter (`active_panel_ids` +
 * `panel_padding_bp`) into concrete `panel_intervals` — panel gene coordinates
 * for the relevant genome build, widened by the padding — before any SQL is
 * built. It is the PostgreSQL counterpart of `resolvePanelIntervalsInPlace`
 * (`db-worker-dispatch.ts`) / `computePanelIntervals` (`panelIntervalHelper.ts`)
 * and shares their region arithmetic through `shared/filters/panel-intervals`.
 *
 * One resolver serves every PostgreSQL read path that filters by panel: the
 * single-case query (and therefore the shortlist, which queries through it),
 * the single-case export, the cohort query and the cohort export.
 *
 * Contract (defined once in `shared/filters/panel-intervals.ts`, same as
 * `panelIntervalHelper.ts`):
 * - No panel requested → the filter is returned without panel fields.
 * - A requested panel does not exist → `PanelNotFoundError`, as on SQLite.
 * - Panel requested but the panel(s) contain no genes → no restriction,
 *   exactly as on SQLite.
 * - Panel has genes but none has coordinates in that build →
 *   `PanelRegionsUnavailableError`, exactly as on SQLite.
 * - Resolution FAILS (gene reference unavailable, query error) → the error
 *   propagates. A failed resolution must never look like "no panel" (silently
 *   wider) or like "panel matched nothing" (silently narrower).
 */
import type { Pool } from 'pg'

import {
  assertPanelsExist,
  DEFAULT_PANEL_GENOME_BUILD,
  DEFAULT_PANEL_PADDING_BP,
  panelStatusGenomeBuild,
  resolvePanelGeneRegions,
  resolvePanelGeneStatus
} from '../../../shared/filters/panel-intervals'
import type { CohortSearchParams } from '../../../shared/types/cohort'
import type { VariantFilter } from '../../../shared/types/database'
import type {
  GenomicInterval,
  PanelResolutionRequest,
  PanelResolutionStatus
} from '../../../shared/types/panels'
import { getGeneReferenceDb } from '../../database/geneReferenceLoader'
import { mainLogger } from '../../services/MainLogger'
import { quoteIdentifier } from './identifiers'

/** Computes the regions for a set of panels; injectable for tests. */
export type PanelIntervalLookup = (
  panelIds: number[],
  genomeBuild: string,
  paddingBp: number
) => Promise<GenomicInterval[]>

interface PanelRequest {
  active_panel_ids?: number[]
  panel_padding_bp?: number
  panel_intervals?: GenomicInterval[]
}

function isNonEmptyArray(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.length > 0
}

/** Drop the IPC-only panel request fields; they must never reach a SQL builder. */
function withoutPanelRequest<T extends PanelRequest>(filter: T): T {
  const rest = { ...filter }
  delete rest.active_panel_ids
  delete rest.panel_padding_bp
  return rest
}

export class PostgresPanelIntervalResolver {
  private readonly schemaName: string
  private readonly lookup: PanelIntervalLookup

  constructor(
    private readonly pool: Pick<Pool, 'query'>,
    schema: string,
    lookup?: PanelIntervalLookup
  ) {
    this.schemaName = quoteIdentifier(schema)
    this.lookup = lookup ?? this.lookupFromGeneReference.bind(this)
  }

  /**
   * Resolve the panel request of a single-case filter. Regions use the genome
   * build of the case being queried, and so its stored contig names.
   */
  async resolveCaseFilter(filter: VariantFilter): Promise<VariantFilter> {
    return this.resolve(filter, 'variants', async () => {
      const requestedBuild = (filter as VariantFilter & { genome_build?: string }).genome_build
      if (requestedBuild !== undefined && requestedBuild !== '') return requestedBuild
      const result = await this.pool.query<{ genome_build: string | null }>(
        `SELECT genome_build FROM ${this.schemaName}."cases" WHERE id = $1`,
        [filter.case_id]
      )
      return result.rows[0]?.genome_build ?? DEFAULT_PANEL_GENOME_BUILD
    })
  }

  /**
   * Resolve the panel request of a cohort query. Regions use the cohort's
   * selected genome build and its stored contig names.
   */
  async resolveCohortParams(params: CohortSearchParams): Promise<CohortSearchParams> {
    return this.resolve(params, 'cohort', async () =>
      params.genome_build !== undefined && params.genome_build !== ''
        ? params.genome_build
        : DEFAULT_PANEL_GENOME_BUILD
    )
  }

  /**
   * Which genes of the requested panels have no coordinates in the genome
   * build and are therefore left out of the resolved regions. Read-only
   * counterpart of the resolution above (`panels:resolutionStatus`): same
   * panel-gene set, same build precedence, same coordinate lookup, and the
   * same answer as `PanelRepository.getResolutionStatus` on SQLite.
   */
  async getResolutionStatus(request: PanelResolutionRequest): Promise<PanelResolutionStatus> {
    let caseBuild: string | null = null
    if (request.genomeBuild === undefined && request.caseId !== undefined) {
      const caseResult = await this.pool.query<{ genome_build: string | null }>(
        `SELECT genome_build FROM ${this.schemaName}."cases" WHERE id = $1`,
        [request.caseId]
      )
      caseBuild = caseResult.rows[0]?.genome_build ?? null
    }
    const genomeBuild = panelStatusGenomeBuild(request.genomeBuild, caseBuild)
    const genes =
      request.panelIds.length === 0
        ? []
        : (
            await this.pool.query<{ hgnc_id: string; symbol: string }>(
              `SELECT DISTINCT hgnc_id, symbol
               FROM ${this.schemaName}."panel_genes"
               WHERE panel_id = ANY($1::bigint[])`,
              [request.panelIds]
            )
          ).rows
    return resolvePanelGeneStatus(genes, genomeBuild, (hgncIds, build) =>
      getGeneReferenceDb().getCoordinatesForGenes(hgncIds, build)
    )
  }

  private async resolve<T extends PanelRequest>(
    filter: T,
    source: 'variants' | 'cohort',
    readGenomeBuild: () => Promise<string>
  ): Promise<T> {
    // Already-resolved regions win; the request fields are then redundant.
    if (isNonEmptyArray(filter.panel_intervals)) return withoutPanelRequest(filter)

    const panelIds = (filter.active_panel_ids ?? []).filter(
      (id): id is number => typeof id === 'number'
    )
    if (panelIds.length === 0) return withoutPanelRequest(filter)

    try {
      const genomeBuild = await readGenomeBuild()
      const intervals = await this.lookup(
        panelIds,
        genomeBuild,
        filter.panel_padding_bp ?? DEFAULT_PANEL_PADDING_BP
      )
      const resolved = withoutPanelRequest(filter)
      if (intervals.length > 0) resolved.panel_intervals = intervals
      return resolved
    } catch (error) {
      mainLogger.error(
        `Failed to resolve PostgreSQL panel intervals for active gene panel(s): ${error instanceof Error ? error.message : String(error)}`,
        source
      )
      throw error
    }
  }

  private async lookupFromGeneReference(
    panelIds: number[],
    genomeBuild: string,
    paddingBp: number
  ): Promise<GenomicInterval[]> {
    // One row per panel gene; a panel without genes has one row, without a gene.
    const { rows } = await this.pool.query<{ panel_id: string; hgnc_id: string | null }>(
      `SELECT p.id AS panel_id, pg.hgnc_id
       FROM ${this.schemaName}."panels" p
       LEFT JOIN ${this.schemaName}."panel_genes" pg ON pg.panel_id = p.id
       WHERE p.id = ANY($1::bigint[])`,
      [panelIds]
    )
    assertPanelsExist(panelIds, new Set(rows.map((row) => Number(row.panel_id))))
    const hgncIds = new Set(rows.flatMap((row) => (row.hgnc_id === null ? [] : [row.hgnc_id])))
    return resolvePanelGeneRegions([...hgncIds], genomeBuild, paddingBp, (hgncIds, build) =>
      getGeneReferenceDb().getCoordinatesForGenes(hgncIds, build)
    )
  }
}
