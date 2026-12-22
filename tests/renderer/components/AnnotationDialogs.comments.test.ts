/**
 * The comment dialog offers "This Case" only where such a comment can be
 * stored. In the cohort view and the "All" scope it used to accept the text,
 * close and drop it (spec 2026-03-12-annotation-scope-unification-design.md).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
import { AppStateKey, createAppState } from '@renderer/composables/useAppState'
import type { AnnotationScope } from '../../../src/shared/types/annotations'
import { installCapabilities } from '../helpers/capabilities'
import { createMockApi } from '../../utils/mock-api'

const VARIANT = { id: 42, chr: '1', pos: 5, ref: 'A', alt: 'G' }
let api: ReturnType<typeof createMockApi>
let wrapper: VueWrapper

async function openDialog(caseId: number | null, scope: AnnotationScope): Promise<void> {
  const dialogs = ref<InstanceType<typeof AnnotationDialogs> | null>(null)
  const Host = defineComponent({
    setup() {
      provide(AnnotationBuildKey, 'GRCh38')
      const annotationActions = useAnnotations({ genomeBuild: 'GRCh38' })
      return () =>
        h(AnnotationDialogs, { ref: dialogs, caseId, annotationScope: scope, annotationActions })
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
  api = createMockApi()
  api.annotations.upsertGlobal = vi.fn(async () => ({ id: 1, global_comment: 'x' }))
  api.annotations.upsertPerCase = vi.fn(async () => ({ id: 1, case_id: 7, variant_id: 42 }))
  window.api = api as unknown as typeof window.api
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
      expect.objectContaining({ per_case_comment: 'segregates' })
    )
    expect(api.annotations.upsertGlobal).not.toHaveBeenCalled()
    expect(dialogIsOpen()).toBe(false)
  })
})
