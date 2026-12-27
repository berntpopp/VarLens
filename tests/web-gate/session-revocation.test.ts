import { describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildAuthOverrides } from '../../src/web/server/routes/auth'
import {
  resolveDefaultRevocationsPath,
  SessionRevocations
} from '../../src/web/server/session-revocation'

describe('resolveDefaultRevocationsPath', () => {
  it('prefers VARLENS_REVOKED_SESSIONS_PATH if specified', () => {
    const custom = '/custom/path/revocations.json'
    expect(
      resolveDefaultRevocationsPath({
        VARLENS_REVOKED_SESSIONS_PATH: custom
      } as NodeJS.ProcessEnv)
    ).toBe(custom)
  })

  it('uses VARLENS_RECOVERY_KEY_DIR if set to absolute path', () => {
    const dir = '/absolute/recovery'
    expect(
      resolveDefaultRevocationsPath({
        VARLENS_RECOVERY_KEY_DIR: dir
      } as NodeJS.ProcessEnv)
    ).toBe(join(dir, 'web-revoked-sessions.json'))
  })

  it('defaults to persistent /data path regardless of VARLENS_SESSION_SECRET_HEX casing/whitespace', () => {
    const path1 = resolveDefaultRevocationsPath({
      VARLENS_SESSION_SECRET_HEX: '0123456789abcdef'
    } as NodeJS.ProcessEnv)
    const path2 = resolveDefaultRevocationsPath({
      VARLENS_SESSION_SECRET_HEX: '  0123456789ABCDEF  '
    } as NodeJS.ProcessEnv)
    expect(path1).toBe(join('/data', 'web-revoked-sessions.json'))
    expect(path2).toBe(join('/data', 'web-revoked-sessions.json'))
  })

  it('returns undefined in test environment without explicit config', () => {
    expect(
      resolveDefaultRevocationsPath({
        VITEST: 'true'
      } as NodeJS.ProcessEnv)
    ).toBeUndefined()

    expect(
      resolveDefaultRevocationsPath({
        NODE_ENV: 'test'
      } as NodeJS.ProcessEnv)
    ).toBeUndefined()
  })

  it('prefers VARLENS_RECOVERY_KEY_DIR even in test environment', () => {
    expect(
      resolveDefaultRevocationsPath({
        VITEST: 'true',
        VARLENS_RECOVERY_KEY_DIR: '/my/recovery/keys'
      } as NodeJS.ProcessEnv)
    ).toBe(join('/my/recovery/keys', 'web-revoked-sessions.json'))
  })
})

describe('SessionRevocations fail-closed persistence', () => {
  it('throws on startup if revocations file is corrupt', () => {
    const dir = mkdtempSync(join(tmpdir(), 'varlens-revoc-corrupt-'))
    const filePath = join(dir, 'revocations.json')
    try {
      writeFileSync(filePath, '{ invalid json: corrupt content', 'utf8')
      expect(() => new SessionRevocations(60_000, 10, Date.now, filePath)).toThrow(
        /Failed to load revoked sessions/
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // Failures that file modes cannot express: root reads and writes regardless of them.
  it('throws on startup if the revocations file cannot be read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'varlens-revoc-unreadable-'))
    const filePath = join(dir, 'revocations.json')
    try {
      mkdirSync(filePath)
      expect(() => new SessionRevocations(60_000, 10, Date.now, filePath)).toThrow(
        /Failed to load revoked sessions/
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('throws during revoke if persistence write fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'varlens-revoc-readonly-'))
    const filePath = join(dir, 'revocations.json')
    try {
      const revocations = new SessionRevocations(60_000, 10, Date.now, filePath)
      // A non-empty directory in the file's place: the write is refused at the rename.
      mkdirSync(join(filePath, 'occupied'), { recursive: true })
      expect(() => revocations.revoke('sid-fail')).toThrow(/Failed to persist revoked sessions/)
      expect(readdirSync(dir)).toEqual(['revocations.json'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('correctly persists and reloads valid revocations', () => {
    const dir = mkdtempSync(join(tmpdir(), 'varlens-revoc-valid-'))
    const filePath = join(dir, 'revocations.json')
    try {
      const now = 1000
      const r1 = new SessionRevocations(60_000, 10, () => now, filePath)
      r1.revoke('sid-valid-1')
      expect(r1.isRevoked('sid-valid-1')).toBe(true)

      const r2 = new SessionRevocations(60_000, 10, () => now, filePath)
      expect(r2.isRevoked('sid-valid-1')).toBe(true)
      expect(r2.isRevoked('sid-valid-2')).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('persists across restarts using default VARLENS_RECOVERY_KEY_DIR without passing storagePath', () => {
    const dir = mkdtempSync(join(tmpdir(), 'varlens-recovery-test-'))
    const oldEnv = process.env.VARLENS_RECOVERY_KEY_DIR
    process.env.VARLENS_RECOVERY_KEY_DIR = dir
    try {
      const now = 1000
      const r1 = new SessionRevocations(60_000, 10, () => now)
      r1.revoke('sid-persist-recovery')
      expect(r1.isRevoked('sid-persist-recovery')).toBe(true)

      // Second instance created without passing storagePath should pick up the file from VARLENS_RECOVERY_KEY_DIR
      const r2 = new SessionRevocations(60_000, 10, () => now)
      expect(r2.isRevoked('sid-persist-recovery')).toBe(true)
    } finally {
      if (oldEnv !== undefined) {
        process.env.VARLENS_RECOVERY_KEY_DIR = oldEnv
      } else {
        delete process.env.VARLENS_RECOVERY_KEY_DIR
      }
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('closes SSE streams, records audit, and deletes cookie before revoke throws', async () => {
    const closeSession = vi.fn()
    const invalidateUser = vi.fn()
    const writeExecute = vi.fn().mockResolvedValue(undefined)
    const session: {
      sid?: string
      user?: { id: number; username: string; role: string; passwordChangedAt: null }
      delete: () => void
    } = {
      sid: 'sid-logout-1',
      user: { id: 1, username: 'alice', role: 'analyst', passwordChangedAt: null },
      delete: vi.fn(() => {
        session.sid = undefined
        session.user = undefined
      })
    }
    const revoke = vi.fn(() => {
      throw new Error('Failed to persist revoked sessions')
    })

    const overrides = buildAuthOverrides()
    await expect(
      overrides['auth:logout'].handle(
        [],
        { session } as never,
        {} as never,
        {
          events: { closeSession },
          authService: { invalidateUser },
          session: { getWriteExecutor: () => ({ execute: writeExecute }) },
          sessions: { revoke }
        } as never
      )
    ).rejects.toThrow('Failed to persist revoked sessions')

    expect(closeSession).toHaveBeenCalledWith('sid-logout-1')
    expect(invalidateUser).toHaveBeenCalledWith('alice')
    expect(writeExecute).toHaveBeenCalledWith(expect.objectContaining({ type: 'audit:append' }))
    expect(session.delete).toHaveBeenCalledTimes(1)
    expect(revoke).toHaveBeenCalledWith('sid-logout-1')
  })
})
