/**
 * How every importer (varvis columnar, object JSON, VCF INFO and VEP CSQ) reads
 * a number, so that a missing value is NULL on both backends and never text.
 */

/**
 * A source value as a finite number; null when it is missing (`''`, `.`) or not
 * a number. A list gives its first value.
 */
export function parseFiniteFloat(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
  if (Array.isArray(raw)) return raw.length > 0 ? parseFiniteFloat(raw[0]) : null
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const n = Number(trimmed)
  return Number.isFinite(n) ? n : null
}

/**
 * Why a column does not show what the file says, so its text is kept as well:
 * `unclear` (the value cannot be assigned to this allele), `unreadable` (text
 * that is not a number) or `reduced` (one of several values is shown).
 */
export type LostNumber = 'unclear' | 'unreadable' | 'reduced'

export interface SourceNumber {
  value: number | null
  lost?: LostNumber
}

/** `frequency`: gnomAD AF, `score`: any other number column (CADD, QUAL, ...). */
export type NumberKind = 'frequency' | 'score'

export const MISSING_NUMBER: SourceNumber = { value: null }
const MISSING_TEXT = /^(?:[.-]|n\/?a|nan|null|none)?$/i

/**
 * Read a number column that may hold several values (`0.1&0.2`, or a JSON list).
 *
 * VEP joins the values of several records at the variant's position, which with
 * `--custom` include, by default, records of OTHER alleles that merely overlap.
 * A frequency is therefore taken only when all its numbers agree. Taking the
 * highest would hide a rare variant, taking the lowest would call a common one
 * rare; the column stays empty instead and the import warns. For a score the
 * highest is right: it never hides a variant from a minimum-score filter.
 */
export function readSourceNumber(raw: unknown, kind: NumberKind): SourceNumber {
  if (raw === null || raw === undefined) return MISSING_NUMBER
  if (typeof raw === 'number') return { value: Number.isFinite(raw) ? raw : null }
  const isJoined = typeof raw === 'string' && raw.includes('&')
  const parts: unknown[] = Array.isArray(raw) ? raw : isJoined ? raw.split('&') : [raw]

  const values = new Set<number>()
  let unreadable = false
  for (const part of parts) {
    if (part === null || (typeof part === 'string' && MISSING_TEXT.test(part.trim()))) continue
    const value = Array.isArray(part) ? null : parseFiniteFloat(part)
    if (value === null) unreadable = true
    else values.add(value)
  }
  if (values.size === 0) return unreadable ? { value: null, lost: 'unreadable' } : MISSING_NUMBER
  if (values.size === 1 && !unreadable) return { value: [...values][0] }
  if (kind === 'frequency') return { value: null, lost: 'unclear' }
  return { value: Math.max(...values), lost: 'reduced' }
}
