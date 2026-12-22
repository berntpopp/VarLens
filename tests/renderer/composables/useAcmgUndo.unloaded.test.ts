/**
 * Undo over the real annotation cache: a class that was never loaded is
 * "unknown", not "none". Restoring it as none erased the stored one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, type App } from 'vue'
import { createPinia, setActivePinia } from 'pinia'

import { useAcmgUndo } from '@renderer/composables/useAcmgUndo'
import { _resetAnnotationsForTesting, useAnnotations } from '@renderer/composables/useAnnotations'
import { AppStateKey, createAppState } from '@renderer/composables/useAppState'
import { createMockApi } from '../../utils/mock-api'

/** A note alone does not decide the class, so a quick class may replace it. */
const NOTE = '{"notes":"segregates"}'
const LOCUS = ['1', 5, 'A', 'G'] as const
const EVIDENCE = '{"pathogenic":["PVS1","PS1"]}'
type Row = Record<string, unknown>
type Snack = { message: string; undo?: () => void }

/** What the database holds; the mocked API reads and writes only this. */
let stored: { global: Row; perCase: Row }
let api: ReturnType<typeof createMockApi>
let snacks: Snack[]
let app: App

function setup(): ReturnType<typeof useAcmgUndo> & {
  annotations: ReturnType<typeof useAnnotations>
} {
  let result!: ReturnType<typeof useAcmgUndo> & { annotations: ReturnType<typeof useAnnotations> }
  const appState = createAppState()
  appState.setSnackbarHandler((message, _type, options) =>
    snacks.push({
      message,
      undo: (options as { action?: { callback: () => void } } | undefined)?.action?.callback
    })
  )
  app = createApp({
    setup: () => () => null
  })
  app.provide(AppStateKey, appState)
  app.runWithContext(() => {
    const options = { genomeBuild: 'GRCh38' }
    result = { ...useAcmgUndo(options), annotations: useAnnotations(options) }
  })
  return result
}

beforeEach(() => {
  setActivePinia(createPinia())
  _resetAnnotationsForTesting()
  snacks = []
  const base = { acmg_classification: 'Pathogenic', acmg_evidence: EVIDENCE, starred: 0 }
  stored = {
    global: { id: 1, ...base, global_comment: null, created_at: 1, updated_at: 1 },
    perCase: { id: 2, case_id: 7, variant_id: 42, ...base, created_at: 1, updated_at: 1 }
  }
  api = createMockApi()
  Object.assign(api.annotations, {
    getGlobal: vi.fn(async () => ({ ...stored.global })),
    batchGet: vi.fn(async () => ({
      '1:5:A:G': { global: { ...stored.global }, perCase: { ...stored.perCase } }
    })),
    upsertGlobal: vi.fn(async (_c: string, _p: number, _r: string, _a: string, updates: Row) => {
      stored.global = { ...stored.global, ...updates }
      return { ...stored.global }
    }),
    upsertPerCase: vi.fn(async (_case: number, _variant: number, updates: Row) => {
      stored.perCase = { ...stored.perCase, ...updates }
      return { ...stored.perCase }
    })
  })
  window.api = api as unknown as typeof window.api
})

afterEach(() => app.unmount())

describe('undo before the annotations were loaded', () => {
  it('restores the stored global class', async () => {
    stored.global.acmg_evidence = NOTE
    const acmg = setup()
    await acmg.setGlobalAcmgClassification(...LOCUS, 'Benign')
    expect(stored.global.acmg_classification).toBe('Benign')

    snacks[0].undo?.()
    await vi.waitFor(() => expect(stored.global.acmg_classification).toBe('Pathogenic'))
  })

  it('restores the stored global evidence', async () => {
    const acmg = setup()
    await acmg.setGlobalAcmgClassificationWithEvidence(...LOCUS, 'Benign', '{"benign":["BA1"]}')

    snacks[0].undo?.()
    await vi.waitFor(() =>
      expect(stored.global).toMatchObject({
        acmg_classification: 'Pathogenic',
        acmg_evidence: EVIDENCE
      })
    )
  })

  it.each(['class', 'evidence'])(
    'writes no %s when loading the stored one failed',
    async (kind) => {
      api.annotations.getGlobal = vi.fn(async () => {
        throw new Error('busy')
      })
      const acmg = setup()
      const saved =
        kind === 'class'
          ? await acmg.setGlobalAcmgClassification(...LOCUS, 'Benign')
          : await acmg.setGlobalAcmgClassificationWithEvidence(...LOCUS, 'Benign', '')

      expect(saved).toBe(false)
      expect(stored.global).toMatchObject({
        acmg_classification: 'Pathogenic',
        acmg_evidence: EVIDENCE
      })
      expect(snacks).toEqual([{ message: expect.stringContaining('not changed'), undo: undefined }])
    }
  )

  it('does not take a pending star for a loaded per-case row', async () => {
    let landStar: () => void = () => undefined
    const upsert = api.annotations.upsertPerCase
    api.annotations.upsertPerCase = vi.fn(async (...args: Parameters<typeof upsert>) => {
      if ('starred' in (args[2] as Row)) await new Promise<void>((resolve) => (landStar = resolve))
      return upsert(...args)
    })
    stored.perCase.acmg_evidence = NOTE
    const acmg = setup()
    const star = acmg.annotations.toggleStar(7, 42, ...LOCUS)
    await acmg.setAcmgClassification(7, 42, ...LOCUS, 'Benign')
    landStar()
    await star

    snacks[0].undo?.()
    await vi.waitFor(() => expect(stored.perCase.acmg_classification).toBe('Pathogenic'))
  })
})
