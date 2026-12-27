/**
 * Escape and the Close button of a dialog take its forms along: not while one of
 * them is saving, and not without asking when something was entered.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { Component } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import CaseMetadataModal from '../../../src/renderer/src/components/CaseMetadataModal.vue'
import DatabaseOverviewDialog from '../../../src/renderer/src/components/DatabaseOverviewDialog.vue'
import PresetSaveDialog from '../../../src/renderer/src/components/PresetSaveDialog.vue'
import TagManagementDialog from '../../../src/renderer/src/components/TagManagementDialog.vue'
import AnalysisGroupsDialog from '../../../src/renderer/src/components/analysis-groups/AnalysisGroupsDialog.vue'
import GeneListEditorDialog from '../../../src/renderer/src/components/case-data-info/GeneListEditorDialog.vue'
import PanelEditorDialog from '../../../src/renderer/src/components/panels/PanelEditorDialog.vue'
import { createMockApi, type MockApi } from '../../utils/mock-api'
import { createQueryPinia, queryPlugins } from '../helpers/with-queries'

const vuetify = createVuetify({ components, directives })
const never = (): Promise<never> => new Promise(() => undefined)
const group = { id: 1, name: 'G', description: null, member_count: 0 }

const button = (label: string): HTMLElement => {
  const found = [...document.querySelectorAll<HTMLElement>('button')]
    .filter((el) => el.getAttribute('aria-label') === label || el.textContent?.trim() === label)
    .at(-1)
  if (!found) throw new Error(`no button '${label}'`)
  return found
}
const field = (label: string): HTMLInputElement | null => {
  const found = [...document.querySelectorAll('label')].find(
    (el) => el.textContent?.trim() === label && el.htmlFor !== ''
  )
  return found ? (document.getElementById(found.htmlFor) as HTMLInputElement) : null
}
async function click(label: string): Promise<void> {
  button(label).click()
  await flushPromises()
}

interface Dialog {
  component: Component
  props?: Record<string, unknown>
  /** Opens the form. */
  open?: (wrapper: VueWrapper) => unknown
  field: string
  save: string
  /** Leaves the save without an answer. */
  hang: (api: MockApi) => unknown
  /** Escape never closes these. */
  isPersistent?: boolean
  hasNoCloseButton?: boolean
}
const show = (wrapper: VueWrapper): void => (wrapper.vm as unknown as { show: () => void }).show()

const DIALOGS: Record<string, Dialog> = {
  family: {
    component: AnalysisGroupsDialog,
    open: async () => {
      await click('Manage families')
      await click('Edit Trio')
    },
    field: 'Group name',
    save: 'Save',
    hang: (api) => api.analysisGroups.update.mockImplementation(never)
  },
  'case comment': {
    component: CaseMetadataModal,
    props: { caseId: 1, caseName: 'A', variantCount: 1, createdAt: 0 },
    open: async (wrapper) => {
      ;(wrapper.vm as unknown as { activeTab: string }).activeTab = 'comments'
      show(wrapper)
      await flushPromises()
    },
    field: 'Add a comment...',
    save: 'Add Comment',
    hang: (api) => api.caseComments.create.mockImplementation(never)
  },
  'group of the overview': {
    component: DatabaseOverviewDialog,
    open: async (wrapper) => {
      show(wrapper)
      await flushPromises()
      await click('Edit cohort')
    },
    field: 'Group Name',
    save: 'Save',
    hang: (api) => (api.caseMetadata.updateCohort = vi.fn(never) as never)
  },
  tag: {
    component: TagManagementDialog,
    open: async (wrapper) => {
      show(wrapper)
      await flushPromises()
      await click('Add Tag')
    },
    field: 'Tag Name',
    save: 'Save',
    hang: (api) => api.tags.create.mockImplementation(never)
  },
  'gene list': {
    component: GeneListEditorDialog,
    props: { modelValue: true, geneLists: [], editGeneListId: null },
    field: 'List name',
    save: 'Save',
    hang: (api) => api.geneLists.create.mockImplementation(never),
    isPersistent: true
  },
  'gene panel': {
    component: PanelEditorDialog,
    props: { modelValue: true, editPanelId: null },
    open: (wrapper) => {
      ;(wrapper.vm as unknown as { validationResults: unknown }).validationResults = [
        { input: 'BRCA1', status: 'approved', symbol: 'BRCA1', hgncId: 'HGNC:1' }
      ]
    },
    field: 'Panel Name',
    save: 'Save',
    hang: (api) => api.panels.create.mockImplementation(never),
    isPersistent: true
  },
  'filter preset': {
    component: PresetSaveDialog,
    props: { modelValue: true, saving: false },
    field: 'Preset name',
    save: 'Save',
    hang: () => undefined,
    hasNoCloseButton: true
  }
}

describe('closing a dialog with a form', () => {
  let api: MockApi
  let wrapper: VueWrapper
  const confirm = vi.fn()

  beforeEach(() => {
    api = createMockApi()
    window.api = api as unknown as typeof window.api
    api.cases.list.mockResolvedValue([] as never)
    api.analysisGroups.list.mockResolvedValue([
      { id: 5, name: 'Trio', group_type: 'family' }
    ] as never)
    api.analysisGroups.get.mockResolvedValue({
      id: 5,
      name: 'Trio',
      group_type: 'family',
      members: []
    } as never)
    api.database.getOverview = vi.fn().mockResolvedValue({
      summary: {
        total_cases: 1,
        total_variants: 1,
        unique_variants: 1,
        genes_with_variants: 1,
        starred_variants: 0,
        acmg_counts: {}
      },
      cohortGroups: [group],
      tags: [],
      topPhenotypes: []
    } as never)
    api.caseMetadata.listCohorts.mockResolvedValue([group] as never)
    confirm.mockReset()
    vi.stubGlobal('confirm', confirm)
  })
  afterEach(() => {
    wrapper.unmount()
    document.body.innerHTML = ''
    vi.unstubAllGlobals()
  })

  async function open(dialog: Dialog): Promise<void> {
    wrapper = mount(dialog.component, {
      props: {
        ...dialog.props,
        ...(dialog.props?.modelValue === true
          ? { 'onUpdate:modelValue': (modelValue: boolean) => wrapper.setProps({ modelValue }) }
          : {})
      },
      global: { plugins: [vuetify, ...queryPlugins(createQueryPinia())] },
      attachTo: document.body
    })
    await flushPromises()
    await dialog.open?.(wrapper)
    await flushPromises()
  }
  async function type(dialog: Dialog): Promise<void> {
    const input = field(dialog.field)!
    input.value = 'typed'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
  }
  const isOpen = (): boolean =>
    wrapper.findAllComponents({ name: 'VDialog' })[0].props('modelValue') === true
  const ways = (dialog: Dialog): Array<() => Promise<void>> => [
    ...(dialog.isPersistent === true
      ? []
      : [
          async () => {
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
            await flushPromises()
          }
        ]),
    ...(dialog.hasNoCloseButton === true ? [] : [() => click('Close')])
  ]

  it.each(Object.entries(DIALOGS))('%s: asks before it drops what was typed', async (_name, d) => {
    for (const close of ways(d)) {
      await open(d)
      await type(d)
      confirm.mockReset().mockReturnValue(false)
      await close()
      expect(confirm).toHaveBeenCalledOnce()
      expect(isOpen()).toBe(true)
      expect(field(d.field)?.value).toBe('typed')

      confirm.mockReturnValue(true)
      await close()
      expect(isOpen()).toBe(false)
      wrapper.unmount()
    }
  })

  it.each(Object.entries(DIALOGS))('%s: stays while it is saving', async (_name, d) => {
    d.hang(api)
    await open(d)
    await type(d)
    await click(d.save)
    if (d.component === PresetSaveDialog) await wrapper.setProps({ saving: true })
    for (const close of ways(d)) await close()
    expect(confirm).not.toHaveBeenCalled()
    expect(isOpen()).toBe(true)
    expect(field(d.field)?.value).toBe('typed')
  })

  it.each(Object.entries(DIALOGS))('%s: closes at once when nothing was typed', async (name, d) => {
    if (name === 'gene panel') d = { ...d, open: undefined }
    for (const close of ways(d)) {
      await open(d)
      await close()
      expect(confirm).not.toHaveBeenCalled()
      expect(isOpen()).toBe(false)
      wrapper.unmount()
    }
  })
})
