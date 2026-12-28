/**
 * The open guard's seam in DatabaseManager (#295): an AppError (including an
 * open guard refusal) keeps its own code and message, while plain errors are
 * wrapped as DatabaseError.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const opening = vi.hoisted(() => ({ failure: undefined as unknown }))
vi.mock('../../../src/main/database/migrate-off-thread', () => ({
  migrateSqliteOffThread: async () => ({})
}))
vi.mock('../../../src/main/storage/sqlite/createSqliteStorageSession', () => ({
  createSqliteStorageSession: () => {
    throw opening.failure
  }
}))

import { DatabaseError } from '../../../src/main/database/errors'
import { ConflictError, ForbiddenError } from '../../../src/main/ipc/errors'
import { DatabaseManager } from '../../../src/main/services/DatabaseManager'
import { RecentDatabasesService } from '../../../src/main/services/RecentDatabasesService'

describe('DatabaseManager open errors', () => {
  let dir: string
  let manager: DatabaseManager

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'varlens-guard-seam-'))
    manager = new DatabaseManager(new RecentDatabasesService(join(dir, 'settings.json')))
    opening.failure = new ConflictError('The database is busy.')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('passes AppError through and wraps plain errors as DatabaseError', async () => {
    const path = join(dir, 'a.db')
    await expect(manager.open(path)).rejects.toBe(opening.failure)
    await expect(manager.switchDatabase(path)).rejects.toBe(opening.failure)
    await expect(manager.createDatabase(path)).rejects.toBe(opening.failure)

    opening.failure = new Error('disk full')
    await expect(manager.open(path)).rejects.toBeInstanceOf(DatabaseError)
    await expect(manager.switchDatabase(path)).rejects.toBeInstanceOf(DatabaseError)
    await expect(manager.createDatabase(path)).rejects.toBeInstanceOf(DatabaseError)
  })

  it('propagates openGuard refusals without wrapping', async () => {
    const refusal = new ForbiddenError('Blocked by guard', 'Blocked by guard')
    manager.setOpenGuard({
      checkKey: () => {
        throw refusal
      },
      checkSession: async () => undefined
    })
    const path = join(dir, 'a.db')
    await expect(manager.open(path)).rejects.toBe(refusal)
    await expect(manager.switchDatabase(path)).rejects.toBe(refusal)
    await expect(manager.createDatabase(path)).rejects.toBe(refusal)
  })
})
