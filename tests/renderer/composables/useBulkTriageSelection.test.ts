import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ref, defineComponent } from 'vue'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import {
  useBulkTriageSelection,
  MAX_BULK_TRIAGE_SELECTION,
  _resetOpenTablesForTesting
} from '../../../src/renderer/src/composables/useBulkTriageSelection'
import { useAnnotations } from '../../../src/renderer/src/composables/useAnnotations'
import {
  readCaseAnnotation,
  resetAnnotationCache
} from '../../../src/renderer/src/composables/annotation-cache'
import { evidenceKeepingClass } from '../../../src/renderer/src/utils/acmg/kept-class'
import { OVERRIDE_REASON_REQUIRED } from '../../../src/shared/acmg/acmg-evidence'
import { AnnotationDatabase } from '../helpers/annotation-database'
import { letPass } from '../helpers/read-pause'
import { AppStateKey } from '../../../src/renderer/src/composables/useAppState'
import { invalidateTags } from '../../../src/renderer/src/queries/tags'

vi.mock('../../../src/renderer/src/queries/tags', () => ({
  invalidateTags: vi.fn().mockResolvedValue(undefined)
}))

describe('useBulkTriageSelection', () => {
  const defer = <T = unknown>() => {
    let resolve!: (val: T) => void
    const promise = new Promise<T>((r) => {
      resolve = r
    })
    return { promise, resolve }
  }

  const items = ref([
    { id: 101, chr: 'chr1', pos: 1000, ref: 'A', alt: 'T' },
    { id: 102, chr: 'chr1', pos: 2000, ref: 'C', alt: 'G' },
    { id: 103, chr: 'chr2', pos: 3000, ref: 'G', alt: 'A' },
    { id: 104, chr: 'chr3', pos: 4000, ref: 'T', alt: 'C' }
  ])
  const caseId = ref<number | null>(42)
  const onTriageApplied = vi.fn()
  let pinia: ReturnType<typeof createPinia>

  const createBulk = (customOptions: Record<string, unknown> = {}) =>
    useBulkTriageSelection({
      items: () => items.value,
      getItemId: (v: { id: number }) => v.id,
      caseId,
      onTriageApplied,
      ...customOptions
    })

  const mountWithBulk = (
    customOptions: Record<string, unknown> = {},
    provides: Record<string | symbol, unknown> = {}
  ) => {
    let bulkInstance!: ReturnType<typeof useBulkTriageSelection>
    const wrapper = mount(
      defineComponent({
        setup: () => ((bulkInstance = createBulk(customOptions)), () => null)
      }),
      { global: { plugins: [pinia], provide: provides } }
    )
    return { wrapper, bulkInstance }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    _resetOpenTablesForTesting()
    pinia = createPinia()
    setActivePinia(pinia)
    caseId.value = 42
    resetAnnotationCache()
    // @ts-expect-error Mock window.api
    window.api = {
      annotations: {
        batchUpsertPerCase: vi.fn().mockResolvedValue({ updatedCount: 2 }),
        batchGet: vi.fn().mockResolvedValue({ success: true, data: {} })
      }
    }
  })

  it('initializes and toggles selection', () => {
    const bulk = createBulk()
    expect(bulk.selectedIds.value.length).toBe(0)
    expect(bulk.selectedCount.value).toBe(0)
    expect(bulk.isAllSelected.value).toBe(false)
    expect(bulk.isSomeSelected.value).toBe(false)

    bulk.toggleSelect(101)
    expect(bulk.isSelected(101)).toBe(true)
    expect(bulk.selectedCount.value).toBe(1)
    expect(bulk.isSomeSelected.value).toBe(true)
    expect(bulk.isAllSelected.value).toBe(false)

    bulk.toggleSelect(101)
    expect(bulk.isSelected(101)).toBe(false)
    expect(bulk.selectedCount.value).toBe(0)

    bulk.toggleSelectAll(true)
    expect(bulk.selectedCount.value).toBe(4)
    expect(bulk.isAllSelected.value).toBe(true)
    expect(bulk.isSomeSelected.value).toBe(false)

    bulk.toggleSelectAll(false)
    expect(bulk.selectedCount.value).toBe(0)
    expect(bulk.isAllSelected.value).toBe(false)
  })

  it('supports Shift+Click range selection', () => {
    const bulk = createBulk()
    bulk.handleRowCheckboxClick(101, new MouseEvent('click', { shiftKey: false }))
    expect(bulk.selectedCount.value).toBe(1)
    expect(bulk.isSelected(101)).toBe(true)

    bulk.handleRowCheckboxClick(103, new MouseEvent('click', { shiftKey: true }))
    expect(bulk.selectedCount.value).toBe(3)
    expect(bulk.isSelected(101)).toBe(true)
    expect(bulk.isSelected(102)).toBe(true)
    expect(bulk.isSelected(103)).toBe(true)
    expect(bulk.isSelected(104)).toBe(false)
  })

  it('auto-clears selection on caseId change', async () => {
    const bulk = createBulk()
    bulk.toggleSelect(101)
    expect(bulk.selectedCount.value).toBe(1)

    caseId.value = 99
    await vi.waitFor(() => expect(bulk.selectedCount.value).toBe(0))
  })

  it('dispatches applyBulkTriage with batchUpsertPerCase', async () => {
    const bulk = createBulk()
    bulk.toggleSelect(101)
    bulk.toggleSelect(102)
    await bulk.applyBulkTriage({ starred: true })
    expect(window.api.annotations.batchUpsertPerCase).toHaveBeenCalledWith(
      42,
      [101, 102],
      { starred: true },
      undefined
    )
    expect(onTriageApplied).toHaveBeenCalledTimes(1)
    expect(bulk.selectedCount.value).toBe(0)
  })

  it('calls appState.showSnack and preserves selection on IPC error', async () => {
    const showSnackSpy = vi.fn()
    // @ts-expect-error Mock window.api with failure
    window.api.annotations.batchUpsertPerCase = vi.fn().mockResolvedValue({
      code: 'OVERRIDE_REASON_REQUIRED',
      message: 'Override reason required',
      userMessage: 'Override reason required'
    })

    const { bulkInstance } = mountWithBulk(
      {},
      { [AppStateKey as symbol]: { showSnack: showSnackSpy } }
    )
    bulkInstance.toggleSelect(101)
    bulkInstance.toggleSelect(102)
    expect(bulkInstance.selectedCount.value).toBe(2)

    const updated = await bulkInstance.applyBulkTriage({ acmg_classification: 'Pathogenic' })
    expect(updated).toBe(0)
    expect(showSnackSpy).toHaveBeenCalledWith('Override reason required', 'error')
    expect(bulkInstance.selectedCount.value).toBe(2)
    expect(bulkInstance.isSelected(101)).toBe(true)
    expect(bulkInstance.isSelected(102)).toBe(true)
    expect(onTriageApplied).not.toHaveBeenCalled()
  })

  it('still reports a failed bulk write after the user switched case mid-flight', async () => {
    const showSnackSpy = vi.fn()
    const upsertDef = defer()
    // @ts-expect-error Mock window.api
    window.api.annotations.batchUpsertPerCase = vi.fn().mockReturnValue(upsertDef.promise)
    const { bulkInstance } = mountWithBulk(
      {},
      { [AppStateKey as symbol]: { showSnack: showSnackSpy } }
    )
    bulkInstance.toggleSelect(101)
    const triagePromise = bulkInstance.applyBulkTriage({ acmg_classification: 'Likely benign' })

    caseId.value = 99
    await vi.waitFor(() => expect(bulkInstance.selectedCount.value).toBe(0))
    upsertDef.resolve({ code: 'DB_LOCKED', message: 'database is locked', userMessage: 'Locked' })

    expect(await triagePromise).toBe(0)
    expect(showSnackSpy).toHaveBeenCalledWith('Locked', 'error')
  })

  it('synchronizes native DOM checkbox .checked state on Shift+Click', () => {
    const bulk = createBulk()
    const cb1 = Object.assign(document.createElement('input'), { type: 'checkbox', checked: false })
    const cb3 = Object.assign(document.createElement('input'), { type: 'checkbox' })
    bulk.handleRowCheckboxClick(101, { shiftKey: false, target: cb1 })
    cb1.checked = true
    bulk.handleRowCheckboxClick(103, { shiftKey: false, target: cb3 })
    cb3.checked = true
    expect(bulk.selectedIds.value).toEqual([101, 103])
    cb1.checked = false
    bulk.handleRowCheckboxClick(101, { shiftKey: true, target: cb1 })
    expect(bulk.selectedIds.value).toEqual(expect.arrayContaining([101, 102, 103]))
    expect(cb1.checked).toBe(true)
  })

  it('discards post-await completion work if caseId changes mid-flight during applyBulkTriage', async () => {
    const upsertDef = defer()
    // @ts-expect-error Mock window.api
    window.api.annotations.batchUpsertPerCase = vi.fn().mockReturnValue(upsertDef.promise)

    const bulk = createBulk()
    bulk.toggleSelect(101)
    bulk.toggleSelect(102)

    const triagePromise = bulk.applyBulkTriage({ starred: true })
    expect(bulk.isExecuting.value).toBe(true)

    caseId.value = 99
    await vi.waitFor(() => expect(bulk.selectedIds.value.length).toBe(0))

    bulk.toggleSelect(104)
    expect(bulk.selectedIds.value).toEqual([104])

    upsertDef.resolve({ updatedCount: 2 })
    const count = await triagePromise
    expect(count).toBe(2)
    expect(onTriageApplied).not.toHaveBeenCalled()
    expect(bulk.selectedIds.value).toEqual([104])
    expect(bulk.isExecuting.value).toBe(false)
  })

  it('bounds coordsById strictly to selected rows across pages and clears on deselect', async () => {
    const page1 = ref([
      { id: 101, chr: '1', pos: 100, ref: 'A', alt: 'T' },
      { id: 102, chr: '1', pos: 200, ref: 'C', alt: 'G' }
    ])
    const bulk = createBulk({ items: () => page1.value })
    expect(bulk.selectedIds.value).toEqual([])

    bulk.toggleSelect(101)
    expect(bulk.isSelected(101)).toBe(true)
    bulk.toggleSelect(101)
    expect(bulk.isSelected(101)).toBe(false)

    bulk.toggleSelect(102)
    page1.value = [
      { id: 103, chr: '2', pos: 300, ref: 'G', alt: 'A' },
      { id: 104, chr: '3', pos: 400, ref: 'T', alt: 'C' }
    ]

    await bulk.applyBulkTriage({ starred: true })
    expect(window.api.annotations.batchUpsertPerCase).toHaveBeenCalledWith(
      42,
      [102],
      { starred: true },
      undefined
    )
    expect(bulk.selectedCount.value).toBe(0)
  })

  it('enforces MAX_BULK_TRIAGE_SELECTION cap of 1,000 with warning snack', () => {
    const showSnackSpy = vi.fn()
    const CAP_MSG = 'Maximum bulk selection of 1,000 variants reached.'
    const largeItems = Array.from({ length: 1005 }, (_, i) => ({
      id: i + 1,
      chr: 'chr1',
      pos: 1000 + i,
      ref: 'A',
      alt: 'T'
    }))

    const { bulkInstance } = mountWithBulk(
      { items: () => largeItems },
      { [AppStateKey as symbol]: { showSnack: showSnackSpy } }
    )

    bulkInstance.toggleSelectAll(true)
    expect(bulkInstance.selectedCount.value).toBe(MAX_BULK_TRIAGE_SELECTION)
    expect(showSnackSpy).toHaveBeenCalledWith(CAP_MSG, 'warning')

    showSnackSpy.mockClear()
    bulkInstance.toggleSelect(1005)
    expect(bulkInstance.selectedCount.value).toBe(MAX_BULK_TRIAGE_SELECTION)
    expect(bulkInstance.isSelected(1005)).toBe(false)
    expect(showSnackSpy).toHaveBeenCalledWith(CAP_MSG, 'warning')

    bulkInstance.clearSelection()
    for (let i = 1; i <= 995; i++) bulkInstance.toggleSelect(i)
    showSnackSpy.mockClear()
    bulkInstance.handleRowCheckboxClick(1005, new MouseEvent('click', { shiftKey: true }))
    expect(bulkInstance.selectedCount.value).toBe(1000)
    expect(showSnackSpy).toHaveBeenCalledWith(CAP_MSG, 'warning')
  })

  describe('what the table and the panel show', () => {
    const VARIANT = { id: 101, chr: 'chr1', pos: 1000, ref: 'A', alt: 'T' }
    const stored = (id: number) => readCaseAnnotation(42, id)?.acmg_classification

    it('is the change at once, then what the database stored, for the selected rows only', async () => {
      const db = new AnnotationDatabase()
      for (const id of [101, 102]) db.seedCase(42, id, { acmg_classification: 'Benign' })
      await useAnnotations().loadAnnotationsBatch(42, items.value)
      db.hold = (name) => name === 'batchUpsertPerCase'
      const bulk = createBulk()
      bulk.toggleSelect(101)
      const applied = bulk.applyBulkTriage({ acmg_classification: 'Pathogenic' })
      expect([stored(101), stored(102)]).toEqual(['Pathogenic', 'Benign'])
      await vi.waitFor(() => expect(db.open).toHaveLength(1))
      // Rows selected on a page that is no longer shown are written all the same.
      db.open[0].answer()
      expect(await applied).toBe(1)
      await vi.waitFor(() =>
        expect(readCaseAnnotation(42, 101)).toEqual(db.caseAnnotation(42, 101))
      )
      expect(stored(102)).toBe('Benign')
    })

    it('a class that somebody else gave one of the rows meanwhile is not replaced', async () => {
      const db = new AnnotationDatabase()
      for (const id of [101, 102]) db.seedCase(42, id, { acmg_classification: 'Benign' })
      await useAnnotations().loadAnnotationsBatch(42, items.value)
      db.seedCase(42, 102, { acmg_classification: 'Pathogenic' })
      const showSnack = vi.fn()
      const { bulkInstance } = mountWithBulk({}, { [AppStateKey as symbol]: { showSnack } })
      bulkInstance.toggleSelect(101)
      bulkInstance.toggleSelect(102)

      expect(await bulkInstance.applyBulkTriage({ acmg_classification: 'VUS' })).toBe(0)
      expect(db.writes).toEqual([])
      expect([stored(101), stored(102)]).toEqual(['Benign', 'Pathogenic'])
      expect(showSnack.mock.calls[0][0]).toContain('The class of 1 selected variant(s)')

      // Once it could be read, the next click means it.
      letPass(2000)
      expect(await bulkInstance.applyBulkTriage({ acmg_classification: 'VUS' })).toBe(2)
    })

    it('is the stored class when an automatic reason does not cover the new one', async () => {
      const db = new AnnotationDatabase()
      const evidence = evidenceKeepingClass(
        'Pathogenic',
        JSON.stringify({
          pathogenic: [{ code: 'PM2', strength: 'supporting', confirmed: true }],
          benign: [],
          is_override: true
        })
      )
      db.seedCase(42, 101, { acmg_classification: 'Pathogenic', acmg_evidence: evidence })
      expect(stored(101)).toBeUndefined()
      const showSnack = vi.fn()
      const { bulkInstance } = mountWithBulk({}, { [AppStateKey as symbol]: { showSnack } })
      bulkInstance.toggleSelect(101)
      expect(await bulkInstance.applyBulkTriage({ acmg_classification: 'Benign' })).toBe(0)
      expect(showSnack).toHaveBeenCalledWith(OVERRIDE_REASON_REQUIRED, 'error')
      await vi.waitFor(() => expect(stored(101)).toBe('Pathogenic'))
      expect(db.writes).toEqual([])
    })

    it('a tag alone leaves annotations and their queue alone', async () => {
      const db = new AnnotationDatabase()
      db.hold = (name) => name === 'upsertPerCase'
      void useAnnotations().toggleStar(42, 101, 'chr1', 1000, 'A', 'T')
      const bulk = createBulk()
      bulk.toggleSelect(VARIANT.id)
      expect(await bulk.applyBulkTriage({ tag_id: 5 })).toBe(1)
      expect(invalidateTags).toHaveBeenCalledTimes(1)
      expect(db.writes).toEqual([])
    })
  })

  it('reloads every open table of the case, none of another case', async () => {
    const peer = vi.fn()
    const elsewhere = vi.fn()
    const { wrapper } = mountWithBulk({ onTriageApplied: peer })
    mountWithBulk({ onTriageApplied: elsewhere, caseId: ref(7) })
    const bulk = createBulk()
    bulk.toggleSelect(101)
    await bulk.applyBulkTriage({ starred: true })
    expect([peer, elsewhere, onTriageApplied].map((f) => f.mock.calls.length)).toEqual([1, 0, 1])

    wrapper.unmount()
    bulk.toggleSelect(101)
    await bulk.applyBulkTriage({ starred: true })
    expect(peer).toHaveBeenCalledTimes(1)
  })
})
