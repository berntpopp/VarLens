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
 * The highest of an annotation's `&`-joined numbers. VEP joins the values of
 * several records that match one allele without saying which applies. Taking the
 * highest never understates a population frequency (a common variant is not shown
 * as rare) nor hides a deleteriousness score from a minimum-score filter; it is
 * also how the canonical evidence keys (REVEL, SpliceAI, ...) are read.
 */
export function parseHighestNumber(raw: string | null): number | null {
  if (raw === null || !raw.includes('&')) return parseFiniteFloat(raw)
  let highest: number | null = null
  for (const part of raw.split('&')) {
    const value = parseFiniteFloat(part)
    if (value !== null && (highest === null || value > highest)) highest = value
  }
  return highest
}
