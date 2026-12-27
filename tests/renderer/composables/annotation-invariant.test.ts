/**
 * Once every write is settled, the screen equals the database for every row
 * that can be shown.
 *
 * Random sequences of what a user can do (open cases and the cohort, pick
 * classes, stars and comments, Undo, bulk triage) and of what a connection can
 * do to it (late, reordered, refused and lost answers, a late list of cases,
 * changes made in another tab),
 * against an in-memory database. A failure names its seed and its steps.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, effectScope, nextTick, ref, shallowRef, watch } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { useAcmgUndo } from '@renderer/composables/useAcmgUndo'
import { _resetAnnotationsForTesting, useAnnotations } from '@renderer/composables/useAnnotations'
import {
  _resetOpenTablesForTesting,
  useBulkTriageSelection
} from '@renderer/composables/useBulkTriageSelection'
import { useCohortAnnotationLoader } from '@renderer/composables/useCohortAnnotationLoader'
import { useStoredAnnotation } from '@renderer/composables/useStoredAnnotation'
import {
  announceOutdated,
  caseRow,
  globalRow,
  hasUnansweredWrite,
  mustBeRead,
  outdateRows,
  outdatedCount,
  readAnnotation,
  type AnnotationRowRef
} from '@renderer/composables/annotation-cache'
import { AppStateKey, createAppState } from '@renderer/composables/useAppState'
import { logService } from '@renderer/services/LogService'
import type { AcmgClassification } from '../../../src/shared/config/domain.config'
import { AnnotationDatabase, type Row } from '../helpers/annotation-database'

const RUNS = Number(process.env.VARLENS_FUZZ_RUNS ?? 250)

const L1 = { chr: '1', pos: 5, ref: 'A', alt: 'G' }
const L2 = { chr: '2', pos: 9, ref: 'C', alt: 'T' }
const LOCI = [L1, L2]
const BUILD_OF: Record<number, string> = { 1: 'GRCh38', 2: 'GRCh37' }
/** Case 1 has two rows on one locus (two transcripts); both cases share L1. */
const VARIANTS = [
  { case_id: 1, id: 11, ...L1 },
  { case_id: 1, id: 12, ...L1 },
  { case_id: 1, id: 13, ...L2 },
  { case_id: 2, id: 21, ...L1 }
]
const CLASSES: AcmgClassification[] = ['Pathogenic', 'Uncertain significance', 'Benign']

/** mulberry32: the same steps for the same seed. */
function seeded(seed: number): () => number {
  let a = seed * 7919
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const shown = (row: Row | null | undefined): string =>
  JSON.stringify([
    row?.starred === 1,
    row?.acmg_classification ?? null,
    row?.per_case_comment ?? row?.global_comment ?? null
  ])

const settle = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0)

async function run(seed: number): Promise<string[]> {
  const random = seeded(seed)
  const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]
  const steps: string[] = []

  _resetAnnotationsForTesting()
  _resetOpenTablesForTesting()
  setActivePinia(createPinia())
  const db = new AnnotationDatabase((caseId) => BUILD_OF[caseId])
  for (const v of VARIANTS) {
    if (random() < 0.5) {
      db.seedCase(v.case_id, v.id, { acmg_classification: pick(CLASSES), per_case_comment: 'old' })
    }
  }
  for (const at of LOCI) {
    if (random() < 0.5) db.seedGlobal('GRCh38', at, { acmg_classification: pick(CLASSES) })
  }
  let isHolding = true
  db.hold = () => isHolding
  db.refuse = (name) => isHolding && name !== 'batchGet' && random() < 0.1

  const undos: Array<() => void> = []
  const app = createApp({ render: () => null })
  const state = createAppState()
  state.setSnackbarHandler((_message, _type, options) => {
    const { action } = (options ?? {}) as { action?: { callback: () => void } }
    if (action !== undefined) undos.push(action.callback)
  })
  app.provide(AppStateKey, state)

  // The views as the app wires them: a case table, the cohort table, an editor.
  const view = ref<{ caseId: number } | { build: string }>({ caseId: 1 })
  const isCaseListLoaded = ref(random() < 0.5)
  const openCase = ref(1)
  const rows = shallowRef(VARIANTS.filter((v) => v.case_id === 1))
  const build = (): string | null =>
    'build' in view.value
      ? view.value.build
      : isCaseListLoaded.value
        ? BUILD_OF[openCase.value]
        : null
  const edited = shallowRef<AnnotationRowRef | null>(null)
  const scope = effectScope()
  const { annotations, acmg, bulk, cohort, editor } = scope.run(() =>
    app.runWithContext(() => ({
      annotations: useAnnotations({ genomeBuild: build }),
      acmg: useAcmgUndo({ genomeBuild: build }),
      bulk: useBulkTriageSelection({ items: rows, getItemId: (v) => v.id, caseId: openCase }),
      cohort: useCohortAnnotationLoader({ genomeBuild: build }),
      editor: useStoredAnnotation(() => edited.value)
    }))
  )!
  scope.run(() =>
    watch(
      [rows, build, outdatedCount],
      () => {
        if ('caseId' in view.value)
          void annotations.loadAnnotationsBatch(openCase.value, rows.value)
        else cohort.hydrate(LOCI)
      },
      { immediate: true }
    )
  )

  const showCase = (caseId: number): void => {
    steps.push(`case ${caseId}`)
    if (caseId !== openCase.value) {
      annotations.clearCache()
      edited.value = null
      openCase.value = caseId
      rows.value = VARIANTS.filter((v) => v.case_id === caseId)
    }
    view.value = { caseId }
  }
  const showCohort = (under: string): void => {
    steps.push(`cohort ${under}`)
    view.value = { build: under }
    cohort.hydrate(LOCI)
  }

  const userSteps: Array<() => void> = [
    () => showCase(pick([1, 2])),
    () => showCohort(pick(['GRCh37', 'GRCh38'])),
    () => {
      steps.push('case list')
      isCaseListLoaded.value = true
    },
    () => {
      const v = pick(rows.value)
      const cls = pick([...CLASSES, null])
      const at = [v.chr, v.pos, v.ref, v.alt] as const
      const inCase = 'caseId' in view.value && random() < 0.8
      steps.push(`class ${inCase ? v.id : `global ${build()}`} ${cls}`)
      if (inCase) void acmg.setAcmgClassification(v.case_id, v.id, ...at, cls)
      else void acmg.setGlobalAcmgClassification(...at, cls)
    },
    () => {
      const v = pick(rows.value)
      const at = [v.chr, v.pos, v.ref, v.alt] as const
      const inCase = 'caseId' in view.value
      steps.push(`star ${inCase ? v.id : `global ${build()}`}`)
      if (inCase) void annotations.toggleStar(v.case_id, v.id, ...at)
      else void annotations.toggleGlobalStar(...at)
    },
    () => {
      if (!('caseId' in view.value)) return
      const v = pick(rows.value)
      const text = `note ${steps.length}`
      steps.push(`comment ${v.id} "${text}"`)
      void annotations.upsertPerCaseComment(v.case_id, v.id, v.chr, v.pos, v.ref, v.alt, text)
    },
    () => {
      if (!('caseId' in view.value)) return
      bulk.toggleSelectAll(true)
      if (random() < 0.5) bulk.toggleSelect(pick(rows.value).id)
      steps.push(`bulk ${bulk.selectedIds.value.join()}`)
      void bulk.applyBulkTriage(
        pick([{ starred: true }, { acmg_classification: pick(CLASSES) }, { tag_id: 1 }])
      )
    },
    () => {
      if (undos.length === 0) return
      steps.push('undo')
      undos.splice(Math.floor(random() * undos.length), 1)[0]()
    },
    () => {
      const v = pick(rows.value)
      const row = random() < 0.7 ? caseRow(v.case_id, v.id, v) : globalRow(build(), v)
      steps.push(`edit ${row === null ? null : row.kind === 'case' ? v.id : row.build}`)
      edited.value = row
    },
    () => {
      const v = pick(VARIANTS)
      const updates = pick([{ starred: true }, { acmg_classification: pick(CLASSES) }])
      const where = pick(['row', 'row', 'bulk', 'global'])
      steps.push(`other user ${where} ${v.id} ${JSON.stringify(updates)}`)
      if (where === 'global') {
        const { chr, pos, ref, alt } = v
        const at = { chr, pos, ref, alt }
        const key = `GRCh38/${chr}:${pos}:${ref}:${alt}`
        db.write(key, { ...at, genome_build: 'GRCh38' }, updates)
        outdateRows({ build: 'GRCh38', at })
      } else {
        const isBulk = where === 'bulk'
        for (const { case_id, id } of VARIANTS) {
          if (case_id !== v.case_id || (!isBulk && id !== v.id)) continue
          db.write(`${case_id}/${id}`, { case_id, variant_id: id }, updates)
        }
        outdateRows({ caseId: v.case_id, variantId: isBulk ? null : v.id })
      }
      setTimeout(announceOutdated, 300) // as useAnnotationEvents does
    }
  ]
  /** A table does not repeat a load that failed; what it does show must still be right. */
  let hasLostRead = false
  const connectionStep = async (): Promise<void> => {
    const request = pick(db.open)
    const how = pick(['answer', 'answer', 'answer', 'land', 'lose', 'wait'] as const)
    if (request === undefined) return
    steps.push(`${how} ${request.name}`)
    if (how === 'wait') await vi.advanceTimersByTimeAsync(pick([1000, 6000]))
    else {
      if (request.name === 'batchGet' && how !== 'answer') hasLostRead = true
      request[how]()
    }
  }

  for (let i = 0; i < 14; i++) {
    if (random() < 0.5) pick(userSteps)()
    else await connectionStep()
    if (random() < 0.7) await settle()
  }

  // From here the connection works; what is still open lands late, some of it unanswered.
  steps.push('settle')
  isHolding = false
  for (const request of [...db.open]) {
    if (request.name === 'batchGet' || random() < 0.7) request.answer()
    else if (random() < 0.5) request.lose()
    else request.land()
    await settle()
  }
  await vi.advanceTimersByTimeAsync(120_000)
  await nextTick()

  const wrong: string[] = []
  const check = (where: string, row: AnnotationRowRef | null, mustBeKnown: boolean): void => {
    if (row === null) return
    const stored =
      row.kind === 'case'
        ? db.caseAnnotation(row.caseId, row.variantId)
        : db.globalAnnotation(row.build, row)
    const read = readAnnotation(row) as Row | null | undefined
    const name = row.kind === 'case' ? row.variantId : `${row.build} ${row.chr}`
    if (hasUnansweredWrite(row)) wrong.push(`${where}: ${name} still waits for an answer`)
    // Read again as soon as a view loads it.
    if ((!mustBeKnown || hasLostRead) && mustBeRead(row)) return
    if (read === undefined ? mustBeKnown && !hasLostRead : shown(read) !== shown(stored)) {
      wrong.push(`${where}: ${name} shows ${shown(read)}, stored ${shown(stored)}`)
    }
  }
  const checkAll = (where: string): void => {
    const isCohort = 'build' in view.value
    for (const v of VARIANTS) {
      check(where, caseRow(v.case_id, v.id, v), !isCohort && v.case_id === openCase.value)
    }
    const rowsShown = isCohort ? LOCI : rows.value
    for (const under of ['GRCh37', 'GRCh38']) {
      for (const at of LOCI) {
        const isShown = under === build() && rowsShown.some((r) => r.pos === at.pos)
        check(where, globalRow(under, at), isShown)
      }
    }
    if (edited.value !== null) {
      const row = edited.value
      const stored =
        row.kind === 'case'
          ? db.caseAnnotation(row.caseId, row.variantId)
          : db.globalAnnotation(row.build, row)
      if (editor.state.value !== 'ready') {
        if (!hasLostRead) wrong.push(`${where}: editor ${editor.state.value}`)
      } else if (
        !(hasLostRead && mustBeRead(row)) &&
        shown(editor.stored.value as Row | null) !== shown(stored)
      ) {
        wrong.push(`${where}: editor shows ${shown(editor.stored.value as Row | null)}`)
      }
    }
  }
  checkAll('where the user ended')
  isCaseListLoaded.value = true
  for (const go of [
    () => showCohort('GRCh38'),
    () => showCase(openCase.value),
    () => showCohort('GRCh37'),
    () => showCohort('GRCh38'),
    () => showCase(1),
    () => showCase(2)
  ]) {
    go()
    await vi.advanceTimersByTimeAsync(1000)
    checkAll(`then ${steps.at(-1)}`)
  }
  scope.stop()
  return wrong.length === 0 ? [] : [`seed ${seed}: ${steps.join(' · ')}\n  ${wrong.join('\n  ')}`]
}

describe('the screen and the database', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(logService, 'error').mockImplementation(() => {})
    vi.spyOn(logService, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it(`agree for every row once all writes are settled (${RUNS} random sequences)`, async () => {
    const failures: string[] = []
    for (let seed = 1; seed <= RUNS; seed++) failures.push(...(await run(seed)))
    expect(failures.slice(0, 3).join('\n')).toBe('')
  }, 120_000)
})
