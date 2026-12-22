/** Input helpers of the gene burden configuration panel. */
import { VEP_CONSEQUENCE_SEPARATOR } from '../../../shared/config/vep.config'

/**
 * Consequence terms VEP and SnpEff can write that the filter groups do not name. Offered when
 * the database holds too many distinct values for the column metadata to list them.
 */
const FURTHER_CONSEQUENCE_TERMS: readonly string[] = [
  '3_prime_UTR_variant',
  '5_prime_UTR_variant',
  '5_prime_UTR_premature_start_codon_gain_variant',
  'coding_sequence_variant',
  'exon_loss_variant',
  'feature_elongation',
  'feature_truncation',
  'incomplete_terminal_codon_variant',
  'initiator_codon_variant',
  'intron_variant',
  'mature_miRNA_variant',
  'NMD_transcript_variant',
  'non_coding_transcript_variant',
  'protein_altering_variant',
  'regulatory_region_variant',
  'splice_donor_5th_base_variant',
  'splice_donor_region_variant',
  'splice_polypyrimidine_tract_variant',
  'start_retained_variant',
  'TF_binding_site_variant',
  'transcript_ablation',
  'transcript_amplification'
]

/**
 * The consequence terms to offer for a filter on `func`. A stored value can join several terms
 * with `&`; the filter matches each term, so the terms are offered, not their combinations.
 * `storedValues` is undefined when the metadata has no list.
 */
export function consequenceTerms(storedValues: readonly string[] | undefined): string[] {
  if (storedValues === undefined) return [...FURTHER_CONSEQUENCE_TERMS]
  return [...new Set(storedValues.flatMap((value) => value.split(VEP_CONSEQUENCE_SEPARATOR)))]
    .filter((term) => term !== '')
    .sort()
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
