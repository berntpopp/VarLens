/**
 * A write belongs to the genome build, database and case shown at the click.
 * Loading the stored value first takes time, and the view may move on meanwhile.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, watch, type App } from 'vue'
import { createPinia, setActivePinia } from 'pinia'

import { useAcmgUndo } from '@renderer/composables/useAcmgUndo'
import { _resetAnnotationsForTesting, useAnnotations } from '@renderer/composables/useAnnotations'
import { AppStateKey, createAppState } from '@renderer/composables/useAppState'
import {
  useStoredAnnotations,
  type StoredAnnotationTarget
} from '@renderer/composables/useStoredAnnotations'
import {
  clearAnnotationCache,
  evictAnnotationCacheKeys,
  getCachedBuild,
  getCachedCaseId,
  getPerCaseByVariantId,
  isKeyLoading,
  variantKey
} from '@renderer/composables/annotation-cache'
import { useDatabaseStore } from '@renderer/stores/databaseStore'
import { createMockApi } from '../../utils/mock-api'

type Row = Record<string, unknown>
type Batch = Array<{ chr: string; pos: number; ref: string; alt: string; variantId?: number }>

const L = { chr: '1', pos: 5, ref: 'A', alt: 'G' } as const
const M = { chr: '2', pos: 9, ref: 'C', alt: 'T' } as const
const AT_L = ['1', 5, 'A', 'G'] as const

let app: App
let build = ref<string | null>('GRCh37')
/** Requests waiting for an answer, in the order sent. */
let pending: Array<() => void>
/** Every write that reached the open database. */
let writes: string[]
let database: string
let snacks: Array<{ message: string; undo?: () => void }>

const answer = (): Promise<void> => new Promise((resolve) => pending.push(resolve))
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
async function drain(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await tick()
    pending.shift()?.()
  }
}

function setup(): {
  annotations: ReturnType<typeof useAnnotations>
  acmg: ReturnType<typeof useAcmgUndo>
} {
  return app.runWithContext(() => ({
    annotations: useAnnotations({ genomeBuild: build }),
    acmg: useAcmgUndo({ genomeBuild: build })
  }))
}

beforeEach(() => {
  setActivePinia(createPinia())
  _resetAnnotationsForTesting()
  build = ref<string | null>('GRCh37')
  pending = []
  writes = []
  snacks = []
  database = 'A'
  useDatabaseStore().$patch({ currentPath: '/a.db' })

  const api = createMockApi()
  Object.assign(api.annotations, {
    getGlobal: vi.fn(async () => (await answer(), null)),
    batchGet: vi.fn(async (caseId: number | null, variants: Batch) => {
      await answer()
      const perCase = (variantId?: number): Row | null =>
        caseId === null
          ? null
          : {
              case_id: caseId,
              variant_id: variantId,
              starred: 1,
              acmg_classification: 'Pathogenic'
            }
      return Object.fromEntries(
        variants.map((v) => [variantKey(v), { global: null, perCase: perCase(v.variantId) }])
      )
    }),
    upsertGlobal: vi.fn(
      async (c: string, p: number, r: string, a: string, updates: Row, under: string) => {
        writes.push(`${database} ${c}:${p}:${r}:${a} ${under} ${updates.acmg_classification}`)
        await answer()
        return { ...updates }
      }
    ),
    upsertPerCase: vi.fn(async (caseId: number, variantId: number, updates: Row) => {
      writes.push(`${database} case ${caseId} variant ${variantId} ${updates.acmg_classification}`)
      await answer()
      return { case_id: caseId, variant_id: variantId, ...updates }
    })
  })
  window.api = api as unknown as typeof window.api

  const appState = createAppState()
  appState.setSnackbarHandler((message, _type, options) =>
    snacks.push({
      message,
      undo: (options as { action?: { callback: () => void } } | undefined)?.action?.callback
    })
  )
  app = createApp({ setup: () => () => null })
  app.provide(AppStateKey, appState)
})

afterEach(() => app.unmount())

const storedInCase2 = (): string | null | undefined =>
  getPerCaseByVariantId(2, 22, variantKey(M))?.acmg_classification

describe('the view moves on while a class pick waits for the stored value', () => {
  it('writes nothing under the next genome build', async () => {
    const { annotations, acmg } = setup()
    void annotations.loadGlobalAnnotationsBatch([L])
    await tick()
    const saved = acmg.setGlobalAcmgClassification(...AT_L, 'Pathogenic')
    await tick()
    build.value = 'GRCh38'
    void annotations.loadGlobalAnnotationsBatch([M])
    await drain()

    expect(await saved).toBe(false)
    expect(writes).toEqual([])
    expect(snacks).toEqual([{ message: expect.stringContaining('nothing was changed') }])
  })

  it('writes nothing when only the build selector changed so far', async () => {
    const { annotations, acmg } = setup()
    void annotations.loadGlobalAnnotationsBatch([L])
    await tick()
    const saved = acmg.setGlobalAcmgClassification(...AT_L, 'Pathogenic')
    build.value = 'GRCh38'
    await drain()

    expect(await saved).toBe(false)
    expect(writes).toEqual([])
  })

  it('writes nothing into another database', async () => {
    const { annotations, acmg } = setup()
    void annotations.loadAnnotationsBatch(1, [{ ...L, id: 11 }])
    await tick()
    const saved = acmg.setAcmgClassification(1, 11, ...AT_L, 'Benign')
    await tick()
    database = 'B'
    useDatabaseStore().$patch({ currentPath: '/b.db' })
    clearAnnotationCache()
    void annotations.loadAnnotationsBatch(1, [{ ...M, id: 1 }])
    await drain()

    expect(await saved).toBe(false)
    expect(writes).toEqual([])
  })

  it('leaves the next case and its cached rows alone', async () => {
    const { annotations, acmg } = setup()
    void annotations.loadAnnotationsBatch(1, [{ ...L, id: 11 }])
    await tick()
    const saved = acmg.setAcmgClassification(1, 11, ...AT_L, 'VUS' as never)
    await tick()
    clearAnnotationCache()
    void annotations.loadAnnotationsBatch(2, [{ ...M, id: 22 }])
    await drain()

    expect(await saved).toBe(false)
    expect(writes).toEqual([])
    expect(getCachedCaseId()).toBe(2)
    expect(storedInCase2()).toBe('Pathogenic')
  })
})

describe('editors and the cache', () => {
  it('a late load of an editor does not clear the next case', async () => {
    const { annotations } = setup()
    const target = ref<StoredAnnotationTarget | null>(null)
    app.runWithContext(() => useStoredAnnotations(() => target.value, { genomeBuild: build }))
    void annotations.loadAnnotationsBatch(1, [{ ...L, id: 11 }])
    await tick()
    target.value = { ...L, caseId: 1, variantId: 11 }
    await tick()
    target.value = null
    clearAnnotationCache()
    void annotations.loadAnnotationsBatch(2, [{ ...M, id: 22 }])
    await drain()

    expect(getCachedCaseId()).toBe(2)
    expect(storedInCase2()).toBe('Pathogenic')
  })

  it.each([
    ['evicted', () => evictAnnotationCacheKeys([variantKey(L)])],
    ['cleared', clearAnnotationCache]
  ])('a load whose row was %s is no longer shown as loading', async (_name, drop) => {
    const { annotations } = setup()
    void annotations.loadAnnotationsBatch(1, [{ ...L, id: 11 }])
    const seen: boolean[] = []
    const stop = watch(
      () => isKeyLoading(variantKey(L)),
      (busy) => seen.push(busy),
      { immediate: true, flush: 'sync' }
    )
    drop()
    await nextTick()
    stop()
    expect(seen).toEqual([true, false])
  })
})

describe('Undo after the view moved on', () => {
  it('restores a global class under the build it was set in', async () => {
    const { annotations, acmg } = setup()
    const saved = acmg.setGlobalAcmgClassification(...AT_L, 'Pathogenic')
    await drain()
    expect(await saved).toBe(true)

    build.value = 'GRCh38'
    void annotations.loadGlobalAnnotationsBatch([M])
    await drain()
    snacks[0].undo?.()
    await drain()

    expect(writes).toEqual(['A 1:5:A:G GRCh37 Pathogenic', 'A 1:5:A:G GRCh37 null'])
    expect(getCachedBuild()).toBe('GRCh38')
    expect(annotations.getAnnotations('2', 9, 'C', 'T')).toBeDefined()
    expect(annotations.getAnnotations(...AT_L)).toBeUndefined()
    expect(snacks.at(-1)?.message).toBe('ACMG change undone')
  })

  it('restores the class in its own case without clearing the open one', async () => {
    const { annotations, acmg } = setup()
    const saved = acmg.setAcmgClassification(1, 11, ...AT_L, 'Benign')
    await drain()
    expect(await saved).toBe(true)

    clearAnnotationCache()
    void annotations.loadAnnotationsBatch(2, [{ ...M, id: 22 }])
    await drain()
    snacks[0].undo?.()
    await drain()

    expect(writes).toEqual(['A case 1 variant 11 Benign', 'A case 1 variant 11 Pathogenic'])
    expect(storedInCase2()).toBe('Pathogenic')
  })

  it('writes nothing into another database', async () => {
    const { acmg } = setup()
    const saved = acmg.setAcmgClassification(1, 11, ...AT_L, 'Benign')
    await drain()
    await saved
    database = 'B'
    useDatabaseStore().$patch({ currentPath: '/b.db' })
    snacks[0].undo?.()
    await drain()

    expect(writes).toEqual(['A case 1 variant 11 Benign'])
    expect(snacks.at(-1)?.message).toContain('another database')
  })
})

describe('two saves of one field', () => {
  function reorderingServer(): { stored: () => unknown; land: Array<() => void> } {
    let stored: unknown = null
    const land: Array<() => void> = []
    window.api.annotations.upsertPerCase = vi.fn(
      async (case_id: number, variant_id: number, updates: Row) => {
        await new Promise<void>((resolve) => land.push(resolve))
        stored = updates.per_case_comment
        return { case_id, variant_id, per_case_comment: stored }
      }
    ) as never
    return { stored: () => stored, land }
  }

  it('reach the database in the order they were made', async () => {
    const { annotations } = setup()
    const server = reorderingServer()
    const first = annotations.upsertPerCaseComment(1, 11, ...AT_L, 'first')
    const second = annotations.upsertPerCaseComment(1, 11, ...AT_L, 'second')
    // The newest request overtakes, as two HTTP requests may.
    for (let i = 0; i < 4; i++) {
      await tick()
      server.land.pop()?.()
    }
    expect(await Promise.all([first, second])).toEqual([true, true])

    expect(server.stored()).toBe('second')
    expect(getPerCaseByVariantId(1, 11, variantKey(L))?.per_case_comment).toBe('second')
  })

  it('the waiting one does not follow into another database', async () => {
    const { annotations } = setup()
    const server = reorderingServer()
    void annotations.upsertPerCaseComment(1, 11, ...AT_L, 'first')
    const second = annotations.upsertPerCaseComment(1, 11, ...AT_L, 'second')
    await tick()
    useDatabaseStore().$patch({ currentPath: '/b.db' })
    server.land.shift()?.()
    await tick()
    server.land.shift()?.()

    expect(await second).toBe(false)
    expect(server.stored()).toBe('first')
  })
})
