import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error Repository CLI modules are tested directly.
import {
  writeReceipt,
  readReceipt,
  matchesReceipt,
  digestPaths
} from '../../scripts/ci/receipt.mjs'
const temporary: string[] = []
afterEach(() =>
  temporary.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true }))
)
describe('deterministic successful receipts', () => {
  it('binds exact tree, tier, stages, policy, toolchain, dependencies and local outputs', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'varlens-receipt-'))
    temporary.push(cwd)
    writeFileSync(join(cwd, 'output'), 'built')
    const inputs = {
      tree: 'tree-sha-1',
      tier: 'full',
      policy: 'policy',
      toolchain: 'tools',
      dependencies: 'deps',
      generatedFixtures: [],
      stages: ['quality'],
      requiredOutputs: ['output'],
      electronNoSandbox: false
    }
    const outputs = await digestPaths(cwd, ['output'])
    const receipt = { cwd, inputs, outputs, stages: [{ id: 'quality', status: 'passed' }] }
    const path = join(cwd, 'record.json')
    writeReceipt(path, receipt)
    expect(await matchesReceipt(readReceipt(path), inputs, { cwd })).toBe(true)
    for (const field of ['tree', 'tier', 'policy', 'toolchain', 'dependencies', 'stages']) {
      expect(await matchesReceipt(receipt, { ...inputs, [field]: 'changed' }, { cwd }), field).toBe(
        false
      )
    }
    writeFileSync(join(cwd, 'output'), 'corrupt')
    expect(await matchesReceipt(receipt, inputs, { cwd })).toBe(false)
    writeFileSync(path, '{broken')
    expect(readReceipt(path)).toBeNull()
  })

  it('allows identical-tree reuse across commits and worktrees while still failing closed on input mismatch', async () => {
    const worktreeA = mkdtempSync(join(tmpdir(), 'varlens-receipt-a-'))
    const worktreeB = mkdtempSync(join(tmpdir(), 'varlens-receipt-b-'))
    temporary.push(worktreeA, worktreeB)
    writeFileSync(join(worktreeA, 'output'), 'built')
    const inputs = {
      tree: 'shared-tree-sha',
      tier: 'full',
      policy: 'policy',
      toolchain: 'tools',
      dependencies: 'deps',
      generatedFixtures: [],
      stages: ['quality'],
      requiredOutputs: ['output'],
      electronNoSandbox: false
    }
    const outputs = await digestPaths(worktreeA, ['output'])
    const receipt = {
      cwd: worktreeA,
      commit: '2dc9cb4cc',
      inputs,
      outputs,
      stages: [{ id: 'quality', status: 'passed' }]
    }
    // Identical tree on another commit in the same worktree (outputs still verified locally).
    expect(await matchesReceipt(receipt, inputs, { cwd: worktreeA })).toBe(true)
    // Identical tree in another worktree (outputs do not need to exist in worktreeB).
    expect(await matchesReceipt(receipt, inputs, { cwd: worktreeB })).toBe(true)
    // Any deterministic input mismatch still fails closed across worktrees.
    expect(
      await matchesReceipt(receipt, { ...inputs, tree: 'different-tree' }, { cwd: worktreeB })
    ).toBe(false)
    expect(
      await matchesReceipt(receipt, { ...inputs, electronNoSandbox: true }, { cwd: worktreeB })
    ).toBe(false)
    // verifyOutputs: false skips local disk hashing but still checks inputs and stages.
    writeFileSync(join(worktreeA, 'output'), 'changed')
    expect(await matchesReceipt(receipt, inputs, { cwd: worktreeA, verifyOutputs: true })).toBe(
      false
    )
    expect(await matchesReceipt(receipt, inputs, { cwd: worktreeA, verifyOutputs: false })).toBe(
      true
    )
    expect(
      await matchesReceipt(
        receipt,
        { ...inputs, policy: 'changed' },
        { cwd: worktreeA, verifyOutputs: false }
      )
    ).toBe(false)
  })

  it('never accepts missing output or incomplete stages', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'varlens-receipt-'))
    temporary.push(cwd)
    await expect(digestPaths(cwd, ['missing'])).rejects.toThrow()
    const inputs = { stages: ['one', 'two'] }
    expect(
      await matchesReceipt(
        { inputs, outputs: {}, stages: [{ id: 'one', status: 'passed' }] },
        inputs,
        { cwd }
      )
    ).toBe(false)
  })
})

describe('receipt readiness boundaries', () => {
  it('rejects omitted expected outputs and changed source snapshots', async () => {
    const { assertUnchanged } = await import('../../scripts/ci/receipt.mjs')
    const inputs = { stages: ['build'], requiredOutputs: ['out/main'] }
    expect(
      await matchesReceipt(
        { inputs, outputs: {}, stages: [{ id: 'build', status: 'passed' }] },
        inputs
      )
    ).toBe(false)
    expect(() =>
      assertUnchanged(
        { commit: 'a', tree: 'a', status: '' },
        { commit: 'b', tree: 'b', status: '' }
      )
    ).toThrow(/changed/)
    expect(() => assertUnchanged({ status: '' }, { status: ' M source.ts' })).toThrow(/clean/)
  })
  it('materializes lazy Electron before fingerprinting and detects binary tampering', async () => {
    const { mkdirSync } = await import('node:fs')
    const { ensureDependencies } = await import('../../scripts/ci/dependencies.mjs')
    const cwd = mkdtempSync(join(tmpdir(), 'varlens-electron-install-'))
    temporary.push(cwd)
    mkdirSync(join(cwd, 'scripts/native'), { recursive: true })
    for (const path of [
      'package.json',
      'package-lock.json',
      '.nvmrc',
      'scripts/native/rebuild-native.mjs'
    ]) {
      writeFileSync(join(cwd, path), 'fixture')
    }
    const commands: string[] = []
    const execute = async (command: string, args: string[]) => {
      if (args[0] === '--version') return { stdout: '11.12.1' }
      if (args[0] === 'ci') {
        commands.push('install')
        mkdirSync(join(cwd, 'node_modules/electron'), { recursive: true })
        writeFileSync(join(cwd, 'node_modules/electron/index.js'), 'lazy runtime fixture')
      } else {
        expect(command).toBe(process.execPath)
        expect(args).toEqual(['-e', "require('node:fs').accessSync(require('electron'))"])
        commands.push('materialize')
        mkdirSync(join(cwd, 'node_modules/electron/dist'), { recursive: true })
        writeFileSync(join(cwd, 'node_modules/electron/dist/electron'), 'verified runtime')
        writeFileSync(join(cwd, 'node_modules/electron/path.txt'), 'electron')
      }
      return { stdout: '' }
    }
    const stateDir = join(cwd, 'state')
    const options = { cwd, stateDir, env: {}, execute }
    await ensureDependencies(options)
    expect(commands).toEqual(['install', 'materialize'])
    expect(readReceipt(join(stateDir, 'dependency-digests.json')).files).toHaveProperty(
      'electron/dist/electron'
    )
    await ensureDependencies(options)
    expect(commands).toEqual(['install', 'materialize'])
    writeFileSync(join(cwd, 'node_modules/electron/dist/electron'), 'tampered runtime')
    await ensureDependencies(options)
    expect(commands).toEqual(['install', 'materialize', 'install', 'materialize'])
  })

  it('repairs a changed installed tree exactly once, while ignoring generated caches', async () => {
    const { mkdirSync } = await import('node:fs')
    const { ensureDependencies } = await import('../../scripts/ci/dependencies.mjs')
    const cwd = mkdtempSync(join(tmpdir(), 'varlens-dependencies-'))
    temporary.push(cwd)
    mkdirSync(join(cwd, 'scripts/native'), { recursive: true })
    for (const path of [
      'package.json',
      'package-lock.json',
      '.nvmrc',
      'scripts/native/rebuild-native.mjs'
    ])
      writeFileSync(join(cwd, path), 'fixture')
    let installs = 0
    const execute = async (_command: string, args: string[]) => {
      if (args[0] === '--version') return { stdout: '11.11.0' }
      if (args[0] !== 'ci') return { stdout: '' }
      installs++
      mkdirSync(join(cwd, 'node_modules/example'), { recursive: true })
      writeFileSync(join(cwd, 'node_modules/example/index.js'), 'good')
      return { stdout: '' }
    }
    const options = { cwd, stateDir: join(cwd, 'state'), env: {}, execute }
    await ensureDependencies(options)
    await ensureDependencies(options)
    expect(installs).toBe(1)
    mkdirSync(join(cwd, 'node_modules/.vitest'), { recursive: true })
    writeFileSync(join(cwd, 'node_modules/.vitest/cache'), 'generated')
    // Vitest 5's default fsModuleCache directory
    mkdirSync(join(cwd, 'node_modules/.vitest-cache'), { recursive: true })
    writeFileSync(join(cwd, 'node_modules/.vitest-cache/0a1b'), 'generated')
    mkdirSync(join(cwd, 'node_modules/vitest/dist'), { recursive: true })
    writeFileSync(
      join(cwd, 'node_modules/vitest/dist/tsconfig.tmp.tsbuildinfo'),
      'generated typecheck cache'
    )
    await ensureDependencies(options)
    expect(installs).toBe(1)
    writeFileSync(join(cwd, 'node_modules/example/index.js'), 'evil')
    await ensureDependencies(options)
    expect(installs).toBe(2)
  })
})

it('rejects ignored source from info/exclude while binding known generated fixtures', async () => {
  const { mkdirSync } = await import('node:fs')
  const { execFileSync } = await import('node:child_process')
  const { snapshotSource, assertCleanSnapshot, assertUnchanged } =
    await import('../../scripts/ci/receipt.mjs')
  const cwd = mkdtempSync(join(tmpdir(), 'varlens-ignored-'))
  temporary.push(cwd)
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  git('init', '-q')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  writeFileSync(join(cwd, 'README.md'), 'initial')
  git('add', '.')
  git('commit', '-qm', 'fixture')
  writeFileSync(join(cwd, '.git/info/exclude'), 'src/hidden.ts\ntests/.cache/\n')
  mkdirSync(join(cwd, 'src'))
  writeFileSync(join(cwd, 'src/hidden.ts'), 'export const unsafe = true')
  expect(git('status', '--porcelain')).toBe('')
  expect(() => assertCleanSnapshot(snapshotSource(cwd))).toThrow(/ignored.*src\/hidden.ts/i)
  rmSync(join(cwd, 'src/hidden.ts'))
  const generated = join(cwd, 'tests/.cache/public-data/generated/json')
  mkdirSync(generated, { recursive: true })
  writeFileSync(join(generated, 'simple-format.json'), '{"fixture":1}')
  const before = snapshotSource(cwd)
  expect(() => assertCleanSnapshot(before)).not.toThrow()
  writeFileSync(join(generated, 'simple-format.json'), '{"fixture":2}')
  expect(() => assertUnchanged(before, snapshotSource(cwd))).toThrow(/changed/)
  writeFileSync(join(generated, 'injected.test.ts'), 'test code')
  expect(() => assertCleanSnapshot(snapshotSource(cwd))).toThrow(/ignored.*injected.test.ts/i)
})
