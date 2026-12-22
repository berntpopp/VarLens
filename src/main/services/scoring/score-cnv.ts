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
 *   ref = referenceCopyNumber(row, case)     // 2; 1 on a male's chrX/chrY
 *                                            // outside the PARs; 0 on a female's chrY
 *   impact =
 *     cn == null, DEL or DUP by sv_type      → partialLossOrGainImpact
 *     cn == null, any other sv_type          → neutralOrUnknownImpact
 *     cn === ref                             → neutralOrUnknownImpact
 *     cn <= homozygousDeletionCnCutoff       → homozygousDeletionImpact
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
 *   - cnv_copy_number null         → the call's sv_type decides (see above)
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
  const cn = row.cnv_copy_number
  if (cn == null) {
    return cnvType(row, caseInfo) === null
      ? cnv.neutralOrUnknownImpact
      : cnv.partialLossOrGainImpact
  }
  if (cn === referenceCopyNumber(row, caseInfo)) return cnv.neutralOrUnknownImpact
  return cn <= cnv.homozygousDeletionCnCutoff
    ? cnv.homozygousDeletionImpact
    : cnv.partialLossOrGainImpact
}
