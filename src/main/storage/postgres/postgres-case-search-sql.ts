/**
 * One term of the case-view search box as SQL. The case list, the case export
 * and the shortlist share it; the SQLite twin, which must find the same rows,
 * is src/main/database/search/search-clause-emitter.ts.
 */
import type { Pool } from 'pg'

import { contigQueryNames } from '../../../shared/utils/contig'
import { searchWords } from '../../../shared/utils/boolean-search'
import { escapeLikePattern } from '../../database/search/search-clause-emitter'
import { EXTENSION_FTS_TABLES } from '../../database/variant-extension-registry'
import { HGVS_TOKEN, hgvsSearchSql } from './postgres-variant-column-filters'

/** The searched columns of a variant row; on SQLite `variants_fts` and `variant_terms_fts`. */
const VARIANT_COLUMNS = ['gene_symbol', 'consequence', 'omim_mim_number', 'func', 'transcript']
/** Below this a pass over the case is as fast as the index and its probe. */
const MIN_INDEXED_CASE_VARIANTS = 20_000
/** The index is used when the genes a word names hold at most 1/N of a case's rows. */
const INDEX_SELECTIVITY = 5
/** What the text parser reads as one host name, path or entity: `A.B`, `A/B`, `A&B;C`. */
const GLUED_WORDS = '[/;~<]|[.][^0-9]'
/** Entry of every row whose text search_document holds in part (0046_bounded_search_document.sql). */
const TOO_LONG_ENTRY = "'text too long'"
const COORD_TERM = /^(?:chr)?(\d{1,2}|X|Y|MT?):(\d+)$/i

type AddParam = (value: unknown) => string

const longestOf = (words: readonly string[]): string =>
  words.reduce((a, b) => (b.length > a.length ? b : a), '')

/**
 * The word of a term that is looked up in the index, `HLA` for `HLA-A`. The
 * text parser stores a word that starts with a letter on its own, but reads the
 * `-10` of `H1-10` as a number. '' when the index cannot find the term's rows.
 */
function indexedWord(term: string): string {
  if (/\s/.test(term)) return ''
  return longestOf(searchWords(term).filter((word) => /^[a-z][a-z0-9]+$/i.test(word)))
}

/**
 * Whether the GIN index should answer `query`. The index spans every case, and
 * PostgreSQL cannot estimate a prefix: it reads millions of postings for `B`
 * expecting a handful. So a single word uses it only when the genes it names
 * are few in the whole workspace; anything else is one pass over the case.
 * A gene the index does not hold word by word (GLUED_WORDS) rules it out, so
 * that it only ever affects speed.
 */
export async function searchIndexPays(
  pool: Pick<Pool, 'query'>,
  schemaName: string,
  caseId: number,
  query: string
): Promise<boolean> {
  const word = indexedWord(query.trim())
  if (word === '') return false
  const result = await pool.query<{ pays: boolean | null }>(
    `SELECT (SELECT SUM(g.variant_count) * ${INDEX_SELECTIVITY} <= c.variant_count
                    AND bool_and(g.gene_symbol !~ '${GLUED_WORDS}')
               FROM ${schemaName}."cohort_gene_summary" g
              WHERE c.variant_count >= ${MIN_INDEXED_CASE_VARIANTS}
                AND g.gene_symbol COLLATE "C" ILIKE $2 ESCAPE '\\') AS pays
       FROM ${schemaName}."cases" c WHERE c.id = $1`,
    [caseId, `%${escapeLikePattern(word)}%`]
  )
  return result.rows[0]?.pays === true
}

/** `columns` of `alias` as one text; a word or phrase never spans two of them. */
function joinedColumnsSql(alias: string, columns: readonly string[]): string {
  return `(${columns.map((column) => `COALESCE(${alias}.${column}, '')`).join(` || E'\\n' || `)})`
}

/**
 * The words one after the other in one column, the last one as a prefix: an
 * FTS5 phrase. A typed diacritic is optional, as on SQLite, which drops them.
 */
function phraseRegex(words: readonly string[]): string {
  const forms = words.map((word) => {
    const bare = word.normalize('NFD').replace(/\p{M}/gu, '')
    return bare === word ? word : `(${word}|${bare})`
  })
  return `(^|[^[:alnum:]])${forms.join('[^[:alnum:]\n]+')}`
}

/**
 * A term matches the variant's own columns, or those of its SV or STR row.
 * The columns are read, not `search_document`: that also holds the HGVS texts
 * (`A` found every `c.76T>A`) and reads some words as one. The index only
 * finds the rows to compare.
 */
function wordsMatchSql(
  term: string,
  schemaName: string,
  addParam: AddParam,
  useIndex: boolean
): string {
  const words = searchWords(term)
  // Punctuation only: no index holds it, as on SQLite.
  if (words.length === 0) return 'FALSE'
  const regex = addParam(phraseRegex(words))
  // COALESCE keeps the planner from multiplying two guesses of 0.5 %: it expected
  // one row and ran the joined case count again for each of 6,720.
  const conditions = [`COALESCE(${joinedColumnsSql('v', VARIANT_COLUMNS)} ~* ${regex}, FALSE)`]
  // Folding ASCII only is far cheaper than the regular expression (72,000 rows: 50 instead of 130 ms).
  const ascii = words.filter((word) => /^[a-z0-9]+$/i.test(word))
  if (ascii.length > 0) {
    conditions.unshift(
      `${joinedColumnsSql('v', VARIANT_COLUMNS)} COLLATE "C" ILIKE ${addParam(`%${longestOf(ascii)}%`)}`
    )
  }
  const lookup = indexedWord(term)
  if (useIndex && lookup !== '') {
    const entries = addParam(`'${lookup.toLowerCase()}':* | ${TOO_LONG_ENTRY}`)
    conditions.unshift(`v.search_document @@ ${entries}::tsquery`)
  }
  const extensions = EXTENSION_FTS_TABLES.map(
    ({ variantTypeValue: type, sourceTable, ftsColumns }) => `
        OR (v.variant_type = '${type}' AND EXISTS (
          SELECT 1 FROM ${schemaName}."${sourceTable}" ${type}_search
          WHERE ${type}_search.variant_id = v.id
            AND ${joinedColumnsSql(`${type}_search`, ftsColumns)} ~* ${regex}
        ))`
  )
  return `(
        (${conditions.join(' AND ')})${extensions.join('')}
      )`
}

export function emitCaseSearchTermSql(
  term: string,
  schemaName: string,
  addParam: AddParam,
  useIndex: boolean = false
): string {
  const coordMatch = COORD_TERM.exec(term)
  if (coordMatch !== null) {
    const names = contigQueryNames(coordMatch[1]).map(addParam).join(', ')
    return `(v.chr IN (${names}) AND v.pos = ${addParam(Number(coordMatch[2]))})`
  }
  if (HGVS_TOKEN.test(term)) return hgvsSearchSql('v', term, addParam)
  return wordsMatchSql(term, schemaName, addParam, useIndex)
}
