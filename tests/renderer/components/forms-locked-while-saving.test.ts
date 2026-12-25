/**
 * These forms close or empty themselves after a save. Until it has ended they
 * take no input, which would be lost without a word, and send no second save.
 * A save that the server never answers ends as well, and what was typed stays.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { Component } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import CaseCommentsTab from '../../../src/renderer/src/components/CaseCommentsTab.vue'
import CaseMetricsTab from '../../../src/renderer/src/components/CaseMetricsTab.vue'
import PresetSaveDialog from '../../../src/renderer/src/components/PresetSaveDialog.vue'
import TagManagementDialog from '../../../src/renderer/src/components/TagManagementDialog.vue'
import AnalysisGroupEditor from '../../../src/renderer/src/components/analysis-groups/AnalysisGroupEditor.vue'
import ExternalIdsEditor from '../../../src/renderer/src/components/case-data-info/ExternalIdsEditor.vue'
import GeneListEditorDialog from '../../../src/renderer/src/components/case-data-info/GeneListEditorDialog.vue'
import OverviewCohortSection from '../../../src/renderer/src/components/database-overview/OverviewCohortSection.vue'
import OverviewTagsSection from '../../../src/renderer/src/components/database-overview/OverviewTagsSection.vue'
import PanelEditorDialog from '../../../src/renderer/src/components/panels/PanelEditorDialog.vue'
import { formRequestLimit } from '../../../src/web/client/form-requests'
import { createMockApi, type MockApi } from '../../utils/mock-api'
import { createQueryPinia, queryPlugins } from '../helpers/with-queries'

const vuetify = createVuetify({ components, directives })
type Vm = Record<string, unknown> & Record<string, (...args: unknown[]) => unknown>
const pending = () => vi.fn(() => new Promise<never>(() => undefined))
const addId = pending()
const definition = { id: 1, name: 'Depth', value_type: 'text', unit: null, category: 'QC' }
const tag = { id: 1, name: 'T', color: '#112233', usageCount: 0, usage_count: 0 }
const group = { id: 1, name: 'G', description: null, case_count: 0 }

interface Form {
  component: Component
  props: Record<string, unknown>
  /** Fills the form in. */
  fill: (vm: Vm) => unknown
  save: string
  label: string
  /** The request that is on its way. */
  sent: (api: MockApi) => unknown
}
const FORMS: Record<string, Form> = {
  'case comment': {
    component: CaseCommentsTab,
    props: { caseId: 1 },
    fill: (vm) => (vm.newContent = 'a' as never),
    save: 'handleCreate',
    label: 'Add a comment...',
    sent: (api) => (api.caseComments.create = pending() as never)
  },
  'case metric': {
    component: CaseMetricsTab,
    props: { caseId: 1 },
    fill: (vm) => {
      vm.selectedDefinition = definition as never
      vm.textInput = 'a' as never
    },
    save: 'handleSave',
    label: 'Value',
    sent: (api) => (api.caseMetrics.upsert = pending() as never)
  },
  'metric definition': {
    component: CaseMetricsTab,
    props: { caseId: 1 },
    fill: (vm) => {
      vm.showCreateDialog = true as never
      vm.customName = 'a' as never
    },
    save: 'handleCreateDefinition',
    label: 'Metric Name',
    sent: (api) => (api.caseMetrics.createDefinition = pending() as never)
  },
  tag: {
    component: TagManagementDialog,
    props: { modelValue: true },
    fill: (vm) => {
      vm.startAddTag()
      vm.editForm = { name: 'a', color: '#112233' } as never
    },
    save: 'saveEdit',
    label: 'Tag Name',
    sent: (api) => (api.tags.create = pending() as never)
  },
  'tag of the overview': {
    component: OverviewTagsSection,
    props: { tags: [tag] },
    fill: (vm) => {
      vm.startEditTag(tag)
      ;(vm.tagEditForm as unknown as { name: string }).name = 'a'
    },
    save: 'saveTagEdit',
    label: 'Tag Name',
    sent: (api) => (api.tags.update = pending() as never)
  },
  'case group of the overview': {
    component: OverviewCohortSection,
    props: { cohortGroups: [group] },
    fill: (vm) => {
      vm.startEditCohort(group)
      ;(vm.cohortEditForm as unknown as { name: string }).name = 'a'
    },
    save: 'saveCohortEdit',
    label: 'Group Name',
    sent: (api) => (api.caseMetadata.updateCohort = pending() as never)
  },
  family: {
    component: AnalysisGroupEditor,
    props: {
      initial: {
        id: null,
        name: 'F',
        groupType: 'family',
        members: [{ caseId: 1, role: 'proband', affectedStatus: 'affected', individualId: null }]
      },
      original: null,
      cases: [{ id: 1, name: 'A' }]
    },
    fill: () => undefined,
    save: 'save',
    label: 'Group name',
    sent: (api) => (api.analysisGroups.create = pending() as never)
  },
  'external ID': {
    component: ExternalIdsEditor,
    props: { externalIds: [], idTypeSuggestions: [], add: addId },
    fill: async (vm) => {
      vm.newIdType = 'MRN' as never
      await flushPromises()
      vm.newIdValue = 'a' as never
    },
    save: 'handleAdd',
    label: 'Value',
    sent: () => addId
  },
  'gene list': {
    component: GeneListEditorDialog,
    props: { modelValue: true, geneLists: [], editGeneListId: null },
    fill: (vm) => {
      vm.geneListName = 'a' as never
    },
    save: 'saveGeneList',
    label: 'List name',
    sent: (api) => (api.geneLists.create = pending() as never)
  },
  'gene panel': {
    component: PanelEditorDialog,
    props: { modelValue: true, editPanelId: null },
    fill: (vm) => {
      vm.panelName = 'a' as never
      vm.validationResults = [
        { input: 'BRCA1', status: 'approved', symbol: 'BRCA1', hgncId: 'HGNC:1' }
      ] as never
    },
    save: 'save',
    label: 'Panel Name',
    sent: (api) => (api.panels.create = pending() as never)
  }
}

const field = (label: string): HTMLInputElement | HTMLTextAreaElement => {
  const found = [...document.querySelectorAll('label')].find(
    (el) => el.textContent?.trim() === label && el.htmlFor !== ''
  )
  const input = found && document.getElementById(found.htmlFor)
  if (!input) throw new Error(`no field '${label}'`)
  return input as HTMLInputElement
}
/** Every request of the API by its name, e.g. "tags.create". */
const requestsOf = (api: MockApi): Map<string, Mock> =>
  new Map(
    Object.entries(api).flatMap(([domain, methods]) =>
      Object.entries(methods as Record<string, Mock>)
        .filter(([, method]) => vi.isMockFunction(method))
        .map(([name, method]) => [`${domain}.${name}`, method] as const)
    )
  )
const isLocked = (label: string): boolean =>
  field(label).readOnly || field(label).closest('[inert]') !== null

describe('forms while their save is on its way', () => {
  let api: MockApi
  beforeEach(() => {
    api = createMockApi()
    window.api = api as unknown as typeof window.api
  })
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it.each(Object.entries(FORMS))('%s: takes no input, sends no second', async (_name, form) => {
    const sent = form.sent(api)
    const wrapper = mount(form.component, {
      props: form.props,
      global: { plugins: [vuetify, ...queryPlugins(createQueryPinia())] },
      attachTo: document.body
    })
    await flushPromises()
    const vm = wrapper.vm as unknown as Vm
    await form.fill(vm)
    await flushPromises()
    expect(isLocked(form.label)).toBe(false)

    void vm[form.save]()
    await flushPromises()
    void vm[form.save]()
    await flushPromises()
    expect(sent).toHaveBeenCalledOnce()
    expect(isLocked(form.label)).toBe(true)
    wrapper.unmount()
  })

  it.each(Object.entries(FORMS))('%s: usable again without an answer', async (_name, form) => {
    let giveUp!: (reason: unknown) => void
    const answer = new Promise<never>((_resolve, reject) => (giveUp = reject))
    const sent = form.sent(api) as Mock
    // The view of the external IDs catches the failure.
    sent.mockImplementation(() => (sent === addId ? answer.catch(() => false) : answer))
    const wrapper = mount(form.component, {
      props: form.props,
      global: { plugins: [vuetify, ...queryPlugins(createQueryPinia())] },
      attachTo: document.body
    })
    await flushPromises()
    const vm = wrapper.vm as unknown as Vm
    await form.fill(vm)
    await flushPromises()
    const typed = field(form.label).value
    for (const spy of requestsOf(api).values()) spy.mockClear()

    void vm[form.save]()
    await flushPromises()
    // The web client gives up whatever the form waits for (`form-requests.ts`).
    for (const [name, spy] of requestsOf(api)) {
      const [domain, method] = name.split('.')
      if (spy.mock.calls.length > 0)
        expect([name, formRequestLimit(domain, method)?.ms]).toEqual([name, expect.any(Number)])
    }
    giveUp(new DOMException('The server did not answer in time.', 'TimeoutError'))
    await flushPromises()
    expect(isLocked(form.label)).toBe(false)
    expect(field(form.label).value).toBe(typed)
    expect(typed).not.toBe('')
    wrapper.unmount()
  })

  it('filter preset, whose view saves it', async () => {
    const wrapper = mount(PresetSaveDialog, {
      props: { modelValue: true, saving: false },
      global: { plugins: [vuetify] },
      attachTo: document.body
    })
    const vm = wrapper.vm as unknown as Vm
    vm.name = 'a' as never
    await flushPromises()
    expect(isLocked('Preset name')).toBe(false)
    vm.save()
    await wrapper.setProps({ saving: true })
    vm.save()
    expect(wrapper.emitted('save')).toHaveLength(1)
    expect(isLocked('Preset name')).toBe(true)
    wrapper.unmount()
  })
})
