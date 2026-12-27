/**
 * Records from before contradictory criteria counted as uncertain: the saved
 * class differs from the one today's rules derive from the same evidence. It
 * must change only when someone decides so, and Undo must bring it back.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, type VueWrapper } from '@vue/test-utils'

import AcmgClassificationPanel from '@renderer/components/AcmgClassificationPanel.vue'
import AcmgEvidenceGrid from '@renderer/components/acmg/AcmgEvidenceGrid.vue'
import AcmgSummaryBar from '@renderer/components/acmg/AcmgSummaryBar.vue'
import { _resetAnnotationsForTesting } from '@renderer/composables/useAnnotations'
import { evidenceKeepingClass } from '@renderer/utils/acmg/kept-class'
import {
  CASE_ID,
  installStoredAnnotations,
  type StoredAnnotations
} from '../helpers/stored-annotations'
import { createQueryPinia } from '../helpers/with-queries'
import {
  CASE_ROW,
  COHORT_ROW,
  mountAnnotationDialogs,
  mountDetailsPanel
} from '../helpers/annotation-editors'

const code = (name: string, strength: string) => ({
  code: name,
  strength,
  auto_suggested: false,
  confirmed: true
})
const OLD_EVIDENCE = JSON.stringify({
  pathogenic: [code('PVS1', 'very_strong'), code('PS1', 'strong')],
  benign: [code('BP4', 'supporting'), code('BP7', 'supporting')],
  notes: 'old note',
  classification_date: 1,
  calculated_classification: 'Pathogenic',
  is_override: false,
  override_reason: ''
})
const DERIVED = 'Uncertain significance'
const CHANGE = `Saved: Pathogenic. Applying sets: ${DERIVED}.`

let store: StoredAnnotations
let wrapper: VueWrapper
let snacks: Array<{ message: string; undo?: () => void }>

const EDITORS = [
  ['dialog on a case row', 'perCase', 'dialog', CASE_ID, 'case'],
  ['dialog on a case row, "All" scope', 'global', 'dialog', CASE_ID, 'all'],
  ['dialog on a cohort row', 'global', 'dialog', null, 'all'],
  ['details panel of a case', 'perCase', 'panel', CASE_ID, 'case'],
  ['details panel of the cohort', 'global', 'panel', null, 'all']
] as const

const find = (id: string): HTMLElement | null =>
  document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`)
const textOf = (id: string): string => find(id)?.textContent?.replace(/\s+/g, ' ').trim() ?? ''
const click = async (id: string): Promise<void> => {
  find(id)?.click()
  await flushPromises()
}

describe.each(EDITORS)('%s', (_name, slot, editor, caseId, scope) => {
  const saved = () => ({
    classification: store[slot].acmg_classification,
    evidence: JSON.parse(String(store[slot].acmg_evidence)) as Record<string, unknown>
  })
  const upserts = () =>
    store.api.annotations.upsertPerCase.mock.calls.length +
    store.api.annotations.upsertGlobal.mock.calls.length
  const panel = () => wrapper.findComponent(AcmgClassificationPanel)

  async function open(): Promise<void> {
    const host = {
      pinia: createQueryPinia(),
      onSnack: (message: string, undo?: () => void) => void snacks.push({ message, undo })
    }
    if (editor === 'dialog') {
      const mounted = mountAnnotationDialogs(caseId, scope, host)
      wrapper = mounted.wrapper
      mounted.dialogs().openAcmgEvidenceDialog((caseId === null ? COHORT_ROW : CASE_ROW) as never)
    } else {
      wrapper = await mountDetailsPanel(caseId === null ? 'cohort' : 'case', host)
      await wrapper.find('.v-expansion-panel-title').trigger('click')
    }
    await expect.poll(() => panel().exists(), { timeout: 5000 }).toBe(true)
    await flushPromises()
  }
  async function writeNote(text: string): Promise<void> {
    const field = panel().findAll('textarea:not([aria-hidden])').at(-1)!
    await field.setValue(text)
    await field.trigger('blur')
    await flushPromises()
  }
  const toggleBp7 = async (): Promise<void> => {
    panel().findAllComponents(AcmgEvidenceGrid)[1].vm.$emit('code-click', 'BP7')
    await flushPromises()
  }
  async function undo(): Promise<void> {
    snacks.at(-1)?.undo?.()
    await flushPromises()
  }

  beforeEach(() => {
    _resetAnnotationsForTesting()
    snacks = []
    store = installStoredAnnotations()
    Object.assign(store[slot], {
      acmg_classification: 'Pathogenic',
      acmg_evidence: OLD_EVIDENCE
    })
  })
  afterEach(() => {
    wrapper.unmount()
    document.body.innerHTML = ''
  })

  it('names both classes and writes nothing on opening and closing', async () => {
    await open()
    expect(textOf('acmg-kept-class')).toContain('The saved class is Pathogenic')
    expect(textOf('acmg-kept-class')).toContain(`criteria give ${DERIVED}`)
    expect(find('acmg-apply-bar')).toBeNull()
    wrapper.unmount()
    await flushPromises()
    expect(upserts()).toBe(0)
  })

  it('a note edit keeps the class; Undo restores the note', async () => {
    await open()
    await writeNote('typo fixed')
    expect(find('acmg-apply-bar')).not.toBeNull()
    expect(find('acmg-class-change')).toBeNull()
    await click('acmg-apply')

    expect(saved().classification).toBe('Pathogenic')
    expect(saved().evidence).toMatchObject({ notes: 'typo fixed', is_override: false })
    expect(saved().evidence.override_reason).toMatch(
      /^Automatic: earlier class Pathogenic .*not reassessed.*Uncertain/
    )
    expect(textOf('acmg-kept-class')).toContain('Pathogenic')

    await undo()
    expect(saved().classification).toBe('Pathogenic')
    expect(saved().evidence).toMatchObject({ notes: 'old note', is_override: false })
  })

  it('taking the derived class is announced, and Undo restores the stored one', async () => {
    await open()
    await click('acmg-use-derived')
    expect(textOf('acmg-class-change')).toBe(CHANGE)
    await click('acmg-apply')
    expect(saved()).toMatchObject({ classification: DERIVED, evidence: { override_reason: '' } })

    await undo()
    expect(saved().classification).toBe('Pathogenic')
    expect(saved().evidence).toEqual({
      ...JSON.parse(OLD_EVIDENCE),
      override_reason: expect.stringMatching(/^Automatic: /)
    })
  })

  it('an evidence edit decides the class again; toggling back does not', async () => {
    await open()
    panel().findAllComponents(AcmgEvidenceGrid)[1].vm.$emit('code-click', 'BS1')
    await flushPromises()
    expect(textOf('acmg-class-change')).toBe(CHANGE)
    panel().findAllComponents(AcmgEvidenceGrid)[1].vm.$emit('code-click', 'BS1')
    await flushPromises()
    expect(find('acmg-apply-bar')).toBeNull()

    await toggleBp7() // resolves the contradiction: the criteria give Pathogenic
    expect(find('acmg-class-change')).toBeNull()
    await click('acmg-apply')
    expect(saved()).toMatchObject({
      classification: 'Pathogenic',
      evidence: { override_reason: '', benign: [{ code: 'BP4' }] }
    })
    await undo()
    expect(saved().classification).toBe('Pathogenic')
    expect(saved().evidence.benign).toHaveLength(2)
  })

  it('a class picked by hand is announced, and Undo restores the stored one', async () => {
    await open()
    panel().findComponent(AcmgSummaryBar).vm.$emit('override', 'Likely benign')
    await flushPromises()
    expect(textOf('acmg-class-change')).toBe('Saved: Pathogenic. Applying sets: Likely benign.')
    await panel()
      .find('[data-testid="acmg-override-reason"] textarea:not([aria-hidden])')
      .setValue('Segregation')
    await flushPromises()
    await click('acmg-apply')
    expect(saved()).toMatchObject({
      classification: 'Likely benign',
      evidence: { is_override: true, override_reason: 'Segregation' }
    })

    await undo()
    expect(saved()).toMatchObject({
      classification: 'Pathogenic',
      evidence: { is_override: false }
    })
  })

  // The reason of a restored class is not the user's, so another class cannot inherit it.
  it.each([false, true])(
    'an override of a restored class asks for its own reason (%s)',
    async (isOverride) => {
      store[slot].acmg_evidence = evidenceKeepingClass(
        'Pathogenic',
        JSON.stringify({ ...JSON.parse(OLD_EVIDENCE), is_override: isOverride })
      )
      const reasonField = () =>
        panel().find<HTMLTextAreaElement>(
          '[data-testid="acmg-override-reason"] textarea:not([aria-hidden])'
        )
      await open()
      const restored = saved()
      expect(restored.evidence.override_reason).toMatch(/^Automatic: /)

      panel().findComponent(AcmgSummaryBar).vm.$emit('override', 'Likely benign')
      await flushPromises()
      expect(reasonField().element.value).toBe('')
      await click('acmg-apply')
      expect(saved()).toEqual(restored)

      await reasonField().setValue('Segregation')
      await flushPromises()
      await click('acmg-apply')
      expect(saved()).toMatchObject({
        classification: 'Likely benign',
        evidence: { override_reason: 'Segregation' }
      })
    }
  )

  it('a note on an override that was restored keeps it and its automatic reason', async () => {
    store[slot].acmg_evidence = evidenceKeepingClass(
      'Pathogenic',
      JSON.stringify({ ...JSON.parse(OLD_EVIDENCE), is_override: true })
    )
    await open()
    await writeNote('typo fixed')
    await click('acmg-apply')
    expect(saved()).toMatchObject({
      classification: 'Pathogenic',
      evidence: { notes: 'typo fixed', is_override: true }
    })
    expect(saved().evidence.override_reason).toMatch(/^Automatic: earlier class Pathogenic /)
  })

  it('a note on a class set without evidence keeps it, and Undo removes the note', async () => {
    store[slot].acmg_evidence = null
    await open()
    await writeNote('discussed')
    expect(find('acmg-class-change')).toBeNull()
    await click('acmg-apply')
    expect(saved()).toMatchObject({
      classification: 'Pathogenic',
      evidence: { notes: 'discussed' }
    })

    await undo()
    expect(store[slot]).toMatchObject({ acmg_classification: 'Pathogenic', acmg_evidence: null })
  })
})
