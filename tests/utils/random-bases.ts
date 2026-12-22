/**
 * `length` reproducible pseudo-random bases (Park-Miller). A repeated single
 * base compresses to a few bytes inside PostgreSQL, so it never exercises the
 * size limits that a real long allele hits.
 */
export function randomBases(length: number, seed = 1): string {
  let state = seed
  let bases = ''
  for (let i = 0; i < length; i++) {
    state = (state * 48271) % 2147483647
    bases += 'ACGT'[Math.floor(state / 65536) % 4]
  }
  return bases
}
