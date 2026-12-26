/**
 * Pinia store for user preferences / settings
 * Persisted to localStorage so choices survive across sessions.
 */

import { computed, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import { logService } from '../services/LogService'
import { formatError } from '../utils/ipc-result'
import {
  DEFAULT_THEME_PREFERENCE,
  SETTINGS_STORAGE_KEY,
  isThemePreference,
  type ThemePreference
} from '../utils/theme-preference'
import {
  DEFAULT_IMPORT_FIELD_PROFILE,
  IMPORT_FIELD_PROFILE_LIMITS,
  type ImportFieldProfile
} from '../../../shared/config/import-fields.config'
import { useDatabaseStore } from './databaseStore'

const KEEP_UNKNOWN_VALUES = new Set(['all', 'selected', 'none'])

/**
 * Lightweight structural validator matching `ImportFieldProfileSchema` so
 * `settingsStore` does not drag Zod into the eager renderer entry bundle (F-40).
 */
function isValidImportFieldProfile(value: unknown): value is ImportFieldProfile {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const topKeys = Object.keys(record)
  if (topKeys.length !== 2 || !('keepUnknown' in record) || !('fields' in record)) return false
  if (typeof record.keepUnknown !== 'string' || !KEEP_UNKNOWN_VALUES.has(record.keepUnknown)) {
    return false
  }
  const fields = record.fields
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) return false
  const entries = Object.entries(fields as Record<string, unknown>)
  if (entries.length > IMPORT_FIELD_PROFILE_LIMITS.maxFields) return false
  for (const [name, choice] of entries) {
    if (name.length === 0 || name.length > IMPORT_FIELD_PROFILE_LIMITS.maxNameChars) return false
    if (choice === null || typeof choice !== 'object' || Array.isArray(choice)) return false
    const c = choice as Record<string, unknown>
    const choiceKeys = Object.keys(c)
    if (typeof c.keep !== 'boolean') return false
    if (choiceKeys.length === 1) continue
    if (
      choiceKeys.length === 2 &&
      'key' in c &&
      (c.key === undefined ||
        (typeof c.key === 'string' && c.key.length >= 1 && c.key.length <= 64))
    ) {
      continue
    }
    return false
  }
  return true
}

const STORAGE_KEY = SETTINGS_STORAGE_KEY

/**
 * Which tab should be active by default when a CaseView mounts on a
 * non-empty case:
 *
 *   'shortlist' — land on the algorithmic ranked Shortlist view.
 *                 Default; best when the shortlist heuristic matches
 *                 your workflow.
 *   'snv'       — land on the first present per-type tab (SNV/indel
 *                 if the case has them, otherwise the first available
 *                 non-SNV type). Best for users who prefer to start
 *                 from the raw variant table.
 *
 * The preference is enforced by `CaseView.loadTypeCounts`. The
 * Shortlist tab itself is still always shown when at least one
 * variant type is present — this only controls which tab is
 * default-active.
 */
export type DefaultCaseTab = 'shortlist' | 'snv'

interface PersistedSettings {
  itemsPerPage: number
  /** Case/cohort tables size their page to the visible table height ("Auto (fit)"); itemsPerPage then holds the last fit size so a reload starts with it. */
  autoFitPageSize: boolean
  userName: string
  workerThreads: number // 0 = auto (cpus - 1)
  prefetchEnabled: boolean
  defaultCaseTab: DefaultCaseTab
  /** 'system' follows prefers-color-scheme (see utils/theme-preference.ts). */
  themePreference: ThemePreference
  /**
   * Shortlist preset the Shortlist tab preselects, by database path: the same
   * id is another preset in another database. None = the first in the list.
   */
  defaultShortlistPresetIds: Record<string, number>
  /** As stored before it was kept by database: it goes to the one it was chosen in. */
  defaultShortlistPresetId: number | null
  /** Default import field profile (spec §16): which annotation fields imports keep. */
  importFieldProfile: ImportFieldProfile
  /** Desktop: reopen `lastDatabasePath` at startup instead of staying on the default database (#575). */
  reopenLastDatabase: boolean
  /** Last local database the user opened or created (not the startup default). */
  lastDatabasePath: string | null
}

const DEFAULTS: PersistedSettings = {
  itemsPerPage: 25,
  autoFitPageSize: false,
  userName: '',
  workerThreads: 0,
  prefetchEnabled: true,
  defaultCaseTab: 'shortlist',
  themePreference: DEFAULT_THEME_PREFERENCE,
  defaultShortlistPresetIds: {},
  defaultShortlistPresetId: null,
  importFieldProfile: DEFAULT_IMPORT_FIELD_PROFILE,
  reopenLastDatabase: false,
  lastDatabasePath: null
}

function load(): PersistedSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw !== null && raw !== '') {
      const parsed = JSON.parse(raw) as Partial<PersistedSettings>
      const merged = { ...DEFAULTS, ...parsed }
      if (!isThemePreference(merged.themePreference)) {
        merged.themePreference = DEFAULT_THEME_PREFERENCE
      }
      if (!isValidImportFieldProfile(merged.importFieldProfile)) {
        merged.importFieldProfile = DEFAULT_IMPORT_FIELD_PROFILE
      }
      if (typeof merged.reopenLastDatabase !== 'boolean') merged.reopenLastDatabase = false
      if (typeof merged.lastDatabasePath !== 'string') merged.lastDatabasePath = null
      return merged
    }
  } catch (e) {
    logService.warn('Failed to load settings from localStorage: ' + formatError(e), 'settings')
  }
  return { ...DEFAULTS }
}

function save(settings: PersistedSettings): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(settings))
}

export const useSettingsStore = defineStore('settings', () => {
  const persisted = load()

  const itemsPerPage = ref(persisted.itemsPerPage)
  const autoFitPageSize = ref(persisted.autoFitPageSize)
  const userName = ref(persisted.userName)
  const workerThreads = ref(persisted.workerThreads)
  const prefetchEnabled = ref(persisted.prefetchEnabled)
  const defaultCaseTab = ref<DefaultCaseTab>(persisted.defaultCaseTab)
  const themePreference = ref<ThemePreference>(persisted.themePreference)
  const defaultShortlistPresetIds = ref(persisted.defaultShortlistPresetIds)
  const importFieldProfile = ref<ImportFieldProfile>(persisted.importFieldProfile)
  const reopenLastDatabase = ref(persisted.reopenLastDatabase)
  const lastDatabasePath = ref<string | null>(persisted.lastDatabasePath)

  // Typed here because the two stores use each other, and TypeScript infers neither then.
  const database: { readonly currentPath: string | null } = useDatabaseStore()
  function setDefaultShortlistPreset(path: string, id: number | null): void {
    const ids = { ...defaultShortlistPresetIds.value }
    if (id === null) delete ids[path]
    else ids[path] = id
    defaultShortlistPresetIds.value = ids
  }
  /** Of the open database. */
  const defaultShortlistPresetId = computed<number | null>({
    get: () => defaultShortlistPresetIds.value[database.currentPath ?? ''] ?? null,
    set: (id) => setDefaultShortlistPreset(database.currentPath ?? '', id)
  })
  /** Another database was created at this path. */
  const forgetDatabase = (path: string): void => setDefaultShortlistPreset(path, null)

  // The database last opened by the user, else the startup one, once it is known.
  let unassignedPresetId = persisted.defaultShortlistPresetId
  watch(
    () => database.currentPath,
    (path) => {
      if (path === null || unassignedPresetId === null) return
      setDefaultShortlistPreset(persisted.lastDatabasePath ?? path, unassignedPresetId)
      unassignedPresetId = null
    },
    { immediate: true, flush: 'sync' }
  )

  // Auto-persist on change
  watch(
    [
      itemsPerPage,
      autoFitPageSize,
      userName,
      workerThreads,
      prefetchEnabled,
      defaultCaseTab,
      themePreference,
      defaultShortlistPresetIds,
      importFieldProfile,
      reopenLastDatabase,
      lastDatabasePath
    ],
    () => {
      save({
        itemsPerPage: itemsPerPage.value,
        autoFitPageSize: autoFitPageSize.value,
        userName: userName.value,
        workerThreads: workerThreads.value,
        prefetchEnabled: prefetchEnabled.value,
        defaultCaseTab: defaultCaseTab.value,
        themePreference: themePreference.value,
        defaultShortlistPresetIds: defaultShortlistPresetIds.value,
        defaultShortlistPresetId: unassignedPresetId,
        importFieldProfile: importFieldProfile.value,
        reopenLastDatabase: reopenLastDatabase.value,
        lastDatabasePath: lastDatabasePath.value
      })
    }
  )

  return {
    itemsPerPage,
    autoFitPageSize,
    userName,
    workerThreads,
    prefetchEnabled,
    defaultCaseTab,
    themePreference,
    defaultShortlistPresetId,
    importFieldProfile,
    reopenLastDatabase,
    lastDatabasePath,
    forgetDatabase
  }
})
