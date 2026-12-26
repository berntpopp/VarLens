/**
 * 250 genes with three sites and three carriers each, for the tests of the batched burden run on
 * both backends. More rows than PostgreSQL gives per fetch.
 */
import type { AssociationConfig } from '../../../../src/main/statistics/types'

export const GENES = 250
export const CASES = [1, 2, 3, 4, 5, 6, 7, 8]

export type VariantRow = [
  case_id: number,
  chr: string,
  pos: number,
  ref: string,
  alt: string,
  gene_symbol: string,
  gt_num: string
]

export const variantRow = (caseId: number, pos: number, gene: string): VariantRow => [
  caseId,
  'chr1',
  pos,
  'A',
  'G',
  gene,
  '0/1'
]

/** The three calls of one case in gene `g`. */
export const callsOf = (caseId: number, g: number): VariantRow[] =>
  [0, 1, 2].map((site) => variantRow(caseId, 100 + g * 10 + site, `G${g}`))

export const VARIANTS: VariantRow[] = Array.from({ length: GENES }, (_, g) =>
  [1, 2 + (g % 3), 5 + (g % 4)].flatMap((id) => callsOf(id, g))
).flat()

export const CONFIG: AssociationConfig = {
  groupA_ids: [1, 2, 3, 4],
  groupB_ids: [5, 6, 7, 8],
  primary_test: 'fisher',
  weight_scheme: 'beta_maf',
  covariates: [],
  filters: {},
  max_threads: 2
}
