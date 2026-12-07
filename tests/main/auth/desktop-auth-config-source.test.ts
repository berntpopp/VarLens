import { describe, it, expect, vi } from 'vitest'

vi.mock('electron', () => ({ app: { isPackaged: true } }))

import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  nodeConfigSource,
  parseWindowsRead,
  resolveWindowsPowerShell
} from '../../../src/main/auth/desktop-auth-config-source'

describe.skipIf(process.platform === 'win32')('the real file system source', () => {
  it('reports a folder it may not look into as an error, not as absent', () => {
    const root = mkdtempSync(join(tmpdir(), 'varlens-auth-probe-'))
    const closed = join(root, 'closed')
    mkdirSync(closed)
    chmodSync(closed, 0o000)
    try {
      const probe = nodeConfigSource().fs.probe(join(closed, 'auth.json'))
      // root ignores permissions; everyone else gets EACCES.
      if (process.getuid?.() !== 0) expect(probe).toEqual({ state: 'error', code: 'EACCES' })
      expect(nodeConfigSource().fs.probe(join(root, 'missing.json'))).toEqual({ state: 'absent' })
    } finally {
      chmodSync(closed, 0o700)
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('reads no symbolic link and no oversized file', () => {
    const root = mkdtempSync(join(tmpdir(), 'varlens-auth-read-'))
    try {
      const real = join(root, 'real.json')
      writeFileSync(real, '{}')
      symlinkSync(real, join(root, 'link.json'))
      writeFileSync(join(root, 'big.json'), 'x'.repeat(64 * 1024 + 1))
      const { readFile } = nodeConfigSource().fs
      expect(readFile(real)).toBe('{}')
      expect(() => readFile(join(root, 'link.json'))).toThrow()
      expect(() => readFile(join(root, 'big.json'))).toThrow(/larger than/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('the Windows check result', () => {
  it('maps exit codes to reasons and decodes the content', () => {
    expect(() => parseWindowsRead({ status: 2, stdout: '' })).toThrow(/link or junction/)
    expect(() => parseWindowsRead({ status: 3, stdout: '' })).toThrow(/larger than/)
    expect(() => parseWindowsRead({ status: 4, stdout: '' })).toThrow(/folder/)
    expect(() => parseWindowsRead({ status: 1, stdout: '' })).toThrow(/check failed \(1\)/)
    expect(() => parseWindowsRead({ status: 0, stdout: '{}' })).toThrow(/no descriptor/)
    const content = Buffer.from('{"mode":"platform"}').toString('base64')
    expect(
      parseWindowsRead({
        status: 0,
        stdout: JSON.stringify({ file: 'O:BAD:', folder: 'O:SYD:', content })
      })
    ).toEqual({ fileSddl: 'O:BAD:', folderSddl: 'O:SYD:', content: '{"mode":"platform"}' })
  })
})

describe('the Windows PowerShell that checks the config file', () => {
  const fixed = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'

  it('takes C:\\Windows over a SystemRoot the user set', () => {
    const resolved = resolveWindowsPowerShell(
      { SystemRoot: 'C:\\Users\\me\\fake' },
      (path) => path === fixed
    )
    expect(resolved).toEqual({ powershell: fixed, systemRoot: 'C:\\Windows' })
  })

  it('asks SystemRoot only when C:\\Windows holds no Windows PowerShell', () => {
    expect(resolveWindowsPowerShell({ SystemRoot: 'D:\\Windows' }, () => false)).toEqual({
      powershell: 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      systemRoot: 'D:\\Windows'
    })
    expect(resolveWindowsPowerShell({}, () => false)).toEqual({
      powershell: fixed,
      systemRoot: 'C:\\Windows'
    })
  })
})

describe.runIf(process.platform === 'win32')('the Windows check on real Windows', () => {
  it('reads descriptors and content through Windows PowerShell under the stripped environment', () => {
    const root = mkdtempSync(join(tmpdir(), 'varlens-auth-win-'))
    const savedRoot = process.env.SystemRoot
    try {
      const file = join(root, 'auth.json')
      writeFileSync(file, '{"mode":"platform"}')
      // A SystemRoot the user set must not decide which PowerShell runs.
      process.env.SystemRoot = join(root, 'fake')
      const read = nodeConfigSource().windowsRead(file)
      expect(read.content).toBe('{"mode":"platform"}')
      expect(read.fileSddl).toMatch(/^O:/)
      expect(read.folderSddl).toMatch(/^O:/)
    } finally {
      process.env.SystemRoot = savedRoot
      rmSync(root, { recursive: true, force: true })
    }
  })
})
