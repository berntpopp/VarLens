import type { ColumnFilterMeta } from '../../../../shared/types/column-filters'
import { splitFuncTerms } from '../../../../shared/config/consequence-severity.config'
import { clinvarCategory } from '../../../../shared/config/severity.config'

/**
 * Sequence Ontology terms VEP and SnpEff write that have no group in
 * `consequenceGroups`. Offered when the backend does not list the stored
 * values, which it leaves out once a column has more than 50 of them.
 */
export const UNGROUPED_CONSEQUENCE_TERMS: readonly string[] = [
  '3_prime_UTR_truncation',
  '3_prime_UTR_variant',
  '5_prime_UTR_premature_start_codon_gain_variant',
  '5_prime_UTR_truncation',
  '5_prime_UTR_variant',
  'bidirectional_gene_fusion',
  'coding_sequence_variant',
  'coding_transcript_variant',
  'conservative_inframe_deletion',
  'conservative_inframe_insertion',
  'exon_loss_variant',
  'feature_elongation',
  'feature_truncation',
  'gene_fusion',
  'incomplete_terminal_codon_variant',
  'initiator_codon_variant',
  'intragenic_variant',
  'intron_variant',
  'mature_miRNA_variant',
  'NMD_transcript_variant',
  'non_coding_transcript_variant',
  'protein_altering_variant',
  'protein_protein_contact',
  'regulatory_region_ablation',
  'regulatory_region_amplification',
  'regulatory_region_variant',
  'sequence_variant',
  'splice_donor_5th_base_variant',
  'splice_donor_region_variant',
  'splice_polypyrimidine_tract_variant',
  'start_retained_variant',
  'structural_interaction_variant',
  'TF_binding_site_variant',
  'TFBS_ablation',
  'TFBS_amplification',
  'transcript_ablation',
  'transcript_amplification'
]

/**
 * Consequence terms to offer in the case and the cohort drawer.
 *
 * A variant may store several terms in one value; a selected term matches when
 * it is one of them, so each term is offered once instead of every combination.
 */
export function offeredConsequenceTerms(columnMeta: readonly ColumnFilterMeta[]): string[] {
  const func = columnMeta.find((meta) => meta.key === 'func')
  if (func === undefined || func.distinctCount === 0) return []
  if (func.distinctValues === undefined) return [...UNGROUPED_CONSEQUENCE_TERMS]
  const terms = func.distinctValues.flatMap(splitFuncTerms)
  return [...new Set(terms)].sort((a, b) => a.localeCompare(b))
}

/**
 * ClinVar values of the open data without a known category. Every category has
 * a grouped option already, which matches all spellings of it.
 */
export function offeredClinvarValues(columnMeta: readonly ColumnFilterMeta[]): string[] {
  const values = columnMeta.find((meta) => meta.key === 'clinvar')?.distinctValues ?? []
  return values.filter((value) => clinvarCategory(value) === null)
}

/** The IMPACT levels of the open data. */
export function offeredImpactLevels(columnMeta: readonly ColumnFilterMeta[]): string[] {
  return columnMeta.find((meta) => meta.key === 'consequence')?.distinctValues ?? []
}
