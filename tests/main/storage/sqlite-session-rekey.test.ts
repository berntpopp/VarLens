/**
 * Re-key through the real session: a WAL database opened by
 * `createSqliteStorageSession`, the real Piscina `db-worker.ts` and the real
 * `write-worker.ts` (both bundled with esbuild). Issue #439. The copy under the
 * new key is built by the real `migration-worker.ts` (#747).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import workerThreads from 'node:worker_threads'
import { setMigrationWorkerPathForTesting } from '../../../src/main/database/migrate-off-thread'
import { WrongPasswordError } from '../../../src/main/database/errors'
import { ConflictError } from '../../../src/main/ipc/errors'
import { swapInRekeyedCopy } from '../../../src/main/database/rekeyed-copy'
import { trackDatabaseWorker } from '../../../src/main/services/jobs/database-activity'
import { jobRunner } from '../../../src/main/services/jobs/runner'
import { createSqliteStorageSession } from '../../../src/main/storage/sqlite/createSqliteStorageSession'
import type { SqliteStorageSession } from '../../../src/main/storage/sqlite/SqliteStorageSession'
import type { SqliteWriteExecutor } from '../../../src/main/storage/sqlite/SqliteWriteExecutor'
import { bundleWorker } from '../../utils/bundle-worker'
import { DEFAULT_TAGS } from '../../../src/shared/config/default-tags.config'

/** Tags this test made, not the defaults every database starts with (v55). */
const isUserTag = (name: string): boolean => !DEFAULT_TAGS.some((t) => t.name === name)

const OLD_KEY = 'old-password'
const NEW_KEY = "new'password"

function journalMode(session: SqliteStorageSession): string {
  return session.getDatabaseService().database.pragma('journal_mode', { simple: true }) as string
}

function pending(): { promise: Promise<void>; release: () => void } {
  let release: () => void = () => undefined
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

describe('SqliteStorageSession.rekey', () => {
  let dbWorkerPath: string
  let writeWorkerPath: string
  let dir: string
  let dbPath: string
  let session: SqliteStorageSession | null

  beforeAll(async () => {
    dbWorkerPath = await bundleWorker('src/main/workers/db-worker.ts')
    writeWorkerPath = await bundleWorker('src/main/workers/write-worker.ts')
    setMigrationWorkerPathForTesting(await bundleWorker('src/main/workers/migration-worker.ts'))
  }, 60_000)

  afterAll(() => setMigrationWorkerPathForTesting(undefined))

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'varlens-session-rekey-'))
    dbPath = join(dir, 'rekey.db')
    session = null
  })

  afterEach(async () => {
    await session?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function open(options: { writeWorkerPath?: string } = {}): SqliteStorageSession {
    session = createSqliteStorageSession(dbPath, OLD_KEY, { dbWorkerPath, ...options })
    session.getDatabaseService().cases.createCase('case-a', '/path/a.vcf', 1)
    return session
  }

  async function closeSession(): Promise<void> {
    await session?.close()
    session = null
  }

  it('re-keys a WAL database and hands out the new key afterwards', async () => {
    const current = open()
    expect(journalMode(current)).toBe('wal')

    await current.rekey(NEW_KEY)

    expect(current.getEncryptionKey()).toBe(NEW_KEY)
    expect(journalMode(current)).toBe('wal')
    expect(current.getDatabaseService().cases.getAllCases()).toHaveLength(1)

    await closeSession()
    expect(() => createSqliteStorageSession(dbPath, OLD_KEY, { dbWorkerPath })).toThrow(
      WrongPasswordError
    )
    session = createSqliteStorageSession(dbPath, NEW_KEY, { dbWorkerPath })
    expect(session.getDatabaseService().cases.getAllCases()).toHaveLength(1)
  })

  it('serves pool reads with the new key after a re-key', async () => {
    const current = open()
    // Spawn a pool worker holding a connection keyed with the OLD password.
    expect(await current.listCases()).toHaveLength(1)

    await current.rekey(NEW_KEY)

    expect((await current.listCases()).map((c) => c.name)).toEqual(['case-a'])
  })

  it('holds reads issued during the re-key instead of failing them', async () => {
    const current = open()
    await current.listCases()

    const rekeyed = current.rekey(NEW_KEY)
    const during = current.listCases()

    await rekeyed
    expect(await during).toHaveLength(1)
  })

  it('stops the writer thread for the re-key and respawns it with the new key', async () => {
    const current = open({ writeWorkerPath })
    const writer = current.getWriteExecutor()
    await writer.execute({ type: 'tags:create', params: ['before', '#ff0000'] })

    await current.rekey(NEW_KEY)
    await writer.execute({ type: 'tags:create', params: ['after', '#00ff00'] })

    const names = current
      .getDatabaseService()
      .tags.listTags()
      .map((t) => t.name)
      .filter(isUserTag)
    expect(names.sort()).toEqual(['after', 'before'])
  })

  it('refuses to re-key while a tracked job (delete/import/export) is running', async () => {
    const current = open()
    const gate = pending()
    const job = jobRunner.enqueue('case_delete', {}, () => gate.promise)

    try {
      await expect(current.rekey(NEW_KEY)).rejects.toThrow(ConflictError)
      await expect(current.rekey(NEW_KEY)).rejects.toThrow(/in progress/i)
      expect(current.getEncryptionKey()).toBe(OLD_KEY)
    } finally {
      gate.release()
      await job.result
    }

    await current.rekey(NEW_KEY)
    expect(current.getEncryptionKey()).toBe(NEW_KEY)
  })

  it('refuses to re-key while a summary rebuild worker is running', async () => {
    const current = open()
    const gate = pending()
    const rebuild = trackDatabaseWorker('cohort summary rebuild', gate.promise)

    try {
      await expect(current.rekey(NEW_KEY)).rejects.toThrow(/cohort summary rebuild/)
      expect(current.getEncryptionKey()).toBe(OLD_KEY)
    } finally {
      gate.release()
      await rebuild
    }
  })

  it('keeps the old key, WAL mode and a working pool when the re-key fails', async () => {
    const current = open()
    await current.listCases()
    // A foreign connection makes leaving WAL mode impossible (SQLITE_BUSY).
    const blocker = new Database(dbPath)
    blocker.pragma(`key='${OLD_KEY}'`)
    blocker.prepare('SELECT count(*) FROM sqlite_master').get()

    try {
      await expect(current.rekey(NEW_KEY)).rejects.toThrow(/old one still works.*another program/)
    } finally {
      blocker.close()
    }

    await expectUnchanged(current)
  })

  /** The session still reads and writes, and the file opens with the old key only. */
  async function expectUnchanged(current: SqliteStorageSession): Promise<void> {
    expect(current.getEncryptionKey()).toBe(OLD_KEY)
    expect(journalMode(current)).toBe('wal')
    expect((await current.listCases()).map((c) => c.name)).toContain('case-a')
    const tag = { type: 'tags:create' as const, params: ['after-failure', '#ff0000'] as never }
    await current.getWriteExecutor().execute(tag)
    current.getDatabaseService().cases.createCase('case-b', '/path/b.vcf', 1)
    await closeSession()
    expect(readdirSync(dir).filter((f) => f.includes('rekey.db'))).toEqual(['rekey.db'])
    session = createSqliteStorageSession(dbPath, OLD_KEY, { dbWorkerPath })
    expect(session.getDatabaseService().cases.getAllCases()).toHaveLength(2)
  }

  const leftover = (suffix: string): string => join(dir, `rekey.db.varlens-rekey${suffix}`)

  /** On a busy machine the worker alone may take seconds to start. */
  const copyBegun = (): Promise<void> =>
    vi.waitFor(() => expect(existsSync(leftover('.tmp'))).toBe(true), {
      interval: 1,
      timeout: 20_000
    })

  /** ~40 MB, so the worker takes long enough to be observed. */
  function fill(current: SqliteStorageSession): void {
    const db = current.getDatabaseService().database
    db.exec(`CREATE TABLE filler (b BLOB);
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
      INSERT INTO filler SELECT randomblob(8000) FROM n`)
  }

  it('keeps the event loop free meanwhile', async () => {
    const current = open()
    fill(current)
    let longest = 0
    let ticks = 0
    let last = performance.now()
    const timer = setInterval(() => {
      longest = Math.max(longest, performance.now() - last)
      last = performance.now()
      ticks++
    }, 5)

    const started = performance.now()
    await current.rekey(NEW_KEY)
    const took = performance.now() - started
    clearInterval(timer)

    expect(ticks).toBeGreaterThan(5)
    expect(longest).toBeLessThan(took / 2)
    const count = current.getDatabaseService().database.prepare('SELECT count(*) FROM filler')
    expect(count.pluck().get()).toBe(5000)
  })

  it.each([0, 20, 60])(
    'keeps the old key when the worker is killed %i ms into the copy',
    async (ms) => {
      const current = open()
      fill(current)
      const workers: workerThreads.Worker[] = []
      const post = vi
        .spyOn(workerThreads.Worker.prototype, 'postMessage')
        .mockImplementation(function (this: workerThreads.Worker, message: unknown) {
          workers.push(this)
          post.mockRestore()
          this.postMessage(message)
        })

      const rekeyed = current.rekey(NEW_KEY)
      const failed = expect(rekeyed).rejects.toThrow(/old one still works/)
      await copyBegun()
      await new Promise((done) => setTimeout(done, ms))
      await workers[0].terminate()

      await failed
      await expectUnchanged(current)
    }
  )

  it('discards the copy when a job started while it was built', async () => {
    const current = open()
    fill(current)
    const gate = pending()
    const rekeyed = current.rekey(NEW_KEY)
    const failed = expect(rekeyed).rejects.toThrow(/in progress \(case delete\)/)
    await copyBegun()
    const job = jobRunner.enqueue('case_delete', {}, () => gate.promise)

    await failed
    gate.release()
    await job.result
    await expectUnchanged(current)
  })

  it('puts the old file back when the new one cannot be opened', async () => {
    open()
    await closeSession()
    writeFileSync(leftover('.tmp'), 'not a database')

    expect(() =>
      swapInRekeyedCopy(dbPath, () => {
        expect(readFileSync(dbPath, 'utf8')).toBe('not a database')
        throw new Error('injected')
      })
    ).toThrow('injected')

    expect(readdirSync(dir).filter((f) => f.includes('rekey.db'))).toEqual(['rekey.db'])
    session = createSqliteStorageSession(dbPath, OLD_KEY, { dbWorkerPath })
    expect(session.getDatabaseService().cases.getAllCases()).toHaveLength(1)
  })

  it('keeps the old key when the copy cannot be written', async () => {
    const current = open()
    mkdirSync(join(leftover('.tmp'), 'not-empty'), { recursive: true })

    await expect(current.rekey(NEW_KEY)).rejects.toThrow(/old one still works/)

    rmSync(leftover('.tmp'), { recursive: true })
    await expectUnchanged(current)
  })

  it('never names a key in an error, even one SQL cannot hold', async () => {
    const current = open()
    const error = await current.rekey('top\0secret').catch((e: Error) => e)
    expect(String(error)).toContain('cannot contain a NUL character')
    expect(String(error)).not.toMatch(/top|secret/)
    await expectUnchanged(current)
  })

  it('re-keys the file a symlink points at and keeps the link', async () => {
    mkdirSync(join(dir, 'data'))
    const real = join(dir, 'data', basename(dbPath))
    createSqliteStorageSession(real, OLD_KEY, { dbWorkerPath }).getDatabaseService().close()
    symlinkSync(real, dbPath)

    await open().rekey(NEW_KEY)
    await closeSession()

    expect(lstatSync(dbPath).isSymbolicLink()).toBe(true)
    session = createSqliteStorageSession(real, NEW_KEY, { dbWorkerPath })
    expect(session.getDatabaseService().cases.getAllCases()).toHaveLength(1)
  })

  it('removes what a killed app left behind on the next open', async () => {
    open()
    await closeSession()
    writeFileSync(leftover('.tmp'), 'half')
    writeFileSync(leftover('-old'), 'old')

    session = createSqliteStorageSession(dbPath, OLD_KEY, { dbWorkerPath })

    expect(readdirSync(dir).filter((f) => f.includes('varlens-rekey'))).toEqual([])
  })

  it('routes sign-in writes to the writer thread after a re-key too', async () => {
    const current = open({ writeWorkerPath })
    await current.rekey(NEW_KEY)
    const { writeExecutor } = current as unknown as { writeExecutor: SqliteWriteExecutor }
    const write = vi.spyOn(writeExecutor, 'executeAuthWrite')
    await current.getDatabaseService().auth.createFirstUser('admin', 'Admin', 'correct horse')
    expect(write).toHaveBeenCalledOnce()
  })

  it('refuses an empty password: re-key never removes encryption', async () => {
    const current = open()

    await expect(current.rekey('')).rejects.toThrow(/password must not be empty/i)

    expect(current.workspace.encrypted).toBe(true)
    expect(current.getEncryptionKey()).toBe(OLD_KEY)
    expect(await current.listCases()).toHaveLength(1)
    await closeSession()
    // Still encrypted with the old key on disk.
    const plain = new Database(dbPath)
    try {
      expect(() => plain.prepare('SELECT count(*) FROM sqlite_master').get()).toThrow()
    } finally {
      plain.close()
    }
    session = createSqliteStorageSession(dbPath, OLD_KEY, { dbWorkerPath })
    expect(session.getDatabaseService().cases.getAllCases()).toHaveLength(1)
  })

  it('reports the workspace as encrypted after a plaintext database is given a password', async () => {
    session = createSqliteStorageSession(dbPath, undefined, { dbWorkerPath })
    session.getDatabaseService().cases.createCase('case-a', '/path/a.vcf', 1)
    expect(session.workspace.encrypted).toBe(false)

    await session.rekey(NEW_KEY)

    expect(session.workspace.encrypted).toBe(true)
    expect(session.getDatabaseService().isEncrypted()).toBe(true)
    await closeSession()
    session = createSqliteStorageSession(dbPath, NEW_KEY, { dbWorkerPath })
    expect(session.workspace.encrypted).toBe(true)
    expect(session.getDatabaseService().cases.getAllCases()).toHaveLength(1)
  })
})
