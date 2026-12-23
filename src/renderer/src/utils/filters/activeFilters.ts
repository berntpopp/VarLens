import { activeMaxCarriers, maxCarriersLabel } from './maxCarriers'
import { activeMaxGnomadAf, activeMaxInternalAf, activeMinCadd } from './thresholds'
/**
 * Active filters list computation
 *
 * Pure function for building active filters list for chip display.
 * Extracts duplicate logic from CohortTable.vue and FilterToolbar.vue.
 *
 * DRY-08: Eliminate duplicate activeFiltersList logic.
 */

import type { FilterState, ActiveFilter } from '../../../../shared/types/filters'
import type { ColumnFiltersParam } from '../../../../shared/types/column-filters'
import { INHERITANCE_MODE_META, isTrioMode } from '../../../../shared/types/inheritance'
import { CARRIER_FREQUENCY_COPY } from '../../config/uiCopyConfig'

/**
 * AF fraction as a percentage: two decimals when that is the exact value,
 * otherwise every digit, so the chip never shows another threshold than the
 * one applied.
 */
export function formatAfPercent(af: number): string {
  const pct = Number((af * 100).toPrecision(12)) // drops binary noise (0.015000000000000001)
  const twoDecimals = pct.toFixed(2)
  return Number(twoDecimals) === pct ? twoDecimals : String(pct)
}

/** Collapsed summary of the carrier-frequency drawer panel (both drawers). */
export function summarizeInternalFilters(
  filters: Pick<FilterState, 'maxInternalAf' | 'maxCarriers'>
): string {
  const parts: string[] = []
  const maxInternalAf = activeMaxInternalAf(filters.maxInternalAf)
  if (maxInternalAf !== null) parts.push(`<= ${formatAfPercent(maxInternalAf)}%`)

  const maxCarriers = activeMaxCarriers(filters.maxCarriers)
  if (maxCarriers !== null) parts.push(maxCarriersLabel(maxCarriers))
  return parts.join(', ')
}

/** Collapsed summary of the gnomAD frequency panel; '' when the filter is off. */
export function summarizeGnomadAf(value: unknown): string {
  const af = activeMaxGnomadAf(value)
  return af === null ? '' : `<= ${formatAfPercent(af)}%`
}

/** Collapsed summary of the CADD panel; '' when the filter is off. */
export function summarizeCadd(value: unknown): string {
  const cadd = activeMinCadd(value)
  return cadd === null ? '' : `>= ${cadd}`
}

/** Human-readable labels for column filter keys */
const COLUMN_LABELS: Record<string, string> = {
  chr: 'Chr',
  pos: 'Position',
  gene_symbol: 'Gene',
  cdna: 'cDNA',
  aa_change: 'AA Change',
  // VEP terms: `consequence` holds the IMPACT level, `func` the SO consequence term
  consequence: 'Impact',
  func: 'Consequence',
  clinvar: 'ClinVar',
  gnomad_af: 'gnomAD AF',
  cadd_phred: 'CADD',
  cadd: 'CADD',
  transcript: 'Transcript',
  carrier_count: 'Carriers',
  cohort_frequency: CARRIER_FREQUENCY_COPY.chip,
  het_count: 'Het',
  hom_count: 'Hom',
  phenotype_score: 'Phenotype',
  ref: 'Ref',
  alt: 'Alt',
  internal_af: CARRIER_FREQUENCY_COPY.chip
}

/**
 * Format a column filter value for chip display.
 * - numeric: "CADD >= 20"
 * - categorical (in): "Consequence: 3 selected"
 * - text (like): "Gene ~ BRCA"
 */
function formatColumnFilterValue(
  operator: string,
  value: string | number | string[] | number[],
  includeEmpty?: boolean
): string {
  if (operator === 'between' && Array.isArray(value) && value.length === 2) {
    const range = `${value[0]}..${value[1]}`
    return includeEmpty === true ? `${range} or missing` : range
  }
  if (operator === 'in' && Array.isArray(value)) {
    return `${value.length} selected`
  }
  if (operator === 'like') {
    return `~ ${value}`
  }
  if (operator === 'is_null') return 'is empty'
  if (operator === 'not_null') return 'has a value'
  // Numeric operators: =, !=, <, >, <=, >= — say when missing values also pass
  return includeEmpty === true ? `${operator} ${value} or missing` : `${operator} ${value}`
}

/** The annotation filters, which the annotation scope applies to. */
export function hasAnnotationFilters(
  filters: Pick<FilterState, 'starredOnly' | 'hasCommentOnly' | 'acmgClassifications'>
): boolean {
  return filters.starredOnly || filters.hasCommentOnly || filters.acmgClassifications.length > 0
}

/** Names behind the ids in a filter, for its chips; undefined when not (or no longer) known. */
export interface FilterNames {
  tag?: (id: number) => string | undefined
  family?: (id: number) => string | undefined
}

/** The modes as the drawers of both views name them. */
export function inheritanceModesLabel(modes: readonly string[]): string {
  return modes
    .map((m) => INHERITANCE_MODE_META[m as keyof typeof INHERITANCE_MODE_META]?.abbr ?? m)
    .join(', ')
}

/** The family the segregation modes are judged in; '' when no such mode is selected. */
function familyLabel(filters: FilterState, names: FilterNames): string {
  if (!filters.inheritanceModes.some(isTrioMode)) return ''
  const id = filters.analysisGroupId
  if (id === null) return ' (any family)'
  return ` (${names.family?.(id) ?? `family ${id}`})`
}

/**
 * Build active filters list for the chips of the cohort view
 * Pure function - components wrap in computed() for reactivity
 *
 * @param filters - Current filter state
 * @param impactPresets - Selected impact preset names (optional)
 * @param columnFilters - Per-column typed filters (optional)
 * @param names - Names of the tags and families (optional; ids are shown without)
 * @returns Array of active filters for chip display
 *
 * @example
 * ```typescript
 * // In component:
 * const activeFiltersList = computed(() =>
 *   buildActiveFiltersList(filters.value, selectedImpactPresets.value, columnFiltersParam)
 * )
 * ```
 */
export function buildActiveFiltersList(
  filters: FilterState,
  impactPresets: string[] = [],
  columnFilters: ColumnFiltersParam = {},
  names: FilterNames = {}
): ActiveFilter[] {
  const list: ActiveFilter[] = []

  // Search/text filters
  if (filters.searchQuery !== '') {
    list.push({ id: 'search', label: 'Search', value: filters.searchQuery })
  }
  if (filters.geneSymbol !== '') {
    list.push({ id: 'gene', label: 'Gene', value: filters.geneSymbol })
  }

  // Impact - the preset chips and the consequences array filter together
  if (impactPresets.length > 0) {
    const impacts = [...new Set([...impactPresets, ...filters.consequences])]
    list.push({ id: 'impact', label: 'Impact', value: impacts.join(', ') })
  } else if (filters.consequences.length > 0) {
    list.push({ id: 'impact', label: 'Impact', value: `${filters.consequences.length} selected` })
  }

  // Array filters
  if (filters.funcs.length > 0) {
    list.push({ id: 'funcs', label: 'Consequence', value: `${filters.funcs.length} selected` })
  }
  if (filters.clinvars.length > 0) {
    list.push({ id: 'clinvars', label: 'ClinVar', value: `${filters.clinvars.length} selected` })
  }

  // Numeric filters - operator goes in value for cleaner chip display
  const gnomadAf = summarizeGnomadAf(filters.maxGnomadAf)
  if (gnomadAf !== '') {
    list.push({ id: 'frequency', label: 'AF', value: gnomadAf })
  }
  const maxInternalAf = activeMaxInternalAf(filters.maxInternalAf)
  if (maxInternalAf !== null) {
    const pct = formatAfPercent(maxInternalAf)
    list.push({
      id: 'internal-frequency',
      label: CARRIER_FREQUENCY_COPY.chip,
      value: `\u2264 ${pct}%`
    })
  }

  const maxCarriers = activeMaxCarriers(filters.maxCarriers)
  if (maxCarriers !== null) {
    list.push({ id: 'max-carriers', label: 'Seen in', value: maxCarriersLabel(maxCarriers) })
  }
  const minCadd = summarizeCadd(filters.minCadd)
  if (minCadd !== '') {
    list.push({ id: 'cadd', label: 'CADD', value: minCadd })
  }
  if (filters.minCarriers !== null && filters.minCarriers > 0) {
    list.push({ id: 'carriers', label: 'Carriers', value: `>= ${filters.minCarriers}` })
  }

  if (filters.tagIds.length > 0) {
    const tags = filters.tagIds.map((id) => names.tag?.(id) ?? `tag ${id}`)
    list.push({ id: 'tags', label: 'Tags', value: tags.join(', ') })
  }

  // Annotation filters
  if (filters.starredOnly) {
    list.push({ id: 'starred', label: 'Starred', value: 'only' })
  }
  if (filters.hasCommentOnly) {
    list.push({ id: 'comments', label: 'Comments', value: 'only' })
  }
  if (filters.unreviewedHotOnly === true) {
    list.push({ id: 'unreviewedHot', label: 'Alert', value: 'Unreviewed hot' })
  }
  if (filters.acmgClassifications.length > 0) {
    list.push({ id: 'acmg', label: 'ACMG', value: filters.acmgClassifications.join(', ') })
  }
  if (filters.annotationScope === 'case' && hasAnnotationFilters(filters)) {
    list.push({ id: 'annotationScope', label: 'Scope', value: "Carrier's own" })
  }

  // Inheritance modes
  if (filters.inheritanceModes.length > 0) {
    const value = inheritanceModesLabel(filters.inheritanceModes) + familyLabel(filters, names)
    list.push({ id: 'inheritance', label: 'Inheritance', value })
  }

  // Gene panels
  if (filters.activePanelIds.length > 0) {
    list.push({
      id: 'panels',
      label: 'Panels',
      value: `${filters.activePanelIds.length} panel(s)`
    })
  }

  // Per-column typed filters
  list.push(...buildColumnFilterChips(columnFilters))

  return list
}

/**
 * Build active filter chips for column filters only. `idPrefix` keeps chips
 * of different sources apart (`col:` table column filters, `dsl:` search bar).
 */
export function buildColumnFilterChips(
  columnFilters: ColumnFiltersParam = {},
  idPrefix = 'col'
): ActiveFilter[] {
  const list: ActiveFilter[] = []
  for (const [key, filter] of Object.entries(columnFilters)) {
    const label = COLUMN_LABELS[key] ?? key
    const displayValue = formatColumnFilterValue(filter.operator, filter.value, filter.includeEmpty)
    list.push({ id: `${idPrefix}:${key}`, label, value: displayValue })
  }
  return list
}
