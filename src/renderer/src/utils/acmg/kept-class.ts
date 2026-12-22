/**
 * A saved class stands until someone changes the criteria, a strength or the
 * class itself, even when today's rules derive another class from the same
 * evidence (saved before contradictory criteria counted as uncertain, or an
 * override from before a reason was required).
 *
 * The write rule (#567) accepts such a row only with a reason, so keeping or
 * restoring it states the truth: nobody reassessed the variant.
 */
import { overrideReasonMissing, parseAcmgEvidence } from '../../../../shared/acmg/acmg-evidence'
import type { AcmgClassification } from '../../../../shared/config/domain.config'
import { calculateClassification } from './acmg-calculator'

/** Reason stored with a class that was kept or restored, not judged again. */
export function keptClassReason(derived: AcmgClassification | null): string {
  return `Automatic: earlier class kept, not reassessed. By the current rules the criteria give: ${derived ?? 'no class'}.`
}

/** The evidence JSON that lets `classification` be stored with it again. */
export function evidenceKeepingClass(
  classification: AcmgClassification | null,
  json: string | null
): string | null {
  const refused = overrideReasonMissing({
    acmg_classification: classification,
    acmg_evidence: json
  })
  const evidence = parseAcmgEvidence(json)
  if (!refused || json === null || evidence === null) return json
  const derived = calculateClassification(evidence.pathogenic, evidence.benign).classification
  return JSON.stringify({
    ...(JSON.parse(json) as Record<string, unknown>),
    override_reason: keptClassReason(derived)
  })
}
