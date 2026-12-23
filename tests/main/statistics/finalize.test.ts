import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  emptyAssociationResults,
  finalizeAssociationResults
} from '../../../src/main/statistics/finalize'
import { failedGeneAssociation } from '../../../src/main/statistics/gene-tests'
import {
  ASSOCIATION_GENE_FAILED,
  ASSOCIATION_UNMATCHED_GENES_TEXT,
  ASSOCIATION_WARNING_TEXT,
  untestedGeneReason
} from '../../../src/shared/config/domain.config'
import type { AssociationConfig, GeneAssociationResult } from '../../../src/main/statistics/types'

const config: AssociationConfig = {
  groupA_ids: [],
  groupB_ids: [],
  primary_test: 'logistic_burden',
  weight_scheme: 'uniform',
  covariates: [],
  filters: {},
  max_threads: 1
}

function geneWithWarning(warning: string): GeneAssociationResult {
  return {
    gene_symbol: 'GENE1',
    n_variants: 1,
    sites_excluded: { missing_call: 0, conflicting_calls: 0, no_called_alleles: 0 },
    groupA_carriers: 0,
    groupB_carriers: 0,
    groupA_total: 1,
    groupB_total: 1,
    fisher: {
      p_value: null,
      odds_ratio: null,
      odds_ratio_infinite: false,
      ci_lower: null,
      ci_upper: null
    },
    logistic_burden: {
      p_value: null,
      beta: null,
      se: null,
      wald_ci_lower: null,
      wald_ci_upper: null,
      warning
    }
  }
}

describe('finalizeAssociationResults warnings', () => {
  it.each(Object.entries(ASSOCIATION_WARNING_TEXT))('reports %s as a sentence', (code, text) => {
    const { warnings } = finalizeAssociationResults([geneWithWarning(code)], config, Date.now())
    expect(warnings).toEqual([`GENE1: ${text}`])
  })

  it('passes an unknown code through unchanged', () => {
    const { warnings } = finalizeAssociationResults([geneWithWarning('NEW_CODE')], config, 0)
    expect(warnings).toEqual(['GENE1: NEW_CODE'])
  })

  it('names an untested gene with its reason instead of a logistic code', () => {
    const untested = {
      ...geneWithWarning('ZERO_BURDEN'),
      n_variants: 0,
      sites_excluded: { missing_call: 1, conflicting_calls: 0, no_called_alleles: 0 }
    }
    const { warnings } = finalizeAssociationResults([untested], config, 0)
    expect(warnings).toEqual([`GENE1: ${untestedGeneReason(untested.sites_excluded)}`])
  })

  it('has a text for every code burden.ts can return', () => {
    const source = readFileSync(
      resolve(__dirname, '../../../src/main/statistics/burden.ts'),
      'utf8'
    )
    const codes = [...source.matchAll(/'([A-Z]+_[A-Z_]+)'/g)].map((match) => match[1])
    expect(codes).toContain('SINGLE_GROUP')
    for (const code of codes) expect(ASSOCIATION_WARNING_TEXT).toHaveProperty(code)
  })

  it('a gene whose tests failed is listed with a warning and not counted in the FDR', () => {
    const gene = (gene_symbol: string, p_value: number): GeneAssociationResult => {
      const row = geneWithWarning('')
      return { ...row, gene_symbol, logistic_burden: { ...row.logistic_burden, p_value } }
    }
    const failed = failedGeneAssociation({
      gene_symbol: 'BROKEN',
      groupA_carrier_count: 2,
      groupA_non_carrier_count: 3,
      groupB_carrier_count: 0,
      groupB_non_carrier_count: 5,
      sites_excluded: { missing_call: 0, conflicting_calls: 0, no_called_alleles: 0 },
      variant_mafs: [],
      variant_cadds: [],
      calls: new Uint32Array()
    })
    const { results, warnings } = finalizeAssociationResults(
      [gene('A', 0.01), failed, gene('B', 0.03)],
      config,
      0
    )
    // Two genes with a p-value: q(A) = 0.01 * 2 / 1, q(B) = 0.03 * 2 / 2.
    expect(results.map((r) => [r.gene_symbol, r.q_value])).toEqual([
      ['A', 0.02],
      ['B', 0.03],
      ['BROKEN', null]
    ])
    expect(results[2]).toMatchObject({ groupA_carriers: 2, groupA_total: 5, groupB_total: 5 })
    expect(warnings).toEqual([`BROKEN: ${ASSOCIATION_WARNING_TEXT[ASSOCIATION_GENE_FAILED]}`])
  })

  it('gives ties and warnings a fixed order by gene name, not by when a gene was tested', () => {
    const gene = (gene_symbol: string, p_value: number | null): GeneAssociationResult => {
      const row = geneWithWarning(p_value === null ? 'SINGLE_GROUP' : '')
      return { ...row, gene_symbol, logistic_burden: { ...row.logistic_burden, p_value } }
    }
    const tested = [gene('b', 0.5), gene('Z2', null), gene('B', 0.5), gene('Z1', null)]
    tested.push(gene('a', 0.5), gene('LAST', 0.1))
    for (const raw of [tested, [...tested].reverse()]) {
      const { results, warnings } = finalizeAssociationResults(raw, config, 0)
      expect(results.map((r) => r.gene_symbol)).toEqual(['LAST', 'B', 'a', 'b', 'Z1', 'Z2'])
      expect(warnings.map((text) => text.split(':')[0])).toEqual(['Z1', 'Z2'])
    }
  })

  it('reports the listed genes that match nothing, also when no gene is left', () => {
    const notes = { non_autosomal_variants: 0, unmatched_genes: ['BRAC1', 'TP35'] }
    const text = `2 ${ASSOCIATION_UNMATCHED_GENES_TEXT}: BRAC1, TP35`
    expect(finalizeAssociationResults([], config, 0, notes).warnings).toEqual([text])
    expect(emptyAssociationResults(config, 'No genes', 0, notes).warnings).toEqual([
      'No genes',
      text
    ])
  })
})
