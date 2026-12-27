/** What is stored under a database path must not reach another database. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'

import { useDatabaseStore } from '../../../src/renderer/src/stores/databaseStore'
import { useSettingsStore } from '../../../src/renderer/src/stores/settingsStore'
import { SETTINGS_STORAGE_KEY } from '../../../src/renderer/src/utils/theme-preference'
import {
  loadViewState,
  saveViewState
} from '../../../src/renderer/src/utils/url-state/view-state-memory'
import { installCapabilities } from '../helpers/capabilities'

const infoOf = (path: string) => ({ path, name: path, encrypted: false })
const F1 = '{"tagIds":[5]}'

describe('settings and views kept by database', () => {
  beforeEach(() => {
    localStorage.clear()
    restart()
    const opened = async (path: string) => ({ success: true, info: infoOf(path) })
    vi.stubGlobal('window', {
      api: {
        database: {
          finishWrites: vi.fn().mockResolvedValue(true),
          viewsReplaced: vi.fn().mockResolvedValue(undefined),
          open: opened,
          create: opened,
          recentList: vi.fn().mockResolvedValue([])
        },
        system: { getCapabilities: vi.fn().mockRejectedValue(new Error('unused')) }
      }
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  function restart(): void {
    setActivePinia(createPinia())
    installCapabilities()
  }

  it('keeps the default ranking by database, also after a restart', async () => {
    const database = useDatabaseStore()
    await database.openDatabase('/a.db')
    useSettingsStore().defaultShortlistPresetId = 7

    await database.openDatabase('/b.db')
    expect(useSettingsStore().defaultShortlistPresetId).toBeNull()
    await nextTick()

    restart()
    await useDatabaseStore().openDatabase('/a.db')
    expect(useSettingsStore().defaultShortlistPresetId).toBe(7)
  })

  it('gives a default that was stored for all databases to the one last opened', async () => {
    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({ defaultShortlistPresetId: 7, lastDatabasePath: '/b.db' })
    )
    const database = useDatabaseStore()
    await database.openDatabase('/a.db')
    expect(useSettingsStore().defaultShortlistPresetId).toBeNull()
    await database.openDatabase('/b.db')
    expect(useSettingsStore().defaultShortlistPresetId).toBe(7)
  })

  it('forgets both when another database is created at the same path', async () => {
    const database = useDatabaseStore()
    await database.openDatabase('/a.db')
    useSettingsStore().defaultShortlistPresetId = 7
    saveViewState('/a.db|case:1', { f: F1 })
    saveViewState('/b.db|case:1', { f: F1 })

    await database.createDatabase('/a.db')

    expect(useSettingsStore().defaultShortlistPresetId).toBeNull()
    expect(loadViewState('/a.db|case:1')).toBeNull()
    expect(loadViewState('/b.db|case:1')).toEqual({ f: F1 })
  })
})
