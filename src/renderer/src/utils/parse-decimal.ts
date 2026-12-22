/** Shown for typed text that `parseDecimal` does not accept. */
export const DECIMAL_INPUT_ERROR = 'Enter a plain number, such as 0.05 or 1000.'

/** One number with at most one separator, for example 5, -0.5, ",5", "5." or 1e-3. */
const DECIMAL = /^[+-]?(?:\d+(?:[.,]\d*)?|[.,]\d+)(?:e[+-]?\d+)?$/i

/** "1,500" is 1500 in English and 1.5 in German, so it is refused, not guessed. */
const AMBIGUOUS_THOUSANDS = /^[+-]?[1-9]\d{0,2},\d{3}$/

/**
 * The number a user typed, in any browser language: comma and point both work
 * as the decimal separator. Null when the text is empty, is not a number or
 * could mean two numbers ("1,000.5", "1.000,5", "1,000").
 *
 * `<input type="number">` cannot do this: it follows the language of the
 * browser and drops the other separator, so "0,05" silently becomes 5.
 */
export function parseDecimal(raw: string): number | null {
  const text = raw.trim()
  if (!DECIMAL.test(text) || AMBIGUOUS_THOUSANDS.test(text)) return null
  const value = Number(text.replace(',', '.'))
  return Number.isFinite(value) ? value : null
}
