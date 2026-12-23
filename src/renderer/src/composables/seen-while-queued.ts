/**
 * What the user has seen of a value, taken at the click. A write may wait
 * behind others and behind a read that brings another user's change, so what
 * the screen shows when its turn comes says nothing about the click.
 */
import { normalizedComment, type SeenComments } from './useCommentDraft'

/** A field as the text that a draft of it knows. */
export const asText = (value: string | number | null | undefined): string | null =>
  normalizedComment(value?.toString())

interface Queued {
  writes: number
  values: Set<string | null>
}

export function createSeenWhileQueued() {
  const queued = new Map<string, Queued>()

  /**
   * Call at the click. `run` gets what a write may replace: the value shown now,
   * and those that own writes of the same field, still on their way, found or store.
   */
  async function write<T>(
    field: string,
    shown: string | null,
    value: string | null,
    run: (seen: SeenComments) => Promise<T>
  ): Promise<T> {
    const entry = queued.get(field) ?? { writes: 0, values: new Set() }
    queued.set(field, entry)
    entry.writes++
    entry.values.add(shown)
    const seen = new Set(entry.values)
    entry.values.add(value)
    try {
      return await run(seen)
    } finally {
      if (--entry.writes === 0 && queued.get(field) === entry) queued.delete(field)
    }
  }

  return { write, clear: (): void => queued.clear() }
}
