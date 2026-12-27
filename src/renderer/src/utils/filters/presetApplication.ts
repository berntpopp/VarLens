/**
 * What a filter preset stores and what a stored one sets, in both FilterToolbar
 * (case view) and CohortFilterBar (cohort view). How presets and filters set by
 * hand act together: `presetRules.ts`.
 */

import type { FilterView } from '../../../../shared/filters/filterDefaults'
import type { FilterState } from '../../../../shared/types/filters'
import { isTrioMode } from '../../../../shared/types/inheritance'
import { hasAnnotationFilters } from './activeFilters'

/** Quality thresholds of the de novo filter; they mean nothing without it. */
export const DE_NOVO_FIELDS = [
  'deNovoMinGq',
  'deNovoMinDp',
  'deNovoMinAb',
  'deNovoMaxParentAb'
] as const

/**
 * The fields a preset manages (not the search text and the gene), without
 * default-valued keys: an explicit null/false means "not set" and must not
 * override another active preset. The annotation scope is named whenever a
 * filter depends on it, because the views start with different ones.
 */
function presetFields(
  filters: Partial<FilterState>,
  impactPresets: string[] = []
): Partial<FilterState> {
  const json: Partial<FilterState> = {}
  for (const key of [
    'maxGnomadAf',
    'maxInternalAf',
    'maxCarriers',
    'minCadd',
    'minCarriers'
  ] as const) {
    const value = filters[key]
    if (typeof value === 'number') json[key] = value
  }
  if (filters.starredOnly === true) json.starredOnly = true
  if (filters.hasCommentOnly === true) json.hasCommentOnly = true
  if (filters.unreviewedHotOnly === true) json.unreviewedHotOnly = true
  const consequences = [...new Set([...(filters.consequences ?? []), ...impactPresets])]
  if (consequences.length > 0) json.consequences = consequences
  for (const key of ['funcs', 'clinvars', 'acmgClassifications'] as const) {
    const value = filters[key]
    if (value !== undefined && value.length > 0) json[key] = [...value]
  }
  const annotated = hasAnnotationFilters({
    starredOnly: json.starredOnly === true,
    hasCommentOnly: json.hasCommentOnly === true,
    acmgClassifications: json.acmgClassifications ?? []
  })
  if (annotated && filters.annotationScope !== undefined) {
    json.annotationScope = filters.annotationScope
  }
  if ((filters.tagIds?.length ?? 0) > 0) json.tagIds = [...filters.tagIds!]
  const modes = filters.inheritanceModes ?? []
  if (modes.length > 0) json.inheritanceModes = [...modes]
  if (modes.includes('de_novo')) {
    for (const key of DE_NOVO_FIELDS) {
      const value = filters[key]
      if (typeof value === 'number') json[key] = value
    }
  }
  if (filters.considerPhasing === true && modes.some((mode) => mode.includes('compound'))) {
    json.considerPhasing = true
  }
  if (modes.some(isTrioMode) && typeof filters.analysisGroupId === 'number') {
    json.analysisGroupId = filters.analysisGroupId
  }
  return json
}

/**
 * What a preset saved in `view` stores. `impactPresets` (the HIGH/MOD/LOW chips,
 * a separate ref) are saved as consequences. The family is stored for the cohort
 * view only: in the case view it is not a choice but the family of that case,
 * and the preset is for any case.
 */
export function presetJsonToSave(
  filters: FilterState,
  impactPresets: string[],
  view: FilterView
): Partial<FilterState> {
  const json = presetFields(filters, impactPresets)
  if (view === 'case') delete json.analysisGroupId
  return json
}

/**
 * The fields a stored preset sets. Presets saved before #504 hold the whole
 * filter state. Such a preset names a scope and a family no matter whether
 * they were chosen, so only the scope that is no default counts.
 */
export function readPresetFilterJson(stored: Partial<FilterState>): Partial<FilterState> {
  const json = presetFields(stored)
  if (stored.searchQuery !== undefined) {
    if (json.annotationScope === 'case') delete json.annotationScope
    delete json.analysisGroupId
  }
  return json
}

/**
 * The fields a stored preset sets in `view`. In the case view the annotation scope
 * also decides where a new star, class or comment is saved, and the family is that
 * of the case: both stay as they are.
 */
export function presetFieldsIn(
  view: FilterView,
  stored: Partial<FilterState>
): Partial<FilterState> {
  const json = readPresetFilterJson(stored)
  if (view === 'case') {
    delete json.annotationScope
    delete json.analysisGroupId
    delete json.minCarriers
  }
  return json
}
