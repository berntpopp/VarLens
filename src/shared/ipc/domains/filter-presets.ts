import type {
  FilterPreset,
  FilterPresetCreate,
  FilterPresetUpdate
} from '../../types/filter-presets'
import type { IpcResult } from '../../types/errors'
import type { ExpectedValues } from '../../types/expected-values'

export interface FilterPresetReorderItem {
  id: number
  sortOrder: number
}

export interface FilterPresetsDomainContract {
  list: () => Promise<IpcResult<FilterPreset[]>>
  create: (params: FilterPresetCreate) => Promise<IpcResult<FilterPreset>>
  update: (
    id: number,
    updates: FilterPresetUpdate,
    expected?: ExpectedValues
  ) => Promise<IpcResult<FilterPreset>>
  delete: (id: number, expected?: ExpectedValues) => Promise<IpcResult<void>>
  reorder: (items: FilterPresetReorderItem[]) => Promise<IpcResult<void>>
}
