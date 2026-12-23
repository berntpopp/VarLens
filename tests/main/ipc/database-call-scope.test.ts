/** A call that waits must not go on in the database that was opened meanwhile. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { bindIpcCallsToDatabase } from '../../../src/main/ipc/database-call-scope'
import { wrapHandler } from '../../../src/main/ipc/errorHandler'
import { DatabaseManager } from '../../../src/main/services/DatabaseManager'
import { RecentDatabasesService } from '../../../src/main/services/RecentDatabasesService'
import { DATABASE_CONFIG } from '../../../src/shared/config'

type Listener = (event: unknown, ...args: unknown[]) => unknown

describe('bindIpcCallsToDatabase', () => {
  let dir: string
  let manager: DatabaseManager
  let handlers: Map<string, Listener>
  let endWait: () => void

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'varlens-call-scope-'))
    manager = new DatabaseManager(new RecentDatabasesService(join(dir, 'settings.json')))
    await manager.open(join(dir, 'a.db'))
    handlers = new Map()
    const ipcMain = bindIpcCallsToDatabase(
      { handle: (channel: string, listener: Listener) => handlers.set(channel, listener) } as never,
      () => manager
    )
    const waiting = (): Promise<void> => new Promise((resolve) => (endWait = resolve))
    /** Such as an export: asks for the database again after its save dialog. */
    const handler = async () =>
      wrapHandler(async () => {
        await waiting()
        return manager.getCurrent().getPath()
      })
    ipcMain.handle('export:variants', handler)
    ipcMain.handle('database:open', handler)
  })

  afterEach(async () => {
    await manager.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const call = (channel: string): Promise<unknown> => Promise.resolve(handlers.get(channel)!({}))

  it('refuses the database when another one was opened during the call', async () => {
    const answer = call('export:variants')
    await manager.switchDatabase(join(dir, 'b.db'))
    endWait()
    expect(await answer).toMatchObject({ userMessage: DATABASE_CONFIG.MESSAGES.SWITCHED })
  })

  it.each([
    ['closed', async () => manager.close()],
    ['recreated at the same path', async () => manager.open(join(dir, 'a.db'))]
  ])('refuses it when the database was %s during the call', async (_how, replace) => {
    const answer = call('export:variants')
    await replace()
    endWait()
    expect(await answer).toMatchObject({ userMessage: DATABASE_CONFIG.MESSAGES.SWITCHED })
  })

  it('goes on in the same database, and lets a call that opens one see it', async () => {
    const same = call('export:variants')
    endWait()
    expect(await same).toBe(join(dir, 'a.db'))

    const opening = call('database:open')
    await manager.switchDatabase(join(dir, 'b.db'))
    endWait()
    expect(await opening).toBe(join(dir, 'b.db'))
  })
})
