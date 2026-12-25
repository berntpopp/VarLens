/**
 * The first pages of a cohort search for compound hets with a filter on an INFO or an
 * SV/CNV/STR field. The index knows nothing of such a field, and reading it from every
 * carrier takes seconds. So a search first asks the index, without this filter, for a few
 * times the rows of the page (`step: 'window'`), and then reads the carriers in the genes
 * of those rows alone (`step: CompoundHetWindow`): another gene cannot make a pair with
 * them. A page found in full there is the page, because the window is the beginning of the
 * same order. Otherwise every carrier is read.
 *
 * A rare value fills no page from there, and the attempt would come on top of the reading.
 * So a sample comes first (`step: 'sample'`): the carriers of the first rows, whatever they
 * pair with.
 */
import {
  canonicalCohortFilterKey,
  COHORT_SUMMARY_FILTER_COLUMNS
} from '../filters/cohort-column-filter-keys'
import type { CohortSearchParams } from '../types/cohort'
import type { SqlDialect } from './chromosome-order'
import {
  COMPOUND_HET_CARRIERS,
  compoundHetModes,
  type CompoundHetTables
} from './compound-het-index-sql'

export interface CompoundHetWindow {
  ids: ReadonlyArray<string | number>
  genes: readonly string[]
}

/** How a search reads the compound-het index. */
export interface CompoundHetIndexRead {
  twins: boolean
  step?: 'sample' | 'window' | CompoundHetWindow
}

const ROWS_PER_PAGE_ROW = 4
const MAX_WINDOW = 1_000
const SAMPLE_ROWS = 100

const isCarrierField = (key: string): boolean =>
  !(canonicalCohortFilterKey(key) in COHORT_SUMMARY_FILTER_COLUMNS)

/** A filter on a field that only the carrier rows have. */
export const asksCarrierField = ({ column_filters }: CohortSearchParams): boolean =>
  Object.keys(column_filters ?? {}).some(isCarrierField)

/** The search without those filters. PostgreSQL refuses a value that its query does not use. */
export function withoutCarrierFields(params: CohortSearchParams): CohortSearchParams {
  const kept = Object.entries(params.column_filters ?? {}).filter(([key]) => !isCarrierField(key))
  return { ...params, column_filters: Object.fromEntries(kept) }
}

/** A tag or an annotation: they keep few carriers, which are quickly read. */
export const asksCarrierAnnotation = (params: CohortSearchParams): boolean =>
  (params.tag_ids?.length ?? 0) > 0 ||
  params.starred_only === true ||
  params.has_comment === true ||
  (params.acmg_classifications?.length ?? 0) > 0

/** Rows of the window that `params` reads first; null when it reads all carriers at once. */
export function compoundHetWindowSize(params: CohortSearchParams): number | null {
  const modes = params.inheritance_modes ?? []
  const indexed = modes.length > 0 && compoundHetModes(modes).length === modes.length
  if (!indexed || !asksCarrierField(params) || asksCarrierAnnotation(params)) return null
  const limit = params.limit ?? 50
  // The window of a cursor starts there.
  const offset = params.cursor === undefined ? (params.offset ?? 0) : 0
  const size = ROWS_PER_PAGE_ROW * (offset + limit)
  return limit > 0 && size <= MAX_WINDOW ? size : null
}

/**
 * One row for {@link windowFillsPage}: what the filters on the carrier keep in the first
 * summary rows of `from`. `carriers` joins these rows, `cvs`, to `h.hit` of each carrier.
 */
export function windowSampleSql(id: string, from: string, carriers: string): string {
  return `SELECT COUNT(DISTINCT cvs.sample_id) AS sampled, COUNT(*) AS carriers, COUNT(h.hit) AS hits,
        COUNT(DISTINCT CASE WHEN h.hit = 1 THEN cvs.sample_id END) AS rows_hit
      FROM (SELECT cvs.*, ${id} AS sample_id FROM ${from} LIMIT ${SAMPLE_ROWS}) cvs
      ${carriers}`
}

/** Whether a window is likely to hold a page: a pair needs two such carriers in one person. */
export function windowFillsPage(sample: Record<string, unknown>): boolean {
  const [sampled, carriers, hits, rowsHit] = ['sampled', 'carriers', 'hits', 'rows_hit'].map(
    (name) => Number(sample[name])
  )
  return rowsHit * ROWS_PER_PAGE_ROW > sampled && hits ** 2 > 0.1 * carriers * sampled
}

/** `column` is in the JSON array `json` (a placeholder). */
export function inJsonListSql(
  column: string,
  json: string,
  dialect: SqlDialect,
  type: 'text' | 'bigint'
): string {
  return dialect === 'postgres'
    ? `${column} IN (SELECT e::${type} FROM jsonb_array_elements_text(${json}::jsonb) e)`
    : `${column} IN (SELECT value FROM json_each(${json}))`
}

/** The carrier row `cv` is in one of the genes `json`. */
export function inWindowGenesSql(json: string, dialect: SqlDialect): string {
  const inGenes = inJsonListSql('cv.gene_symbol', json, dialect, 'text')
  // As a condition on the row, not a join: PostgreSQL checks it before it reads the field.
  // It then does not use the trigram index either, which takes seconds for a few hundred genes.
  return dialect === 'postgres' ? `(${inGenes}) IS TRUE` : inGenes
}

/** The genes in which the summary rows with the ids `json` have a het carrier. */
export function windowGenesSql({ dialect, table }: CompoundHetTables, json: string): string {
  return `SELECT DISTINCT b.gene_symbol FROM ${table(COMPOUND_HET_CARRIERS)} b
      WHERE ${inJsonListSql('b.summary_id', json, dialect, 'bigint')}`
}
