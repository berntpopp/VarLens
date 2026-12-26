/** Which transcript of a VEP CSQ annotation a variant row reports. */
import { IMPACT_RANK_BY_LEVEL } from '../../../shared/config/severity.config'
import { getCsqField, type CsqFieldIndices } from './vcf-csq-extractor'

/** Consequences of a variant outside the transcript. */
const NEIGHBOUR_TERMS = new Set(['upstream_gene_variant', 'downstream_gene_variant'])

/**
 * Ensembl and RefSeq biotypes of transcripts without a reading frame. Named instead of
 * the coding ones, because those are many: `nonsense_mediated_decay`, `IG_V_gene`, ...
 */
const NON_CODING_BIOTYPE =
  /^(?!mRNA$).*RNA$|pseudogene|^(antisense|artifact|non_coding|processed_transcript|protein_coding_CDS_not_defined|retained_intron|ribozyme|sense_intronic|sense_overlapping|TEC)$/

/**
 * Select the best CSQ transcript using priority:
 * MANE Select > Canonical > highest IMPACT > first protein_coding,
 * or highest IMPACT > named gene > MANE ... when `impactFirst` (SV/CNV rows).
 *
 * MANE and Canonical say which transcript of a gene to report, not which gene. They
 * do not count for a gene the variant only lies next to (upstream/downstream) when it
 * changes the protein of another one: that change would be stored as MODIFIER. A splice
 * site of a non-coding neighbour does not count: a promoter variant stays with its gene.
 */
export function selectBestTranscript(
  transcripts: ReadonlyArray<{ parts: string[] }>,
  indices: CsqFieldIndices,
  impactFirst: boolean
): number {
  if (transcripts.length === 0) return -1

  const geneOf = (parts: string[]): string => getCsqField(parts, indices.symbol) ?? ''
  const changedGenes = new Set<string>()
  for (const { parts } of transcripts) {
    const impact = getCsqField(parts, indices.impact)
    const isCoding = !NON_CODING_BIOTYPE.test(getCsqField(parts, indices.biotype) ?? '')
    if (isCoding && (impact === 'HIGH' || impact === 'MODERATE')) changedGenes.add(geneOf(parts))
  }

  let bestIdx = 0
  let bestScore = -1

  for (let i = 0; i < transcripts.length; i++) {
    const parts = transcripts[i].parts
    let score = 0

    const isNeighbour =
      changedGenes.size > 0 &&
      !changedGenes.has(geneOf(parts)) &&
      NEIGHBOUR_TERMS.has(getCsqField(parts, indices.consequence) ?? '')
    if (!isNeighbour) {
      const mane = getCsqField(parts, indices.maneSelect)
      if (mane != null && mane !== '') score += 1000

      const canonical = getCsqField(parts, indices.canonical)
      if (canonical === 'YES') score += 100
    }

    const impact = getCsqField(parts, indices.impact) ?? 'MODIFIER'
    score += (IMPACT_RANK_BY_LEVEL[impact] ?? 0) * (impactFirst ? 10_000 : 10)
    // VEP leaves SYMBOL empty on unnamed transcripts; an SV/CNV row needs a gene.
    if (impactFirst && (getCsqField(parts, indices.symbol) ?? '') !== '') score += 5_000

    const biotype = getCsqField(parts, indices.biotype)
    if (biotype === 'protein_coding') score += 5

    if (score > bestScore) {
      bestScore = score
      bestIdx = i
    }
  }

  return bestIdx
}
