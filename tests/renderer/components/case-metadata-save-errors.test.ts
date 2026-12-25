/**
 * A failed save in the case metadata dialog or the tag dialog is shown to the
 * user, and what they typed stays in the form.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { Component } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import CaseCommentsTab from '../../../src/renderer/src/components/CaseCommentsTab.vue'
import CaseDataInfoTab from '../../../src/renderer/src/components/CaseDataInfoTab.vue'
import CaseMetricsTab from '../../../src/renderer/src/components/CaseMetricsTab.vue'
import TagManagementDialog from '../../../src/renderer/src/components/TagManagementDialog.vue'
import GeneListEditorDialog from '../../../src/renderer/src/components/case-data-info/GeneListEditorDialog.vue'
import { AppStateKey, createAppState } from '../../../src/renderer/src/composables/useAppState'
import { refusalOf } from '../helpers/guarded-save'
import { createMockApi, type MockApi } from '../../utils/mock-api'
import { createQueryPinia, queryPlugins } from '../helpers/with-queries'
import { untilRead } from '../helpers/read-pause'

const vuetify = createVuetify({ components, directives })
const NO_VALUE = { numeric_value: null, text_value: null, date_value: null }
const busy = { code: 'DATABASE', message: 'SQLITE_BUSY', userMessage: 'The database is busy.' }

describe('failed saves are shown', () => {
  let api: MockApi
  let wrapper: VueWrapper
  const showSnack = vi.fn()

  beforeEach(() => {
    showSnack.mockClear()
    api = createMockApi()
    window.api = api as unknown as typeof window.api
  })

  afterEach(() => {
    wrapper.unmount()
    document.body.innerHTML = ''
  })

  async function open(component: Component, props: Record<string, unknown> = {}): Promise<void> {
    wrapper = mount(component, {
      props,
      global: {
        plugins: [vuetify, ...queryPlugins(createQueryPinia())],
        provide: { [AppStateKey as symbol]: { ...createAppState(), showSnack } }
      },
      attachTo: document.body
    })
    await flushPromises()
  }

  const button = (label: string) =>
    [...document.body.querySelectorAll('button')].findLast(
      (el) => el.textContent?.trim() === label || el.getAttribute('aria-label') === label
    )!

  async function click(label: string): Promise<void> {
    button(label).click()
    await flushPromises()
  }

  /** The input or textarea of the last field with this label. */
  const field = (label: string) =>
    [...document.body.querySelectorAll('.v-field')]
      .findLast((el) => el.querySelector('label')?.textContent?.includes(label))!
      .querySelector<HTMLInputElement>('input, textarea:not([aria-hidden])')!

  async function type(label: string, value: string): Promise<void> {
    const input = field(label)
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
  }

  const expectSnack = (action: string) =>
    expect(showSnack).toHaveBeenLastCalledWith(
      `Could not ${action}: The database is busy.`,
      'error'
    )

  it('comment', async () => {
    api.caseComments.list = vi.fn(async () => [
      { id: 4, case_id: 1, category: 'Treatment', content: 'old', created_at: 0, updated_at: null }
    ])
    api.caseComments.create = vi.fn(async () => busy)
    api.caseComments.delete = vi.fn(async () => busy)
    await open(CaseCommentsTab, { caseId: 1 })

    await type('Add a comment', 'Long clinical note')
    await click('Add Comment')
    expectSnack('save the comment')
    expect(field('Add a comment').value).toBe('Long clinical note')

    await click('Delete comment')
    expectSnack('delete the comment')
  })

  it('metric', async () => {
    api.caseMetrics.listDefinitions = vi.fn(async () => [])
    api.caseMetrics.listForCase = vi.fn(async () => [])
    api.caseMetrics.createDefinition = vi.fn(async () => busy)
    await open(CaseMetricsTab, { caseId: 1 })
    const vm = wrapper.vm as unknown as { showCreateDialog: boolean }
    vm.showCreateDialog = true
    await flushPromises()

    await type('Metric Name', 'Ferritin')
    await click('Create')
    expectSnack('create the metric')
    expect(field('Metric Name').value).toBe('Ferritin')
  })

  it('metric: no save while the value on screen is unusable', async () => {
    const definition = {
      id: 3,
      name: 'Height',
      category: 'Body',
      value_type: 'numeric',
      unit: 'cm'
    }
    api.caseMetrics.listDefinitions = vi.fn(async () => [definition])
    api.caseMetrics.listForCase = vi.fn(async () => [])
    await open(CaseMetricsTab, { caseId: 1 })
    const vm = wrapper.vm as unknown as { selectedDefinition: unknown }
    vm.selectedDefinition = definition
    await flushPromises()

    await type('Value (cm)', '1')
    field('Value (cm)').dispatchEvent(new Event('blur'))
    await type('Value (cm)', '1,750')
    expect(button('Save').disabled).toBe(true)
    await type('Value (cm)', '1750')
    expect(button('Save').disabled).toBe(false)
  })

  const conflict = () => document.body.querySelector('[data-testid="comment-conflict"]')

  it('metric: asks before it replaces a value that somebody else stored meanwhile', async () => {
    const definition = {
      id: 3,
      name: 'Height',
      category: 'Body',
      value_type: 'numeric',
      unit: 'cm'
    }
    api.caseMetrics.listDefinitions = vi.fn(async () => [definition])
    api.caseMetrics.listForCase = vi.fn(async () => [])
    let stored: object | null = null
    api.caseMetrics.upsert = vi.fn(
      async (_case, _metric, value, expected) =>
        refusalOf(expected, { ...NO_VALUE, ...stored }, value) ?? {}
    )
    await open(CaseMetricsTab, { caseId: 1 })
    ;(wrapper.vm as unknown as { selectedDefinition: unknown }).selectedDefinition = definition
    await flushPromises()
    await type('Value (cm)', '175')
    const theirs = { metric_id: 3, name: 'Height', metric_category: 'Body' }
    stored = { numeric_value: 160 }
    api.caseMetrics.listForCase = vi.fn(async () => [{ ...theirs, numeric_value: 160 }])
    await click('Save')
    expect(field('Value (cm)').value).toBe('175')
    expect(conflict()?.textContent).toContain('160')

    await untilRead()
    await click('Replace with my value')
    expect(api.caseMetrics.upsert).toHaveBeenCalledWith(
      1,
      3,
      { numeric_value: 175 },
      { numeric_value: [160, null], text_value: [null], date_value: [null] }
    )
    expect(conflict()).toBeNull()
  })

  it('comment: asks before it replaces a text that somebody else stored meanwhile', async () => {
    let content = 'old'
    api.caseComments.list = vi.fn(async () => [
      { id: 4, case_id: 1, category: 'Treatment', content, created_at: 0, updated_at: null }
    ])
    api.caseComments.update = vi.fn(async (_id, text, expected) => {
      const refusal = refusalOf(expected, { content }, { content: text })
      if (refusal === null) content = text
      return refusal ?? {}
    })
    await open(CaseCommentsTab, { caseId: 1 })
    await click('Edit comment')
    const editor = () =>
      [...document.body.querySelectorAll('textarea:not([aria-hidden])')].at(
        -1
      ) as HTMLTextAreaElement
    editor().value = 'mine'
    editor().dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    content = 'theirs'
    await click('Save')
    expect(content).toBe('theirs')
    expect(editor().value).toBe('mine')
    expect(conflict()?.textContent).toContain('theirs')

    await untilRead()
    await click('Replace with my text')
    expect(content).toBe('mine')
    expect(conflict()).toBeNull()
  })

  it('comment: one that somebody else deleted stays with the typed text', async () => {
    let rows = [
      { id: 4, case_id: 1, category: 'Treatment', content: 'old', created_at: 0, updated_at: null }
    ]
    api.caseComments.list = vi.fn(async () => rows)
    api.caseComments.create = vi.fn(async () => ({}))
    api.caseComments.update = vi.fn(async (_id, _text, expected) => refusalOf(expected, null))
    await open(CaseCommentsTab, { caseId: 1 })
    await click('Edit comment')
    const editor = [...document.body.querySelectorAll('textarea:not([aria-hidden])')].at(
      -1
    ) as HTMLTextAreaElement
    editor.value = 'mine'
    editor.dispatchEvent(new Event('input', { bubbles: true }))
    rows = []
    await click('Save')
    await untilRead()
    await click('Replace with my text')
    expect(api.caseComments.create).toHaveBeenCalledWith(1, 'Treatment', 'mine')
  })

  it('data info and external ID', async () => {
    api.caseMetadata.getDataInfo = vi.fn(async () => null)
    api.caseMetadata.listExternalIds = vi.fn(async () => [])
    api.caseMetadata.distinctPlatforms = vi.fn(async () => [])
    api.caseMetadata.distinctExternalIdTypes = vi.fn(async () => [])
    api.geneLists.list = vi.fn(async () => [])
    api.regionFiles.list = vi.fn(async () => [])
    api.caseMetadata.upsertDataInfo = vi.fn(async () => busy)
    api.caseMetadata.upsertExternalId = vi.fn(async () => busy)
    await open(CaseDataInfoTab, { caseId: 1 })

    await type('Quality filter', 'PASS only')
    field('Quality filter').dispatchEvent(new Event('blur'))
    await flushPromises()
    expectSnack('save the data info')
    expect(field('Quality filter').value).toBe('PASS only')

    const vm = wrapper.findComponent({ name: 'ExternalIdsEditor' }).vm as unknown as {
      newIdType: string
    }
    vm.newIdType = 'MRN'
    await type('Value', 'S-12345')
    await click('Add')
    expectSnack('add the external ID')
    expect(field('Value').value).toBe('S-12345')
  })

  it('tag', async () => {
    api.tags.list = vi.fn(async () => [{ id: 3, name: 'Follow up', color: '#123456' }])
    api.tags.create = vi.fn(async () => busy)
    api.tags.delete = vi.fn(async () => busy)
    api.tags.getUsageCount = vi.fn(async () => 0)
    await open(TagManagementDialog)
    ;(wrapper.vm as unknown as { show: () => void }).show()
    await flushPromises()

    await click('Add Tag')
    await type('Tag Name', 'Urgent')
    await click('Save')
    expectSnack('save the tag')
    expect(field('Tag Name').value).toBe('Urgent')

    await click('Delete tag Follow up')
    await click('Delete')
    expectSnack('delete the tag "Follow up"')
  })

  it('a tag that somebody else changed: saving again replaces what is shown by then', async () => {
    let stored = { id: 3, name: 'Follow up', color: '#123456' }
    api.tags.list = vi.fn(async () => [stored])
    api.tags.update = vi.fn(async (_id, updates, expected) => {
      const refusal = refusalOf(expected, stored, updates)
      if (refusal === null) stored = { ...stored, ...updates }
      return refusal ?? stored
    })
    await open(TagManagementDialog)
    ;(wrapper.vm as unknown as { show: () => void }).show()
    await flushPromises()
    await click('Edit tag Follow up')
    await type('Tag Name', 'Ours')
    stored = { id: 3, name: 'Theirs', color: '#abcdef' }

    await click('Save')
    expect(showSnack).toHaveBeenLastCalledWith(
      'Could not save the tag: The stored name changed meanwhile, so yours was not saved.',
      'error'
    )
    expect(stored.name).toBe('Theirs')
    expect(document.body.textContent).toContain('Edit "Theirs"')
    expect(field('Tag Name').value).toBe('Ours')

    await click('Save')
    // Their color stays: nobody entered another one here.
    expect(stored).toEqual({ id: 3, name: 'Ours', color: '#abcdef' })
  })

  describe('gene list', () => {
    const error = () => document.body.querySelector('[data-testid="gene-list-error"]')?.textContent

    async function edit(editGeneListId: number | null): Promise<void> {
      await open(GeneListEditorDialog, {
        modelValue: false,
        geneLists: [{ id: 9, name: 'Stored', gene_count: 2 }],
        editGeneListId
      })
      await wrapper.setProps({ modelValue: true })
      await flushPromises()
    }

    it('keeps the dialog open and creates only one list when saving is tried again', async () => {
      api.panels.validateSymbols.mockResolvedValue([])
      api.geneLists.create = vi.fn(async () => ({ id: 12, name: 'New' }))
      api.geneLists.setGenes = vi.fn(async () => busy)
      await edit(null)
      await type('List name', 'New')
      await type('Genes (one', 'BRCA1')
      await click('Save')
      expect(error()).toContain('The gene list was not saved: The database is busy.')
      expect(wrapper.emitted('update:modelValue')).toBeUndefined()

      api.geneLists.setGenes = vi.fn(async () => undefined)
      await click('Save')
      expect(api.geneLists.create).toHaveBeenCalledOnce()
      expect(api.geneLists.setGenes).toHaveBeenCalledWith(12, ['BRCA1'], { genes: [[]] })
      expect(wrapper.emitted('update:modelValue')).toEqual([[false]])
    })

    it('cannot be saved while its stored genes are unknown', async () => {
      api.geneLists.getGenes = vi.fn(async () => busy)
      await edit(9)
      expect(error()).toContain('The genes could not be loaded')
      expect(button('Save').disabled).toBe(true)
    })
  })
})
