import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: vi.fn(() => []) }
}))
vi.mock('electron-updater', () => ({
  autoUpdater: {
    on: vi.fn(),
    checkForUpdates: vi.fn(),
    downloadUpdate: vi.fn(),
    quitAndInstall: vi.fn()
  }
}))
vi.mock('@electron-toolkit/utils', () => ({
  is: { dev: false }
}))
import { DatabaseService } from '../../../src/main/database'
import {
  writeRecoverySidecar,
  recoverySidecarPathFor
} from '../../../src/main/database/recovery-sidecar'
import { DbKeyStore } from '../../../src/main/database/db-key-store'
import { sweepStaleZipTempDirs } from '../../../src/main/import/TempDirectoryManager'
import {
  gateIpcMainOnDesktopAuth,
  requiredDesktopRole
} from '../../../src/main/ipc/desktop-auth-gate'
import { SqliteWriteExecutor } from '../../../src/main/storage/sqlite/SqliteWriteExecutor'
import { runWithRequestContext } from '../../../src/main/security/request-context'
import { isSignedAutoInstallSupported } from '../../../src/main/services/AutoUpdater'
import {
  globalAnnotationAuditEntries,
  perCaseAnnotationAuditEntries
} from '../../../src/main/storage/annotation-audit'
import { ErrorCode, isIpcError } from '../../../src/shared/types/errors'

describe('security audit fixes (F-14, F-15, F-16, F-37, F-52)', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'varlens-sec-fixes-'))
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('F-14: annotation audit entries always use authenticated request actor over caller user_name', () => {
    const coords = { chr: '1', pos: 100, ref: 'A', alt: 'G', genome_build: 'GRCh38' }
    const entries = runWithRequestContext(
      {
        actor: { id: 7, username: 'real_analyst', role: 'analyst' },
        runtime: 'web',
        operation: 'annotations:upsertGlobal'
      },
      () =>
        globalAnnotationAuditEntries(
          coords,
          { acmg_classification: 'Pathogenic', starred: true, user_name: 'spoofed_admin' },
          null
        )
    )
    expect(entries.length).toBe(2)
    expect(entries.every((e) => e.user_name === 'real_analyst')).toBe(true)

    const perCase = runWithRequestContext(
      {
        actor: { id: 7, username: 'real_analyst', role: 'analyst' },
        runtime: 'desktop',
        operation: 'annotations:upsertPerCase'
      },
      () =>
        perCaseAnnotationAuditEntries(
          1,
          2,
          { tag_id: 9, acmg_evidence: '{}', user_name: 'spoofed_admin' },
          null
        )
    )
    expect(perCase.every((e) => e.user_name === 'real_analyst')).toBe(true)
  })

  it('F-15: desktop auth gate blocks unauthenticated, must-change-password, and unauthorized roles when accounts_enabled=1', async () => {
    const db = new DatabaseService(':memory:')
    try {
      db.database.exec(
        "INSERT OR REPLACE INTO database_settings (key, value) VALUES ('accounts_enabled', 'true')"
      )
      // Create an admin account and a viewer account
      const admin = await db.auth.createUser('admin', 'Admin', 'AdminPass123!', 'setup', 'admin')
      await db.auth.changePassword('admin', 'AdminPass123!', 'AdminPass456!')
      await db.auth.createUser('viewer1', 'Viewer', 'ViewerPass123!', 'admin', 'viewer')
      await db.auth.changePassword('viewer1', 'ViewerPass123!', 'ViewerPass456!')
      await db.auth.createUser('tempuser', 'Temp', 'TempPass123!', 'admin', 'analyst')

      const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()
      const fakeIpcMain = {
        handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown>) => {
          handlers.set(channel, fn)
        }
      } as unknown as Electron.IpcMain

      const session = { capabilities: { backend: 'sqlite' } }
      const whenReopened = vi.fn(async () => undefined)
      const fakeDbManager = {
        getCurrentSessionOrNull: vi.fn(() => session as typeof session | null),
        whenReopened
      }

      const gated = gateIpcMainOnDesktopAuth(
        fakeIpcMain,
        () => fakeDbManager as never,
        () => db
      )
      gated.handle('cases:list', async () => ['case-1'])
      gated.handle('annotations:upsertGlobal', async () => 'ok')
      gated.handle('cases:deleteAll', async () => 'deleted')
      gated.handle('auth:isAccountsEnabled', async () => true)

      // 1. Unauthenticated caller: pre-auth works, data channels rejected
      expect(await handlers.get('auth:isAccountsEnabled')!({})).toBe(true)
      const unauth = await handlers.get('cases:list')!({})
      expect(isIpcError(unauth) && unauth.code === ErrorCode.UNAUTHENTICATED).toBe(true)

      // 2. User with must_change_password = 1 is blocked from clinical data
      const tempRow = db.auth.getUser('tempuser')!
      db.setCurrentUser({ id: tempRow.id, username: tempRow.username, role: tempRow.role })
      const mustChange = await handlers.get('cases:list')!({})
      expect(isIpcError(mustChange) && mustChange.code === ErrorCode.FORBIDDEN).toBe(true)

      // 3. Viewer can read cases, cannot write annotations or deleteAll
      const viewerRow = db.auth.getUser('viewer1')!
      db.setCurrentUser({ id: viewerRow.id, username: viewerRow.username, role: viewerRow.role })
      expect(await handlers.get('cases:list')!({})).toEqual(['case-1'])
      const viewerWrite = await handlers.get('annotations:upsertGlobal')!({})
      expect(isIpcError(viewerWrite) && viewerWrite.code === ErrorCode.FORBIDDEN).toBe(true)
      const viewerAdmin = await handlers.get('cases:deleteAll')!({})
      expect(isIpcError(viewerAdmin) && viewerAdmin.code === ErrorCode.FORBIDDEN).toBe(true)

      // 4. Admin can do everything
      db.setCurrentUser({ id: admin.id, username: admin.username, role: admin.role })
      expect(await handlers.get('cases:deleteAll')!({})).toBe('deleted')

      // Closed while the account was looked up, to be opened again encrypted: it waits.
      fakeDbManager.getCurrentSessionOrNull.mockReturnValueOnce(session).mockReturnValueOnce(null)
      expect(await handlers.get('cases:deleteAll')!({})).toBe('deleted')
      expect(whenReopened).toHaveBeenCalledOnce()

      // The drive with the accounts does not answer: only what needs no database goes on.
      const { getUser } = db.auth
      db.auth.getUser = () => {
        throw new Error('the drive does not answer')
      }
      gated.handle('jobs:cancel', async () => 'cancelled')
      expect(await handlers.get('jobs:cancel')!({})).toBe('cancelled')
      expect(isIpcError(await handlers.get('cases:deleteAll')!({}))).toBe(true)
      db.auth.getUser = getUser

      // It may hang: a cancel does not even ask, and opening another database not for long.
      let hasAsked = false
      const offThread = db.offThread
      db.offThread = {
        read: () => {
          hasAsked = true
          return new Promise<never>(() => undefined)
        },
        write: () => new Promise<never>(() => undefined)
      }
      expect(await handlers.get('jobs:cancel')!({})).toBe('cancelled')
      expect(hasAsked).toBe(false)
      gated.handle('database:open', async () => 'opened')
      expect(await handlers.get('database:open')!({})).toBe('opened')
      expect(hasAsked).toBe(true)
      db.offThread = offThread

      // 5. Deactivated user is blocked even from auth:changePassword, and in-session
      // role demotion takes effect immediately without logout
      gated.handle('auth:changePassword', async () => true)
      await db.auth.deactivateUser('viewer1')
      db.setCurrentUser({ id: viewerRow.id, username: viewerRow.username, role: viewerRow.role })
      const deactChange = await handlers.get('auth:changePassword')!({})
      expect(isIpcError(deactChange) && deactChange.code === ErrorCode.UNAUTHENTICATED).toBe(true)

      await db.auth.createUser('analyst1', 'Analyst', 'AnalystPass123!', 'admin', 'analyst')
      await db.auth.changePassword('analyst1', 'AnalystPass123!', 'AnalystPass456!')
      const analystRow = db.auth.getUser('analyst1')!
      db.setCurrentUser({ id: analystRow.id, username: analystRow.username, role: 'analyst' })
      // Demote in DB while cached db.user still says 'analyst'
      await db.auth.setRole('analyst1', 'viewer')
      const demotedWrite = await handlers.get('annotations:upsertGlobal')!({})
      expect(isIpcError(demotedWrite) && demotedWrite.code === ErrorCode.FORBIDDEN).toBe(true)
    } finally {
      db.close()
    }
  })

  it('F-15: requiredDesktopRole covers real IPC channel names and fails closed to admin', () => {
    // Real write channels (including camelCase analysisGroups and presets) require analyst
    expect(requiredDesktopRole('presets:create')).toBe('analyst')
    expect(requiredDesktopRole('analysisGroups:update')).toBe('analyst')
    expect(requiredDesktopRole('transcripts:switch')).toBe('analyst')
    expect(requiredDesktopRole('region-files:importBed')).toBe('analyst')
    expect(requiredDesktopRole('cohort:rebuildSummary')).toBe('analyst')
    expect(requiredDesktopRole('batch-import:checkDuplicates')).toBe('analyst')
    expect(requiredDesktopRole('cases:startDelete', [{ mode: 'single' }])).toBe('analyst')

    // Destructive DB, cache-clear, policy, delete-all, and unknown channels fail closed to admin
    expect(requiredDesktopRole('cases:startDelete', [{ mode: 'all' }])).toBe('admin')
    expect(requiredDesktopRole('database:deleteFile')).toBe('admin')
    expect(requiredDesktopRole('database:rekey')).toBe('admin')
    expect(requiredDesktopRole('database:overview')).toBe('admin')
    expect(requiredDesktopRole('vep:clearCache')).toBe('admin')
    expect(requiredDesktopRole('reference-services:setPolicy')).toBe('admin')
    expect(requiredDesktopRole('brand-new:unknownChannel')).toBe('admin')

    // Explicit pre-auth database discovery channels remain accessible before login
    expect(requiredDesktopRole('database:info')).toBeNull()
    expect(requiredDesktopRole('database:open')).toBeNull()
    expect(requiredDesktopRole('auth:desktopStatus')).toBeNull()
    expect(requiredDesktopRole('auth:desktopSignIn')).toBeNull()
    expect(requiredDesktopRole('auth:desktopCancelSignIn')).toBeNull()
    expect(requiredDesktopRole('auth:desktopLock')).toBeNull()
  })

  it('F-14: SqliteWriteExecutor preserves authenticated actor across queued writes', async () => {
    const db = new DatabaseService(':memory:')
    try {
      const executor = new SqliteWriteExecutor(db, { workerPath: null })
      await runWithRequestContext(
        {
          actor: { id: 42, username: 'verified_user', role: 'analyst' },
          runtime: 'desktop',
          operation: 'annotations:upsertGlobal'
        },
        () =>
          executor.execute({
            type: 'annotations:upsertGlobalWithAudit',
            params: [
              { chr: '1', pos: 100, ref: 'A', alt: 'G', genome_build: 'GRCh38' },
              { starred: true, user_name: 'spoofed_actor' }
            ]
          })
      )
      const auditRows = db.auditLog.query({ entity_type: 'variant_annotation' }).data
      expect(auditRows.length).toBeGreaterThan(0)
      expect(auditRows.every((r) => r.user_name === 'verified_user')).toBe(true)
    } finally {
      db.close()
    }
  })

  it('F-16: blocks unsigned Linux AppImage auto-install while allowing macOS and Windows', () => {
    expect(isSignedAutoInstallSupported('linux')).toBe(false)
    expect(isSignedAutoInstallSupported('darwin')).toBe(true)
    expect(isSignedAutoInstallSupported('win32')).toBe(true)
  })

  it('F-37: writes recovery sidecar and key registry with 0o600 permissions on POSIX', () => {
    if (process.platform === 'win32') return

    const dbPath = join(tmpDir, 'test.db')
    writeRecoverySidecar(dbPath, {
      kdf: 'scrypt',
      params: { N: 16384, r: 8, p: 1 },
      salt: 'AA==',
      iv: 'BB==',
      tag: 'CC==',
      ciphertext: 'DD=='
    })
    const sidecarMode = statSync(recoverySidecarPathFor(dbPath)).mode & 0o777
    expect(sidecarMode).toBe(0o600)

    const regPath = join(tmpDir, 'db-keys.json')
    const store = new DbKeyStore({
      registryPath: regPath,
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from(s, 'utf8'),
        decryptString: (b) => b.toString('utf8')
      }
    })
    store.createManagedKey(dbPath)
    const regMode = statSync(regPath).mode & 0o777
    expect(regMode).toBe(0o600)
  })

  it('F-52d: sweepStaleZipTempDirs ignores symlinks instead of following and deleting target dirs', () => {
    const victimDir = join(tmpDir, 'victim-dir')
    mkdirSync(victimDir)
    writeFileSync(join(victimDir, 'important.txt'), 'keep', 'utf8')
    const oldTime = new Date(Date.now() - 3 * 60 * 60 * 1000)
    utimesSync(victimDir, oldTime, oldTime)

    const scanRoot = join(tmpDir, 'scan')
    mkdirSync(scanRoot)
    const symlinkPath = join(scanRoot, 'varlens-zip-evil')
    symlinkSync(victimDir, symlinkPath)

    const removeMock = vi.fn()
    sweepStaleZipTempDirs(scanRoot, Date.now(), removeMock)
    expect(removeMock).not.toHaveBeenCalled()
  })
})
