/**
 * Toggling, saving and managing the filter presets of one view: the same for the
 * case toolbar and the cohort filter bar.
 */
import { computed, inject, nextTick, ref, watch, type Ref } from 'vue'
import type { AnnotationScope } from '../../../shared/types/annotations'
import type { FilterState } from '../../../shared/types/filters'
import { isTrioMode } from '../../../shared/types/inheritance'
import { unwrapIpcResult } from '../../../shared/types/errors'
import { logService } from '../services/LogService'
import { applyPresetStateToFilters, isPresetDiverged, presetJsonToSave } from '../utils/filters'
import { formatError } from '../utils/ipc-result'
import { AppStateKey } from './useAppState'
import { useApiService } from './useApiService'
import { useFilterPresetStore, type PresetScope } from './useFilterPresetStore'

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
  let scopeBeforePresets: AnnotationScope | null = null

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

  async function handlePresetToggle(presetId: number): Promise<void> {
    if (!(await canUsePresets())) return
    togglePreset(presetId)
    const state = getActiveFilterState()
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
    applyPresets(state)
  }

  /**
   * Reset preset-managed filter fields to defaults, then re-apply all currently
   * active presets. Routes consequences to the impact chips.
   */
  function applyPresets(presetState: Partial<FilterState>): void {
    applyingPresets = true
    if (presetState.annotationScope !== undefined) {
      scopeBeforePresets ??= filters.value.annotationScope
    } else if (scopeBeforePresets !== null) {
      filters.value.annotationScope = scopeBeforePresets
      scopeBeforePresets = null
    }
    applyPresetStateToFilters({
      filters,
      presetState,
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
    for (const id of [...activePresetIds.value]) {
      const preset = presets.value.find((p) => p.id === id)
      if (
        preset !== undefined &&
        isPresetDiverged({
          filters: filters.value,
          presetFilterJson: preset.filterJson,
          consequencesValue: impactPresets.value,
          includeCohortFields: view === 'cohort'
        })
      ) {
        togglePreset(id)
      }
    }
  })
  watch(activePresetIds, (active) => {
    if (active.size === 0 && !applyingPresets) scopeBeforePresets = null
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
