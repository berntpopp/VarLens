/**
 * CohortService - Aggregated variant analysis across all cases
 *
 * Reads from pre-computed cohort_variant_summary and gene_burden_summary tables.
 * Summary tables are populated by CohortSummaryService.rebuild() after import/delete.
 */

import { intervalsForAllSpellings } from '../../shared/utils/contig'
import { offeredFilterValues } from '../../shared/config/severity.config'
import type Database from 'better-sqlite3-multiple-ciphers'
import type { Statement } from 'better-sqlite3-multiple-ciphers'
import { mainLogger } from '../services/MainLogger'
import type {
  CohortVariant,
  CohortSummary,
  CohortSearchParams,
  CohortCarrier,
  GeneBurden,
  CohortPaginatedResult,
  CohortVariantIdentity
} from '../../shared/types/cohort'
import type { ColumnFilterMeta, ColumnFiltersParam } from '../../shared/types/column-filters'
import { capCohortDistinctCount } from '../../shared/types/column-filters'
import { assertValidColumnFilterValues } from '../../shared/filters/column-filter-validation'
import {
  COHORT_SUMMARY_FILTER_COLUMNS,
  normalizeCohortColumnFilters
} from '../../shared/filters/cohort-column-filter-keys'
import { booleanSearchSql } from '../../shared/utils/boolean-search'
import { emitTerm } from './search/cohort-search-emitter'
import { buildBaseWhere, type BaseFilterInput } from './variant-where-builder'
import {
  buildExtensionCarrierConditions,
  VARIANT_EXTENSION_REGISTRY
} from './variant-extension-registry'
import {
  CARRIER_ROW,
  cohortCarrierWhere,
  cohortPageLookup,
  type CarrierLookup,
  type CohortCarrierWhere
} from '../../shared/sql/cohort-carrier-filter-sql'
import {
  carrierInfoConditions,
  cohortUnreviewedHotClause
} from '../../shared/sql/cohort-info-filter-sql'
import { cohortOrderByClause } from '../../shared/sql/chromosome-order'
import { cohortCarriersSql } from '../../shared/sql/cohort-call-sql'
import {
  readableCompoundHetIndex,
  readCompoundHetWindow,
  registerBitAggregates
} from './compound-het-index'
import {
  compoundHetWindowSize,
  type CompoundHetIndexRead
} from '../../shared/sql/compound-het-window-sql'
import { readUniqueVariantCount } from './cohort-unique-variant-count'
import { SUMMARY_CONTENT_STAMP_KEY } from '../../shared/sql/cohort-summary-rebuild'
import { cohortVariantKey } from '../../shared/utils/cohort-variant-key'
import {
  attachCohortTagIds,
  cohortTagIdsSql,
  idListParam,
  pagePositions
} from '../../shared/sql/variant-tag-ids-sql'
import { planSqliteCohortKeyset, SQLITE_KEYSET_EXTRA_COLUMNS } from './cohort-keyset-page'
import {
  attachCohortPhenotype,
  cohortPhenotypePageParams,
  cohortPhenotypePageSql,
  PHENOTYPE_SCORE_KEY
} from '../../shared/sql/phenotype-score-sql'
import { COHORT_PANEL_INTERVAL_CONDITION } from './cohort-panel-interval-sql'
import {
  COHORT_BUILD_TOTALS_JOIN,
  COHORT_LISTING_COLUMNS,
  COHORT_SUMMARY_WITH_FREQUENCY_FROM,
  cohortSortExpression
} from './cohort-frequency-sql'

// prettier-ignore
const SORTABLE_COLUMNS: Record<string, string> = {
  chr: 'chr', pos: 'pos', gene_symbol: 'gene_symbol', cdna: 'cdna', aa_change: 'aa_change',
  carrier_count: 'carrier_count', cohort_frequency: 'cohort_frequency', het_count: 'het_count',
  hom_count: 'hom_count', consequence: 'consequence', func: 'func', clinvar: 'clinvar',
  gnomad_af: 'gnomad_af', cadd_phred: 'cadd', transcript: 'transcript', end_pos: 'end_pos',
  sv_type: 'sv_type', sv_length: 'sv_length', phenotype_score: 'phenotype_score'
}

// prettier-ignore
const NUMERIC_COLUMNS = new Set(['pos', 'carrier_count', 'cohort_frequency', 'het_count', 'hom_count', 'gnomad_af', 'cadd_phred', 'end_pos', 'sv_length'])

const GET_CARRIERS_SQL = cohortCarriersSql('sqlite')

/** A coordinate annotated in several builds (v52 copies, #577) counts once. */
const ANNOTATION_LOCUS = "chr || ':' || pos || ':' || ref || ':' || alt"

export class CohortService {
  private static readonly MAX_STATEMENT_CACHE_SIZE = 50
  private db: Database.Database
  private statementCache: Map<string, Statement>

  constructor(db: Database.Database) {
    this.db = db
    this.statementCache = new Map()
    registerBitAggregates(db)
  }

  private getStatement(sql: string): Statement {
    let stmt = this.statementCache.get(sql)
    if (stmt === undefined) {
      if (this.statementCache.size >= CohortService.MAX_STATEMENT_CACHE_SIZE) {
        const oldestKey = this.statementCache.keys().next().value
        if (oldestKey !== undefined) this.statementCache.delete(oldestKey)
      }
      stmt = this.db.prepare(sql)
      this.statementCache.set(sql, stmt)
    }
    return stmt
  }

  /** Build the WHERE clause and bound parameters for a cohort search. */
  private buildWhereClause(
    params: CohortSearchParams,
    lookup: CarrierLookup,
    step?: CompoundHetIndexRead['step']
  ): {
    whereClause: string
    paramsArray: (string | number)[]
    needsBuildTotals: boolean
    carriers: CohortCarrierWhere
  } {
    const whereConditions: string[] = []
    const paramsArray: (string | number)[] = []

    if (params.search_term !== undefined && params.search_term.trim() !== '') {
      whereConditions.push(
        booleanSearchSql(
          params.search_term.trim(),
          (t) => emitTerm(t, paramsArray),
          (e) =>
            mainLogger.warn(
              'Malformed boolean search expression, falling back to plain words: ' +
                (e instanceof Error ? e.message : String(e)),
              'CohortService'
            )
        )
      )
    }

    if (params.panel_intervals && params.panel_intervals.length > 0) {
      paramsArray.push(JSON.stringify(intervalsForAllSpellings(params.panel_intervals)))
      whereConditions.push(COHORT_PANEL_INTERVAL_CONDITION)
    }

    assertValidColumnFilterValues(params.column_filters)

    // Canonicalise aliases (`cadd` -> `cadd_phred`, `acmg` -> `acmg_best`) and map bare keys to cvs columns.
    const columnFilters = normalizeCohortColumnFilters(params.column_filters)
    let remappedColumnFilters: ColumnFiltersParam | undefined
    if (columnFilters !== undefined) {
      remappedColumnFilters = {}
      for (const [key, filter] of Object.entries(columnFilters)) {
        const sqlColumn = COHORT_SUMMARY_FILTER_COLUMNS[key]
        if (sqlColumn !== undefined) remappedColumnFilters[sqlColumn] = filter
      }
    }

    const baseInput: BaseFilterInput = {
      // 0 keeps the variants gnomAD has not seen, as in the case view.
      gnomad_af_max: params.gnomad_af_max,
      cadd_min: params.cadd_min !== undefined && params.cadd_min >= 0 ? params.cadd_min : undefined,
      consequences: params.consequences,
      clinvars: params.clinvars,
      funcs: params.funcs,
      gene_symbol: params.gene_symbol,
      max_internal_af: params.max_internal_af,
      carrier_count_min: params.carrier_count_min,
      carrier_count_max: params.carrier_count_max,
      variant_type: params.variant_type,
      genome_build: params.genome_build,
      column_filters: remappedColumnFilters
    }

    const base = buildBaseWhere(baseInput, { baseAlias: 'cvs', scope: 'cohort-listing' })
    if (base.sql !== '') {
      whereConditions.push(base.sql)
      paramsArray.push(...base.params)
    }

    if (params.unreviewed_hot === true) {
      whereConditions.push(cohortUnreviewedHotClause('cvs', 'sqlite'))
    }

    const ext = buildExtensionCarrierConditions(columnFilters ?? {}, CARRIER_ROW)
    if (ext.types.length === 1) {
      const { variantTypeValue } = VARIANT_EXTENSION_REGISTRY[ext.types[0]]
      whereConditions.push(`cvs.variant_type = '${variantTypeValue}'`)
    }

    const index = readableCompoundHetIndex(this.db, params.inheritance_modes)
    // Last: it repeats the conditions above, with their values, for the compound-het modes.
    const bind = (value: string | number): string => (paramsArray.push(value), '?')
    const summaryConditions = [...whereConditions]
    const summaryValues = [...paramsArray]
    const carriers = cohortCarrierWhere(
      params,
      {
        dialect: 'sqlite',
        table: (name) => name,
        bind,
        rowConditions: () => {
          paramsArray.push(...ext.params)
          return [
            ...ext.conditions,
            ...carrierInfoConditions(columnFilters, CARRIER_ROW, 'sqlite', bind)
          ]
        },
        summaryRows: () => {
          paramsArray.push(...summaryValues)
          const join = base.needsBuildTotals ? COHORT_BUILD_TOTALS_JOIN : ''
          return { from: `cohort_variant_summary cvs ${join}`, conditions: summaryConditions }
        },
        compoundHet: index && { ...index, step }
      },
      lookup,
      summaryConditions.length > 0
    )
    whereConditions.push(...carriers.conditions)

    const whereClause = whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : ''
    return { whereClause, paramsArray, needsBuildTotals: base.needsBuildTotals, carriers }
  }

  /** The listing of a cohort search, in its sort order; binds LIMIT and OFFSET last. */
  private buildListing(
    params: CohortSearchParams,
    lookup: CarrierLookup,
    step?: CompoundHetIndexRead['step']
  ) {
    const validatedSortKey =
      params.sort_by !== undefined && SORTABLE_COLUMNS[params.sort_by] !== undefined
        ? params.sort_by
        : 'carrier_count'
    const sortBy = cohortSortExpression(
      validatedSortKey,
      SORTABLE_COLUMNS[validatedSortKey],
      params.genome_build,
      params.variant_type
    )
    const sortOrder = params.sort_order ?? 'desc'
    const { whereClause, paramsArray } = this.buildWhereClause(params, lookup, step)

    // Build ORDER BY — use PK columns as tiebreaker instead of variant_key
    // Normalize at the sink rather than trusting sortOrder's upstream
    // 'asc' | 'desc' type — this is the cohort-view sink, so this ternary
    // also satisfies the cohort-parity requirement for S7.
    // Natural chromosome order in the tiebreaker (and for sort_by=chr) —
    // shared with both PostgreSQL cohort paths; see chromosome-order.ts.
    const direction = sortOrder === 'asc' ? 'asc' : 'desc'
    // Default carrier-count sort: keyset order (+ cursor seek), else OFFSET.
    const keyset = planSqliteCohortKeyset(params, validatedSortKey, direction)
    const orderByClause =
      keyset?.orderBy ?? cohortOrderByClause(validatedSortKey, sortBy, direction)
    const seekCondition =
      keyset !== null && keyset.seeking
        ? `${whereClause === '' ? 'WHERE' : 'AND'} ${keyset.seekCondition}`
        : ''

    // Data query — no window function, LIMIT benefits from early termination
    const sql = `
      SELECT
        ${step === 'window' ? 'cvs.rowid AS summary_id,' : ''}${COHORT_LISTING_COLUMNS}${
          keyset !== null
            ? `,
        ${SQLITE_KEYSET_EXTRA_COLUMNS}`
            : ''
        }
      FROM ${COHORT_SUMMARY_WITH_FREQUENCY_FROM}
      ${whereClause}
      ${seekCondition}
      ${orderByClause}
      LIMIT ? OFFSET ?
    `
    return { sql, paramsArray, keyset }
  }

  /** Rows a cohort search matches, over all pages. */
  countCohortVariants(params: CohortSearchParams): number {
    const { whereClause, paramsArray, needsBuildTotals, carriers } = this.buildWhereClause(
      params,
      'carriers'
    )
    const countSql =
      carriers.matches !== null
        ? `SELECT COUNT(*) as count FROM ${carriers.matches}`
        : `
      SELECT COUNT(*) as count
      FROM cohort_variant_summary cvs
      ${needsBuildTotals ? COHORT_BUILD_TOTALS_JOIN : ''}
      ${whereClause}
    `
    return (this.db.prepare(countSql).get(...paramsArray) as { count: number }).count
  }

  /** The first `maxRows` matching rows from one statement (exports); page fields are ignored. */
  *iterateCohortVariants(params: CohortSearchParams, maxRows: number): Generator<CohortVariant> {
    const { sql, paramsArray } = this.buildListing({ ...params, cursor: undefined }, 'carriers')
    yield* this.db.prepare(sql).iterate(...paramsArray, maxRows, 0) as Iterable<CohortVariant>
  }

  /** Aggregated cohort variants from the pre-computed summary table. */
  getCohortVariants(params: CohortSearchParams): CohortPaginatedResult {
    // The compound-het index is probed, counted and read as of one moment.
    return this.db.transaction(() => this.readCohortVariants(params))()
  }

  private readCohortVariants(params: CohortSearchParams): CohortPaginatedResult {
    const limit = params.limit ?? 50
    const offset = params.offset ?? 0
    const readyCase = "SELECT 1 FROM cases WHERE import_status = 'ready' LIMIT 1"
    if (this.db.prepare(readyCase).get() === undefined) return { data: [], total_count: 0 }

    // Count only when filters change, not on page/sort change
    const totalCount = params._count_needed !== false ? this.countCohortVariants(params) : 0
    const indexed = readableCompoundHetIndex(this.db, params.inheritance_modes) !== null
    const lookup = cohortPageLookup(params, 'sqlite', indexed)
    const read = (count: number, from: number, step?: CompoundHetIndexRead['step']) => {
      const { sql, paramsArray, keyset } = this.buildListing(params, lookup, step)
      const seeking = keyset?.seeking === true
      const bound: unknown[] = [...paramsArray, count, seeking ? 0 : from]
      if (seeking && keyset !== null) bound.push(keyset.seekBindings)
      return { rows: this.getStatement(sql).all(...bound) as CohortVariant[], keyset }
    }
    const windowSize = indexed ? compoundHetWindowSize(params) : null
    let page: ReturnType<typeof read> | undefined
    if (windowSize !== null) {
      const window = readCompoundHetWindow(this.db, read(windowSize, 0, 'window').rows)
      page = read(limit, offset, window)
      if (page.rows.length < limit && window.ids.length === windowSize) page = undefined
    }
    const { rows: results, keyset } = page ?? read(limit, offset)
    // Built here, not read: the stored variant_key is the four-field form (#503).
    for (const row of results) row.variant_key = cohortVariantKey(row)
    if (results.length > 0) {
      const positions = idListParam('sqlite', pagePositions(results))
      const hits = this.getStatement(cohortTagIdsSql('sqlite')).all(positions)
      attachCohortTagIds(results, hits as Parameters<typeof attachCohortTagIds>[1])
      const scores = this.getStatement(cohortPhenotypePageSql('sqlite')).all(
        ...cohortPhenotypePageParams('sqlite', results)
      )
      attachCohortPhenotype(results, scores as Parameters<typeof attachCohortPhenotype>[1])
    }
    const paging = keyset?.finalize(results as unknown as Array<Record<string, unknown>>, limit)

    return {
      data: results,
      total_count: totalCount,
      ...paging
    }
  }

  getCohortSummary(): CohortSummary {
    // Total cases and maintained per-case variant counts (#551, #560, #618).
    // Only zero-count cases touch `variants` via `idx_variants_case_id` (for
    // fixtures that insert rows without updating `cases.variant_count`).
    const caseCounts = this.db
      .prepare(
        "SELECT COUNT(*) as total_cases, COALESCE(SUM(variant_count), 0) + (SELECT COUNT(*) FROM variants v JOIN cases c ON c.id = v.case_id WHERE COALESCE(c.import_status, 'ready') = 'ready' AND c.variant_count = 0) AS total_variants FROM cases WHERE COALESCE(import_status, 'ready') = 'ready'"
      )
      .get() as { total_cases: number; total_variants: number }
    const totalCases = caseCounts.total_cases
    const totalVariants = caseCounts.total_variants

    // Unique variants: distinct (chr, pos, ref, alt), from the maintained exact counter.
    const uniqueVariants = readUniqueVariantCount(this.db)

    // Genes with variants — read from pre-computed summary
    const genesResult = this.db
      .prepare(
        "SELECT COUNT(DISTINCT gene_symbol) as count FROM cohort_variant_summary WHERE gene_symbol IS NOT NULL AND gene_symbol != ''"
      )
      .get() as { count: number }
    const genesWithVariants = genesResult.count

    // Calculate average (handle division by zero)
    const avgVariantsPerCase = totalCases > 0 ? totalVariants / totalCases : 0

    // Check if variant_annotations table exists (created in migration v2)
    const annotationTableExists =
      (
        this.db
          .prepare(
            "SELECT COUNT(*) as count FROM sqlite_master WHERE type='table' AND name='variant_annotations'"
          )
          .get() as { count: number }
      ).count > 0

    // Starred variants (global annotations)
    let starredVariants = 0
    let acmgRows: Array<{ acmg_classification: string; count: number }> = []

    if (annotationTableExists) {
      const starredResult = this.db
        .prepare(
          `SELECT COUNT(DISTINCT ${ANNOTATION_LOCUS}) as count FROM variant_annotations WHERE starred = 1`
        )
        .get() as { count: number }
      starredVariants = starredResult.count

      // ACMG distribution (global annotations)
      acmgRows = this.db
        .prepare(
          `SELECT acmg_classification, COUNT(DISTINCT ${ANNOTATION_LOCUS}) as count
           FROM variant_annotations
           WHERE acmg_classification IS NOT NULL
           GROUP BY acmg_classification`
        )
        .all() as Array<{ acmg_classification: string; count: number }>
    }

    const acmgCounts = {
      pathogenic: 0,
      likely_pathogenic: 0,
      vus: 0,
      likely_benign: 0,
      benign: 0
    }
    for (const row of acmgRows) {
      switch (row.acmg_classification) {
        case 'Pathogenic':
          acmgCounts.pathogenic = row.count
          break
        case 'Likely pathogenic':
          acmgCounts.likely_pathogenic = row.count
          break
        case 'Uncertain significance':
          acmgCounts.vus = row.count
          break
        case 'Likely benign':
          acmgCounts.likely_benign = row.count
          break
        case 'Benign':
          acmgCounts.benign = row.count
          break
      }
    }

    return {
      total_cases: totalCases,
      total_variants: totalVariants,
      unique_variants: uniqueVariants,
      avg_variants_per_case: avgVariantsPerCase,
      genes_with_variants: genesWithVariants,
      starred_variants: starredVariants,
      acmg_counts: acmgCounts
    }
  }

  /**
   * Get the carriers of one cohort row. The row is one variant type in one
   * genome build, so both are part of the lookup (#503).
   */
  getCarriers(variant: CohortVariantIdentity): CohortCarrier[] {
    return this.getStatement(GET_CARRIERS_SQL).all(
      variant.chr,
      variant.pos,
      variant.ref,
      variant.alt,
      variant.variant_type,
      variant.genome_build
    ) as CohortCarrier[]
  }

  /**
   * Get gene-level burden analysis from pre-computed summary
   */
  getGeneBurden(): GeneBurden[] {
    const sql = `
      SELECT gene_symbol, variant_count, unique_variant_count, affected_case_count,
        (SELECT COUNT(*) FROM cases WHERE import_status = 'ready') AS total_cases
      FROM gene_burden_summary
      ORDER BY affected_case_count DESC, variant_count DESC
    `
    const stmt = this.getStatement(sql)
    return stmt.all() as GeneBurden[]
  }

  /** Cached column metadata — invalidated on summary rebuild */
  private _columnMetaCache: ColumnFilterMeta[] | null = null
  /** Summary content stamp the cache was read at (SUMMARY_CONTENT_STAMP_KEY). */
  private _columnMetaStamp: unknown = null

  /** Clear cached column metadata (call after cohort summary rebuild) */
  invalidateColumnMetaCache(): void {
    this._columnMetaCache = null
  }

  /**
   * Get per-column metadata from cohort_variant_summary for filter UI auto-detection.
   *
   * Uses a single aggregate query to compute all COUNT(DISTINCT), MIN, MAX values
   * in one table scan, then fetches distinct values only for low-cardinality columns.
   * Results are cached and invalidated on summary rebuild.
   */
  getColumnMeta(): ColumnFilterMeta[] {
    // DB worker threads are never told about an import or rebuild made by
    // another connection, so the cache checks the stamp every summary writer
    // moves. Not `PRAGMA data_version`: that moves on any commit (a star, a
    // lookup-cache write), and the rescan below takes ~20 s on 2M summary rows.
    const stamp = this.getStatement(
      `SELECT value FROM cohort_summary_meta WHERE key = '${SUMMARY_CONTENT_STAMP_KEY}'`
    )
      .pluck()
      .get()
    if (this._columnMetaCache !== null && stamp === this._columnMetaStamp) {
      return this._columnMetaCache
    }

    const DISTINCT_THRESHOLD = 50
    const DISTINCT_CAP = DISTINCT_THRESHOLD + 1
    // The frequency is derived, so the metadata reads through the build totals; the
    // phenotype score is a per-row probe of carriers, too slow to aggregate over the summary.
    const entries = Object.entries(SORTABLE_COLUMNS)
      .filter(([key]) => key !== PHENOTYPE_SCORE_KEY)
      .map(([key, sqlCol]): [string, string] => [key, cohortSortExpression(key, sqlCol)])

    const colCount = entries.length
    const isNumericFlags = entries.map(([key]) => NUMERIC_COLUMNS.has(key))
    const distinctSets: Set<string>[] = entries.map(() => new Set<string>())
    const overflowed = new Uint8Array(colCount)
    const mins: (number | undefined)[] = new Array<number | undefined>(colCount).fill(undefined)
    const maxs: (number | undefined)[] = new Array<number | undefined>(colCount).fill(undefined)

    // Single streaming pass over cohort_variant_summary (F-24): eliminates 18
    // SQLite COUNT(DISTINCT) B-tree sorters + N-way UNION ALL rescans, with O(51)
    // bounded memory per column via early distinct capping.
    const selectList = entries.map(([, sqlCol]) => sqlCol).join(', ')
    const stmt = this.db
      .prepare(`SELECT ${selectList} FROM ${COHORT_SUMMARY_WITH_FREQUENCY_FROM}`)
      .raw(true)
    for (const row of stmt.iterate() as IterableIterator<unknown[]>) {
      for (let i = 0; i < colCount; i++) {
        const val = row[i]
        if (val === null || val === undefined) continue
        if (overflowed[i] === 0) {
          const set = distinctSets[i]
          set.add(String(val))
          if (set.size >= DISTINCT_CAP) {
            overflowed[i] = 1
          }
        }
        if (isNumericFlags[i]) {
          const num = typeof val === 'number' ? val : Number(val)
          if (Number.isFinite(num)) {
            const curMin = mins[i]
            const curMax = maxs[i]
            if (curMin === undefined || num < curMin) mins[i] = num
            if (curMax === undefined || num > curMax) maxs[i] = num
          }
        }
      }
    }

    const meta: ColumnFilterMeta[] = new Array<ColumnFilterMeta>(colCount)
    for (let i = 0; i < colCount; i++) {
      const [key] = entries[i]
      const isNumeric = isNumericFlags[i]
      const distinctCount = capCohortDistinctCount(
        overflowed[i] === 1 ? DISTINCT_CAP : distinctSets[i].size
      )
      const entry: ColumnFilterMeta = {
        key,
        dataType: isNumeric ? 'numeric' : 'text',
        distinctCount
      }
      if (isNumeric) {
        entry.min = mins[i]
        entry.max = maxs[i]
      }
      if (distinctCount > 0 && distinctCount <= DISTINCT_THRESHOLD) {
        entry.distinctValues = offeredFilterValues(key, Array.from(distinctSets[i]).sort())
      }
      meta[i] = entry
    }

    this._columnMetaCache = meta
    this._columnMetaStamp = stamp
    return meta
  }

  /**
   * Close and clear statement cache
   */
  close(): void {
    this.statementCache.clear()
  }
}
