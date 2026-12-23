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
import { bumpFamilyRevision } from '../../../src/renderer/src/composables/useAnalysisGroups'
import { bumpPanelRevision } from '../../../src/renderer/src/composables/usePanelRevision'
import { useSettingsStore } from '../../../src/renderer/src/stores/settingsStore'

const vuetify = createVuetify({ components, directives })

const ServerTableStub = defineComponent({
  name: 'VDataTableServer',
  props: { items: { type: Array, default: () => [] }, page: { type: Number, default: 1 } },
  emits: ['update:options', 'update:page'],
  setup: (props) => () => h('div', { class: 'rows' }, JSON.stringify(props.items))
})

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

  it('reloads together with the panel notice when another user emptied the panel (web)', async () => {
    installCapabilities({ runtime: 'web' })
    const notice = mountPanelNotice({ panelIds: [7], caseId: 1 }, pinia)
    await mountTable({ active_panel_ids: [7] })
    await visitTwoPages()

    // Emptied by another user: the cached page 2 is not what the panel holds now.
    notice.setGenes(0)
    await goToPage(2)
    expect(query).toHaveBeenCalledTimes(1)
    expect(rows()).toEqual(['after'])
    notice.unmount()
  })

  it('edited genes do not reload a table without a panel filter', async () => {
    await mountTable({})
    await visitTwoPages()

    bumpPanelRevision()
    await flushPromises()

    expect(query).not.toHaveBeenCalled()
  })
})
