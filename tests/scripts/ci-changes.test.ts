import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error Repository CLI modules are tested directly.
import { classifyChanges, collectChanges, selectionForEvent } from '../../scripts/ci/changes.mjs'

const temporary: string[] = []
afterEach(() =>
  temporary.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true }))
)

describe('change selection', () => {
  it('classifies prose, docs, baselines and unknown/config files accurately', () => {
    for (const path of [
      '.planning/plans/example.md',
      '.planning/notes.txt',
      'README.md',
      'CHANGELOG.md',
      'LICENSE',
      'CONTRIBUTING.md',
      'AGENTS.md',
      'CLAUDE.md'
    ]) {
      expect(classifyChanges([path]), path).toMatchObject({
        code: false,
        web: false,
        docker: false,
        docs: false,
        screenshots: false,
        full: false
      })
    }

    for (const path of ['docs/guide.md', 'docs/.vitepress/config.ts', 'docs/img/shot.png']) {
      expect(classifyChanges([path]), path).toMatchObject({
        code: false,
        web: false,
        docker: false,
        docs: true,
        screenshots: false,
        full: false
      })
    }

    for (const path of [
      'scripts/agent-health-baseline.json',
      'scripts/parity-baseline.json',
      'scripts/typecheck-tests-baseline.json'
    ]) {
      expect(classifyChanges([path]), path).toMatchObject({
        code: true,
        web: false,
        docker: false,
        docs: false,
        screenshots: false,
        full: false
      })
    }

    for (const path of [
      'new-input.xyz',
      'package-lock.json',
      'package.json',
      'Dockerfile',
      'tsconfig.json',
      'vitest.config.ts',
      'scripts/new.mjs',
      '.github/workflows/build.yml'
    ]) {
      expect(classifyChanges([path]).full, path).toBe(true)
    }
  })

  it('scopes src/ and tests/ paths to only their impacted lanes', () => {
    for (const path of ['src/renderer/src/App.vue', 'tests/renderer/stores/app.test.ts']) {
      expect(classifyChanges([path]), path).toMatchObject({
        code: true,
        web: true,
        docker: false,
        docs: false,
        screenshots: true,
        full: false
      })
    }

    for (const path of [
      'src/web/server.ts',
      'tests/web-gate/request-logging.test.ts',
      'tests/web-smoke/smoke.test.ts',
      'tests/ui-gates/lighthouse.gate.ts'
    ]) {
      expect(classifyChanges([path]), path).toMatchObject({
        code: true,
        web: true,
        docker: true,
        docs: false,
        screenshots: false,
        full: false
      })
    }

    for (const path of ['src/shared/types/api.ts', 'tests/shared/types/preload-contract.test.ts']) {
      expect(classifyChanges([path]), path).toMatchObject({
        code: true,
        web: true,
        docker: false,
        docs: false,
        screenshots: false,
        full: false
      })
    }

    for (const path of [
      'src/main/storage/postgres/PostgresCohortRepository.ts',
      'src/main/database/DatabaseService.ts',
      'src/main/import/VcfMapper.ts',
      'src/main/workers/postgres-import-worker.ts',
      'tests/main/storage/postgres-connection-loss.test.ts',
      'tests/main/web/auth/provision-platform-user-postgres.test.ts',
      'tests/main/storage/variant-search-parity.test.ts',
      'tests/main/storage/list-reads.test.ts',
      'tests/main/storage/parallel-saves.test.ts',
      'tests/main/storage/app-bad-files.test.ts',
      'tests/main/workers/import-values.e2e.test.ts',
      'tests/test-data/file.vcf'
    ]) {
      expect(classifyChanges([path]), path).toMatchObject({
        code: true,
        web: true,
        docker: true,
        docs: false,
        screenshots: false,
        full: false
      })
    }

    expect(classifyChanges(['tests/e2e/screenshots.e2e.ts'])).toMatchObject({
      code: true,
      web: false,
      docker: false,
      docs: true,
      screenshots: true,
      full: false
    })

    for (const path of [
      'src/main/ipc/handlers/cases.ts',
      'src/preload/index.ts',
      'tests/main/services/MainLogger.test.ts'
    ]) {
      expect(classifyChanges([path]), path).toMatchObject({
        code: true,
        web: false,
        docker: false,
        docs: false,
        screenshots: false,
        full: false
      })
    }
  })

  it('selects full on uncertain push history, main and dispatch', () => {
    for (const event of [{ before: '0'.repeat(40) }, { before: 'bad' }]) {
      expect(selectionForEvent('push', event, ['docs/a.md'], false).full).toBe(true)
    }
    expect(selectionForEvent('push', { ref: 'refs/heads/main' }, ['docs/a.md'], true).full).toBe(
      true
    )
    expect(selectionForEvent('workflow_dispatch', {}, [], true).full).toBe(true)
    expect(selectionForEvent('pull_request', {}, ['docs/a.md'], true).code).toBe(false)
  })

  it('sees deleted, renamed, unstaged and untracked filenames with whitespace', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'varlens-changes-'))
    temporary.push(cwd)
    const git = (...args: string[]): string =>
      execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    git('init', '-q')
    git('config', 'user.name', 'Fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    mkdirSync(join(cwd, 'docs'))
    writeFileSync(join(cwd, 'docs', 'old name.md'), 'text')
    git('add', '.')
    git('commit', '-qm', 'initial')
    const base = git('rev-parse', 'HEAD')
    git('mv', 'docs/old name.md', 'unknown\nname.txt')
    writeFileSync(join(cwd, 'new untracked.xyz'), 'new')
    const paths = collectChanges({ cwd, base, head: 'HEAD', workingTree: true })
    expect(paths).toEqual(
      expect.arrayContaining(['docs/old name.md', 'unknown\nname.txt', 'new untracked.xyz'])
    )
    expect(classifyChanges(paths).full).toBe(true)
  })
})
