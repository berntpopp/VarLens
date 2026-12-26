/**
 * Gene panels, gene lists and families are saved as a whole. Another user who
 * saves the same one meanwhile must not be overwritten unseen: an untouched
 * editor follows, a changed one keeps what was entered and asks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import AnalysisGroupEditor from '@renderer/components/analysis-groups/AnalysisGroupEditor.vue'
import { draftFromGroup, type GroupDraft } from '@renderer/components/analysis-groups/group-draft'
import GeneListEditorDialog from '@renderer/components/case-data-info/GeneListEditorDialog.vue'
import PanelEditorDialog from '@renderer/components/panels/PanelEditorDialog.vue'
import { useRecordDraft } from '@renderer/composables/useRecordDraft'
import { _resetPanelManagerState } from '@renderer/composables/usePanelManager'
import type { CaseChangeEvent } from '../../../src/shared/types/case-events'
import { refusalOf } from '../helpers/guarded-save'
import { createMockApi, type MockApi } from '../../utils/mock-api'
import { createQueryPinia, queryPlugins } from '../helpers/with-queries'

let api: MockApi
let wrapper: VueWrapper
/** Genes, or cases of the family. */
let stored: string[]
let listeners: Set<(event: CaseChangeEvent) => void>

const CASES = ['', 'Index', 'Mother', 'Father'].map((name, id) => ({ id, name }))
const family = () => ({
  id: 5,
  name: 'Trio',
  group_type: 'family',
  members: stored.map((name) => ({
    case_id: CASES.findIndex((c) => c.name === name),
    role: 'other',
    affected_status: 'affected',
    individual_id: null
  }))
})

function show(component: unknown, props: object): VueWrapper {
  return mount(component as typeof PanelEditorDialog, {
    props: props as never,
    global: {
      plugins: [createVuetify({ components, directives }), ...queryPlugins(createQueryPinia())]
    },
    attachTo: document.body
  }) as unknown as VueWrapper
}
async function openDialog(component: unknown, props: object): Promise<void> {
  wrapper = show(component, { modelValue: false, ...props })
  await wrapper.setProps({ modelValue: true } as never)
}
type Vm = Record<string, never> & {
  panelName: string
  geneListGenesText: string
  validationResults: Array<{ symbol: string }>
  draft: GroupDraft
}
const vm = () => wrapper.vm as unknown as Vm

const EDITORS = {
  panel: {
    kind: 'panels',
    first: ['SCN1A'],
    second: ['SCN1A', 'TTN'],
    open: () => openDialog(PanelEditorDialog, { editPanelId: 5 }),
    edit: () => (vm().panelName = 'Mine'),
    entered: () => vm().panelName,
    mine: 'Mine',
    holds: () => vm().validationResults.map((r) => r.symbol),
    enterSecond: () =>
      (vm().validationResults = ['SCN1A', 'TTN'].map((symbol) => ({
        input: symbol,
        status: 'approved',
        symbol,
        hgncId: symbol
      }))),
    writes: () => api.panels.update,
    expected: 1
  },
  'gene list': {
    kind: 'gene-lists',
    first: ['SCN1A'],
    second: ['SCN1A', 'TTN'],
    open: () =>
      openDialog(GeneListEditorDialog, {
        editGeneListId: 5,
        geneLists: [{ id: 5, name: 'L', gene_count: 1 }]
      }),
    edit: () => (vm().geneListGenesText = 'BRCA1'),
    entered: () => vm().geneListGenesText,
    mine: 'BRCA1',
    holds: () => vm().geneListGenesText.split('\n'),
    enterSecond: () => (vm().geneListGenesText = 'TTN, SCN1A'),
    writes: () => api.geneLists.setGenes,
    expected: 2
  },
  family: {
    kind: 'families',
    first: ['Index', 'Mother'],
    second: ['Index', 'Mother', 'Father'],
    open: async () => {
      const original = draftFromGroup(family() as never)
      wrapper = show(AnalysisGroupEditor, { initial: original, original, cases: CASES })
    },
    edit: () => (vm().draft.name = 'Mine'),
    entered: () => vm().draft.name,
    mine: 'Mine',
    holds: () => vm().draft.members.map((m) => CASES[m.caseId!].name),
    enterSecond: () =>
      vm().draft.members.push({
        caseId: 3,
        role: 'other',
        affectedStatus: 'affected',
        individualId: null
      }),
    writes: () => api.analysisGroups.update,
    expected: 2
  }
} as const

const button = (label: string): HTMLElement =>
  [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!
const conflict = () => document.body.querySelector('[data-testid="comment-conflict"]')
const settle = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(1000)
  await flushPromises()
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  ;(window as { __VARLENS_WEB__?: boolean }).__VARLENS_WEB__ = true
  listeners = new Set()
  api = createMockApi()
  api.caseMetadata.onChanged = vi.fn((listener) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  })
  const genes = () => (stored ?? []).map((symbol) => ({ symbol, hgnc_id: symbol }))
  /** `stored` is null once it was deleted. */
  const listed = async () => (stored === null ? [] : [{ id: 5 }])
  const failure = { code: 'UNKNOWN', message: 'not found', userMessage: 'An unexpected error' }
  Object.assign(api.panels, {
    list: vi.fn(async () => []),
    get: vi.fn(async () =>
      stored === null ? null : { id: 5, name: 'P', version: null, description: null }
    ),
    getGenes: vi.fn(async () => genes()),
    validateSymbols: vi.fn(async (symbols: string[]) =>
      symbols.map((symbol) => ({ input: symbol, status: 'approved', symbol, hgncId: symbol }))
    )
  })
  api.geneLists.getGenes = vi.fn(async () => [...(stored ?? [])])
  api.geneLists.list = vi.fn(listed) as never
  api.analysisGroups.get = vi.fn(async () => (stored === null ? failure : family())) as never
  api.analysisGroups.list = vi.fn(listed) as never
  window.api = api as unknown as typeof window.api
})
afterEach(() => {
  wrapper.unmount()
  _resetPanelManagerState()
  document.body.innerHTML = ''
  delete (window as { __VARLENS_WEB__?: boolean }).__VARLENS_WEB__
  vi.useRealTimers()
})

describe.each(Object.entries(EDITORS))(
  'a %s that somebody else saves meanwhile',
  (what, editor) => {
    beforeEach(async () => {
      stored = [...editor.first]
      await editor.open()
      await settle()
      expect(editor.holds()).toEqual(editor.first)
    })
    async function saveElsewhere(id = 5): Promise<void> {
      stored = [...editor.second]
      for (const listener of listeners) {
        listener({ caseId: null, kind: editor.kind, id, elsewhere: true })
      }
      await settle()
    }

    it('is shown at once in an untouched editor', async () => {
      await saveElsewhere()
      expect(editor.holds()).toEqual(editor.second)
      expect(conflict()).toBeNull()
    })

    it('is shown next to what was entered, and replaced only when the user says so', async () => {
      editor.edit()
      await saveElsewhere()
      expect(editor.entered()).toBe(editor.mine)
      expect(conflict()?.textContent).toContain(
        `The stored ${what === 'panel' ? 'gene panel' : what}`
      )
      expect(conflict()?.textContent).toContain(editor.second.at(-1))
      // It would be refused.
      expect((button('Save') as HTMLButtonElement).disabled).toBe(true)

      button('Replace with my value').click()
      await settle()
      expect(editor.writes()).toHaveBeenCalled()
    })

    it('takes the place of what was entered when the user keeps it', async () => {
      editor.edit()
      await saveElsewhere()
      button('Keep the stored value').click()
      await settle()
      expect(editor.holds()).toEqual(editor.second)
      expect(editor.entered()).not.toBe(editor.mine)
      expect(conflict()).toBeNull()
    })

    it.each(['live', 'by its save'])(
      'was deleted, which the form learns %s: it says so and keeps what was entered',
      async (how) => {
        editor.edit()
        await settle()
        stored = null as never
        editor
          .writes()
          .mockResolvedValue(refusalOf({ updated_at: [1] }, null, { updated_at: 2 }) as never)
        button('Save').focus()
        if (how === 'live')
          for (const listener of listeners)
            listener({ caseId: null, kind: editor.kind, id: 5, elsewhere: true })
        else button('Save').click()
        await settle()
        const notice = document.body.querySelector('[data-testid="deleted-notice"]')
        expect(notice?.textContent).toContain(
          `This ${what === 'panel' ? 'gene panel' : what} was deleted meanwhile and can no longer be saved.`
        )
        expect(document.body.textContent).not.toMatch(/unexpected|not found/i)
        expect(editor.entered()).toBe(editor.mine)
        expect(conflict()).toBeNull()
        expect((button('Save') as HTMLButtonElement).disabled).toBe(true)
        expect((button('Cancel') as HTMLButtonElement).disabled).toBe(false)
        expect(document.activeElement).toBe(notice)
      }
    )

    it('takes the focus from Save, which is switched off, but from nothing else', async () => {
      editor.edit()
      await settle()
      button('Save').focus()
      await saveElsewhere()
      expect(document.activeElement).toBe(conflict())

      button('Keep the stored value').click()
      await settle()
      editor.edit()
      stored = [...editor.first]
      const field = document.querySelector<HTMLElement>('.v-field input')!
      field.focus()
      for (const listener of listeners)
        listener({ caseId: null, kind: editor.kind, id: 5, elsewhere: true })
      await settle()
      expect(conflict()).not.toBeNull()
      expect(document.activeElement).toBe(field)
    })

    // As on a desktop that shares its database: nothing is announced there.
    it('is not overwritten when no event told of it', async () => {
      editor.edit()
      await settle()
      stored = [...editor.second]
      editor.writes().mockResolvedValueOnce(refusalOf({ any: ['seen'] }, { any: 'other' }))
      button('Save').click()
      await settle()
      // The database compares with the first record only (`parallel-saves.test.ts`).
      const { genes, members } = editor.writes().mock.lastCall![editor.expected]
      expect(genes ?? members).toHaveLength(1)
      expect((genes ?? members)[0]).toHaveLength(editor.first.length)
      expect(editor.entered()).toBe(editor.mine)
      expect(conflict()).not.toBeNull()

      button('Replace with my value').click()
      await settle()
      const retried = editor.writes().mock.lastCall![editor.expected]
      expect((retried.genes ?? retried.members)[1]).toHaveLength(editor.second.length)
    })

    // The answer to the user's own save was lost.
    it('is no conflict when exactly what was entered is stored', async () => {
      editor.enterSecond()
      await saveElsewhere()
      expect(conflict()).toBeNull()
      button('Save').click()
      await settle()
      expect(conflict()).toBeNull()
      expect(document.body.textContent).not.toContain('changed meanwhile')
    })

    it('another one of its kind changes nothing', async () => {
      editor.edit()
      await saveElsewhere(6)
      expect(conflict()).toBeNull()
    })
  }
)

it('an editor that follows a newer record after the click has not shown it at the click', async () => {
  const answers: Array<(text: string) => void> = []
  let entered = 'old'
  let draft!: ReturnType<typeof useRecordDraft<string>>
  wrapper = show(
    {
      setup() {
        draft = useRecordDraft<string>({
          what: 'list',
          kind: 'gene-lists',
          id: () => 5,
          read: () => new Promise((resolve) => answers.push(resolve)),
          textOf: (text) => text,
          valuesOf: (text) => ({ genes: text }),
          fill: (text) => void (entered = text),
          mine: () => entered,
          entered: () => entered
        })
        return () => null
      }
    },
    {}
  )
  await draft.open('old')
  for (const listener of listeners) {
    listener({ caseId: null, kind: 'gene-lists', id: 5, elsewhere: true })
  }
  await settle()
  const send = vi.fn(async () => undefined)
  const save = draft.save(send)
  answers[0]('new')
  await settle()
  expect(entered).toBe('new')
  await save
  expect(send).toHaveBeenCalledWith({ genes: ['old'] })
})
