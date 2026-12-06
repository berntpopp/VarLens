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
import { gateIpcMainOnDesktopAuth } from '../../../src/main/ipc/desktop-auth-gate'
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

      const fakeDbManager = {
        getCurrentSessionOrNull: () => ({ capabilities: { backend: 'sqlite' } })
      } as never

      const gated = gateIpcMainOnDesktopAuth(
        fakeIpcMain,
        () => fakeDbManager,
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
