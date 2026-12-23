/**
 * The localStorage of a version that was served from file:// (#745). The
 * fixture is what Chromium 43's Electron wrote for that origin over two
 * sessions: compressed tables and a log, with overwritten and removed keys.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  readFileOriginStorage,
  takeFileOriginStorage
} from '../../../src/main/legacy-storage/file-origin-storage'

const electron = vi.hoisted(() => ({
  profile: '',
  scripts: [] as string[],
  loadURL: vi.fn(async () => undefined)
}))
vi.mock('electron', () => ({
  protocol: {},
  app: { getPath: () => electron.profile },
  WebContentsView: class {
    webContents = {
      loadURL: electron.loadURL,
      executeJavaScript: async (script: string) => void electron.scripts.push(script),
      session: { flushStorageData: () => undefined },
      close: () => undefined
    }
  }
}))
vi.mock('../../../src/main/services/MainLogger', () => ({
  mainLogger: { info: vi.fn(), warn: vi.fn() }
}))

const FIXTURE = join(__dirname, '../../fixtures/file-origin-storage')
const STORED = {
  'unicode ü 😀': 'grün 😀',
  empty: '',
  filler: 'small',
  latin: 'grün',
  varlens_user_settings_v1: '{"themePreference":"dark"}'
}

let leveldb: string

beforeEach(() => {
  electron.profile = mkdtempSync(join(tmpdir(), 'file-origin-storage-'))
  electron.scripts = []
  electron.loadURL.mockReset()
  leveldb = join(electron.profile, 'Local Storage', 'leveldb')
})
afterEach(() => rmSync(electron.profile, { recursive: true, force: true }))

function writeOldProfile(): void {
  mkdirSync(leveldb, { recursive: true })
  for (const name of readdirSync(FIXTURE)) {
    writeFileSync(join(leveldb, name.slice(0, -3)), gunzipSync(readFileSync(join(FIXTURE, name))))
  }
}

/** Runs what was sent to the page against a storage that already holds `current`. */
function storedInPage(current: Record<string, string> = {}): Record<string, string> {
  const localStorage = {
    getItem: (key: string) => current[key] ?? null,
    setItem: (key: string, value: string) => void (current[key] = value)
  }
  for (const script of electron.scripts) new Function('localStorage', script)(localStorage)
  return current
}

describe('file:// localStorage', () => {
  it('reads the current values Chromium wrote', () => {
    writeOldProfile()
    expect(readFileOriginStorage(electron.profile)).toEqual(STORED)
  })

  it('stores them under app:// once, and keeps newer values', async () => {
    writeOldProfile()
    await takeFileOriginStorage()()
    expect(electron.loadURL).toHaveBeenCalledWith('app://varlens/favicon.svg')
    expect(storedInPage({ latin: 'newer' })).toEqual({ ...STORED, latin: 'newer' })

    electron.scripts = []
    await takeFileOriginStorage()()
    expect(electron.scripts).toEqual([])
  })

  it('opens no page for a new profile', async () => {
    await takeFileOriginStorage()()
    expect(electron.loadURL).not.toHaveBeenCalled()
  })

  it('tries again on the next start after a failure', async () => {
    writeOldProfile()
    electron.loadURL.mockRejectedValueOnce(new Error('no page'))
    await takeFileOriginStorage()()
    expect(electron.scripts).toEqual([])

    await takeFileOriginStorage()()
    expect(storedInPage()).toEqual(STORED)
  })

  it('starts the app without the settings when the files are damaged', async () => {
    writeOldProfile()
    const table = readdirSync(leveldb).find((name) => name.endsWith('.ldb'))!
    writeFileSync(join(leveldb, table), 'damaged')
    await takeFileOriginStorage()()
    expect(electron.loadURL).not.toHaveBeenCalled()
  })

  it('ignores a write that was cut off', () => {
    writeOldProfile()
    const log = join(
      leveldb,
      readdirSync(leveldb).find((name) => name.endsWith('.log'))!
    )
    writeFileSync(log, readFileSync(log).subarray(0, -1))
    // The log held the last session's final changes in one record.
    expect(Object.keys(readFileOriginStorage(electron.profile))).toContain('gone')
  })
})
