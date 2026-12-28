import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error Repository CLI modules are tested directly.
import { planAffectedTests, runAffectedTests } from '../../scripts/ci/affected-tests.mjs'

const temporary: string[] = []
afterEach(() =>
  temporary.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true }))
)

function makeFixture(files: string[]): string {
  const cwd = mkdtempSync(join(tmpdir(), 'varlens-affected-'))
  temporary.push(cwd)
  for (const rel of files) {
    mkdirSync(dirname(join(cwd, rel)), { recursive: true })
    writeFileSync(join(cwd, rel), '// fixture\n')
  }
  return cwd
}

describe('affected-test planner', () => {
  it('fails closed to full suite on full lane, empty changes, deletions or sensitive paths', () => {
    const sensitivePaths = [
      'src/shared/types/api.ts',
      'src/preload/index.ts',
      'src/main/database/migrations/v59.ts',
      'src/main/storage/postgres/migrations/sql/0020_example.sql',
      'vitest.config.ts',
      'tests/setup.ts',
      'package.json',
      'package-lock.json',
      'tests/test-data/sample.vcf',
      'scripts/agent-health-baseline.json'
    ]
    const cwd = makeFixture([...sensitivePaths, 'src/main/services/example.ts'])

    expect(
      planAffectedTests({
        cwd,
        changedPaths: ['src/main/services/example.ts'],
        selection: { full: true }
      }).mode
    ).toBe('full')
    expect(planAffectedTests({ cwd, changedPaths: [], selection: { full: false } }).mode).toBe(
      'full'
    )
    expect(
      planAffectedTests({
        cwd,
        changedPaths: ['src/main/services/deleted.ts'],
        selection: { full: false }
      }).mode
    ).toBe('full')

    for (const path of sensitivePaths) {
      expect(
        planAffectedTests({ cwd, changedPaths: [path], selection: { full: false } }).mode,
        path
      ).toBe('full')
    }
  })

  it('skips tests when only non-testable prose/docs changed and plans related for traceable code', () => {
    const cwd = makeFixture([
      'docs/guide.md',
      'README.md',
      'AGENTS.md',
      'src/renderer/src/App.vue',
      'tests/renderer/app.test.ts'
    ])

    expect(
      planAffectedTests({
        cwd,
        changedPaths: ['docs/guide.md', 'README.md', 'AGENTS.md'],
        selection: { full: false }
      })
    ).toMatchObject({ mode: 'skip', files: [] })

    expect(
      planAffectedTests({
        cwd,
        changedPaths: ['docs/guide.md', 'src/renderer/src/App.vue', 'tests/renderer/app.test.ts'],
        selection: { full: false }
      })
    ).toEqual({
      mode: 'related',
      files: ['src/renderer/src/App.vue', 'tests/renderer/app.test.ts']
    })
  })

  it('runs vitest related and falls back to full suite if no tests match changed code', async () => {
    const cwd = makeFixture(['src/renderer/src/App.vue', 'docs/guide.md'])

    const calls: Array<{ cmd: string; args: string[] }> = []
    const resMatched = await runAffectedTests({
      cwd,
      changedPaths: ['src/renderer/src/App.vue'],
      selection: { full: false },
      execute: async (cmd: string, args: string[]) => {
        calls.push({ cmd, args })
        return { stdout: '1 passed', stderr: '' }
      }
    })
    expect(resMatched.mode).toBe('related')
    expect(calls).toEqual([
      {
        cmd: 'npx',
        args: [
          '--no-install',
          'vitest',
          'related',
          '--run',
          '--project',
          'main',
          '--project',
          'renderer',
          'src/renderer/src/App.vue'
        ]
      }
    ])

    const fallbackCalls: Array<{ cmd: string; args: string[] }> = []
    const resFallback = await runAffectedTests({
      cwd,
      changedPaths: ['src/renderer/src/App.vue'],
      selection: { full: false },
      execute: async (cmd: string, args: string[]) => {
        fallbackCalls.push({ cmd, args })
        if (args.includes('related')) {
          return { stdout: 'No affected test files found, exiting with code 0', stderr: '' }
        }
        return { stdout: 'all passed', stderr: '' }
      }
    })
    expect(resFallback.mode).toBe('full')
    expect(fallbackCalls).toHaveLength(2)
    expect(fallbackCalls[1].args).toEqual([
      '--no-install',
      'vitest',
      'run',
      '--project',
      'main',
      '--project',
      'renderer'
    ])

    const skipCalls: unknown[] = []
    const resSkip = await runAffectedTests({
      cwd,
      changedPaths: ['docs/guide.md'],
      selection: { full: false },
      execute: async (cmd: string, args: string[]) => {
        skipCalls.push({ cmd, args })
        return { stdout: '', stderr: '' }
      }
    })
    expect(resSkip.mode).toBe('skip')
    expect(skipCalls).toHaveLength(0)
  })
})
