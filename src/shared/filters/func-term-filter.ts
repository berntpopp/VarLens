/**
 * Filters on `func`, the Sequence Ontology consequence column.
 *
 * VEP and SnpEff join several terms with `&` in one value
 * (`frameshift_variant&splice_region_variant`), and transcripts switched by
 * older versions joined them with `, `. A filter value therefore selects a row
 * when it equals the whole stored text OR one of its terms; comparing only the
 * whole text hid every multi-term variant. Terms match whole and
 * case-sensitively, so `splice_region_variant` never selects
 * `splice_region_variant_x`.
 *
 * One builder for every sink on both backends. Pure SQL text.
 */

import { FUNC_TERM_SEPARATORS } from '../config/consequence-severity.config'

const [TERM_SEPARATOR, LEGACY_SEPARATOR] = FUNC_TERM_SEPARATORS

export interface FuncTermFilterTarget {
  /** Whitelisted SQL reference to the `func` column. */
  column: string
  dialect: 'sqlite' | 'postgres'
  /** Binds a text value and returns its placeholder. */
  bind: (value: string) => string
}

/** True for an SQL reference to the `func` column (`cvs.func`, `variants.func`, …). */
export function isFuncColumn(sqlColumn: string): boolean {
  return /^(?:\w+\.)?func$/.test(sqlColumn)
}

/** A selected value that is itself a multi-term text only matches whole. */
const isSingleTerm = (value: string): boolean =>
  value !== '' && !value.includes(TERM_SEPARATOR) && !value.includes(LEGACY_SEPARATOR)

/**
 * Predicate for `func IN values` by term, or for its negation with `negate`
 * (which, like `func != value`, does not select rows without a value). Null
 * without values.
 */
export function funcTermFilterSql(
  values: readonly unknown[],
  { column, dialect, bind }: FuncTermFilterTarget,
  negate = false
): string | null {
  const texts = [...new Set(values.map(String))]
  if (texts.length === 0) return null
  const parts = [`${column} IN (${texts.map(bind).join(', ')})`]

  const terms = texts.filter(isSingleTerm)
  if (terms.length > 0) {
    const joined = `replace(${column}, '${LEGACY_SEPARATOR}', '${TERM_SEPARATOR}')`
    // Only multi-term texts, a small minority, pay for the per-term search.
    if (dialect === 'postgres') {
      parts.push(
        `((${column} LIKE '%${TERM_SEPARATOR}%' OR ${column} LIKE '%${LEGACY_SEPARATOR}%') AND string_to_array(${joined}, '${TERM_SEPARATOR}') && ARRAY[${terms.map(bind).join(', ')}]::text[])`
      )
    } else {
      // instr is case-sensitive and has no wildcards.
      const hasTerm = terms.map(
        (term) =>
          `instr('${TERM_SEPARATOR}' || ${joined} || '${TERM_SEPARATOR}', ${bind(`${TERM_SEPARATOR}${term}${TERM_SEPARATOR}`)}) > 0`
      )
      parts.push(
        `((instr(${column}, '${TERM_SEPARATOR}') > 0 OR instr(${column}, '${LEGACY_SEPARATOR}') > 0) AND (${hasTerm.join(' OR ')}))`
      )
    }
  }
  const match = parts.length === 1 ? parts[0] : `(${parts.join(' OR ')})`
  return negate ? `(${column} IS NOT NULL AND NOT ${match})` : match
}
