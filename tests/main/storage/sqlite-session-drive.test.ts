/**
 * The session of a database whose drive may stop answering, with the real worker threads:
 * main never opens the file, and no write is lost silently or done twice.
 * The hang itself is simulated in tests/e2e/database-drive.e2e.ts.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  migrateSqliteOffThread,
  setMigrationWorkerPathForTesting
} from '../../../src/main/database/migrate-off-thread'
import { readDb } from '../../../src/main/database/read-db'
import { DriveNotAnsweringError } from '../../../src/main/services/drive/drive-files'
import { createSqliteStorageSession } from '../../../src/main/storage/sqlite/createSqliteStorageSession'
import type { SqliteStorageSession } from '../../../src/main/storage/sqlite/SqliteStorageSession'
import { toSerializableError } from '../../../src/main/ipc/serializable-error'
import { bundleWorker } from '../../utils/bundle-worker'

const LOST = new DriveNotAnsweringError('/drive/a.db')

describe('SqliteStorageSession on a drive that may stop answering', () => {
  let paths: { dbWorkerPath: string; writeWorkerPath: string }
  let dir: string
  let file: string
  let session: SqliteStorageSession
  /** Holds the write lock, so that the writer thread waits as it does for a hung drive. */
  let blocker: Database.Database

  beforeAll(async () => {
    paths = {
      dbWorkerPath: await bundleWorker('src/main/workers/db-worker.ts'),
      writeWorkerPath: await bundleWorker('src/main/workers/write-worker.ts')
    }
    setMigrationWorkerPathForTesting(await bundleWorker('src/main/workers/migration-worker.ts'))
    return () => setMigrationWorkerPathForTesting(undefined)
  }, 60_000)

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'varlens-session-drive-'))
    file = join(dir, 'a.db')
    expect(await migrateSqliteOffThread(file, undefined, true)).toMatchObject({ ran: true })
    session = createSqliteStorageSession(file, undefined, paths, true)
    blocker = new Database(file)
  })

  afterEach(async () => {
    blocker.close()
    await session.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const createTag = (name: string): Promise<string> =>
    session
      .getWriteExecutor()
      .execute({ type: 'tags:create', params: [name, '#ff0000'] })
      .then(
        () => 'saved',
        (error: unknown) => {
          const { message, userMessage } = toSerializableError(error)
          return userMessage ?? message
        }
      )
  const storedTags = (): unknown[] =>
    blocker.prepare("SELECT name FROM tags WHERE name LIKE 'my %' ORDER BY name").pluck().all()
  /** 'my sent' has reached the writer thread and waits there, 'my queued' has not. */
  const hang = async (): Promise<[Promise<string>, Promise<string>]> => {
    expect(await createTag('my first')).toBe('saved')
    blocker.exec('BEGIN IMMEDIATE')
    const writes: [Promise<string>, Promise<string>] = [
      createTag('my sent'),
      createTag('my queued')
    ]
    await new Promise((done) => setTimeout(done, 200))
    session.driveLost(LOST)
    return writes
  }

  it('leaves the file to its threads', async () => {
    expect(await createTag('my tag')).toBe('saved')
    expect(
      await session.getReadExecutor().execute({ type: 'tags:list', params: [] })
    ).toContainEqual(expect.objectContaining({ name: 'my tag' }))
    const db = session.getDatabaseService()
    await readDb(db, 'accounts:state', null)
    expect(await session.health()).toMatchObject({ ok: true })
    expect(db).toHaveProperty('connection', null)
  })

  it('answers the reads on their way before it is closed to be opened again', async () => {
    const reads = Array.from({ length: 20 }, () => session.listCases())
    await session.close({ waitForReads: true })
    await expect(Promise.all(reads)).resolves.toHaveLength(20)
  })

  it('refuses at once what was not sent yet, and answers the write that was truthfully', async () => {
    const [sent, queued] = await hang()
    expect(await queued).toMatch(/does not answer/)
    expect(await createTag('my late')).toMatch(/does not answer/)
    await expect(session.listCases()).rejects.toThrow('does not answer')

    session.driveIsBack()
    const next = createTag('my next')
    blocker.exec('COMMIT')

    expect(await sent).toBe('saved')
    expect(await next).toBe('saved')
    expect(await session.listCases()).toEqual([])
    expect(storedTags()).toEqual(['my first', 'my next', 'my sent'])
  })

  it('does not store a write any more that was given up before it was being stored', async () => {
    const [sent] = await hang()
    expect(session.giveUp(LOST)).toBeNull()
    expect(await sent).toMatch(/does not answer/)
    expect(await createTag('my late')).toMatch(/does not answer/)

    // The file is opened again, and only then the old thread goes on.
    const old = session
    session = createSqliteStorageSession(file, undefined, paths, true)
    const next = createTag('my next')
    blocker.exec('COMMIT')
    expect(await next).toBe('saved')
    await old.close()
    await new Promise((done) => setTimeout(done, 300))
    expect(storedTags()).toEqual(['my first', 'my next'])
  })

  it('goes on after a write that still hangs when the drive is back, without storing it', async () => {
    const [sent] = await hang()
    // It hangs for another reason, so this ends only after a limit.
    await session.whenHungWriteIsOver()
    expect(await sent).toMatch(/does not answer/)
    session.driveIsBack()
    const next = createTag('my next')
    blocker.exec('COMMIT')
    expect(await next).toBe('saved')
    await new Promise((done) => setTimeout(done, 300))
    expect(storedTags()).toEqual(['my first', 'my next'])
  }, 20_000)
})
