/**
 * Shared logic for applying database-backed filter presets to filter state.
 *
 * Used by both FilterToolbar (case view) and CohortFilterBar (cohort view).
 */

import type { Ref } from 'vue'
import { createFilterState, type FilterView } from '../../../../shared/filters/filterDefaults'
import type { FilterState } from '../../../../shared/types/filters'
import { isTrioMode } from '../../../../shared/types/inheritance'
import { hasAnnotationFilters } from './activeFilters'

/** Quality thresholds of the de novo filter; they mean nothing without it. */
const DE_NOVO_FIELDS = ['deNovoMinGq', 'deNovoMinDp', 'deNovoMinAb', 'deNovoMaxParentAb'] as const

/** The fields a preset manages in both views, except the consequences (see `consequencesTarget`). */
const PRESET_FIELDS = [
  'maxGnomadAf',
  'maxInternalAf',
  'maxCarriers',
  'minCadd',
  'funcs',
  'clinvars',
  'starredOnly',
  'hasCommentOnly',
  'unreviewedHotOnly',
  'acmgClassifications',
  'tagIds',
  'inheritanceModes',
  'considerPhasing',
  ...DE_NOVO_FIELDS
] as const

/** Managed in the cohort view only: in the case view the family is that of the case. */
const COHORT_FIELDS = ['minCarriers', 'analysisGroupId'] as const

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
  /** The merged state of the presets that were active before: what they set ends with them */
  previousState?: Partial<FilterState>
  /** Optional: separate ref for consequences (cohort uses selectedImpactPresets) */
  consequencesTarget?: Ref<string[]>
  /** Optional: include cohort-specific fields (minCarriers, the family) */
  includeCohortFields?: boolean
}

/** Settings of a mode that is not selected are no filter the user can see: a preset does not bring them back. */
function dropUnusedModeSettings(filters: Ref<FilterState>): void {
  const modes = filters.value.inheritanceModes
  if (!modes.includes('de_novo')) for (const key of DE_NOVO_FIELDS) filters.value[key] = null
  if (!modes.some((mode) => mode.includes('compound'))) filters.value.considerPhasing = false
}

/**
 * Apply the merged state of the active presets. A field that they set replaces the
 * one in the filters; a field that only the presets of `previousState` set goes back
 * to its default. Every other filter was set by hand and stays: a preset must not
 * widen the list by a filter the user did not touch.
 *
 * Note: searchQuery and geneSymbol are intentionally NOT managed by presets.
 *
 * The annotation scope is set only when a preset names one, never reset
 * (`useFilterPresetActions` restores the one from before).
 */
export function applyPresetStateToFilters({
  filters,
  presetState,
  previousState = {},
  consequencesTarget,
  includeCohortFields
}: ApplyPresetOptions): void {
  if (presetState.inheritanceModes !== undefined) dropUnusedModeSettings(filters)
  const defaults = createFilterState()
  const fields = includeCohortFields === true ? [...PRESET_FIELDS, ...COHORT_FIELDS] : PRESET_FIELDS
  const changed: Partial<FilterState> = {}
  for (const key of fields) {
    const source = presetState[key] !== undefined ? presetState : defaults
    if (source === defaults && previousState[key] === undefined) continue
    const value = source[key]
    Object.assign(changed, { [key]: Array.isArray(value) ? [...value] : value })
  }
  for (const key of ['annotationScope', 'analysisGroupId'] as const) {
    if (presetState[key] !== undefined) Object.assign(changed, { [key]: presetState[key] })
  }

  // Consequences: route to the correct target
  if (presetState.consequences !== undefined || previousState.consequences !== undefined) {
    const consequences = [...(presetState.consequences ?? [])]
    changed.consequences = consequencesTarget === undefined ? consequences : []
    if (consequencesTarget !== undefined) consequencesTarget.value = consequences
  }
  Object.assign(filters.value, changed)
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
