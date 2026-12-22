/**
 * ShortlistService — orchestrator for the unified case Shortlist tab.
 *
 * Implements the two-stage retrieval pipeline described in the unified
 * shortlist spec (§3 architecture, §5 filter merge semantics, §7 error
 * boundaries 1-2):
 *
 *   Stage 1 — candidate generation
 *     For each variant type in scope, merges `baseFilters` with any
 *     `perTypeOverrides[type]`, maps the result to the case-view
 *     `VariantFilter`, resolves an active gene panel, and runs
 *     the case-view filter pipeline over every eligible row in id-ordered
 *     pages (`forEachCandidatePage`). Per-type errors are collected and, if any
 *     type failed, the whole shortlist aborts with `ShortlistQueryError`
 *     — never a silent scope reduction (spec §7 boundary 1).
 *
 *   Stage 2 — pure-TypeScript scoring (per page, see `mergeTopScored`)
 *     Each Stage-1 candidate is passed to `scoreRow()` which dispatches
 *     to the per-type scorer and produces the `rank_score` +
 *     `rank_components` + pin flags. Malformed rows are handled inside
 *     `scoreRow` itself (Wave 1.A) — it falls back to `ZERO_COMPONENTS`
 *     and logs via `mainLogger` so a single bad row never poisons the
 *     whole result (spec §7 boundary 2). Each page is merged into the
 *     running top-N via `compareScoredRows()` which enforces partition ordering:
 *     starred-pinned > clinvar-pinned > rank_score DESC > tie-breakers
 *     > id ASC.
 *
 *   Stage 3 — topN slice + 1-based rank assignment
 *
 * The service exposes a single `getShortlist(params)` entry point with a
 * discriminated union param — `presetId` loads a `kind='shortlist'`
 * preset via `FilterPresetRepository`, `adHocConfig` bypasses the preset
 * repo entirely. A wrong-kind preset throws a `DatabaseError` rather
 * than returning an empty result (clinically misleading to silently
 * suppress).
 *
 * Spec: .planning/specs/2026-04-11-unified-shortlist-ranked-view-design.md
 * (§3, §5, §7)
 */

import type { Database as DatabaseType } from 'better-sqlite3-multiple-ciphers'
import { mainLogger } from '../services/MainLogger'
import { DatabaseError, NotFoundError } from './errors'
import type { FilterPresetRepository } from './FilterPresetRepository'
import {
  forEachCandidatePage,
  SHORTLIST_PAGE_SIZE,
  toShortlistVariantFilter,
  type ShortlistQuerySource
} from './shortlist-query'
import type { CaseRepository } from './CaseRepository'
import type { MetadataRepository } from './MetadataRepository'
import { compileEvidenceConfig, rankEvidenceSqlite, toCaseInfo } from './shortlist-evidence'
import { openHpoGeneScorer, type HpoGeneScorer } from '../services/phenotype/hpo-similarity-db'
import type { CaseInfo } from '../services/scoring/evidence'
import type { GeneReferenceDb } from './GeneReferenceDb'
import {
  resolvePanelIntervalsInPlace,
  type PanelAwareFilter,
  type PanelResolutionRepositories
} from './panel-interval-resolution'
import type { VariantFilterBuilder } from './VariantFilterBuilder'
import type { VariantFilter } from '../../shared/types/database'
import { mergeTopScored, scoreRow } from '../services/scoring'
import { ShortlistConfigSchema } from '../../shared/types/ipc-schemas'
import type {
  ShortlistConfig,
  ScoredCandidate,
  ShortlistRow,
  ShortlistResult,
  VariantTypeKey
} from '../../shared/types/shortlist'
import type { FilterPreset } from '../../shared/types/filter-presets'
import type { HpoProfileTerm } from '../../shared/types/hpo-profile'
import type { FilterState } from '../../shared/types/filters'
import { ColumnFilterValueError } from '../../shared/filters/column-filter-validation'
import {
  DEFAULT_PANEL_GENOME_BUILD,
  PanelRegionsUnavailableError
} from '../../shared/filters/panel-intervals'

/**
 * Discriminated union for the shortlist request. `presetId` is the
 * preset-driven path — the repo-layer `getPreset` lookup provides both
 * the config and the `presetUsed` envelope field. `adHocConfig` bypasses
 * the preset repository entirely and returns `presetUsed: null`.
 */
export type GetShortlistParams =
  { caseId: number; presetId: number } | { caseId: number; adHocConfig: ShortlistConfig }

/**
 * Thrown when one or more per-type Stage-1 queries fail. Aggregates the
 * per-type errors so callers can surface a clear diagnostic instead of a
 * silently-narrowed result set.
 *
 * Extends `DatabaseError` so `toSerializableError` (src/main/ipc/errorHandler.ts)
 * maps it to `ErrorCode.DB_ERROR` with the stored message instead of the
 * generic `ErrorCode.UNKNOWN` / "An unexpected error occurred" fallback.
 */
export class ShortlistQueryError extends DatabaseError {
  readonly queryErrors: Array<{ type: VariantTypeKey; error: Error }>

  constructor(message: string, queryErrors: Array<{ type: VariantTypeKey; error: Error }>) {
    super(message)
    this.name = 'ShortlistQueryError'
    this.queryErrors = queryErrors
    Object.setPrototypeOf(this, ShortlistQueryError.prototype)
  }
}

/**
 * Abort a shortlist whose Stage-1 queries failed (shared by both backends).
 *
 * A filter the backend refused to run — an active gene panel without regions
 * for the case's build, or a non-numeric value on a numeric column — is
 * rethrown as-is: it already carries the message meant for the user and fails
 * every variant type identically. Anything else is aggregated into a
 * {@link ShortlistQueryError}.
 */
export function throwShortlistQueryErrors(
  queryErrors: Array<{ type: VariantTypeKey; error: Error }>,
  logLabel: string
): never {
  const detail = queryErrors.map((e) => `${e.type}: ${e.error.message}`).join('; ')
  mainLogger.warn(`${logLabel} query errors: ${detail}`, 'shortlist.service')
  const refusedFilter = queryErrors.find(
    ({ error }) =>
      error instanceof PanelRegionsUnavailableError || error instanceof ColumnFilterValueError
  )
  if (refusedFilter !== undefined) throw refusedFilter.error
  throw new ShortlistQueryError(
    `Shortlist query failed for ${queryErrors.map((e) => e.type).join(', ')}`,
    queryErrors
  )
}

/** Narrow an unknown thrown value into a real `Error` instance. */
function toError(value: unknown): Error {
  if (value instanceof Error) return value
  return new Error(typeof value === 'string' ? value : JSON.stringify(value))
}

/**
 * Convert a dotted extension sort key (`sv.vaf`, `cnv.copy_number`,
 * `str.disease`, `str.str_status`) into the flat column alias that
 * `forEachCandidatePage` projects onto `ShortlistCandidate` rows
 * (`sv_vaf`, `cnv_copy_number`, `str_disease`, `str_status`).
 *
 * Called on the resolved tieBreakers regardless of whether they came
 * from the `adHocConfig` branch or a stored `presetId` shortlist, so
 * both paths produce the same comparator behavior. Stage-2 scoring
 * compares keys via direct property lookup on the flat row shape — a
 * dotted key would silently no-op without this normalization.
 *
 * Rule: given `<type>.<col>`, if `<col>` already starts with `<type>_`
 * use `<col>` verbatim (e.g. `str.str_status` → `str_status`);
 * otherwise prefix with `<type>_` (e.g. `sv.vaf` → `sv_vaf`). Matches
 * the aliases defined in `buildExtensionColumnProjection()` inside
 * `shortlist-query.ts`.
 *
 * Exported for use by the IPC handler's allowlist-then-normalize path.
 */
export function normalizeTieBreakerKey(key: string): string {
  const match = /^(sv|cnv|str)\.(.+)$/.exec(key)
  if (match === null) return key
  const typeKey = match[1]
  const column = match[2]
  if (column.startsWith(`${typeKey}_`)) return column
  return `${typeKey}_${column}`
}

/** Repositories the Stage-1 query reads through (all on the same connection). */
export interface ShortlistStage1Dependencies extends PanelResolutionRepositories {
  filterBuilder: VariantFilterBuilder
  cases: Pick<CaseRepository, 'getCase'>
  /** Case sex (hemizygosity rule) and HPO terms (`hpo_resnik`). */
  metadata: Pick<MetadataRepository, 'getCaseMetadata' | 'getCaseHpoTerms'>
}

/**
 * Supplies the gene reference database for gene-panel filters. Consulted only
 * when a shortlist actually has an active panel.
 */
export type GeneReferenceProvider = () => GeneReferenceDb | null

export class ShortlistService {
  constructor(
    private readonly db: DatabaseType,
    private readonly presetRepo: FilterPresetRepository,
    private readonly stage1: ShortlistStage1Dependencies
  ) {}

  /**
   * Run the full two-stage shortlist pipeline and return a ranked
   * `ShortlistResult`. See class-level JSDoc for pipeline details.
   *
   * @param getGeneReference Required so no caller can run a panel-filtered
   *   shortlist without one: an active panel that cannot be resolved fails
   *   the shortlist instead of being dropped.
   */
  getShortlist(
    params: GetShortlistParams,
    getGeneReference: GeneReferenceProvider
  ): ShortlistResult {
    return this.rankCase(params, getGeneReference)
  }

  /**
   * Rank a case and keep the best `limit` rows (default: the config's
   * `topN`). The simulation harness passes `Infinity` to rank every eligible
   * row with exactly the production pipeline.
   */
  rankCase(
    params: GetShortlistParams,
    getGeneReference: GeneReferenceProvider,
    limit?: number
  ): ShortlistResult {
    const started = Date.now()
    const { config: resolvedConfig, presetUsed } = this.resolveConfig(params)

    // Normalize dotted extension tieBreakers (e.g. `sv.vaf` → `sv_vaf`)
    // for BOTH `presetId` and `adHocConfig` branches. Without this step,
    // a preset that stores tieBreakers in the dotted form used by
    // `SortItem` elsewhere in the app would silently no-op because the
    // Stage-2 comparator does direct property lookups on the flat
    // `ShortlistCandidate` row shape. Applying the normalization here —
    // after `resolveConfig` — guarantees identical behavior regardless
    // of where the config came from.
    const config: ShortlistConfig =
      resolvedConfig.tieBreakers != null && resolvedConfig.tieBreakers.length > 0
        ? {
            ...resolvedConfig,
            tieBreakers: resolvedConfig.tieBreakers.map((tb) => ({
              ...tb,
              key: normalizeTieBreakerKey(tb.key)
            }))
          }
        : resolvedConfig
    const keep = limit ?? config.topN

    const { kept, totalCandidates } =
      config.rankConfig.ruleset != null
        ? this.rankEvidence(params.caseId, config, presetUsed?.name ?? null, getGeneReference, keep)
        : this.rankLegacy(params.caseId, config, getGeneReference, keep)

    // ── Stage 3: 1-based rank assignment ─────────────────────────
    const rows: ShortlistRow[] = kept.map((row, i) => ({ ...row, rank: i + 1 }))

    const elapsedMs = Date.now() - started
    const presetLabel = 'presetId' in params ? `presetId=${params.presetId}` : 'adHoc'
    mainLogger.info(
      `shortlist: case=${params.caseId} ${presetLabel} ` +
        `rowsIn=${totalCandidates} rowsOut=${rows.length} elapsedMs=${elapsedMs}`,
      'shortlist.service'
    )

    return { rows, totalCandidates, presetUsed, elapsedMs }
  }

  private rankLegacy(
    caseId: number,
    config: ShortlistConfig,
    getGeneReference: GeneReferenceProvider,
    limit: number
  ): { kept: ScoredCandidate[]; totalCandidates: number } {
    const scope = config.variantTypeScope ?? this.detectPresentTypes(caseId)

    // ── Stage 1 + 2: page every eligible candidate, keep the best topN ──
    // `scoreRow` catches per-row scorer failures (ZERO_COMPONENTS), so a
    // malformed row sorts to the bottom instead of crashing the pass.
    let kept: ScoredCandidate[] = []
    let totalCandidates = 0
    const queryErrors: Array<{ type: VariantTypeKey; error: Error }> = []
    const info = this.caseInfo(caseId)

    for (const type of scope) {
      try {
        const filter = this.stage1Filter(caseId, type, config, getGeneReference)
        forEachCandidatePage(this.stage1Source, filter, SHORTLIST_PAGE_SIZE, (page) => {
          totalCandidates += page.length
          const scored = page.map((row) => ({ ...row, ...scoreRow(row, config.rankConfig, info) }))
          kept = mergeTopScored(kept, scored, limit, config.tieBreakers)
        })
      } catch (e) {
        queryErrors.push({ type, error: toError(e) })
      }
    }

    if (queryErrors.length > 0) throwShortlistQueryErrors(queryErrors, 'shortlist')
    return { kept, totalCandidates }
  }

  /** Two-pass evidence ranking (spec §3.3); see `shortlist-evidence.ts`. */
  private rankEvidence(
    caseId: number,
    config: ShortlistConfig,
    presetName: string | null,
    getGeneReference: GeneReferenceProvider,
    limit: number
  ): { kept: ScoredCandidate[]; totalCandidates: number } {
    const compiled = compileEvidenceConfig(config, presetName)
    const filters: Array<{ type: VariantTypeKey; filter: VariantFilter }> = []
    const filterErrors: Array<{ type: VariantTypeKey; error: Error }> = []
    // validateEvidenceConfig guarantees a non-empty snv/indel scope.
    for (const type of config.variantTypeScope ?? []) {
      try {
        filters.push({ type, filter: this.stage1Filter(caseId, type, config, getGeneReference) })
      } catch (e) {
        filterErrors.push({ type, error: toError(e) })
      }
    }
    if (filterErrors.length > 0) throwShortlistQueryErrors(filterErrors, 'shortlist')

    const profile: HpoProfileTerm[] = compiled.usesHpoResnik
      ? this.stage1.metadata
          .getCaseHpoTerms(caseId)
          .map((t) => ({ hpoId: t.hpo_id, excluded: t.excluded, key: t.key }))
      : []
    const hpo = compiled.usesHpoResnik ? openHpoGeneScorer(profile) : null
    const info = this.caseInfo(caseId, hpo)
    const result = rankEvidenceSqlite({
      source: this.stage1Source,
      filters,
      info,
      compiled,
      config,
      limit,
      geneRefDbPath: () => {
        try {
          return getGeneReference()?.path ?? null
        } catch (e) {
          // The desktop loader throws when no copy exists: the CNV gene count stays 0.
          mainLogger.warn(`Gene reference unavailable: ${toError(e).message}`, 'shortlist.service')
          return null
        }
      }
    })
    if (result.queryErrors.length > 0) throwShortlistQueryErrors(result.queryErrors, 'shortlist')
    return result
  }

  private caseInfo(caseId: number, hpo?: HpoGeneScorer | null): CaseInfo {
    return toCaseInfo(
      this.stage1.cases.getCase(caseId)?.genome_build,
      this.stage1.metadata.getCaseMetadata(caseId)?.sex,
      hpo
    )
  }

  /** The type's merged Stage-1 filter with its gene panel resolved. */
  private stage1Filter(
    caseId: number,
    type: VariantTypeKey,
    config: ShortlistConfig,
    getGeneReference: GeneReferenceProvider
  ): VariantFilter {
    const mergedFilters: Partial<FilterState> = {
      ...config.baseFilters,
      ...(config.perTypeOverrides?.[type] ?? {})
    }
    const filter = toShortlistVariantFilter(caseId, type, mergedFilters)
    this.resolvePanel(filter, getGeneReference)
    return filter
  }

  /**
   * Resolve the incoming `GetShortlistParams` into a concrete
   * `ShortlistConfig` plus the optional `presetUsed` envelope field.
   *
   * - `adHocConfig` branch → returned verbatim, `presetUsed: null`.
   * - `presetId` branch → `FilterPresetRepository.getPreset(id)` +
   *   validate `preset.kind === 'shortlist'` + pull the nested
   *   `ShortlistConfig` out of `preset.filterJson.shortlist`.
   *
   * A wrong-kind preset throws a `DatabaseError` — we do NOT fall back
   * to an empty shortlist because that would silently suppress a
   * clinical review signal.
   */
  private resolveConfig(params: GetShortlistParams): {
    config: ShortlistConfig
    presetUsed: FilterPreset | null
  } {
    if ('adHocConfig' in params) {
      return { config: params.adHocConfig, presetUsed: null }
    }

    const preset = this.presetRepo.getPreset(params.presetId)
    if (preset == null) {
      throw new NotFoundError('FilterPreset', params.presetId)
    }
    if (preset.kind !== 'shortlist') {
      throw new DatabaseError(
        `Preset "${preset.name}" is not a shortlist preset (kind='${preset.kind}')`
      )
    }
    // `filter_json` for shortlist presets wraps the config under a
    // `shortlist` key so classic-preset parsing stays unchanged
    // (migration v27 convention). Access it via `as` because the typed
    // `filterJson: Partial<FilterState>` shape does not model this
    // nested extension.
    const nested = (preset.filterJson as unknown as { shortlist?: unknown }).shortlist
    if (nested == null) {
      throw new DatabaseError(
        `Shortlist preset "${preset.name}" is missing filter_json.shortlist payload`
      )
    }
    // Validate the stored payload through the same schema that guards
    // the IPC boundary. Presets are loaded from disk, so a hand-edited
    // DB or an older-schema preset could carry a malformed config that
    // would otherwise produce NaN limits, undefined weights, or
    // other silent failures inside the Stage-1/2 pipeline. A parse
    // failure surfaces as a DatabaseError with the structured Zod
    // issues in the message so the renderer can show a meaningful
    // retry banner instead of "An unexpected error occurred".
    const parsed = ShortlistConfigSchema.safeParse(nested)
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
        .join('; ')
      throw new DatabaseError(
        `Shortlist preset "${preset.name}" has an invalid filter_json.shortlist payload: ${issues}`
      )
    }
    return { config: parsed.data as ShortlistConfig, presetUsed: preset }
  }

  private get stage1Source(): ShortlistQuerySource {
    return { db: this.db, filterBuilder: this.stage1.filterBuilder }
  }

  /**
   * Turn the filter's active gene panel into `panel_intervals` for the genome
   * build of the case — the same resolver, and therefore the same regions and
   * the same errors, as the case variant table.
   */
  private resolvePanel(filter: VariantFilter, getGeneReference: GeneReferenceProvider): void {
    if ((filter.active_panel_ids?.length ?? 0) === 0) return
    const panelFilter = filter as VariantFilter & PanelAwareFilter
    panelFilter.genome_build =
      this.stage1.cases.getCase(filter.case_id)?.genome_build ?? DEFAULT_PANEL_GENOME_BUILD
    resolvePanelIntervalsInPlace(panelFilter, this.stage1, getGeneReference(), filter.case_id)
  }

  /**
   * When the caller does not supply a `variantTypeScope`, infer the
   * present types via a DISTINCT query on `variants.variant_type`. This
   * keeps the Stage-1 loop from running four no-op queries on a
   * case that only carries SNVs.
   */
  private detectPresentTypes(caseId: number): VariantTypeKey[] {
    const rows = this.db
      .prepare(`SELECT DISTINCT variant_type FROM variants WHERE case_id = ?`)
      .all(caseId) as Array<{ variant_type: VariantTypeKey }>
    return rows.map((r) => r.variant_type)
  }
}
