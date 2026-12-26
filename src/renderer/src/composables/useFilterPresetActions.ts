/**
 * Toggling, saving and managing the filter presets of one view: the same for the
 * case toolbar and the cohort filter bar.
 */
import { computed, inject, ref, watch, type Ref } from 'vue'
import type { FilterPreset } from '../../../shared/types/filter-presets'
import type { FilterState } from '../../../shared/types/filters'
import { isTrioMode } from '../../../shared/types/inheritance'
import { unwrapIpcResult } from '../../../shared/types/errors'
import { logService } from '../services/LogService'
import {
  isSameValue,
  nextPresetState,
  presetFieldsIn,
  presetJsonToSave,
  readPresetFilterJson,
  type PresetAction
} from '../utils/filters'
import { formatError } from '../utils/ipc-result'
import { AppStateKey } from './useAppState'
import { useApiService } from './useApiService'
import { useSaveErrorSnack } from './useSaveErrorSnack'
import {
  cohortScopeBeforePresets,
  isShortlistPreset,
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
  const reportSaveError = useSaveErrorSnack('filters')
  const store = useFilterPresetStore(view)
  const { presets, activePresetIds, isPresetActive } = store

  const showSavePresetDialog = ref(false)
  const showManagePresetsDialog = ref(false)
  const savingPreset = ref(false)
  const savePresetError = ref<string | null>(null)

  const fieldsByPreset = computed(
    () =>
      new Map(
        presets.value
          .filter((preset) => !isShortlistPreset(preset))
          .map((preset) => [preset.id, presetFieldsIn(view, preset.filterJson)])
      )
  )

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

  /** A copy of the filter in which the impact chips are among the consequences. */
  function readFilters(): FilterState {
    const consequences = [...new Set([...impactPresets.value, ...filters.value.consequences])]
    return JSON.parse(JSON.stringify({ ...filters.value, consequences })) as FilterState
  }

  /** The filter that the active presets were last compared with; null in a new filter bar. */
  let known: FilterState | null = null

  function dispatch(action: PresetAction): void {
    const now = readFilters()
    const next = nextPresetState(
      {
        // Of a filter not seen before, every field counts as edited.
        filters: action.type === 'edit' ? (known ?? ({} as FilterState)) : now,
        active: activePresetIds.value,
        scopeBefore: cohortScopeBeforePresets.value
      },
      action,
      fieldsByPreset.value
    )
    if (next.active.size !== activePresetIds.value.size)
      activePresetIds.value = new Set(next.active)
    // A preset of the case view sets no scope: what the cohort view goes back to stays.
    if (view === 'cohort') cohortScopeBeforePresets.value = next.scopeBefore
    for (const key of Object.keys(next.filters) as Array<keyof FilterState>) {
      if (isSameValue(next.filters[key], now[key])) continue
      Object.assign(filters.value, { [key]: key === 'consequences' ? [] : next.filters[key] })
      if (key === 'consequences') impactPresets.value = next.filters.consequences
    }
    known = readFilters()
  }

  /** End the presets that set a field which was edited since the last call. */
  const endEditedPresets = (): void => dispatch({ type: 'edit', filters: readFilters() })
  watch(
    computed(() => JSON.stringify([filters.value, impactPresets.value])),
    endEditedPresets
  )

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

  const waitingForFamily = new Set<number>()

  /** Sets the family that a segregation preset needs in the case view; false: do not turn it on. */
  async function setFamilyFor(presetId: number): Promise<boolean> {
    const openCase = caseId?.()
    waitingForFamily.add(presetId)
    const family = await familyOfCase()
    // Clicked again, or another case was opened, meanwhile
    if (!waitingForFamily.delete(presetId) || caseId?.() !== openCase) return false
    if (family === null) {
      const name = presets.value.find((p) => p.id === presetId)?.name
      appState?.showSnack(
        `The preset "${name}" filters by segregation and needs a family. This case has none.`,
        'warning'
      )
      return false
    }
    filters.value.analysisGroupId = family
    return true
  }

  async function handlePresetToggle(presetId: number): Promise<void> {
    if (!(await canUsePresets())) return
    if (waitingForFamily.delete(presetId)) return
    const modes = fieldsByPreset.value.get(presetId)?.inheritanceModes
    const needsFamily = view === 'case' && modes?.some(isTrioMode) === true
    if (needsFamily && !isPresetActive(presetId) && !(await setFamilyFor(presetId))) return
    endEditedPresets()
    dispatch({ type: 'toggle', id: presetId })
    tellIgnoredScope(presetId)
  }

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

  async function handleDeletePreset(shown: FilterPreset): Promise<void> {
    if (!(await canUsePresets())) return
    try {
      await store.deletePreset(shown)
    } catch (error) {
      reportSaveError('delete the preset', error)
    }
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
