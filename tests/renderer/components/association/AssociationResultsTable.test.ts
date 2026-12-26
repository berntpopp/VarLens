import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import AssociationResultsTable from '../../../../src/renderer/src/components/association/AssociationResultsTable.vue'
import {
  BURDEN_METHOD_NOTE,
  BURDEN_REFERENCE_NOTE
} from '../../../../src/renderer/src/utils/association-results'

const vuetify = createVuetify({ components, directives })

const result = {
  gene_symbol: 'GENE1',
  n_variants: 2,
  sites_excluded: { missing_call: 2, conflicting_calls: 1, no_called_alleles: 0 },
  groupA_carriers: 3,
  groupB_carriers: 1,
  groupA_total: 5,
  groupB_total: 5,
  fisher: {
    p_value: 0.04,
    odds_ratio: 6,
    odds_ratio_infinite: false,
    ci_lower: null,
    ci_upper: null
  },
  logistic_burden: {
    p_value: 0.03,
    beta: 1.2,
    se: 0.5,
    wald_ci_lower: 0.2,
    wald_ci_upper: 2.2
  },
  q_value: 0.08
}

describe('AssociationResultsTable', () => {
  it('states the reference assumption and shows the excluded sites of each gene', () => {
    const wrapper = mount(AssociationResultsTable, {
      global: { plugins: [vuetify, createPinia()] },
      props: { results: [result], primaryTest: 'fisher' }
    })

    expect(wrapper.get('[data-testid="burden-reference-note"]').text()).toBe(
      `${BURDEN_REFERENCE_NOTE} ${BURDEN_METHOD_NOTE}`
    )
    const excluded = wrapper.get('[data-testid="sites-excluded"]')
    expect(excluded.text()).toBe('3')
    expect(excluded.attributes('title')).toBe(
      'Missing call: 2, conflicting calls: 1, no called alleles: 0'
    )
    expect(wrapper.find('[data-testid="burden-non-autosomal-note"]').exists()).toBe(false)
  })

  it('an empty result on chrX says why it is empty', () => {
    const wrapper = mount(AssociationResultsTable, {
      global: { plugins: [vuetify, createPinia()] },
      props: { results: [], primaryTest: 'fisher', nonAutosomalVariants: 2 }
    })
    expect(wrapper.get('[data-testid="burden-non-autosomal-note"]').text()).toBe(
      '2 qualifying variants were left out because they are not on chromosomes 1-22.'
    )
  })

  it('lists only tested genes; untested ones stay in the export with their reason', () => {
    const untested = { ...result, gene_symbol: 'UNTESTED1', n_variants: 0 }
    const wrapper = mount(AssociationResultsTable, {
      global: { plugins: [vuetify, createPinia()] },
      props: { results: [result, untested], primaryTest: 'fisher' }
    })
    expect(wrapper.text()).toContain(result.gene_symbol)
    expect(wrapper.text()).not.toContain('UNTESTED1')
  })

  it('shows a gene whose tests failed with the reason, after the genes with a q-value', () => {
    const none = {
      p_value: null,
      beta: null,
      se: null,
      wald_ci_lower: null,
      wald_ci_upper: null
    }
    const failed = {
      ...result,
      gene_symbol: 'BROKEN',
      fisher: { ...result.fisher, p_value: null },
      logistic_burden: { ...none, warning: 'GENE_FAILED' },
      q_value: null
    }
    const best = { ...result, gene_symbol: 'BEST', q_value: 0.01 }
    const wrapper = mount(AssociationResultsTable, {
      global: { plugins: [vuetify, createPinia()] },
      props: { results: [failed, result, best], primaryTest: 'fisher' }
    })
    expect(wrapper.findAll('.gene-symbol').map((cell) => cell.text())).toEqual([
      'BEST',
      'GENE1',
      'BROKEN'
    ])
    const missing = wrapper.findAll('[data-testid="burden-missing"]')
    expect(missing.map((icon) => icon.attributes('title'))).toEqual([
      expect.stringContaining('the tests failed')
    ])
  })
})
