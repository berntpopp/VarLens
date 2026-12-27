/** The filter of one view with at most one preset, turned on and off by the real rules. */
import { ref } from 'vue'
import {
  createFilterState,
  createViewFilterState,
  type FilterView
} from '../../../src/shared/filters/filterDefaults'
import type { FilterState } from '../../../src/shared/types/filters'
import {
  nextPresetState,
  presetFieldsIn,
  type PresetAction,
  type PresetState
} from '../../../src/renderer/src/utils/filters'

const ID = 1

export function presetView(view: FilterView, filters: FilterState = createViewFilterState(view)) {
  const state = ref<PresetState>({ filters, active: new Set(), scopeBefore: 'all' })
  let json: Partial<FilterState> = {}
  const next = (action: PresetAction): PresetState =>
    nextPresetState(state.value, action, new Map([[ID, presetFieldsIn(view, json)]]))
  return {
    /** The applied filter; the impact chips are among its consequences. */
    filters: () => state.value.filters,
    turnOn: (preset: Partial<FilterState>) => {
      json = preset
      state.value = next({ type: 'toggle', id: ID })
    },
    turnOff: () => {
      state.value = next({ type: 'toggle', id: ID })
    },
    /** Edits fields by hand; returns whether the preset is still on. */
    edit: (changed: Partial<FilterState>): boolean => {
      state.value = next({
        type: 'edit',
        filters: createFilterState({ ...state.value.filters, ...changed })
      })
      return state.value.active.has(ID)
    }
  }
}
