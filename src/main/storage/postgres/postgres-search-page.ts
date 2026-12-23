/**
 * One page of a case-view search on PostgreSQL. The planner cannot know how
 * frequent a searched text is, so it reads and sorts the whole case even for a
 * word that every second row holds. These steps need no estimate:
 *
 * 1. Search only the next {@link FIRST_WINDOW} rows in the order of the table,
 *    which an index delivers. A frequent word fills the page there, and it is
 *    the page: no other row comes before these.
 * 2. Otherwise the count, which reads the whole case, also lists the rows it
 *    found when they are few, and the page is read by id.
 * 3. Without such a list, a large case is searched in a larger window before
 *    the whole case.
 * 4. A page read without a count (the tables ask for that separately) then finds
 *    all matches in one pass, and delivers their number with its rows.
 */
import type { Pool } from 'pg'

import type { VariantFilter } from '../../../shared/types/database'

/** A few milliseconds; holds a page of 50 for a word in one of 40 rows. */
const FIRST_WINDOW = 2_000
const LARGE_WINDOW = 20_000
/** From this size on, the larger window is at most a tenth of the case. */
const LARGE_CASE_VARIANTS = 10 * LARGE_WINDOW
const MAX_LISTED_IDS = 10_000

export interface SearchPagePlan {
  isSearch: boolean
  /** Sizes of the windows that can hold the page. */
  firstWindow?: number
  largeWindow?: number
}

/**
 * The windows need the order of the table. An inheritance filter may read
 * every row of the case whatever the page is, so it gets none.
 */
export function planSearchPage(
  filter: VariantFilter,
  isTableOrder: boolean,
  limit: number,
  offset: number
): SearchPagePlan {
  const isSearch = (filter.search_query ?? '').trim() !== ''
  if (!isSearch || !isTableOrder || (filter.inheritance_modes ?? []).length > 0) return { isSearch }
  const ifItFits = (size: number): number | undefined => (offset + limit <= size ? size : undefined)
  return { isSearch, firstWindow: ifItFits(FIRST_WINDOW), largeWindow: ifItFits(LARGE_WINDOW) }
}

export async function isLargeCase(
  pool: Pick<Pool, 'query'>,
  schemaName: string,
  caseId: number
): Promise<boolean> {
  const { rows } = await pool.query<{ large: boolean }>(
    `SELECT variant_count >= ${LARGE_CASE_VARIANTS} AS large FROM ${schemaName}."cases" WHERE id = $1`,
    [caseId]
  )
  return rows[0]?.large === true
}

/** The next `size` rows of the case as the table to search; `seekSql` starts after a cursor. */
export function searchWindowSql(
  variants: string,
  seekSql: string,
  orderBySql: string,
  size: number
): string {
  return `(SELECT v.* FROM ${variants} v WHERE v.case_id = $1 ${seekSql} ${orderBySql} LIMIT ${size})`
}

/** Select list of a count that also lists the rows when they are few. */
export const COUNT_WITH_IDS = `COUNT(*)::int AS count, (array_agg(v.id))[1:${MAX_LISTED_IDS}] AS ids`

/** Finds the matches of a whole case once, for {@link HIT_IDS} and {@link HIT_TOTAL}. */
export const hitsSql = (fromAndWhereSql: string): string =>
  `WITH hits AS MATERIALIZED (SELECT array_agg(v.id) AS ids ${fromAndWhereSql}) `
export const HIT_IDS = '(SELECT ids FROM hits)'
export const HIT_TOTAL = `cardinality(${HIT_IDS}) AS _total_count`

/** Every matching id, or undefined when there are more than the count listed. */
export function listedIds(
  row: { count?: unknown; ids?: unknown } | undefined
): unknown[] | undefined {
  if (row === undefined || Number(row.count) > MAX_LISTED_IDS) return undefined
  return Array.isArray(row.ids) ? row.ids : []
}
