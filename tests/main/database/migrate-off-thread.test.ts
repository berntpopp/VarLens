/**
 * Off-thread SQLite migrations (audit 05, M-6 follow-up): the real migration
 * worker (bundled with esbuild) upgrades the file, so the main-thread
 * DatabaseService open that follows has nothing left to migrate.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import { DatabaseService } from '../../../src/main/database/DatabaseService'
import { WrongPasswordError } from '../../../src/main/database/errors'
import { LATEST_SQLITE_SCHEMA_VERSION } from '../../../src/main/database/migrations'
import {
  migratePlaintextToEncryptedOffThread,
  migrateSqliteOffThread,
  setMigrationWorkerPathForTesting
} from '../../../src/main/database/migrate-off-thread'
import { PlaintextMigrationError } from '../../../src/main/database/plaintext-migration'
import { COHORT_KEYSET_INDEX } from '../../../src/shared/sql/cohort-keyset'
import { DATABASE_CONFIG } from '../../../src/shared/config'
import { bundleWorker } from '../../utils/bundle-worker'

const KEY = 'correct horse battery staple'

function indexExists(path: string, key?: string): boolean {
  const db = new Database(path, { readonly: true })
  try {
    if (key !== undefined) db.pragma(`key='${key}'`)
    return (
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?")
        .get(COHORT_KEYSET_INDEX) !== undefined
    )
  } finally {
    db.close()
  }
}

/** Create a current database, then roll it back to "v36 without the v37 index". */
function makeV36Database(path: string, key?: string): void {
  const service = new DatabaseService(path, key)
  service.database.exec(`DROP INDEX ${COHORT_KEYSET_INDEX}`)
  service.database.pragma('user_version = 36')
  service.close()
}

describe('migrateSqliteOffThread', () => {
  let dir: string

  beforeAll(async () => {
    setMigrationWorkerPathForTesting(await bundleWorker('src/main/workers/migration-worker.ts'))
  }, 60_000)

  afterAll(() => {
    setMigrationWorkerPathForTesting(undefined)
  })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'varlens-migrate-worker-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('applies pending migrations in the worker', async () => {
    const path = join(dir, 'plain.db')
    makeV36Database(path)

    const result = await migrateSqliteOffThread(path)

    expect(result).toMatchObject({
      ran: true,
      fromVersion: 36,
      toVersion: LATEST_SQLITE_SCHEMA_VERSION
    })
    expect(indexExists(path)).toBe(true)
    // The main-thread open now finds a current schema.
    const service = new DatabaseService(path)
    expect(service.database.pragma('user_version', { simple: true })).toBe(
      LATEST_SQLITE_SCHEMA_VERSION
    )
    service.close()
  })

  it('migrates encrypted databases with the supplied key', async () => {
    const path = join(dir, 'encrypted.db')
    makeV36Database(path, KEY)

    const result = await migrateSqliteOffThread(path, KEY)

    expect(result).toMatchObject({
      ran: true,
      fromVersion: 36,
      toVersion: LATEST_SQLITE_SCHEMA_VERSION
    })
    expect(indexExists(path, KEY)).toBe(true)
  })

  it('reports a wrong key without touching the file', async () => {
    const path = join(dir, 'encrypted.db')
    makeV36Database(path, KEY)

    const result = await migrateSqliteOffThread(path, 'wrong key')

    expect(result.ran).toBe(false)
    expect(result.error).toBeInstanceOf(WrongPasswordError)
    expect(indexExists(path, KEY)).toBe(false)
  })

  it('creates a new database file with the standard page size', async () => {
    const path = join(dir, 'fresh.db')
    const result = await migrateSqliteOffThread(path, undefined, true)
    expect(result).toMatchObject({
      ran: true,
      created: true,
      fromVersion: 0,
      toVersion: LATEST_SQLITE_SCHEMA_VERSION
    })
    const db = new Database(path, { readonly: true })
    expect(db.pragma('page_size', { simple: true })).toBe(8192)
    db.close()
  })

  it('creates none when it was only to open one, and overwrites none', async () => {
    const path = join(dir, 'gone.db')
    const { ran, error } = await migrateSqliteOffThread(path)
    expect(ran).toBe(false)
    expect(error).toMatchObject({ userMessage: DATABASE_CONFIG.MESSAGES.FILE_NOT_OPENED })
    expect(existsSync(path)).toBe(false)

    makeV36Database(path)
    expect(await migrateSqliteOffThread(path, undefined, true)).toMatchObject({
      created: false,
      fromVersion: 36
    })
  })

  it('is a no-op for in-memory databases', async () => {
    expect(await migrateSqliteOffThread(':memory:')).toEqual({ ran: false })
  })

  describe('migratePlaintextToEncryptedOffThread (real worker)', () => {
    const DEK = 'a'.repeat(64)

    it('encrypts a plaintext SQLite database off-thread and returns a verified backupPath', async () => {
      const path = join(dir, 'plain-to-enc.db')
      const db = new Database(path)
      db.exec(
        "CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO items VALUES (1, 'ok');"
      )
      db.close()

      const removeKey = vi.fn()
      const result = await migratePlaintextToEncryptedOffThread({
        path,
        dek: DEK,
        keyId: 'key-1',
        keyStore: { removeKey }
      })

      expect(removeKey).not.toHaveBeenCalled()
      expect(existsSync(result.backupPath)).toBe(true)

      const encDb = new Database(path, { readonly: true })
      try {
        encDb.pragma(`key='${DEK}'`)
        expect(encDb.prepare('SELECT label FROM items WHERE id = 1').get()).toEqual({ label: 'ok' })
      } finally {
        encDb.close()
      }

      const plainDb = new Database(path, { readonly: true })
      try {
        expect(() => plainDb.prepare('SELECT count(*) FROM sqlite_master').get()).toThrow()
      } finally {
        plainDb.close()
      }
    })

    it('propagates PlaintextMigrationError and rolls back keyStore on already-encrypted or missing DB', async () => {
      const missingPath = join(dir, 'does-not-exist.db')
      const removeKeyMissing = vi.fn()
      await expect(
        migratePlaintextToEncryptedOffThread({
          path: missingPath,
          dek: DEK,
          keyId: 'key-missing',
          keyStore: { removeKey: removeKeyMissing }
        })
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof PlaintextMigrationError && err.reason === 'source-missing'
      )
      expect(removeKeyMissing).toHaveBeenCalledWith('key-missing')

      const encPath = join(dir, 'already-enc.db')
      makeV36Database(encPath, KEY)
      const removeKeyEnc = vi.fn()
      await expect(
        migratePlaintextToEncryptedOffThread({
          path: encPath,
          dek: DEK,
          keyId: 'key-enc',
          keyStore: { removeKey: removeKeyEnc }
        })
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PlaintextMigrationError && err.reason === 'already-encrypted'
      )
      expect(removeKeyEnc).toHaveBeenCalledWith('key-enc')
    })
  })
})
