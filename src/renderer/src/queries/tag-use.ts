/**
 * Which variants' tags are on screen, and which are being written: what
 * `readChangedTags` has to know. No tags are kept here; those are in the query
 * cache (the keys contain the open database).
 */
import { onScopeDispose } from 'vue'
import type { EntryKey } from '@pinia/colada'

type IsShown = (caseId: number, variantId: number) => boolean

/** One for each table that shows tags. */
const tables = new Set<IsShown>()

/** For a table: tags changed elsewhere are read again for the rows it shows. */
export function onTagsShown(isShown: IsShown): void {
  tables.add(isShown)
  onScopeDispose(() => tables.delete(isShown))
}

export const areTagsShown: IsShown = (caseId, variantId) =>
  [...tables].some((isShown) => isShown(caseId, variantId))

/** How many writes of an entry are not settled. */
const writes = new Map<string, number>()

export const isBeingWritten = (key: EntryKey): boolean => writes.has(JSON.stringify(key))

export async function whileWriting(key: EntryKey, run: () => Promise<unknown>): Promise<void> {
  const id = JSON.stringify(key)
  writes.set(id, (writes.get(id) ?? 0) + 1)
  try {
    await run()
  } finally {
    const others = (writes.get(id) ?? 1) - 1
    if (others > 0) writes.set(id, others)
    else writes.delete(id)
  }
}
