/**
 * The case and the cohort drawer are twins: the same control has the same unit
 * and sends the same parameters. Mounts the real toolbars, drawers and filter
 * composables; only the API and the cohort data table are stand-ins.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick } from 'vue'
import { mount, flushPromises, type DOMWrapper, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { PiniaColada } from '@pinia/colada'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import { createMockApi } from '../../utils/mock-api'
import { installCapabilities } from '../helpers/capabilities'
import CohortTable from '../../../src/renderer/src/components/CohortTable.vue'
import FilterToolbar from '../../../src/renderer/src/components/FilterToolbar.vue'
import GroupedMultiSelect from '../../../src/renderer/src/components/GroupedMultiSelect.vue'
import { FiltersKey, createFilters } from '../../../src/renderer/src/composables/useFilters'
import { useTags } from '../../../src/renderer/src/composables/useTags'
import { resetAnalysisGroupsState } from '../../../src/renderer/src/composables/useAnalysisGroups'
import { DOMAIN_CONFIG } from '../../../src/shared/config/domain.config'
import { CohortSearchParamsSchema } from '../../../src/shared/types/ipc-schemas'
import type { ColumnFilterMeta } from '../../../src/shared/types/column-filters'

const vuetify = createVuetify({ components, directives })

const DataTableStub = defineComponent({
  name: 'CohortDataTable',
  setup(_props, { expose }) {
    expose({ columnActiveFilters: [], clearAllColumnFilters: () => {} })
    return () => h('div')
  }
})

type Params = Record<string, unknown>

interface DrawerHarness {
  mount: (columnMeta: ColumnFilterMeta[]) => { host: VueWrapper; params: () => Params }
}

const CASE: DrawerHarness = {
  mount(columnMeta) {
    window.api.variants.getFilterOptions = vi.fn(async () => ({
      consequences: columnMeta.find((m) => m.key === 'consequence')?.distinctValues ?? [],
      funcs: columnMeta.find((m) => m.key === 'func')?.distinctValues ?? [],
      clinvars: columnMeta.find((m) => m.key === 'clinvar')?.distinctValues ?? [],
      minCadd: null,
      maxCadd: null,
      minGnomadAf: null,
      maxGnomadAf: null,
      columnMeta
    })) as never
    const host = mountInApp(FilterToolbar, {
      caseId: 1,
      filteredCount: 10,
      totalCount: 10
    })
    const toolbar = host.findComponent(FilterToolbar)
    return {
      host,
      params: () => (toolbar.emitted('update:filters')?.at(-1)?.[0] ?? {}) as Params
    }
  }
}

const COHORT: DrawerHarness = {
  mount(columnMeta) {
    const getVariants = vi.fn<(params: Params) => Promise<unknown>>(async () => ({
      data: [],
      total_count: 10
    }))
    window.api.cohort.getVariants = getVariants as never
    window.api.cohort.getColumnMeta = vi.fn(async () => columnMeta) as never
    const host = mountInApp(CohortTable, {})
    return { host, params: () => getVariants.mock.calls.at(-1)?.[0] ?? {} }
  }
}

let pinia: Pinia
let host: VueWrapper

function mountInApp(component: unknown, props: Record<string, unknown>): VueWrapper {
  const App = defineComponent({
    setup: () => {
      void useTags().loadTags() // the view around the toolbar does it
      return () => h(components.VApp, () => h(component as never, props))
    }
  })
  return mount(App, {
    attachTo: document.body,
    global: {
      plugins: [vuetify, pinia, PiniaColada],
      provide: { [FiltersKey as symbol]: createFilters() },
      stubs: { CohortDataTable: DataTableStub, AnnotationDialogs: true, ColumnsDrawer: true }
    }
  })
}

/** Lets the 250 ms typing pause of the drawer fields pass. */
async function settle(): Promise<void> {
  await nextTick()
  await vi.advanceTimersByTimeAsync(600)
  await flushPromises()
}

async function openDrawer(): Promise<void> {
  host.findComponent({ name: 'SlimFilterToolbar' }).vm.$emit('open-filter-drawer')
  await settle()
  await host.find('[aria-label="Expand all"]').trigger('click')
  await settle()
}

function field(label: string): DOMWrapper<HTMLInputElement> {
  const input = host
    .findAllComponents({ name: 'VTextField' })
    .find((f) => f.props('label') === label)
  if (input === undefined) throw new Error(`no field "${label}"`)
  return input.find('input')
}

const chip = (text: string) => host.findAll('.v-chip').find((c) => c.text() === text)!

describe.each([
  ['case', CASE],
  ['cohort', COHORT]
])('filter drawer: %s', (view, harness) => {
  let params: () => Params

  async function open(columnMeta: ColumnFilterMeta[] = []): Promise<void> {
    ;({ host, params } = harness.mount(columnMeta))
    await settle()
    await openDrawer()
  }

  beforeEach(() => {
    vi.useFakeTimers()
    pinia = createPinia()
    setActivePinia(pinia)
    installCapabilities()
    resetAnalysisGroupsState()
    window.api = createMockApi() as unknown as typeof window.api
  })

  afterEach(() => {
    host.unmount()
    document.body.innerHTML = ''
    vi.useRealTimers()
  })

  it('types the gnomAD AF in percent, with the unit in the field, and sends the fraction', async () => {
    await open()
    await field('Max gnomAD AF').setValue('0.5')
    await settle()

    expect(params().gnomad_af_max).toBe(0.005)
    expect(
      host
        .findAllComponents({ name: 'VTextField' })
        .find((f) => f.props('label') === 'Max gnomAD AF')!
        .find('.v-text-field__suffix')
        .text()
    ).toBe('%')
    // The chip row of the toolbar and the hint name the same value.
    expect(host.text()).toContain('0.50%')
    expect(host.text()).toContain('= 0.005 in the gnomAD AF column')
  })

  it('reads a decimal comma as a decimal point', async () => {
    await open()
    await field('Max gnomAD AF').setValue('0,05')
    await settle()
    expect(params().gnomad_af_max).toBe(0.0005)
  })

  it('keeps the filter from before the edit for text that is no number, and says so', async () => {
    await open()
    await field('Max gnomAD AF').setValue('0.5')
    await field('Max gnomAD AF').trigger('blur')
    await settle()
    for (const text of ['1e', '1,000.5', '1.000,5']) {
      await field('Max gnomAD AF').setValue(text)
      await field('Max gnomAD AF').trigger('blur')
      await settle()
      expect(params().gnomad_af_max).toBe(0.005)
      expect(field('Max gnomAD AF').element.value).toBe(text)
      expect(host.text()).toContain('Enter a plain number')
      expect(host.text()).toContain('The filter stays at 0.5 %.')
    }
  })

  it('never filters by a part of unusable text', async () => {
    await open()
    for (const text of ['2', '2,', '2,0', '2,00', '2,000']) {
      await field('Max gnomAD AF').setValue(text)
    }
    await settle()
    expect(params().gnomad_af_max).toBeUndefined()
    expect(host.text()).toContain('The filter stays off.')
  })

  it('exposes the threshold presets as toggle buttons', async () => {
    await open()
    const pressed = host.findAll('.v-chip[aria-pressed]')
    expect(pressed.length).toBeGreaterThan(0)
    expect(pressed.every((chip) => chip.attributes('role') === 'button')).toBe(true)
  })

  it.each(['Max gnomAD AF', 'Min CADD score', 'Seen in at most N cases'])(
    '"Clear All" also clears unusable text and its error: %s',
    async (label) => {
      await open()
      await field(label).setValue('1,000.5')
      await settle()
      expect(host.find('.v-input--error').exists()).toBe(true)

      const clearAll = host.findAll('button').filter((b) => /^clear all$/i.test(b.text()))
      await clearAll.at(-1)!.trigger('click')
      await settle()
      expect(field(label).element.value).toBe('')
      expect(host.find('.v-input--error').exists()).toBe(false)
    }
  )

  it('never sends a CADD score the query refuses', async () => {
    await open()
    await field('Min CADD score').setValue('70')
    await settle()
    expect(params().cadd_min).toBe(DOMAIN_CONFIG.MAX_CADD_SCORE)
    expect(CohortSearchParamsSchema.safeParse(params()).success).toBe(true)
  })

  it('highlights the impact chip of an applied preset', async () => {
    const list = vi.fn(async () => [
      {
        id: 7,
        name: 'High impact',
        description: null,
        filterJson: { consequences: ['HIGH'] },
        kind: 'filter',
        isBuiltIn: false,
        isVisible: true,
        sortOrder: 1,
        createdAt: 0,
        updatedAt: 0
      }
    ])
    window.api.presets.list = list as never
    await open()
    await chip('High impact').trigger('click')
    await settle()
    expect(params().consequences).toEqual(['HIGH'])
    expect(chip('HIGH').classes()).toContain('v-chip--variant-flat')
    expect(chip('MOD').classes()).toContain('v-chip--variant-outlined')

    await chip('High impact').trigger('click')
    await settle()
    expect(params().consequences).toBeUndefined()
    expect(chip('HIGH').classes()).toContain('v-chip--variant-outlined')
  })

  it('shows a preset chip in the field, and turns it off again', async () => {
    await open()
    await chip('<= 0.1%').trigger('click')
    await settle()
    expect(params().gnomad_af_max).toBe(0.001)
    expect(field('Max gnomAD AF').element.value).toBe('0.1')

    await chip('<= 0.1%').trigger('click')
    await settle()
    expect(params().gnomad_af_max).toBeUndefined()
    expect(field('Max gnomAD AF').element.value).toBe('')
  })

  it('applies a gnomAD AF of 0 and shows its chip; an erased field is no filter', async () => {
    await open()
    await field('Max gnomAD AF').setValue('0')
    await settle()
    expect(params().gnomad_af_max).toBe(0)
    expect(host.find('.applied-filters-bar').text()).toMatch(/AF.*0\.00%/)

    await field('Max gnomAD AF').setValue('')
    await settle()
    expect(params().gnomad_af_max).toBeUndefined()
  })

  it('refuses a carrier frequency of 0 with a message', async () => {
    await open()
    await field('Max carrier frequency').setValue('0')
    await settle()
    expect(params().max_internal_af).toBeUndefined()
    expect(host.text()).toContain('0 % would hide every variant')

    await field('Max carrier frequency').setValue('5')
    await settle()
    expect(params().max_internal_af).toBe(0.05)
    expect(host.text()).not.toContain('0 % would hide every variant')
  })

  it('keeps a typed CADD next to the presets', async () => {
    await open()
    await chip('>= 20').trigger('click')
    await field('Min CADD score').setValue('22')
    await settle()
    expect(params().cadd_min).toBe(22)
  })

  it('has the same panels for what a case has', async () => {
    await open()
    const titles = host.findAll('.v-expansion-panel-title').map((t) => t.text())
    for (const panel of ['Tags', 'Annotations', 'Inheritance']) {
      expect(titles.some((title) => title.startsWith(panel))).toBe(true)
    }
    expect(host.find('[role="group"][aria-label="Annotation scope"]').exists()).toBe(true)
  })

  it('filters by any of the selected tags and names them on the chip', async () => {
    window.api.tags.list = vi.fn(async () => [
      { id: 4, name: 'Candidate', color: '#F44336', created_at: 0 },
      { id: 9, name: 'Reported', color: '#4CAF50', created_at: 0 }
    ]) as never
    await open()
    const select = host
      .findAllComponents({ name: 'VSelect' })
      .find((s) => s.props('placeholder') === 'Filter by tags...')!
    expect(select.props('items')).toHaveLength(2)
    select.vm.$emit('update:modelValue', [4, 9])
    await settle()
    expect(params().tag_ids).toEqual([4, 9])
    expect(CohortSearchParamsSchema.parse(params())).toMatchObject({ tag_ids: [4, 9] })
    expect(host.find('.applied-filters-bar').text()).toContain('Tags')

    await host.find('.applied-filters-bar .v-chip__close').trigger('click')
    await settle()
    expect(params().tag_ids).toBeUndefined()
  })

  it('sends the annotation scope with an annotation filter', async () => {
    await open()
    const scopeButton = (index: number) =>
      host.find('[role="group"][aria-label="Annotation scope"]').findAll('button')[index]
    const starred = host
      .findAll('.filter-drawer button, button')
      .find((b) => b.text() === 'Starred')!
    expect(starred.attributes('aria-pressed')).toBe('false')
    await starred.trigger('click')
    await scopeButton(0).trigger('click')
    await settle()
    expect(starred.attributes('aria-pressed')).toBe('true')
    expect(params().starred_only).toBe(true)
    // The case query reads its own annotations unless it is told otherwise.
    expect(params().annotation_scope ?? (view === 'case' ? 'case' : undefined)).toBe('case')

    await scopeButton(1).trigger('click')
    await settle()
    expect(params()).toMatchObject({ starred_only: true, annotation_scope: 'all' })
  })

  it('filters by genotype without a family; "Clear all" ends it', async () => {
    await open()
    await chip('HOM').trigger('click')
    await settle()
    expect(chip('HOM').attributes('aria-pressed')).toBe('true')
    expect(params().inheritance_modes).toEqual(['homozygous'])
    expect(host.find('.applied-filters-bar').text()).toContain('Inheritance')

    const clearAll = host.findAll('button').filter((b) => /^clear all$/i.test(b.text()))
    await clearAll.at(-1)!.trigger('click')
    await settle()
    expect(host.find('.applied-filters-bar').text()).not.toContain('Inheritance')
    expect(chip('HOM').attributes('aria-pressed')).toBe('false')
  })

  it('clearing the gene removes the filter and its Active mark', async () => {
    await open()
    const gene = host
      .findAllComponents({ name: 'VAutocomplete' })
      .find((a) => a.props('placeholder') === 'Search gene symbol (e.g. BRCA1)')!
    gene.vm.$emit('update:modelValue', 'BRCA1')
    await settle()
    expect(params().gene_symbol).toBe('BRCA1')
    const activeMarks = () => host.findAll('.v-expansion-panel-title .v-chip').length
    expect(activeMarks()).toBe(1)

    gene.vm.$emit('update:modelValue', null)
    await settle()
    expect(params().gene_symbol).toBeUndefined()
    expect(activeMarks()).toBe(0)
  })

  const options = (label: string): string[] =>
    host
      .findAllComponents(GroupedMultiSelect)
      .find((s) => s.props('label') === label)!
      .props('availableValues') as string[]

  it('offers the terms of joined consequences that no group has', async () => {
    await open([
      {
        key: 'func',
        dataType: 'text',
        distinctCount: 2,
        distinctValues: ['intron_variant&NMD_transcript_variant', 'custom_term']
      }
    ])
    expect(options('Consequence')).toEqual([
      'custom_term',
      'intron_variant',
      'NMD_transcript_variant'
    ])
  })

  it('offers the known ungrouped terms when the data has too many values to list', async () => {
    await open([{ key: 'func', dataType: 'text', distinctCount: 51 }])
    expect(options('Consequence')).toEqual(
      expect.arrayContaining(['intron_variant', '5_prime_UTR_variant', 'protein_altering_variant'])
    )
  })

  it('sends the impact chips and the specific consequences together', async () => {
    await open([
      {
        key: 'consequence',
        dataType: 'text',
        distinctCount: 2,
        distinctValues: ['HIGH', 'MODIFIER']
      }
    ])
    await chip('HIGH').trigger('click')
    const select = host
      .findAllComponents({ name: 'VSelect' })
      .find((s) => s.props('placeholder') === 'Specific consequences...')!
    expect(select.props('items')).toEqual(['HIGH', 'MODIFIER'])
    select.vm.$emit('update:modelValue', ['MODIFIER'])
    await settle()
    expect(params().consequences).toEqual(['HIGH', 'MODIFIER'])
  })

  it('"Clear all" in the applied filters returns focus to the search without its suggestions', async () => {
    await open()
    await field('Max gnomAD AF').setValue('0.5')
    await settle()
    const clear = host.findAll('.applied-filters-bar button').at(-1)!
    ;(clear.element as HTMLElement).focus()
    await clear.trigger('click')
    await settle()

    const search = host.find('.dsl-search-bar-wrapper input')
    expect(document.activeElement).toBe(search.element)
    expect(search.attributes('aria-expanded')).toBe('false')
    await search.trigger('click')
    expect(search.attributes('aria-expanded')).toBe('true')
  })
})
