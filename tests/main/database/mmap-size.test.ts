import { afterEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import * as fs from 'node:fs'
import { applyMmapSize, isOnNetworkDrive } from '../../../src/main/database/mmap-size'
import { DATABASE_CONFIG } from '../../../src/shared/config'

vi.mock('node:fs', { spy: true })

const real = (path: string): void => {
  vi.mocked(fs.realpathSync).mockReturnValue(path)
  vi.mocked(fs.realpathSync.native).mockReturnValue(path)
}
const fileSystem = (type: number): void =>
  void vi.mocked(fs.statfsSync).mockReturnValue({ type } as ReturnType<typeof fs.statfsSync>)

describe('memory-mapped reads', () => {
  afterEach(() => vi.resetAllMocks())

  it.each([
    [0xef53, false], // ext4
    [0x01021994, false], // tmpfs
    [0x6969, true], // NFS
    [0xfe534d42, true], // SMB
    [0xfe534d42 | 0, true] // the same, read as a signed number
  ])('Linux: file system %i is a network drive: %s', (type, expected) => {
    fileSystem(type)
    expect(isOnNetworkDrive('/x/a.db', 'linux')).toBe(expected)
  })

  it.each([
    ['C:\\data\\a.db', false],
    ['\\\\?\\C:\\data\\a.db', false],
    ['\\\\server\\share\\a.db', true],
    ['\\\\?\\UNC\\server\\share\\a.db', true]
  ])('Windows: %s is on a network drive: %s', (path, expected) => {
    vi.spyOn(fs.realpathSync, 'native').mockReturnValue(path)
    expect(isOnNetworkDrive('Z:\\a.db', 'win32')).toBe(expected)
  })

  it('macOS: only the system drive is known to be local', () => {
    real('/Users/me/a.db')
    expect(isOnNetworkDrive('/Users/me/a.db', 'darwin')).toBe(false)
    real('/Volumes/share/a.db')
    expect(isOnNetworkDrive('/Users/me/link.db', 'darwin')).toBe(true)
  })

  it('are switched on for a local file only', () => {
    const size = (type: number): unknown => {
      fileSystem(type)
      const file = `${process.env.TMPDIR ?? '/tmp'}/varlens-mmap-${process.pid}.db`
      const db = new Database(file)
      try {
        applyMmapSize(db)
        return db.pragma('mmap_size', { simple: true })
      } finally {
        db.close()
        fs.rmSync(file)
      }
    }
    expect(size(0xef53)).toBe(DATABASE_CONFIG.MMAP_SIZE_BYTES)
    expect(size(0x6969)).toBe(0)
  })
})
