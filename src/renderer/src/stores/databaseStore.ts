/**
 * Pinia store for database selection and management
 * Manages current database state, recent databases, and database operations
 */

import { computed, nextTick, ref } from 'vue'
import { defineStore } from 'pinia'
import type { DatabaseOpenResult, RecentDatabase, WindowAPI } from '../../../shared/types/api'
import { unwrapIpcResult } from '../../../shared/types/errors'
import type {
  DatabaseDriveState,
  DatabaseInfo,
  MigrateToEncryptedOptions,
  MigrateToEncryptedResult,
  SetRecoveryPassphraseResult
} from '../../../shared/ipc/domains/database'
import type {
  PostgresConnectionProfileInput,
  PostgresConnectionProfilePublic,
  PostgresConnectionProfileSaveInput,
  PostgresConnectionTestResult
} from '../../../shared/types/postgres-profile'
import { useCapabilityStore } from './capabilityStore'
import { reportShownDatabase, switchDatabase, type DatabaseSwitch } from './database-switch'
import { useSettingsStore } from './settingsStore'
import { logService } from '../services/LogService'
import { formatError } from '../utils/ipc-result'
import { forgetViewStates } from '../utils/url-state/view-state-memory'

const fileName = (path: string): string => path.split(/[\\/]/).pop() ?? path

/** Lazy accessor for window.api -- avoids import-time evaluation */
function getApi(): WindowAPI {
  if (typeof window === 'undefined' || typeof window.api === 'undefined') {
    throw new Error('Database store requires Electron API (window.api)')
  }
  return window.api
}

/**
 * Database store using setup store pattern
 */
export const useDatabaseStore = defineStore('database', () => {
  // Desktop-only methods (local files, encryption, Postgres profiles) are gated
  // on the capability document; see src/shared/ipc/parity-manifest/core.ts.
  const capabilityStore = useCapabilityStore()
  const { requireCapability } = capabilityStore

  // State
  /**
   * Identity of the open database for the query cache: bumped every time a
   * database is published or goes away. Paths cannot serve, since a database
   * can be recreated at the same path and the web workspace has none.
   */
  const revision = ref(0)
  /**
   * What shows the contents of a database is keyed by this (App.vue), so that
   * nothing chosen in one is still there in the next, where its ids belong to
   * other cases. Unlike `revision` it stays when the startup database becomes known.
   */
  const databaseKey = computed(() => Math.max(1, revision.value))
  const currentPath = ref<string | null>(null)
  const currentName = ref<string>('')
  const isEncrypted = ref<boolean>(false)
  const unencryptedMigratable = ref<boolean>(false)
  /**
   * True when the current database has a key-store registry entry --
   * created encrypted-by-default, or migrated to encrypted. Gates the
   * "Change Password..." action in `DatabasePicker.vue`: a managed
   * database's `PRAGMA rekey` would desynchronize the live SQLCipher key
   * from the key-store's wrapped DEK, so managed databases must use
   * "Set Recovery Passphrase..." instead. See `rekeyDatabase` in
   * `database-lifecycle-logic.ts`.
   */
  const keyManaged = ref<boolean>(false)
  /** Whether the drive with the open file answers; DriveNotice.vue shows it. */
  const drive = ref<DatabaseDriveState>('answers')
  const isLoading = ref<boolean>(false)
  const recentDatabases = ref<RecentDatabase[]>([])
  /** Storage-backend flags from the capability document (null until loaded). */
  const capabilities = computed(() => capabilityStore.storage)
  const postgresProfiles = ref<PostgresConnectionProfilePublic[]>([])
  const isTestingPostgres = ref<boolean>(false)
  /** The startup "reopen last database" option switched databases; the shell refreshes on it. */
  const reopenedAtStartup = ref<boolean>(false)
  /** The views of the last database go away and those of the next one do not come yet. */
  const isReplacingViews = ref<boolean>(false)
  /**
   * No view is shown then. Also at startup, until the last database was reopened or
   * could not be: no cases of the default database are shown before those of that one.
   */
  const isReopening = computed(() => {
    const settings = useSettingsStore()
    const isStarting =
      !isStartupSettled.value && settings.reopenLastDatabase && settings.lastDatabasePath !== null
    return isStarting || isReplacingViews.value
  })
  const isStartupSettled = ref<boolean>(false)
  /** The database is open, but something that belongs to it could not be done. */
  const openWarning = ref<string | null>(null)
  /** The `sessionId` of what is shown. */
  let shownSession: string | null = null
  let startupReopenTried = false
  /** Desktop started (or was left) without a database; revision 0 = info not loaded yet. */
  const noDatabaseOpen = computed(
    () =>
      capabilityStore.canUse('localDatabaseFiles') &&
      revision.value > 0 &&
      currentPath.value === null
  )

  // Actions

  /**
   * Applies a `DatabaseInfo` snapshot to the current-database state refs. The
   * revision comes last: the shell drops the old database's state on it at once.
   * It stays when the same data is open as before, with the same ids.
   */
  function applyInfo(info: DatabaseInfo, isSameData = false): void {
    currentPath.value = info.path
    currentName.value = info.name
    isEncrypted.value = info.encrypted
    unencryptedMigratable.value = info.unencryptedMigratable ?? false
    keyManaged.value = info.keyManaged ?? false
    drive.value = info.drive ?? 'answers'
    if (!isSameData) revision.value++
  }

  /**
   * Resolves when only this database is shown (null: none). What the old views still
   * write while they go away is meant for the last one, and what the new ones ask as
   * they come for this one: the preload is told in between.
   */
  async function showInfo(info: DatabaseInfo | null, isSameData = false): Promise<void> {
    const isStartup = revision.value === 0
    const keepsViews = isSameData || isStartup
    if (!keepsViews) {
      isReplacingViews.value = true
      await nextTick()
    }
    const reported = reportShownDatabase(getApi(), info?.sessionId, keepsViews)
    shownSession = info?.sessionId ?? null
    if (info) {
      applyInfo(info, isSameData)
    } else {
      currentPath.value = null
      currentName.value = ''
      isEncrypted.value = false
      unencryptedMigratable.value = false
      keyManaged.value = false
      drive.value = 'answers'
      revision.value++
    }
    isReplacingViews.value = false
    await reported
    await nextTick()
  }

  /**
   * Asks main which database is open, and shows it if it is another one than the page
   * shows: after anything that failed on the way to another database.
   */
  async function showOpenDatabase(isSameData = false): Promise<boolean> {
    const info = unwrapIpcResult(await getApi().database.info())
    if ((info?.sessionId ?? null) === shownSession) return false
    await showInfo(info, isSameData && info?.path === currentPath.value)
    await loadAfterSwitch()
    return true
  }

  /**
   * After an encryption that lasted longer than its drive did, main may have the
   * database open again that the page took for closed: so it is asked.
   */
  async function setDrive(state: DatabaseDriveState): Promise<void> {
    const wasLost = drive.value === 'lost' || currentPath.value === null
    if (currentPath.value !== null) drive.value = state
    if (state === 'answers' && wasLost && !isLoading.value) await showOpenDatabase(true)
  }

  async function fetchInfo(): Promise<void> {
    try {
      await loadInfo()
      if (!startupReopenTried) {
        startupReopenTried = true
        await reopenLastDatabase()
      }
    } finally {
      isStartupSettled.value = true
    }
  }

  async function loadInfo(): Promise<void> {
    await showInfo(unwrapIpcResult(await getApi().database.info()))
    await loadCapabilities()
    await fetchRecent()
  }

  /**
   * #575: after the first info load, reopen the database the user last opened.
   * Only the OS-keyring key is tried (no password is ever passed), so a locked
   * or missing database just leaves the startup default open — never a prompt.
   */
  async function reopenLastDatabase(): Promise<void> {
    const settings = useSettingsStore()
    const path = settings.lastDatabasePath
    if (!settings.reopenLastDatabase || path === null || path === currentPath.value) return
    if (!capabilityStore.canUse('localDatabaseFiles')) return
    try {
      const result = await openDatabase(path)
      if (result.success) reopenedAtStartup.value = true
      else {
        const reason = result.needsPassword === true ? 'needs a password' : (result.error ?? '')
        logService.info(`Not reopening last database (${reason}); staying on default`, 'database')
      }
    } catch (e) {
      logService.warn('Reopening last database failed: ' + formatError(e), 'database')
    }
  }

  async function fetchRecent(): Promise<void> {
    // The hosted web workspace has no local recent-files list.
    if (!capabilityStore.canUse('localDatabaseFiles')) {
      recentDatabases.value = []
      return
    }
    recentDatabases.value = unwrapIpcResult(await getApi().database.recentList())
  }

  /** Reload the capability document (storage flags change with the open database). */
  async function loadCapabilities(): Promise<void> {
    await capabilityStore.load()
  }

  async function fetchPostgresProfiles(): Promise<void> {
    if (!capabilityStore.canUse('postgresProfiles')) {
      postgresProfiles.value = []
      return
    }
    postgresProfiles.value = unwrapIpcResult(await getApi().database.postgresProfilesList())
  }

  async function savePostgresProfile(
    input: PostgresConnectionProfileSaveInput
  ): Promise<PostgresConnectionProfilePublic> {
    requireCapability('postgresProfiles')
    const profile = unwrapIpcResult(await getApi().database.postgresProfileSave(input))
    await fetchPostgresProfiles()
    return profile
  }

  async function removePostgresProfile(profileId: string): Promise<{ success: boolean }> {
    requireCapability('postgresProfiles')
    const result = unwrapIpcResult(await getApi().database.postgresProfileRemove(profileId))
    await fetchPostgresProfiles()
    return result
  }

  async function testPostgresProfile(
    input: PostgresConnectionProfileInput
  ): Promise<PostgresConnectionTestResult> {
    requireCapability('postgresProfiles')
    isTestingPostgres.value = true
    try {
      return unwrapIpcResult(await getApi().database.postgresProfileTest(input))
    } finally {
      isTestingPostgres.value = false
    }
  }

  async function loadAfterSwitch(): Promise<void> {
    await loadCapabilities()
    await fetchRecent()
  }

  async function runSwitch(
    database: string,
    open: DatabaseSwitch['open'],
    beforeShow: (info: DatabaseInfo) => void
  ): Promise<DatabaseOpenResult> {
    isLoading.value = true
    openWarning.value = null
    try {
      const result = await switchDatabase(getApi(), {
        database,
        open,
        show: async ({ info, warning }) => {
          if (!info) return
          openWarning.value = warning ?? null
          beforeShow(info)
          await showInfo(info)
        },
        showOpenDatabase
      })
      if (result.success) await loadAfterSwitch()
      return result
    } finally {
      isLoading.value = false
    }
  }

  async function openDatabase(path: string, password?: string): Promise<DatabaseOpenResult> {
    requireCapability('localDatabaseFiles')
    return runSwitch(
      fileName(path),
      async () => unwrapIpcResult(await getApi().database.open(path, password)),
      (info) => (useSettingsStore().lastDatabasePath = info.path)
    )
  }

  async function createDatabase(
    path: string,
    password?: string,
    setupPassphrase?: string
  ): Promise<DatabaseOpenResult> {
    requireCapability('localDatabaseFiles')
    return runSwitch(
      fileName(path),
      async () => unwrapIpcResult(await getApi().database.create(path, password, setupPassphrase)),
      (info) => {
        // Of a database that was at this path before.
        forgetViewStates(info.path)
        useSettingsStore().forgetDatabase(info.path)
        useSettingsStore().lastDatabasePath = info.path
      }
    )
  }

  async function openPostgresProfile(profileId: string): Promise<DatabaseOpenResult> {
    requireCapability('postgresProfiles')
    const profile = postgresProfiles.value.find(({ id }) => id === profileId)
    const result = await runSwitch(
      profile?.name ?? 'PostgreSQL',
      async () => unwrapIpcResult(await getApi().database.postgresProfileOpen(profileId)),
      // ponytail: only local files are reopened at startup; a profile clears the memory.
      () => (useSettingsStore().lastDatabasePath = null)
    )
    if (result.success) await fetchPostgresProfiles()
    return result
  }

  async function selectFile(): Promise<string | null> {
    requireCapability('localDatabaseFiles')
    return unwrapIpcResult(await getApi().database.selectFile())
  }

  async function selectSaveLocation(defaultName: string): Promise<string | null> {
    requireCapability('localDatabaseFiles')
    return unwrapIpcResult(await getApi().database.selectSaveLocation(defaultName))
  }

  async function changePassword(
    newPassword: string
  ): Promise<{ success: boolean; error?: string }> {
    requireCapability('databaseEncryption')
    return unwrapIpcResult(await getApi().database.rekey(newPassword))
  }

  /**
   * Migrate the currently-open plaintext database to encrypted-at-rest.
   * Requires explicit consent (`options.consent === true`). On success,
   * refreshes the current-database state (now encrypted) and the recent
   * list. The views stay: it is the same data with the same ids.
   */
  async function migrateToEncrypted(
    options: MigrateToEncryptedOptions
  ): Promise<MigrateToEncryptedResult> {
    requireCapability('databaseEncryption')
    isLoading.value = true
    openWarning.value = null
    try {
      const result = unwrapIpcResult(await getApi().database.migrateToEncrypted(options))
      if (result.success && result.info) {
        openWarning.value = result.warning ?? null
        await showInfo(result.info, true)
        await loadAfterSwitch()
      } else {
        await showOpenDatabase(true)
      }
      return result
    } catch (error) {
      await showOpenDatabase(true)
      throw error
    } finally {
      isLoading.value = false
    }
  }

  /** Delete a plaintext backup produced by a prior `migrateToEncrypted` call. */
  async function deletePlaintextBackup(backupPath: string): Promise<{ success: boolean }> {
    requireCapability('databaseEncryption')
    return unwrapIpcResult(await getApi().database.deletePlaintextBackup(backupPath))
  }

  /**
   * Set (or replace) a recovery passphrase on the current database's managed
   * key. Non-destructive -- unlike `changePassword`, this never re-keys the
   * live database; it only envelope-wraps the existing DEK and writes the
   * portable recovery sidecar. Throws (via `unwrapIpcResult`) a typed error
   * for databases with no managed key (explicit-password or unencrypted).
   */
  async function setRecoveryPassphrase(passphrase: string): Promise<SetRecoveryPassphraseResult> {
    requireCapability('databaseEncryption')
    return unwrapIpcResult(await getApi().database.setRecoveryPassphrase(passphrase))
  }

  return {
    revision,
    databaseKey,
    isReopening,
    isReplacingViews,
    isStartupSettled,
    openWarning,
    currentPath,
    currentName,
    isEncrypted,
    unencryptedMigratable,
    keyManaged,
    drive,
    isLoading,
    recentDatabases,
    capabilities,
    postgresProfiles,
    isTestingPostgres,
    reopenedAtStartup,
    noDatabaseOpen,
    fetchInfo,
    setDrive,
    fetchRecent,
    loadCapabilities,
    fetchPostgresProfiles,
    savePostgresProfile,
    removePostgresProfile,
    testPostgresProfile,
    openDatabase,
    createDatabase,
    openPostgresProfile,
    selectFile,
    selectSaveLocation,
    changePassword,
    migrateToEncrypted,
    deletePlaintextBackup,
    setRecoveryPassphrase
  }
})

/**
 * For an answer that may come after another database was opened: call it with
 * the request, and ask the returned function when the answer is there.
 */
export function openDatabaseCheck(): () => boolean {
  const database = useDatabaseStore()
  const key = database.databaseKey
  return () => database.databaseKey === key
}
