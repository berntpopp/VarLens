/**
 * Text columns whose PostgreSQL index holds a prefix (migration
 * 0043_long_allele_indexes.sql): an index entry has a size limit, and SnpEff
 * joins every gene of a multi-megabase deletion into one symbol. PostgreSQL
 * uses such an index only for this expression, so a query names the prefix
 * first and the whole text after it. The prefix never changes a result: texts
 * that differ in it are ordered as the whole texts are.
 *
 * `COLLATE "C"` is part of the expression: it is the order both backends sort
 * text by (chromosome-order.ts). The comparison of the whole text needs it too:
 * without it PostgreSQL may add the trigram index of `gene_symbol`, which spans
 * every case, to each lookup (measured on a join: 2.6 s instead of 0.1 s).
 */
const PREFIXED_COLUMNS: ReadonlySet<string> = new Set(['gene_symbol', 'func'])

export function hasPrefixIndex(column: string): boolean {
  return PREFIXED_COLUMNS.has(column.slice(column.lastIndexOf('.') + 1))
}

export const INDEXED_PREFIX_CHARS = 200

/** The indexed prefix of a value, or of a column given with its `COLLATE "C"`. */
export function indexedPrefixSql(text: string): string {
  return `left(${text}, ${INDEXED_PREFIX_CHARS})`
}

/** `column IN (values)`, answered by the prefix index and exact for any length. */
export function indexedTextInSql(column: string, values: readonly string[]): string {
  const text = `${column} COLLATE "C"`
  return `(${indexedPrefixSql(text)} IN (${values.map(indexedPrefixSql).join(', ')}) AND ${text} IN (${values.join(', ')}))`
}
