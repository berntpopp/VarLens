/**
 * Setting an ACMG class with Undo, over an in-memory database. A class that
 * was never loaded is "unknown", not "none": restoring it as none once erased
 * the stored one. Order and changes of the view: `annotation-writes.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { useAcmgUndo } from '@renderer/composables/useAcmgUndo'
import { _resetAnnotationsForTesting, useAnnotations } from '@renderer/composables/useAnnotations'
import { AppStateKey, createAppState } from '@renderer/composables/useAppState'
import { useSettingsStore } from '@renderer/stores/settingsStore'
import { AnnotationDatabase } from '../helpers/annotation-database'

const L = { chr: 'chr1', pos: 100, ref: 'A', alt: 'G' }
const AT = ['chr1', 100, 'A', 'G'] as const
const code = (name: string, strength: string) => ({ code: name, strength, confirmed: true })
const EVIDENCE = JSON.stringify({
  pathogenic: [code('PVS1', 'very_strong'), code('PS1', 'strong')],
  benign: []
})
const BA1 = JSON.stringify({ pathogenic: [], benign: [code('BA1', 'stand_alone')] })
/** A note alone does not decide the class, so a quick class may replace it. */
const NOTE = '{"notes":"segregates"}'

let db: AnnotationDatabase
let snacks: Array<{ message: string; type?: string; undo?: () => void; undoText?: string }>

function setup() {
  const state = createAppState()
  state.setSnackbarHandler((message, type, options) => {
    const { action } = (options ?? {}) as { action?: { text: string; callback: () => void } }
    snacks.push({ message, type, undo: action?.callback, undoText: action?.text })
  })
  const app = createApp({ render: () => null })
  app.provide(AppStateKey, state)
  const options = { genomeBuild: 'GRCh38' }
  return app.runWithContext(() => ({ ...useAnnotations(options), ...useAcmgUndo(options) }))
}

const inCase = (id = 42) => db.caseAnnotation(7, id)
const everywhere = () => db.globalAnnotation('GRCh38', L)

beforeEach(() => {
  setActivePinia(createPinia())
  _resetAnnotationsForTesting()
  db = new AnnotationDatabase()
  snacks = []
})

describe('a class pick', () => {
  it('offers Undo, which restores the previous class', async () => {
    db.seedCase(7, 42, { acmg_classification: 'Uncertain significance' })
    const acmg = setup()
    expect(await acmg.setAcmgClassification(7, 42, ...AT, 'Likely pathogenic')).toBe(true)
    expect(db.api.annotations.upsertPerCase).toHaveBeenCalledWith(7, 42, {
      acmg_classification: 'Likely pathogenic'
    })
    expect(snacks[0]).toMatchObject({
      message: 'Classified as Likely pathogenic',
      undoText: 'Undo'
    })
    snacks[0].undo!()
    await vi.waitFor(() => expect(snacks.at(-1)?.message).toBe('ACMG change undone'))
    expect(inCase()?.acmg_classification).toBe('Uncertain significance')
  })

  it('restores the previous global class and evidence, both unset', async () => {
    useSettingsStore().userName = 'Dr Test'
    const acmg = setup()
    await acmg.setGlobalAcmgClassificationWithEvidence(...AT, 'Pathogenic', EVIDENCE)
    expect(db.api.annotations.upsertGlobal).toHaveBeenCalledWith(
      ...AT,
      { acmg_classification: 'Pathogenic', acmg_evidence: EVIDENCE, user_name: 'Dr Test' },
      'GRCh38'
    )
    expect(everywhere()).toMatchObject({
      acmg_classification: 'Pathogenic',
      acmg_evidence: EVIDENCE
    })
    snacks[0].undo!()
    await vi.waitFor(() => expect(everywhere()?.acmg_classification).toBeNull())
    expect(everywhere()?.acmg_evidence).toBeNull()
  })

  // Its Undo would take back the later class instead.
  it('offers no Undo once a later pick of the row is already shown', async () => {
    const acmg = setup()
    await acmg.loadAnnotationsBatch(7, [{ id: 42, ...L }])
    db.hold = (name) => name === 'upsertPerCase'
    const first = acmg.setAcmgClassification(7, 42, ...AT, 'Pathogenic')
    await vi.waitFor(() => expect(db.open).toHaveLength(1))
    db.hold = () => false
    const second = acmg.setAcmgClassification(7, 42, ...AT, 'Benign')
    await vi.waitFor(() =>
      expect(acmg.getCaseAnnotation(7, 42)?.acmg_classification).toBe('Benign')
    )
    db.open[0].answer()
    expect(await Promise.all([first, second])).toEqual([true, true])
    expect(snacks.map((s) => s.message)).toEqual(['Classified as Benign'])
    snacks[0].undo!()
    await vi.waitFor(() => expect(inCase()?.acmg_classification).toBe('Pathogenic'))
  })

  // #486
  it('offers no Undo and reports no success when the write failed', async () => {
    db.refuse = (name) => name === 'upsertPerCase'
    expect(await setup().setAcmgClassification(7, 42, ...AT, 'Pathogenic')).toBe(false)
    expect(snacks).toEqual([
      expect.objectContaining({ message: expect.stringContaining('not saved'), undo: undefined })
    ])
  })

  it('shows no snackbar when the class did not change', async () => {
    db.seedCase(7, 42, { acmg_classification: 'Benign' })
    await setup().setAcmgClassification(7, 42, ...AT, 'Benign')
    expect(snacks).toEqual([])
  })

  it('leaves a sibling on the same locus out of it, also in Undo', async () => {
    db.seedCase(7, 11, { acmg_classification: 'Pathogenic', acmg_evidence: EVIDENCE })
    const acmg = setup()
    await acmg.loadAnnotationsBatch(7, [{ ...L, id: 11 }])
    await acmg.setAcmgClassification(7, 42, ...AT, 'Benign')
    snacks[0].undo!()
    await vi.waitFor(() => expect(inCase()?.acmg_classification).toBeNull())
    expect(inCase(11)?.acmg_classification).toBe('Pathogenic')
  })
})

describe('before the annotations were loaded', () => {
  it('Undo restores the stored global class', async () => {
    db.seedGlobal('GRCh38', L, { acmg_classification: 'Pathogenic', acmg_evidence: NOTE })
    await setup().setGlobalAcmgClassification(...AT, 'Benign')
    expect(everywhere()?.acmg_classification).toBe('Benign')
    snacks[0].undo!()
    await vi.waitFor(() => expect(everywhere()?.acmg_classification).toBe('Pathogenic'))
  })

  it('Undo restores the stored global evidence', async () => {
    db.seedGlobal('GRCh38', L, { acmg_classification: 'Pathogenic', acmg_evidence: EVIDENCE })
    await setup().setGlobalAcmgClassificationWithEvidence(...AT, 'Benign', BA1)
    expect(everywhere()?.acmg_evidence).toBe(BA1)
    snacks[0].undo!()
    await vi.waitFor(() =>
      expect(everywhere()).toMatchObject({
        acmg_classification: 'Pathogenic',
        acmg_evidence: EVIDENCE
      })
    )
  })

  it.each(['class', 'evidence'])('writes no %s when the load failed', async (kind) => {
    db.seedGlobal('GRCh38', L, { acmg_classification: 'Pathogenic', acmg_evidence: EVIDENCE })
    db.refuse = (name) => name === 'batchGet'
    const acmg = setup()
    const saved =
      kind === 'class'
        ? await acmg.setGlobalAcmgClassification(...AT, 'Benign')
        : await acmg.setGlobalAcmgClassificationWithEvidence(...AT, 'Benign', BA1)
    expect(saved).toBe(false)
    expect(db.writes).toEqual([])
    expect(snacks).toEqual([
      expect.objectContaining({
        message: expect.stringContaining('not changed'),
        type: 'error',
        undo: undefined
      })
    ])
  })

  it('refuses a class that would contradict the stored evidence', async () => {
    db.seedCase(7, 42, { acmg_classification: 'Pathogenic', acmg_evidence: EVIDENCE })
    expect(await setup().setAcmgClassification(7, 42, ...AT, 'Benign')).toBe(false)
    expect(db.writes).toEqual([])
    expect(snacks[0].message).toMatch(/evidence/i)
  })

  it('does not take a pending star for a loaded row', async () => {
    db.seedCase(7, 42, { acmg_classification: 'Pathogenic', acmg_evidence: NOTE })
    db.hold = (name) => name === 'upsertPerCase'
    const acmg = setup()
    const star = acmg.toggleStar(7, 42, ...AT)
    const saved = acmg.setAcmgClassification(7, 42, ...AT, 'Benign')
    await vi.waitFor(() => expect(db.open).toHaveLength(1))
    db.hold = () => false
    db.open[0].answer()
    expect(await Promise.all([star, saved])).toEqual([true, true])
    snacks[0].undo!()
    await vi.waitFor(() => expect(inCase()?.acmg_classification).toBe('Pathogenic'))
    expect(inCase()?.starred).toBe(1)
  })
})
