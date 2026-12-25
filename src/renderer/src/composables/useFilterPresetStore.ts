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

import { ref, computed, toRaw, type Ref } from 'vue'
import { useQuery, useQueryCache } from '@pinia/colada'
import type {
  FilterPreset,
  FilterPresetCreate,
  FilterPresetUpdate
} from '../../../shared/types/filter-presets'
import type { AnnotationScope } from '../../../shared/types/annotations'
import type { ExpectedValues } from '../../../shared/types/expected-values'
import { unwrapIpcResult } from '../../../shared/types/errors'
import { unwrapDeleted } from './refused-saves'
import { filterPresetsQuery } from '../queries/filter-presets'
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

  function isPresetActive(id: number): boolean {
    return activePresetIds.value.has(id)
  }

  function clearActivePresets(): void {
    activePresetIds.value = new Set()
  }

  async function savePreset(params: FilterPresetCreate): Promise<FilterPreset> {
    const created = unwrapIpcResult(await queryApi().presets.create(params))
    await reloadPresets()
    return created
  }

  /** Without expected values for a switch only: it is set as the user sets it. */
  async function updatePreset(
    id: number,
    updates: FilterPresetUpdate,
    expected?: ExpectedValues
  ): Promise<FilterPreset> {
    const updated = unwrapIpcResult(await queryApi().presets.update(id, updates, expected))
    await reloadPresets()
    return updated
  }

  /** Refused when the preset was changed since the list was read. */
  async function deletePreset(id: number): Promise<void> {
    const shown = presets.value.find((preset) => preset.id === id)
    const expected = shown && {
      name: [shown.name],
      description: [shown.description],
      filterJson: [toRaw(shown.filterJson)]
    }
    await unwrapDeleted(
      await queryApi().presets.delete(id, expected),
      shown !== undefined && isShortlistPreset(shown) ? 'ranking' : 'preset',
      reloadPresets
    )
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
    isPresetActive,
    clearActivePresets,
    savePreset,
    updatePreset,
    deletePreset,
    reorderPresets
  }
}
