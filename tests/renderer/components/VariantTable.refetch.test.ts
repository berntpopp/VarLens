/**
 * The case table must ask the backend again after the data behind its rows
 * changed. Mounts the real VariantTable with the real data composables; only
 * the Vuetify server table and the API are stand-ins.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, ref } from 'vue'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { PiniaColada } from '@pinia/colada'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import { createMockApi } from '../../utils/mock-api'
import { installCapabilities } from '../helpers/capabilities'
import { mountPanelNotice } from '../helpers/panel-status'
import VariantTable from '../../../src/renderer/src/components/VariantTable.vue'
import { AppStateKey, type AppStateReturn } from '../../../src/renderer/src/composables/useAppState'
import {
  bumpFamilyRevision,
  resetAnalysisGroupsState,
  useAnalysisGroups
} from '../../../src/renderer/src/composables/useAnalysisGroups'
import { bumpPanelRevision } from '../../../src/renderer/src/composables/usePanelRevision'
import { notifyPhenotypeChanged } from '../../../src/renderer/src/composables/phenotypeChanges'
import ChangedElsewhereNotice from '../../../src/renderer/src/components/table-state/ChangedElsewhereNotice.vue'
import { refetchPanelResolution } from '../../../src/renderer/src/queries/panels'
import { readChangedTranscripts } from '../../../src/renderer/src/queries/transcripts'
import type { AnnotationChangeEvent } from '../../../src/shared/types/annotation-events'
import type { CaseChangeEvent } from '../../../src/shared/types/case-events'
import { useSettingsStore } from '../../../src/renderer/src/stores/settingsStore'

const vuetify = createVuetify({ components, directives })

const ServerTableStub = defineComponent({
  name: 'VDataTableServer',
  props: { items: { type: Array, default: () => [] }, page: { type: Number, default: 1 } },
  emits: ['update:options', 'update:page'],
  setup: (props, { slots }) => {
    return () =>
      h('div', [
        h('div', { class: 'rows' }, JSON.stringify(props.items)),
        slots['footer.prepend']?.()
      ])
  }
})

const GLOBAL: Partial<AnnotationChangeEvent> = {
  caseId: null,
  variantId: null,
  global: { chr: '1', pos: 1, ref: 'A', alt: 'T', genomeBuild: 'GRCh38' }
}

const AnnotationDialogsStub = defineComponent({
  name: 'AnnotationDialogs',
  emits: ['changed'],
  setup: () => () => h('div')
})

describe('VariantTable refetching', () => {
  let wrapper: VueWrapper
  let pinia: Pinia
  let query: ReturnType<typeof vi.fn>
  /** Names the state of the data: every response carries the version it was read at. */
  let dataVersion: string

  function rows(): string[] {
    return (JSON.parse(wrapper.find('.rows').text()) as Array<{ gene_symbol: string }>).map(
      (r) => r.gene_symbol
    )
  }

  const table = () => wrapper.findComponent(ServerTableStub)

  async function goToPage(page: number): Promise<void> {
    table().vm.$emit('update:page', page)
    await nextTick()
    table().vm.$emit('update:options')
    await flushPromises()
  }

  async function mountTable(filters: Record<string, unknown>): Promise<void> {
    wrapper = mount(VariantTable, {
      props: { caseId: 1, filters, variantType: 'snv', interactive: true } as never,
      global: {
        plugins: [vuetify, pinia, PiniaColada],
        provide: {
          [AppStateKey as symbol]: {
            selectedCaseId: ref(1),
            selectedVariantId: ref(null),
            selectedPanelVariant: ref(null),
            panelOpen: ref(false),
            detailsTab: ref('details'),
            tableActive: ref(true),
            shortlistActive: ref(false),
            dataGeneration: ref(0),
            confirmPanelLeave: undefined
          } as unknown as AppStateReturn
        },
        stubs: {
          VDataTableServer: ServerTableStub,
          AnnotationDialogs: AnnotationDialogsStub,
          VariantColumnHeader: true
        }
      }
    })
    await flushPromises()
    table().vm.$emit('update:options')
    await flushPromises()
  }

  beforeEach(resetAnalysisGroupsState)
  beforeEach(() => {
    pinia = createPinia()
    setActivePinia(pinia)
    installCapabilities()
    useSettingsStore(pinia).prefetchEnabled = false
    dataVersion = 'before'
    query = vi.fn(async (_caseId: number, _filters: unknown, offset: number, limit: number) => ({
      data: [
        {
          id: offset + 1,
          case_id: 1,
          chr: '1',
          pos: 1,
          ref: 'A',
          alt: 'T',
          gene_symbol: dataVersion
        }
      ],
      total_count: 1000,
      unfiltered_count: 1000,
      next_cursor: `${dataVersion}@${offset + limit}`
    }))
    const api = createMockApi()
    window.api = api as unknown as typeof window.api
    window.api.variants.query = query as never
    window.api.variants.onAnnotationChanged = () => () => {}
  })

  afterEach(() => {
    wrapper.unmount()
    delete (window as { __VARLENS_WEB__?: boolean }).__VARLENS_WEB__
  })

  /** Page 2, then back on page 1, so both pages and their cursors are known. */
  async function visitTwoPages(): Promise<void> {
    await goToPage(2)
    await goToPage(1)
    expect(query).toHaveBeenCalledTimes(2) // page 1 came from the page cache
    query.mockClear()
    dataVersion = 'after'
  }

  async function expectRefetched(): Promise<void> {
    await flushPromises()
    expect(query).toHaveBeenCalledTimes(1)
    expect(rows()).toEqual(['after'])
    // The next page is asked for again, never with a cursor of the old rows.
    await goToPage(2)
    expect(query).toHaveBeenCalledTimes(2)
    expect(rows()).toEqual(['after'])
    expect(JSON.stringify(query.mock.calls)).not.toContain('before@')
  }

  it('refresh() (transcript switch, data change) queries again and drops cached pages', async () => {
    await mountTable({})
    await visitTwoPages()

    await (wrapper.vm as unknown as { refresh: () => Promise<void> }).refresh()

    await expectRefetched()
  })

  it('an annotation change queries again while the filter depends on annotations (web)', async () => {
    ;(window as { __VARLENS_WEB__?: boolean }).__VARLENS_WEB__ = true
    await mountTable({ starred_only: true })
    await visitTwoPages()

    wrapper.findComponent(AnnotationDialogsStub).vm.$emit('changed')

    await expectRefetched()
  })

  describe('annotations changed elsewhere (web)', () => {
    const listeners = new Set<(event: AnnotationChangeEvent) => void>()
    const notice = () => wrapper.findComponent(ChangedElsewhereNotice)
    const announce = async (event: Partial<AnnotationChangeEvent>): Promise<void> => {
      const whole = { caseId: 1, variantId: 1, kind: 'star', elsewhere: true, ...event } as const
      for (const listener of listeners) listener(whole)
      await vi.advanceTimersByTimeAsync(5000)
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      ;(window as { __VARLENS_WEB__?: boolean }).__VARLENS_WEB__ = true
      window.api.variants.onAnnotationChanged = (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }
    })
    afterEach(() => vi.useRealTimers())

    it.each<[string, Record<string, unknown>, Partial<AnnotationChangeEvent>]>([
      ['star', { starred_only: true }, {}],
      ['class', { acmg_classifications: ['Benign'] }, { kind: 'acmg' }],
      ['comment', { has_comment: true }, { kind: 'comment' }],
      ['tag', { tag_ids: [3] }, { kind: 'tag' }],
      ['bulk change', { starred_only: true }, { variantId: null }],
      ['bulk tag', { tag_ids: [3] }, { variantId: null, kind: 'tag' }],
      ['global star in the All scope', { starred_only: true, annotation_scope: 'all' }, GLOBAL],
      ['global comment', { has_comment: true }, { ...GLOBAL, kind: 'comment' }],
      ['anything', { tag_ids: [3] }, { caseId: null, variantId: null, kind: 'any' }],
      ['transcript, by its gene', { gene_symbol: 'TTN' }, { kind: 'transcript' }],
      ['transcript, by its impact', { consequences: ['HIGH'] }, { kind: 'transcript' }],
      [
        'transcript, by a pair in one gene',
        { inheritance_modes: ['compound_het'] },
        { kind: 'transcript' }
      ]
    ])('a list filtered by it keeps its rows and says so: %s', async (_name, filters, event) => {
      await mountTable(filters)
      await visitTwoPages()
      expect(notice().props('outOfDate')).toBe(false)

      await announce(event)
      expect(query).not.toHaveBeenCalled()
      expect(rows()).toEqual(['before'])
      expect(notice().props('outOfDate')).toBe(true)

      notice().vm.$emit('refresh')
      await expectRefetched()
      expect(notice().props('outOfDate')).toBe(false)
    })

    it.each<[string, Record<string, unknown>, Partial<AnnotationChangeEvent>]>([
      ['no such filter', { gene_symbol: 'TTN' }, {}],
      ['another case', { starred_only: true }, { caseId: 2 }],
      ['a tag, filtered by star', { starred_only: true }, { kind: 'tag' }],
      ['a star, filtered by tag', { tag_ids: [3] }, {}],
      ['a global star, filtered by those of the case', { starred_only: true }, GLOBAL],
      ['a class, filtered by star', { starred_only: true }, { kind: 'acmg' }],
      ['a class, filtered by comment', { has_comment: true }, { kind: 'acmg' }],
      ['a comment, filtered by class', { acmg_classifications: ['Benign'] }, { kind: 'comment' }]
    ])('nothing is said nor loaded without need: %s', async (_name, filters, event) => {
      await mountTable(filters)
      query.mockClear()
      await announce(event)
      expect(query).not.toHaveBeenCalled()
      expect(notice().props('outOfDate')).toBe(false)
    })

    it('another filter or case makes the notice go', async () => {
      await mountTable({ starred_only: true })
      await announce({})
      await wrapper.setProps({ filters: { starred_only: true, gene_symbol: 'TTN' } } as never)
      await flushPromises()
      expect(notice().props('outOfDate')).toBe(false)
      await announce({})
      expect(notice().props('outOfDate')).toBe(true)
      await wrapper.setProps({ caseId: 2 } as never)
      await flushPromises()
      expect(notice().props('outOfDate')).toBe(false)
    })

    it('a change saved in this tab still loads the filtered list', async () => {
      await mountTable({ starred_only: true })
      await visitTwoPages()
      await announce({ elsewhere: false })
      await expectRefetched()
      expect(notice().props('outOfDate')).toBe(false)
    })

    it('a bulk change of tags loads the page once, and tags of other pages with it', async () => {
      await mountTable({})
      await visitTwoPages()
      for (let i = 0; i < 20; i++) {
        for (const listener of listeners) {
          listener({ caseId: 1, variantId: null, kind: 'tag', elsewhere: true })
        }
      }
      await announce({ variantId: null, kind: 'tag' })
      await expectRefetched()
    })

    it('a switched transcript shows in its row', async () => {
      await mountTable({ starred_only: true })
      const list = vi.fn(async () => [
        { transcript_id: 'NM_1', is_selected: 0, gene_symbol: 'before' },
        { transcript_id: 'NM_2', is_selected: 1, gene_symbol: 'after', consequence: 'LOW' }
      ])
      window.api.transcripts.list = list as never
      query.mockClear()
      readChangedTranscripts(99) // not on this page
      readChangedTranscripts(1)
      await flushPromises()
      expect(list.mock.calls).toEqual([[1]])
      expect(rows()).toEqual(['after'])
      expect(query).not.toHaveBeenCalled()
    })

    it('a switched transcript loads the page again: scores and flags follow the gene', async () => {
      await mountTable({ starred_only: true })
      await visitTwoPages()
      await announce({ kind: 'transcript' })
      await expectRefetched()
      expect(notice().props('outOfDate')).toBe(false)
    })

    it('phenotype scores are loaded again; a list that depends on them stays and says so', async () => {
      await mountTable({})
      await visitTwoPages()
      notifyPhenotypeChanged(2, 'hpo', true)
      await flushPromises()
      expect(query).not.toHaveBeenCalled()
      notifyPhenotypeChanged(1, 'hpo', true)
      await expectRefetched()
      expect(notice().props('outOfDate')).toBe(false)
    })

    it('a list filtered by inheritance depends on the sex', async () => {
      await mountTable({ inheritance_modes: ['x_linked'] })
      await visitTwoPages()
      notifyPhenotypeChanged(1, 'sex', true)
      await flushPromises()
      expect(query).not.toHaveBeenCalled()
      expect(notice().props('outOfDate')).toBe(true)
    })

    describe('what the filter names', () => {
      const changes = new Set<(event: CaseChangeEvent) => void>()
      const change = async (event: Pick<CaseChangeEvent, 'kind' | 'id'>): Promise<void> => {
        for (const listener of changes) listener({ caseId: null, elsewhere: true, ...event })
        await vi.advanceTimersByTimeAsync(5000)
      }
      beforeEach(() => {
        window.api.caseMetadata.onChanged = (listener) => {
          changes.add(listener)
          return () => changes.delete(listener)
        }
      })
      const trio = { inheritance_modes: ['de_novo'], analysis_group_id: 3 }

      it.each<[string, Record<string, unknown>, CaseChangeEvent['kind'], number]>([
        ['panel', { active_panel_ids: [7] }, 'panels', 7],
        ['family', trio, 'families', 3]
      ])('a changed %s: the rows stay and the list says so', async (_name, filters, kind, id) => {
        await mountTable(filters)
        await visitTwoPages()
        await change({ kind, id: 99 })
        expect(notice().props('outOfDate')).toBe(false)

        await change({ kind, id })
        expect(query).not.toHaveBeenCalled()
        expect(rows()).toEqual(['before'])
        expect(notice().props('outOfDate')).toBe(true)

        notice().vm.$emit('refresh')
        await expectRefetched()
        expect(notice().props('outOfDate')).toBe(false)
        await goToPage(2)
        expect(rows()).toEqual(['after'])
      })

      it.each([
        [3, true],
        [4, false]
      ])('family 3 is filtered by, the import of a parent in %i ended', async (id, isOutOfDate) => {
        const list = (unfinished_members?: unknown[]) =>
          vi.fn(async () => [{ id, name: 'F', group_type: 'family', unfinished_members }]) as never
        window.api.analysisGroups.list = list([{ case_name: 'Dad', role: 'father' }])
        await mountTable(trio)
        window.api.analysisGroups.list = list()
        await useAnalysisGroups().loadGroups()
        await flushPromises()
        expect(notice().props('outOfDate')).toBe(isOutOfDate)
      })

      it('says nothing of an import that had begun before the list was read', async () => {
        const list = (unfinished_members?: unknown[]) =>
          vi.fn(async () => [
            { id: 3, name: 'F', group_type: 'family', unfinished_members }
          ]) as never
        window.api.analysisGroups.list = list()
        await useAnalysisGroups().loadGroups()
        window.api.analysisGroups.list = list([{ case_name: 'Dad', role: 'father' }])
        await mountTable(trio)
        await flushPromises()
        expect(notice().props('outOfDate')).toBe(false)
        window.api.analysisGroups.list = list()
        await useAnalysisGroups().loadGroups()
        await flushPromises()
        expect(notice().props('outOfDate')).toBe(true)
      })

      it('a genotype filter does not read the family', async () => {
        await mountTable({ inheritance_modes: ['homozygous'], analysis_group_id: 3 })
        await change({ kind: 'families', id: 3 })
        expect(notice().props('outOfDate')).toBe(false)
      })

      // The panel notice above the table follows at once; that must not load the table.
      it('an active panel that was emptied', async () => {
        const status = mountPanelNotice({ panelIds: [7], caseId: 1 }, pinia)
        await mountTable({ active_panel_ids: [7] })
        await visitTwoPages()
        status.setGenes(0)
        refetchPanelResolution()
        await change({ kind: 'panels', id: 7 })
        expect(query).not.toHaveBeenCalled()
        expect(notice().props('outOfDate')).toBe(true)
        await goToPage(2)
        expect(rows()).toEqual(['after'])
        status.unmount()
      })
    })

    it('a tag on another page is there when that page is opened again', async () => {
      await mountTable({})
      await visitTwoPages()
      await announce({ variantId: 999, kind: 'tag' })
      expect(query).not.toHaveBeenCalled()
      await goToPage(2)
      expect(rows()).toEqual(['after'])
    })
  })

  it('edited genes of an active panel query again', async () => {
    await mountTable({ active_panel_ids: [7] })
    await visitTwoPages()

    bumpPanelRevision()

    await expectRefetched()
  })

  it('an edited family queries a segregation filter again', async () => {
    await mountTable({ inheritance_modes: ['de_novo'], analysis_group_id: 3 })
    await visitTwoPages()

    bumpFamilyRevision()

    await expectRefetched()
  })

  it('edited genes do not reload a table without a panel filter', async () => {
    await mountTable({})
    await visitTwoPages()

    bumpPanelRevision()
    await flushPromises()

    expect(query).not.toHaveBeenCalled()
  })
})
