import { ipcRenderer } from 'electron'
import type { FilterPresetsDomainContract } from '../../shared/ipc/domains/filter-presets'

export function createFilterPresetsApi(): FilterPresetsDomainContract {
  return {
    list: () => ipcRenderer.invoke('presets:list'),
    create: (params) => ipcRenderer.invoke('presets:create', params),
    update: (id, updates, expected) => ipcRenderer.invoke('presets:update', id, updates, expected),
    delete: (id, expected) => ipcRenderer.invoke('presets:delete', id, expected),
    reorder: (items) => ipcRenderer.invoke('presets:reorder', items)
  }
}
