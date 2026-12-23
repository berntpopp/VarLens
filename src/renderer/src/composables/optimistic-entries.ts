/**
 * Cache entries with the user's own changes that are not stored yet laid over
 * them, in the order of the clicks. So a second change shows at once although
 * its write waits behind the first, and what the server tells meanwhile goes
 * below them. A change that ends, stored or failed, is taken off.
 */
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

  function show(id: number, { stored, patches }: Changed<T>): void {
    if (!stored) return
    cache.set(
      id,
      patches.reduce((entry, patch) => ({ ...entry, ...patch(entry) }), stored)
    )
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
    const entry = changed.get(id)
    if (entry === undefined) return cache.set(id, stored)
    entry.stored = stored
    show(id, entry)
  }

  return {
    lay,
    setStored,
    /** No-op for an entry that is not cached. */
    patchStored: (id: number, patch: Patch<T>): void => {
      const entry = changed.get(id)
      const stored = entry === undefined ? cache.get(id) : entry.stored
      if (stored) setStored(id, { ...stored, ...patch(stored) })
    },
    forget: (id: number): boolean => changed.delete(id),
    clear: (): void => changed.clear()
  }
}
