/* eslint-disable vue/one-component-per-file */
/**
 * The comment dialog offers "This Case" only where such a comment can be
 * stored. In the cohort view and the "All" scope it used to accept the text,
 * close and drop it (spec 2026-03-12-annotation-scope-unification-design.md).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { defineComponent, h, provide, ref } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import AnnotationDialogs from '@renderer/components/AnnotationDialogs.vue'
import {
  _resetAnnotationsForTesting,
  AnnotationBuildKey,
  useAnnotations
} from '@renderer/composables/useAnnotations'
import { useAcmgUndo } from '@renderer/composables/useAcmgUndo'
import { AppStateKey, createAppState } from '@renderer/composables/useAppState'
import type { AnnotationScope } from '../../../src/shared/types/annotations'
import { installCapabilities } from '../helpers/capabilities'
import { AnnotationDatabase, outdateCase } from '../helpers/annotation-database'
import { untilRead } from '../helpers/read-pause'

const VARIANT = { id: 42, chr: '1', pos: 5, ref: 'A', alt: 'G' }
let db: AnnotationDatabase
let api: AnnotationDatabase['api']
let wrapper: VueWrapper

async function openDialog(caseId: number | null, scope: AnnotationScope): Promise<void> {
  const dialogs = ref<InstanceType<typeof AnnotationDialogs> | null>(null)
  const Inner = defineComponent({
    setup() {
      const annotationActions = { ...useAnnotations(), ...useAcmgUndo() }
      return () =>
        h(AnnotationDialogs, { ref: dialogs, caseId, annotationScope: scope, annotationActions })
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
      plugins: [createVuetify({ components, directives })],
      provide: { [AppStateKey as symbol]: createAppState() },
      stubs: { AcmgEvidenceDialog: true }
    },
    attachTo: document.body
  })
  dialogs.value?.openCommentDialog(VARIANT as never)
  await flushPromises()
}

const element = <T extends HTMLElement>(selector: string, text: RegExp): T | undefined =>
  [...document.body.querySelectorAll<T>(selector)].find((e) => text.test(e.textContent ?? ''))
const dialogIsOpen = (): boolean => document.body.querySelector('.v-overlay--active') !== null

async function typeAndSave(text: string): Promise<void> {
  const area = document.body.querySelector<HTMLTextAreaElement>(
    '.v-window-item--active textarea:not([aria-hidden])'
  )
  if (!area) throw new Error('no comment field')
  area.value = text
  area.dispatchEvent(new Event('input'))
  await flushPromises()
  element('button', /^\s*Save\s*$/)?.click()
  await flushPromises()
}

beforeEach(() => {
  setActivePinia(createPinia())
  installCapabilities()
  _resetAnnotationsForTesting()
  db = new AnnotationDatabase()
  api = db.api
})

afterEach(() => {
  wrapper.unmount()
  document.body.innerHTML = ''
})

describe('comment dialog', () => {
  it.each([
    ['cohort view', null, 'all'],
    ['"All" scope of a case', 7, 'all']
  ] as const)('%s: offers and saves the global comment only', async (_name, caseId, scope) => {
    await openDialog(caseId, scope)
    expect(element('.v-tab', /Global/)).toBeDefined()
    expect(element('.v-tab', /This Case/)).toBeUndefined()

    await typeAndSave('seen twice')
    expect(api.annotations.upsertGlobal).toHaveBeenCalledTimes(1)
    expect(api.annotations.upsertPerCase).not.toHaveBeenCalled()
    expect(dialogIsOpen()).toBe(false)
  })

  it('case scope: stores the case comment for that case', async () => {
    await openDialog(7, 'case')
    element('.v-tab', /This Case/)?.click()
    await flushPromises()

    await typeAndSave('segregates')
    expect(api.annotations.upsertPerCase).toHaveBeenCalledWith(
      7,
      42,
      expect.objectContaining({ per_case_comment: 'segregates' }),
      { per_case_comment: [null] }
    )
    expect(api.annotations.upsertGlobal).not.toHaveBeenCalled()
    expect(dialogIsOpen()).toBe(false)
  })
})

it('stays open with what is typed while an earlier text is saved', async () => {
  const inDb = (): unknown => db.globalAnnotation('GRCh38', VARIANT)?.global_comment
  await openDialog(null, 'all')
  db.hold = (name) => name === 'upsertGlobal'
  await typeAndSave('first')
  const area = document.body.querySelector<HTMLTextAreaElement>(
    '.v-window-item--active textarea:not([aria-hidden])'
  )!
  area.value = 'first, and more'
  area.dispatchEvent(new Event('input'))
  db.hold = () => false
  db.open[0].answer()
  await flushPromises()
  expect(inDb()).toBe('first')
  expect(dialogIsOpen()).toBe(true)
  expect(area.value).toBe('first, and more')

  await typeAndSave('first, and more')
  expect(inDb()).toBe('first, and more')
  expect(dialogIsOpen()).toBe(false)
})

it.each([true, false])(
  'a comment stored by another tab meanwhile is replaced only on request (announced: %s)',
  async (announced) => {
    const inDb = (): unknown => db.globalAnnotation('GRCh38', VARIANT)?.global_comment
    db.seedGlobal('GRCh38', VARIANT, { global_comment: 'old' })
    await openDialog(null, 'all')
    await db.api.annotations.upsertGlobal('1', 5, 'A', 'G', { global_comment: 'newer' }, 'GRCh38')
    if (announced) outdateCase(null)
    await flushPromises()

    await typeAndSave('mine')
    expect(inDb()).toBe('newer')
    expect(dialogIsOpen()).toBe(true)
    expect(document.body.querySelector('[data-testid="comment-conflict"]')?.textContent).toContain(
      'newer'
    )
    await untilRead()
    element('button', /Replace with my text/)!.click()
    await flushPromises()
    await typeAndSave('mine')
    expect(inDb()).toBe('mine')
  }
)
