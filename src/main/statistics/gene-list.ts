/**
 * Resolution of a typed gene list to the stored gene symbols, for both association builders.
 * Symbols are stored as annotated (`C9orf72`), so a list matches without regard to case.
 */

/** The listed symbols without case or duplicates: what the builders select stored symbols by. */
export function geneListKeys(geneList: string[]): string[] {
  return [...new Set(geneList.map((symbol) => symbol.trim().toUpperCase()))].filter(
    (key) => key !== ''
  )
}

export interface ResolvedGeneList {
  /** Stored spellings of the listed genes. */
  symbols: string[]
  /** Listed entries, as typed, that match no stored symbol. */
  unmatched: string[]
}

export function resolveGeneList(geneList: string[], storedSymbols: string[]): ResolvedGeneList {
  const stored = new Set(geneListKeys(storedSymbols))
  const unmatched = new Map<string, string>()
  for (const entry of geneList) {
    const [key] = geneListKeys([entry])
    if (key !== undefined && !stored.has(key) && !unmatched.has(key)) {
      unmatched.set(key, entry.trim())
    }
  }
  return { symbols: storedSymbols, unmatched: [...unmatched.values()] }
}
