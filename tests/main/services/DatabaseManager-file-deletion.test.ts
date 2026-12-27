/**
 * Opening and deleting a database file wait for this and that. While one of them is on its
 * way, the other is refused: a file must not be deleted under a database that is open.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setMigrationWorkerPathForTesting } from '../../../src/main/database/migrate-off-thread'
import { deleteDbFile } from '../../../src/main/ipc/handlers/database-logic'
import { deletePlaintextBackup } from '../../../src/main/ipc/handlers/database-migration-logic'
import { setFileWorkerPathForTesting } from '../../../src/main/services/drive/drive-files'
import { DatabaseManager } from '../../../src/main/services/DatabaseManager'
import { describeWorkLostAtQuit } from '../../../src/main/services/jobs/running-work'
import { RecentDatabasesService } from '../../../src/main/services/RecentDatabasesService'
import { fillCompoundHetIndexFor } from '../../../src/main/storage/compound-het-fill'
import { bundleWorker } from '../../utils/bundle-worker'

vi.mock('electron', () => ({ app: { getPath: () => tmpdir() } }))

const IS_BEING_DELETED = expect.objectContaining({
  userMessage: expect.stringContaining('is being deleted')
})
const IS_IN_USE = expect.objectContaining({
  userMessage: expect.stringContaining('is open or being opened')
})
const keyStore = { getKeyIdForPath: () => null, removeKey: vi.fn() }

describe('deleting a database file', () => {
  let folder: string
  let manager: DatabaseManager
  let [a, b] = ['', '']
  /** Ends the statement that the stopped index fill of `a` is at. */
  let endFill: () => void

  const remove = (path: string): Promise<unknown> => deleteDbFile(path, () => manager, keyStore)
  const tick = (): Promise<void> => new Promise((done) => setTimeout(done, 20))

  beforeAll(async () => {
    setFileWorkerPathForTesting(await bundleWorker('src/main/workers/file-worker.ts'))
    return () => setFileWorkerPathForTesting(undefined)
  }, 60_000)

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'varlens-delete-'))
    mkdirSync(join(folder, 'real'))
    symlinkSync(join(folder, 'real'), join(folder, 'linked'))
    ;[a, b] = ['a.db', 'b.db'].map((name) => join(folder, 'real', name))
    manager = new DatabaseManager(new RecentDatabasesService(join(folder, 'settings.json')))
    await manager.createDatabase(b)
    await manager.createDatabase(a)
    const isOver = new Promise<void>((done) => (endFill = done))
    void fillCompoundHetIndexFor({}, a, { rowsLeft: 0, rowsInAll: 0 }, () => isOver)
  })
  afterEach(async () => {
    endFill()
    vi.restoreAllMocks()
    await manager.close()
    rmSync(folder, { recursive: true, force: true })
  })

  describe('that waits until nothing works on it any more', () => {
    let deletion: Promise<unknown>
    let isDeleted: boolean

    beforeEach(async () => {
      await manager.switchDatabase(b)
      isDeleted = false
      deletion = remove(a).then((answer) => {
        isDeleted = true
        return answer
      })
      await tick()
      expect(existsSync(a)).toBe(true)
    })

    it.each([
      ['opened', () => manager.open(a)],
      ['opened instead of the open one', () => manager.switchDatabase(a)],
      ['opened from the page', () => manager.whileFileIsUsed(a, () => manager.switchDatabase(a))],
      ['opened by another path', () => manager.switchDatabase(join(folder, 'linked', 'a.db'))],
      ['created', () => manager.createDatabase(a)],
      ['replaced by one for its companion', () => manager.createDatabase(`${a}-wal`)],
      ['deleted a second time', () => remove(a)]
    ])('is not %s meanwhile', async (_, step) => {
      await expect(step()).rejects.toThrow(IS_BEING_DELETED)
      expect(isDeleted).toBe(false)
      endFill()
      await expect(deletion).resolves.toEqual({ success: true })
      expect(existsSync(a)).toBe(false)

      // Afterwards it is not there, and an opening does not create it.
      await expect(manager.switchDatabase(a)).rejects.toThrow('could not be opened')
      expect(existsSync(a)).toBe(false)
      await manager.createDatabase(a)
      expect(manager.getCurrentPath()).toBe(a)
    })

    it('is named before the app quits', async () => {
      const lost = (): string[] => describeWorkLostAtQuit(null).map(({ name }) => name)
      expect(lost()).toEqual(['the deletion of a database file'])
      endFill()
      await deletion
      expect(lost()).toEqual([])
    })
  })

  it('is refused while it is being opened, by any path', async () => {
    await manager.switchDatabase(b)
    // It waits for the thread of the index as well.
    const opening = manager.switchDatabase(a)
    await tick()
    await expect(remove(a)).rejects.toThrow(IS_IN_USE)
    const linked = join(folder, 'linked', 'a.db')
    await expect(manager.whileFileIsDeleted(linked, async () => 1)).rejects.toThrow(IS_IN_USE)
    endFill()
    await opening
    expect(manager.getCurrentPath()).toBe(a)
    await expect(manager.whileFileIsDeleted(linked, async () => 1)).rejects.toThrow(IS_IN_USE)
    expect(existsSync(a)).toBe(true)
  })

  it('is refused while it is closed for a moment to be encrypted', async () => {
    endFill()
    await manager.withLifecycleLock(async () => {
      await manager.close()
      await expect(remove(a)).rejects.toThrow(IS_IN_USE)
      await manager.open(a)
    })
    await expect(manager.whileFileIsDeleted(a, async () => 1)).rejects.toThrow(IS_IN_USE)
    await manager.switchDatabase(b)
    await expect(remove(a)).resolves.toEqual({ success: true })
  })

  it('keeps the stored key while the folder is not there, as on a disconnected drive', async () => {
    endFill()
    await manager.switchDatabase(b)
    const keys = { getKeyIdForPath: () => 'key-of-a', removeKey: vi.fn() }
    const away = join(folder, 'away')
    const removeA = (): Promise<unknown> => deleteDbFile(a, () => manager, keys)

    await manager.close()
    renameSync(join(folder, 'real'), away)
    await expect(removeA()).rejects.toThrow(
      expect.objectContaining({ userMessage: expect.stringContaining('nothing was deleted') })
    )
    expect(keys.removeKey).not.toHaveBeenCalled()
    expect(manager.getRecentDatabases().map(({ path }) => path)).toContain(a)

    renameSync(away, join(folder, 'real'))
    await expect(removeA()).resolves.toEqual({ success: true })
    expect(existsSync(a)).toBe(false)
    expect(keys.removeKey).toHaveBeenCalledWith('key-of-a')
  })

  it.each(['another file', 'the open one'])(
    'is not done to %s by a cancelled creation that waited for the one before',
    async (which) => {
      const c = join(folder, 'real', 'c.db')
      const existing = which === 'another file' ? b : c
      // It closes the session of `a`, whose index fill is not over: the next one waits.
      const first = manager.runSwitch(() => manager.createDatabase(c))
      await vi.waitFor(() => expect(manager.getCurrentPath()).toBe(c))
      const second = manager.runSwitch(() => manager.createDatabase(existing))
      second.catch(() => undefined)
      await tick()
      manager.cancelSwitch()
      endFill()
      await first
      await expect(second).rejects.toThrow()
      await manager.close()
      // Runs once nothing works on the file any more.
      const isThere = async (): Promise<boolean> => existsSync(existing)
      await expect(vi.waitFor(() => manager.whileFileIsDeleted(existing, isThere))).resolves.toBe(
        true
      )
    }
  )

  describe('that a cancelled creation has made', () => {
    beforeAll(async () => {
      setMigrationWorkerPathForTesting(await bundleWorker('src/main/workers/migration-worker.ts'))
      return () => setMigrationWorkerPathForTesting(undefined)
    }, 60_000)

    /** Creates `path` and is cancelled when the file is there, before it becomes the open one. */
    async function cancelCreation(path: string): Promise<void> {
      endFill()
      const creation = manager.runSwitch(() =>
        manager.whileFileIsUsed(path, () => manager.createDatabase(path, 'first'))
      )
      creation.catch(() => undefined)
      await vi.waitFor(() => expect(existsSync(path)).toBe(true), { interval: 1 })
      manager.cancelSwitch()
      await expect(creation).rejects.toThrow()
    }

    it('makes room for the next creation at the same path', async () => {
      const c = join(folder, 'real', 'c.db')
      await cancelCreation(c)
      await manager.whileFileIsUsed(c, () => manager.createDatabase(c, 'second'))
      expect(manager.getCurrentPath()).toBe(c)
      expect(existsSync(c)).toBe(true)
    })

    it('never takes the file from a creation by another path', async () => {
      const [c, linked] = ['real', 'linked'].map((name) => join(folder, name, 'c.db'))
      await cancelCreation(linked)
      const isCreated = await manager.createDatabase(c, 'second').then(
        () => true,
        () => false
      )
      await vi.waitFor(() => manager.createDatabase(linked, 'second'), { timeout: 10_000 })
      if (isCreated) expect(existsSync(c)).toBe(true)
      expect(existsSync(linked)).toBe(true)
    })
  })

  it('leaves a backup alone that is open or being opened', async () => {
    endFill()
    const backup = `${a}.plaintext-backup-1`
    await manager.createDatabase(backup)
    await manager.switchDatabase(a)
    const opening = manager.whileFileIsUsed(backup, async () => {
      await expect(deletePlaintextBackup(backup, () => manager)).rejects.toThrow(IS_IN_USE)
    })
    await opening
    await deletePlaintextBackup(backup, () => manager)
    expect(existsSync(backup)).toBe(false)
  })

  it('changes no password of a database that was opened after it was asked for', async () => {
    const session = manager.getCurrentSession()
    const [ofA, ofB] = [vi.spyOn(session, 'rekey'), vi.fn()]
    const switching = manager.switchDatabase(b).then(() => {
      manager.getCurrentSession().rekey = ofB
    })
    const rekeying = manager.rekey('second')
    rekeying.catch(() => undefined)
    endFill()
    await switching
    await expect(rekeying).rejects.toThrow('not open any more')
    expect(ofA).not.toHaveBeenCalled()
    expect(ofB).not.toHaveBeenCalled()
  })
})
