/**
 * Composable for managing database-backed filter presets.
 *
 * The preset list is server data and lives in the query cache
 * (`queries/filter-presets.ts`), so every consumer sees the same list and it
 * follows the open database. Which presets are toggled on is UI state and
 * stays here.
 *
 * **Per-view active set:** which presets are active is kept per scope ('case'
 * vs 'cohort'); a single shared set leaked the case view's active preset chip
 * into the cohort view (and the reverse), so cohort and case filter state were
 * not isolated (P0-3).
 */

import { ref, computed, type Ref } from 'vue'
import { useQuery, useQueryCache } from '@pinia/colada'
import type {
  FilterPreset,
  FilterPresetCreate,
  FilterPresetUpdate
} from '../../../shared/types/filter-presets'
import type { AnnotationScope } from '../../../shared/types/annotations'
import type { FilterState } from '../../../shared/types/filters'
import { unwrapIpcResult } from '../../../shared/types/errors'
import { filterPresetsQuery } from '../queries/filter-presets'
import { readPresetFilterJson } from '../utils/filters/presetApplication'
import { loadIfAllowed, queryApi } from '../queries/gate'
import { queryKeys } from '../queries/keys'

export type PresetScope = 'case' | 'cohort'

const activeByScope: Record<PresetScope, Ref<Set<number>>> = {
  case: ref(new Set<number>()),
  cohort: ref(new Set<number>())
}

/** The annotation scope the active presets of the cohort view replaced; kept with them. */
export const cohortScopeBeforePresets = ref<AnnotationScope>('all')

/** Clear the active presets of both views (on database switch or tests). */
export function resetActivePresets(): void {
  activeByScope.case.value = new Set()
  activeByScope.cohort.value = new Set()
}

/** Clear the active presets of both views. For unit tests only. */
export function __resetFilterPresetStoreForTest(): void {
  resetActivePresets()
}

/** The list was last read again because of somebody else's change. */
let isChangedElsewhere = false
export const arePresetsChangedElsewhere = (): boolean => isChangedElsewhere

/**
 * Presets were changed elsewhere: the list is read again. The filters stay as
 * they are, so a preset that is gone or says something else now is not active.
 */
export async function readChangedPresets(): Promise<void> {
  const cache = useQueryCache()
  const key = queryKeys.filterPresets()
  const read = (): Map<number, string> =>
    new Map(
      (cache.getQueryData<FilterPreset[]>(key) ?? []).map((preset) => [
        preset.id,
        JSON.stringify(preset.filterJson)
      ])
    )
  const before = read()
  isChangedElsewhere = true
  await cache.invalidateQueries({ key }).catch(() => undefined) // logged by the cache
  const now = read()
  for (const active of Object.values(activeByScope)) {
    const kept = [...active.value].filter((id) => now.has(id) && now.get(id) === before.get(id))
    if (kept.length < active.value.size) active.value = new Set(kept)
  }
}

/** A ranking preset for the Shortlist tab (`kind` may be absent on old rows). */
export function isShortlistPreset(preset: FilterPreset): boolean {
  return (
    preset.kind === 'shortlist' ||
    (preset.filterJson as { shortlist?: unknown } | null | undefined)?.shortlist != null
  )
}

export function useFilterPresetStore(scope: PresetScope = 'case') {
  const cache = useQueryCache()
  const { data, isLoading: loading, refresh } = useQuery(filterPresetsQuery)
  const presets = computed<FilterPreset[]>(() => data.value ?? [])
  // Shortlist presets live in the same table but carry only a nested
  // `shortlist` config, no filter fields: offered as a filter chip they
  // applied nothing and the table showed every row. Keep the two lists apart.
  const visiblePresets = computed(() =>
    presets.value.filter((p) => p.isVisible && !isShortlistPreset(p))
  )
  const visibleShortlistPresets = computed(() =>
    presets.value.filter((p) => p.isVisible && isShortlistPreset(p))
  )
  const activePresetIds = activeByScope[scope]

  /** Resolves once the list is loaded; concurrent callers share one request. */
  function loadPresets(): Promise<void> {
    return loadIfAllowed('workflow.filterPresets', () => refresh(true))
  }

  /** Refetch after this client changed the preset table. */
  async function reloadPresets(): Promise<void> {
    isChangedElsewhere = false
    await cache.invalidateQueries({ key: queryKeys.filterPresets() })
  }

  function togglePreset(id: number): void {
    const newSet = new Set(activePresetIds.value)
    if (newSet.has(id)) {
      newSet.delete(id)
    } else {
      newSet.add(id)
    }
    activePresetIds.value = newSet
  }

  function isPresetActive(id: number): boolean {
    return activePresetIds.value.has(id)
  }

  function clearActivePresets(): void {
    activePresetIds.value = new Set()
  }

  /**
   * Merge all active presets' filterJson into a single Partial<FilterState>.
   * Later presets (by sort order) override earlier ones for scalar fields.
   * Array fields are concatenated and deduplicated.
   */
  function getActiveFilterState(): Partial<FilterState> {
    const active = presets.value.filter(
      (p) => activePresetIds.value.has(p.id) && !isShortlistPreset(p)
    )
    const merged: Partial<FilterState> = {}

    for (const preset of active) {
      // Presets saved before #504 hold explicit defaults (null/false), which
      // must not override another active preset's value.
      const fj = readPresetFilterJson(preset.filterJson)
      // Scalar fields: last wins
      if (fj.maxGnomadAf !== undefined) merged.maxGnomadAf = fj.maxGnomadAf
      if (fj.maxInternalAf !== undefined) merged.maxInternalAf = fj.maxInternalAf
      if (fj.maxCarriers !== undefined) merged.maxCarriers = fj.maxCarriers
      if (fj.minCadd !== undefined) merged.minCadd = fj.minCadd
      if (fj.minCarriers !== undefined) merged.minCarriers = fj.minCarriers
      if (fj.starredOnly !== undefined) merged.starredOnly = fj.starredOnly
      if (fj.hasCommentOnly !== undefined) merged.hasCommentOnly = fj.hasCommentOnly
      if (fj.unreviewedHotOnly !== undefined) merged.unreviewedHotOnly = fj.unreviewedHotOnly

      if (fj.annotationScope !== undefined) merged.annotationScope = fj.annotationScope
      if (fj.analysisGroupId !== undefined) merged.analysisGroupId = fj.analysisGroupId
      if (fj.considerPhasing !== undefined) merged.considerPhasing = fj.considerPhasing
      if (fj.deNovoMinGq !== undefined) merged.deNovoMinGq = fj.deNovoMinGq
      if (fj.deNovoMinDp !== undefined) merged.deNovoMinDp = fj.deNovoMinDp
      if (fj.deNovoMinAb !== undefined) merged.deNovoMinAb = fj.deNovoMinAb
      if (fj.deNovoMaxParentAb !== undefined) merged.deNovoMaxParentAb = fj.deNovoMaxParentAb

      // Array fields: concatenate and deduplicate
      if (fj.consequences !== undefined && fj.consequences.length > 0) {
        merged.consequences = [...new Set([...(merged.consequences ?? []), ...fj.consequences])]
      }
      if (fj.funcs !== undefined && fj.funcs.length > 0) {
        merged.funcs = [...new Set([...(merged.funcs ?? []), ...fj.funcs])]
      }
      if (fj.clinvars !== undefined && fj.clinvars.length > 0) {
        merged.clinvars = [...new Set([...(merged.clinvars ?? []), ...fj.clinvars])]
      }
      if (fj.acmgClassifications !== undefined && fj.acmgClassifications.length > 0) {
        merged.acmgClassifications = [
          ...new Set([...(merged.acmgClassifications ?? []), ...fj.acmgClassifications])
        ]
      }
      if (fj.tagIds !== undefined) {
        merged.tagIds = [...new Set([...(merged.tagIds ?? []), ...fj.tagIds])]
      }
      if (fj.inheritanceModes !== undefined) {
        merged.inheritanceModes = [
          ...new Set([...(merged.inheritanceModes ?? []), ...fj.inheritanceModes])
        ]
      }
    }

    return merged
  }

  async function savePreset(params: FilterPresetCreate): Promise<FilterPreset> {
    const created = unwrapIpcResult(await queryApi().presets.create(params))
    await reloadPresets()
    return created
  }

  async function updatePreset(id: number, updates: FilterPresetUpdate): Promise<FilterPreset> {
    const updated = unwrapIpcResult(await queryApi().presets.update(id, updates))
    await reloadPresets()
    return updated
  }

  async function deletePreset(id: number): Promise<void> {
    unwrapIpcResult(await queryApi().presets.delete(id))
    // Reassign Set to trigger Vue reactivity (in-place Set.delete doesn't)
    const newSet = new Set(activePresetIds.value)
    newSet.delete(id)
    activePresetIds.value = newSet
    await reloadPresets()
  }

  async function reorderPresets(items: { id: number; sortOrder: number }[]): Promise<void> {
    unwrapIpcResult(await queryApi().presets.reorder(items))
    await reloadPresets()
  }

  return {
    presets,
    visiblePresets,
    visibleShortlistPresets,
    activePresetIds,
    loading,
    loadPresets,
    togglePreset,
    isPresetActive,
    clearActivePresets,
    getActiveFilterState,
    savePreset,
    updatePreset,
    deletePreset,
    reorderPresets
  }
}
