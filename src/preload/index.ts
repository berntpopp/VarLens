import { contextBridge, ipcRenderer } from 'electron'
import { databaseSwitchGate } from './database-switch-gate'
import { createWindowApi } from './window-api/create-window-api'

/**
 * Preload script - exposes typed API to renderer via contextBridge.
 *
 * Channel naming convention: domain:action
 * - cases:list, cases:delete
 * - variants:query, variants:filterOptions
 * - import:selectFile, import:start, import:progress, import:cancel
 * - system:version
 * - shell:openExternal
 */

databaseSwitchGate.install(ipcRenderer)
// A page that was loaded again does not know what it was opening before. This is the
// first call, so all others already meet the database that stays open.
ipcRenderer.invoke('database:cancelSwitch').catch(() => undefined)

const api = createWindowApi()

// Expose to renderer via contextBridge (secure; fail closed if contextIsolation is disabled)
if (process.contextIsolated === true) {
  try {
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    // Console is the only option in preload context (no access to mainLogger/Electron main process)
    console.error('Failed to expose API via contextBridge:', error)
  }
} else {
  console.error('Refusing to expose window.api because contextIsolation is disabled')
}
