import type { FilterState } from '../../../../shared/types/filters'
import { hasAnnotationFilters, summarizeInternalFilters } from './activeFilters'
import { activeMaxGnomadAf, activeMinCadd } from './thresholds'

/** Whether a panel of the filter drawer (its `value`) has an active filter; both drawers. */
export function isFilterGroupActive(
  groupId: string,
  filters: FilterState,
  impactPresets: readonly string[]
): boolean {
  switch (groupId) {
    case 'search':
      return filters.searchQuery !== ''
    case 'gene':
      return filters.geneSymbol != null && filters.geneSymbol !== ''
    case 'panels':
      return filters.activePanelIds.length > 0
    case 'impact':
      return impactPresets.length > 0 || filters.consequences.length > 0
    case 'function':
      return filters.funcs.length > 0
    case 'clinvar':
      return filters.clinvars.length > 0
    case 'frequency':
      return activeMaxGnomadAf(filters.maxGnomadAf) !== null
    case 'internal-frequency':
      return summarizeInternalFilters(filters) !== ''
    case 'cadd':
      return activeMinCadd(filters.minCadd) !== null
    case 'tags':
      return filters.tagIds.length > 0
    case 'annotations':
      return hasAnnotationFilters(filters) || filters.unreviewedHotOnly === true
    case 'inheritance':
      return filters.inheritanceModes.length > 0
    default:
      return false
  }
}
