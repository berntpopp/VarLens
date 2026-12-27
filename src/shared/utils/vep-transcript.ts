import type { VepTranscriptConsequence } from '../types/vep'

/**
 * The transcript whose scores represent a variant: MANE Select, then
 * canonical, then the first one listed.
 *
 * VEP also returns transcripts of neighbouring genes, and lists them in no
 * useful order, so when the variant's own gene is known and VEP knows it too,
 * only that gene's transcripts are considered.
 */
export function selectPreferredVepTranscript(
  transcripts: readonly VepTranscriptConsequence[],
  geneSymbol?: string | null
): VepTranscriptConsequence | null {
  const gene = geneSymbol?.trim().toUpperCase() ?? ''
  const ownGene =
    gene === '' ? [] : transcripts.filter((tc) => tc.gene_symbol?.toUpperCase() === gene)
  const candidates = ownGene.length > 0 ? ownGene : transcripts

  return (
    candidates.find((tc) => tc.mane_select !== undefined) ??
    candidates.find((tc) => tc.canonical === 1) ??
    candidates[0] ??
    null
  )
}
