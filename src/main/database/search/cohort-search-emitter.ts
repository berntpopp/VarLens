import { emitBooleanSql, type AstNode } from '../../../shared/utils/boolean-search'
import { escapeLikePattern } from './search-clause-emitter'
import { contigQueryNames } from '../../../shared/utils/contig'

/** The summary columns the cohort search box reads, on both backends. */
export const COHORT_SEARCH_COLUMNS = [
  'gene_symbol',
  'consequence',
  'omim_mim_number',
  'func',
  'transcript'
] as const

/**
 * LIKE pattern of a term anywhere in a column. A space in a phrase stands for
 * any one character, so that `"missense variant"` finds `missense_variant`.
 */
export function cohortTermPattern(term: string): string {
  return `%${escapeLikePattern(term).replace(/\s+/g, '_')}%`
}

/**
 * Emit LIKE-based SQL from a boolean search AST.
 * Used by cohort search which queries cohort_variant_summary table columns.
 */
export function emitCohortSearch(ast: AstNode): { sql: string; params: (string | number)[] } {
  const params: (string | number)[] = []
  return { sql: emitBooleanSql(ast, (term) => emitTerm(term, params)), params }
}

/**
 * Emit SQL for a single search term.
 * Handles genomic coordinates (chr:pos), HGVS (c./p.), and general LIKE.
 *
 * Column names use cvs. prefix matching cohort_variant_summary table alias.
 */
export function emitTerm(term: string, params: (string | number)[]): string {
  // Genomic coordinate: chr1:12345 or 1:12345. Each build stores its own
  // spelling, so match every stored name of the typed contig (#492).
  const coordMatch = term.match(/^(?:chr)?(\d{1,2}|X|Y|MT?):(\d+)$/i)
  if (coordMatch) {
    const names = contigQueryNames(coordMatch[1])
    params.push(...names, Number(coordMatch[2]))
    return `(cvs.chr IN (${names.map(() => '?').join(', ')}) AND cvs.pos = ?)`
  }

  // HGVS pattern: c.1234A>G or p.Val600Glu
  if (/^[cp]\./.test(term)) {
    const searchPattern = `%${escapeLikePattern(term)}%`
    params.push(searchPattern, searchPattern)
    return "(cvs.cdna LIKE ? ESCAPE '\\' OR cvs.aa_change LIKE ? ESCAPE '\\')"
  }

  const pattern = cohortTermPattern(term)
  const like = COHORT_SEARCH_COLUMNS.map((column) => {
    params.push(pattern)
    return `cvs.${column} LIKE ? COLLATE NOCASE ESCAPE '\\'`
  })
  return `(${like.join(' OR ')})`
}
