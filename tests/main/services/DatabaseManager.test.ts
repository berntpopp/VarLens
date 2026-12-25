/**
 * Tests for DatabaseManager - lifecycle, switching, rollback, and error handling
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { tmpdir } from 'os'
import { join } from 'path'
import { unlinkSync, existsSync, statSync, writeFileSync } from 'fs'
import { DatabaseManager } from '../../../src/main/services/DatabaseManager'
import { RecentDatabasesService } from '../../../src/main/services/RecentDatabasesService'
import { DatabaseError } from '../../../src/main/database/errors'
import { DATABASE_CONFIG } from '../../../src/shared/config'
import { jobRunner } from '../../../src/main/services/jobs/runner'

/** A path where nothing is yet. */
function newDbPath(suffix = ''): string {
  return join(
    tmpdir(),
    `varlens-test-dbmgr-${Date.now()}-${Math.random().toString(36).slice(2)}${suffix}.db`
  )
}

/** An empty file, which SQLite takes for a database without tables. */
function tempDbPath(suffix = ''): string {
  const path = newDbPath(suffix)
  writeFileSync(path, '')
  return path
}

// Helper to clean up temp files including WAL/SHM
function cleanupDb(dbPath: string): void {
  for (const ext of ['', '-wal', '-shm']) {
    const p = dbPath + ext
    if (existsSync(p)) {
      try {
        unlinkSync(p)
      } catch {
        // Best effort
      }
    }
  }
}

const CANNOT_BE_OPENED = expect.objectContaining({
  userMessage: DATABASE_CONFIG.MESSAGES.FILE_NOT_OPENED
})

describe('DatabaseManager', () => {
  let settingsPath: string
  let recentService: RecentDatabasesService
  let manager: DatabaseManager

  beforeEach(() => {
    settingsPath = join(
      tmpdir(),
      `varlens-test-settings-${Date.now()}-${Math.random().toString(36).slice(2)}.json`
    )
    recentService = new RecentDatabasesService(settingsPath)
    manager = new DatabaseManager(recentService)
  })

  afterEach(async () => {
    await manager.close()
    if (existsSync(settingsPath)) {
      try {
        unlinkSync(settingsPath)
      } catch {
        // Best effort
      }
    }
  })

  describe('open()', () => {
    it('opens a database file', async () => {
      const dbPath = tempDbPath()
      try {
        await manager.open(dbPath)
        expect(manager.getCurrentPath()).toBe(dbPath)
        expect(manager.getCurrent()).toBeDefined()
        expect(manager.getCurrentInfo()).toEqual({
          sessionId: expect.any(String),
          path: dbPath,
          name: expect.stringContaining('.db'),
          encrypted: false,
          unencryptedMigratable: true
        })
      } finally {
        await manager.close()
        cleanupDb(dbPath)
      }
    })

    it('closes previous database when opening a new one', async () => {
      const db1 = tempDbPath('-1')
      const db2 = tempDbPath('-2')
      try {
        await manager.open(db1)
        expect(manager.getCurrentPath()).toBe(db1)

        await manager.open(db2)
        expect(manager.getCurrentPath()).toBe(db2)
      } finally {
        await manager.close()
        cleanupDb(db1)
        cleanupDb(db2)
      }
    })

    it('adds to recent databases list', async () => {
      const dbPath = tempDbPath()
      try {
        await manager.open(dbPath)
        const recent = manager.getRecentDatabases()
        expect(recent).toHaveLength(1)
        expect(recent[0].path).toBe(dbPath)
      } finally {
        await manager.close()
        cleanupDb(dbPath)
      }
    })

    it('says that the file cannot be opened for an invalid path', async () => {
      await expect(
        manager.open('/nonexistent/directory/that/does/not/exist/test.db')
      ).rejects.toThrow(CANNOT_BE_OPENED)
    })

    it('throws DatabaseError when trying to open a non-database file', async () => {
      const fakePath = tempDbPath('-fake')
      writeFileSync(fakePath, 'this is not a database')
      try {
        await expect(manager.open(fakePath)).rejects.toThrow(DatabaseError)
      } finally {
        cleanupDb(fakePath)
      }
    })
  })

  describe('createDatabase()', () => {
    it('creates a new database file', async () => {
      const dbPath = newDbPath()
      try {
        await manager.createDatabase(dbPath)
        expect(existsSync(dbPath)).toBe(true)
        expect(manager.getCurrentPath()).toBe(dbPath)
        expect(manager.getCurrent()).toBeDefined()
      } finally {
        await manager.close()
        cleanupDb(dbPath)
      }
    })

    it('closes previous database before creating new one', async () => {
      const db1 = tempDbPath('-1')
      const db2 = tempDbPath('-2')
      try {
        await manager.open(db1)
        expect(manager.getCurrentPath()).toBe(db1)

        await manager.createDatabase(db2)
        expect(manager.getCurrentPath()).toBe(db2)
      } finally {
        await manager.close()
        cleanupDb(db1)
        cleanupDb(db2)
      }
    })

    it('adds to recent databases list', async () => {
      const dbPath = tempDbPath()
      try {
        await manager.createDatabase(dbPath)
        const recent = manager.getRecentDatabases()
        expect(recent).toHaveLength(1)
        expect(recent[0].path).toBe(dbPath)
      } finally {
        await manager.close()
        cleanupDb(dbPath)
      }
    })

    it('says that the file cannot be opened for an invalid path', async () => {
      await expect(
        manager.createDatabase('/nonexistent/directory/that/does/not/exist/test.db')
      ).rejects.toThrow(CANNOT_BE_OPENED)
    })

    it('keeps the previous database open when creation fails (#496)', async () => {
      const db1 = tempDbPath('-1')
      const notADb = tempDbPath('-bad')
      writeFileSync(notADb, 'not a database')
      try {
        await manager.open(db1)

        await expect(manager.createDatabase(notADb)).rejects.toThrow(DatabaseError)

        expect(manager.getCurrentPath()).toBe(db1)
        expect(manager.getCurrent().database.prepare('SELECT 1').get()).toBeDefined()
      } finally {
        await manager.close()
        cleanupDb(db1)
        cleanupDb(notADb)
      }
    })
  })

  describe('while database work is running (#496)', () => {
    it.each(['open', 'createDatabase', 'switchDatabase'] as const)(
      '%s is refused and the current database stays open',
      async (operation) => {
        const db1 = tempDbPath('-1')
        const db2 = tempDbPath('-2')
        let release: () => void = () => undefined
        try {
          await manager.open(db1)
          const job = jobRunner.enqueue(
            'import_batch',
            {},
            () => new Promise<void>((resolve) => (release = resolve))
          )
          try {
            await expect(manager[operation](db2)).rejects.toThrow(/in progress \(import batch\)/)
            expect(manager.getCurrentPath()).toBe(db1)
            expect(statSync(db2).size).toBe(0)
          } finally {
            release()
            await job.result
          }

          await manager[operation](db2)
          expect(manager.getCurrentPath()).toBe(db2)
        } finally {
          await manager.close()
          cleanupDb(db1)
          cleanupDb(db2)
        }
      }
    )
  })

  describe('switchDatabase()', () => {
    it('switches from one database to another', async () => {
      const db1 = tempDbPath('-1')
      const db2 = tempDbPath('-2')
      try {
        await manager.open(db1)
        expect(manager.getCurrentPath()).toBe(db1)

        await manager.createDatabase(db2)
        await manager.close()

        await manager.open(db1)
        await manager.switchDatabase(db2)
        expect(manager.getCurrentPath()).toBe(db2)
      } finally {
        await manager.close()
        cleanupDb(db1)
        cleanupDb(db2)
      }
    })

    it('rolls back to previous database on failure', async () => {
      const db1 = tempDbPath('-1')
      try {
        await manager.open(db1)
        expect(manager.getCurrentPath()).toBe(db1)

        await expect(
          manager.switchDatabase('/nonexistent/directory/that/does/not/exist/bad.db')
        ).rejects.toThrow(CANNOT_BE_OPENED)

        expect(manager.getCurrentPath()).toBe(db1)
        expect(manager.getCurrent()).toBeDefined()
        const result = manager.getCurrent().database.prepare('SELECT 1 as test').get() as {
          test: number
        }
        expect(result.test).toBe(1)
      } finally {
        await manager.close()
        cleanupDb(db1)
      }
    })

    it('rolls back to previous database when opening corrupted file', async () => {
      const db1 = tempDbPath('-1')
      const badDb = tempDbPath('-bad')
      writeFileSync(badDb, 'this is not a database file')
      try {
        await manager.open(db1)
        expect(manager.getCurrentPath()).toBe(db1)

        await expect(manager.switchDatabase(badDb)).rejects.toThrow(DatabaseError)

        expect(manager.getCurrentPath()).toBe(db1)
        expect(manager.getCurrent()).toBeDefined()
      } finally {
        await manager.close()
        cleanupDb(db1)
        cleanupDb(badDb)
      }
    })

    it('works when switching from no database (null state)', async () => {
      const dbPath = tempDbPath()
      try {
        expect(manager.getCurrentPath()).toBeNull()

        await manager.switchDatabase(dbPath)
        expect(manager.getCurrentPath()).toBe(dbPath)
      } finally {
        await manager.close()
        cleanupDb(dbPath)
      }
    })

    it('restores null state on failure when no previous database', async () => {
      expect(manager.getCurrentPath()).toBeNull()

      await expect(manager.switchDatabase('/nonexistent/directory/bad.db')).rejects.toThrow(
        CANNOT_BE_OPENED
      )

      expect(manager.getCurrentPath()).toBeNull()
    })

    it('updates recent databases list on successful switch', async () => {
      const db1 = tempDbPath('-1')
      const db2 = tempDbPath('-2')
      try {
        await manager.open(db1)
        await manager.switchDatabase(db2)
        const recent = manager.getRecentDatabases()
        expect(recent.length).toBeGreaterThanOrEqual(2)
        expect(recent[0].path).toBe(db2)
      } finally {
        await manager.close()
        cleanupDb(db1)
        cleanupDb(db2)
      }
    })

    it('does not update recent databases on failed switch', async () => {
      const db1 = tempDbPath('-1')
      try {
        await manager.open(db1)
        const recentBefore = manager.getRecentDatabases()

        await expect(manager.switchDatabase('/nonexistent/bad.db')).rejects.toThrow(
          CANNOT_BE_OPENED
        )

        const recentAfter = manager.getRecentDatabases()
        expect(recentAfter).toEqual(recentBefore)
      } finally {
        await manager.close()
        cleanupDb(db1)
      }
    })
  })

  it.each(['open', 'switchDatabase'] as const)(
    '%s never creates a database where the file is gone',
    async (operation) => {
      const [current, gone] = [tempDbPath('-1'), newDbPath('-gone')]
      try {
        await manager.open(current)
        await expect(manager[operation](gone)).rejects.toThrow(CANNOT_BE_OPENED)
        expect(existsSync(gone)).toBe(false)
        expect(manager.getRecentDatabases().map(({ path }) => path)).toEqual([current])
      } finally {
        await manager.close()
        cleanupDb(current)
      }
    }
  )

  describe('openDetectEncryption()', () => {
    it('detects plaintext database', async () => {
      const dbPath = tempDbPath()
      try {
        await manager.createDatabase(dbPath)
        await manager.close()

        const result = await manager.openDetectEncryption(dbPath)
        expect(result.needsPassword).toBe(false)
      } finally {
        cleanupDb(dbPath)
      }
    })

    it('says that a file that is not there cannot be opened', async () => {
      await expect(manager.openDetectEncryption('/nonexistent/bad.db')).rejects.toThrow(
        CANNOT_BE_OPENED
      )
    })

    it('throws for a missing file in an existing folder and does not create it (#489)', async () => {
      const missing = newDbPath('-missing')
      try {
        await expect(manager.openDetectEncryption(missing)).rejects.toThrow(CANNOT_BE_OPENED)
        expect(existsSync(missing)).toBe(false)
      } finally {
        cleanupDb(missing)
      }
    })

    it('treats an unreadable/corrupted file as needing a password -- SQLite cannot distinguish it from a wrong-key encrypted file', async () => {
      const badPath = tempDbPath('-bad')
      writeFileSync(badPath, 'not a database')
      try {
        const result = await manager.openDetectEncryption(badPath)
        expect(result.needsPassword).toBe(true)
      } finally {
        cleanupDb(badPath)
      }
    })

    for (const signature of DATABASE_CONFIG.NON_DATABASE_SIGNATURES) {
      it(`reports a file starting with ${JSON.stringify(signature)} as damaged, not as encrypted`, async () => {
        const badPath = tempDbPath('-sig')
        writeFileSync(
          badPath,
          Buffer.concat([Buffer.from(signature, 'latin1'), Buffer.alloc(4096, 7)])
        )
        try {
          await expect(manager.openDetectEncryption(badPath)).rejects.toThrow(
            expect.objectContaining({ userMessage: DATABASE_CONFIG.MESSAGES.NOT_A_DATABASE })
          )
        } finally {
          cleanupDb(badPath)
        }
      })
    }

    it('detects a genuinely SQLCipher-encrypted database (opened with no key) as needing a password', async () => {
      const dbPath = tempDbPath('-enc')
      try {
        await manager.createDatabase(
          dbPath,
          '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd'
        )
        await manager.close()

        const result = await manager.openDetectEncryption(dbPath)
        expect(result.needsPassword).toBe(true)
      } finally {
        cleanupDb(dbPath)
      }
    })
  })

  describe('close()', () => {
    it('safely closes when no database is open', async () => {
      await manager.close()
      expect(manager.getCurrentPath()).toBeNull()
    })

    it('clears state after closing', async () => {
      const dbPath = tempDbPath()
      try {
        await manager.open(dbPath)
        expect(manager.getCurrentPath()).toBe(dbPath)

        await manager.close()
        expect(manager.getCurrentPath()).toBeNull()
        expect(manager.getCurrentInfo()).toBeNull()
      } finally {
        cleanupDb(dbPath)
      }
    })

    it('can be called multiple times safely', async () => {
      const dbPath = tempDbPath()
      try {
        await manager.open(dbPath)
        await manager.close()
        await manager.close()
        expect(manager.getCurrentPath()).toBeNull()
      } finally {
        cleanupDb(dbPath)
      }
    })
  })

  describe('getCurrent()', () => {
    it('throws DatabaseError when no database is open', () => {
      expect(() => {
        manager.getCurrent()
      }).toThrow(DatabaseError)
    })

    it('returns current database service', async () => {
      const dbPath = tempDbPath()
      try {
        await manager.open(dbPath)
        const current = manager.getCurrent()
        expect(current).toBeDefined()
        expect(current.getPath()).toBe(dbPath)
      } finally {
        await manager.close()
        cleanupDb(dbPath)
      }
    })
  })

  describe('getCurrentInfo()', () => {
    it('returns null when no database is open', () => {
      expect(manager.getCurrentInfo()).toBeNull()
    })

    it('returns info for plaintext database', async () => {
      const dbPath = tempDbPath()
      try {
        await manager.open(dbPath)
        const info = manager.getCurrentInfo()
        expect(info).toEqual({
          sessionId: expect.any(String),
          path: dbPath,
          name: expect.any(String),
          encrypted: false,
          unencryptedMigratable: true
        })
      } finally {
        await manager.close()
        cleanupDb(dbPath)
      }
    })
  })

  describe('multiple operations sequence', () => {
    it('handles open → switch → switch → close correctly', async () => {
      const db1 = tempDbPath('-1')
      const db2 = tempDbPath('-2')
      const db3 = tempDbPath('-3')
      try {
        await manager.open(db1)
        expect(manager.getCurrentPath()).toBe(db1)

        await manager.switchDatabase(db2)
        expect(manager.getCurrentPath()).toBe(db2)

        await manager.switchDatabase(db3)
        expect(manager.getCurrentPath()).toBe(db3)

        await manager.close()
        expect(manager.getCurrentPath()).toBeNull()
      } finally {
        cleanupDb(db1)
        cleanupDb(db2)
        cleanupDb(db3)
      }
    })

    it('handles open → failed switch → successful switch correctly', async () => {
      const db1 = tempDbPath('-1')
      const db2 = tempDbPath('-2')
      try {
        await manager.open(db1)

        await expect(manager.switchDatabase('/nonexistent/bad.db')).rejects.toThrow(
          CANNOT_BE_OPENED
        )
        expect(manager.getCurrentPath()).toBe(db1)

        await manager.switchDatabase(db2)
        expect(manager.getCurrentPath()).toBe(db2)
      } finally {
        await manager.close()
        cleanupDb(db1)
        cleanupDb(db2)
      }
    })
  })

  describe('removeRecentDatabase()', () => {
    it('removes a database from the recent list', async () => {
      const db1 = tempDbPath('-1')
      const db2 = tempDbPath('-2')
      try {
        await manager.open(db1)
        await manager.switchDatabase(db2)
        expect(manager.getRecentDatabases()).toHaveLength(2)

        manager.removeRecentDatabase(db1)
        const recent = manager.getRecentDatabases()
        expect(recent).toHaveLength(1)
        expect(recent[0].path).toBe(db2)
      } finally {
        await manager.close()
        cleanupDb(db1)
        cleanupDb(db2)
      }
    })

    it('does nothing when removing non-existent path', async () => {
      const dbPath = tempDbPath()
      try {
        await manager.open(dbPath)
        expect(manager.getRecentDatabases()).toHaveLength(1)

        manager.removeRecentDatabase('/nonexistent/fake.db')
        expect(manager.getRecentDatabases()).toHaveLength(1)
      } finally {
        await manager.close()
        cleanupDb(dbPath)
      }
    })
  })
})
