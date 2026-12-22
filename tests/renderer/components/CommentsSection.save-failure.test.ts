import { beforeEach, describe, expect, it, vi } from 'vitest'
import { computed } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

const upsertGlobalComment = vi.fn<() => Promise<boolean>>()
const upsertPerCaseComment = vi.fn<() => Promise<boolean>>()
const deletePerCaseComment = vi.fn()

vi.mock('../../../src/renderer/src/composables/useAnnotations', () => ({
  useAnnotations: () => ({
    getAnnotations: () => null,
    loadAnnotations: vi.fn(async () => {}),
    upsertGlobalComment,
    upsertPerCaseComment,
    deleteGlobalComment: vi.fn(),
    deletePerCaseComment
  })
}))
vi.mock('../../../src/renderer/src/composables/usePermissions', () => ({
  usePermissions: () => ({ canWrite: computed(() => true) })
}))

import CommentsSection from '../../../src/renderer/src/components/CommentsSection.vue'
import InlineEditableText from '../../../src/renderer/src/components/InlineEditableText.vue'
import {
  beginAnnotationRequest,
  resetAnnotationState,
  setPerCaseByVariantId
} from '../../../src/renderer/src/composables/annotation-cache'

const vuetify = createVuetify({ components, directives })
const variant = { chr: '1', pos: 100, ref: 'A', alt: 'T' }

async function typeGlobalComment(text: string) {
  const wrapper = mount(CommentsSection, {
    props: { variant: variant as never, caseId: null, mode: 'cohort' },
    global: { plugins: [vuetify] }
  })
  await wrapper.find('.editable-text').trigger('click')
  const textarea = wrapper.find('textarea')
  await textarea.setValue(text)
  await textarea.trigger('blur')
  await flushPromises()
  return wrapper
}

describe('CommentsSection inline comment save', () => {
  beforeEach(() => upsertGlobalComment.mockReset())

  it('keeps the typed comment in the editor when the save fails', async () => {
    upsertGlobalComment.mockResolvedValue(false)
    const wrapper = await typeGlobalComment('likely causal')

    expect(upsertGlobalComment).toHaveBeenCalledWith('1', 100, 'A', 'T', 'likely causal')
    expect(wrapper.find('textarea').exists()).toBe(true)
    expect(wrapper.find('textarea').element.value).toBe('likely causal')
  })

  it('leaves edit mode once the comment is saved', async () => {
    upsertGlobalComment.mockResolvedValue(true)
    const wrapper = await typeGlobalComment('likely causal')

    expect(wrapper.find('textarea').exists()).toBe(false)
  })

  it('does not carry an unsaved comment over to another variant', async () => {
    upsertGlobalComment.mockResolvedValue(false)
    const wrapper = await typeGlobalComment('likely causal')

    await wrapper.setProps({ variant: { ...variant, pos: 200 } as never })

    expect(wrapper.find('textarea').exists()).toBe(false)
  })

  // Two rows of one case can share chr:pos:ref:alt; only their ids differ.
  describe('sibling rows', () => {
    const row = (id: number) => ({ ...variant, id }) as never
    const editors = (wrapper: VueWrapper) => wrapper.findAllComponents(InlineEditableText)

    async function openCaseComment(): Promise<VueWrapper> {
      resetAnnotationState()
      beginAnnotationRequest(1, null)
      for (const variant_id of [11, 12]) {
        const stored = { case_id: 1, variant_id, per_case_comment: `stored ${variant_id}` }
        setPerCaseByVariantId(1, variant_id, stored as never, '1:100:A:T')
      }
      const wrapper = mount(CommentsSection, {
        props: { variant: row(11), caseId: 1, mode: 'case' },
        global: { plugins: [vuetify] },
        attachTo: document.body
      })
      await flushPromises()
      return wrapper
    }

    beforeEach(() => {
      upsertPerCaseComment.mockReset().mockResolvedValue(false)
      deletePerCaseComment.mockReset()
    })

    it('does not carry an unsaved case comment over to a sibling', async () => {
      const wrapper = await openCaseComment()
      const editor = editors(wrapper)[1]
      const lateSave = editor.props('save') as (value: string) => Promise<boolean>
      await editor.find('.editable-text').trigger('click')
      await editor.find('textarea').setValue('typed on row 11')

      await wrapper.setProps({ variant: row(12) })
      expect(await lateSave('typed on row 11')).toBe(false)

      expect(wrapper.find('textarea').exists()).toBe(false)
      expect(upsertPerCaseComment).not.toHaveBeenCalled()
      wrapper.unmount()
    })

    it('closes a delete question when the row changes', async () => {
      const wrapper = await openCaseComment()
      await wrapper.find('[aria-label="Delete case comment"]').trigger('click')
      const dialog = () => wrapper.findComponent({ name: 'VDialog' }).props('modelValue')
      expect(dialog()).toBe(true)

      await wrapper.setProps({ variant: row(12) })
      expect(dialog()).toBe(false)
      wrapper.unmount()
    })
  })
})
