/** The "Active Filters" section must name every filter that restricts the rows. */
import { describe, expect, it } from 'vitest'

import {
  caseFilterRows,
  cohortExportInfoRows,
  cohortFilterRows,
  type CaseExportFilters
} from '../../../src/shared/export/filter-summary'
import type { CohortSearchParams } from '../../../src/shared/types/cohort'

/** One restricting value per filter; a new filter must be added here and labelled. */
const EVERY_CASE_FILTER: Required<CaseExportFilters> = {
  case_id: 1,
  gene_symbol: 'BRCA1',
  consequence: 'HIGH',
  consequences: ['HIGH', 'MODERATE'],
  funcs: ['stop_gained'],
  clinvars: ['Pathogenic'],
  gnomad_af_max: 0.01,
  cadd_min: 20,
  search_query: 'frameshift',
  chr: '17',
  pos: 41_276_045,
  ref: 'C',
  alt: 'T',
  tag_ids: [11],
  starred_only: true,
  has_comment: true,
  acmg_classifications: ['Pathogenic'],
  column_filters: { qual: { operator: '>=', value: 30, includeEmpty: false } },
  annotation_scope: 'all',
  panel_intervals: [{ chr: '17', start: 1, end: 2 }],
  active_panel_ids: [3, 7],
  panel_padding_bp: 5000,
  max_internal_af: 0.05,
  carrier_count_max: 2,
  inheritance_modes: ['de_novo'],
  analysis_group_id: 4,
  consider_phasing: true,
  de_novo_min_gq: 20,
  de_novo_min_dp: 10,
  de_novo_min_ab: 0.25,
  de_novo_max_parent_ab: 0.05,
  variant_type: 'snv',
  exact_variant_type: true
}

const EVERY_COHORT_FILTER: Required<CohortSearchParams> = {
  search_term: 'BRCA*',
  sort_by: 'gene_symbol',
  sort_order: 'asc',
  limit: 50,
  offset: 100,
  gene_symbol: 'BRCA1',
  consequences: ['HIGH'],
  funcs: ['stop_gained'],
  clinvars: ['Pathogenic'],
  gnomad_af_max: 0.01,
  cadd_min: 20,
  max_internal_af: 0.0001,
  carrier_count_min: 2,
  carrier_count_max: 5,
  starred_only: true,
  has_comment: true,
  unreviewed_hot: true,
  tag_ids: [11, 12],
  annotation_scope: 'case',
  inheritance_modes: ['de_novo', 'homozygous'],
  analysis_group_id: 4,
  consider_phasing: true,
  de_novo_min_gq: 20,
  de_novo_min_dp: 10,
  de_novo_min_ab: 0.25,
  de_novo_max_parent_ab: 0.05,
  acmg_classifications: ['Pathogenic'],
  column_filters: { cadd_phred: { operator: '>=', value: 38 } },
  active_panel_ids: [3],
  panel_padding_bp: 0,
  panel_intervals: [{ chr: '17', start: 1, end: 2 }],
  genome_build: 'GRCh38',
  variant_type: 'snv',
  _count_needed: false,
  cursor: 'x'
}

describe('caseFilterRows', () => {
  it('names every active filter', () => {
    expect(caseFilterRows(EVERY_CASE_FILTER)).toEqual([
      ['Variant Type', 'snv'],
      ['Exact Variant Type', 'Yes'],
      ['Gene', 'BRCA1'],
      ['Impact Levels', 'HIGH, MODERATE'],
      ['Consequences', 'stop_gained'],
      ['ClinVar', 'Pathogenic'],
      ['Max gnomAD AF', 0.01],
      ['Max Internal AF', 0.05],
      ['Max Carrier Cases', 2],
      ['Min CADD', 20],
      ['Inheritance Modes', 'de_novo'],
      ['Analysis Group ID', 4],
      ['Consider Phasing', 'Yes'],
      ['De Novo Min GQ', 20],
      ['De Novo Min DP', 10],
      ['De Novo Min Allele Balance', 0.25],
      ['De Novo Max Parent Allele Balance', 0.05],
      ['ACMG Classifications', 'Pathogenic'],
      ['Tag IDs', '11'],
      ['Starred Only', 'Yes'],
      ['Has Comment', 'Yes'],
      ['Star / Comment / ACMG Scope', 'This case or global'],
      ['Active Panel IDs', '3, 7'],
      ['Panel Padding (bp)', 5000],
      ['Search Query', 'frameshift'],
      ['Chromosome', '17'],
      ['Position', 41_276_045],
      ['Reference Allele', 'C'],
      ['Alternate Allele', 'T'],
      ['Column: Quality', '>= 30']
    ])
  })

  it('leaves out values that restrict nothing', () => {
    expect(
      caseFilterRows({
        gene_symbol: '',
        consequences: [],
        starred_only: false,
        max_internal_af: 0,
        annotation_scope: 'case',
        panel_padding_bp: 5000,
        de_novo_min_gq: 20,
        column_filters: {
          gene_symbol: { operator: 'like', value: ' ' },
          func: { operator: 'in', value: [] }
        }
      })
    ).toEqual([])
    // The case query does apply a gnomAD limit of 0.
    expect(caseFilterRows({ gnomad_af_max: 0 })).toEqual([['Max gnomAD AF', 0]])
  })

  it('says for a range whether rows without a value were kept', () => {
    expect(
      caseFilterRows({
        column_filters: {
          cadd: { operator: '>=', value: 38 },
          'sv.support': { operator: '>', value: 3 },
          qual: { operator: 'between', value: [1, 9], includeEmpty: false },
          clinvar: { operator: 'is_null', value: '' },
          'info.DP': { operator: 'in', value: ['1', '2'] }
        }
      }).map((row) => row[1])
    ).toEqual(['>= 38 (or no value)', '> 3', 'between 1 and 9', 'has no value', 'one of 1, 2'])
  })

  it('names the annotation scope for a comment filter too', () => {
    expect(caseFilterRows({ has_comment: true, annotation_scope: 'case' })).toEqual([
      ['Has Comment', 'Yes'],
      ['Star / Comment / ACMG Scope', 'This case only']
    ])
  })
})

describe('cohortFilterRows', () => {
  it('names every active filter', () => {
    expect(cohortFilterRows(EVERY_COHORT_FILTER)).toEqual([
      ['Genome Build', 'GRCh38'],
      ['Variant Type', 'snv'],
      ['Search Term', 'BRCA*'],
      ['Gene', 'BRCA1'],
      ['Impact Levels', 'HIGH'],
      ['Consequences', 'stop_gained'],
      ['ClinVar', 'Pathogenic'],
      ['Max gnomAD AF', 0.01],
      ['Min CADD', 20],
      ['Max Internal Frequency', '0.01%'],
      ['Min Carrier Count', 2],
      ['Max Carrier Cases', 5],
      ['Active Panel IDs', '3'],
      ['Panel Padding (bp)', 0],
      ['Inheritance Modes', 'de_novo, homozygous'],
      ['Analysis Group ID', 4],
      ['Consider Phasing', 'Yes'],
      ['De Novo Min GQ', 20],
      ['De Novo Min DP', 10],
      ['De Novo Min Allele Balance', 0.25],
      ['De Novo Max Parent Allele Balance', 0.05],
      ['ACMG Classifications', 'Pathogenic'],
      ['Tag IDs', '11, 12'],
      ['Starred Only', 'Yes'],
      ['Has Comment', 'Yes'],
      ['Star / Comment / ACMG Scope', 'Own annotation of a carrier'],
      ['Unreviewed High-Impact / ClinVar P/LP Only', 'Yes'],
      ['Column: CADD', '>= 38 (or no value)']
    ])
  })

  it('lists a gnomAD limit of 0, but not a carrier frequency of 0, which is no filter', () => {
    expect(cohortFilterRows({ gnomad_af_max: 0 })).toEqual([['Max gnomAD AF', 0]])
    expect(cohortFilterRows({ max_internal_af: 0 })).toEqual([])
  })
})

describe('cohortExportInfoRows', () => {
  it('states that no filter was active', () => {
    const rows = cohortExportInfoRows({}, { rowCount: 3, truncated: false }, 2)
    expect(rows.slice(-2)).toEqual([['Active Filters'], ['None']])
    expect(rows.flat()).not.toContain('Truncated')
  })

  it('counts the shortened cells only when there are any', () => {
    const label = (shortenedCells?: number): unknown =>
      cohortExportInfoRows({}, { rowCount: 3, truncated: false, shortenedCells }).find(
        ([name]) => name === 'Shortened Cells'
      )?.[1]
    expect(label()).toBeUndefined()
    expect(label(1234)).toMatch(/^1,234 cell\(s\).*32,767 characters.*"\[Shortened"/)
  })
})
