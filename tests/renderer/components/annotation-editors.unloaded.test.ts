/* eslint-disable vue/one-component-per-file */
/**
 * A stored comment or ACMG evidence that is not loaded yet, or failed to load,
 * is unknown, not empty. Every editor used to open on it as if it were empty,
 * and saving then replaced the stored value.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, provide, ref } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { Pinia } from 'pinia'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import AnnotationDialogs from '@renderer/components/AnnotationDialogs.vue'
import VariantDetailsPanel from '@renderer/components/VariantDetailsPanel.vue'
import AcmgEvidenceGrid from '@renderer/components/acmg/AcmgEvidenceGrid.vue'
import { useAcmgUndo } from '@renderer/composables/useAcmgUndo'
import {
  _resetAnnotationsForTesting,
  AnnotationBuildKey,
  useAnnotations
} from '@renderer/composables/useAnnotations'
import { AppStateKey, createAppState } from '@renderer/composables/useAppState'
import type { AnnotationScope } from '../../../src/shared/types/annotations'
import {
  CASE_ID,
  installStoredAnnotations,
  LOCUS,
  STORED_EVIDENCE,
  VARIANT_ID,
  type StoredAnnotations
} from '../helpers/stored-annotations'
import { createQueryPinia, queryPlugins } from '../helpers/with-queries'

type Slot = 'global' | 'perCase'
type Dialogs = InstanceType<typeof AnnotationDialogs>

let store: StoredAnnotations
let wrapper: VueWrapper
let snacks: string[]
let pinia: Pinia

const CASE_ROW = { id: VARIANT_ID, ...LOCUS, genome_build: 'GRCh38', gene_symbol: 'BRCA1' }
const COHORT_ROW = { ...LOCUS, genome_build: 'GRCh38', gene_symbol: 'BRCA1' }

function appState(): ReturnType<typeof createAppState> {
  const state = createAppState()
  state.setSnackbarHandler((message) => snacks.push(message))
  return state
}

/** The dialogs as the tables mount them: real composables under a known build. */
function mountDialogs(caseId: number | null, annotationScope: AnnotationScope): () => Dialogs {
  const dialogs = ref<Dialogs | null>(null)
  const Inner = defineComponent({
    setup() {
      const annotationActions = { ...useAnnotations(), ...useAcmgUndo() }
      return () =>
        h(AnnotationDialogs, { ref: dialogs, caseId, annotationScope, annotationActions })
    }
  })
  const Host = defineComponent({
    setup() {
      provide(AnnotationBuildKey, () => 'GRCh38')
      return () => h(Inner)
    }
  })
  wrapper = mount(Host, {
    global: {
      plugins: [...queryPlugins(pinia), createVuetify({ components, directives })],
      provide: { [AppStateKey as symbol]: appState() }
    },
    attachTo: document.body
  })
  return () => dialogs.value!
}

async function mountPanel(mode: 'case' | 'cohort'): Promise<void> {
  const props = {
    open: true,
    variant: mode === 'case' ? CASE_ROW : COHORT_ROW,
    caseId: mode === 'case' ? CASE_ID : null,
    mode
  }
  const Layout = defineComponent({
    setup: () => () =>
      h(components.VLayout, null, () => h(VariantDetailsPanel, { ...props } as never))
  })
  const stub = { template: '<div />' }
  wrapper = mount(Layout, {
    global: {
      plugins: [...queryPlugins(pinia), createVuetify({ components, directives })],
      provide: { [AppStateKey as symbol]: appState() },
      stubs: {
        VariantIdentitySection: stub,
        ProteinPreviewStrip: stub,
        ExtensionDetailsSection: stub,
        TranscriptSection: stub,
        ScoresSection: stub,
        InfoFieldsSection: stub,
        ClinGenSpecChips: stub,
        TagsSection: stub,
        ActivityLogPanel: stub,
        ExternalLinksSection: stub
      }
    },
    attachTo: document.body
  })
  // The sections are split chunks.
  await vi.waitFor(() => expect(wrapper.find('.comments-section').exists()).toBe(true))
  await flushPromises()
}

const button = (text: RegExp): HTMLButtonElement | undefined =>
  [...document.body.querySelectorAll('button')].find((b) => text.test(b.textContent ?? ''))
const clickEnabled = async (b: HTMLButtonElement | null | undefined): Promise<void> => {
  if (b && !b.disabled) b.click()
  await flushPromises()
}
const activeField = (): HTMLTextAreaElement | null =>
  document.body.querySelector('.v-window-item--active textarea:not([aria-hidden])')

/** What a user can do: a disabled or missing field takes no text. */
async function type(text: string): Promise<void> {
  const field = activeField()
  if (field === null || field.disabled || field.readOnly) return
  field.value = text
  field.dispatchEvent(new Event('input'))
  await flushPromises()
}

async function pickCriterionAndApply(code = 'BA1'): Promise<void> {
  const grid = wrapper.findAllComponents(AcmgEvidenceGrid)[0]
  if (grid !== undefined) grid.vm.$emit('code-click', code)
  await flushPromises()
  await clickEnabled(document.body.querySelector<HTMLButtonElement>('[data-testid="acmg-apply"]'))
}

const comment = (slot: Slot): unknown =>
  slot === 'global' ? store.global.global_comment : store.perCase.per_case_comment
const STORED_COMMENT = { global: 'stored global comment', perCase: 'stored case comment' }

beforeEach(() => {
  pinia = createQueryPinia()
  _resetAnnotationsForTesting()
  store = installStoredAnnotations()
  snacks = []
})

afterEach(() => {
  wrapper.unmount()
  document.body.innerHTML = ''
})

const ENTRY_POINTS = [
  ['a case row, case scope', CASE_ID, 'case', 'perCase'],
  ['a case row, "All" scope', CASE_ID, 'all', 'global'],
  ['a cohort row', null, 'all', 'global']
] as const

describe.each(ENTRY_POINTS)('annotation dialogs opened on %s', (_name, caseId, scope, slot) => {
  const row = (caseId === null ? COHORT_ROW : CASE_ROW) as never

  async function openComments(): Promise<void> {
    mountDialogs(caseId, scope)().openCommentDialog(row)
    await flushPromises()
    if (slot === 'perCase') await clickEnabled(button(/This Case/))
  }

  it('keeps the stored comment when saving before it was loaded', async () => {
    store.mode = 'held'
    await openComments()
    await type('typed early')
    await clickEnabled(button(/^\s*Save\s*$/))
    expect(comment(slot)).toBe(STORED_COMMENT[slot])
    expect(button(/^\s*Save\s*$/)?.disabled).toBe(true)

    store.release()
    await flushPromises()
    expect(activeField()?.value).toBe(STORED_COMMENT[slot])
    await type('edited on purpose')
    await clickEnabled(button(/^\s*Save\s*$/))
    expect(comment(slot)).toBe('edited on purpose')
  })

  it('keeps the stored comment when loading failed, and offers a retry', async () => {
    store.mode = 'fail'
    await openComments()
    await type('typed over a failed load')
    await clickEnabled(button(/^\s*Save\s*$/))
    expect(comment(slot)).toBe(STORED_COMMENT[slot])
    expect(document.body.querySelector('[role="alert"]')?.textContent).toMatch(/not.*loaded/i)
    expect(button(/^\s*Save\s*$/)?.disabled).toBe(true)

    store.mode = 'ok'
    await clickEnabled(button(/Retry/))
    expect(activeField()?.value).toBe(STORED_COMMENT[slot])
    expect(button(/^\s*Save\s*$/)?.disabled).toBe(false)
  })

  it('keeps the stored evidence when applying before it was loaded', async () => {
    store.mode = 'held'
    mountDialogs(caseId, scope)().openAcmgEvidenceDialog(row)
    await flushPromises()
    await pickCriterionAndApply()
    store.release()
    await flushPromises()
    expect(store[slot].acmg_evidence).toBe(STORED_EVIDENCE)

    await pickCriterionAndApply('PM2')
    expect(store[slot].acmg_evidence).toContain('PS1')
    expect(store[slot].acmg_evidence).toContain('PM2')
  })

  it('keeps the stored evidence when loading failed, and offers a retry', async () => {
    store.mode = 'fail'
    mountDialogs(caseId, scope)().openAcmgEvidenceDialog(row)
    await flushPromises()
    await pickCriterionAndApply()
    expect(store[slot].acmg_evidence).toBe(STORED_EVIDENCE)

    store.mode = 'ok'
    await clickEnabled(button(/Retry/))
    await pickCriterionAndApply('PM2')
    expect(store[slot].acmg_evidence).toContain('PS1')
  })

  it('does not set a quick class over evidence that was not loaded', async () => {
    store.mode = 'held'
    const picked = mountDialogs(caseId, scope)().handleQuickAcmgSelect(row, 'Benign')
    await flushPromises()
    store.release()
    await picked
    expect(store[slot].acmg_classification).toBe('Pathogenic')
    expect(snacks.join()).toMatch(/evidence/i)
  })

  it('does not set a quick class when the stored one could not be loaded', async () => {
    store.mode = 'fail'
    await mountDialogs(caseId, scope)().handleQuickAcmgSelect(row, 'Benign')
    expect(store[slot].acmg_classification).toBe('Pathogenic')
    expect(snacks.join()).toMatch(/not changed/i)
  })

  it('leaves a stored star set when it was toggled before the load', async () => {
    store.mode = 'held'
    void mountDialogs(caseId, scope)().handleStarToggle(row)
    await flushPromises()
    store.release()
    await flushPromises()
    expect(Number(store[slot].starred)).toBe(1)
  })
})

it('waits for the table batch in flight, even if a page change discards its result', async () => {
  store.mode = 'held'
  const dialogs = mountDialogs(CASE_ID, 'case')
  const table = useAnnotations({ genomeBuild: 'GRCh38' })
  void table.loadAnnotationsBatch(CASE_ID, [CASE_ROW])
  dialogs().openCommentDialog(CASE_ROW as never)
  table.invalidateAnnotationGeneration()
  store.release()
  await flushPromises()

  expect(activeField()?.value).toBe(STORED_COMMENT.global)
  expect(button(/^\s*Save\s*$/)?.disabled).toBe(false)
})

it('keeps the text typed in the comment dialog when the annotations load again', async () => {
  mountDialogs(CASE_ID, 'case')().openCommentDialog(CASE_ROW as never)
  await flushPromises()
  await type('half a sentence')

  const { evictAnnotationCacheKeys } = await import('@renderer/composables/annotation-cache')
  evictAnnotationCacheKeys(['1:5:A:G'])
  await flushPromises()

  expect(activeField()?.value).toBe('half a sentence')
  expect(button(/^\s*Save\s*$/)?.disabled).toBe(false)
})

it('keeps showing the comments of the open panel when the cache is emptied', async () => {
  await mountPanel('case')
  const loads = store.api.annotations.batchGet.mock.calls.length
  const { evictAnnotationCacheKeys } = await import('@renderer/composables/annotation-cache')
  evictAnnotationCacheKeys(['1:5:A:G'])
  await flushPromises()

  const section = wrapper.find('.comments-section')
  expect(section.text()).toContain('stored global comment')
  expect(section.text()).toContain('stored case comment')
  // Loading again could empty the cache for a table of another build (#577).
  expect(store.api.annotations.batchGet.mock.calls.length).toBe(loads)

  const editors = wrapper.findAll('.comments-section .editable-text')
  await editors.at(-1)!.trigger('click')
  await wrapper.find('.comments-section textarea').setValue('revised')
  await wrapper.find('.comments-section textarea').trigger('blur')
  await flushPromises()
  expect(section.text()).toContain('revised')
  expect(section.text()).toContain('stored global comment')
})

describe.each([
  ['case', 'perCase'],
  ['cohort', 'global']
] as const)('variant details panel in %s mode', (mode, slot) => {
  const editComment = async (text: string | null): Promise<void> => {
    const triggers = wrapper.findAll('.comments-section .editable-text')
    await triggers.at(-1)?.trigger('click')
    const field = wrapper.find('.comments-section textarea')
    if (!field.exists()) return
    if (text !== null) await field.setValue(text)
    await field.trigger('blur')
    await flushPromises()
  }
  const openEvidence = async (): Promise<void> => {
    await wrapper.find('.v-expansion-panel-title').trigger('click')
    await vi.waitFor(() =>
      expect(
        wrapper.find('.acmg-classification-panel, .acmg-section [role="status"], .v-alert').exists()
      ).toBe(true)
    )
  }

  it.each([
    ['held', 'typed'],
    ['held', null],
    ['fail', 'typed'],
    ['fail', null]
  ] as const)('load %s: keeps the stored comment (typed: %s)', async (loadMode, text) => {
    store.mode = loadMode
    await mountPanel(mode)
    await editComment(text)
    expect(comment(slot)).toBe(STORED_COMMENT[slot])

    if (loadMode === 'held') store.release()
    else {
      store.mode = 'ok'
      await clickEnabled(button(/Retry/))
    }
    await flushPromises()
    expect(wrapper.find('.comments-section').text()).toContain(STORED_COMMENT[slot])
    await editComment('edited on purpose')
    expect(comment(slot)).toBe('edited on purpose')
  })

  it.each(['held', 'fail'] as const)('load %s: keeps the stored evidence', async (loadMode) => {
    store.mode = loadMode
    await mountPanel(mode)
    await openEvidence()
    await pickCriterionAndApply()
    if (loadMode === 'held') store.release()
    await flushPromises()
    expect(store[slot].acmg_evidence).toBe(STORED_EVIDENCE)
  })

  it.each(['held', 'fail'] as const)('load %s: a class chip changes nothing', async (loadMode) => {
    store.mode = loadMode
    await mountPanel(mode)
    await wrapper.find('[aria-label="B (Benign)"]').trigger('click')
    if (loadMode === 'held') store.release()
    await flushPromises()
    expect(store[slot].acmg_classification).toBe('Pathogenic')
  })
})
