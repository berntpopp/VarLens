import type { DatabaseOverview } from '../../types/database-overview'
import type { IpcResult } from '../../types/errors'
import type {
  PostgresConnectionProfileInput,
  PostgresConnectionProfilePublic,
  PostgresConnectionProfileSaveInput,
  PostgresConnectionTestResult,
  PostgresHealthDiagnosticResult
} from '../../types/postgres-profile'
import type { StorageCapabilities } from '../../types/storage-capabilities'

/**
 * Whether the drive with the open database file answers. `slow`: everything still waits
 * for it. `lost`: calls that need the database are refused until it answers again.
 */
export type DatabaseDriveState = 'answers' | 'slow' | 'lost'

export interface DatabaseInfo {
  /**
   * Names this opening of the database (desktop only). Never used twice in one
   * process, also not for the same file: a call that may write carries the name of
   * the one the page shows, and main refuses it when that is not the open one.
   */
  sessionId?: string
  /** Missing when it answers, and for databases that are no file. */
  drive?: DatabaseDriveState
  path: string
  name: string
  encrypted: boolean
  /**
   * True when this is a currently-open, plaintext, local SQLite database --
   * i.e. it is eligible for the `migrateToEncrypted` action. Absent/false for
   * encrypted databases and for non-SQLite (e.g. PostgreSQL) sessions.
   */
  unencryptedMigratable?: boolean
  /**
   * True when the currently-open database has a key-store registry entry
   * for its path -- i.e. it was created encrypted-by-default, or migrated
   * to encrypted, so its SQLCipher key is a key-store-managed DEK. Managed
   * databases must use `setRecoveryPassphrase` instead of the legacy
   * `rekey` action: `rekey` (`PRAGMA rekey`) changes the live SQLCipher key
   * directly without updating the key-store's wrapped DEK, which would
   * desynchronize the two and make the database unopenable. Absent/false
   * for explicit-user-password databases, unencrypted databases, and
   * non-SQLite sessions.
   */
  keyManaged?: boolean
}

export interface DatabaseOpenResult {
  success: boolean
  needsPassword?: boolean
  /**
   * Set on a `create` call when no password/DEK could be minted transparently
   * (safeStorage unavailable). The caller must collect a passphrase from the
   * user and re-call `create(path, undefined, setupPassphrase)`.
   */
  needsPassphraseSetup?: boolean
  error?: string
  /** The database is open, but something that belongs to it could not be done. */
  warning?: string
  info?: DatabaseInfo
}

export interface RecentDatabase {
  path: string
  name: string
  lastOpened: number
}

export interface DatabaseActionResult {
  success: boolean
}

export interface MigrateToEncryptedOptions {
  /**
   * Must be `true` -- migration is only ever performed with explicit user
   * consent. Never inferred or defaulted; a request without consent is
   * refused before anything is touched.
   */
  consent: boolean
  /**
   * Recovery passphrase for the migrated database's key.
   *  - REQUIRED when no OS keyring (safeStorage) is available -- the DEK is
   *    then wrapped ONLY by this passphrase.
   *  - OPTIONAL (but strongly encouraged) when a keyring is available -- it
   *    is set as an additional recovery wrap on the managed key, so keyring
   *    loss (e.g. OS reinstall) does not make the data unrecoverable.
   */
  recoveryPassphrase?: string
}

export interface MigrateToEncryptedResult {
  success: boolean
  error?: string
  /** Path to the plaintext backup kept alongside the database after a successful migration. */
  backupPath?: string
  /** Whether a recovery passphrase is now set on the migrated key. */
  recoveryPassphraseSet?: boolean
  /** Whether the optional portable recovery sidecar was durably written. */
  sidecarWritten?: boolean
  /** The database is encrypted and open, but something else could not be done. */
  warning?: string
  info?: DatabaseInfo
}

export interface SetRecoveryPassphraseResult {
  success: boolean
  error?: string
  /** Whether a recovery passphrase is now set on the current database's key. */
  recoveryPassphraseSet?: boolean
  /**
   * Whether the portable recovery sidecar (`<db>.varlens-recovery.json`) was
   * written alongside the database. A `false` here (with `success: true`)
   * means the passphrase wrap itself succeeded but its on-disk escrow copy
   * did not -- the recovery passphrase still works on this machine, but the
   * database is not yet portable to another machine/registry.
   */
  sidecarWritten?: boolean
}

export interface DatabaseDomainContract {
  selectFile: () => Promise<IpcResult<string | null>>
  selectSaveLocation: (defaultName: string) => Promise<IpcResult<string | null>>
  open: (path: string, password?: string) => Promise<IpcResult<DatabaseOpenResult>>
  /**
   * `setupPassphrase` is only used to complete the safeStorage-unavailable
   * fallback signalled by a prior `create` call's `needsPassphraseSetup`.
   * It wraps a freshly generated DEK -- it is never itself the SQLCipher key.
   */
  create: (
    path: string,
    password?: string,
    setupPassphrase?: string
  ) => Promise<IpcResult<DatabaseOpenResult>>
  /**
   * Before a switch (answered by the preload, not by main): true once every save on
   * its way is answered, false when that takes too long.
   */
  finishWrites: () => Promise<IpcResult<boolean>>
  /**
   * The page shows this session (`DatabaseInfo.sessionId`) and nothing of another one
   * any more. What it writes from here on is meant for it, and calls made before are
   * answered with an error (by the preload). `isSameData`: the views stayed, as the
   * same data is open as before, or it only became known which.
   */
  viewsReplaced: (sessionId: string, isSameData?: boolean) => Promise<IpcResult<void>>
  /** The user does not want to wait: an `open` or `create` on its way opens nothing any more. */
  cancelSwitch: () => Promise<IpcResult<void>>
  /** Returns how to unsubscribe. */
  onDriveState: (callback: (state: DatabaseDriveState) => void) => () => void
  /**
   * The app or its window is about to end; `save` resolves once nothing that was typed is
   * unsaved. Until then the user is asked, and may come back. Returns how to unsubscribe.
   */
  onQuit: (save: () => Promise<void>) => () => void
  rekey: (newPassword: string) => Promise<IpcResult<DatabaseActionResult>>
  /**
   * Migrate the currently-open, plaintext SQLite database to encrypted-at-rest.
   * Requires explicit consent; see `MigrateToEncryptedOptions`. Reversible:
   * a plaintext backup is kept until the caller explicitly deletes it via
   * `deletePlaintextBackup`.
   */
  migrateToEncrypted: (
    options: MigrateToEncryptedOptions
  ) => Promise<IpcResult<MigrateToEncryptedResult>>
  /**
   * Delete a plaintext backup produced by a prior `migrateToEncrypted` call.
   * Only accepts a path that matches the currently-open database's backup
   * naming pattern -- cannot target an arbitrary file.
   */
  deletePlaintextBackup: (backupPath: string) => Promise<IpcResult<DatabaseActionResult>>
  /**
   * Set (or replace) a recovery passphrase on the CURRENTLY OPEN database's
   * managed key. Non-destructive: envelope-wraps the SAME DEK -- unlike
   * `rekey`, it never changes the live SQLCipher key. Also writes the escrow
   * recovery sidecar next to the database file. Requires a currently open,
   * key-store-managed database; gated to the current session's path (no path
   * parameter -- there is nothing for a caller to spoof).
   */
  setRecoveryPassphrase: (passphrase: string) => Promise<IpcResult<SetRecoveryPassphraseResult>>
  info: () => Promise<IpcResult<DatabaseInfo | null>>
  capabilities: () => Promise<IpcResult<StorageCapabilities>>
  postgresDiagnostics: () => Promise<IpcResult<PostgresHealthDiagnosticResult>>
  postgresProfilesList: () => Promise<IpcResult<PostgresConnectionProfilePublic[]>>
  postgresProfileSave: (
    input: PostgresConnectionProfileSaveInput
  ) => Promise<IpcResult<PostgresConnectionProfilePublic>>
  postgresProfileRemove: (profileId: string) => Promise<IpcResult<DatabaseActionResult>>
  postgresProfileTest: (
    input: PostgresConnectionProfileInput
  ) => Promise<IpcResult<PostgresConnectionTestResult>>
  postgresProfileOpen: (profileId: string) => Promise<IpcResult<DatabaseOpenResult>>
  recentList: () => Promise<IpcResult<RecentDatabase[]>>
  getOverview: () => Promise<IpcResult<DatabaseOverview>>
  removeRecent: (path: string) => Promise<IpcResult<DatabaseActionResult>>
  deleteFile: (path: string) => Promise<IpcResult<DatabaseActionResult>>
  showInFolder: (path: string) => Promise<IpcResult<DatabaseActionResult>>
}
