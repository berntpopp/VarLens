import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  __resetDatabasePathAllowlistForTests,
  addAllowedDatabasePath,
  assertNotDatabaseFile,
  isAllowedDatabasePath
} from '../../../src/main/security/database-path-allowlist'

/** Knows no database. */
const getManager = (): never =>
  ({ getCurrentPath: () => null, getRecentDatabases: () => [] }) as never

describe('database-path-allowlist', () => {
  beforeEach(() => __resetDatabasePathAllowlistForTests())

  const symlinkIt = process.platform === 'win32' ? it.skip : it

  symlinkIt('rejects an enrolled symlink after its target is changed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'varlens-db-authority-'))
    try {
      const targetA = join(root, 'a.db')
      const targetB = join(root, 'b.db')
      const selected = join(root, 'selected.db')
      writeFileSync(targetA, 'A')
      writeFileSync(targetB, 'B')
      symlinkSync(targetA, selected)

      await addAllowedDatabasePath(selected)
      expect(await isAllowedDatabasePath(selected, getManager)).toBe(true)

      rmSync(selected)
      symlinkSync(targetB, selected)
      expect(await isAllowedDatabasePath(selected, getManager)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  // The IPC layer logs the message, and a database may be named after a patient.
  it('refuses a database as write target without naming the file', async () => {
    const target = join(tmpdir(), 'Jane Example.db')
    const manager = { getCurrentPath: () => target, getRecentDatabases: () => [] }
    let error: unknown
    try {
      await assertNotDatabaseFile(target, () => manager as never)
    } catch (thrown) {
      error = thrown
    }
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).not.toContain('Example')
  })
})
