/**
 * The server stores a new record, but its answer is lost. Saving once more goes on
 * with the stored record: a second one of the same name would stay, one of them empty.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import CaseCommentsTab from '@renderer/components/CaseCommentsTab.vue'
import CaseMetricsTab from '@renderer/components/CaseMetricsTab.vue'
import AnalysisGroupEditor from '@renderer/components/analysis-groups/AnalysisGroupEditor.vue'
import GeneListEditorDialog from '@renderer/components/case-data-info/GeneListEditorDialog.vue'
import PanelEditorDialog from '@renderer/components/panels/PanelEditorDialog.vue'
import { _resetPanelManagerState } from '@renderer/composables/usePanelManager'
import { createMockApi, type MockApi } from '../../utils/mock-api'
import { createQueryPinia, queryPlugins } from '../helpers/with-queries'

interface Row {
  id: number
  name: string
  /** Genes, or members of the family. */
  content: unknown[]
  [key: string]: unknown
}
type Vm = Record<string, unknown> & Record<string, () => Promise<void>>

let api: MockApi
let wrapper: VueWrapper
let rows: Row[]
const NOT_ANSWERED = new DOMException('The server did not answer in time.', 'TimeoutError')

const add = (fields: Partial<Row>): Row => {
  const row = { id: 100 + rows.length, name: '', content: [], created_at: 1, ...fields }
  rows.push(row)
  return row
}
/** Stores the record; the first answer is lost. */
const create = (fieldsOf: (...args: never[]) => Partial<Row>) =>
  vi
    .fn(async (...args: never[]) => add(fieldsOf(...args)))
    .mockImplementationOnce(async (...args: never[]) => {
      add(fieldsOf(...args))
      throw NOT_ANSWERED
    })
const fill = vi.fn(async (id: number, content: unknown[]) => {
  rows.find((row) => row.id === id)!.content = content
})
const listed = async () =>
  rows.map((row) => ({ ...row, gene_count: row.content.length, group_type: 'family' }))
const remove = async (id: number) => void (rows = rows.filter((row) => row.id !== id))

const FORMS = {
  'gene panel': {
    component: PanelEditorDialog,
    props: { modelValue: true, editPanelId: null },
    enter: (vm: Vm) => {
      vm.panelName = 'New' as never
      vm.validationResults = [
        { input: 'BRCA1', status: 'approved', symbol: 'BRCA1', hgncId: 'HGNC:1' }
      ] as never
    },
    save: 'save',
    create: () => api.panels.create
  },
  'gene list': {
    component: GeneListEditorDialog,
    props: { modelValue: true, geneLists: [], editGeneListId: null },
    enter: (vm: Vm) => {
      vm.geneListName = 'New' as never
      vm.geneListGenesText = 'BRCA1' as never
    },
    save: 'saveGeneList',
    create: () => api.geneLists.create
  },
  family: {
    component: AnalysisGroupEditor,
    props: {
      initial: {
        id: null,
        name: 'New',
        groupType: 'family',
        members: [{ caseId: 1, role: 'proband', affectedStatus: 'affected', individualId: null }]
      },
      original: null,
      cases: [{ id: 1, name: 'A' }]
    },
    enter: () => undefined,
    save: 'save',
    create: () => api.analysisGroups.create
  }
}

async function show(component: unknown, props: object, enter: (vm: Vm) => unknown): Promise<Vm> {
  wrapper = mount(component as typeof PanelEditorDialog, {
    props: props as never,
    global: {
      plugins: [createVuetify({ components, directives }), ...queryPlugins(createQueryPinia())]
    },
    attachTo: document.body
  }) as unknown as VueWrapper
  await flushPromises()
  const vm = wrapper.vm as unknown as Vm
  enter(vm)
  await flushPromises()
  return vm
}
async function save(vm: Vm, method: string): Promise<void> {
  await vm[method]().catch(() => undefined)
  await flushPromises()
}

beforeEach(() => {
  rows = []
  add({ name: 'New' }) // An older one, as empty as a new one: not the user's.
  api = createMockApi()
  const named = (params: { name: string }) => ({ name: params.name })
  Object.assign(api.panels, {
    list: vi.fn(listed),
    create: create(named),
    update: vi.fn(async ({ id, genes }: { id: number; genes: unknown[] }) => fill(id, genes)),
    delete: vi.fn(remove),
    validateSymbols: vi.fn(async () => [])
  })
  Object.assign(api.geneLists, {
    list: vi.fn(listed),
    create: create((name: string) => ({ name })),
    setGenes: fill
  })
  Object.assign(api.analysisGroups, {
    list: vi.fn(listed),
    get: vi.fn(async (id: number) => {
      const row = rows.find((one) => one.id === id)!
      return { ...row, group_type: 'family', members: row.content }
    }),
    create: create(named),
    update: vi.fn(async (id: number, { members }: { members: unknown[] }) => fill(id, members)),
    delete: vi.fn(remove)
  })
  Object.assign(api.caseComments, {
    list: vi.fn(async () => [...rows]),
    create: create((_case: number, category: string, content: string) => ({
      category,
      content: content as never
    }))
  })
  window.api = api as unknown as typeof window.api
})
afterEach(() => {
  wrapper.unmount()
  _resetPanelManagerState()
  document.body.innerHTML = ''
})

describe.each(Object.entries(FORMS))('a new %s whose create was not answered', (_what, form) => {
  it('is completed by the next save', async () => {
    const vm = await show(form.component, form.props, form.enter)
    await save(vm, form.save)
    expect(rows.map((row) => row.content.length)).toEqual([0, 0])

    await save(vm, form.save)
    expect(form.create()).toHaveBeenCalledOnce()
    expect(rows.map((row) => row.content.length)).toEqual([0, 1])
  })

  it('is created again when only another user’s one came, which has content', async () => {
    const vm = await show(form.component, form.props, form.enter)
    await save(vm, form.save)
    rows[1].content = ['theirs', 'theirs']

    await save(vm, form.save)
    expect(form.create()).toHaveBeenCalledTimes(2)
    expect(rows.map((row) => row.content.length)).toEqual([0, 2, 1])
  })
})

it('a case comment whose create was not answered is not stored twice, one entered again is', async () => {
  const enter = (vm: Vm): unknown => (vm.newContent = 'Seen today' as never)
  const vm = await show(CaseCommentsTab, { caseId: 1 }, enter)
  await save(vm, 'handleCreate')
  expect(vm.newContent).toBe('Seen today')
  await save(vm, 'handleCreate')
  expect(vm.newContent).toBe('')
  expect(rows.filter((row) => (row.content as unknown) === 'Seen today')).toHaveLength(1)

  enter(vm)
  await save(vm, 'handleCreate')
  expect(rows.filter((row) => (row.content as unknown) === 'Seen today')).toHaveLength(2)
})

it('a metric stored without an answer is no conflict with the same value', async () => {
  const definition = { id: 7, name: 'Depth', value_type: 'text', unit: null, category: 'QC' }
  const metric = { id: 1, metric_id: 7, name: 'Depth', metric_category: 'QC', numeric_value: null }
  api.caseMetrics.listForCase = vi.fn(async () => [{ ...metric, text_value: '30' }]) as never
  const vm = await show(CaseMetricsTab, { caseId: 1 }, (form) => {
    form.selectedDefinition = definition as never
    form.textInput = '30' as never
  })
  const notice = () => document.querySelector('[data-testid="comment-conflict"]')
  expect(notice()).toBeNull()
  vm.textInput = '31' as never
  await flushPromises()
  expect(notice()).not.toBeNull()
})
