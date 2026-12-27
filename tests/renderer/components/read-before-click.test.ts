/**
 * Deleting or replacing a shared record: what another user stored just before
 * the click, or before the question, cannot have been read and stays. What was
 * on screen for a while, and what the user saved, can be deleted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { Component } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import AnalysisGroupsDialog from '@renderer/components/analysis-groups/AnalysisGroupsDialog.vue'
import { saveGroupDraft } from '@renderer/components/analysis-groups/group-draft'
import GeneListEditorDialog from '@renderer/components/case-data-info/GeneListEditorDialog.vue'
import CaseDataInfoTab from '@renderer/components/CaseDataInfoTab.vue'
import OverviewCohortSection from '@renderer/components/database-overview/OverviewCohortSection.vue'
import OverviewTagsSection from '@renderer/components/database-overview/OverviewTagsSection.vue'
import PanelManagerDialog from '@renderer/components/panels/PanelManagerDialog.vue'
import TagManagementDialog from '@renderer/components/TagManagementDialog.vue'
import {
  resetAnalysisGroupsState,
  useAnalysisGroups
} from '@renderer/composables/useAnalysisGroups'
import { AppStateKey, createAppState } from '@renderer/composables/useAppState'
import { _resetPanelManagerState, usePanelManager } from '@renderer/composables/usePanelManager'
import { invalidateServerData } from '@renderer/queries/invalidation'
import type { CaseChangeEvent } from '../../../src/shared/types/case-events'
import type { ExpectedValues } from '../../../src/shared/types/expected-values'
import { createMockApi, type MockApi } from '../../utils/mock-api'
import { refusalOf } from '../helpers/guarded-save'
import { letPass, untilRead } from '../helpers/read-pause'
import { createQueryPinia, queryPlugins } from '../helpers/with-queries'

type Row = Record<string, unknown>
let api: MockApi
let wrapper: VueWrapper
let stored: Row | null
let listeners: Set<(event: CaseChangeEvent) => void>

const list = () => (stored === null ? [] : [{ ...stored }])
const remove = async (_id: number, expected?: ExpectedValues) => {
  const refusal = refusalOf(expected, stored)
  if (refusal === null) stored = null
  return refusal ?? undefined
}
const update = async (_id: number, updates: Row, expected?: ExpectedValues) => {
  const refusal = refusalOf(expected, stored, updates)
  if (refusal === null) stored = { ...stored, ...updates }
  return refusal ?? { ...stored }
}

async function open(component: Component, props: object = {}): Promise<void> {
  wrapper = mount(component, {
    props,
    global: {
      plugins: [createVuetify({ components, directives }), ...queryPlugins(createQueryPinia())],
      provide: { [AppStateKey as symbol]: { ...createAppState(), showSnack: vi.fn() } }
    },
    attachTo: document.body
  })
  await flushPromises()
}
async function click(label: string): Promise<void> {
  const button = [...document.body.querySelectorAll('button')].findLast(
    (el) => (el.getAttribute('aria-label') ?? el.textContent)?.trim() === label
  )
  if (button === undefined) throw new Error(`no button "${label}"`)
  button.click()
  await flushPromises()
}
async function type(label: string, value: string): Promise<void> {
  const input = [...document.body.querySelectorAll('.v-field')]
    .findLast((el) => el.querySelector('label')?.textContent?.includes(label))!
    .querySelector<HTMLInputElement>('input, textarea')!
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await flushPromises()
}

beforeEach(() => {
  listeners = new Set()
  _resetPanelManagerState()
  resetAnalysisGroupsState()
  api = createMockApi()
  ;(window as { __VARLENS_WEB__?: boolean }).__VARLENS_WEB__ = true
  api.caseMetadata.onChanged = vi.fn((listener: (event: CaseChangeEvent) => void) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }) as never
  window.api = api as unknown as typeof window.api
})
afterEach(() => {
  wrapper.unmount()
  document.body.innerHTML = ''
  delete (window as { __VARLENS_WEB__?: boolean }).__VARLENS_WEB__
})

interface Place {
  open: () => Promise<void>
  first: Row
  theirs: Row
  /** What a live update does. */
  show: () => unknown
  own?: () => Promise<unknown>
  act: () => Promise<void>
}
const showProps = (props: () => object) => () => wrapper.setProps(props() as never)
const overviewTags = () => ({ tags: list().map((tag) => ({ ...tag, usage_count: 0 })) })
const overviewGroups = () => ({
  cohortGroups: list().map((group) => ({ ...group, member_count: 0 }))
})
const tag = { id: 3, name: 'first', color: '#111111' }

const PLACES: Record<string, Place> = {
  'a tag in the database overview': {
    first: tag,
    theirs: { name: 'theirs' },
    open: () => open(OverviewTagsSection, overviewTags()),
    show: showProps(overviewTags),
    own: async () => {
      await click('Edit tag')
      await type('Tag Name', 'mine')
      await click('Save')
    },
    act: async () => {
      await click('Delete tag')
      await click('Delete')
    }
  },
  'a tag in its dialog': {
    first: tag,
    theirs: { name: 'theirs' },
    open: async () => {
      await open(TagManagementDialog)
      ;(wrapper.vm as unknown as { show: () => void }).show()
      await flushPromises()
    },
    show: () => invalidateServerData('data-changed'),
    own: async () => {
      await click('Edit tag first')
      await type('Tag Name', 'mine')
      await click('Save')
    },
    act: async () => {
      await click(`Delete tag ${stored!.name as string}`)
      await click('Delete')
    }
  },
  'a cohort group': {
    first: { id: 4, name: 'first', description: null },
    theirs: { description: 'theirs' },
    open: () => open(OverviewCohortSection, overviewGroups()),
    show: showProps(overviewGroups),
    own: async () => {
      await click('Edit cohort')
      await type('Group Name', 'mine')
      await click('Save')
    },
    act: async () => {
      await click('Delete cohort')
      await click('Delete')
    }
  },
  'a gene panel': {
    first: { id: 1, name: 'P', source: 'manual', gene_count: 1, updated_at: 1 },
    theirs: { updated_at: 2 },
    open: () => open(PanelManagerDialog, { modelValue: true }),
    show: () => usePanelManager().loadPanels(),
    own: () => usePanelManager().updatePanel(1, { name: 'mine' } as never),
    act: async () => {
      document.querySelector<HTMLElement>('[aria-label="Delete"]')!.click()
      await flushPromises()
      await click('Delete')
    }
  },
  'a family': {
    first: { id: 5, name: 'Trio', group_type: 'family', description: null, updated_at: 1 },
    theirs: { updated_at: 2 },
    open: async () => {
      await open(AnalysisGroupsDialog)
      document.querySelector<HTMLElement>('[data-testid="analysis-groups-open"]')!.click()
      await flushPromises()
    },
    show: () => useAnalysisGroups().loadGroups(true),
    own: async () => {
      await saveGroupDraft(window.api, { id: 5, name: 'mine', members: [] } as never)
      await useAnalysisGroups().loadGroups(true)
    },
    act: async () => {
      const name = stored!.name as string
      await click(`Delete ${name}`)
      document.querySelector<HTMLElement>('[data-testid="analysis-groups-confirm-delete"]')!.click()
      await flushPromises()
    }
  },
  'a gene list': {
    first: { genes: ['SCN1A'] },
    theirs: { genes: ['SCN1A', 'TTN'] },
    open: async () => {
      await open(GeneListEditorDialog, {
        modelValue: false,
        editGeneListId: 5,
        geneLists: [{ id: 5, name: 'L', gene_count: 1 }]
      })
      await wrapper.setProps({ modelValue: true } as never)
    },
    show: async () => {
      for (const listener of listeners)
        listener({ caseId: null, kind: 'gene-lists', id: 5, elsewhere: true } as never)
      const genes = (stored!.genes as string[]).join('\n')
      await vi.waitFor(() => {
        const text = [...document.querySelectorAll('textarea')].map((area) => area.value)
        expect(text).toContain(genes)
      })
    },
    act: () => click('Delete list')
  },
  'an external ID': {
    first: { id_type: 'MRN', id_value: '1' },
    theirs: { id_value: '2' },
    open: () => open(CaseDataInfoTab, { caseId: 1 }),
    show: () => invalidateServerData('data-changed'),
    own: () =>
      (
        wrapper.vm as unknown as {
          addExternalId: (type: string, value: string, seen: Set<string | null>) => Promise<boolean>
        }
      ).addExternalId('MRN', 'mine', new Set(['1'])),
    act: () => click('Delete MRN')
  }
}

function installApi(): void {
  /** Panels and families are compared by the time of their last change. */
  const updateWhole = async (idOrPanel: number | Row, updates?: Row) => {
    const panel = typeof idOrPanel === 'number' ? {} : idOrPanel
    stored = { ...stored, ...panel, ...updates, updated_at: 7 }
    return { ...stored }
  }
  Object.assign(api.tags, { list: async () => list(), update, delete: remove })
  Object.assign(api.panels, { list: async () => list(), update: updateWhole, delete: remove })
  Object.assign(api.analysisGroups, {
    list: async () => list(),
    update: updateWhole,
    delete: remove
  })
  Object.assign(api.geneLists, {
    list: async () => [],
    getGenes: async () => [...(stored!.genes as string[])],
    delete: remove
  })
  Object.assign(api.caseMetadata, {
    updateCohort: update,
    deleteCohort: remove,
    getDataInfo: async () => null,
    listExternalIds: async () => list(),
    distinctPlatforms: async () => [],
    distinctExternalIdTypes: async () => [],
    upsertExternalId: async (_id: number, _type: string, value: string, e?: ExpectedValues) =>
      update(0, { id_value: value }, e),
    deleteExternalId: async (_id: number, _type: string, e?: ExpectedValues) => remove(0, e)
  })
}

describe.each(Object.entries(PLACES))('deleting %s', (_, place) => {
  beforeEach(async () => {
    stored = { ...place.first }
    installApi()
    await place.open()
    await flushPromises()
    letPass(5000)
  })

  it("spares another user's change of a moment before, not one of 2 seconds before", async () => {
    stored = { ...stored, ...place.theirs }
    await place.show()
    await flushPromises()
    letPass(50)
    await place.act()
    expect(stored).toMatchObject(place.theirs)

    // As the views do after a refusal.
    await place.show()
    await flushPromises()
    letPass(2000)
    await untilRead() // The button beside a notice waits for a real moment.
    await place.act()
    expect(stored).toBeNull()
  })

  it.runIf(place.own !== undefined)('works at once after a save of the same user', async () => {
    await place.own!()
    await flushPromises()
    await place.show()
    await flushPromises()
    expect(stored).not.toMatchObject(place.first)
    await place.act()
    expect(stored).toBeNull()
  })
})

describe('the gene list of a case, chosen in the data info', () => {
  let info: Row
  const select = () =>
    wrapper
      .findAllComponents(components.VSelect)
      .find((s) => String(s.props('label')).includes('Gene list'))!
  const choose = async (id: number): Promise<void> => {
    select().vm.$emit('update:modelValue', id)
    await flushPromises()
  }
  const live = async (id: number): Promise<void> => {
    info = { ...info, gene_list_id: id }
    await wrapper.vm.$.appContext.app.runWithContext(() => invalidateServerData('data-changed'))
    await vi.waitFor(() => expect(select().props('modelValue')).toBe(id))
  }
  beforeEach(async () => {
    stored = null
    installApi()
    info = { platform: null, gene_list_id: 1 }
    Object.assign(api.caseMetadata, {
      getDataInfo: async () => ({ ...info }),
      upsertDataInfo: async (_id: number, updates: Row, expected?: ExpectedValues) => {
        const refusal = refusalOf(expected, info, updates)
        if (refusal === null) info = { ...info, ...updates }
        return refusal ?? { ...info }
      }
    })
    await open(CaseDataInfoTab, { caseId: 1 })
    letPass(5000)
  })

  it("replaces another user's choice only when it could be read", async () => {
    await live(2)
    letPass(50)
    await choose(3)
    expect(info.gene_list_id).toBe(2)
    expect(document.body.textContent).toContain('The stored gene list')
  })

  it('replaces one of 2 seconds before, and the own one at once', async () => {
    await live(2)
    letPass(2000)
    await choose(3)
    expect(info.gene_list_id).toBe(3)
    await choose(4)
    expect(info.gene_list_id).toBe(4)
  })
})
