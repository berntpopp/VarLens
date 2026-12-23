/**
 * Composable for filter state management (cohort view)
 *
 * Uses provide/inject pattern: a parent component creates filters with
 * createFilters() and provides them, child components consume via useFilters().
 *
 * Provides:
 * - Core filter state (gene, consequences, funcs, clinvars, numeric filters)
 * - The selected impact chips (HIGH/MOD/LOW)
 * - hasActiveFilters computed for UI feedback
 * - activeFiltersList for chip-based filter summary
 * - clearAllFilters and clearFilter methods
 * - reset() for database context changes
 * - getIpcParams() for IPC-safe parameter generation
 */

import { ref, computed, inject } from 'vue'
import type { Ref, ComputedRef, InjectionKey } from 'vue'
import { createViewFilterState } from '../../../shared/filters/filterDefaults'
import { resetFilterState } from '../utils/filters/filterReset'
import {
  clearFilter as clearFilterUtil,
  buildActiveFiltersList,
  buildCohortFilterParams,
  type FilterId,
  type FilterNames,
  type ActiveFilter
} from '../utils/filters'

/**
 * NULL Handling Policy (ANTI-10)
 *
 * Numeric filters (gnomAD AF, CADD, cohort frequency) use NULL-inclusive semantics:
 * - NULL values in database PASS numeric filter conditions
 * - This prevents excluding novel/unannotated variants that lack external data
 *
 * Example: minCadd=20 matches variants where cadd >= 20 OR cadd IS NULL
 * Rationale: A variant without CADD annotation isn't necessarily benign
 *
 * This policy was established in Phase 26 (BUG-01, BUG-02) for consistency
 * between mock API and production database queries.
 */

// Use shared FilterState — single source of truth (DRY-06)
import type { FilterState } from '../../../shared/types/filters'
import type { CohortSearchParams } from '../../../shared/types/cohort'
export type { FilterState }

/**
 * Return type for useFilters composable
 */
export interface UseFiltersReturn {
  // Core filter state
  filters: Ref<FilterState>
  searchTerm: Ref<string>

  // Preset selections
  selectedImpactPresets: Ref<string[]>

  // Computed
  hasActiveFilters: ComputedRef<boolean>
  activeFiltersList: ComputedRef<ActiveFilter[]>

  // Actions
  clearAllFilters: () => void
  clearFilter: (filterId: string) => void
  reset: () => void
  getIpcParams: () => CohortSearchParams
}

/**
 * Injection key for filter state
 */
export const FiltersKey: InjectionKey<UseFiltersReturn> = Symbol('filters')

/**
 * Factory function that creates a new filter state instance.
 *
 * Call this in a parent component and provide it via FiltersKey.
 * Child components then consume via useFilters().
 *
 * @param names - Names of the tags and families, for the filter chips
 * @returns Object with filter state refs and management methods
 *
 * @example
 * ```typescript
 * // In parent component
 * import { provide } from 'vue'
 * import { FiltersKey, createFilters } from '../composables/useFilters'
 *
 * const filters = createFilters()
 * provide(FiltersKey, filters)
 * ```
 */
export function createFilters(names: FilterNames = {}): UseFiltersReturn {
  // Core filter state
  const filters = ref<FilterState>(createViewFilterState('cohort'))
  const searchTerm = ref('')

  // Preset selections
  const selectedImpactPresets = ref<string[]>([])

  /**
   * Clear all filters and reset to initial state
   */
  function clearAllFilters(): void {
    searchTerm.value = ''
    resetFilterState(filters, 'cohort')
    selectedImpactPresets.value = []
  }

  /**
   * Clear a specific filter by ID
   */
  function clearFilter(filterId: string): void {
    const partialUpdate = clearFilterUtil(filterId as FilterId, 'cohort')

    // Handle searchQuery -> searchTerm mapping
    if ('searchQuery' in partialUpdate) {
      searchTerm.value = partialUpdate.searchQuery as string
      delete partialUpdate.searchQuery
    }

    Object.assign(filters.value, partialUpdate)

    if (filterId === 'impact') selectedImpactPresets.value = []
  }

  // Computed: active filters list for chip display
  const activeFiltersList = computed<ActiveFilter[]>(() => {
    const stateWithSearch = {
      ...filters.value,
      searchQuery: searchTerm.value
    }
    return buildActiveFiltersList(stateWithSearch, selectedImpactPresets.value, {}, names)
  })

  // Computed: has active filters
  const hasActiveFilters = computed(() => activeFiltersList.value.length > 0)

  /**
   * Build IPC-safe filter parameters
   */
  function getIpcParams(): CohortSearchParams {
    const stateWithSearch = {
      ...filters.value,
      searchQuery: searchTerm.value
    }
    return buildCohortFilterParams(stateWithSearch, selectedImpactPresets.value)
  }

  /**
   * Reset all state (alias for clearAllFilters, for database context changes)
   */
  function reset(): void {
    clearAllFilters()
  }

  return {
    filters,
    searchTerm,
    selectedImpactPresets,
    hasActiveFilters,
    activeFiltersList,
    clearAllFilters,
    clearFilter,
    reset,
    getIpcParams
  }
}

/**
 * Consume filter state from a parent provider.
 *
 * Must be called inside a component that has a parent providing FiltersKey.
 *
 * @returns Object with filter state refs and management methods
 * @throws Error if called without a provider
 */
export function useFilters(): UseFiltersReturn {
  const filters = inject(FiltersKey)
  if (!filters) {
    throw new Error(
      'useFilters() called without provider. Wrap in a component that provides FiltersKey.'
    )
  }
  return filters
}
