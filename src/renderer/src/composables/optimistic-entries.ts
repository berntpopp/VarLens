/**
 * Cache entries with the user's own changes that are not stored yet laid over
 * them, in the order of the clicks. So a second change shows at once although
 * its write waits behind the first, and what the server tells meanwhile goes
 * below them. A change that ends, stored or failed, is taken off.
 */
import { createReadValue, type ReadValue } from './read-values'

type Patch<T> = (entry: T) => Partial<T>

interface Changed<T> {
  /** As the server told it; missing: not read yet, or no such case. */
  stored: T | null | undefined
  patches: Array<Patch<T>>
}

export function createOptimisticEntries<T extends object>(cache: {
  get: (id: number) => T | undefined
  set: (id: number, entry: T) => void
}) {
  const changed = new Map<number, Changed<T>>()
  /** As the user can have read them. */
  const readEntries = new Map<number, ReadValue<T>>()

  const patched = (stored: T, patches: Array<Patch<T>>): T =>
    patches.reduce((entry, patch) => ({ ...entry, ...patch(entry) }), stored)

  function show(id: number, { stored, patches }: Changed<T>): void {
    if (!stored) return
    cache.set(id, patched(stored, patches))
  }

  /** Shows a change of the user; call the result when its write has ended. */
  function lay(id: number, patch: Patch<T>): () => void {
    const entry = changed.get(id) ?? { stored: cache.get(id), patches: [] }
    changed.set(id, entry)
    entry.patches.push(patch)
    show(id, entry)
    return () => {
      const at = entry.patches.indexOf(patch)
      if (at === -1 || changed.get(id) !== entry) return
      entry.patches.splice(at, 1)
      show(id, entry)
      if (entry.patches.length === 0) changed.delete(id)
    }
  }

  function setStored(id: number, stored: T): void {
    // Not cached any more: shown for the first time again.
    const read = (cache.get(id) && readEntries.get(id)) || createReadValue<T>()
    readEntries.set(id, read)
    read.show(stored)
    const entry = changed.get(id)
    if (entry === undefined) return cache.set(id, stored)
    entry.stored = stored
    show(id, entry)
  }

  return {
    lay,
    setStored,
    /**
     * The user's change is stored. No-op for an entry that is not cached.
     * `own`: the change alone, where `patch` may bring those of others too.
     */
    patchStored: (id: number, patch: Patch<T>, own: Patch<T> = patch): void => {
      const entry = changed.get(id)
      const stored = entry === undefined ? cache.get(id) : entry.stored
      if (!stored) return
      readEntries.get(id)?.own((shown) => ({ ...shown, ...own(shown) }))
      setStored(id, { ...stored, ...patch(stored) })
    },
    /** What the user can have read of an entry, with the own changes. */
    read: (id: number): T | undefined => {
      const shown = cache.get(id) && readEntries.get(id)?.read()
      return shown === undefined ? cache.get(id) : patched(shown, changed.get(id)?.patches ?? [])
    },
    forget: (id: number): void => {
      changed.delete(id)
      readEntries.delete(id)
    },
    clear: (): void => {
      changed.clear()
      readEntries.clear()
    }
  }
}
