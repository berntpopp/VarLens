import { describe, expect, it } from 'vitest'
// @ts-expect-error Repository CLI modules are tested directly.
import {
  selectStages,
  executeStages,
  stageEnvironment,
  GATE_MANIFEST
} from '../../scripts/ci/stages.mjs'
// @ts-expect-error Repository CLI modules are tested directly.
import { classifyChanges } from '../../scripts/ci/changes.mjs'

describe('preflight composition', () => {
  it('runs setup/build once and serializes Node consumers before Electron', () => {
    const stages = selectStages(classifyChanges(['unknown']), { platform: 'linux' })
    const ids = stages.map((stage: { id: string }) => stage.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of [
      'setup',
      'desktop-tests',
      'web-static',
      'postgres-tests',
      'docker',
      'desktop-build',
      'package',
      'packaged-smoke',
      'docs'
    ])
      expect(ids).toContain(id)
    expect(ids.indexOf('desktop-build')).toBeLessThan(ids.indexOf('desktop-tests'))
    expect(ids.indexOf('postgres-tests')).toBeLessThan(ids.indexOf('electron'))
    expect(ids.indexOf('docker')).toBeLessThan(ids.indexOf('electron'))
    const desktopTests = stages.find((stage: { id: string }) => stage.id === 'desktop-tests')
    expect(desktopTests.env).toMatchObject({ COVERAGE: '1' })
    expect(desktopTests.args).toContain('--coverage')
    expect(stages.find((stage: { id: string }) => stage.id === 'package').args).toContain('never')
    expect(
      GATE_MANIFEST.every((gate: { side: string }) =>
        ['both', 'local-only', 'hosted-only'].includes(gate.side)
      )
    ).toBe(true)
  })

  it('supports tiered selection (push, preflight, full) and gates coverage to full', () => {
    const renderer = classifyChanges(['src/renderer/src/App.vue'])
    const preflightIds = selectStages(renderer, { platform: 'linux', tier: 'preflight' })
    const preflightDesktop = preflightIds.find((s: { id: string }) => s.id === 'desktop-tests')
    expect(preflightDesktop.env).toBeUndefined()
    expect(preflightDesktop.args).not.toContain('--coverage')
    expect(preflightIds.map((s: { id: string }) => s.id)).not.toContain('docker')
    expect(preflightIds.map((s: { id: string }) => s.id)).not.toContain('screenshots')
    expect(preflightIds.map((s: { id: string }) => s.id)).not.toContain('docs')
    expect(preflightIds.map((s: { id: string }) => s.id)).toContain('web-build')

    const fullTier = selectStages(renderer, { platform: 'linux', tier: 'full' })
    const fullDesktop = fullTier.find((s: { id: string }) => s.id === 'desktop-tests')
    expect(fullDesktop.env).toMatchObject({ COVERAGE: '1' })
    expect(fullDesktop.args).toContain('--coverage')

    const pushFullSelection = selectStages(classifyChanges(['package.json']), {
      platform: 'linux',
      tier: 'push'
    })
    expect(pushFullSelection.map((s: { id: string }) => s.id)).toEqual([
      'setup',
      'format',
      'workflows',
      'secrets',
      'agent-check',
      'quality',
      'node',
      'desktop-build',
      'desktop-tests'
    ])
    const pushDesktop = pushFullSelection.find((s: { id: string }) => s.id === 'desktop-tests')
    expect(pushDesktop.env).toBeUndefined()
    expect(pushDesktop.args).not.toContain('--coverage')

    const pushNoBuild = selectStages(renderer, {
      platform: 'linux',
      tier: 'push',
      needsDesktopBuild: false
    })
    expect(pushNoBuild.map((s: { id: string }) => s.id)).not.toContain('desktop-build')
    expect(pushNoBuild.map((s: { id: string }) => s.id)).toContain('desktop-tests')

    const pushDocsOnly = selectStages(classifyChanges(['docs/guide.md']), {
      platform: 'linux',
      tier: 'push'
    })
    expect(pushDocsOnly.map((s: { id: string }) => s.id)).toEqual([
      'setup',
      'format',
      'workflows',
      'secrets'
    ])
  })

  it('aborts dependent work after failure or cancellation', async () => {
    const seen: string[] = []
    await expect(
      executeStages(
        [{ id: 'one' }, { id: 'two' }, { id: 'three' }],
        async (stage: { id: string }) => {
          seen.push(stage.id)
          if (stage.id === 'two') throw new Error('failed stage')
        }
      )
    ).rejects.toThrow('failed stage')
    expect(seen).toEqual(['one', 'two'])
    const controller = new AbortController()
    controller.abort()
    await expect(
      executeStages([{ id: 'one' }], async () => seen.push('unexpected'), {
        signal: controller.signal
      })
    ).rejects.toThrow(/abort/i)
    expect(seen).not.toContain('unexpected')
  })

  it('promotes docs to Electron only on screenshot cache miss', () => {
    const selection = classifyChanges(['docs/guide.md'])
    expect(
      selectStages(selection, { screenshotsMissing: false }).map((s: { id: string }) => s.id)
    ).not.toContain('electron')
    expect(
      selectStages(selection, { screenshotsMissing: true }).map((s: { id: string }) => s.id)
    ).toContain('electron')
  })
})

it('scopes disposable PostgreSQL credentials to database and web UI checks', () => {
  const base = { PATH: '/bin', CI: '1' }
  const postgres = { VARLENS_PG_URL: 'postgres://fixture', VARLENS_RECOVERY_KEY_DIR: '/fixture' }
  const stages = selectStages(classifyChanges(['unknown']), { platform: 'linux' })
  for (const stage of stages) {
    const env = stageEnvironment(stage, base, postgres)
    if (['postgres-tests', 'postgres-storage', 'ui-gates'].includes(stage.id))
      expect(env.VARLENS_PG_URL).toBe(postgres.VARLENS_PG_URL)
    else expect(env).not.toHaveProperty('VARLENS_PG_URL')
  }
  expect(base).toEqual({ PATH: '/bin', CI: '1' })
  const ids = stages.map((stage: { id: string }) => stage.id)
  expect(ids.indexOf('ui-gates')).toBeGreaterThan(ids.indexOf('web-build'))
  expect(ids.indexOf('ui-gates')).toBeLessThan(ids.indexOf('electron'))
  expect(ids.indexOf('interactions')).toBeGreaterThan(ids.indexOf('electron'))
  expect(ids.indexOf('core-flows')).toBeGreaterThan(ids.indexOf('electron'))
})

it('partitions PostgreSQL storage tests into schema-isolated parallel vs serial files', async () => {
  const { partitionPostgresTests } = await import('../../scripts/ci/run.mjs')
  const { parallelFiles, serialFiles } = partitionPostgresTests(
    [
      'tests/main/storage/postgres-cohort-repository.test.ts',
      'tests/main/storage/postgres-vcf-import-repository.copy.test.ts',
      'tests/main/storage/postgres-connection-loss.test.ts',
      'tests/main/storage/postgres-migrations-registration.test.ts',
      'tests/main/storage/postgres-audit-immutability.test.ts',
      'tests/main/storage/custom-unisolated.test.ts'
    ],
    (file: string) => {
      if (file.includes('custom-unisolated'))
        return 'const x = process.env.VARLENS_RUN_POSTGRES_E2E'
      return 'CREATE SCHEMA "vt_x"'
    }
  )
  expect(parallelFiles).toEqual(['tests/main/storage/postgres-cohort-repository.test.ts'])
  expect(serialFiles).toEqual([
    'tests/main/storage/postgres-vcf-import-repository.copy.test.ts',
    'tests/main/storage/postgres-connection-loss.test.ts',
    'tests/main/storage/postgres-migrations-registration.test.ts',
    'tests/main/storage/postgres-audit-immutability.test.ts',
    'tests/main/storage/custom-unisolated.test.ts'
  ])
})

it('creates disposable writable session state for web stages and removes it on close', async () => {
  const { createWebTestState } = await import('../../scripts/ci/run.mjs')
  const { existsSync, readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const state = createWebTestState()
  const directory = state.env.VARLENS_RECOVERY_KEY_DIR
  try {
    expect(directory).not.toBe('/data')
    expect(state.env).toMatchObject({
      VARLENS_METRICS_PORT: '0',
      VARLENS_WEB_HOST: '127.0.0.1',
      VARLENS_METRICS_HOST: '127.0.0.1'
    })
    expect(readFileSync(join(directory, 'web-session-secret'))).toHaveLength(32)
    expect(
      stageEnvironment(
        { id: 'postgres-tests', environment: 'postgres' },
        {},
        { VARLENS_PG_URL: 'postgres://fixture', ...state.env }
      ).VARLENS_RECOVERY_KEY_DIR
    ).toBe(directory)
  } finally {
    state.close()
  }
  expect(existsSync(directory)).toBe(false)
})
