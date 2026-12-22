interface Entry {
  coordKey: string
  version: number
}

/**
 * Write versions per slot and variant coordinate. Bounded: the oldest entry goes
 * first, except those of a coordinate that `isProtected`. Indexed by coordinate,
 * so retiring one costs its own few slots and not a scan of every version.
 */
export class WriteVersionMap {
  private readonly entries = new Map<string, Entry>()
  private readonly keysByCoord = new Map<string, Set<string>>()

  constructor(
    private readonly maxEntries: number,
    private readonly isProtected: (coordKey: string) => boolean
  ) {}

  get size(): number {
    return this.entries.size
  }

  get(slot: string, coordKey: string): number {
    return this.entries.get(`${slot}:${coordKey}`)?.version ?? 0
  }

  set(slot: string, coordKey: string, version: number): void {
    const key = `${slot}:${coordKey}`
    // Deleting first moves an existing entry to the newest position.
    if (!this.entries.delete(key)) this.makeRoom()
    this.entries.set(key, { coordKey, version })
    const keys = this.keysByCoord.get(coordKey)
    if (keys === undefined) this.keysByCoord.set(coordKey, new Set([key]))
    else keys.add(key)
  }

  delete(slot: string, coordKey: string): void {
    this.remove(`${slot}:${coordKey}`, coordKey)
  }

  /** Drop the versions of every slot of a coordinate. */
  deleteCoord(coordKey: string): void {
    for (const key of this.keysByCoord.get(coordKey) ?? []) this.entries.delete(key)
    this.keysByCoord.delete(coordKey)
  }

  clear(): void {
    this.entries.clear()
    this.keysByCoord.clear()
  }

  private remove(key: string, coordKey: string): void {
    this.entries.delete(key)
    const keys = this.keysByCoord.get(coordKey)
    keys?.delete(key)
    if (keys?.size === 0) this.keysByCoord.delete(coordKey)
  }

  private makeRoom(): void {
    if (this.entries.size < this.maxEntries) return
    for (const [key, { coordKey }] of this.entries) {
      if (this.isProtected(coordKey)) continue
      this.remove(key, coordKey)
      if (this.entries.size < this.maxEntries) return
    }
  }
}
