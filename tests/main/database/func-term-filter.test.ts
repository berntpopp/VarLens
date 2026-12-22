/**
 * A selected `func` value matches a variant that carries the term, alone or
 * joined with others (`a&b`, legacy `a, b`), on every desktop read path.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DatabaseService } from '../../../src/main/database'
import { AssociationDataBuilder } from '../../../src/main/database/AssociationDataBuilder'
import { prepareVariantExport } from '../../../src/main/ipc/handlers/export-logic'
import type { VariantFilter } from '../../../src/shared/types/database'

const FUNCS: Array<string | null> = [
  'frameshift_variant', // 1
  'frameshift_variant&splice_region_variant', // 2
  'splice_region_variant&frameshift_variant&intron_variant', // 3
  'stop_gained, frameshift_variant', // 4 legacy join
  'frameshift_variant_like', // 5 longer term
  'inframe_frameshift_variant&intron_variant', // 6 term as suffix
  'Frameshift_variant&intron_variant', // 7 other case
  'missense_variant', // 8
  null, // 9
  '' // 10
]

type Filter = Partial<Omit<VariantFilter, 'case_id'>>
const FRAMESHIFT = [1, 2, 3, 4]

const FILTERS: Array<[string, Filter, number[]]> = [
  ['one term', { funcs: ['frameshift_variant'] }, FRAMESHIFT],
  ['two terms', { funcs: ['missense_variant', 'splice_region_variant'] }, [2, 3, 8]],
  // A compound value from the "Other" list is itself matched whole.
  ['whole text', { funcs: ['frameshift_variant&splice_region_variant'] }, [2]],
  ['partial compound', { funcs: ['frameshift_variant&intron_variant'] }, []],
  ['wildcards are literal', { funcs: ['frameshift%', 'frameshift_varian_'] }, []],
  [
    'column filter in',
    { column_filters: { func: { operator: 'in', value: ['frameshift_variant'] } } },
    FRAMESHIFT
  ],
  [
    'column filter =',
    { column_filters: { func: { operator: '=', value: 'frameshift_variant' } } },
    FRAMESHIFT
  ],
  [
    // Like `!=` on any column, rows without a value (9) are not selected.
    'column filter !=',
    { column_filters: { func: { operator: '!=', value: 'frameshift_variant' } } },
    [5, 6, 7, 8, 10]
  ],
  [
    'column filter like stays a substring match',
    { column_filters: { func: { operator: 'like', value: 'frameshift_variant' } } },
    [1, 2, 3, 4, 5, 6, 7]
  ]
]

describe('func filters match single consequence terms', () => {
  let db: DatabaseService
  let caseId: number
  let otherCase: number

  beforeAll(() => {
    db = new DatabaseService(':memory:')
    caseId = db.cases.createCase('func', '/x.vcf', 1)
    otherCase = db.cases.createCase('control', '/y.vcf', 1)
    db.variants.insertVariantsBatch(
      caseId,
      FUNCS.map((func, index) => ({
        chr: 'chr1',
        pos: index + 1,
        ref: 'A',
        alt: 'G',
        gene_symbol: `GENE${index + 1}`,
        consequence: 'HIGH',
        func,
        gt_num: '0/1',
        gnomad_af: null,
        cadd: null,
        clinvar: null
      }))
    )
    db.cohortSummary.rebuild()
  })
  afterAll(() => db.close())

  const sorted = (positions: number[]): number[] => positions.sort((a, b) => a - b)

  it.each(FILTERS)('case view: %s', (_name, filter, expected) => {
    const page = db.variants.getVariants({ case_id: caseId, ...filter }, 50, 0)
    expect(sorted(page.data.map((v) => v.pos))).toEqual(expected)
  })

  it.each(FILTERS)('case export: %s', async (_name, filter, expected) => {
    const prepared = await prepareVariantExport(() => db, caseId, structuredClone(filter))
    if (!('compiled' in prepared)) throw new Error(prepared.error ?? 'export refused')
    const rows = db.db
      .prepare(prepared.compiled.sql)
      .all(...(prepared.compiled.parameters as unknown[])) as Array<{ pos: number }>
    expect(sorted(rows.map((v) => v.pos))).toEqual(expected)
  })

  it.each(FILTERS)('cohort view: %s', (_name, filter, expected) => {
    const page = db.cohort.getCohortVariants({ limit: 50, offset: 0, ...filter })
    expect(sorted(page.data.map((v) => v.pos))).toEqual(expected)
  })

  it.each(FILTERS)('gene burden: %s', (_name, filter, expected) => {
    const { genes } = new AssociationDataBuilder(db.db).build([caseId], [otherCase], filter, [])
    expect(sorted(genes.map((gene) => Number(gene.gene_symbol.slice(4))))).toEqual(expected)
  })

  it('shortlist candidates', () => {
    const result = db.shortlistService.getShortlist(
      {
        caseId,
        adHocConfig: {
          variantTypeScope: ['snv'],
          baseFilters: { funcs: ['frameshift_variant'] },
          topN: 50,
          rankConfig: {
            weights: { impact: 1, pathogenicity: 1, rarity: 1, clinvar: 1, phenotype: 0 },
            pinStarredTop: true
          }
        }
      },
      () => null as never
    )
    expect(sorted(result.rows.map((v) => v.pos))).toEqual(FRAMESHIFT)
  })
})
