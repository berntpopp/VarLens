import type { TranscriptInsertRow } from '../types/transcript'

/** Values VarLens keeps per transcript although they describe the gene. */
export interface GeneLevelAnnotation {
  gene_symbol: string | null
  hpo_sim_score: number | null
  moi: string | null
}

/**
 * A transcript taken over from VEP comes without mode of inheritance and HPO
 * score. Both belong to the gene, so they are carried over from what is stored
 * for the same variant and the same gene (`known`, best source first). Another
 * gene's values are never used: they would be a false statement about this one.
 */
export function withGeneLevelAnnotation(
  transcript: TranscriptInsertRow,
  known: readonly GeneLevelAnnotation[]
): TranscriptInsertRow {
  const gene = transcript.gene_symbol?.toUpperCase()
  if (gene === undefined) return transcript
  const sameGene = known.filter((row) => row.gene_symbol?.toUpperCase() === gene)
  const inherited = <K extends 'moi' | 'hpo_sim_score'>(key: K): GeneLevelAnnotation[K] | null =>
    sameGene.find((row) => row[key] !== null)?.[key] ?? null
  return {
    ...transcript,
    moi: transcript.moi ?? inherited('moi'),
    hpo_sim_score: transcript.hpo_sim_score ?? inherited('hpo_sim_score')
  }
}
