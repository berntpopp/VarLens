/**
 * The "Active Filters" section of the export info sheet, for the case and the
 * cohort export on desktop and web. A reader of the file has only this section
 * to tell why rows are missing, so it must name every filter that restricts
 * the rows.
 *
 * Each label table is keyed by *every* field of the filter type: adding a
 * filter without deciding how the sheet names it fails typecheck.
 */
import { findColumn } from '../dsl/column-registry'
import { MAX_CELL_CHARS, SHORTENED_CELL_MARK } from './xlsx-stream'
import type { CohortCaseFilterParams, CohortSearchParams } from '../types/cohort'
import type { ColumnFilter, ColumnFiltersParam } from '../types/column-filters'
import type { VariantFilter } from '../types/database'

type SummaryValue = string | number
export type SummaryRow = SummaryValue[]

export interface FilterLabel<Filters, Key extends keyof Filters> {
  label: string
  /** Cell text for a set value; null when the value does not restrict the rows. */
  format?: (value: NonNullable<Filters[Key]>, filters: Filters) => SummaryValue | null
}

/** Not a row filter (paging, sorting, internals) or written by another entry. */
const NOT_LISTED = null

export type FilterLabels<Filters> = {
  readonly [Key in keyof Filters]-?: FilterLabel<Filters, Key> | typeof NOT_LISTED
}

export type CaseExportFilters = Partial<VariantFilter>

const PANEL_IDS = 'Active Panel IDs'
const PANEL_PADDING = 'Panel Padding (bp)'

type PanelFilters = Pick<CohortSearchParams, 'active_panel_ids' | 'panel_intervals'>

const hasPanel = (f: PanelFilters): boolean => (f.active_panel_ids?.length ?? 0) > 0

/** Regions resolved from a panel are already named by the panel ids. */
const formatRegions = (
  regions: NonNullable<PanelFilters['panel_intervals']>,
  f: PanelFilters
): string | null => (hasPanel(f) || regions.length === 0 ? null : `${regions.length} region(s)`)

/**
 * For filters where 0 restricts nothing: carrier frequency and least carrier
 * count. Not for gnomAD, where 0 keeps only variants gnomAD has not seen.
 */
const positive = (value: number): number | null => (value > 0 ? value : null)

const formatPercent = (value: number): string | null =>
  value > 0 ? `${Number((value * 100).toPrecision(6))}%` : null

/** The tag, annotation and inheritance filters: both views have the same ones. */
type CaseLevelFilters = CohortCaseFilterParams

const hasInheritance = (f: CaseLevelFilters): boolean => (f.inheritance_modes?.length ?? 0) > 0

/** De novo thresholds only apply while the de novo mode is selected. */
const whenDeNovo = (value: number, f: CaseLevelFilters): number | null =>
  f.inheritance_modes?.includes('de_novo') === true ? value : null

const usesAnnotationScope = (f: CaseLevelFilters): boolean =>
  f.starred_only === true || f.has_comment === true || (f.acmg_classifications?.length ?? 0) > 0

const caseLevelLabels = (
  scopes: Record<'case' | 'all', string>
): FilterLabels<CaseLevelFilters> => ({
  inheritance_modes: { label: 'Inheritance Modes' },
  analysis_group_id: {
    label: 'Analysis Group ID',
    format: (id, f) => (hasInheritance(f) ? id : null)
  },
  consider_phasing: {
    label: 'Consider Phasing',
    format: (on, f) => (on && hasInheritance(f) ? 'Yes' : null)
  },
  de_novo_min_gq: { label: 'De Novo Min GQ', format: whenDeNovo },
  de_novo_min_dp: { label: 'De Novo Min DP', format: whenDeNovo },
  de_novo_min_ab: { label: 'De Novo Min Allele Balance', format: whenDeNovo },
  de_novo_max_parent_ab: { label: 'De Novo Max Parent Allele Balance', format: whenDeNovo },
  acmg_classifications: { label: 'ACMG Classifications' },
  tag_ids: { label: 'Tag IDs' },
  starred_only: { label: 'Starred Only' },
  has_comment: { label: 'Has Comment' },
  annotation_scope: {
    label: 'Star / Comment / ACMG Scope',
    format: (scope, f) => (usesAnnotationScope(f) ? scopes[scope] : null)
  }
})

const CASE_FILTER_LABELS: FilterLabels<CaseExportFilters> = {
  case_id: NOT_LISTED, // the sheet names the case itself
  variant_type: { label: 'Variant Type' },
  exact_variant_type: { label: 'Exact Variant Type' },
  gene_symbol: { label: 'Gene' },
  consequence: {
    label: 'Impact Level',
    format: (level, f) => ((f.consequences?.length ?? 0) > 0 || level === '' ? null : level)
  },
  consequences: { label: 'Impact Levels' },
  funcs: { label: 'Consequences' },
  clinvars: { label: 'ClinVar' },
  gnomad_af_max: { label: 'Max gnomAD AF' },
  max_internal_af: { label: 'Max Internal AF', format: positive },
  carrier_count_max: { label: 'Max Carrier Cases' },
  cadd_min: { label: 'Min CADD' },
  ...caseLevelLabels({ case: 'This case only', all: 'This case or global' }),
  active_panel_ids: { label: PANEL_IDS },
  panel_padding_bp: { label: PANEL_PADDING, format: (bp, f) => (hasPanel(f) ? bp : null) },
  panel_intervals: { label: 'Regions', format: formatRegions },
  search_query: { label: 'Search Query' },
  chr: { label: 'Chromosome' },
  pos: { label: 'Position' },
  ref: { label: 'Reference Allele' },
  alt: { label: 'Alternate Allele' },
  column_filters: NOT_LISTED // one row per column, see columnFilterRows
}

const COHORT_FILTER_LABELS: FilterLabels<CohortSearchParams> = {
  genome_build: { label: 'Genome Build' },
  variant_type: { label: 'Variant Type' },
  search_term: { label: 'Search Term' },
  gene_symbol: { label: 'Gene' },
  consequences: { label: 'Impact Levels' },
  funcs: { label: 'Consequences' },
  clinvars: { label: 'ClinVar' },
  gnomad_af_max: { label: 'Max gnomAD AF' },
  cadd_min: { label: 'Min CADD' },
  max_internal_af: { label: 'Max Internal Frequency', format: formatPercent },
  carrier_count_min: { label: 'Min Carrier Count', format: positive },
  carrier_count_max: { label: 'Max Carrier Cases' },
  active_panel_ids: { label: PANEL_IDS },
  panel_padding_bp: { label: PANEL_PADDING, format: (bp, f) => (hasPanel(f) ? bp : null) },
  panel_intervals: { label: 'Regions', format: formatRegions },
  ...caseLevelLabels({ case: 'Own annotation of a carrier', all: 'A carrier or global' }),
  unreviewed_hot: { label: 'Unreviewed High-Impact / ClinVar P/LP Only' },
  column_filters: NOT_LISTED, // one row per column, see columnFilterRows
  sort_by: NOT_LISTED,
  sort_order: NOT_LISTED,
  limit: NOT_LISTED,
  offset: NOT_LISTED,
  cursor: NOT_LISTED,
  _count_needed: NOT_LISTED
}

function defaultFormat(value: unknown): SummaryValue | null {
  if (typeof value === 'number') return value
  if (typeof value === 'string') return value === '' ? null : value
  if (typeof value === 'boolean') return value ? 'Yes' : null
  if (Array.isArray(value)) return value.length > 0 ? value.join(', ') : null
  return null
}

function describeColumnFilter(key: string, filter: ColumnFilter): string | null {
  const { operator, value } = filter
  if (operator === 'is_null') return 'has no value'
  if (operator === 'not_null') return 'has a value'
  if (operator === 'in') {
    if (!Array.isArray(value)) return `= ${value}`
    return value.length > 0 ? `one of ${value.join(', ')}` : null
  }
  if (operator === 'like') return String(value).trim() === '' ? null : `contains ${value}`
  if (operator === '=' || operator === '!=') return `${operator} ${value}`
  const range =
    operator === 'between' && Array.isArray(value)
      ? `between ${value[0]} and ${value[1]}`
      : `${operator} ${value}`
  // The query builders keep rows without a value in a range on a base column
  // and drop them on an extension or INFO column, unless the filter says so.
  const keepsEmpty = filter.includeEmpty ?? !key.includes('.')
  return keepsEmpty ? `${range} (or no value)` : range
}

function columnFilterRows(filters: ColumnFiltersParam | null | undefined): SummaryRow[] {
  const rows: SummaryRow[] = []
  for (const [key, filter] of Object.entries(filters ?? {})) {
    const text = describeColumnFilter(key, filter)
    if (text !== null) rows.push([`Column: ${findColumn(key, 'cohort')?.label ?? key}`, text])
  }
  return rows
}

function filterRows<Filters extends { column_filters?: ColumnFiltersParam }>(
  labels: FilterLabels<Filters>,
  filters: Filters
): SummaryRow[] {
  const rows: SummaryRow[] = []
  for (const key of Object.keys(labels) as Array<keyof Filters>) {
    const entry = labels[key]
    const value = filters[key]
    if (entry === NOT_LISTED || value === undefined || value === null) continue
    const text =
      entry.format !== undefined
        ? entry.format(value as NonNullable<typeof value>, filters)
        : defaultFormat(value)
    if (text !== null) rows.push([entry.label, text])
  }
  return [...rows, ...columnFilterRows(filters.column_filters)]
}

const activeFilterSection = (rows: SummaryRow[]): SummaryRow[] => [
  [''],
  ['Active Filters'],
  ...(rows.length > 0 ? rows : [['None']])
]

/** One row per active filter of a case export. */
export function caseFilterRows(filters: CaseExportFilters): SummaryRow[] {
  return filterRows(CASE_FILTER_LABELS, filters)
}

/** One row per active filter of a cohort export. */
export function cohortFilterRows(params: CohortSearchParams): SummaryRow[] {
  return filterRows(COHORT_FILTER_LABELS, params)
}

export interface ExportedRowCounts {
  rowCount: number
  /** Rows matching the filters, when counted; more than `rowCount` means the file is cut. */
  totalCount?: number
  truncated: boolean
  /** Cells holding only the beginning of their text (Excel's cell limit). */
  shortenedCells?: number
}

/** Info-sheet rows of an export cut at the Excel row cap; none for a complete file. */
export function truncationRows({
  rowCount,
  totalCount,
  truncated
}: ExportedRowCounts): SummaryRow[] {
  if (!truncated) return []
  const rows = `${rowCount.toLocaleString('en-US')}${
    totalCount !== undefined ? ` of ${totalCount.toLocaleString('en-US')}` : ''
  }`
  return [
    [
      'Truncated',
      `This file holds only the first ${rows} matching variants (Excel row limit). ` +
        'Narrow the filters, or export CSV where available, to get all rows.'
    ]
  ]
}

/** Info-sheet row for cells cut at Excel's cell limit; none when every text is whole. */
export function shortenedCellRows({ shortenedCells = 0 }: ExportedRowCounts): SummaryRow[] {
  if (shortenedCells === 0) return []
  return [
    [
      'Shortened Cells',
      `${shortenedCells.toLocaleString('en-US')} cell(s), for example long alleles, hold only the ` +
        `beginning of their text (Excel limit: ${MAX_CELL_CHARS.toLocaleString('en-US')} characters). ` +
        `They start with "${SHORTENED_CELL_MARK}". Export CSV, where available, for the full text.`
    ]
  ]
}

/** Info sheet of a case export. */
export function caseExportInfoRows(
  caseName: string,
  filters: CaseExportFilters,
  counts: ExportedRowCounts
): SummaryRow[] {
  return [
    ['Export Information'],
    ...truncationRows(counts),
    ...shortenedCellRows(counts),
    ['Case Name', caseName],
    ['Total Variants', counts.rowCount],
    ['Export Date', new Date().toISOString()],
    ...activeFilterSection(caseFilterRows(filters))
  ]
}

/** Info sheet of a cohort export. */
export function cohortExportInfoRows(
  params: CohortSearchParams,
  counts: ExportedRowCounts,
  totalCases?: number
): SummaryRow[] {
  return [
    ['Cohort Export Information'],
    ...truncationRows(counts),
    ...shortenedCellRows(counts),
    ...(totalCases !== undefined ? [['Total Cases in Cohort', totalCases]] : []),
    ['Unique Variants Exported', counts.rowCount],
    ['Export Date', new Date().toISOString()],
    ...activeFilterSection(cohortFilterRows(params))
  ]
}
