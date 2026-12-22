/**
 * Type definition for the filter state shared between CohortFilterBar and CohortFilterDrawer
 * via Vue provide/inject. This mirrors the case-view filterDrawerTypes.ts pattern but
 * adapted for cohort-specific filters (cohort frequency, no tags).
 */

import type { Ref, ComputedRef } from 'vue'
import type { FilterPreset } from '../../../../shared/types/filter-presets'
import type { Suggestion } from '../../dsl/autocomplete'
import type { DslParseError } from '../../dsl/types'
import type { FilterState } from '../../../../shared/types/filters'
import type {
  ColumnFilter,
  ColumnFilterMeta,
  ColumnFiltersParam
} from '../../../../shared/types/column-filters'

/**
 * Active filter representation for chip display
 */
export interface CohortActiveFilter {
  id: string
  label: string
  value: string
}

/**
 * Shape of the object provided by CohortFilterBar under the 'cohortFilterDrawerState' key.
 * CohortFilterDrawer injects this to access the same reactive filter state.
 */
export interface CohortFilterDrawerState {
  // Reactive filter state
  filters: Ref<FilterState>
  searchTerm: Ref<string>

  // Preset selections
  selectedImpactPresets: Ref<string[]>

  // Gene autocomplete
  geneSymbolSuggestions: Ref<string[]>
  loadingGeneSuggestions: Ref<boolean>

  /** Stored values per column, to offer what the option groups lack */
  columnMeta: Ref<ColumnFilterMeta[]>

  // Computed
  hasActiveFilters: ComputedRef<boolean>
  activeFilterCount: ComputedRef<number>
  activeFiltersList: ComputedRef<CohortActiveFilter[]>

  // Methods
  isFilterGroupActive: (groupId: string) => boolean
  clearAllFilters: () => void
  clearFilter: (id: string) => void
  searchGeneSymbols: (query: string) => void

  // Preset store (optional)
  visiblePresets?: ComputedRef<FilterPreset[]>
  isPresetActive?: (id: number) => boolean
  onPresetToggle?: (id: number) => void
  onPresetSave?: () => void
  onPresetManage?: () => void
  hasActiveFiltersForSave?: ComputedRef<boolean>

  // DSL search state
  dslInput?: Ref<string>
  dslSuggestions?: Ref<Suggestion[]>
  isDslMode?: ComputedRef<boolean>
  dslErrors?: ComputedRef<DslParseError[]>
  isDraftPending?: ComputedRef<boolean>
  onDslApply?: () => void
  onDslClear?: () => void
  onDslSuggestionSelect?: (suggestion: Suggestion) => void
  dslColumnFilters?: Ref<Record<string, ColumnFilter>>

  // Extension column filters (Task 12) — cohort scope uses all cases
  columnFilters: Ref<ColumnFiltersParam>
  cohortCaseIds: Ref<number[]>
  onColumnFiltersUpdate: (value: ColumnFiltersParam) => void
  onClearTypeFilter: (typeKey: string) => void
}
