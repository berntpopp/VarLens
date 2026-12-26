/**
 * Starred and ACMG-classified variants of the workspace, for the cohort tiles
 * and the database overview. Same definition as SQLite's getCohortSummary:
 * global annotations, one count per variant however many builds annotate it.
 */
import type { CohortSummary } from '../../../shared/types/cohort'
import { toNumber, type Row } from './row-values'

const ACMG_COUNTS = {
  pathogenic: 'Pathogenic',
  likely_pathogenic: 'Likely pathogenic',
  vus: 'Uncertain significance',
  likely_benign: 'Likely benign',
  benign: 'Benign'
} as const

/** One row, one column per figure. */
export function annotationTotalsSql(annotationsTable: string): string {
  const variants = (condition: string): string =>
    `COUNT(DISTINCT (va.chr, va.pos, va.ref, va.alt)) FILTER (WHERE ${condition})::bigint`
  const acmg = Object.entries(ACMG_COUNTS).map(
    ([key, classification]) =>
      `${variants(`va.acmg_classification = '${classification}'`)} AS ${key}`
  )
  return `SELECT ${variants('va.starred = 1')} AS starred_variants, ${acmg.join(', ')}
          FROM ${annotationsTable} va`
}

export function readAnnotationTotals(
  row: Row
): Pick<CohortSummary, 'starred_variants' | 'acmg_counts'> {
  return {
    starred_variants: toNumber(row.starred_variants),
    acmg_counts: {
      pathogenic: toNumber(row.pathogenic),
      likely_pathogenic: toNumber(row.likely_pathogenic),
      vus: toNumber(row.vus),
      likely_benign: toNumber(row.likely_benign),
      benign: toNumber(row.benign)
    }
  }
}
