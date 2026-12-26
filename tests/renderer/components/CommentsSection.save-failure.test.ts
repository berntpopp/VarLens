import { beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, ref } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

vi.mock('../../../src/renderer/src/composables/usePermissions', () => ({
  usePermissions: () => ({ canWrite: computed(() => true) })
}))

import CommentsSection from '../../../src/renderer/src/components/CommentsSection.vue'
import InlineEditableText from '../../../src/renderer/src/components/InlineEditableText.vue'
import { resetAnnotationCache } from '../../../src/renderer/src/composables/annotation-cache'
import { AnnotationBuildKey } from '../../../src/renderer/src/composables/useAnnotations'
import { AnnotationDatabase, outdateCase } from '../helpers/annotation-database'
import { untilRead } from '../helpers/read-pause'

const vuetify = createVuetify({ components, directives })
const variant = { chr: '1', pos: 100, ref: 'A', alt: 'T' }
const build = ref<string | null>('GRCh38')
let db: AnnotationDatabase

async function mountComments(props: object): Promise<VueWrapper> {
  const wrapper = mount(CommentsSection, {
    props: props as never,
    global: {
      plugins: [vuetify],
      provide: { [AnnotationBuildKey as symbol]: () => build.value }
    },
    attachTo: document.body
  })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  setActivePinia(createPinia())
  resetAnnotationCache()
  build.value = 'GRCh38'
  db = new AnnotationDatabase()
})

describe('CommentsSection inline comment save', () => {
  async function typeGlobalComment(text: string): Promise<VueWrapper> {
    const wrapper = await mountComments({ variant, caseId: null, mode: 'cohort' })
    await wrapper.find('.editable-text').trigger('click')
    const textarea = wrapper.find('textarea')
    await textarea.setValue(text)
    await textarea.trigger('blur')
    await flushPromises()
    return wrapper
  }

  it('keeps the typed comment in the editor when the save fails', async () => {
    db.refuse = (name) => name === 'upsertGlobal'
    const wrapper = await typeGlobalComment('likely causal')

    expect(db.api.annotations.upsertGlobal).toHaveBeenCalledWith(
      '1',
      100,
      'A',
      'T',
      { global_comment: 'likely causal' },
      'GRCh38',
      { global_comment: [null] }
    )
    expect(wrapper.find('textarea').exists()).toBe(true)
    expect(wrapper.find('textarea').element.value).toBe('likely causal')
    wrapper.unmount()
  })

  it('keeps text typed on while the save is on its way', async () => {
    db.hold = (name) => name === 'upsertGlobal'
    const wrapper = await typeGlobalComment('first part')
    const textarea = wrapper.find('textarea')
    await textarea.trigger('focus')
    await textarea.setValue('first part and second part')
    db.open[0].answer()
    await flushPromises()
    expect(wrapper.find('textarea').element.value).toBe('first part and second part')

    await textarea.trigger('blur')
    await flushPromises()
    db.open[0].answer()
    await flushPromises()
    expect(wrapper.find('textarea').exists()).toBe(false)
    expect(wrapper.text()).toContain('first part and second part')
    wrapper.unmount()
  })

  it('closes the editor once a save that got no answer turns out to be stored', async () => {
    vi.useFakeTimers()
    db.hold = (name) => name === 'upsertGlobal'
    const wrapper = await typeGlobalComment('slow comment')
    await vi.advanceTimersByTimeAsync(5000)
    expect(wrapper.find('textarea').element.value).toBe('slow comment')
    db.open[0].answer()
    await vi.advanceTimersByTimeAsync(0)
    expect(wrapper.find('textarea').exists()).toBe(false)
    vi.useRealTimers()
    wrapper.unmount()
  })

  it('closes the editor when the comment was stored, and read again, before the save gave up', async () => {
    vi.useFakeTimers()
    db.hold = (name) => name === 'upsertGlobal'
    const wrapper = await typeGlobalComment('slow comment')
    db.open[0].land()
    outdateCase(null) // announced by the server
    await vi.advanceTimersByTimeAsync(5000)
    expect(wrapper.find('textarea').exists()).toBe(false)
    vi.useRealTimers()
    wrapper.unmount()
  })

  it('leaves edit mode once the comment is saved', async () => {
    const wrapper = await typeGlobalComment('likely causal')

    expect(wrapper.find('textarea').exists()).toBe(false)
    expect(db.globalAnnotation('GRCh38', variant)?.global_comment).toBe('likely causal')
    wrapper.unmount()
  })

  it('does not carry an unsaved comment over to another variant', async () => {
    db.refuse = (name) => name === 'upsertGlobal'
    const wrapper = await typeGlobalComment('likely causal')

    await wrapper.setProps({ variant: { ...variant, pos: 200 } as never })

    expect(wrapper.find('textarea').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('comments of a case row', () => {
  const row = (id: number) => ({ ...variant, id }) as never
  const editors = (wrapper: VueWrapper) => wrapper.findAllComponents(InlineEditableText)

  async function openCaseComment(): Promise<VueWrapper> {
    for (const id of [11, 12]) db.seedCase(1, id, { per_case_comment: `stored ${id}` })
    return mountComments({ variant: row(11), caseId: 1, mode: 'case' })
  }

  // The case's build is known once the list of cases has loaded.
  it('keeps the text being typed when the genome build becomes known', async () => {
    build.value = null
    const wrapper = await openCaseComment()
    await editors(wrapper)[1].find('.editable-text').trigger('click')
    await editors(wrapper)[1].find('textarea').setValue('half a sentence')

    build.value = 'GRCh38'
    await flushPromises()
    expect(editors(wrapper)[1].find('textarea').element.value).toBe('half a sentence')

    await editors(wrapper)[1].find('textarea').trigger('blur')
    await flushPromises()
    expect(db.caseAnnotation(1, 11)?.per_case_comment).toBe('half a sentence')
    wrapper.unmount()
  })

  describe('while another tab stores a newer comment', () => {
    const NEWER = 'NEWER from tab 2'
    const inDb = (): unknown => db.caseAnnotation(1, 11)?.per_case_comment
    const notice = (wrapper: VueWrapper) => wrapper.find('[data-testid="comment-conflict"]')

    async function storeNewer({ announced = true } = {}): Promise<void> {
      db.write('1/11', { case_id: 1, variant_id: 11 }, { per_case_comment: NEWER })
      if (announced) outdateCase(1)
      await flushPromises()
    }
    async function typeCaseComment(text: string | null) {
      const wrapper = await openCaseComment()
      const editor = editors(wrapper)[1]
      await editor.find('.editable-text').trigger('click')
      if (text !== null) await editor.find('textarea').setValue(text)
      const blur = async (): Promise<void> => {
        await editor.find('textarea').trigger('blur')
        await flushPromises()
      }
      return { wrapper, editor, blur }
    }

    it.each([true, false])(
      'untouched text is not saved over it (announced: %s)',
      async (announced) => {
        const { wrapper, editor, blur } = await typeCaseComment(null)
        await storeNewer({ announced })
        await blur()
        expect(db.writes).toHaveLength(1) // the other tab's
        expect(inDb()).toBe(NEWER)
        expect(editor.find('textarea').exists()).toBe(false)
        wrapper.unmount()
      }
    )

    it('a draft kept open by a failed save is not saved over it until the user says so', async () => {
      const { wrapper, editor, blur } = await typeCaseComment('mine')
      db.refuse = (name) => name === 'upsertPerCase'
      await blur()
      db.refuse = () => false
      await storeNewer()
      await blur()
      expect(inDb()).toBe(NEWER)
      expect(editor.find('textarea').element.value).toBe('mine')
      expect(notice(wrapper).text()).toContain(NEWER)

      await untilRead()
      await notice(wrapper).findAll('button')[0].trigger('click')
      await flushPromises()
      expect(inDb()).toBe('mine')
      expect(editor.find('textarea').exists()).toBe(false)
      wrapper.unmount()
    })

    // Without an event the save itself finds out.
    it('changed text is not saved over one that was not announced', async () => {
      const { wrapper, editor, blur } = await typeCaseComment('mine')
      await storeNewer({ announced: false })
      await blur()
      expect(inDb()).toBe(NEWER)
      expect(editor.find('textarea').element.value).toBe('mine')
      expect(notice(wrapper).text()).toContain(NEWER)
      await notice(wrapper).findAll('button')[1].trigger('click')
      expect(editor.text()).toContain(NEWER)
      expect(inDb()).toBe(NEWER)
      wrapper.unmount()
    })
  })

  // Two rows of one case can share chr:pos:ref:alt; only their ids differ.
  it('a comment left for a sibling row is saved on its own row, never on the sibling', async () => {
    const wrapper = await openCaseComment()
    const editor = editors(wrapper)[1]
    const lateSave = editor.props('save') as (value: string) => Promise<boolean>
    await editor.find('.editable-text').trigger('click')
    await editor.find('textarea').setValue('typed on row 11')

    await wrapper.setProps({ variant: row(12) } as never)
    expect(await lateSave('typed on row 11')).toBe(true)

    expect(wrapper.find('textarea').exists()).toBe(false)
    expect(db.caseAnnotation(1, 11)?.per_case_comment).toBe('typed on row 11')
    expect(db.caseAnnotation(1, 12)?.per_case_comment).toBe('stored 12')
    wrapper.unmount()
  })

  it('closes a delete question when the row changes', async () => {
    const wrapper = await openCaseComment()
    await wrapper.find('[aria-label="Delete case comment"]').trigger('click')
    const dialog = () => wrapper.findComponent({ name: 'VDialog' }).props('modelValue')
    expect(dialog()).toBe(true)

    await wrapper.setProps({ variant: row(12) } as never)
    expect(dialog()).toBe(false)
    wrapper.unmount()
  })
})
