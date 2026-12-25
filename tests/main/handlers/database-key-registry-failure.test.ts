/**
 * The key registry of this computer may be read-only or locked. Once a database is
 * open that must not turn into a failed opening: the page would go on showing the
 * old one while main works in the new one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DbKeyStore } from '../../../src/main/database/db-key-store'
import {
  createDatabase,
  openDatabase
} from '../../../src/main/ipc/handlers/database-lifecycle-logic'
import { migrateCurrentToEncrypted } from '../../../src/main/ipc/handlers/database-migration-logic'
import { DatabaseManager } from '../../../src/main/services/DatabaseManager'
import { RecentDatabasesService } from '../../../src/main/services/RecentDatabasesService'
import { DATABASE_CONFIG } from '../../../src/shared/config'
import { createRepositories } from '../../../src/main/database/createRepositories'

const PASSPHRASE = 'correct horse battery staple'
const WARNING = DATABASE_CONFIG.MESSAGES.KEYS_NOT_STORED

describe('a key registry that cannot be written after a database was opened', () => {
  let dir: string
  let manager: DatabaseManager
  const callbacks = { triggerStartupRebuild: () => undefined }

  const file = (name: string): string => join(dir, name)
  const newKeyStore = (registry = 'keys.json'): DbKeyStore =>
    new DbKeyStore({
      registryPath: file(registry),
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (plain) => Buffer.from(plain),
        decryptString: (encrypted) => encrypted.toString()
      }
    })

  /** Lets that many writes of the registry through, then none any more. */
  function failWritesAfter(keyStore: DbKeyStore, allowed: number): void {
    const steps = keyStore as unknown as { save: (registry: unknown) => void }
    const save = steps.save.bind(keyStore)
    let writes = 0
    vi.spyOn(steps, 'save').mockImplementation((registry) => {
      if (++writes > allowed) throw new Error('EPERM: operation not permitted, rename')
      save(registry)
    })
  }

  const open = (path: string, keyStore: DbKeyStore, password?: string) =>
    openDatabase(
      { path, password },
      () => manager.getCurrent(),
      () => manager,
      callbacks,
      keyStore
    )

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'varlens-key-registry-'))
    manager = new DatabaseManager(new RecentDatabasesService(file('settings.json')))
    await manager.createDatabase(file('a.db'))
  })

  afterEach(async () => {
    await manager.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it.each([
    ['a stored key', undefined],
    ['a passphrase', PASSPHRASE]
  ])('keeps the database created with %s, and its key', async (_how, setupPassphrase) => {
    const keyStore = newKeyStore()
    failWritesAfter(keyStore, 1)
    const params = { path: file('new.db'), setupPassphrase }
    const result = await createDatabase(params, () => manager, keyStore)

    expect(result).toMatchObject({ success: true, warning: WARNING, info: { encrypted: true } })
    expect(manager.getCurrentPath()).toBe(file('new.db'))
    // The next start finds the key, and settles the entry.
    await manager.switchDatabase(file('a.db'))
    const again = newKeyStore()
    const reopened = await open(file('new.db'), again, setupPassphrase)
    expect(reopened).toMatchObject({ success: true })
    expect(again.getKeyStateForPath(file('new.db'))).toBe('active')
  })

  it('opens a database that came from another computer', async () => {
    const elsewhere = newKeyStore('elsewhere.json')
    const params = { path: file('moved.db'), setupPassphrase: PASSPHRASE }
    await createDatabase(params, () => manager, elsewhere)
    await manager.switchDatabase(file('a.db'))

    const keyStore = newKeyStore()
    failWritesAfter(keyStore, 0)
    const result = await open(file('moved.db'), keyStore, PASSPHRASE)
    expect(result).toMatchObject({
      success: true,
      warning: WARNING,
      info: { path: file('moved.db'), sessionId: manager.getSessionId(), keyManaged: false }
    })
  })

  it('opens the database after its encryption', async () => {
    const keyStore = newKeyStore()
    const shown = manager.getSessionId()
    createRepositories(manager.getCurrent().database).tags.createTag('T', '#ffffff')
    failWritesAfter(keyStore, 1)
    const options = { consent: true }
    const result = await migrateCurrentToEncrypted(options, () => manager, keyStore, callbacks)

    expect(result).toMatchObject({ success: true, warning: WARNING, info: { encrypted: true } })
    expect(result.info?.sessionId).toBe(manager.getSessionId())
    expect(result.info?.sessionId).not.toBe(shown)
    expect(manager.isOpenSession(shown)).toBe(true)
    expect(manager.getCurrent().database.prepare('SELECT name FROM tags').all()).toContainEqual({
      name: 'T'
    })
  })

  it('has no warning when it can be written', async () => {
    const result = await createDatabase({ path: file('new.db') }, () => manager, newKeyStore())
    expect(result.warning).toBeUndefined()
  })
})
