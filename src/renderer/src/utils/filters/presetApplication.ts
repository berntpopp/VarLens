/**
 * Shared logic for applying database-backed filter presets to filter state.
 *
 * Used by both FilterToolbar (case view) and CohortFilterBar (cohort view)
 * to avoid duplicating the reset-then-merge pattern.
 */

import type { Ref } from 'vue'
import type { FilterView } from '../../../../shared/filters/filterDefaults'
import type { FilterState } from '../../../../shared/types/filters'
import { isTrioMode } from '../../../../shared/types/inheritance'
import { hasAnnotationFilters } from './activeFilters'
import { filterResetCount } from './filterReset'

/** Quality thresholds of the de novo filter; they mean nothing without it. */
const DE_NOVO_FIELDS = ['deNovoMinGq', 'deNovoMinDp', 'deNovoMinAb', 'deNovoMaxParentAb'] as const

/**
 * Options for applying preset state to filters.
 * The `consequencesTarget` allows cohort view to redirect consequences
 * to `selectedImpactPresets` instead of `filters.consequences`.
 */
interface ApplyPresetOptions {
  /** The reactive filter state ref */
  filters: Ref<FilterState>
  /** Merged preset state from getActiveFilterState() */
  presetState: Partial<FilterState>
  /** Optional: separate ref for consequences (cohort uses selectedImpactPresets) */
  consequencesTarget?: Ref<string[]>
  /** Optional: include cohort-specific fields (minCarriers, the family) */
  includeCohortFields?: boolean
}

/**
 * Reset preset-managed filter fields to defaults, then apply the merged
 * preset state. Handles both case and cohort filter architectures.
 *
 * Note: searchQuery and geneSymbol are intentionally NOT managed by presets.
 * These are ad-hoc user inputs that should persist independently of preset
 * toggles, so they are neither saved nor applied/reset on toggle.
 *
 * The annotation scope is set only when a preset names one, never reset: in the
 * case view it also decides where a new annotation is written.
 */
export function applyPresetStateToFilters({
  filters,
  presetState,
  consequencesTarget,
  includeCohortFields
}: ApplyPresetOptions): void {
  // Step 1: Reset all preset-manageable fields to defaults
  filters.value.maxGnomadAf = null
  filters.value.maxInternalAf = null
  filters.value.maxCarriers = null
  filters.value.minCadd = null
  filters.value.consequences = []
  filters.value.funcs = []
  filters.value.clinvars = []
  filters.value.starredOnly = false
  filters.value.hasCommentOnly = false
  filters.value.unreviewedHotOnly = false
  filters.value.acmgClassifications = []
  filters.value.tagIds = []
  filters.value.inheritanceModes = []
  filters.value.considerPhasing = false
  for (const key of DE_NOVO_FIELDS) filters.value[key] = null

  if (includeCohortFields === true) {
    filters.value.minCarriers = null
    // One family among many here; in the case view it is the family of the case.
    filters.value.analysisGroupId = null
  }

  // Also reset the separate consequences target if provided
  if (consequencesTarget !== undefined) {
    consequencesTarget.value = []
  }

  filterResetCount(filters).value++

  // Step 2: Apply merged preset state on top of defaults
  if (presetState.maxGnomadAf !== undefined) filters.value.maxGnomadAf = presetState.maxGnomadAf
  if (presetState.maxInternalAf !== undefined)
    filters.value.maxInternalAf = presetState.maxInternalAf
  if (presetState.maxCarriers !== undefined) filters.value.maxCarriers = presetState.maxCarriers
  if (presetState.minCadd !== undefined) filters.value.minCadd = presetState.minCadd
  if (presetState.funcs !== undefined) filters.value.funcs = presetState.funcs
  if (presetState.clinvars !== undefined) filters.value.clinvars = presetState.clinvars
  if (presetState.starredOnly !== undefined) filters.value.starredOnly = presetState.starredOnly
  if (presetState.hasCommentOnly !== undefined)
    filters.value.hasCommentOnly = presetState.hasCommentOnly
  if (presetState.unreviewedHotOnly !== undefined)
    filters.value.unreviewedHotOnly = presetState.unreviewedHotOnly
  if (presetState.acmgClassifications !== undefined)
    filters.value.acmgClassifications = presetState.acmgClassifications
  if (presetState.annotationScope !== undefined)
    filters.value.annotationScope = presetState.annotationScope
  if (presetState.tagIds !== undefined) filters.value.tagIds = [...presetState.tagIds]
  if (presetState.inheritanceModes !== undefined)
    filters.value.inheritanceModes = [...presetState.inheritanceModes]
  if (presetState.analysisGroupId !== undefined)
    filters.value.analysisGroupId = presetState.analysisGroupId
  if (presetState.considerPhasing !== undefined)
    filters.value.considerPhasing = presetState.considerPhasing
  for (const key of DE_NOVO_FIELDS) {
    const value = presetState[key]
    if (value !== undefined) filters.value[key] = value
  }

  // Consequences: route to the correct target
  if (presetState.consequences !== undefined) {
    if (consequencesTarget !== undefined) {
      consequencesTarget.value = presetState.consequences
    } else {
      filters.value.consequences = presetState.consequences
    }
  }

  // Cohort-specific fields
  if (includeCohortFields === true) {
    if (presetState.minCarriers !== undefined) filters.value.minCarriers = presetState.minCarriers
  }
}

/**
 * The fields a preset manages (exactly those `applyPresetStateToFilters`
 * restores), without default-valued keys: an explicit null/false means "not
 * set" and must not override another active preset. The annotation scope is
 * named whenever a filter depends on it, because the views start with
 * different ones.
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
 * Check if a single preset's filter values still match the current filter state.
 * Returns false if any field the preset sets has diverged from the preset's value.
 */
function arraysEqual<T extends string | number>(a: T[], b: T[]): boolean {
  if (a.length !== b.length) return false
  const sortedA = [...a].sort()
  const sortedB = [...b].sort()
  return sortedA.every((v, i) => v === sortedB[i])
}

interface DivergenceCheckOptions {
  filters: FilterState
  presetFilterJson: Partial<FilterState>
  /** The impact chips, which live outside the filter state */
  consequencesValue?: string[]
  /** Compare the family too: the case view uses that of the case instead */
  includeCohortFields?: boolean
}

export function isPresetDiverged({
  filters,
  presetFilterJson,
  consequencesValue,
  includeCohortFields
}: DivergenceCheckOptions): boolean {
  const fj = readPresetFilterJson(presetFilterJson) // explicit defaults are "not set"

  if (fj.maxGnomadAf !== undefined && filters.maxGnomadAf !== fj.maxGnomadAf) return true
  if (fj.maxInternalAf !== undefined && filters.maxInternalAf !== fj.maxInternalAf) return true
  if (fj.maxCarriers !== undefined && filters.maxCarriers !== fj.maxCarriers) return true
  if (fj.minCadd !== undefined && filters.minCadd !== fj.minCadd) return true
  if (fj.starredOnly !== undefined && filters.starredOnly !== fj.starredOnly) return true
  if (fj.hasCommentOnly !== undefined && filters.hasCommentOnly !== fj.hasCommentOnly) return true
  if (
    fj.unreviewedHotOnly !== undefined &&
    Boolean(filters.unreviewedHotOnly) !== fj.unreviewedHotOnly
  )
    return true

  if (fj.consequences !== undefined) {
    // The impact chips and the consequences list filter together.
    const current = [...new Set([...(consequencesValue ?? []), ...filters.consequences])]
    if (!arraysEqual(current, fj.consequences)) return true
  }
  if (fj.funcs !== undefined && !arraysEqual(filters.funcs, fj.funcs)) return true
  if (fj.clinvars !== undefined && !arraysEqual(filters.clinvars, fj.clinvars)) return true
  if (fj.acmgClassifications !== undefined) {
    if (!arraysEqual(filters.acmgClassifications, fj.acmgClassifications)) return true
  }
  if (fj.tagIds !== undefined && !arraysEqual(filters.tagIds, fj.tagIds)) return true
  if (fj.inheritanceModes !== undefined) {
    if (!arraysEqual(filters.inheritanceModes, fj.inheritanceModes)) return true
  }
  if (includeCohortFields === true && fj.analysisGroupId !== undefined) {
    if (filters.analysisGroupId !== fj.analysisGroupId) return true
  }
  return (['annotationScope', 'considerPhasing', ...DE_NOVO_FIELDS] as const).some(
    (key) => fj[key] !== undefined && filters[key] !== fj[key]
  )
}
