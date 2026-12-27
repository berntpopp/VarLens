/** Input helpers of the gene burden configuration panel. */
import { splitFuncTerms } from '../../../shared/config/consequence-severity.config'
import { UNGROUPED_CONSEQUENCE_TERMS } from './filters/offeredValues'

/**
 * The consequence terms to offer for a filter on `func`. A stored value can join several
 * terms; the filter matches each term, so the terms are offered, not their combinations.
 * `storedValues` is undefined when the metadata has no list.
 */
export function consequenceTerms(storedValues: readonly string[] | undefined): string[] {
  if (storedValues === undefined) return [...UNGROUPED_CONSEQUENCE_TERMS]
  return [...new Set(storedValues.flatMap(splitFuncTerms))].sort()
}

/** Gene symbols of a pasted list, as typed (`C9orf72`), each once regardless of case. */
export function parseGeneList(text: string): string[] {
  const bySymbol = new Map<string, string>()
  for (const entry of text.split(/[\n,;]+/).map((part) => part.trim())) {
    const key = entry.toUpperCase()
    if (key !== '' && !bySymbol.has(key)) bySymbol.set(key, entry)
  }
  return [...bySymbol.values()]
}
