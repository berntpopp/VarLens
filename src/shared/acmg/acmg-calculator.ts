/**
 * ACMG/AMP evidence scoring shared by the renderer (evidence editor) and the
 * main process (override check #567, export columns #574): the strength
 * points, the 2015 combination rules and the parse of a stored
 * `acmg_evidence` JSON. Moved from renderer/utils/acmg, which re-exports it.
 */
import type { AcmgClassification } from '../config/domain.config'

/** ACMG/AMP evidence strength levels */
export type EvidenceStrength = 'very_strong' | 'strong' | 'moderate' | 'supporting' | 'stand_alone'

/** Default strength for each evidence code prefix */
export const DEFAULT_STRENGTHS: Record<string, EvidenceStrength> = {
  PVS: 'very_strong',
  PS: 'strong',
  PM: 'moderate',
  PP: 'supporting',
  BA: 'stand_alone',
  BS: 'strong',
  BP: 'supporting'
}

/**
 * Per-code strength overrides based on ClinGen SVI recommendations.
 * These take precedence over prefix-based defaults.
 *
 * PM2: ClinGen SVI recommends using at supporting level only (PM2_Supporting).
 *       See: https://clinicalgenome.org/docs/pm2-recommendation-for-absence-rarity/
 */
export const CODE_STRENGTH_OVERRIDES: Readonly<Record<string, EvidenceStrength>> = {
  PM2: 'supporting'
}

/**
 * Get the recommended default strength for a given ACMG code,
 * considering ClinGen SVI per-code overrides.
 */
export function getDefaultStrength(code: string): EvidenceStrength {
  const override = CODE_STRENGTH_OVERRIDES[code]
  if (override !== undefined) return override
  const prefix = code.replace(/\d+$/, '')
  return DEFAULT_STRENGTHS[prefix] ?? 'supporting'
}

/** Points assigned per evidence strength level (ClinGen Bayesian framework) */
export const EVIDENCE_POINTS: Record<EvidenceStrength, number> = {
  very_strong: 8,
  strong: 4,
  moderate: 2,
  supporting: 1,
  stand_alone: 8 // BA1 = -8, equivalent magnitude to PVS
}

/** The fields of a selected evidence code the scoring reads. */
export interface EvidenceCode {
  code: string
  strength: EvidenceStrength
  confirmed: boolean
}

export interface PointBreakdown {
  pathogenicPoints: number
  benignPoints: number
  netPoints: number
}

export interface ClassificationResult extends PointBreakdown {
  classification: AcmgClassification | null
  /** Set when the class is uncertain because pathogenic and benign rules are both met. */
  contradictory?: true
}

/**
 * Calculate pathogenic and benign point totals from evidence codes.
 * Only counts codes where confirmed === true.
 */
export function calculatePoints(
  pathogenic: EvidenceCode[],
  benign: EvidenceCode[]
): PointBreakdown {
  const pathogenicPoints = pathogenic
    .filter((c) => c.confirmed)
    .reduce((sum, c) => sum + EVIDENCE_POINTS[c.strength], 0)

  const benignPoints = benign
    .filter((c) => c.confirmed)
    .reduce((sum, c) => sum + EVIDENCE_POINTS[c.strength], 0)

  return {
    pathogenicPoints,
    benignPoints,
    netPoints: pathogenicPoints - benignPoints
  }
}

/**
 * Count confirmed codes by strength category.
 */
interface StrengthCounts {
  veryStrong: number
  strong: number
  moderate: number
  supporting: number
  standAlone: number
}

function countByStrength(codes: EvidenceCode[]): StrengthCounts {
  const confirmed = codes.filter((c) => c.confirmed)
  const at = (strength: EvidenceCode['strength']): number =>
    confirmed.filter((c) => c.strength === strength).length
  // Stand-Alone is a rule for BA1 only. Evidence stored with it on another
  // criterion counts as very strong, the level with the same 8 points.
  const standAlone = confirmed.filter(
    (c) => c.strength === 'stand_alone' && c.code === 'BA1'
  ).length
  return {
    veryStrong: at('very_strong') + at('stand_alone') - standAlone,
    strong: at('strong'),
    moderate: at('moderate'),
    supporting: at('supporting'),
    standAlone
  }
}

/** Pathogenic side of the ACMG/AMP 2015 combination rules; null when no rule is met. */
function pathogenicClass(p: StrengthCounts): 'Pathogenic' | 'Likely pathogenic' | null {
  // PVS1 combinations
  if (p.veryStrong >= 2) return 'Pathogenic' // ≥2 PVS
  if (p.veryStrong >= 1) {
    if (p.strong >= 1) return 'Pathogenic' // PVS + PS
    if (p.moderate >= 2) return 'Pathogenic' // PVS + 2 PM
    if (p.moderate >= 1 && p.supporting >= 1) return 'Pathogenic' // PVS + PM + PP
    if (p.supporting >= 2) return 'Pathogenic' // PVS + 2 PP
  }
  // Multiple strong
  if (p.strong >= 2) return 'Pathogenic'
  // PS + multiple PM/PP
  if (p.strong >= 1) {
    if (p.moderate >= 3) return 'Pathogenic' // PS + 3 PM
    if (p.moderate >= 2 && p.supporting >= 2) return 'Pathogenic' // PS + 2 PM + 2 PP
    if (p.moderate >= 1 && p.supporting >= 4) return 'Pathogenic' // PS + 1 PM + 4 PP
  }

  if (p.veryStrong >= 1) {
    if (p.moderate >= 1) return 'Likely pathogenic' // PVS + PM
    if (p.supporting >= 1) return 'Likely pathogenic' // PVS + PP
  }
  if (p.strong >= 1) {
    if (p.moderate >= 1) return 'Likely pathogenic' // PS + 1-2 PM
    if (p.supporting >= 2) return 'Likely pathogenic' // PS + 2 PP
  }
  if (p.moderate >= 3) return 'Likely pathogenic' // 3 PM
  if (p.moderate >= 2 && p.supporting >= 2) return 'Likely pathogenic' // 2 PM + 2 PP
  if (p.moderate >= 1 && p.supporting >= 4) return 'Likely pathogenic' // 1 PM + 4 PP
  return null
}

/** Benign side of the ACMG/AMP 2015 combination rules without BA1; null when no rule is met. */
function benignClass(counted: StrengthCounts): 'Benign' | 'Likely benign' | null {
  // The benign rules know only BS and BP. A benign criterion raised to Very
  // Strong still counts as BS, one set to Moderate as BP, so that changing a
  // strength never drops the criterion from the rule check.
  const strong = counted.strong + counted.veryStrong
  const supporting = counted.supporting + counted.moderate
  if (strong >= 2) return 'Benign'
  if (strong >= 1 && supporting >= 1) return 'Likely benign'
  if (supporting >= 2) return 'Likely benign'
  return null
}

/**
 * ACMG/AMP 2015 rule-based classification (Richards et al. 2015, Table 5).
 *
 * Pathogenic requires one of:
 *   1. PVS + ≥1 PS
 *   2. PVS + ≥2 PM
 *   3. PVS + 1 PM + 1 PP
 *   4. PVS + ≥2 PP
 *   5. ≥2 PS
 *   6. 1 PS + ≥3 PM
 *   7. 1 PS + 2 PM + ≥2 PP
 *   8. 1 PS + 1 PM + ≥4 PP
 *
 * Likely Pathogenic requires one of:
 *   1. PVS + 1 PM
 *   2. PVS + 1 PP
 *   3. 1 PS + 1-2 PM
 *   4. 1 PS + ≥2 PP
 *   5. ≥3 PM
 *   6. 2 PM + ≥2 PP
 *   7. 1 PM + ≥4 PP
 *
 * Benign requires one of:
 *   1. BA1 (stand-alone)
 *   2. ≥2 BS
 *
 * Likely Benign requires one of:
 *   1. 1 BS + 1 BP
 *   2. ≥2 BP
 *
 * Contradictory evidence: a variant that meets a pathogenic rule and a benign
 * rule is of uncertain significance ("the criteria for benign and pathogenic
 * are contradictory"). A single BS or BP next to a pathogenic rule meets no
 * benign rule, so it does not contradict it.
 *
 * BA1 is the exception: it is stand-alone evidence and stays Benign whatever
 * else is selected. The table does not say how BA1 and a pathogenic rule
 * combine; this is VarLens' choice.
 */
export function classifyByRules(
  pathogenic: EvidenceCode[],
  benign: EvidenceCode[]
): AcmgClassification {
  if (isContradictory(pathogenic, benign)) return 'Uncertain significance'
  const b = countByStrength(benign)
  if (b.standAlone >= 1) return 'Benign'
  return pathogenicClass(countByStrength(pathogenic)) ?? benignClass(b) ?? 'Uncertain significance'
}

/** Both a pathogenic and a benign rule are met, and BA1 does not settle it: see {@link classifyByRules}. */
export function isContradictory(pathogenic: EvidenceCode[], benign: EvidenceCode[]): boolean {
  const b = countByStrength(benign)
  return (
    b.standAlone === 0 &&
    benignClass(b) !== null &&
    pathogenicClass(countByStrength(pathogenic)) !== null
  )
}

/**
 * Calculate classification from evidence code arrays using ACMG/AMP 2015 rules.
 * Returns null classification if no confirmed codes exist.
 */
export function calculateClassification(
  pathogenic: EvidenceCode[],
  benign: EvidenceCode[]
): ClassificationResult {
  const points = calculatePoints(pathogenic, benign)

  const hasConfirmed = pathogenic.some((c) => c.confirmed) || benign.some((c) => c.confirmed)

  return {
    ...points,
    classification: hasConfirmed ? classifyByRules(pathogenic, benign) : null,
    ...(isContradictory(pathogenic, benign) ? { contradictory: true as const } : {})
  }
}
