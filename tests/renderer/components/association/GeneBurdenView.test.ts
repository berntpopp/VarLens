import { describe, expect, it, vi } from 'vitest'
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

vi.mock('../../../../src/renderer/src/composables/useAssociation', () => ({
  useAssociation: () => ({
    runAssociation: mockRunAssociation,
    cancelAssociation: vi.fn(),
    onAssociationProgress: vi.fn(() => () => {}),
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

describe('GeneBurdenView', () => {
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
    wrapper.findComponent(AssociationConfigPanel).vm.$emit('run', {})
    await flushPromises()

    // The table gets every gene (it lists the tested ones and exports all with a status).
    const rows = wrapper.findComponent(AssociationResultsTable).props('results') as unknown[]
    expect(rows).toHaveLength(3)
    expect(wrapper.text()).toContain('2 genes tested')
    // The gene whose tests failed has no q-value and is not in the denominator.
    expect(wrapper.text().replace(/\s+/g, ' ')).toContain('FDR < 0.05 over 1 gene with a p-value')
    expect(wrapper.text()).toContain(`1 gene ${ASSOCIATION_UNTESTED_SUMMARY_TEXT}`)
  })
})
