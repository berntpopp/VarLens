/** Settings of a gene burden analysis: back into the form, and in words. */
import type { BurdenSettings } from '../../../shared/types/association-api'
import type { ColumnFiltersParam } from '../../../shared/types/column-filters'
import type { FilterState } from '../../../shared/types/filters'
import { createFilterState } from '../../../shared/filters/filterDefaults'
import { describeColumnFilters } from '../../../shared/filters/column-filter-text'

export const PRIMARY_TESTS = [
  { label: "Fisher's exact", value: 'fisher' },
  { label: 'Logistic burden', value: 'logistic_burden' }
]
export const WEIGHT_SCHEMES = [
  { label: 'Uniform (equal)', value: 'uniform' },
  { label: 'Beta(MAF; 1, 25)', value: 'beta_maf' },
  { label: 'Beta(MAF) x CADD', value: 'beta_maf_cadd' }
]

/** The filters of an analysis as the form holds them; its gene list is a text of its own. */
export function burdenFilterState(filters: BurdenSettings['filters']): FilterState {
  return createFilterState({
    maxGnomadAf: filters.gnomad_af_max ?? null,
    minCadd: filters.cadd_min ?? null,
    consequences: filters.consequences ?? [],
    funcs: filters.funcs ?? [],
    clinvars: filters.clinvars ?? [],
    columnFilters: (filters.column_filters ?? {}) as FilterState['columnFilters']
  })
}

const LISTED = 10
function list(values: string[]): string {
  const more = values.length - LISTED
  return values.slice(0, LISTED).join(', ') + (more > 0 ? ` and ${more} more` : '')
}
const labelOf = (options: typeof PRIMARY_TESTS, value: string): string =>
  options.find((option) => option.value === value)?.label ?? value

/**
 * Every setting an analysis used, also what the form cannot show: deleted cases, ClinVar.
 * `caseNames` (by id) is null while the cases of the database are not known.
 */
export function describeBurdenSettings(
  config: BurdenSettings,
  caseNames: ReadonlyMap<number, string> | null
): string[] {
  const group = (name: string, ids: number[]): string => {
    const stored = ids.flatMap((id) => caseNames?.get(id) ?? [])
    const deleted = ids.filter((id) => caseNames?.has(id) === false).map((id) => `#${id}`)
    const notes = [
      ...(stored.length > 0 ? [list(stored)] : []),
      ...(deleted.length > 0 ? [`no longer in the database: ${list(deleted)}`] : [])
    ]
    const note = notes.length > 0 ? ` (${notes.join('; ')})` : ''
    return `${name}: ${ids.length} ${ids.length === 1 ? 'case' : 'cases'}${note}`
  }
  const { filters } = config
  const optional: Array<[string, string[] | undefined]> = [
    ['Covariates', config.covariates],
    ['Impact', filters.consequences],
    ['Consequences', filters.funcs],
    ['ClinVar', filters.clinvars],
    ['Genes', filters.gene_list]
  ]
  return [
    group('Group A', config.groupA_ids),
    group('Group B', config.groupB_ids),
    `Primary test: ${labelOf(PRIMARY_TESTS, config.primary_test)}`,
    `Weights: ${labelOf(WEIGHT_SCHEMES, config.weight_scheme)}`,
    ...(filters.gnomad_af_max !== undefined ? [`Max gnomAD AF: ${filters.gnomad_af_max}`] : []),
    ...(filters.cadd_min !== undefined ? [`Min CADD: ${filters.cadd_min}`] : []),
    ...optional.flatMap(([name, values = []]) =>
      values.length > 0 ? [`${name}: ${list(values)}`] : []
    ),
    ...describeColumnFilters(filters.column_filters).map(([column, text]) => `${column} ${text}`)
  ]
}

/** With the picked values of each filter in one order; a range keeps its two ends. */
function withSortedChoices(filters: ColumnFiltersParam = {}): ColumnFiltersParam {
  return Object.fromEntries(
    Object.entries(filters).map(([key, filter]) => {
      if (filter.operator !== 'in' || !Array.isArray(filter.value)) return [key, filter]
      return [key, { ...filter, value: filter.value.map(String).sort() }]
    })
  )
}

/** Whether two analyses would test the same: the order of the choices does not matter. */
export function isSameBurdenSettings(a: BurdenSettings, b: BurdenSettings): boolean {
  const key = ({ filters, ...config }: BurdenSettings): string =>
    JSON.stringify([
      [...config.groupA_ids].sort(),
      [...config.groupB_ids].sort(),
      config.primary_test,
      config.weight_scheme,
      [...config.covariates].sort(),
      filters.gnomad_af_max ?? null,
      filters.cadd_min ?? null,
      ...[filters.consequences, filters.funcs, filters.clinvars, filters.gene_list].map(
        (values = []) => [...values].sort()
      ),
      describeColumnFilters(withSortedChoices(filters.column_filters)).sort()
    ])
  return key(a) === key(b)
}
