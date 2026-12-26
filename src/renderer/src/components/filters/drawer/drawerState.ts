import { inject, type ComputedRef, type InjectionKey, type Ref } from 'vue'
import type { ActiveFilter, FilterState } from '../../../../../shared/types/filters'
import type {
  ColumnFilterMeta,
  ColumnFiltersParam
} from '../../../../../shared/types/column-filters'
import type { FilterPreset } from '../../../../../shared/types/filter-presets'
import type { Suggestion } from '../../../dsl/autocomplete'
import type { DslParseError } from '../../../dsl/types'

/**
 * What the sections shared by the case and the cohort filter drawer need.
 * FilterDrawerState and CohortFilterDrawerState extend it, so a section works
 * in both drawers without knowing which one it is in.
 */
export interface FilterDrawerBaseState {
  filters: Ref<FilterState>
  /** The text search as shown next to the collapsed Search panel */
  searchText: Readonly<Ref<string>>
  selectedImpactPresets: Ref<string[]>

  /** Stored values per column, to offer what the option groups lack */
  columnMeta: Readonly<Ref<ColumnFilterMeta[]>>

  // Gene autocomplete
  geneSymbolSuggestions: Ref<string[]>
  loadingSuggestions: Ref<boolean>
  searchGeneSymbols: (query: string) => void | Promise<void>

  // Active filters
  hasActiveFilters: ComputedRef<boolean>
  activeFilterCount: ComputedRef<number>
  activeFiltersList: ComputedRef<ActiveFilter[]>
  isFilterGroupActive: (groupId: string) => boolean
  clearAllFilters: () => void
  clearFilter: (filterId: string) => void

  // Filter presets
  visiblePresets: ComputedRef<FilterPreset[]>
  isPresetActive: (id: number) => boolean
  onPresetToggle: (id: number) => void
  onPresetSave: () => void
  onPresetManage: () => void
  hasActiveFiltersForSave: ComputedRef<boolean>

  // Search bar with the filter language (DSL)
  dslInput: Ref<string>
  dslSuggestions: Ref<Suggestion[]>
  isDslMode: ComputedRef<boolean>
  dslErrors: ComputedRef<DslParseError[]>
  isDraftPending: ComputedRef<boolean>
  onDslApply: () => void
  onDslClear: () => void
  onDslSuggestionSelect: (suggestion: Suggestion) => void

  // SV / CNV / STR column filters
  onColumnFiltersUpdate: (value: ColumnFiltersParam) => void
  onClearTypeFilter: (typeKey: string) => void
}

export const FilterDrawerBaseKey: InjectionKey<FilterDrawerBaseState> = Symbol('filterDrawerBase')

/** State of the drawer a section is rendered in. */
export function useFilterDrawerBase(): FilterDrawerBaseState {
  const state = inject(FilterDrawerBaseKey)
  if (state === undefined)
    throw new Error('Filter drawer sections need a filter drawer around them')
  return state
}
