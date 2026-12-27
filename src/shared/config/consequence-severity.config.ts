/**
 * Severity order of Sequence Ontology consequence terms (`variants.func`).
 *
 * VEP and SnpEff write every consequence of one transcript, joined with `&`
 * (`stop_gained&splice_region_variant`), and the import keeps that text.
 * Transcripts switched by older versions joined them with `, `.
 */
import { VEP_CONSEQUENCE_SEPARATOR } from './vep.config'

/** What joins the terms of one stored `func` value: today's separator, then the legacy one. */
export const FUNC_TERM_SEPARATORS = [VEP_CONSEQUENCE_SEPARATOR, ', '] as const

/** The terms of a stored `func` value, as the SQL filter (func-term-filter.ts) reads them. */
export function splitFuncTerms(func: string): string[] {
  const [separator, legacy] = FUNC_TERM_SEPARATORS
  return func
    .split(separator)
    .flatMap((part) => part.split(legacy))
    .filter((term) => term !== '')
}

/**
 * Most severe first: Ensembl's order
 * (https://www.ensembl.org/info/genome/variation/prediction/predicted_data.html),
 * with SnpEff's in-frame spellings next to Ensembl's.
 */
const CONSEQUENCE_TERMS = [
  'transcript_ablation',
  'splice_acceptor_variant',
  'splice_donor_variant',
  'stop_gained',
  'frameshift_variant',
  'stop_lost',
  'start_lost',
  'transcript_amplification',
  'feature_elongation',
  'feature_truncation',
  'inframe_insertion',
  'disruptive_inframe_insertion',
  'conservative_inframe_insertion',
  'inframe_deletion',
  'disruptive_inframe_deletion',
  'conservative_inframe_deletion',
  'missense_variant',
  'protein_altering_variant',
  'splice_donor_5th_base_variant',
  'splice_region_variant',
  'splice_donor_region_variant',
  'splice_polypyrimidine_tract_variant',
  'incomplete_terminal_codon_variant',
  'start_retained_variant',
  'stop_retained_variant',
  'synonymous_variant',
  'coding_sequence_variant',
  'mature_miRNA_variant',
  '5_prime_UTR_variant',
  '3_prime_UTR_variant',
  'non_coding_transcript_exon_variant',
  'intron_variant'
] as const

const RANK: ReadonlyMap<string, number> = new Map(CONSEQUENCE_TERMS.map((term, i) => [term, i]))
const rank = (term: string): number => RANK.get(term) ?? CONSEQUENCE_TERMS.length

/** The most severe term of a stored `func` value; terms outside the list rank last, ties keep the first. */
export function mostSevereConsequence(func: string): string {
  const terms = splitFuncTerms(func)
  if (terms.length < 2) return terms[0] ?? func
  return terms.reduce((best, term) => (rank(term) < rank(best) ? term : best))
}

/** What VEP and SnpEff call the `inframe_indel` of varvis (Jannovar) annotations. */
export const INFRAME_INDEL_TERMS: ReadonlySet<string> = new Set(
  CONSEQUENCE_TERMS.filter((term) => term.includes('inframe_'))
)
