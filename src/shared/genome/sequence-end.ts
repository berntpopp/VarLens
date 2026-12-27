/**
 * `end_pos` of a variant whose file gives no END (#744): the last reference base
 * its REF covers, `pos + length(ref) - 1`, as the VCF specification defines END.
 *
 * A deletion keeps its anchor base in REF, so `pos` is the anchor, which does not
 * change, and the end is the last deleted base: `A` + ten deleted bases at 100
 * ends at 110. Every region filter compares closed, 1-based intervals with it.
 * One reference base (SNVs, insertions) has no end: readers use
 * `COALESCE(end_pos, pos)`, and a row with an `end_pos` stays the exception.
 * A symbolic ALT or a breakend (`<DEL>`, `A[chr2:1[`) says nothing about its span
 * through REF: its end stays unknown.
 *
 * `end_pos` says how far a variant reaches, not what kind it is: only
 * `variant_type` decides between a small variant and an SV.
 */
import { isSymbolic } from '../utils/trim-alleles'

export function sequenceEnd(pos: number, ref: string, alt: string): number | null {
  return ref.length > 1 && !isSymbolic(ref) && !isSymbolic(alt) ? pos + ref.length - 1 : null
}

/** {@link sequenceEnd} of a stored row, for SQLite and PostgreSQL (repeated in PG 0044). */
export const SEQUENCE_END_SQL = 'pos + length(ref) - 1'

/** Rows that have a {@link sequenceEnd}. */
export const HAS_SEQUENCE_END_SQL = `length(ref) > 1 AND ref NOT LIKE '<%'
  AND ref NOT LIKE '%[%' AND ref NOT LIKE '%]%' AND alt NOT IN ('*', '.')
  AND alt NOT LIKE '<%' AND alt NOT LIKE '%[%' AND alt NOT LIKE '%]%'`

/**
 * Spans above this length are few (SVs, CNVs) and have their own index and branch
 * in the SQLite region filters; shorter ones are found by position, this far before
 * a region. Without the split every region reads all deletions behind it
 * (measured, 5,000 regions, 1M variants: 48 s instead of 3 s). It is part of the
 * predicate of idx_cvs_long_span: a new value needs a migration.
 */
export const LONG_SPAN_BP = 1000

/** Rows of `alias` in the long branch, as the partial index spells it. */
export const longSpanSql = (alias = ''): string => `${alias}end_pos > ${alias}pos + ${LONG_SPAN_BP}`
