/** Loading, reading and saving annotations through the composable, against an in-memory database. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, effectScope, ref, watch } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { _resetAnnotationsForTesting, useAnnotations } from '@renderer/composables/useAnnotations'
import { MAX_CACHED_ROWS } from '@renderer/composables/annotation-cache'
import { AppStateKey, createAppState } from '@renderer/composables/useAppState'
import { logService } from '@renderer/services/LogService'
import { useDatabaseStore } from '@renderer/stores/databaseStore'
import { useSettingsStore } from '@renderer/stores/settingsStore'
import { BUILD_COPY } from '../../../src/shared/config/genome-builds.config'
import { AnnotationDatabase } from '../helpers/annotation-database'

const L = { chr: 'chr1', pos: 100, ref: 'A', alt: 'G' }
const AT = ['chr1', 100, 'A', 'G'] as const
const M = { chr: 'chr2', pos: 200, ref: 'C', alt: 'T' }
const ROW = { id: 11, ...L }
/** Another transcript of the same locus. */
const SIBLING = { id: 12, ...L }
const CASE = 1

let db: AnnotationDatabase
let snacks: Array<[message: string, type: string | undefined]>
let warn: ReturnType<typeof vi.spyOn>
let error: ReturnType<typeof vi.spyOn>

function setup(genomeBuild: Parameters<typeof useAnnotations>[0] = { genomeBuild: 'GRCh38' }) {
  const state = createAppState()
  state.setSnackbarHandler((message, type) => snacks.push([message, type]))
  const app = createApp({ render: () => null })
  app.provide(AppStateKey, state)
  return app.runWithContext(() => useAnnotations(genomeBuild))
}

const batchGet = () => vi.mocked(db.api.annotations.batchGet)
const next = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  setActivePinia(createPinia())
  useDatabaseStore().currentPath = '/data/a.db'
  _resetAnnotationsForTesting()
  db = new AnnotationDatabase()
  snacks = []
  warn = vi.spyOn(logService, 'warn').mockImplementation(() => {})
  error = vi.spyOn(logService, 'error').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

describe('loading', () => {
  it('a case load brings the case row and the global row of its build', async () => {
    db.seedCase(CASE, 11, { acmg_classification: 'Pathogenic', per_case_comment: 'c' })
    db.seedGlobal('GRCh38', L, { starred: true, global_comment: 'g' })
    const a = setup()
    expect(a.getCaseAnnotation(CASE, 11)).toBeUndefined()

    await a.loadAnnotationsBatch(CASE, [ROW, { id: 13, ...M }])

    expect(batchGet().mock.calls).toEqual([
      [
        CASE,
        [
          { ...L, variantId: 11 },
          { ...M, variantId: 13 }
        ],
        null
      ]
    ])
    expect(a.getCaseAnnotation(CASE, 11)).toMatchObject({
      acmg_classification: 'Pathogenic',
      per_case_comment: 'c'
    })
    expect(a.getCaseAnnotation(CASE, 13)).toBeNull()
    expect(a.isGlobalStarred(...AT)).toBe(true)
    expect(a.getGlobalComment(...AT)).toBe('g')
  })

  it('a global load names its build and asks for no case', async () => {
    db.seedGlobal('GRCh37', L, { acmg_classification: 'Benign', acmg_evidence: '{}' })
    const a = setup({ genomeBuild: 'GRCh37' })
    await a.loadGlobalAnnotationsBatch([L])

    expect(batchGet().mock.calls).toEqual([[null, [L], 'GRCh37']])
    expect(a.getGlobalAcmgClassification(...AT)).toBe('Benign')
    expect(a.getGlobalAcmgEvidence(...AT)).toBe('{}')
  })

  it('asks only for rows that are neither known nor already on their way', async () => {
    const a = setup()
    db.hold = () => true
    const first = a.loadAnnotationsBatch(CASE, [ROW])
    const second = a.loadAnnotationsBatch(CASE, [ROW, { id: 13, ...M }])
    expect(batchGet().mock.calls.map((call) => call[1])).toEqual([
      [{ ...L, variantId: 11 }],
      [{ ...M, variantId: 13 }]
    ])
    for (const request of [...db.open]) request.answer()
    await Promise.all([first, second])
    await a.loadAnnotationsBatch(CASE, [ROW, { id: 13, ...M }])
    await a.loadGlobalAnnotationsBatch([L, M])
    expect(batchGet()).toHaveBeenCalledTimes(2)
  })

  it('a row the cohort table loaded still gets its case annotation', async () => {
    db.seedCase(CASE, 11, { starred: true })
    const a = setup()
    await a.loadGlobalAnnotationsBatch([L])
    await a.loadAnnotationsBatch(CASE, [ROW])
    expect(a.getCaseAnnotation(CASE, 11)?.starred).toBe(1)
  })

  it('loads siblings on one locus in separate requests and never mixes them up', async () => {
    db.seedCase(CASE, 11, { acmg_classification: 'Pathogenic' })
    const a = setup()
    await a.loadAnnotationsBatch(CASE, [ROW, SIBLING])
    expect(batchGet()).toHaveBeenCalledTimes(2)
    expect(a.getCaseAnnotation(CASE, 11)?.acmg_classification).toBe('Pathogenic')
    expect(a.getCaseAnnotation(CASE, 12)).toBeNull()
  })

  it('takes no other row of the locus for the one asked for', async () => {
    batchGet().mockResolvedValueOnce({
      'chr1:100:A:G': { global: null, perCase: { case_id: CASE, variant_id: 11, starred: 1 } }
    } as never)
    const a = setup()
    await a.loadAnnotationsBatch(CASE, [SIBLING])
    expect(a.getCaseAnnotation(CASE, 12)).toBeNull()
  })

  it('reads a row again when the table already shows another star', async () => {
    const a = setup()
    await a.loadAnnotationsBatch(CASE, [ROW])
    db.seedCase(CASE, 11, { starred: true })
    await a.loadAnnotationsBatch(CASE, [{ ...ROW, is_starred: true }])
    expect(a.getCaseAnnotation(CASE, 11)?.starred).toBe(1)
  })

  it('loads the global rows once the genome build of the case becomes known', async () => {
    db.seedGlobal('GRCh38', L, { global_comment: 'g' })
    const build = ref<string | null>(null)
    const a = setup({ genomeBuild: build })
    await a.loadAnnotationsBatch(CASE, [ROW])
    expect(a.getGlobalAnnotation(...AT)).toBeUndefined()

    build.value = 'GRCh38'
    await a.loadAnnotationsBatch(CASE, [ROW])
    expect(a.getGlobalComment(...AT)).toBe('g')
  })

  it('a failed load is logged, stays unknown and can be repeated', async () => {
    const a = setup()
    batchGet().mockRejectedValueOnce(new Error('busy'))
    await a.loadAnnotationsBatch(CASE, [ROW])
    batchGet().mockResolvedValueOnce({ code: 'X', message: 'm', userMessage: 'locked' } as never)
    await a.loadGlobalAnnotationsBatch([L])
    expect(warn.mock.calls.map((call) => call[0])).toEqual([
      'Failed to load annotations: busy',
      'Failed to load global annotations: locked'
    ])
    expect(a.getCaseAnnotation(CASE, 11)).toBeUndefined()

    await a.loadAnnotationsBatch(CASE, [ROW])
    expect(a.getCaseAnnotation(CASE, 11)).toBeNull()
  })

  it('sends nothing without rows, without a build or without the API', async () => {
    await setup().loadAnnotationsBatch(CASE, [])
    await setup({ genomeBuild: null }).loadGlobalAnnotationsBatch([L])
    expect(batchGet()).not.toHaveBeenCalled()
    delete (window as { api?: unknown }).api
    const a = setup()
    await a.loadAnnotationsBatch(CASE, [ROW])
    expect(await a.toggleStar(CASE, 11, ...AT)).toBe(false)
    expect(error).not.toHaveBeenCalled()
  })

  it('keeps the rows used last when it is full', async () => {
    const a = setup({ genomeBuild: null })
    const many = Array.from({ length: MAX_CACHED_ROWS }, (_, i) => ({ ...M, id: i + 100, pos: i }))
    await a.loadAnnotationsBatch(CASE, [ROW])
    await a.loadAnnotationsBatch(CASE, many)
    expect(a.getCaseAnnotation(CASE, 11)).toBeUndefined()
    expect(a.getCaseAnnotation(CASE, many.at(-1)!.id)).toBeNull()
  })
})

describe('genome builds (#577)', () => {
  // The getter once returned before it read anything reactive, so a view that
  // came back to a build kept showing "not classified".
  it('a view that returns to a build shows its stored class again', async () => {
    db.seedGlobal('GRCh38', L, { acmg_classification: 'Benign' })
    const build = ref('GRCh38')
    const a = setup({ genomeBuild: build })
    const seen: unknown[] = []
    const scope = effectScope()
    scope.run(() =>
      watch(
        () => a.getGlobalAcmgClassification(...AT),
        (cls) => seen.push(cls),
        { immediate: true, flush: 'sync' }
      )
    )
    await a.loadGlobalAnnotationsBatch([L])
    build.value = 'GRCh37'
    await a.loadGlobalAnnotationsBatch([L])
    build.value = 'GRCh38'
    await a.loadGlobalAnnotationsBatch([L])
    scope.stop()
    expect(seen).toEqual([null, 'Benign', null, 'Benign'])
  })

  it('a note without a known build is not sent, and a named one asks to confirm it', async () => {
    expect(await setup({ genomeBuild: null }).toggleGlobalStar(...AT)).toBe(false)
    expect(await setup({ genomeBuild: 'my-build' }).toggleGlobalStar(...AT)).toBe(false)
    expect(db.api.annotations.upsertGlobal).not.toHaveBeenCalled()
    expect(snacks).toEqual([
      ['Annotation not saved. The change was reverted.', 'error'],
      [BUILD_COPY.globalNotesNeedBuild, 'error']
    ])
  })
})

type Annotations = ReturnType<typeof setup>
const SAVES: Array<
  [name: string, save: (a: Annotations) => Promise<boolean>, stored: object, isGlobal: boolean]
> = [
  ['toggleStar', (a) => a.toggleStar(CASE, 11, ...AT), { starred: 1 }, false],
  ['toggleGlobalStar', (a) => a.toggleGlobalStar(...AT), { starred: 1 }, true],
  [
    'upsertPerCaseComment',
    (a) => a.upsertPerCaseComment(CASE, 11, ...AT, 'note'),
    { per_case_comment: 'note' },
    false
  ],
  [
    'upsertGlobalComment',
    (a) => a.upsertGlobalComment(...AT, 'note'),
    { global_comment: 'note' },
    true
  ]
]

describe.each(SAVES)('%s', (_name, save, stored, isGlobal) => {
  const shown = (a: Annotations): object | null | undefined =>
    isGlobal ? a.getGlobalAnnotation(...AT) : a.getCaseAnnotation(CASE, 11)
  const inDatabase = (): object | null =>
    isGlobal ? db.globalAnnotation('GRCh38', L) : db.caseAnnotation(CASE, 11)

  it.each(['loaded', 'not loaded'])('shows at once and is stored (%s)', async (loaded) => {
    const a = setup()
    if (loaded === 'loaded') await a.loadAnnotationsBatch(CASE, [ROW])
    db.hold = () => true
    const saved = save(a)
    expect(shown(a)).toMatchObject(stored)
    await next()
    db.open[0].answer()
    expect(await saved).toBe(true)
    expect(inDatabase()).toMatchObject(stored)
    expect(shown(a)).toEqual(inDatabase())
    expect(snacks).toEqual([])
  })

  it.each(['loaded', 'not loaded'])(
    'is taken back and reported on failure (%s)',
    async (loaded) => {
      const a = setup()
      if (loaded === 'loaded') await a.loadAnnotationsBatch(CASE, [ROW])
      db.refuse = (name) => name !== 'batchGet'
      expect(await save(a)).toBe(false)
      await next()
      expect(shown(a)).toBeNull() // nothing stored, read anew
      expect(snacks).toEqual([['Annotation not saved. The change was reverted.', 'error']])
      expect(error.mock.calls[0][0]).toMatch(
        isGlobal ? /^Failed to save global .*: refused$/ : /^Failed to save (?!global).*: refused$/
      )
    }
  )
})

describe('saving', () => {
  it('sends exactly the changed field under the row it belongs to', async () => {
    useSettingsStore().userName = 'Dr Test'
    const a = setup()
    await a.toggleStar(CASE, 11, ...AT)
    await a.upsertGlobalComment(...AT, null)
    expect(db.api.annotations.upsertPerCase).toHaveBeenCalledWith(
      CASE,
      11,
      { starred: true },
      undefined
    )
    expect(db.api.annotations.upsertGlobal).toHaveBeenCalledWith(
      ...AT,
      { global_comment: null },
      'GRCh38',
      undefined
    )
  })

  it('a star of a row not loaded yet starts from the one the table shows', async () => {
    await setup().toggleStar(CASE, 11, ...AT, { initialStarred: true, logSource: 'x' })
    expect(db.api.annotations.upsertPerCase).toHaveBeenCalledWith(
      CASE,
      11,
      { starred: false },
      undefined
    )
  })

  it('a sibling on the same locus is not touched', async () => {
    db.seedCase(CASE, 12, { starred: true, per_case_comment: 'sibling' })
    const a = setup()
    await a.loadAnnotationsBatch(CASE, [ROW, SIBLING])
    await a.toggleStar(CASE, 11, ...AT)
    await a.upsertPerCaseComment(CASE, 11, ...AT, 'mine')
    expect(a.getCaseAnnotation(CASE, 12)).toMatchObject({
      starred: 1,
      per_case_comment: 'sibling'
    })
  })
})
