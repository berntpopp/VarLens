import { createHash } from 'node:crypto'

/** Fits a btree entry (2,704 bytes) next to the project schema and timestamp. */
const MAX_KEY_BYTES = 2500
const KEPT_CHARACTERS = 1000

/**
 * The key as the indexed audit table stores it. The key of a variant contains
 * its alleles; a key too long for the index keeps its start, its length and
 * its SHA-256. Every writer goes through this function.
 */
export function auditEntityKey(key: string): string {
  const bytes = Buffer.byteLength(key)
  if (bytes <= MAX_KEY_BYTES) return key
  const hash = createHash('sha256').update(key).digest('hex')
  return `${key.slice(0, KEPT_CHARACTERS)}... (${bytes} bytes, sha256:${hash})`
}

/**
 * Every key a row of this entity can carry. Older versions stored a long key
 * as it is whenever it compressed into the index, which two bits per base do
 * up to about 4 kb of allele. The table is append-only, so those rows stay.
 */
export function auditEntityKeys(key: string): string[] {
  return [...new Set([key, auditEntityKey(key)])]
}
