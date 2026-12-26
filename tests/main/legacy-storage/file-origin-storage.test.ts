/**
 * The localStorage of a version that was served from file:// (#745). The
 * fixture is what Chromium 43's Electron wrote for that origin over
 * eight sessions: compressed tables, a log and the manifest that names them, with
 * overwritten and removed keys.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  readStoredItems,
  takeFileOriginStorage
} from '../../../src/main/legacy-storage/file-origin-storage'
import { maskedCrc32c } from '../../../src/main/legacy-storage/leveldb-reader'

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

/** What the page holds afterwards. */
const MOVED = { ...STORED, varlens_file_origin_moved: '1' }

let leveldb: string

beforeEach(() => {
  electron.profile = mkdtempSync(join(tmpdir(), 'file-origin-storage-'))
  electron.scripts = []
  electron.loadURL.mockReset()
  leveldb = join(electron.profile, 'Local Storage', 'leveldb')
})
afterEach(() => rmSync(electron.profile, { recursive: true, force: true }))

const readOldItems = (): Record<string, string> => readStoredItems(electron.profile, 'file://')
const marker = (): string => join(electron.profile, 'renderer-storage-migrated')
const fileWith = (ending: string): string =>
  join(
    leveldb,
    readdirSync(leveldb).find((name) => name.endsWith(ending))!
  )

/** Changes one bit in the middle of a file. */
function flipBit(path: string): void {
  const bytes = readFileSync(path)
  bytes[bytes.length >> 1] ^= 1
  writeFileSync(path, bytes)
}

function writeOldProfile(): void {
  mkdirSync(leveldb, { recursive: true })
  for (const name of readdirSync(FIXTURE)) {
    writeFileSync(join(leveldb, name.slice(0, -3)), gunzipSync(readFileSync(join(FIXTURE, name))))
  }
}

function varint(value: number): Buffer {
  const bytes: number[] = []
  for (; value >= 0x80; value >>>= 7) bytes.push((value & 0x7f) | 0x80)
  return Buffer.from([...bytes, value])
}

/** A LevelDB log with one entry, split over blocks of 32 KiB as LevelDB does. */
function logWithEntry(origin: string, key: string, value: string): Buffer {
  const storedKey = Buffer.from(`_${origin}\0\u0001${key}`, 'latin1')
  const storedValue = Buffer.from(`\u0001${value}`, 'latin1')
  const batch = Buffer.concat([
    Buffer.alloc(12),
    Buffer.from([1]),
    varint(storedKey.length),
    storedKey,
    varint(storedValue.length),
    storedValue
  ])
  const parts: Buffer[] = []
  const room = 32_768 - 7
  for (let start = 0; start < batch.length; start += room) {
    const data = batch.subarray(start, start + room)
    const isLast = start + room >= batch.length
    const header = Buffer.alloc(7)
    header.writeUInt16LE(data.length, 4)
    header[6] = start === 0 ? (isLast ? 1 : 2) : isLast ? 4 : 3
    header.writeUInt32LE(maskedCrc32c(Buffer.concat([header.subarray(6), data])))
    parts.push(header, data)
  }
  return Buffer.concat(parts)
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
    expect(readOldItems()).toEqual(STORED)
  })

  it('stores them under app:// and keeps newer values', async () => {
    writeOldProfile()
    await takeFileOriginStorage()()
    expect(electron.loadURL).toHaveBeenCalledWith('app://varlens/favicon.svg')
    expect(storedInPage({ latin: 'newer' })).toEqual({ ...MOVED, latin: 'newer' })
  })

  it('ends the move only when a later start finds it on disk', async () => {
    writeOldProfile()
    await takeFileOriginStorage()()
    expect(existsSync(marker())).toBe(false)

    // Killed before Chromium wrote anything: the next start stores them again.
    electron.scripts = []
    await takeFileOriginStorage()()
    expect(storedInPage()).toEqual(MOVED)

    // Written: whatever was changed or removed since stays that way.
    electron.scripts = []
    const written = logWithEntry('app://varlens', 'varlens_file_origin_moved', '1')
    writeFileSync(join(leveldb, '000099.log'), written)
    await takeFileOriginStorage()()
    expect(electron.scripts).toEqual([])
    expect(existsSync(marker())).toBe(true)
  })

  it('opens no page for a new profile', async () => {
    await takeFileOriginStorage()()
    expect(electron.loadURL).not.toHaveBeenCalled()
    expect(existsSync(marker())).toBe(true)
  })

  it('tries again on the next start after a failure', async () => {
    writeOldProfile()
    electron.loadURL.mockRejectedValueOnce(new Error('no page'))
    await takeFileOriginStorage()()
    expect(electron.scripts).toEqual([])

    await takeFileOriginStorage()()
    expect(storedInPage()).toEqual(MOVED)
  })

  it.each(['.ldb', 'MANIFEST-000001'])(
    'leaves the settings alone when %s is damaged',
    async (name) => {
      writeOldProfile()
      flipBit(fileWith(name))
      await takeFileOriginStorage()()
      expect(electron.loadURL).not.toHaveBeenCalled()
      expect(existsSync(marker())).toBe(false)
    }
  )

  it('skips a damaged log record, as Chromium does', () => {
    writeOldProfile()
    flipBit(fileWith('.log'))
    // The state before the last session, whose changes are that one record.
    expect(readOldItems()).toMatchObject({ gone: 'old', latin: 'alt 6' })
  })

  it('ignores tables that the manifest does not name', () => {
    writeOldProfile()
    const half = readFileSync(fileWith('.ldb')).subarray(0, 4000)
    writeFileSync(join(leveldb, '000098.ldb'), half)
    expect(readOldItems()).toEqual(STORED)
  })

  it('keeps what was changed between a failed start and the retry', async () => {
    writeOldProfile()
    electron.loadURL.mockRejectedValueOnce(new Error('no page'))
    await takeFileOriginStorage()()

    await takeFileOriginStorage()()
    const changed = { varlens_user_settings_v1: '{"themePreference":"light"}', empty: 'now set' }
    expect(storedInPage({ ...changed })).toEqual({ ...MOVED, ...changed })
  })

  it('starts without the settings while a file cannot be read, and moves them later', async () => {
    writeOldProfile()
    // Reading a folder fails like a file that another program has locked.
    const locked = join(leveldb, '999999.log')
    mkdirSync(locked)
    await takeFileOriginStorage()()
    expect(electron.loadURL).not.toHaveBeenCalled()

    rmSync(locked, { recursive: true })
    await takeFileOriginStorage()()
    expect(storedInPage()).toEqual(MOVED)
  })

  it('reads a store as large as Chromium allows', () => {
    const value = 'x'.repeat(10 * 1024 * 1024)
    mkdirSync(leveldb, { recursive: true })
    writeFileSync(join(leveldb, 'CURRENT'), 'MANIFEST-000001\n')
    writeFileSync(join(leveldb, 'MANIFEST-000001'), '')
    writeFileSync(join(leveldb, '000003.log'), logWithEntry('file://', 'layout', value))
    expect(readOldItems()).toEqual({ layout: value })
  })

  it('ignores a write that was cut off', () => {
    writeOldProfile()
    const log = fileWith('.log')
    writeFileSync(log, readFileSync(log).subarray(0, -1))
    // The log held the last session's final changes in one record.
    expect(Object.keys(readOldItems())).toContain('gone')
  })
})
