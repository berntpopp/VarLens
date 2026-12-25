/**
 * Panel dialogs with the real composables over a mocked `window.api`: a write
 * that failed must stay visible, keep what the user entered and never leave a
 * wrong or empty panel behind unnoticed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import PanelEditorDialog from '@renderer/components/panels/PanelEditorDialog.vue'
import PanelManagerDialog from '@renderer/components/panels/PanelManagerDialog.vue'
import { _resetPanelManagerState } from '@renderer/composables/usePanelManager'
import { ErrorCode } from '../../../../src/shared/types/errors'
import { installCapabilities } from '../../helpers/capabilities'
import { createMockApi } from '../../../utils/mock-api'

const dbError = (userMessage: string) => ({
  code: ErrorCode.DB_ERROR,
  message: 'SQLITE_BUSY',
  userMessage
})
const panel = (id: number, name: string) => ({
  id,
  name,
  description: null,
  version: null,
  source: 'manual',
  source_id: null,
  gene_count: 1,
  created_at: 1,
  updated_at: 1
})
const approved = (symbol: string) => ({
  input: symbol,
  status: 'approved',
  symbol,
  hgncId: `HGNC:${symbol}`
})

interface EditorVm {
  panelName: string
  pasteText: string
  pasteDialogOpen: boolean
  validateAndAddPasted: () => Promise<void>
  save: () => Promise<void>
}

const panelsApi = {
  list: vi.fn(),
  get: vi.fn(),
  getGenes: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  duplicate: vi.fn(),
  validateSymbols: vi.fn()
}
let wrapper: VueWrapper | null = null

function mountDialog(component: typeof PanelEditorDialog | typeof PanelManagerDialog, props = {}) {
  wrapper = mount(component as typeof PanelEditorDialog, {
    props: { modelValue: false, editPanelId: null, ...props },
    global: {
      plugins: [createVuetify({ components, directives })],
      stubs: { HpoDataRow: true }
    },
    attachTo: document.body
  })
  return wrapper
}
const editor = (): EditorVm => (wrapper as VueWrapper).vm as unknown as EditorVm
const body = (): string => document.body.textContent ?? ''
const button = (label: RegExp): HTMLButtonElement =>
  [...document.body.querySelectorAll('button')]
    .filter((b) => label.test(b.getAttribute('aria-label') ?? b.textContent ?? ''))
    .pop() as HTMLButtonElement

async function openNewPanelWith(genes: string): Promise<void> {
  mountDialog(PanelEditorDialog)
  await wrapper?.setProps({ modelValue: true })
  editor().panelName = 'Epilepsy'
  editor().pasteText = genes
  await editor().validateAndAddPasted()
  await flushPromises()
}

beforeEach(() => {
  setActivePinia(createPinia())
  installCapabilities()
  _resetPanelManagerState()
  for (const fn of Object.values(panelsApi)) fn.mockReset()
  panelsApi.list.mockResolvedValue([])
  panelsApi.create.mockResolvedValue(panel(9, 'Epilepsy'))
  panelsApi.update.mockResolvedValue(panel(9, 'Epilepsy'))
  panelsApi.delete.mockResolvedValue({ success: true })
  panelsApi.get.mockImplementation(async (id: number) => panel(id, `Panel ${id}`))
  panelsApi.getGenes.mockResolvedValue([])
  panelsApi.validateSymbols.mockImplementation(async (s: string[]) => s.map(approved))
  const api = createMockApi() as unknown as Record<string, unknown>
  api.panels = { ...(api.panels as object), ...panelsApi }
  window.api = api as unknown as typeof window.api
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

describe('PanelEditorDialog failures', () => {
  it.each(['create', 'update'] as const)('keeps the text open when %s fails', async (call) => {
    panelsApi[call].mockResolvedValue(dbError('The database is busy.'))
    await openNewPanelWith('SCN1A')

    await editor().save()
    await flushPromises()

    expect(wrapper?.emitted('saved')).toBeUndefined()
    expect(wrapper?.emitted('update:modelValue')).toBeUndefined()
    expect(body()).toContain('The panel was not saved: The database is busy.')
    expect(body()).toContain('SCN1A')
    expect(editor().panelName).toBe('Epilepsy')
  })

  it('removes a new panel again when its genes could not be stored', async () => {
    panelsApi.update.mockResolvedValueOnce(dbError('busy'))
    await openNewPanelWith('SCN1A')

    await editor().save()
    expect(panelsApi.delete).toHaveBeenCalledWith(9, {
      genes: [[], [{ hgncId: 'HGNC:SCN1A', symbol: 'SCN1A' }]]
    })

    await editor().save()
    expect(panelsApi.create).toHaveBeenCalledTimes(2)
    expect(wrapper?.emitted('saved')).toHaveLength(1)
  })

  it('names the empty panel that could not be removed and completes it on the next save', async () => {
    panelsApi.update.mockResolvedValueOnce(dbError('busy'))
    panelsApi.delete.mockResolvedValue(dbError('busy'))
    panelsApi.get.mockResolvedValue(panel(9, 'Epilepsy'))
    await openNewPanelWith('SCN1A')

    await editor().save()
    await flushPromises()
    expect(body()).toContain('A panel "Epilepsy" without genes exists now')

    await editor().save()
    expect(panelsApi.create).toHaveBeenCalledTimes(1)
    expect(panelsApi.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 9, genes: [{ hgncId: 'HGNC:SCN1A', symbol: 'SCN1A' }] }),
      expect.objectContaining({ genes: [[]] })
    )
    expect(wrapper?.emitted('saved')).toHaveLength(1)
  })

  it('never puts the genes of panel A into panel B', async () => {
    const answers: Record<string, () => void> = {}
    panelsApi.getGenes.mockImplementation(async (id: number) => [
      { hgnc_id: 'x', symbol: id === 1 ? 'AAA1' : 'BBB2' }
    ])
    panelsApi.validateSymbols.mockImplementation(
      (s: string[]) =>
        new Promise((resolve) => {
          answers[s[0]] = () => resolve(s.map(approved))
        })
    )
    mountDialog(PanelEditorDialog, { editPanelId: 1 })
    await wrapper?.setProps({ modelValue: true })
    await flushPromises()
    await wrapper?.setProps({ modelValue: false })
    await wrapper?.setProps({ editPanelId: 2, modelValue: true })
    await flushPromises()

    // B is not complete yet: saving now must not write anything.
    answers.AAA1()
    await flushPromises()
    await editor().save()
    expect(panelsApi.update).not.toHaveBeenCalled()

    answers.BBB2()
    await flushPromises()
    await editor().save()
    expect(panelsApi.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 2, genes: [{ hgncId: 'HGNC:BBB2', symbol: 'BBB2' }] }),
      expect.objectContaining({ genes: [[{ hgncId: 'x', symbol: 'BBB2' }]] })
    )
  })

  it('refuses to save over a panel whose genes could not be read', async () => {
    panelsApi.getGenes.mockResolvedValue(dbError('busy'))
    mountDialog(PanelEditorDialog, { editPanelId: 1 })
    await wrapper?.setProps({ modelValue: true })
    await flushPromises()
    expect(body()).toContain('The panel could not be loaded: busy')

    editor().pasteText = 'SCN1A'
    await editor().validateAndAddPasted()
    await editor().save()
    expect(panelsApi.update).not.toHaveBeenCalled()
  })

  it('keeps a pasted list whose check failed', async () => {
    panelsApi.validateSymbols.mockResolvedValue(dbError('The gene reference is missing.'))
    mountDialog(PanelEditorDialog)
    await wrapper?.setProps({ modelValue: true })
    editor().pasteDialogOpen = true
    editor().pasteText = 'SCN1A\nKCNQ2'
    await editor().validateAndAddPasted()
    await flushPromises()

    expect(editor().pasteText).toBe('SCN1A\nKCNQ2')
    expect(editor().pasteDialogOpen).toBe(true)
    expect(body()).toContain('The genes could not be checked: The gene reference is missing.')
  })
})

describe('PanelManagerDialog failures', () => {
  it('shows a failed delete, keeps the question open and reports no change', async () => {
    panelsApi.list.mockResolvedValue([panel(1, 'Cardio')])
    panelsApi.delete.mockResolvedValue(dbError('The database is busy.'))
    mountDialog(PanelManagerDialog, { modelValue: true })
    await flushPromises()

    button(/^Delete$/).click()
    await flushPromises()
    button(/^\s*Delete\s*$/).click()
    await flushPromises()

    expect(panelsApi.delete).toHaveBeenCalledWith(1, { updated_at: [1] })
    expect(body()).toContain('"Cardio" was not deleted: The database is busy.')
    expect(wrapper?.emitted('panelsChanged')).toBeUndefined()
  })

  it('says so when the panel list cannot be read, instead of "No panels yet"', async () => {
    panelsApi.list.mockResolvedValue(dbError('The database is busy.'))
    mountDialog(PanelManagerDialog, { modelValue: true })
    await flushPromises()

    expect(body()).toContain('The panel list could not be loaded: The database is busy.')
    expect(body()).not.toContain('No panels yet')
  })
})
