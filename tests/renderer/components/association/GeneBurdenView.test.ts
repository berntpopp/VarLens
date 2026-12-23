import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

const mockCases = [{ id: 1, name: 'Case 1', status: 'affected', sex: 'M', cohortIds: [1] }]
const mockGroups = [{ id: 1, name: 'Group 1' }]

const mockLoadCasesWithMetadata = vi.fn().mockResolvedValue({
  cases: mockCases,
  cohortGroups: mockGroups
})

const mockRunAssociation = vi.fn()
const mockResumeAssociation = vi.fn()
const mockCancelAssociation = vi.fn()
const progressListeners = new Set<(progress: { completed: number; total: number }) => void>()

vi.mock('../../../../src/renderer/src/composables/useAssociation', () => ({
  useAssociation: () => ({
    runAssociation: mockRunAssociation,
    resumeAssociation: mockResumeAssociation,
    cancelAssociation: mockCancelAssociation,
    onAssociationProgress: (listener: (progress: { completed: number; total: number }) => void) => {
      progressListeners.add(listener)
      return () => progressListeners.delete(listener)
    },
    loadCasesWithMetadata: mockLoadCasesWithMetadata,
    loadConsequenceTerms: vi.fn().mockResolvedValue(['intron_variant']),
    unavailableReason: null
  })
}))

import GeneBurdenView from '../../../../src/renderer/src/components/association/GeneBurdenView.vue'
import AssociationConfigPanel from '../../../../src/renderer/src/components/association/AssociationConfigPanel.vue'
import { ASSOCIATION_UNTESTED_SUMMARY_TEXT } from '../../../../src/shared/config/domain.config'
import AssociationResultsTable from '../../../../src/renderer/src/components/association/AssociationResultsTable.vue'

const vuetify = createVuetify({ components, directives })

const CONFIG = {
  groupA_ids: [1],
  groupB_ids: [2, 3],
  primary_test: 'logistic_burden',
  weight_scheme: 'beta_maf',
  covariates: ['age'],
  filters: { gnomad_af_max: 0.01, clinvars: ['Pathogenic'], gene_list: ['BRCA1'] },
  max_threads: 4
}
const RESULT = {
  results: [],
  warnings: [],
  elapsed_ms: 1000,
  primary_test: 'logistic_burden',
  non_autosomal_variants: 0
}

describe('GeneBurdenView', () => {
  beforeEach(() => {
    mockResumeAssociation.mockReset().mockResolvedValue(null)
    mockCancelAssociation.mockReset()
  })
  it('mounts, loads cases into the config panel, and exposes refresh', async () => {
    const wrapper = mount(GeneBurdenView, {
      global: { plugins: [vuetify, createPinia()] }
    })

    await flushPromises()

    const panel = wrapper.findComponent(AssociationConfigPanel)
    expect(panel.exists()).toBe(true)
    expect(panel.props('allCases')).toEqual(mockCases)
    expect(panel.props('cohortGroups')).toEqual(mockGroups)
    expect(panel.props('consequenceTerms')).toEqual(['intron_variant'])

    const vm = wrapper.vm as unknown as { refresh: () => Promise<void> }
    expect(typeof vm.refresh).toBe('function')
    await vm.refresh()
    await flushPromises()
    expect(mockLoadCasesWithMetadata).toHaveBeenCalledTimes(2)
  })

  it('counts tested genes like the table and names the untested ones', async () => {
    const gene = (gene_symbol: string, n_variants: number, q_value: number | null = null) => ({
      gene_symbol,
      n_variants,
      sites_excluded: { missing_call: 0, conflicting_calls: 0, no_called_alleles: 0 },
      q_value,
      fisher: { p_value: null },
      logistic_burden: { p_value: null }
    })
    mockRunAssociation.mockResolvedValue({
      results: [gene('TESTED', 2, 0.2), gene('FAILED', 2), gene('EMPTY', 0)],
      warnings: [],
      elapsed_ms: 1000,
      primary_test: 'fisher',
      non_autosomal_variants: 0
    })
    const wrapper = mount(GeneBurdenView, {
      global: { plugins: [vuetify, createPinia()], stubs: { AssociationResultsTable: true } }
    })
    await flushPromises()
    wrapper.findComponent(AssociationConfigPanel).vm.$emit('run', CONFIG as never)
    await flushPromises()

    // The table gets every gene (it lists the tested ones and exports all with a status).
    const rows = wrapper.findComponent(AssociationResultsTable).props('results') as unknown[]
    expect(rows).toHaveLength(3)
    expect(wrapper.text()).toContain('2 genes tested')
    // The gene whose tests failed has no q-value and is not in the denominator.
    expect(wrapper.text().replace(/\s+/g, ' ')).toContain('FDR < 0.05 over 1 gene with a p-value')
    expect(wrapper.text()).toContain(`1 gene ${ASSOCIATION_UNTESTED_SUMMARY_TEXT}`)
  })

  it('says when the form no longer shows the settings of the result, and names those', async () => {
    mockRunAssociation.mockResolvedValue(RESULT)
    const wrapper = mount(GeneBurdenView, {
      global: { plugins: [vuetify, createPinia()], stubs: { AssociationResultsTable: true } }
    })
    await flushPromises()
    const notice = () => wrapper.find('[data-testid="analysis-settings"]')
    const panel = wrapper.findComponent(AssociationConfigPanel)
    panel.vm.groupAIds = [1, 5]
    panel.vm.groupBIds = [4]
    panel.vm.onColumnFiltersUpdate({ 'sv.support': { operator: '>=', value: 5 } })
    await flushPromises()
    expect(notice().exists()).toBe(false)
    panel.vm.handleRun()
    await flushPromises()
    expect(notice().exists()).toBe(false)

    panel.vm.groupAIds = [1]
    await flushPromises()
    expect(notice().text()).toContain('The form above now has other settings than this result.')
    expect(notice().text()).toContain('Group A: 2 cases (Case 1; no longer in the database: #5)')
    expect(notice().text()).toContain('>= 5')

    // Back to the settings of the result, chosen in another order.
    panel.vm.groupAIds = [5, 1]
    await flushPromises()
    expect(notice().exists()).toBe(false)
    panel.vm.onColumnFiltersUpdate({ 'sv.support': { operator: '>=', value: 6 } })
    await flushPromises()
    expect(notice().exists()).toBe(true)
    panel.vm.onColumnFiltersUpdate({ 'sv.support': { operator: '>=', value: 5 } })
    await flushPromises()
    expect(notice().exists()).toBe(false)
    panel.vm.filters.consequences = ['HIGH']
    await flushPromises()
    expect(notice().exists()).toBe(true)
  })

  describe('an analysis that another page started', () => {
    async function openPage() {
      let found: (run: unknown) => void = () => undefined
      let end: (result: unknown) => void = () => undefined
      mockResumeAssociation.mockImplementation((onFound: typeof found) => {
        found = onFound
        return new Promise((resolve) => (end = resolve))
      })
      const wrapper = mount(GeneBurdenView, {
        global: { plugins: [vuetify, createPinia()], stubs: { AssociationResultsTable: true } }
      })
      await flushPromises()
      const text = (): string => wrapper.text().replace(/\s+/g, ' ')
      return { wrapper, text, found: (run: unknown) => found(run), end: (r: unknown) => end(r) }
    }

    it('is shown with its progress, Cancel, its settings, and then its result', async () => {
      const { wrapper, text, found, end } = await openPage()
      found({ config: CONFIG, progress: { completed: 3, total: 9 } })
      await flushPromises()
      expect(text()).toContain('3 / 9 genes')
      for (const listener of progressListeners) listener({ completed: 7, total: 9 })
      await flushPromises()
      expect(text()).toContain('7 / 9 genes')

      const panel = wrapper.findComponent(AssociationConfigPanel)
      expect(panel.props('running')).toBe(true)
      expect(panel.vm.groupAIds).toEqual([1])
      // Cases 2 and 3 were deleted since: said, not silently dropped.
      expect(panel.vm.groupBIds).toEqual([])
      expect(wrapper.find('[data-testid="analysis-settings"]').text()).toContain(
        'Group A: 1 case (Case 1) · Group B: 2 cases (no longer in the database: #2, #3) · ' +
          'Primary test: Logistic burden · Weights: Beta(MAF; 1, 25) · Max gnomAD AF: 0.01 · ' +
          'Covariates: age · ClinVar: Pathogenic · Genes: BRCA1'
      )

      await wrapper
        .findAll('button')
        .find((button) => button.text() === 'Cancel')!
        .trigger('click')
      expect(mockCancelAssociation).toHaveBeenCalledTimes(1)
      end(RESULT)
      await flushPromises()
      expect(text()).toContain('Analysis complete')
      // The form cannot hold the deleted cases.
      expect(text()).toContain('The form above now has other settings than this result.')
      expect(wrapper.find('[data-testid="analysis-settings"]').exists()).toBe(true)
      expect(progressListeners.size).toBe(0)

      // The next analysis is this page's own.
      mockRunAssociation.mockResolvedValue(RESULT)
      panel.vm.handleRun()
      await flushPromises()
      expect(wrapper.find('[data-testid="analysis-settings"]').exists()).toBe(false)
    })

    it('is not cancelled by closing the page', async () => {
      const { wrapper, found } = await openPage()
      found({ config: CONFIG, progress: { completed: 0, total: 0 } })
      await flushPromises()
      wrapper.unmount()
      expect(mockCancelAssociation).not.toHaveBeenCalled()
      expect(progressListeners.size).toBe(0)
    })

    it('does not replace an analysis that was started here meanwhile', async () => {
      const { wrapper, text, found, end } = await openPage()
      mockRunAssociation.mockReturnValue(new Promise(() => undefined))
      wrapper.findComponent(AssociationConfigPanel).vm.$emit('run', CONFIG as never)
      found({ config: CONFIG, progress: { completed: 3, total: 9 } })
      end(RESULT)
      await flushPromises()
      expect(text()).toContain('0 / 0 genes')
      expect(text()).not.toContain('Analysis complete')
      expect(text()).not.toContain('This analysis was started before')
      wrapper.unmount()
    })
  })
})
