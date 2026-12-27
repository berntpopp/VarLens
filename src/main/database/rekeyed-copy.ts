/**
 * A password change as "build a copy under the new key, then swap it in".
 *
 * `PRAGMA rekey` on the live file takes as long as the database is large and
 * leaves a half-written file behind if it is cut off. Here it only ever runs on
 * a disposable copy, so until the final rename the database is untouched and
 * opens with the old password, whatever fails or is killed.
 *
 * Runs in `migration-worker.ts`: no MainLogger / Electron imports.
 */
import Database from 'better-sqlite3-multiple-ciphers'
import { copyFileSync, existsSync, linkSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { fsyncContainingDirectory, fsyncFile } from './fs-durability'
import { quoteSqlLiteral, requestDeleteJournalMode } from './journal-mode'
import { assertNotHexLiteralKey } from './sqlcipher-key-guard'

export interface RekeyedCopyParams {
  /** The database, which nobody has open. */
  dbPath: string
  /** Absent for a plaintext database. */
  oldKey?: string
  /** Empty for a plaintext copy. */
  newKey: string
}

const copyPath = (dbPath: string): string => `${dbPath}.varlens-rekey.tmp`
const previousPath = (dbPath: string): string => `${dbPath}.varlens-rekey-old`

/** Remove what a password change that was cut off left behind. Best effort: the next open retries. */
export function removeRekeyLeftovers(
  dbPath: string,
  beforeRemoval: () => void = () => undefined
): void {
  const file = existsSync(dbPath) ? realpathSync(dbPath) : dbPath
  beforeRemoval()
  for (const base of [copyPath(file), previousPath(file)]) {
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      try {
        rmSync(base + suffix, { force: true })
      } catch {
        // Held open by a virus scanner, or the folder is read-only.
      }
    }
  }
}

function openWithKey(path: string, key: string | undefined): Database.Database {
  const db = new Database(path, { fileMustExist: true })
  if (key !== undefined && key !== '') db.pragma(`key='${quoteSqlLiteral(key)}'`)
  return db
}

export interface PreparedRekey {
  /** Replaces the database with the copy; on failure it stays as it was. */
  swap: () => void
  discard: () => void
}

/**
 * The long part of a password change. Until one of the returned functions is called, the
 * database can be read by others but not written: a write would be missing in the copy.
 */
export function prepareRekey(params: RekeyedCopyParams): PreparedRekey {
  const dbPath = realpathSync(params.dbPath)
  const { oldKey, newKey } = params
  const db = openWithKey(dbPath, oldKey)
  const discard = (): void => {
    removeRekeyLeftovers(dbPath)
    if (db.open) db.close()
  }
  try {
    if (requestDeleteJournalMode(db) !== 'delete') throw new Error('database is locked')
    const version = db.pragma('data_version', { simple: true })
    buildRekeyedCopy({ dbPath, oldKey, newKey })
    return {
      discard,
      swap: () => {
        try {
          if (db.pragma('data_version', { simple: true }) !== version) {
            throw new Error('The database was changed by another program')
          }
          db.close()
          swapInRekeyedCopy(dbPath, () => {
            const reopened = openWithKey(dbPath, newKey)
            try {
              reopened.prepare('SELECT count(*) FROM sqlite_master').get()
            } finally {
              reopened.close()
            }
          })
        } catch (error) {
          discard()
          throw error
        }
      }
    }
  } catch (error) {
    discard()
    throw error
  }
}

/** Build and check the copy under `newKey`; `swapInRekeyedCopy` takes it. */
function buildRekeyedCopy({ dbPath, oldKey, newKey }: RekeyedCopyParams): void {
  assertNotHexLiteralKey(newKey)
  const target = copyPath(dbPath)
  removeRekeyLeftovers(dbPath)
  // Keeps every other writer out until the copy is complete and checked.
  const source = openWithKey(dbPath, oldKey)
  try {
    source.exec('BEGIN IMMEDIATE')
    if (existsSync(`${dbPath}-wal`)) throw new Error('The database is in use by another program')
    copyFileSync(dbPath, target)

    const copy = openWithKey(target, oldKey)
    try {
      // No rollback journal: the copy is thrown away on failure.
      copy.unsafeMode()
      copy.pragma('journal_mode = OFF')
      copy.pragma('synchronous = OFF')
      copy.pragma(`rekey='${quoteSqlLiteral(newKey)}'`)
    } finally {
      copy.close()
    }

    const check = openWithKey(target, newKey)
    try {
      const result = check.pragma('quick_check(1)', { simple: true }) as string
      if (result !== 'ok') throw new Error(`The re-encrypted copy is damaged: ${result}`)
    } finally {
      check.close()
    }
    fsyncFile(target)
  } catch (error) {
    removeRekeyLeftovers(dbPath)
    throw error
  } finally {
    source.close()
  }
}

/**
 * Replace the (closed) database with its re-keyed copy. `reopen` must open and
 * read it; when that throws, the previous file is put back.
 */
export function swapInRekeyedCopy(dbPath: string, reopen: () => void): void {
  const previous = previousPath(dbPath)
  let canUndo = true
  try {
    linkSync(dbPath, previous)
  } catch {
    // No hard links here (FAT, some network shares): the checked copy must do.
    canUndo = false
  }
  try {
    renameSync(copyPath(dbPath), dbPath)
    fsyncContainingDirectory(dbPath)
    reopen()
  } catch (error) {
    if (canUndo) renameSync(previous, dbPath)
    throw error
  } finally {
    removeRekeyLeftovers(dbPath)
  }
}
