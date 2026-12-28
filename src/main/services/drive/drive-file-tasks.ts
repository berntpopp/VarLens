/**
 * What `file-worker.ts` does with files, by name. Most of it is synchronous, so none of
 * it may be called in the Electron main process; ask with `onDrive` instead.
 *
 * Nothing here opens a database file that VarLens has open: on Linux and macOS closing it
 * again would drop the locks that SQLite holds on it for the whole process. The exception
 * is `detectEncryption`, through SQLite, which knows of its other connections.
 */
import Database from 'better-sqlite3-multiple-ciphers'
import {
  closeSync,
  existsSync,
  opendirSync,
  openSync,
  readSync,
  rmSync,
  statfsSync,
  statSync
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DATABASE_CONFIG } from '../../../shared/config'
import { DatabaseError } from '../../database/errors'
import { fsyncContainingDirectory } from '../../database/fs-durability'
import {
  readRecoverySidecar,
  removeRecoverySidecar,
  writeRecoverySidecar,
  type RecoverySidecar
} from '../../database/recovery-sidecar'
import { FileNotOpenedError, openingError } from '../../database/opening-error'
import { quoteSqlLiteral } from '../../database/journal-mode'
import { removeRekeyLeftovers } from '../../database/rekeyed-copy'
import { assertNotHexLiteralKey } from '../../database/sqlcipher-key-guard'
import { isCannotOpenError, isNotADatabaseError } from '../../database/sqlite-error'
import type { ExistingDatabaseBinding } from '../database-session-lock'
import { InvalidParametersError } from '../../ipc/errors'
import { readPathFacts, realPathOf, tryRealpath } from '../../security/path-facts'
import { beginChange } from './change-gate'
import { USER_FILE_TASKS } from './user-file-tasks'

const COMPANIONS = ['-wal', '-shm']

/** What the last removal left behind although it should have removed it, with the reason. */
export type Leftover = { suffix: string; reason: string }

export const DRIVE_FILE_TASKS = {
  ...USER_FILE_TASKS,

  /**
   * Asks the drive itself: what the computer remembers of a file (`stat`) would also be
   * answered for a while after the server is gone. Fails when the folder is gone.
   */
  touch(path: string): void {
    const folder = dirname(tryRealpath(path) ?? path)
    statfsSync(folder)
    try {
      const entries = opendirSync(folder)
      try {
        entries.readSync()
      } finally {
        entries.closeSync()
      }
    } catch (error) {
      // A folder that one may use but not list answered as well.
      const { code } = error as NodeJS.ErrnoException
      if (code !== 'EACCES' && code !== 'EPERM') throw error
    }
  },

  /** False also when the folder is gone: the drive was disconnected. */
  hasFile: (path: string): boolean => existsSync(path),

  fileSize: (path: string): number => statSync(path).size,

  pathFacts: readPathFacts,

  /** Each path without links; what is not there yet may be in a linked folder. */
  realPaths: (path: string, others: string[] = []): string[] =>
    [path, ...others].map((each) => realPathOf(resolve(each))),

  readRecoverySidecar: (path: string): RecoverySidecar | null => readRecoverySidecar(path),

  writeRecoverySidecar: (path: string, passWrap: RecoverySidecar['passWrap']): void =>
    writeRecoverySidecar(path, passWrap, beginChange),

  removeRecoverySidecar: (path: string): void => removeRecoverySidecar(path),

  detectEncryption,

  readPlatformBinding,

  removeRekeyLeftovers: (path: string): void => removeRekeyLeftovers(path, beginChange),

  /** A database that was just created and is not wanted. */
  removeNewDatabase(path: string): void {
    for (const suffix of ['', ...COMPANIONS]) rmSync(path + suffix, { force: true })
  },

  /**
   * `existed` is false when there was no such file in its folder. Without the folder it fails:
   * the drive may only be disconnected, and the database needs its stored key again.
   */
  deleteDatabase(path: string): { existed: boolean; leftovers: Leftover[] } {
    statSync(dirname(path))
    if (statSync(path, { throwIfNoEntry: false }) === undefined) {
      return { existed: false, leftovers: [] }
    }
    beginChange()
    rmSync(path)
    const leftovers: Leftover[] = []
    for (const suffix of COMPANIONS) {
      try {
        rmSync(path + suffix, { force: true })
      } catch (error) {
        leftovers.push({ suffix, reason: error instanceof Error ? error.message : String(error) })
      }
    }
    return { existed: true, leftovers }
  },

  /**
   * Companions with patient data first: if one stays, so does the backup, and the user
   * is not told that everything is gone. False when there was no such file.
   */
  deleteBackup(path: string): boolean {
    if (!existsSync(path)) return false
    beginChange()
    for (const suffix of [...COMPANIONS, '']) rmSync(path + suffix, { force: true })
    fsyncContainingDirectory(path)
    return true
  }
}

export type DriveFileTask = keyof typeof DRIVE_FILE_TASKS

function detectEncryption(dbPath: string): { needsPassword: boolean } {
  let testDb: Database.Database | null = null
  try {
    // Raw read-only probe: never creates a missing file, never migrates.
    testDb = new Database(dbPath, { fileMustExist: true, readonly: true })
    testDb.prepare('SELECT count(*) FROM sqlite_master').get()
    return { needsPassword: false }
  } catch (error) {
    if (isNotADatabaseError(error)) {
      assertNoPlaintextSignature(dbPath)
      return { needsPassword: true }
    }
    if (isCannotOpenError(error)) throw new FileNotOpenedError(error)
    throw new DatabaseError(
      `Failed to read database at ${dbPath}`,
      error instanceof Error ? error : undefined
    )
  } finally {
    testDb?.close()
  }
}

function readPlatformBinding(dbPath: string, key?: string): ExistingDatabaseBinding {
  let db: Database.Database | null = null
  try {
    if (key !== undefined && key !== '') assertNotHexLiteralKey(key)
    db = new Database(dbPath, { fileMustExist: true, readonly: true })
    if (key !== undefined && key !== '') {
      db.pragma(`key='${quoteSqlLiteral(key)}'`)
    }
    db.pragma(`busy_timeout = ${DATABASE_CONFIG.BUSY_TIMEOUT_MS}`)
    const hasSettings = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'database_settings'")
      .get()
    if (hasSettings === undefined) {
      return { isAccountsEnabled: false, platformIdentity: undefined }
    }
    const rows = db
      .prepare(
        "SELECT key, value FROM database_settings WHERE key IN ('accounts_enabled', 'platform_identity')"
      )
      .all() as Array<{ key: string; value: string }>
    let isAccountsEnabled = false
    let platformIdentity: string | undefined
    for (const row of rows) {
      if (row.key === 'accounts_enabled') isAccountsEnabled = row.value === 'true'
      else if (row.key === 'platform_identity') platformIdentity = row.value
    }
    return { isAccountsEnabled, platformIdentity }
  } catch (error) {
    throw openingError(error, { dbPath, encryptionKey: key })
  } finally {
    db?.close()
  }
}

/** "Not a database" from a file with a known plaintext header: damaged, not encrypted. */
function assertNoPlaintextSignature(dbPath: string): void {
  const head = Buffer.alloc(16)
  const fd = openSync(dbPath, 'r')
  try {
    readSync(fd, head, 0, head.length, 0)
  } finally {
    closeSync(fd)
  }
  // ponytail: only known signatures; random garbage still looks like ciphertext.
  if (
    DATABASE_CONFIG.NON_DATABASE_SIGNATURES.some((sig) => head.toString('latin1').startsWith(sig))
  ) {
    throw new InvalidParametersError(
      `Not an encrypted database (plaintext header): ${dbPath}`,
      DATABASE_CONFIG.MESSAGES.NOT_A_DATABASE
    )
  }
}
