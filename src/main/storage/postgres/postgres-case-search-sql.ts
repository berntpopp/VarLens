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
/** Entry of every row whose text search_document holds in part (0045_bounded_search_document.sql). */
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

/** The words the way a column mostly holds them: `splice_region` for `splice region`, `HLA-A`. */
function asStored(term: string, words: readonly string[]): string {
  const last = words[words.length - 1]
  return term
    .slice(term.indexOf(words[0]), term.lastIndexOf(last) + last.length)
    .replace(/\s+/g, '_')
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
  caseParam: string,
  addParam: AddParam,
  useIndex: boolean
): string {
  const words = searchWords(term)
  // Punctuation only: no index holds it, as on SQLite.
  if (words.length === 0) return 'FALSE'
  const regex = addParam(phraseRegex(words))
  const columns = joinedColumnsSql('v', VARIANT_COLUMNS)
  const conditions = [`${columns} ~* ${regex}`]
  // Two plain comparisons settle nearly every row, each far cheaper than the
  // regular expression: the words in this order, which every match has, and a
  // column that begins with them, which is a match. Both fold ASCII only.
  const ascii = words.filter((word) => /^[a-z0-9]+$/i.test(word))
  if (ascii.length > 0) {
    const folded = `lower((E'\\n' || ${columns}) COLLATE "C")`
    const contains = addParam(`%${ascii.join('%').toLowerCase()}%`)
    if (ascii.length === words.length) {
      // CASE also keeps the planner from multiplying guesses of 0.5 %: it expected
      // one row and ran the joined case count again for each of 6,720.
      const begins = addParam(`%\n${escapeLikePattern(asStored(term, words)).toLowerCase()}%`)
      conditions[0] = `CASE WHEN ${folded} LIKE ${begins} THEN TRUE ELSE ${conditions[0]} END`
    }
    conditions.unshift(`${folded} LIKE ${contains}`)
  }
  const lookup = indexedWord(term)
  if (useIndex && lookup !== '') {
    const entries = addParam(`'${lookup.toLowerCase()}':* | ${TOO_LONG_ENTRY}`)
    conditions.unshift(`v.search_document @@ ${entries}::tsquery`)
  }
  // Read once per query. As a condition on `v` the planner priced it for every
  // row of the case, and so did not share the pass between parallel workers.
  const extensions = EXTENSION_FTS_TABLES.map(
    ({ variantTypeValue: type, sourceTable, ftsColumns }) => `
        OR (v.variant_type = '${type}' AND v.id IN (
          SELECT x.variant_id FROM ${schemaName}."variants_all" own
          JOIN ${schemaName}."${sourceTable}" x ON x.variant_id = own.id
          WHERE own.case_id = ${caseParam} AND own.variant_type = '${type}'
            AND ${joinedColumnsSql('x', ftsColumns)} ~* ${regex}
        ))`
  )
  return `(
        (${conditions.join(' AND ')})${extensions.join('')}
      )`
}

/** `caseParam` is the placeholder of the case that `v` is read from. */
export function emitCaseSearchTermSql(
  term: string,
  schemaName: string,
  caseParam: string,
  addParam: AddParam,
  useIndex: boolean = false
): string {
  const coordMatch = COORD_TERM.exec(term)
  if (coordMatch !== null) {
    const names = contigQueryNames(coordMatch[1]).map(addParam).join(', ')
    return `(v.chr IN (${names}) AND v.pos = ${addParam(Number(coordMatch[2]))})`
  }
  if (HGVS_TOKEN.test(term)) return hgvsSearchSql('v', term, addParam)
  return wordsMatchSql(term, schemaName, caseParam, addParam, useIndex)
}
