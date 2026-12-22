/**
 * Clearing single filters.
 *
 * Every chip id names the state fields behind it; the cleared values always
 * come from createFilterState(), so a new default is picked up by itself.
 * "Clear all" is `Object.assign(filters.value, createFilterState())`.
 */

import type { FilterState } from '../../../../shared/types/filters'
import { createFilterState } from '../../../../shared/filters/filterDefaults'

const FILTER_FIELDS = {
  search: ['searchQuery'],
  gene: ['geneSymbol'],
  impact: ['consequences'],
  funcs: ['funcs'],
  clinvars: ['clinvars'],
  frequency: ['maxGnomadAf'],
  cadd: ['minCadd'],
  carriers: ['minCarriers'],
  starred: ['starredOnly'],
  comments: ['hasCommentOnly'],
  unreviewedHot: ['unreviewedHotOnly'],
  acmg: ['acmgClassifications'],
  tags: ['tagIds'],
  annotationScope: ['annotationScope'],
  panels: ['activePanelIds', 'panelPaddingBp'],
  'internal-frequency': ['maxInternalAf'],
  'max-carriers': ['maxCarriers'],
  inheritance: [
    'inheritanceModes',
    'analysisGroupId',
    'considerPhasing',
    'deNovoMinGq',
    'deNovoMinDp',
    'deNovoMinAb',
    'deNovoMaxParentAb'
  ]
} as const satisfies Record<string, readonly (keyof FilterState)[]>

/** Valid filter IDs for clearing */
export type FilterId = keyof typeof FILTER_FIELDS

/**
 * The state fields of one filter, reset to their defaults (fresh arrays).
 * An unknown id clears nothing.
 *
 * @example
 * ```typescript
 * Object.assign(filters.value, clearFilter(id))
 * ```
 */
export function clearFilter(filterId: FilterId): Partial<FilterState> {
  const defaults = createFilterState()
  const fields: readonly (keyof FilterState)[] = FILTER_FIELDS[filterId] ?? []
  return Object.fromEntries(fields.map((field) => [field, defaults[field]]))
}
