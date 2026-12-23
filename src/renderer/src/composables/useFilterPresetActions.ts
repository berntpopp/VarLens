/**
 * Toggling, saving and managing the filter presets of one view: the same for the
 * case toolbar and the cohort filter bar.
 */
import { computed, inject, nextTick, ref, watch, type Ref } from 'vue'
import type { FilterState } from '../../../shared/types/filters'
import { isTrioMode } from '../../../shared/types/inheritance'
import { unwrapIpcResult } from '../../../shared/types/errors'
import { logService } from '../services/LogService'
import {
  applyPresetStateToFilters,
  isPresetDiverged,
  presetJsonToSave,
  readPresetFilterJson
} from '../utils/filters'
import { formatError } from '../utils/ipc-result'
import { AppStateKey } from './useAppState'
import { useApiService } from './useApiService'
import {
  cohortScopeBeforePresets,
  useFilterPresetStore,
  type PresetScope
} from './useFilterPresetStore'

export interface FilterPresetActionsOptions {
  view: PresetScope
  filters: Ref<FilterState>
  /** The impact chips, which presets store as consequences */
  impactPresets: Ref<string[]>
  /** False (and logged) when the backend has no presets */
  canUsePresets: () => Promise<boolean>
  /** Case view: the open case, whose family the segregation modes of a preset use */
  caseId?: () => number
}

export function useFilterPresetActions(options: FilterPresetActionsOptions) {
  const { view, filters, impactPresets, canUsePresets, caseId } = options
  const { api } = useApiService()
  const appState = inject(AppStateKey, null)
  const store = useFilterPresetStore(view)
  const { presets, activePresetIds, togglePreset, isPresetActive, getActiveFilterState } = store

  const showSavePresetDialog = ref(false)
  const showManagePresetsDialog = ref(false)
  const savingPreset = ref(false)
  const savePresetError = ref<string | null>(null)
  let applyingPresets = false // no divergence check while presets are applied

  /** The family of the open case: the one selected, or else the one it belongs to. */
  async function familyOfCase(): Promise<number | null> {
    if (filters.value.analysisGroupId !== null) return filters.value.analysisGroupId
    if (api === undefined || caseId === undefined) return null
    try {
      return unwrapIpcResult(await api.analysisGroups.getForCase(caseId()))?.id ?? null
    } catch (error) {
      logService.error('Could not read the family: ' + formatError(error), 'filters')
      return null
    }
  }

  /**
   * What the active presets set in this view. In the case view the annotation scope
   * also decides where a new star, class or comment is saved, so it stays the user's.
   */
  function activeState(): Partial<FilterState> {
    const state = getActiveFilterState()
    if (view === 'case') delete state.annotationScope
    return state
  }

  function tellIgnoredScope(presetId: number): void {
    const preset = presets.value.find((p) => p.id === presetId)
    if (view !== 'case' || preset === undefined || !isPresetActive(presetId)) return
    const scope = readPresetFilterJson(preset.filterJson).annotationScope
    if (scope === undefined || scope === filters.value.annotationScope) return
    const [saved, own] = scope === 'all' ? ['All', 'Case'] : ['Case', 'All']
    appState?.showSnack(
      `The preset "${preset.name}" was saved with the annotation scope ${saved}. ` +
        `This view keeps ${own}, which also decides where new annotations are saved.`,
      'warning'
    )
  }

  async function handlePresetToggle(presetId: number): Promise<void> {
    if (!(await canUsePresets())) return
    const previous = activeState()
    togglePreset(presetId)
    const state = activeState()
    if (view === 'case' && state.inheritanceModes?.some(isTrioMode) === true) {
      const family = await familyOfCase()
      if (!isPresetActive(presetId)) return // another case was opened meanwhile
      if (family === null) {
        togglePreset(presetId)
        const name = presets.value.find((p) => p.id === presetId)?.name
        appState?.showSnack(
          `The preset "${name}" filters by segregation and needs a family. This case has none.`,
          'warning'
        )
        return
      }
      state.analysisGroupId = family
    }
    applyPresets(state, previous)
    tellIgnoredScope(presetId)
  }

  /** Replace what the presets active before have set by what the active ones set. */
  function applyPresets(
    presetState: Partial<FilterState>,
    previousState: Partial<FilterState>
  ): void {
    applyingPresets = true
    if (previousState.annotationScope === undefined) {
      cohortScopeBeforePresets.value = filters.value.annotationScope
    } else if (presetState.annotationScope === undefined) {
      filters.value.annotationScope = cohortScopeBeforePresets.value
    }
    applyPresetStateToFilters({
      filters,
      presetState,
      previousState,
      consequencesTarget: impactPresets,
      includeCohortFields: view === 'cohort'
    })
    void nextTick(() => {
      applyingPresets = false
    })
  }

  // Auto-deactivate presets when the user changes a filter they set
  const divergenceKey = computed(() => JSON.stringify([filters.value, impactPresets.value]))
  watch(divergenceKey, () => {
    if (applyingPresets || activePresetIds.value.size === 0) return
    const merged = activeState()
    for (const id of [...activePresetIds.value]) {
      const preset = presets.value.find((p) => p.id === id)
      if (preset === undefined) continue
      // Several presets can set one field: each still applies while their merged value does.
      const keys = Object.keys(readPresetFilterJson(preset.filterJson)) as Array<keyof FilterState>
      if (
        isPresetDiverged({
          filters: filters.value,
          presetFilterJson: Object.fromEntries(keys.map((key) => [key, merged[key]])),
          consequencesValue: impactPresets.value,
          includeCohortFields: view === 'cohort'
        })
      ) {
        togglePreset(id)
      }
    }
  })

  async function handleSavePreset(data: {
    name: string
    description: string | null
  }): Promise<void> {
    if (!(await canUsePresets())) return
    savingPreset.value = true
    savePresetError.value = null
    try {
      const filterJson = presetJsonToSave(filters.value, impactPresets.value, view)
      await store.savePreset({ name: data.name, description: data.description, filterJson })
      showSavePresetDialog.value = false
    } catch (e) {
      savePresetError.value = formatError(e, 'The preset could not be saved.')
      logService.warn(`Failed to save ${view} filter preset: ` + savePresetError.value, 'filters')
    } finally {
      savingPreset.value = false
    }
  }

  async function handleToggleVisibility(id: number, visible: boolean): Promise<void> {
    if (!(await canUsePresets())) return
    await store.updatePreset(id, { isVisible: visible })
  }

  async function handleDeletePreset(id: number): Promise<void> {
    if (!(await canUsePresets())) return
    await store.deletePreset(id)
  }

  return {
    allPresets: presets,
    visiblePresets: store.visiblePresets,
    loadPresets: store.loadPresets,
    isPresetActive,
    clearActivePresets: store.clearActivePresets,
    showSavePresetDialog,
    showManagePresetsDialog,
    savingPreset,
    savePresetError,
    handlePresetToggle,
    handleSavePreset,
    handleToggleVisibility,
    handleDeletePreset
  }
}
