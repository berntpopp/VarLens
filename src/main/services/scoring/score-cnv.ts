import type { RankComponents, ShortlistCandidate } from '../../../shared/types/shortlist'
import {
  cnvType,
  referenceCopyNumber,
  type CnvScoreContext
} from '../../../shared/phenotype/cnv-score'
import { mapClinvarBoost } from './index'
import { SCORING_CONFIG } from './scoring-config'

/** What the copy-number scale depends on: genome build (PARs) and recorded sex. */
export type ScoringCaseInfo = Pick<CnvScoreContext, 'build' | 'sex'>

/**
 * CNV scoring.
 *
 * Formula:
 *
 *   type = cnvType(row, case)                // the caller's DEL / DUP, else the copy
 *                                            // number against the normal one (2; 1 on a
 *                                            // male's chrX/chrY outside the PARs; 0 on a
 *                                            // female's chrY); shared with the evidence ranking
 *   impact =
 *     type == null                           → neutralOrUnknownImpact
 *     loss of every normal copy              → homozygousDeletionImpact
 *       (del, cn <= homozygousDeletionCnCutoff, cn != normal copy number)
 *     otherwise (partial loss, or gain)      → partialLossOrGainImpact
 *
 *   pathogenicity = cnv_copy_number_quality == null
 *                     ? 0
 *                     : min(cnv_copy_number_quality / qualitySaturationCeiling, 1)
 *   rarity        = rarityPlaceholder    // no CNV frequency source wired
 *   clinvar       = mapClinvarBoost(clinvar)
 *   phenotype     = hpo_sim_score ?? defaults.nullPhenotypeScore
 *
 * Null-value contracts:
 *   - cnv_copy_number null         → only the caller's DEL / DUP counts
 *   - case sex null                → ref 2 on every chromosome
 *   - cnv_copy_number_quality null → pathogenicity 0
 *   - clinvar null                 → clinvar 0
 *   - hpo_sim_score null           → phenotype defaults.nullPhenotypeScore
 *
 * Every numeric threshold lives in `scoring-config.ts#cnv`.
 */
export function scoreCnv(row: ShortlistCandidate, caseInfo: ScoringCaseInfo): RankComponents {
  const { cnv, defaults } = SCORING_CONFIG
  return {
    impact: copyNumberImpact(row, caseInfo),
    pathogenicity:
      row.cnv_copy_number_quality == null
        ? 0
        : Math.min(row.cnv_copy_number_quality / cnv.qualitySaturationCeiling, 1),
    rarity: cnv.rarityPlaceholder,
    clinvar: mapClinvarBoost(row.clinvar),
    phenotype: row.hpo_sim_score ?? defaults.nullPhenotypeScore
  }
}

function copyNumberImpact(row: ShortlistCandidate, caseInfo: ScoringCaseInfo): number {
  const { cnv } = SCORING_CONFIG
  const type = cnvType(row, caseInfo)
  if (type === null) return cnv.neutralOrUnknownImpact
  const cn = row.cnv_copy_number
  const completeLoss =
    type === 'del' &&
    cn != null &&
    cn <= cnv.homozygousDeletionCnCutoff &&
    cn !== referenceCopyNumber(row, caseInfo)
  return completeLoss ? cnv.homozygousDeletionImpact : cnv.partialLossOrGainImpact
}
