/**
 * Tests for AssociationConfigPanel.vue after the Task 13 migration to the
 * shared FilterState contract.
 *
 * These tests verify three things:
 * 1. The panel mounts cleanly (no composable wiring errors from createFilters).
 * 2. handleRun emits a `run` config whose `filters` object is in the
 *    FilterIpcParams shape (snake_case keys, only non-empty fields) and whose
 *    gene_list field is merged in from the panel-local parsedGeneList.
 * 3. FilterTypeNarrowingChip is mounted unconditionally, and
 *    ExtensionColumnFilters is mounted only when either group has cases.
 *
 * `window.api.variants` is mocked because ExtensionColumnFilters calls
 * `ensureTypesPresent`/`getColumnMeta` at mount, which would otherwise hit
 * window.api IPC that isn't available in a Vitest unit test environment.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises, type DOMWrapper, type VueWrapper } from '@vue/test-utils'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import { createQueryPinia, queryPlugins } from '../../helpers/with-queries'

import AssociationConfigPanel from '../../../../src/renderer/src/components/association/AssociationConfigPanel.vue'
import GroupedMultiSelect from '../../../../src/renderer/src/components/GroupedMultiSelect.vue'

const vuetify = createVuetify({ components, directives })

interface FilterStateShape {
  maxGnomadAf: number | null
  minCadd: number | null
  consequences: string[]
  funcs: string[]
  columnFilters: Record<string, unknown>
}

// Vue auto-unwraps refs exposed via defineExpose for template and vm access,
// so `vm.filters` is the FilterState object itself (not the wrapping ref).
interface PanelVm {
  groupAIds: number[]
  groupBIds: number[]
  filters: FilterStateShape
  geneListText: string
  handleRun: () => void
  scopeCaseIds: number[]
}

function mountPanel(
  props: {
    allCases?: Array<{
      id: number
      name: string
      status: string | null
      sex: string | null
      cohortIds: number[]
    }>
    cohortGroups?: Array<{ id: number; name: string }>
    consequenceTerms?: string[]
    running?: boolean
    hasResults?: boolean
  } = {}
): ReturnType<typeof mount> {
  return mount(AssociationConfigPanel, {
    global: { plugins: [vuetify, ...queryPlugins(createQueryPinia())] },
    props: {
      allCases: props.allCases ?? [],
      cohortGroups: props.cohortGroups ?? [],
      consequenceTerms: props.consequenceTerms,
      running: props.running ?? false,
      hasResults: props.hasResults ?? false
    }
  })
}

function chip(wrapper: VueWrapper, label: string): DOMWrapper<Element> {
  return wrapper.findAll('.v-chip').find((c) => c.text() === label)!
}

describe('AssociationConfigPanel (post-migration to shared FilterState)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // ExtensionColumnFilters asks which variant types the scope has.
    Object.assign(window, {
      api: { variants: { typesPresent: vi.fn().mockResolvedValue([]), columnMeta: vi.fn() } }
    })
  })

  it('mounts without errors', () => {
    const wrapper = mountPanel()
    expect(wrapper.exists()).toBe(true)
    // Shared FilterState is wired up — the filters ref exposed via
    // defineExpose must be present with its default empty shape.
    const vm = wrapper.vm as unknown as PanelVm
    expect(vm.filters.maxGnomadAf).toBeNull()
    expect(vm.filters.minCadd).toBeNull()
    expect(vm.filters.funcs).toEqual([])
    expect(vm.filters.columnFilters).toEqual({})
  })

  it('emits run config with filters in FilterIpcParams shape', async () => {
    const wrapper = mountPanel({
      allCases: [
        { id: 1, name: 'c1', status: null, sex: null, cohortIds: [] },
        { id: 2, name: 'c2', status: null, sex: null, cohortIds: [] },
        { id: 3, name: 'c3', status: null, sex: null, cohortIds: [] },
        { id: 4, name: 'c4', status: null, sex: null, cohortIds: [] }
      ]
    })

    const vm = wrapper.vm as unknown as PanelVm
    vm.groupAIds.push(1, 2)
    vm.groupBIds.push(3, 4)
    vm.filters.maxGnomadAf = 0.01
    vm.filters.minCadd = 20
    vm.filters.funcs = ['missense_variant']
    vm.geneListText = 'BRCA1, TP53'
    await wrapper.vm.$nextTick()

    vm.handleRun()

    const runEmit = wrapper.emitted('run')
    expect(runEmit).toBeTruthy()
    expect(runEmit!.length).toBe(1)

    const config = runEmit![0]![0] as {
      groupA_ids: number[]
      groupB_ids: number[]
      primary_test: string
      weight_scheme: string
      covariates: string[]
      filters: {
        gnomad_af_max?: number
        cadd_min?: number
        funcs?: string[]
        gene_list?: string[]
        column_filters?: Record<string, unknown>
      }
      max_threads: number
    }

    expect(config.groupA_ids).toEqual([1, 2])
    expect(config.groupB_ids).toEqual([3, 4])
    // buildIpcParams produces snake_case keys
    expect(config.filters.gnomad_af_max).toBe(0.01)
    expect(config.filters.cadd_min).toBe(20)
    expect(config.filters.funcs).toEqual(['missense_variant'])
    // gene_list is panel-local, merged into the IPC payload by handleRun
    expect(config.filters.gene_list).toEqual(['BRCA1', 'TP53'])
    // column_filters not present because filters.columnFilters is empty
    expect(config.filters.column_filters).toBeUndefined()
  })

  it('merges extension column filters into the IPC payload', async () => {
    const wrapper = mountPanel({
      allCases: [
        { id: 1, name: 'c1', status: null, sex: null, cohortIds: [] },
        { id: 2, name: 'c2', status: null, sex: null, cohortIds: [] }
      ]
    })

    const vm = wrapper.vm as unknown as PanelVm
    vm.groupAIds.push(1)
    vm.groupBIds.push(2)
    vm.filters.columnFilters = {
      'sv.length': { operator: 'gte', value: 1000 }
    }
    await wrapper.vm.$nextTick()

    vm.handleRun()

    const runEmit = wrapper.emitted('run')
    const config = runEmit![0]![0] as {
      filters: { column_filters?: Record<string, unknown> }
    }
    expect(config.filters.column_filters).toEqual({
      'sv.length': { operator: 'gte', value: 1000 }
    })
  })

  it('mounts FilterTypeNarrowingChip', async () => {
    const wrapper = mountPanel()
    await flushPromises()
    const chip = wrapper.findComponent({ name: 'FilterTypeNarrowingChip' })
    expect(chip.exists()).toBe(true)
  })

  it('does NOT mount ExtensionColumnFilters when both groups are empty', async () => {
    const wrapper = mountPanel()
    await flushPromises()
    const vm = wrapper.vm as unknown as PanelVm
    expect(vm.scopeCaseIds).toEqual([])
    const extFilters = wrapper.findComponent({ name: 'ExtensionColumnFilters' })
    expect(extFilters.exists()).toBe(false)
  })

  it('scopeCaseIds is the deduplicated union of group A and group B', async () => {
    const wrapper = mountPanel({
      allCases: [
        { id: 1, name: 'c1', status: null, sex: null, cohortIds: [] },
        { id: 2, name: 'c2', status: null, sex: null, cohortIds: [] },
        { id: 3, name: 'c3', status: null, sex: null, cohortIds: [] }
      ]
    })

    const vm = wrapper.vm as unknown as PanelVm
    vm.groupAIds.push(1, 2)
    vm.groupBIds.push(2, 3) // overlap on id=2
    await wrapper.vm.$nextTick()

    const union = [...vm.scopeCaseIds].sort((a, b) => a - b)
    expect(union).toEqual([1, 2, 3])
  })

  // The chips used to fill the exact-match consequence list with the terms of a filter group,
  // which misses every variant of that impact whose term is not in the group.
  it('impact chips filter on the impact column and leave the consequence selection alone', async () => {
    const wrapper = mountPanel()
    const vm = wrapper.vm as unknown as PanelVm
    vm.groupAIds.push(1)
    vm.groupBIds.push(2)
    vm.filters.funcs = ['splice_region_variant']
    await wrapper.vm.$nextTick()

    await chip(wrapper, 'HIGH').trigger('click')
    await chip(wrapper, 'MOD').trigger('click')
    expect(vm.filters.consequences).toEqual(['HIGH', 'MODERATE'])
    expect(vm.filters.funcs).toEqual(['splice_region_variant'])

    vm.handleRun()
    expect(wrapper.emitted('run')![0]![0]).toMatchObject({
      filters: { consequences: ['HIGH', 'MODERATE'], funcs: ['splice_region_variant'] }
    })

    await chip(wrapper, 'HIGH').trigger('click')
    await chip(wrapper, 'MOD').trigger('click')
    expect(vm.filters.consequences).toEqual([])
    expect(vm.filters.funcs).toEqual(['splice_region_variant'])
  })

  it('offers the consequence terms it is given besides those of the filter groups', () => {
    const wrapper = mountPanel({ consequenceTerms: ['intron_variant', 'missense_variant'] })
    expect(wrapper.findComponent(GroupedMultiSelect).props('availableValues')).toEqual([
      'intron_variant',
      'missense_variant'
    ])
  })

  it('sends listed genes as typed, once each regardless of case', async () => {
    const wrapper = mountPanel()
    const vm = wrapper.vm as unknown as PanelVm
    vm.groupAIds.push(1)
    vm.groupBIds.push(2)
    vm.geneListText = 'C9orf72, brca1\n BRCA1 ;TP53,,'
    await wrapper.vm.$nextTick()
    vm.handleRun()
    expect(wrapper.emitted('run')![0]![0]).toMatchObject({
      filters: { gene_list: ['C9orf72', 'brca1', 'TP53'] }
    })
  })

  it('AF preset deselection clears filters.maxGnomadAf', async () => {
    const wrapper = mountPanel()
    const vm = wrapper.vm as unknown as PanelVm

    await chip(wrapper, '<= 1%').trigger('click')
    expect(vm.filters.maxGnomadAf).toBe(0.01)

    // Deselect → should clear to null
    await chip(wrapper, '<= 1%').trigger('click')
    expect(vm.filters.maxGnomadAf).toBeNull()
  })

  it('CADD preset deselection clears filters.minCadd', async () => {
    const wrapper = mountPanel()
    const vm = wrapper.vm as unknown as PanelVm

    await chip(wrapper, '>= 20').trigger('click')
    expect(vm.filters.minCadd).toBe(20)

    // Deselect → clears to null
    await chip(wrapper, '>= 20').trigger('click')
    expect(vm.filters.minCadd).toBeNull()
  })

  it('does not run while a number field holds unusable text, and names the field', async () => {
    const wrapper = mountPanel()
    const vm = wrapper.vm as unknown as PanelVm
    vm.groupAIds.push(1)
    vm.groupBIds.push(2)
    const cadd = wrapper
      .findAllComponents({ name: 'VTextField' })
      .find((f) => f.props('label') === 'Min CADD score')!
      .find('input')
    const run = () =>
      wrapper
        .findAllComponents({ name: 'VBtn' })
        .find((b) => b.text() === 'Run Analysis')!
        .props('disabled')
    await cadd.setValue('2')
    expect(run()).toBe(false)
    await cadd.setValue('2,000')
    expect(run()).toBe(true)
    expect(vm.filters.minCadd).toBeNull()
    expect(wrapper.text()).toContain('Correct first: Min CADD score')
    await cadd.setValue('20')
    expect(run()).toBe(false)
  })

  it('restores the settings of an earlier run: running again sends the same ones', async () => {
    const allCases = [1, 2, 3].map((id) => ({
      id,
      name: `c${id}`,
      status: null,
      sex: null,
      cohortIds: []
    }))
    const wrapper = mountPanel({ allCases })
    const config = {
      groupA_ids: [1],
      groupB_ids: [2, 3],
      primary_test: 'logistic_burden' as const,
      weight_scheme: 'beta_maf_cadd' as const,
      covariates: ['sex'],
      filters: {
        gnomad_af_max: 0.01,
        cadd_min: 20,
        consequences: ['HIGH'],
        funcs: ['missense_variant'],
        gene_list: ['BRCA1', 'C9orf72'],
        column_filters: { 'sv.sv_length': { operator: '>=' as const, value: 50 } }
      },
      max_threads: 4
    }
    const vm = wrapper.vm as unknown as PanelVm & { restore: (value: unknown) => void }
    vm.restore(config)
    await flushPromises()
    vm.handleRun()
    expect(wrapper.emitted('run')).toEqual([[config]])

    // A case that was deleted since then cannot be selected.
    vm.restore({ ...config, groupB_ids: [2, 99] })
    expect(vm.groupBIds).toEqual([2])
  })
})
