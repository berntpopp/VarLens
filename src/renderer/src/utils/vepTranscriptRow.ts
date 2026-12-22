import type { TranscriptAnnotation, TranscriptInsertRow } from '../../../shared/types/transcript'
import type { VepTranscriptConsequence } from '../../../shared/types/vep'
import { decodeVepHgvs } from '../../../shared/utils/hgvs'

/**
 * Strip version suffix from transcript ID.
 * ENST00000357654.9 → ENST00000357654
 */
export function normalizeTranscriptId(id: string): string {
  return id.replace(/\.\d+$/, '')
}

/** SO terms as the VCF import stores them in `func` and the filters read them. */
export function vepFunc(vep: VepTranscriptConsequence): string | null {
  return vep.consequence_terms.length > 0 ? vep.consequence_terms.join('&') : null
}

/**
 * The row to store when a VEP transcript is taken over, or null when VEP gave
 * no cDNA description for it. Storing it then would blank the variant's cDNA
 * and protein change, and keeping the old ones would attribute another
 * transcript's HGVS to it.
 *
 * `moi` and `hpo_sim_score` are not VEP's to know: null leaves them to the
 * storage layer, which carries them over within the same gene.
 */
export function vepTranscriptToStore(vep: VepTranscriptConsequence): TranscriptInsertRow | null {
  if (vep.hgvsc === undefined || vep.hgvsc === '') return null
  return {
    transcript_id: normalizeTranscriptId(vep.transcript_id),
    gene_symbol: vep.gene_symbol ?? null,
    consequence: vep.impact ?? null,
    func: vepFunc(vep),
    cdna: decodeVepHgvs(vep.hgvsc),
    aa_change: decodeVepHgvs(vep.hgvsp ?? null),
    hpo_sim_score: null,
    moi: null,
    is_selected: 0
  }
}

/**
 * True for a stored row that VEP can complete: same transcript, no cDNA (rows
 * taken over from VEP by earlier versions were stored without HGVS).
 */
export function vepCompletes(db: TranscriptAnnotation, vep: VepTranscriptConsequence): boolean {
  return (
    db.cdna === null &&
    vep.hgvsc !== undefined &&
    vep.hgvsc !== '' &&
    db.transcript_id === normalizeTranscriptId(vep.transcript_id)
  )
}
