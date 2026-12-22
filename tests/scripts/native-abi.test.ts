import { createHash } from 'crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

import { getAbi } from 'node-abi'
import { describe, expect, test } from 'vitest'

import {
  MODULE_BINARY,
  MODULE_NAME,
  abiFor,
  buildManifest,
  cacheDir,
  detectBinaryAbi,
  electronVersion,
  inspectCacheEntry,
  manifestIsFresh,
  moduleVersion,
  parseAbiFromLoadError,
  restoreDecision
} from '../../scripts/native/native-abi.mjs'

const ROOT = resolve(__dirname, '..', '..')

// Captured verbatim from requiring an ABI-148 binary under this Node's ABI
// 137 runtime (see scripts/native/rebuild-native.mjs's report for how it was
// produced). This is the exact shape parseAbiFromLoadError has to parse —
// the regex must pull out 148 (what the binary was compiled for), not 137
// (what this runtime happens to require).
const REAL_NODE_ABI_MISMATCH_MESSAGE =
  "The module '/repo/.cache/native/linux-x64-148/better_sqlite3.node'\n" +
  'was compiled against a different Node.js version using\n' +
  'NODE_MODULE_VERSION 148. This version of Node.js requires\n' +
  'NODE_MODULE_VERSION 137. Please try re-compiling or re-installing\n' +
  'the module (for instance, using `npm rebuild` or `npm install`).'

describe('native ABI helpers', () => {
  test('targets the encrypted sqlite module', () => {
    expect(MODULE_NAME).toBe('better-sqlite3-multiple-ciphers')
  })

  test('node target ABI is this runtime ABI', () => {
    expect(abiFor('node')).toBe(process.versions.modules)
  })

  test('electron target ABI is derived from the installed electron, not hardcoded', () => {
    const installed = electronVersion()
    const pinned = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')).devDependencies
      .electron
    expect(pinned).toContain(installed.split('.')[0])
    expect(abiFor('electron')).toBe(String(getAbi(installed, 'electron')))
  })

  test('node and electron ABIs differ, which is why two binaries are needed', () => {
    expect(abiFor('electron')).not.toBe(abiFor('node'))
  })

  test('rejects an unknown target rather than guessing', () => {
    expect(() => abiFor('deno')).toThrow(/unknown target/i)
  })

  test('cache dir is keyed by platform, arch and ABI', () => {
    const dir = cacheDir('electron')
    expect(dir).toContain(`${process.platform}-${process.arch}-${abiFor('electron')}`)
    expect(dir).toContain('.cache')
  })

  const freshManifest = (target: 'node' | 'electron') => ({
    target,
    abi: abiFor(target),
    platform: process.platform,
    arch: process.arch,
    electronVersion: target === 'electron' ? electronVersion() : null,
    moduleVersion: moduleVersion()
  })

  test.each(['node', 'electron'] as const)(
    'a %s manifest is fresh when every identifying field matches the live values',
    (target) => {
      expect(manifestIsFresh(target, freshManifest(target))).toBe(true)
    }
  )

  test('a lockfile change alone never makes the binary stale', () => {
    // Every release bump rewrites the lockfile. The Actions cache key cannot
    // include it without recompiling each time, and an exact key hit is never
    // re-saved, so a lockfile-bound manifest recompiled on every later run.
    // Entries written before this rule still carry the field; it is ignored.
    const written = { ...freshManifest('electron'), lockfileHash: 'an-older-lockfile' }
    expect(manifestIsFresh('electron', written)).toBe(true)
    expect(buildManifest('node')).not.toHaveProperty('lockfileHash')
  })

  test('a manifest is stale when built for a different target than requested, even if the ABI matches', () => {
    // Guards a real (if currently unrealized) hazard: cacheDir() keys only on
    // platform-arch-abi, not target. If a future Node and Electron release
    // ever share one NODE_MODULE_VERSION, the two targets would collide in a
    // single cache dir, and without this check a manifest built for 'node'
    // could pass as fresh for 'electron' whenever their ABIs happened to
    // coincide — restoring the wrong target's binary while reporting success.
    expect(manifestIsFresh('electron', { ...freshManifest('electron'), target: 'node' })).toBe(
      false
    )
  })

  test('a manifest is stale when anything identifying the artifact differs', () => {
    const fresh = freshManifest('electron')
    expect(manifestIsFresh('electron', null)).toBe(false)
    expect(manifestIsFresh('electron', { ...fresh, abi: '1' })).toBe(false)
    expect(manifestIsFresh('electron', { ...fresh, electronVersion: '1.0.0' })).toBe(false)
    expect(manifestIsFresh('electron', { ...fresh, moduleVersion: '0.0.0' })).toBe(false)
  })

  describe('inspectCacheEntry', () => {
    const entry = (manifest: object | null, binary: string | null = 'binary') => {
      const directory = mkdtempSync(join(tmpdir(), 'varlens-native-cache-'))
      if (binary !== null) writeFileSync(join(directory, 'better_sqlite3.node'), binary)
      if (manifest) writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest))
      return directory
    }
    const digest = createHash('sha256').update('binary').digest('hex')

    test('tells a stale entry from a missing one and names what changed', () => {
      expect(inspectCacheEntry('electron', entry(null)).status).toBe('missing')
      expect(inspectCacheEntry('electron', entry(freshManifest('electron'), null)).status).toBe(
        'missing'
      )
      const stale = inspectCacheEntry(
        'electron',
        entry({ ...freshManifest('electron'), moduleVersion: '0.0.0', sha256: digest })
      )
      expect(stale.status).toBe('stale')
      expect(stale.reason).toContain('moduleVersion 0.0.0')
    })

    test('accepts only a binary whose bytes match its manifest', () => {
      const manifest = { ...freshManifest('electron'), sha256: digest }
      expect(inspectCacheEntry('electron', entry(manifest)).status).toBe('fresh')
      expect(inspectCacheEntry('electron', entry(manifest, 'tampered')).status).toBe('corrupt')
    })
  })

  describe('parseAbiFromLoadError', () => {
    test('extracts the ABI the binary was actually compiled for, not the one this runtime requires', () => {
      // The message contains two NODE_MODULE_VERSION numbers. 148 (first) is
      // the binary's real ABI — the answer this function exists to produce.
      // 137 (second) is what *this* runtime requires, which is a different
      // question and must not be what gets returned.
      expect(parseAbiFromLoadError(REAL_NODE_ABI_MISMATCH_MESSAGE)).toBe('148')
    })

    test('does not match unrelated errors that merely contain digits', () => {
      // Guards against a regex broad enough to match "something", which
      // would make it worse than useless as an ABI-mismatch detector.
      expect(
        parseAbiFromLoadError("Error: Cannot find module '/nonexistent/path/foo.node'")
      ).toBeNull()
      expect(parseAbiFromLoadError('Segmentation fault (core dumped), code 139')).toBeNull()
    })
  })

  test('detectBinaryAbi reports this runtime ABI for the currently-installed binary', () => {
    // Tests run under the Node ABI (see AGENTS.md's dual-rebuild gotcha), so
    // the binary that is actually on disk right now must load here and
    // report process.versions.modules — independent of any cache manifest.
    expect(detectBinaryAbi(MODULE_BINARY)).toBe(process.versions.modules)
  })

  test('detectBinaryAbi throws with a clear reason rather than guessing when the file does not exist', () => {
    expect(() => detectBinaryAbi(resolve(ROOT, 'does', 'not', 'exist.node'))).toThrow(
      /could not determine ABI/
    )
  })

  test('detectBinaryAbi throws (does not crash the process) for a truncated binary', () => {
    // Reproduces the real defect: a binary with a valid header but cut off
    // partway through can SIGBUS the dynamic loader on dlopen — a signal,
    // not a catchable JS exception. detectBinaryAbi probes in a disposable
    // child process specifically so this test (and any real caller) survives
    // that instead of taking the whole process down with it.
    const dir = mkdtempSync(join(tmpdir(), 'varlens-native-abi-test-'))
    const truncated = join(dir, 'truncated.node')
    const wholeBinary = readFileSync(MODULE_BINARY)
    writeFileSync(truncated, wholeBinary.subarray(0, Math.floor(wholeBinary.length * 0.6)))

    expect(() => detectBinaryAbi(truncated)).toThrow(/could not determine ABI/)
  })

  describe('restoreDecision', () => {
    test('trusts the cache entry only when the detected ABI exactly matches', () => {
      expect(restoreDecision({ abi: '148', undetermined: false }, '148')).toBe('restore')
    })

    test('purges and recompiles on a definite ABI mismatch (poisoned entry)', () => {
      expect(restoreDecision({ abi: '137', undetermined: false }, '148')).toBe('purge-and-compile')
    })

    test('purges and recompiles when the ABI could not be determined at all (corrupt entry)', () => {
      // This is the finding this predicate exists to fix: on the restore
      // path, "could not tell" must not be trusted the way it is on the
      // compile path (see rebuild-native.mjs) — a truncated binary with a
      // self-consistent manifest would otherwise be restored forever while
      // every run reports success.
      const undetermined = { abi: null, undetermined: true, error: new Error('boom') }
      expect(restoreDecision(undetermined, '148')).toBe('purge-and-compile')
    })
  })
})
