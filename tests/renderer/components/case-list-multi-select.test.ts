/* eslint-disable vue/one-component-per-file -- test doubles for the list's children */
/**
 * "Delete selected" must only ever reach cases that are listed: the selection
 * is dropped when the list is replaced (search, filter, database switch).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import CaseList from '../../../src/renderer/src/components/CaseList.vue'
import { AppStateKey, createAppState } from '../../../src/renderer/src/composables/useAppState'
import { useCaseMetadata } from '../../../src/renderer/src/composables/useCaseMetadata'
import type { CaseChangeEvent } from '../../../src/shared/types/case-events'
import { createMockApi, type MockApi } from '../../utils/mock-api'
import { createQueryPinia } from '../helpers/with-queries'

const caseRow = (id: number, name: string) => ({
  id,
  name,
  variant_count: 100,
  created_at: id,
  cohort_names: [],
  affected_status: null,
  sex: null
})

const exposing = (exposed: Record<string, unknown>) =>
  defineComponent({
    setup(_, { expose }) {
      expose(exposed)
      return () => h('div')
    }
  })

describe('CaseList multi-selection', () => {
  let api: MockApi
  let rows: ReturnType<typeof caseRow>[]
  let listeners: Set<(event: CaseChangeEvent) => void>
  let wrapper: VueWrapper<InstanceType<typeof CaseList>>
  const showBatch = vi.fn()
  const show = vi.fn()

  beforeEach(async () => {
    vi.clearAllMocks()
    rows = [caseRow(1, 'Alpha'), caseRow(2, 'Beta')]
    const pinia = createQueryPinia()
    api = createMockApi()
    window.api = api as unknown as typeof window.api
    api.cases.query = vi.fn(async ({ search_term }: { search_term?: string }) => {
      const data = rows.filter((r) => r.name.includes(search_term ?? ''))
      return { data, total_count: data.length }
    })
    showBatch.mockResolvedValue(true)
    api.cases.deleteBatch = vi.fn(async (ids: number[]) => ids.length)
    api.caseMetadata.distinctHpoTerms = vi.fn(async () => [])
    api.caseMetadata.listCohorts = vi.fn(async () => [])
    ;(window as { __VARLENS_WEB__?: boolean }).__VARLENS_WEB__ = true
    listeners = new Set()
    api.caseMetadata.onChanged = vi.fn((listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    })
    wrapper = mount(CaseList, {
      global: {
        plugins: [createVuetify({ components, directives }), pinia],
        provide: { [AppStateKey as symbol]: createAppState() },
        stubs: {
          VInfiniteScroll: defineComponent({
            emits: ['load'],
            mounted() {
              this.$emit('load', { side: 'end', done: () => undefined })
            },
            render() {
              return h('div', this.$slots.default?.())
            }
          }),
          DeleteCaseDialog: exposing({ showBatch, show: async () => true }),
          AppSnackbar: exposing({ show })
        }
      },
      attachTo: document.body
    })
    await flushPromises()
    await ctrlClick('Alpha')
    expect(selectedCount()).toBe(1)
  })

  afterEach(() => {
    wrapper.unmount()
    delete (window as { __VARLENS_WEB__?: boolean }).__VARLENS_WEB__
  })

  const contextMenu = () => wrapper.findComponent({ name: 'CaseContextMenu' })
  const selectedCount = () => contextMenu().props('selectedCount')

  async function ctrlClick(name: string): Promise<void> {
    const item = wrapper.findAll('.v-list-item').find((el) => el.text().includes(name))
    await item!.trigger('click', { ctrlKey: true })
  }

  it('is cleared by a search that may hide the selected case', async () => {
    await wrapper.find('input[type=text]').setValue('Beta')
    await vi.waitFor(() => expect(wrapper.text()).not.toContain('Alpha'))
    expect(selectedCount()).toBe(0)
  })

  it('does not select a case of the next database that has the same id', async () => {
    rows = [caseRow(1, 'Patient of another database')]
    await wrapper.vm.refreshCases()
    await flushPromises()
    expect(wrapper.text()).toContain('Patient of another database')
    expect(selectedCount()).toBe(0)
    expect(wrapper.find('.multi-selected').exists()).toBe(false)
  })

  it('drops a selected case that somebody else deleted', async () => {
    rows = [caseRow(2, 'Beta')]
    await wrapper.vm.softRefreshCases()
    await flushPromises()
    expect(wrapper.text()).not.toContain('Alpha')
    expect(selectedCount()).toBe(0)
  })

  it('follows a deletion in another session, but not while deleting itself', async () => {
    const changed = vi.mocked(api.cohort.onSummaryRebuilt).mock.calls[0][0]
    let settle!: () => void
    api.cases.deleteBatch = vi.fn(() => new Promise((resolve) => (settle = () => resolve(1))))
    rows = [caseRow(1, 'Alpha'), caseRow(2, 'Beta'), caseRow(3, 'Gamma')]
    changed({ is_stale: true })
    await flushPromises()
    expect(wrapper.text()).not.toContain('Gamma')

    contextMenu().vm.$emit('delete-selected')
    await flushPromises()
    changed({ is_stale: false })
    await flushPromises()
    // Alpha is still stored, but the user has just seen it go.
    expect(wrapper.text()).not.toContain('Alpha')

    rows = [caseRow(3, 'Gamma')]
    settle()
    await vi.waitFor(() => expect(wrapper.text()).toContain('Gamma'), { timeout: 3000 })
    expect(wrapper.text()).not.toMatch(/Alpha|Beta/)
    expect(wrapper.emitted('cases-loaded')?.at(-1)).toEqual([1])
  })

  describe('what others change about cases (web)', () => {
    const changed = async (event: object): Promise<void> => {
      for (const listener of listeners) listener({ elsewhere: true, ...event } as never)
      await new Promise((resolve) => setTimeout(resolve, 700))
      await flushPromises()
    }

    it('reads a changed case again and keeps the selection', async () => {
      rows = [{ ...caseRow(1, 'Alpha'), affected_status: 'affected' } as never, caseRow(2, 'Beta')]
      await changed({ caseId: 1, kind: 'metadata' })
      expect(selectedCount()).toBe(1)
      const loaded = (wrapper.vm as unknown as { cases: { affected_status: unknown }[] }).cases
      expect(loaded[0].affected_status).toBe('affected')
    })

    it('lists a case that somebody else imports with many others at once', async () => {
      rows = [caseRow(1, 'Alpha'), caseRow(2, 'Beta'), caseRow(3, 'Gamma')]
      await changed({ caseId: 3, kind: 'stored' })
      expect(wrapper.text()).toContain('Gamma')
      expect(selectedCount()).toBe(1)
    })

    describe('filtered by a group', () => {
      const inGroup = new Map<number, number[]>()
      const shownNames = () =>
        wrapper.findAll('.v-list-item').filter((el) => /Alpha|Beta/.test(el.text())).length
      const groups = (...ids: number[]) =>
        vi.mocked(api.caseMetadata.listCohorts).mockResolvedValue(
          ids.map((id) => ({
            id,
            name: `Group ${id}`,
            description: null,
            created_at: 0
          })) as never
        )

      beforeEach(async () => {
        inGroup.clear()
        inGroup.set(1, [7])
        api.cases.query = vi.fn(async ({ cohort_ids = [] }: { cohort_ids?: number[] }) => {
          const data = rows.filter(
            ({ id }) =>
              cohort_ids.length === 0 ||
              cohort_ids.some((group) => inGroup.get(id)?.includes(group))
          )
          return { data, total_count: data.length }
        }) as never
        groups(7)
        await changed({ caseId: null, kind: 'cohort-list' })
        ;(wrapper.vm as unknown as { selectedCohortIds: number[] }).selectedCohortIds = [7]
        await vi.waitFor(() => expect(shownNames()).toBe(1))
      })

      it('follows a case that somebody else adds to it or takes out of it', async () => {
        inGroup.set(2, [7])
        await changed({ caseId: 2, kind: 'cohorts' })
        expect(shownNames()).toBe(2)
        inGroup.set(1, [])
        await changed({ caseId: 1, kind: 'cohorts' })
        expect(shownNames()).toBe(1)
        expect(wrapper.text()).not.toContain('Alpha')
      })

      it('shows all cases again when somebody else deletes the group', async () => {
        inGroup.clear()
        groups()
        await useCaseMetadata().loadCohortGroups()
        await changed({ caseId: null, kind: 'cohort-list' })
        expect(
          (wrapper.vm as unknown as { selectedCohortIds: number[] }).selectedCohortIds
        ).toEqual([])
        expect(shownNames()).toBe(2)
      })
    })

    it('asks nothing for a kind of change that the list does not show', async () => {
      vi.mocked(api.cases.query).mockClear()
      await changed({ caseId: 1, kind: 'comments' })
      expect(api.cases.query).not.toHaveBeenCalled()
    })
  })

  it('deletes nothing when the list was replaced while the user was asked', async () => {
    showBatch.mockImplementationOnce(async () => {
      await wrapper.vm.refreshCases()
      return true
    })
    contextMenu().vm.$emit('delete-selected')
    await vi.waitFor(() => expect(showBatch).toHaveBeenCalledOnce())
    await flushPromises()
    expect(api.cases.deleteBatch).not.toHaveBeenCalled()
    expect(show).toHaveBeenLastCalledWith(
      'The case list has changed. Nothing was deleted.',
      'error'
    )
  })

  it.each([
    ['one case', 'delete', 'delete'],
    ['the selection', 'delete-selected', 'deleteBatch']
  ] as const)('reports a deletion of %s as settled only when it is', async (_n, event, method) => {
    for (const succeeds of [true, false]) {
      let settle!: () => void
      api.cases[method] = vi.fn(
        () =>
          new Promise((resolve, reject) => {
            settle = () => (succeeds ? resolve(1) : reject(new Error('locked')))
          })
      )
      if (event === 'delete-selected' && selectedCount() === 0) await ctrlClick('Alpha')
      const row = wrapper.findAll('.v-list-item').find((el) => el.text().includes('Alpha'))
      await row!.trigger('contextmenu')
      const settledBefore = wrapper.emitted('deletion-settled')?.length ?? 0

      contextMenu().vm.$emit(event)
      await flushPromises()
      expect(wrapper.emitted('cases-loaded')?.at(-1)).toEqual([1])
      expect(wrapper.emitted('case-deleted')?.at(-1)).toEqual([1])
      expect(wrapper.emitted('deletion-settled')?.length ?? 0).toBe(settledBefore)

      if (succeeds) rows = [caseRow(2, 'Beta')]
      settle()
      await flushPromises()
      expect(wrapper.emitted('deletion-settled')).toHaveLength(settledBefore + 1)
      // A failed delete brings the case back; the list then holds it for good.
      expect(wrapper.text().includes('Alpha')).toBe(!succeeds)
      expect(wrapper.emitted('cases-loaded')?.at(-1)).toEqual([succeeds ? 1 : 2])
      rows = [caseRow(1, 'Alpha'), caseRow(2, 'Beta')]
      await wrapper.vm.refreshCases()
      await flushPromises()
    }
  })
})
