/**
 * A flow begun in one database waits for an answer, and another database is shown
 * meanwhile: the preload answers with an error (src/preload/database-switch-gate.ts).
 * A flow that otherwise goes on after an error, or cleans up, must not write any more:
 * it would do so in the other database, to whatever has the same id there.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { ref } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import CaseDataInfoTab from '@renderer/components/CaseDataInfoTab.vue'
import CaseFilterSnapshotControls from '@renderer/components/CaseFilterSnapshotControls.vue'
import AnalysisGroupEditor from '@renderer/components/analysis-groups/AnalysisGroupEditor.vue'
import GeneListEditorDialog from '@renderer/components/case-data-info/GeneListEditorDialog.vue'
import PanelEditorDialog from '@renderer/components/panels/PanelEditorDialog.vue'
import { _resetPanelManagerState } from '@renderer/composables/usePanelManager'
import { useDatabaseStore } from '@renderer/stores/databaseStore'
import { DATABASE_CONFIG } from '../../src/shared/config'
import { createFilterState } from '../../src/shared/filters/filterDefaults'
import { createMockApi, type MockApi } from '../utils/mock-api'
import { createQueryPinia, queryPlugins } from './helpers/with-queries'

type Vm = Record<string, unknown> & Record<string, (arg?: unknown) => Promise<void>>

let api: MockApi
let wrapper: VueWrapper
/** What was sent after the switch, except reads. */
let writes: string[]
let isSwitched: boolean

/** From here on every call goes to the other database. */
const lateAnswer = async (): Promise<never> => {
  isSwitched = true
  throw new Error(DATABASE_CONFIG.MESSAGES.OTHER_SHOWN)
}
const write = <T>(name: string, answer?: T) =>
  vi.fn(async () => {
    if (isSwitched) writes.push(name)
    return answer
  })

beforeEach(() => {
  writes = []
  isSwitched = false
  api = createMockApi()
  Object.assign(api.panels, {
    list: vi.fn(async () => []),
    create: write('panels.create', { id: 9 }),
    setGenes: write('panels.setGenes'),
    update: write('panels.update'),
    delete: write('panels.delete')
  })
  Object.assign(api.geneLists, {
    list: vi.fn(async () => []),
    create: write('geneLists.create', { id: 9 }),
    setGenes: write('geneLists.setGenes')
  })
  Object.assign(api.analysisGroups, {
    list: vi.fn(async () => []),
    create: write('analysisGroups.create', { id: 9 }),
    addMember: write('analysisGroups.addMember'),
    delete: write('analysisGroups.delete')
  })
  Object.assign(api.caseMetadata, {
    listExternalIds: vi.fn(async () => []),
    upsertExternalId: write('caseMetadata.upsertExternalId'),
    getDataInfo: vi.fn(async () => ({ gene_list_id: null, platform: 'Exome' })),
    distinctPlatforms: vi.fn(async () => []),
    distinctExternalIdTypes: vi.fn(async () => []),
    upsertDataInfo: write('caseMetadata.upsertDataInfo')
  })
  api.cases.list = vi.fn(async () => [{ id: 1, name: 'A', variant_count: 5 }]) as never
  window.api = api as unknown as typeof window.api
})
afterEach(() => {
  if (wrapper.exists()) wrapper.unmount()
  _resetPanelManagerState()
  document.body.innerHTML = ''
})

async function show(component: unknown, props: object, provide: object = {}): Promise<Vm> {
  wrapper = mount(component as typeof PanelEditorDialog, {
    props: props as never,
    global: {
      plugins: [createVuetify({ components, directives }), ...queryPlugins(createQueryPinia())],
      provide: provide as never
    },
    attachTo: document.body
  }) as unknown as VueWrapper
  await flushPromises()
  return wrapper.vm as unknown as Vm
}

async function savePanel(): Promise<void> {
  const vm = await show(PanelEditorDialog, { modelValue: true, editPanelId: null })
  vm.panelName = 'New' as never
  vm.validationResults = [
    { input: 'BRCA1', status: 'approved', symbol: 'BRCA1', hgncId: 'HGNC:1' }
  ] as never
  await flushPromises()
  await vm.save()
}

async function saveSnapshot(): Promise<void> {
  const drawer = {
    caseId: ref(1),
    filters: ref(createFilterState()),
    selectedImpactPresets: ref([]),
    dslInput: ref('SCN1A'),
    hasActiveFilters: ref(false)
  }
  const vm = await show(CaseFilterSnapshotControls, {}, { filterDrawerState: drawer })
  await vm.handleSaveSnapshot()
}

it.each([
  [
    'a panel, waiting for the list of panels',
    () => {
      const create = api.panels.create as ReturnType<typeof vi.fn>
      api.panels.list = vi.fn(async () =>
        create.mock.calls.length > 0 ? lateAnswer() : []
      ) as never
    },
    savePanel
  ],
  [
    'a panel, waiting for its genes to be stored',
    () => (api.panels.update = vi.fn(lateAnswer) as never),
    savePanel
  ],
  [
    'a gene list, waiting for the check of its genes',
    () => (api.panels.validateSymbols = vi.fn(lateAnswer) as never),
    async () => {
      const props = { modelValue: true, geneLists: [], editGeneListId: null }
      const vm = await show(GeneListEditorDialog, props)
      vm.geneListName = 'New' as never
      vm.geneListGenesText = 'BRCA1' as never
      await vm.saveGeneList()
    }
  ],
  [
    'a family, waiting for its members to be stored',
    () => (api.analysisGroups.update = vi.fn(lateAnswer) as never),
    async () => {
      const member = { role: 'proband', affectedStatus: 'affected', individualId: null }
      const members = [{ caseId: 1, ...member }]
      const vm = await show(AnalysisGroupEditor, {
        initial: { id: null, name: 'New', groupType: 'family', members },
        original: null,
        cases: [{ id: 1, name: 'A' }]
      })
      await vm.save()
    }
  ],
  [
    'the case state, waiting for the case',
    () => (api.cases.list = vi.fn(lateAnswer) as never),
    saveSnapshot
  ],
  [
    'the case state, waiting for the HPO data',
    () => (api.hpoData.status = vi.fn(lateAnswer) as never),
    saveSnapshot
  ],
  [
    'the gene list chosen for a case, waiting for its data',
    () => undefined,
    async () => {
      const vm = await show(CaseDataInfoTab, { caseId: 1 })
      vm.openGeneListEditor()
      const readAgain = api.caseMetadata.getDataInfo as ReturnType<typeof vi.fn>
      readAgain.mockImplementationOnce(async () => {
        wrapper.unmount()
        useDatabaseStore().revision += 2
        return lateAnswer()
      })
      await vm.onGeneListSaved({ listId: 7 })
    }
  ]
])('does not go on saving %s', async (_what, answerLate, save) => {
  answerLate()
  await save()
  await flushPromises()
  expect(isSwitched).toBe(true)
  expect(writes).toEqual([])
})
