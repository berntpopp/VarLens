import { isSeverityKey, type SeverityKey } from '../../../shared/config/severity.config'
import { contigQueryNames, intervalsForAllSpellings } from '../../../shared/utils/contig'
import {
  SEVERITY_RANK_COLUMN,
  severityFilterOperands,
  severityFilterSql,
  type SeverityFilterTarget
} from '../../../shared/filters/severity-filter'
import {
  COHORT_SUMMARY_FILTER_COLUMNS,
  UnsupportedCohortColumnFilterError
} from '../../../shared/filters/cohort-column-filter-keys'
import { funcTermFilterSql } from '../../../shared/filters/func-term-filter'
import type { ColumnFilter } from '../../../shared/types/column-filters'
import type { CohortSearchParams } from '../../../shared/types/cohort'
import { POSTGRES_VARIANT_COLUMN_DEFINITIONS } from './postgres-variant-columns'
import {
  cohortPhenotypeScoreSql,
  PHENOTYPE_SCORE_KEY
} from '../../../shared/sql/phenotype-score-sql'
import { isNonEmptyArray } from './row-values'
import { HGVS_TOKEN, hgvsSearchSql } from './postgres-variant-column-filters'
import { translateBareColumnFilter } from '../../database/variant-filter/column-filters'
import { booleanSearchSql } from '../../../shared/utils/boolean-search'
import {
  COHORT_SEARCH_COLUMNS,
  cohortTermPattern
} from '../../database/search/cohort-search-emitter'
import { escapeLikePattern } from '../../database/search/search-clause-emitter'
import { cohortOrderByClause } from '../../../shared/sql/chromosome-order'
import { singleFrequencyDenominator } from '../../../shared/sql/carrier-frequency'
import {
  CARRIER_ROW,
  cohortCarrierWhere,
  type CarrierLookup,
  type CohortCarrierSqlContext,
  type CohortCarrierWhere
} from '../../../shared/sql/cohort-carrier-filter-sql'
import {
  carrierInfoConditions,
  cohortUnreviewedHotClause
} from '../../../shared/sql/cohort-info-filter-sql'
import { infoFieldKey } from '../../../shared/filters/info-field-filter'
import { SUMMARY_FREQUENCY_SQL, summaryBuildTotalsJoin } from './postgres-carrier-frequency-sql'
import { cohortKeysetOrderByClause, isCohortKeysetSort } from '../../../shared/sql/cohort-keyset'

/**
 * Summary read-side query builder (Sprint A PR-3 C4).
 *
 * Mirrors `PostgresCohortRepository.buildQueryParts` over alias `cvs` for
 * `cohort_variant_summary`. Carrier counts are stored columns; cohort frequency
 * is derived at read time (`SUMMARY_FREQUENCY_SQL`), and extension predicates
 * (`sv.*`, `cnv.*`, `str.*`) use `EXISTS` over visible carrier rows.
 */

export interface SummaryQueryParts {
  joins: string
  whereParts: string[]
  orderBy: string
  values: unknown[]
  /** True when `orderBy` is the keyset order (default carrier-count sort). */
  keyset: boolean
  /** True when a WHERE predicate uses the frequency, so the count needs the build totals. */
  needsBuildTotals: boolean
  /** What the carrier filters allow besides; see cohort-carrier-filter-sql.ts. */
  carriers: Pick<CohortCarrierWhere, 'fromCarriers' | 'matches' | 'with' | 'sample'>
}

/** `WHERE ...` clause (or empty string) for a summary-page query. */
function summaryWhereClause(whereParts: string[]): string {
  return whereParts.length > 0 ? `WHERE ${whereParts.join('\n         AND ')}` : ''
}

/** COUNT(*) SQL for the materialised cohort_variant_summary page. */
export function buildSummaryCountSql(
  qualifiedTable: string,
  whereParts: string[],
  buildTotalsJoin = ''
): string {
  return `SELECT COUNT(*)::bigint AS total_count
      FROM ${qualifiedTable} cvs
      ${buildTotalsJoin}
      ${summaryWhereClause(whereParts)}`
}

/**
 * Select list of a cohort row read from the summary. Aliases the stored `cadd`
 * / `omim_mim_number` columns to the CohortVariant field names (`cadd_phred`,
 * `omim_id`). `total_cases` comes from `bt.total` (matching `cohort_frequency`).
 */
function summarySelectList(): string {
  return `cvs.chr,
      cvs.pos,
      cvs.ref,
      cvs.alt,
      cvs.variant_type,
      cvs.genome_build,
      cvs.gene_symbol,
      cvs.cdna,
      cvs.aa_change,
      cvs.carrier_count,
      COALESCE(bt.total, 0)::bigint AS total_cases,
      ${SUMMARY_FREQUENCY_SQL} AS cohort_frequency,
      cvs.het_count,
      cvs.hom_count,
      cvs.consequence,
      cvs.func,
      cvs.clinvar,
      cvs.gnomad_af,
      cvs.cadd AS cadd_phred,
      cvs.transcript,
      cvs.omim_mim_number AS omim_id,
      cvs.end_pos,
      cvs.sv_type,
      cvs.sv_length`
}

/** Page SQL for the materialised cohort_variant_summary read. */
export function buildSummaryPageSql(
  qualifiedTable: string,
  whereParts: string[],
  orderBy: string,
  _totalCases: number,
  limitParamIndex: number,
  offsetParamIndex: number,
  buildTotalsJoin: string,
  withTotalCount = false
): string {
  return `SELECT
      ${summarySelectList()},${
        withTotalCount
          ? `
      COUNT(*) OVER () AS _total_count,`
          : ''
      }
      cvs.variant_type AS _keyset_variant_type,
      cvs.genome_build AS _keyset_genome_build
    FROM ${qualifiedTable} cvs
    ${buildTotalsJoin}
    ${summaryWhereClause(whereParts)}
    ${orderBy}
    LIMIT $${limitParamIndex}
    OFFSET $${offsetParamIndex}`
}

/**
 * Export SQL: the same rows as the page, in the same order, without paging
 * columns. `limitOffsetSql` is `LIMIT $n OFFSET $m`, either part optional.
 */
export function buildSummaryExportSql(
  qualifiedTable: string,
  whereParts: string[],
  orderBy: string,
  _totalCases: number,
  buildTotalsJoin: string,
  limitOffsetSql: string,
  extraColumns = ''
): string {
  return `SELECT
      ${summarySelectList()}${
        extraColumns === ''
          ? ''
          : `,
      ${extraColumns}`
      }
    FROM ${qualifiedTable} cvs
    ${buildTotalsJoin}
    ${summaryWhereClause(whereParts)}
    ${orderBy}
    ${limitOffsetSql}`
}

export interface BuildSummaryResult {
  parts: SummaryQueryParts
  /** true → extension predicates were asked for without a schema to resolve them in. */
  unavailable: boolean
  unavailableReason?: string
}

/**
 * Sort key → direct `cvs` column. Aggregate sorts in the live builder
 * (e.g. `ORDER BY carrier_count`) become direct column sorts on `cvs`.
 * `cadd_phred` maps to the stored `cadd` column; `cohort_frequency` is the
 * read-time expression. Text sorts bytewise, as on SQLite.
 */
const SUMMARY_SORT_COLUMNS: Record<string, string> = {
  chr: 'cvs.chr',
  pos: 'cvs.pos',
  gene_symbol: 'cvs.gene_symbol COLLATE "C"',
  cdna: 'cvs.cdna COLLATE "C"',
  aa_change: 'cvs.aa_change COLLATE "C"',
  carrier_count: 'cvs.carrier_count',
  cohort_frequency: SUMMARY_FREQUENCY_SQL,
  het_count: 'cvs.het_count',
  hom_count: 'cvs.hom_count',
  consequence: 'cvs.consequence COLLATE "C"',
  func: 'cvs.func COLLATE "C"',
  clinvar: 'cvs.clinvar COLLATE "C"',
  gnomad_af: 'cvs.gnomad_af',
  cadd_phred: 'cvs.cadd',
  transcript: 'cvs.transcript COLLATE "C"',
  end_pos: 'cvs.end_pos',
  sv_type: 'cvs.sv_type COLLATE "C"',
  sv_length: 'cvs.sv_length',
  phenotype_score: 'phenotype_score' // resolved with the schema in buildSummaryQueryParts
}

/**
 * Column-filter key → stored `cvs` column expression, derived from the shared
 * cohort key list so both backends accept the same keys (#528). The counts are
 * stored columns here, so they map to plain columns rather than aggregate
 * expressions, and cohort_frequency to the read-time expression over them.
 */
const SUMMARY_COLUMN_FILTER_SQL: Record<string, string> = Object.fromEntries(
  Object.entries(COHORT_SUMMARY_FILTER_COLUMNS).map(([key, column]) => [
    key,
    key === 'cohort_frequency' ? SUMMARY_FREQUENCY_SQL : `cvs.${column}`
  ])
)

const NUMERIC_COLUMN_FILTERS = new Set<string>([
  'pos',
  'gnomad_af',
  'cadd_phred',
  'carrier_count',
  'cohort_frequency',
  'het_count',
  'hom_count',
  'end_pos',
  'sv_length',
  PHENOTYPE_SCORE_KEY
])

/** Extension-table column keys (sv.*, cnv.*, str.*) from the variant registry. */
const EXTENSION_COLUMN_KEYS = new Set<string>(
  Object.keys(POSTGRES_VARIANT_COLUMN_DEFINITIONS).filter((key) => key.includes('.'))
)

type ExtensionPrefix = 'sv' | 'cnv' | 'str'

/** Extension table, the alias its column SQL uses, and the variant type it belongs to. */
const EXTENSION_TABLES: Record<ExtensionPrefix, { table: string; alias: string }> = {
  sv: { table: 'variant_sv', alias: 'sv' },
  cnv: { table: 'variant_cnv', alias: 'cnv' },
  str: { table: 'variant_str', alias: 'str_ext' }
}

/** The extension column filters of a request, grouped by extension table. */
function extensionFilters(
  params: CohortSearchParams
): Map<ExtensionPrefix, Array<{ column: string; filter: ColumnFilter }>> {
  const byType = new Map<ExtensionPrefix, Array<{ column: string; filter: ColumnFilter }>>()
  for (const [column, filter] of Object.entries(params.column_filters ?? {})) {
    if (filter === undefined || !EXTENSION_COLUMN_KEYS.has(column)) continue
    const prefix = column.slice(0, column.indexOf('.')) as ExtensionPrefix
    byType.set(prefix, [...(byType.get(prefix) ?? []), { column, filter }])
  }
  return byType
}

/**
 * Extension column filters as conditions on the carrier row `cv`: per
 * extension table, its row passes every filter. Range filters exclude rows
 * without a value unless the filter asks for them. A blank filter adds nothing,
 * and its table does not count as filtered either.
 */
function extensionCarrierConditions(
  params: CohortSearchParams,
  tbl: (table: string) => string,
  addParam: (value: unknown) => string
): { types: ExtensionPrefix[]; conditions: string[] } {
  const conditions: string[] = []
  const types: ExtensionPrefix[] = []
  for (const [prefix, filters] of extensionFilters(params)) {
    const { table, alias } = EXTENSION_TABLES[prefix]
    const inner = filters
      .map(({ column, filter }) => {
        const definition = POSTGRES_VARIANT_COLUMN_DEFINITIONS[column]
        return buildColumnFilterCondition(
          column,
          definition.sql,
          { ...filter, includeEmpty: filter.includeEmpty ?? false },
          addParam,
          definition.kind === 'numeric'
        )
      })
      .filter((condition) => condition !== '')
    if (inner.length === 0) continue
    conditions.push(`EXISTS (
          SELECT 1 FROM ${tbl(table)} ${alias}
          WHERE ${alias}.variant_id = ${CARRIER_ROW}.id AND ${inner.join(' AND ')}
        )`)
    types.push(prefix)
  }
  return { types, conditions }
}

function emptyParts(): SummaryQueryParts {
  return {
    joins: '',
    whereParts: [],
    orderBy: '',
    values: [],
    keyset: false,
    needsBuildTotals: false,
    carriers: { fromCarriers: false, matches: null }
  }
}

/** Where a severity filter looks on a summary row. */
function summarySeverity(
  key: SeverityKey,
  addParam: (value: unknown) => string
): SeverityFilterTarget {
  return {
    column: `cvs.${key}`,
    rank: `cvs.${SEVERITY_RANK_COLUMN[key]}`,
    bind: (value) => addParam(value)
  }
}

function buildColumnFilterCondition(
  column: string,
  expression: string,
  filter: ColumnFilter,
  addParam: (value: unknown) => string,
  isNumeric = NUMERIC_COLUMN_FILTERS.has(column)
): string {
  const severity = isSeverityKey(column)
    ? severityFilterOperands(filter.operator, filter.value)
    : null
  if (isSeverityKey(column) && severity !== null) {
    const target = summarySeverity(column, addParam)
    return severityFilterSql(column, severity.values, target, severity.negate) ?? ''
  }
  return (
    translateBareColumnFilter(expression, filter, {
      dialect: 'postgres',
      numericColumn: isNumeric,
      bind: addParam
    }) ?? ''
  )
}

/** One search term; the PostgreSQL twin of SQLite's cohort `emitTerm`. */
function summaryTermSql(term: string, addParam: (value: unknown) => string): string {
  const genomicMatch = term.match(/^(?:chr)?(\d{1,2}|X|Y|MT?):(\d+)$/i)
  if (genomicMatch !== null) {
    // Every stored spelling of the typed contig, whatever the build (#492).
    const names = contigQueryNames(genomicMatch[1]).map(addParam).join(', ')
    return `(cvs.chr IN (${names}) AND cvs.pos = ${addParam(Number(genomicMatch[2]))})`
  }
  if (HGVS_TOKEN.test(term)) return hgvsSearchSql('cvs', term, addParam)
  // ASCII without a space: one comparison of all columns takes half the time of
  // five. It folds ASCII only, like SQLite. Anything else could match across the
  // line break between two columns, or needs the case rules of the database.
  if (/^[!-~]+$/.test(term)) {
    const columns = COHORT_SEARCH_COLUMNS.map((column) => `COALESCE(cvs.${column}, '')`)
    const pattern = addParam(cohortTermPattern(term).toLowerCase())
    return `(lower((${columns.join(` || E'\\n' || `)}) COLLATE "C") LIKE ${pattern})`
  }
  const pattern = addParam(cohortTermPattern(term))
  const like = COHORT_SEARCH_COLUMNS.map((column) => `cvs.${column} ILIKE ${pattern} ESCAPE '\\'`)
  return `(${like.join(' OR ')})`
}

/**
 * Conditions on what one carrier has (cohort-carrier-filter-sql.ts), after all
 * others: the compound-het modes repeat those, with the same placeholders.
 */
function addCarrierConditions(
  params: CohortSearchParams,
  schema: string | undefined,
  { whereParts, needsBuildTotals }: Pick<SummaryQueryParts, 'whereParts' | 'needsBuildTotals'>,
  addParam: (value: unknown) => string,
  lookup: CarrierLookup,
  compoundHet: CohortCarrierSqlContext['compoundHet']
): SummaryQueryParts['carriers'] {
  const table = (name: string): string =>
    schema === undefined ? name : `"${schema.replace(/"/g, '""')}"."${name}"`
  const { types, conditions } = extensionCarrierConditions(params, table, addParam)
  conditions.push(
    ...carrierInfoConditions(params.column_filters, CARRIER_ROW, 'postgres', addParam)
  )
  if (types.length === 1) whereParts.push(`cvs.variant_type = '${types[0]}'`)

  const summaryConditions = [...whereParts]
  const found = cohortCarrierWhere(
    params,
    {
      dialect: 'postgres',
      table,
      bind: addParam,
      rowConditions: () => conditions,
      summaryRows: () => ({
        from: `${table('cohort_variant_summary')} cvs ${needsBuildTotals ? summaryBuildTotalsJoin(table) : ''}`,
        conditions: summaryConditions
      }),
      compoundHet
    },
    lookup,
    summaryConditions.length > 0
  )
  whereParts.push(...found.conditions)
  return found
}

export function buildSummaryQueryParts(
  params: CohortSearchParams,
  totalCases: number,
  schema?: string,
  lookup: CarrierLookup = 'summary',
  compoundHet?: CohortCarrierSqlContext['compoundHet']
): BuildSummaryResult {
  void totalCases // The frequency denominator is per genome build, joined in as `bt.total`.

  if (schema === undefined && extensionFilters(params).size > 0) {
    return { parts: emptyParts(), unavailable: true, unavailableReason: 'extension_predicate' }
  }

  const whereParts: string[] = []
  const values: unknown[] = []
  let needsBuildTotals = false
  // The carriers' best stored phenotype score; the probe needs the schema's tables.
  const phenotypeSql = (): string => {
    if (schema === undefined) throw new UnsupportedCohortColumnFilterError([PHENOTYPE_SCORE_KEY])
    return cohortPhenotypeScoreSql(
      'cvs',
      'postgres',
      (t) => `"${schema.replace(/"/g, '""')}"."${t}"`
    )
  }
  const addParam = (value: unknown): string => {
    values.push(value)
    return `$${values.length}`
  }

  if (params.search_term !== undefined && params.search_term.trim() !== '') {
    whereParts.push(
      booleanSearchSql(params.search_term.trim(), (term) => summaryTermSql(term, addParam))
    )
  }

  if (isNonEmptyArray(params.panel_intervals)) {
    // Pass-9 #7: mirror PostgresCohortRepository.buildQueryParts verbatim so
    // spanning SV/CNV variants overlap correctly.
    const expandedIntervals = intervalsForAllSpellings(params.panel_intervals)
    if (expandedIntervals.length > 500) {
      const chrs: string[] = []
      const starts: number[] = []
      const ends: number[] = []
      for (const interval of expandedIntervals) {
        chrs.push(interval.chr)
        starts.push(interval.start)
        ends.push(interval.end)
      }
      const chrParam = addParam(chrs)
      const startParam = addParam(starts)
      const endParam = addParam(ends)
      whereParts.push(
        `EXISTS (SELECT 1 FROM unnest(${chrParam}::text[], ${startParam}::bigint[], ${endParam}::bigint[]) AS pi(chr, start_pos, end_pos) WHERE cvs.chr = pi.chr AND cvs.pos <= pi.end_pos AND COALESCE(cvs.end_pos, cvs.pos) >= pi.start_pos)`
      )
    } else {
      const intervalParts = expandedIntervals.map(
        (interval) =>
          `(cvs.chr = ${addParam(interval.chr)} AND cvs.pos <= ${addParam(interval.end)} AND COALESCE(cvs.end_pos, cvs.pos) >= ${addParam(interval.start)})`
      )
      whereParts.push(`(${intervalParts.join(' OR ')})`)
    }
  }

  if (params.gene_symbol !== undefined && params.gene_symbol !== '') {
    whereParts.push(
      `cvs.gene_symbol ILIKE ${addParam(`%${escapeLikePattern(params.gene_symbol)}%`)} ESCAPE '\\'`
    )
  }

  // Impact and ClinVar match by normalised category (severity-filter.ts).
  if (isNonEmptyArray(params.consequences)) {
    whereParts.push(
      severityFilterSql(
        'consequence',
        params.consequences,
        summarySeverity('consequence', addParam)
      ) as string
    )
  }

  if (isNonEmptyArray(params.funcs)) {
    whereParts.push(
      funcTermFilterSql(params.funcs, {
        column: 'cvs.func',
        dialect: 'postgres',
        bind: addParam
      }) as string
    )
  }

  if (isNonEmptyArray(params.clinvars)) {
    whereParts.push(
      severityFilterSql('clinvar', params.clinvars, summarySeverity('clinvar', addParam)) as string
    )
  }

  // 0 keeps the variants gnomAD has not seen, as in the case view and on SQLite.
  if (params.gnomad_af_max !== undefined) {
    whereParts.push(`(cvs.gnomad_af IS NULL OR cvs.gnomad_af <= ${addParam(params.gnomad_af_max)})`)
  }

  if (params.cadd_min !== undefined) {
    whereParts.push(`(cvs.cadd IS NULL OR cvs.cadd >= ${addParam(params.cadd_min)})`)
  }

  if (params.genome_build !== undefined && params.genome_build !== '') {
    // Direct stored column — no `cases` join needed in the summary path.
    whereParts.push(`cvs.genome_build = ${addParam(params.genome_build)}`)
  }

  if (params.variant_type === 'snv') {
    whereParts.push("cvs.variant_type IN ('snv', 'indel')")
  } else if (params.variant_type !== undefined && params.variant_type !== '') {
    whereParts.push(`cvs.variant_type = ${addParam(params.variant_type)}`)
  }

  if (params.unreviewed_hot === true) {
    const pfx = schema !== undefined ? `"${schema.replace(/"/g, '""')}".` : ''
    whereParts.push(cohortUnreviewedHotClause('cvs', 'postgres', pfx))
  }

  // Per-column typed filters → stored cvs columns (aggregates become plain
  // columns; HAVING disappears).
  if (params.column_filters !== undefined) {
    for (const column of Object.keys(params.column_filters)) {
      const filter = params.column_filters[column]
      if (filter === undefined) continue
      if (EXTENSION_COLUMN_KEYS.has(column) || infoFieldKey(column) !== null) continue // carrier conditions below
      const expression =
        column === PHENOTYPE_SCORE_KEY ? phenotypeSql() : SUMMARY_COLUMN_FILTER_SQL[column]
      // Never drop a filter: an unknown key must fail, not widen the result.
      if (expression === undefined) throw new UnsupportedCohortColumnFilterError([column])
      const condition = buildColumnFilterCondition(column, expression, filter, addParam)
      if (condition === '') continue
      whereParts.push(condition)
      if (column === 'cohort_frequency') needsBuildTotals = true
    }
  }

  // Aggregate predicates (HAVING → WHERE over stored counts).
  // 0 means "no frequency filter" and rows without a frequency are kept — the
  // same contract as the case view and the SQLite cohort listing.
  if (params.max_internal_af !== undefined && params.max_internal_af > 0) {
    whereParts.push(
      `(${SUMMARY_FREQUENCY_SQL} IS NULL OR ${SUMMARY_FREQUENCY_SQL} <= ${addParam(params.max_internal_af)})`
    )
    needsBuildTotals = true
  }

  if (params.carrier_count_min !== undefined) {
    whereParts.push(`cvs.carrier_count >= ${addParam(params.carrier_count_min)}`)
  }
  if (params.carrier_count_max !== undefined && params.carrier_count_max >= 1) {
    whereParts.push(`cvs.carrier_count <= ${addParam(params.carrier_count_max)}::bigint`)
  }

  const carriers = addCarrierConditions(
    params,
    schema,
    { whereParts, needsBuildTotals },
    addParam,
    lookup,
    compoundHet
  )

  const sortKey =
    params.sort_by !== undefined && SUMMARY_SORT_COLUMNS[params.sort_by] !== undefined
      ? params.sort_by
      : 'carrier_count'
  const direction = params.sort_order === 'asc' ? 'asc' : 'desc'
  // Default carrier-count sort → all-ascending keyset order (idx_cvs_carrier_keyset).
  const keyset = isCohortKeysetSort(sortKey, direction)
  // One genome build and one type selection mean one denominator, so the
  // indexed carrier count orders the rows exactly as the frequency would.
  const sortColumn =
    sortKey === PHENOTYPE_SCORE_KEY
      ? phenotypeSql()
      : sortKey === 'cohort_frequency' &&
          singleFrequencyDenominator(params.genome_build, params.variant_type)
        ? 'cvs.carrier_count'
        : SUMMARY_SORT_COLUMNS[sortKey]
  const orderBy = keyset
    ? cohortKeysetOrderByClause('cvs', 'postgres')
    : cohortOrderByClause(sortKey, sortColumn, direction, 'cvs', 'postgres')

  return {
    parts: { joins: '', whereParts, orderBy, values, keyset, needsBuildTotals, carriers },
    unavailable: false
  }
}
