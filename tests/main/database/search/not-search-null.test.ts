/**
 * `NOT` search and unannotated variants: "not X" must keep every variant that
 * does not match X, including those without a gene, OMIM number or HGVS text.
 * A bare `NOT (NULL)` is NULL in SQL and dropped them.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DatabaseService } from '../../../../src/main/database'

const VARIANTS = [
  // pos, gene, impact, omim, cdna, aa_change
  [1, 'TTN', 'HIGH', '188840', 'c.1A>G', 'p.M1V'],
  [2, 'BRCA1', 'HIGH', null, 'c.5A>G', 'p.K2R'], // no OMIM number
  [3, 'NPHS1', 'HIGH', '602716', 'c.9A>G', null], // no protein change
  [4, null, null, null, null, null] // intergenic
] as const

const CASES: Array<[string, number[]]> = [
  ['TTN', [1]],
  ['NOT TTN', [2, 3, 4]],
  ['NOT NOT TTN', [1]],
  ['HIGH AND NOT TTN', [2, 3]],
  ['BRCA1 OR NOT HIGH', [2, 4]],
  ['NOT (TTN OR BRCA1)', [3, 4]],
  ['NOT c.1A>G', [2, 3, 4]],
  ['NOT p.M1V', [2, 3, 4]],
  ['NOT (HIGH AND NOT p.M1V)', [1, 4]],
  ['NOT 188840', [2, 3, 4]],
  ['NOT 1:3', [1, 2, 4]]
]

describe('NOT search keeps variants without the searched annotation', () => {
  let db: DatabaseService
  let caseId: number

  beforeAll(() => {
    db = new DatabaseService(':memory:')
    caseId = db.cases.createCase('not-search', '/x.vcf', 1)
    db.variants.insertVariantsBatch(
      caseId,
      VARIANTS.map(([pos, gene_symbol, consequence, omim_mim_number, cdna, aa_change]) => ({
        chr: 'chr1',
        pos,
        ref: 'A',
        alt: 'G',
        gene_symbol,
        consequence,
        omim_mim_number,
        cdna,
        aa_change,
        gt_num: '0/1',
        gnomad_af: null,
        cadd: null,
        clinvar: null
      }))
    )
    db.cohortSummary.rebuild()
  })
  afterAll(() => db.close())

  it.each(CASES)('case view: %s', (query, expected) => {
    const page = db.variants.getVariants({ case_id: caseId, search_query: query }, 50, 0)
    expect(page.data.map((v) => v.pos).sort()).toEqual(expected)
  })

  it.each(CASES)('cohort view: %s', (query, expected) => {
    const page = db.cohort.getCohortVariants({ limit: 50, offset: 0, search_term: query })
    expect(page.data.map((v) => v.pos).sort()).toEqual(expected)
  })
})
