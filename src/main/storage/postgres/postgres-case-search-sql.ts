/**
 * One term of the case-view search box as SQL over the generated
 * `search_document` columns. The case list, the case export and the shortlist
 * share it; the SQLite twin is src/main/database/search/search-clause-emitter.ts.
 */
import type { Pool } from 'pg'

import { contigQueryNames } from '../../../shared/utils/contig'
import { escapeLikePattern } from '../../database/search/search-clause-emitter'
import { HGVS_TOKEN, hgvsSearchSql } from './postgres-variant-column-filters'

/** A tsquery refuses longer lexemes, and a tsvector never stores them. */
const MAX_LEXEME_BYTES = 2046
/** Punctuation around a token carries nothing the index holds: `(HLA-` is `HLA`. */
const OUTER_PUNCTUATION = /^[^\p{L}\p{N}\p{M}]+|[^\p{L}\p{N}\p{M}]+$/gu
/** Below this a pass over the case is as fast as the index and its probe. */
const MIN_INDEXED_CASE_VARIANTS = 20_000
/** The index is used when the genes a word names hold at most 1/N of a case's rows. */
const INDEX_SELECTIVITY = 5
const COORD_TERM = /^(?:chr)?(\d{1,2}|X|Y|MT?):(\d+)$/i

type AddParam = (value: unknown) => string

/** `text` as one quoted tsquery operand: nothing inside it is an operator. */
function quoteOperand(text: string): string {
  return `'${text.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`
}

/**
 * The lexemes a token may be a prefix of, as tsquery text for a plain cast.
 * The parser stores a hyphenated word whole (`hla-a`) next to its parts, so
 * one selective prefix finds HLA-A without reading every lexeme in `a*`.
 */
function lexemePrefixes(token: string): string {
  const lower = token.toLowerCase()
  const lexemes = new Set([lower])
  // The parser reads the `-10` of H1-10 as a signed number.
  if (/^\d/.test(lower)) lexemes.add(`-${lower}`)
  // SQLite's tokenizer drops diacritics; annotation text rarely has any.
  lexemes.add(lower.normalize('NFD').replace(/\p{M}/gu, ''))
  return [...lexemes]
    .filter((lexeme) => lexeme !== '')
    .map((lexeme) => `${quoteOperand(lexeme)}:*`)
    .join(' | ')
}

/** Null when the index cannot hold anything the token matches. */
function tokenQuerySql(token: string, addParam: AddParam): string | null {
  const word = token.replace(OUTER_PUNCTUATION, '')
  if (word === '' || Buffer.byteLength(word) > MAX_LEXEME_BYTES) return null
  const whole = `${addParam(lexemePrefixes(word))}::tsquery`
  if (/^[\p{L}\p{N}]+$/u.test(word)) return whole
  // `NM_0072`, `NKX2-1`: words the parser splits. Its own split, as a phrase
  // whose last word is a prefix (the text form ends with that word). Empty when
  // the parser knows none of the characters (`²-²`).
  const phrase = `NULLIF(to_tsquery('simple', ${addParam(quoteOperand(word))})::text, '')`
  return `(${whole} || COALESCE((${phrase} || ':*')::tsquery, ''))`
}

/**
 * Whether the GIN index should answer `query`. The index spans every case, and
 * PostgreSQL cannot estimate a prefix: it reads millions of postings for `B`
 * expecting a handful. So a single word uses it only when the genes it names
 * are few in the whole workspace; anything else is one pass over the case.
 * Affects speed only, so a stale gene summary is harmless.
 */
export async function searchIndexPays(
  pool: Pick<Pool, 'query'>,
  schemaName: string,
  caseId: number,
  query: string
): Promise<boolean> {
  const word = query.trim().replace(OUTER_PUNCTUATION, '')
  if (word === '' || /[\s\0]/.test(word)) return false
  const result = await pool.query<{ pays: boolean | null }>(
    `SELECT (SELECT SUM(g.variant_count) * ${INDEX_SELECTIVITY} <= c.variant_count
               FROM ${schemaName}."cohort_gene_summary" g
              WHERE c.variant_count >= ${MIN_INDEXED_CASE_VARIANTS}
                AND g.gene_symbol COLLATE "C" ILIKE $2 ESCAPE '\\') AS pays
       FROM ${schemaName}."cases" c WHERE c.id = $1`,
    [caseId, `%${escapeLikePattern(word)}%`]
  )
  return result.rows[0]?.pays === true
}

/**
 * A term matches the variant's own search document, or that of its SV or STR
 * row. Each branch names what its index needs, so a selective term is answered
 * by the GIN index plus the case's few SV/STR rows. `IS TRUE` changes nothing
 * but keeps the planner off that index where it does not pay.
 */
function documentMatchSql(
  tokens: string[],
  schemaName: string,
  addParam: AddParam,
  useIndex: boolean
): string {
  const queries = tokens
    .filter((token) => /[\p{L}\p{N}]/u.test(token))
    .map((token) => tokenQuerySql(token, addParam))
  // Punctuation only: no document holds it, as on SQLite.
  if (queries.length === 0 || queries.includes(null)) return 'FALSE'
  const query = queries.length === 1 ? (queries[0] as string) : `(${queries.join(' && ')})`
  const extension = (type: 'sv' | 'str'): string => `(v.variant_type = '${type}' AND EXISTS (
          SELECT 1 FROM ${schemaName}."variant_${type}" ${type}_search
          WHERE ${type}_search.variant_id = v.id
            AND ${type}_search.search_document @@ ${query}
        ))`
  return `(
        ${useIndex ? `v.search_document @@ ${query}` : `(v.search_document @@ ${query}) IS TRUE`}
        OR ${extension('sv')}
        OR ${extension('str')}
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
  // PostgreSQL text cannot hold a NUL.
  const tokens = term.split('\0').join('').trim().split(/\s+/)
  const conditions = tokens
    .filter((token) => HGVS_TOKEN.test(token))
    .map((hgvs) => `COALESCE(${hgvsSearchSql('v', hgvs, addParam)}, FALSE)`)
  const words = tokens.filter((token) => !HGVS_TOKEN.test(token))
  if (words.length > 0) conditions.push(documentMatchSql(words, schemaName, addParam, useIndex))
  return conditions.length === 1 ? conditions[0] : `(${conditions.join(' AND ')})`
}
