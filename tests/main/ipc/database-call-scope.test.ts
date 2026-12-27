/** A call must only ever work in the database it was made for. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { bindIpcCallsToDatabase } from '../../../src/main/ipc/database-call-scope'
import { wrapHandler } from '../../../src/main/ipc/errorHandler'
import { DatabaseManager } from '../../../src/main/services/DatabaseManager'
import type { DatabaseFiles } from '../../../src/main/services/drive/database-files'
import { DriveNotAnsweringError } from '../../../src/main/services/drive/drive-files'
import { RecentDatabasesService } from '../../../src/main/services/RecentDatabasesService'
import { DATABASE_CONFIG } from '../../../src/shared/config'

type Listener = (event: unknown, ...args: unknown[]) => unknown

const { SWITCHED, NO_DATABASE_OPEN } = DATABASE_CONFIG.MESSAGES

describe('bindIpcCallsToDatabase', () => {
  let dir: string
  let manager: DatabaseManager
  let handlers: Map<string, Listener>
  let endWait: () => void
  const received = vi.fn()

  const file = (name: string): string => join(dir, name)
  const id = (): string => manager.getSessionId()!
  /** As the preload sends it: the session that the page shows behind the arguments. */
  const call = (channel: string, session?: string | null, ...args: unknown[]): Promise<unknown> => {
    const tag = session === undefined ? [] : [{ varlensDatabaseSession: session }]
    return Promise.resolve(handlers.get(channel)!({}, ...args, ...tag))
  }

  beforeEach(async () => {
    received.mockReset()
    dir = mkdtempSync(join(tmpdir(), 'varlens-call-scope-'))
    manager = new DatabaseManager(new RecentDatabasesService(join(dir, 'settings.json')))
    await manager.createDatabase(file('b.db'))
    await manager.createDatabase(file('a.db'))
    handlers = new Map()
    const ipcMain = bindIpcCallsToDatabase(
      { handle: (channel: string, listener: Listener) => handlers.set(channel, listener) } as never,
      () => manager
    )
    const waiting = new Promise<void>((resolve) => (endWait = resolve))
    /** Such as an export: asks for the database again after its save dialog. */
    ipcMain.handle('export:variants', async () =>
      wrapHandler(async () => {
        await waiting
        return manager.getCurrent().getPath()
      })
    )
    ipcMain.handle('database:open', async (_event, path: string) => {
      await waiting
      await manager.switchDatabase(path)
      return manager.getCurrent().getPath()
    })
    ipcMain.handle('database:create', async (_event, path: string) => manager.createDatabase(path))
    for (const channel of ['tags:create', 'something:new', 'auth:changePassword', 'cases:list']) {
      ipcMain.handle(channel, (_event, ...args) => {
        received(...args)
        return manager.getCurrent().getPath()
      })
    }
    for (const channel of ['database:info', 'auth:isAccountsEnabled'])
      ipcMain.handle(channel, () => manager.getSessionId())
    ipcMain.handle('jobs:cancel', (_event, ...args) => received(...args))
  })

  afterEach(async () => {
    await manager.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('opens nothing for a page that was loaded again meanwhile', async () => {
    const tag = { varlensDatabaseSession: id() }
    const late = handlers.get('database:create')!({ senderFrame: null }, file('new.db'), tag)
    expect(await late).toMatchObject({ code: 'CONFLICT' })
    expect(manager.getCurrent().getPath()).toBe(file('a.db'))
    expect(existsSync(file('new.db'))).toBe(false)
  })

  it('refuses what needs the database while its drive does not answer, and keeps nothing', async () => {
    const refusal = new DriveNotAnsweringError(file('a.db'))
    const drive = vi.spyOn(manager, 'getDrive').mockReturnValue({ state: 'lost', refusal })
    for (const channel of ['tags:create', 'cases:list']) {
      expect(await call(channel, id())).toMatchObject({
        userMessage: 'The drive with "a.db" does not answer. Check the connection and try again.'
      })
    }
    // These help the user out of it.
    expect(await call('database:info')).toBe(id())
    expect(await call('database:create', id(), file('b.db'))).toBeUndefined()

    drive.mockRestore()
    await call('cases:list')
    expect(received).toHaveBeenCalledOnce()
  })

  describe('a call that may write', () => {
    it('runs in the database that the page shows, without the added argument', async () => {
      expect(await call('tags:create', id(), { name: 'T' }, undefined)).toBe(file('a.db'))
      expect(received.mock.calls).toEqual([[{ name: 'T' }, undefined]])
    })

    it.each(['tags:create', 'something:new', 'auth:changePassword'])(
      '%s does not run for another database than the open one',
      async (channel) => {
        const shown = id()
        await manager.switchDatabase(file('b.db'))
        expect(await call(channel, shown)).toMatchObject({ userMessage: SWITCHED })
        expect(received).not.toHaveBeenCalled()
      }
    )

    it('does not run when it does not say which one it means', async () => {
      expect(await call('tags:create')).toMatchObject({ userMessage: SWITCHED })
      expect(await call('tags:create', null, 7)).toMatchObject({ userMessage: SWITCHED })
      expect(received).not.toHaveBeenCalled()
    })

    it('does not run without a database', async () => {
      const shown = id()
      await manager.close()
      expect(await call('tags:create', shown)).toMatchObject({ userMessage: NO_DATABASE_OPEN })
      expect(received).not.toHaveBeenCalled()
    })

    it('does not run for an earlier opening of the same file', async () => {
      const first = id()
      await manager.switchDatabase(file('b.db'))
      await manager.switchDatabase(file('a.db'))
      expect(id()).not.toBe(first)
      expect(await call('tags:create', first)).toMatchObject({ userMessage: SWITCHED })
    })
  })

  it('lets reads and calls that need no database through', async () => {
    expect(await call('cases:list')).toBe(file('a.db'))
    await manager.close()
    await call('jobs:cancel', undefined, 'job')
    expect(received).toHaveBeenLastCalledWith('job')
  })

  describe('while the open database is encrypted', () => {
    /** Closes the database and opens it again, as the encryption does. */
    async function reopen(during: () => void): Promise<void> {
      await manager.withLifecycleLock(
        async () => {
          await manager.close()
          during()
          await new Promise((resolve) => setTimeout(resolve, 20))
          await manager.open(file('a.db'))
        },
        { keepsData: true }
      )
    }

    it('waits for it, and still knows the page', async () => {
      const shown = id()
      const answers: Array<Promise<unknown>> = []
      await reopen(() => answers.push(call('cases:list'), call('tags:create', shown)))
      expect(await Promise.all(answers)).toEqual([file('a.db'), file('a.db')])
      expect(id()).not.toBe(shown)
      expect(await call('tags:create', shown)).toBe(file('a.db'))
      expect(await call('tags:create', id())).toBe(file('a.db'))
    })

    it.each(['database:info', 'auth:isAccountsEnabled'])(
      'waits with %s too: a page loaded then must not find that none is open',
      async (channel) => {
        let answer: Promise<unknown> | undefined
        await reopen(() => (answer = call(channel)))
        expect(await answer).toBe(id())
      }
    )

    it('forgets the page when another database is opened after it', async () => {
      const shown = id()
      await reopen(() => undefined)
      await manager.switchDatabase(file('b.db'))
      expect(await call('tags:create', shown)).toMatchObject({ userMessage: SWITCHED })
    })
  })

  describe('a call that waits', () => {
    it.each([
      ['another one was opened', async () => manager.switchDatabase(file('b.db'))],
      ['it was closed', async () => manager.close()],
      ['it was recreated at the same path', async () => manager.open(file('a.db'))]
    ])('does not get the database when %s meanwhile', async (_how, replace) => {
      const answer = call('export:variants', id())
      await replace()
      endWait()
      expect(await answer).toMatchObject({ userMessage: SWITCHED })
    })

    it('goes on in the same database', async () => {
      const answer = call('export:variants', id())
      endWait()
      expect(await answer).toBe(file('a.db'))
    })
  })

  describe('opening another database', () => {
    it('sees the one it opened', async () => {
      endWait()
      expect(await call('database:open', undefined, file('b.db'))).toBe(file('b.db'))
    })

    it('opens nothing once the user has stopped waiting, however late it goes on', async () => {
      const shown = id()
      const opening = call('database:open', undefined, file('b.db'))
      manager.cancelSwitch()
      endWait()
      await expect(opening).rejects.toThrow('cancelled')
      expect(id()).toBe(shown)
      expect(await call('tags:create', shown)).toBe(file('a.db'))
      // Only that one was stopped.
      expect(await call('database:open', undefined, file('b.db'))).toBe(file('b.db'))
    })

    it('removes the file of a creation that was stopped, but none that was there', async () => {
      const { files } = manager as unknown as { files: DatabaseFiles }
      const open = files.open.bind(files)
      const existed: boolean[] = []
      vi.spyOn(files, 'open').mockImplementation(async (path, ...options) => {
        const session = await open(path, ...options)
        existed.push(existsSync(path))
        manager.cancelSwitch()
        return session
      })
      for (const name of ['new.db', 'a.db']) {
        await expect(call('database:create', undefined, file(name))).rejects.toThrow(name)
      }
      expect(existed).toEqual([true, true])
      expect(existsSync(file('new.db'))).toBe(false)
      expect(existsSync(file('a.db'))).toBe(true)
    })
  })
})
