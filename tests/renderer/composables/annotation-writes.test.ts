/**
 * Order, lost answers and changes of the view: what the screen shows once the
 * writes of a row are settled, whichever way they were made.
 * `annotation-invariant.test.ts` checks the same with random sequences.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { useAcmgUndo } from '@renderer/composables/useAcmgUndo'
import { _resetAnnotationsForTesting, useAnnotations } from '@renderer/composables/useAnnotations'
import { useBulkTriageSelection } from '@renderer/composables/useBulkTriageSelection'
import { ANNOTATION_WRITE_TIMEOUT_MS as WRITE_TIMEOUT_MS } from '../../../src/shared/config/annotation-writes.config'
import { AppStateKey, createAppState } from '@renderer/composables/useAppState'
import { logService } from '@renderer/services/LogService'
import { useDatabaseStore } from '@renderer/stores/databaseStore'
import { letPass } from '../helpers/read-pause'
import {
  AnnotationDatabase,
  outdateCase,
  type OpenRequest,
  type Row
} from '../helpers/annotation-database'

const L = { chr: 'chr1', pos: 100, ref: 'A', alt: 'G' }
const AT = ['chr1', 100, 'A', 'G'] as const
const ROW = { id: 11, ...L }
const CASE = 1

let db: AnnotationDatabase
let snacks: Array<{ message: string; undo?: () => void }>
const build = ref<string | null>('GRCh38')

function setup(selectable = [ROW]) {
  const state = createAppState()
  state.setSnackbarHandler((message, _type, options) =>
    snacks.push({
      message,
      undo: (options as { action?: { callback: () => void } } | undefined)?.action?.callback
    })
  )
  const app = createApp({ render: () => null })
  app.provide(AppStateKey, state)
  return app.runWithContext(() => ({
    annotations: useAnnotations({ genomeBuild: build }),
    acmg: useAcmgUndo({ genomeBuild: build }),
    bulk: useBulkTriageSelection({ items: () => selectable, getItemId: (v) => v.id, caseId: CASE })
  }))
}

const settle = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)
const classInDb = (): unknown => db.caseAnnotation(CASE, 11)?.acmg_classification ?? null
const openWrites = (): OpenRequest[] => db.open.filter((r) => r.name !== 'batchGet')
const holdWrites = (): void => void (db.hold = (name) => name !== 'batchGet')
const NOT_ANSWERED = expect.stringContaining('did not answer in time')

beforeEach(() => {
  vi.useFakeTimers()
  setActivePinia(createPinia())
  useDatabaseStore().currentPath = '/data/a.db'
  _resetAnnotationsForTesting()
  build.value = 'GRCh38'
  db = new AnnotationDatabase()
  snacks = []
  vi.spyOn(logService, 'error').mockImplementation(() => {})
  vi.spyOn(logService, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('writes of one row', () => {
  it('reach the database in the order they were made, also when a field differs', async () => {
    const { annotations, acmg } = setup()
    await annotations.loadAnnotationsBatch(CASE, [ROW])
    holdWrites()
    const first = annotations.upsertPerCaseComment(CASE, 11, ...AT, 'first')
    const second = annotations.upsertPerCaseComment(CASE, 11, ...AT, 'second')
    const third = acmg.setAcmgClassification(CASE, 11, ...AT, 'Benign')
    await settle()
    expect(openWrites()).toHaveLength(1)
    expect(annotations.getCaseAnnotation(CASE, 11)).toMatchObject({
      per_case_comment: 'second',
      acmg_classification: 'Benign'
    })
    for (let i = 0; i < 3; i++) {
      openWrites()[0].answer()
      await settle()
    }
    expect(await Promise.all([first, second, third])).toEqual([true, true, true])
    expect(annotations.getCaseAnnotation(CASE, 11)).toEqual(db.caseAnnotation(CASE, 11))
    expect(db.writes.map(([, updates]) => updates)).toEqual([
      { per_case_comment: 'first' },
      { per_case_comment: 'second' },
      { acmg_classification: 'Benign' }
    ])
  })

  it('a refused one leaves the earlier and the later one in place', async () => {
    const { annotations } = setup()
    await annotations.loadAnnotationsBatch(CASE, [ROW])
    let sent = 0
    db.refuse = (name) => name === 'upsertPerCase' && ++sent === 2
    const saves = ['one', 'two', 'three'].map((text) =>
      annotations.upsertPerCaseComment(CASE, 11, ...AT, text)
    )
    expect(await Promise.all(saves)).toEqual([true, false, true])
    await settle()
    expect(annotations.getCaseAnnotation(CASE, 11)?.per_case_comment).toBe('three')
    expect(db.caseAnnotation(CASE, 11)?.per_case_comment).toBe('three')
  })

  // Bulk triage once went past the queue: the delayed pick landed after it.
  it('a bulk write waits for the pick made before it', async () => {
    const { annotations, acmg, bulk } = setup()
    await annotations.loadAnnotationsBatch(CASE, [ROW])
    holdWrites()
    void acmg.setAcmgClassification(CASE, 11, ...AT, 'Pathogenic')
    await settle()
    bulk.toggleSelectAll(true)
    const applied = bulk.applyBulkTriage({ acmg_classification: 'Benign' })
    await settle()
    expect(openWrites().map((r) => r.name)).toEqual(['upsertPerCase'])
    openWrites()[0].answer()
    await settle()
    openWrites()[0].answer()
    expect(await applied).toBe(1)
    await settle()
    expect(classInDb()).toBe('Benign')
    expect(annotations.getCaseAnnotation(CASE, 11)?.acmg_classification).toBe('Benign')
  })

  it('a pick made during a bulk write comes after it', async () => {
    const { annotations, acmg, bulk } = setup()
    await annotations.loadAnnotationsBatch(CASE, [ROW])
    holdWrites()
    bulk.toggleSelectAll(true)
    void bulk.applyBulkTriage({ acmg_classification: 'Benign' })
    void acmg.setAcmgClassification(CASE, 11, ...AT, 'Pathogenic')
    await settle()
    openWrites()[0].answer()
    await settle()
    openWrites()[0].answer()
    await settle()
    expect(classInDb()).toBe('Pathogenic')
    expect(annotations.getCaseAnnotation(CASE, 11)?.acmg_classification).toBe('Pathogenic')
  })
})

describe('a write without an answer', () => {
  it('holds up the next one only for a while, and the user is told', async () => {
    const { annotations, acmg } = setup()
    await annotations.loadAnnotationsBatch(CASE, [ROW])
    holdWrites()
    void acmg.setAcmgClassification(CASE, 11, ...AT, 'Pathogenic')
    await settle()
    const [lost] = openWrites()
    lost.land()
    const corrected = acmg.setAcmgClassification(CASE, 11, ...AT, 'Benign')
    await settle(WRITE_TIMEOUT_MS)
    expect(snacks).toEqual([{ message: NOT_ANSWERED }])
    db.open.find((r) => r !== lost)!.answer()
    expect(await corrected).toBe(true)
    await settle()
    expect(classInDb()).toBe('Benign')
    expect(annotations.getCaseAnnotation(CASE, 11)?.acmg_classification).toBe('Benign')
  })

  it.each(['answer', 'lose'] as const)(
    'shows what is stored when it lands after the next one (then: %s)',
    async (end) => {
      const { annotations } = setup()
      await annotations.loadAnnotationsBatch(CASE, [ROW])
      holdWrites()
      void annotations.toggleStar(CASE, 11, ...AT)
      await settle(WRITE_TIMEOUT_MS)
      const [lost] = openWrites()
      db.hold = () => false
      expect(await annotations.toggleStar(CASE, 11, ...AT, { initialStarred: true })).toBe(true)

      lost.land()
      lost[end]()
      await settle(60_000)
      expect(db.caseAnnotation(CASE, 11)?.starred).toBe(1)
      expect(annotations.getCaseAnnotation(CASE, 11)?.starred).toBe(1)
      expect(snacks.map((s) => s.message)).toEqual([
        NOT_ANSWERED,
        'An earlier change arrived after your last one and replaced it. Stored now: starred. Please check it.'
      ])
    }
  )

  it.each(['answer', 'lose'] as const)(
    'of a class does not replace the next one when it lands after it (then: %s)',
    async (end) => {
      const { annotations, acmg } = setup()
      await annotations.loadAnnotationsBatch(CASE, [ROW])
      holdWrites()
      void acmg.setAcmgClassification(CASE, 11, ...AT, 'Pathogenic')
      await settle(WRITE_TIMEOUT_MS)
      const [lost] = openWrites()
      db.hold = () => false
      expect(await acmg.setAcmgClassification(CASE, 11, ...AT, 'Benign')).toBe(true)

      lost.land()
      lost[end]()
      await settle(60_000)
      expect(classInDb()).toBe('Benign')
      expect(annotations.getCaseAnnotation(CASE, 11)?.acmg_classification).toBe('Benign')
      expect(snacks.map((s) => s.message)).toEqual([NOT_ANSWERED, 'Classified as Benign'])
    }
  )

  it.each(['answer', 'land'] as const)(
    'is reported as saved once it is stored (%s)',
    async (end) => {
      const { annotations, acmg } = setup()
      await annotations.loadAnnotationsBatch(CASE, [ROW])
      holdWrites()
      const slow = acmg.setAcmgClassification(CASE, 11, ...AT, 'Pathogenic')
      await settle(WRITE_TIMEOUT_MS)
      expect(await slow).toBe(false)
      openWrites()[0][end]()
      await settle(60_000)
      expect(snacks.map((s) => s.message)).toEqual([NOT_ANSWERED, 'Saved after all: Pathogenic'])
    }
  )

  // The web client gives a request up at the timeout; that is not a refusal.
  it('that the client gave up is reported as not answered', async () => {
    const { annotations } = setup()
    db.api.annotations.upsertPerCase = vi.fn(() =>
      Promise.reject(new DOMException('gave up', 'TimeoutError'))
    ) as never
    expect(await annotations.upsertPerCaseComment(CASE, 11, ...AT, 'x')).toBe(false)
    expect(snacks).toEqual([{ message: NOT_ANSWERED }])
  })

  it('has more time the more rows a bulk write has', async () => {
    const { bulk } = setup(Array.from({ length: 101 }, (_, i) => ({ ...ROW, id: 100 + i })))
    holdWrites()
    bulk.toggleSelectAll(true)
    const applied = bulk.applyBulkTriage({ starred: true })
    await settle(WRITE_TIMEOUT_MS + 100 * 20 - 1)
    expect(snacks).toEqual([])
    await settle(1)
    expect(await applied).toBe(0)
    expect(snacks).toEqual([{ message: NOT_ANSWERED }])
    openWrites()[0].answer()
    await settle()
    expect(snacks.at(-1)!.message).toBe('Saved after all: starred')
  })

  it('of a broken connection may still have been carried out: the row is read again', async () => {
    const { annotations } = setup()
    await annotations.loadAnnotationsBatch(CASE, [ROW])
    holdWrites()
    const saved = annotations.upsertPerCaseComment(CASE, 11, ...AT, 'landed')
    await settle()
    const [request] = openWrites()
    request.lose()
    expect(await saved).toBe(false)
    request.land()
    await settle(6000)
    expect(annotations.getCaseAnnotation(CASE, 11)?.per_case_comment).toBe('landed')
  })
})

describe('another user changed the row', () => {
  const byOther = (updates: Row): unknown =>
    db.write(`${CASE}/11`, { case_id: CASE, variant_id: 11 }, updates)

  it('a pick does not replace a class the user never saw, but the next one may', async () => {
    const { annotations, acmg } = setup()
    await annotations.loadAnnotationsBatch(CASE, [ROW])
    byOther({ acmg_classification: 'Pathogenic' })

    expect(await acmg.setAcmgClassification(CASE, 11, ...AT, 'Benign')).toBe(false)
    expect(classInDb()).toBe('Pathogenic')
    expect(annotations.getCaseAnnotation(CASE, 11)?.acmg_classification).toBe('Pathogenic')
    expect(snacks.map((s) => s.message)).toEqual([
      expect.stringContaining('it is now stored as Pathogenic. Your choice was not saved')
    ])

    letPass(2000)
    expect(await acmg.setAcmgClassification(CASE, 11, ...AT, 'Benign')).toBe(true)
    snacks.at(-1)!.undo!()
    await settle()
    expect(classInDb()).toBe('Pathogenic')
  })

  it('Undo does not replace their class either', async () => {
    const { annotations, acmg } = setup()
    await annotations.loadAnnotationsBatch(CASE, [ROW])
    await acmg.setAcmgClassification(CASE, 11, ...AT, 'Benign')
    byOther({ acmg_classification: 'Pathogenic' })
    snacks[0].undo!()
    await settle()
    expect(classInDb()).toBe('Pathogenic')
    expect(snacks).toHaveLength(2)
  })

  // The user saw Benign, but Undo belongs to the change before it.
  it.each(['own bulk', 'another tab'])('Undo does not replace a later class (%s)', async (by) => {
    const { annotations, acmg, bulk } = setup()
    await annotations.loadAnnotationsBatch(CASE, [ROW])
    await acmg.setAcmgClassification(CASE, 11, ...AT, 'Pathogenic')
    if (by === 'own bulk') {
      bulk.toggleSelectAll(true)
      await bulk.applyBulkTriage({ acmg_classification: 'Benign' })
    } else {
      byOther({ acmg_classification: 'Benign' })
      outdateCase(CASE)
      await annotations.loadAnnotationsBatch(CASE, [ROW])
    }
    expect(annotations.getCaseAnnotation(CASE, 11)?.acmg_classification).toBe('Benign')
    snacks[0].undo!()
    await settle()
    expect(classInDb()).toBe('Benign')
    expect(snacks.at(-1)!.message).toBe(
      'This variant was changed meanwhile: it is now stored as Benign. Nothing was undone.'
    )
  })

  it('another field of the row is no reason to ask again', async () => {
    const { annotations, acmg } = setup()
    await annotations.loadAnnotationsBatch(CASE, [ROW])
    byOther({ per_case_comment: 'seen in the parents' })
    expect(await acmg.setAcmgClassification(CASE, 11, ...AT, 'Benign')).toBe(true)
  })

  it('a change between a save and its answer is shown', async () => {
    const { annotations } = setup()
    await annotations.loadAnnotationsBatch(CASE, [ROW])
    holdWrites()
    const saved = annotations.toggleStar(CASE, 11, ...AT)
    await settle()
    openWrites()[0].land()
    byOther({ acmg_classification: 'Pathogenic' })
    outdateCase(CASE)
    openWrites()[0].answer()
    expect(await saved).toBe(true)
    await settle()
    expect(annotations.getCaseAnnotation(CASE, 11)).toEqual(db.caseAnnotation(CASE, 11))
    expect(classInDb()).toBe('Pathogenic')
  })

  it('an announced change is read when the row is loaded again', async () => {
    const { annotations } = setup()
    await annotations.loadAnnotationsBatch(CASE, [ROW])
    byOther({ acmg_classification: 'Pathogenic' })
    outdateCase(2)
    await annotations.loadAnnotationsBatch(CASE, [ROW])
    expect(annotations.getCaseAnnotation(CASE, 11)).toBeNull()
    outdateCase(CASE)
    await annotations.loadAnnotationsBatch(CASE, [ROW])
    expect(annotations.getCaseAnnotation(CASE, 11)?.acmg_classification).toBe('Pathogenic')
  })
})

// Deliberate, so nothing is refused, but the user is told beforehand.
it('a bulk pick replaces classes, counted as far as they are loaded', async () => {
  const other = { ...L, id: 12, pos: 200 }
  const { annotations, bulk } = setup([ROW, other])
  db.seedCase(CASE, 11, { acmg_classification: 'Pathogenic' })
  await annotations.loadAnnotationsBatch(CASE, [ROW])
  bulk.toggleSelectAll(true)
  expect(bulk.shownClasses()).toMatchObject({ count: 1, isComplete: false })
  await annotations.loadAnnotationsBatch(CASE, [ROW, other])
  expect(bulk.shownClasses()).toMatchObject({ count: 1, isComplete: true })
  await bulk.applyBulkTriage({ acmg_classification: 'Benign' })
  expect(classInDb()).toBe('Benign')
})

describe('a read without an answer', () => {
  it('stops holding up its view, and its late answer is shown', async () => {
    db.seedCase(CASE, 11, { acmg_classification: 'Benign' })
    const { annotations } = setup()
    db.hold = () => true
    let isLoaded = false
    void annotations.loadAnnotationsBatch(CASE, [ROW]).then(() => (isLoaded = true))
    await settle(14_999)
    expect(isLoaded).toBe(false)
    await settle(1)
    expect(isLoaded).toBe(true)
    db.open[0].answer()
    await settle()
    expect(annotations.getCaseAnnotation(CASE, 11)?.acmg_classification).toBe('Benign')
  })
})

describe('the view moves on', () => {
  // The panel's row was cached under the case; the cohort view compared builds and kept it.
  it('Undo from the cohort view shows in the case again', async () => {
    const { annotations, acmg } = setup()
    await annotations.loadAnnotationsBatch(CASE, [ROW])
    await acmg.setAcmgClassification(CASE, 11, ...AT, 'Pathogenic')
    build.value = 'GRCh37'
    await annotations.loadGlobalAnnotationsBatch([L])
    snacks.at(-1)!.undo!()
    await settle()
    expect(snacks.at(-1)!.message).toBe('ACMG change undone')

    build.value = 'GRCh38'
    await annotations.loadAnnotationsBatch(CASE, [ROW])
    expect(classInDb()).toBeNull()
    expect(annotations.getCaseAnnotation(CASE, 11)?.acmg_classification).toBeNull()
  })

  it('a pick reaches the row and build it was made on', async () => {
    const { annotations, acmg } = setup()
    db.hold = () => true
    const inCase = acmg.setAcmgClassification(CASE, 11, ...AT, 'Pathogenic')
    const everywhere = acmg.setGlobalAcmgClassification(...AT, 'Benign')
    annotations.clearCache()
    build.value = 'GRCh37'
    db.hold = () => false
    for (const request of [...db.open]) request.answer()
    expect(await Promise.all([inCase, everywhere])).toEqual([true, true])
    expect(classInDb()).toBe('Pathogenic')
    expect(db.globalAnnotation('GRCh38', L)?.acmg_classification).toBe('Benign')
    expect(db.globalAnnotation('GRCh37', L)).toBeNull()
  })

  it('a pick in a case whose build is not known yet is saved', async () => {
    build.value = null
    const { annotations, acmg } = setup()
    await annotations.loadAnnotationsBatch(CASE, [ROW])
    const saved = acmg.setAcmgClassification(CASE, 11, ...AT, 'Pathogenic')
    build.value = 'GRCh38' // the list of cases arrives
    expect(await saved).toBe(true)
    expect(classInDb()).toBe('Pathogenic')
  })
})

describe('another database is opened', () => {
  const openOther = (): AnnotationDatabase => {
    const other = new AnnotationDatabase()
    useDatabaseStore().$patch({ currentPath: '/data/b.db' })
    return other
  }

  it.each(['answer', 'lose'] as const)('nothing of the first is shown (%s)', async (end) => {
    const { annotations } = setup()
    await annotations.loadAnnotationsBatch(CASE, [ROW])
    holdWrites()
    const saved = annotations.toggleStar(CASE, 11, ...AT)
    const waiting = annotations.upsertPerCaseComment(CASE, 11, ...AT, 'next')
    await settle()
    const [request] = openWrites()
    const other = openOther()
    await setup().annotations.loadAnnotationsBatch(CASE, [ROW])
    request[end]()
    expect([await saved, await waiting]).toEqual([end === 'answer', false])
    await settle(60_000)
    expect(annotations.getCaseAnnotation(CASE, 11)).toBeNull()
    expect([db.writes.length, other.writes.length]).toEqual([end === 'answer' ? 1 : 0, 0])
  })

  it('a bulk write that still waits is not sent to it', async () => {
    const { annotations, bulk } = setup()
    holdWrites()
    void annotations.toggleStar(CASE, 11, ...AT)
    bulk.toggleSelectAll(true)
    const applied = bulk.applyBulkTriage({ acmg_classification: 'Benign' })
    await settle()
    const other = openOther()
    await setup().annotations.loadAnnotationsBatch(CASE, [ROW])
    openWrites()[0].answer()
    expect(await applied).toBe(0)
    await settle(60_000)
    expect([other.writes, db.writes.length]).toEqual([[], 1])
    expect(snacks.at(-1)!.message).toBe('Not changed: another database is open now.')
  })

  it('does not wait for, or take over, a load of the first', async () => {
    db.seedCase(CASE, 11, { starred: true })
    db.hold = () => true
    const first = setup().annotations
    const load = first.loadAnnotationsBatch(CASE, [ROW])
    const [request] = db.open
    openOther()
    const second = setup().annotations
    await second.loadAnnotationsBatch(CASE, [ROW])
    request.answer()
    await load
    expect(second.getCaseAnnotation(CASE, 11)).toBeNull()
  })

  it('a pick that still waits for the stored class is refused, and so is Undo', async () => {
    const { acmg } = setup()
    await acmg.setAcmgClassification(CASE, 11, ...AT, 'Benign')
    const { undo } = snacks[0]
    _resetAnnotationsForTesting()
    db.hold = (name) => name === 'batchGet'
    const again = setup().acmg
    void setup().annotations.isGlobalStarred(...AT)
    const saved = again.setAcmgClassification(CASE, 11, ...AT, 'Pathogenic')
    await settle()
    const other = openOther()
    db.open[0].answer()
    expect(await saved).toBe(false)
    undo!()
    await settle()
    expect(snacks.slice(1).map((s) => s.message)).toEqual([
      'Not changed: another database is open now.',
      'Not changed: another database is open now.'
    ])
    expect(other.writes).toEqual([])
    expect(db.writes).toHaveLength(1)
  })
})
