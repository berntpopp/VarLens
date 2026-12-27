/**
 * `length` reproducible pseudo-random characters of `alphabet` (Park-Miller).
 * A repeat compresses to a few bytes inside PostgreSQL, so it never exercises
 * the size limits that a real long text hits.
 */
export function randomText(length: number, alphabet: string, seed = 1): string {
  let state = seed
  let text = ''
  for (let i = 0; i < length; i++) {
    state = (state * 48271) % 2147483647
    text += alphabet[Math.floor(state / 65536) % alphabet.length]
  }
  return text
}

/** A long allele. */
export function randomBases(length: number, seed = 1): string {
  return randomText(length, 'ACGT', seed)
}
