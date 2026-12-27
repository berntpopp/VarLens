import type { AcmgEvidenceCode } from './types'
import { getDefaultStrength } from './types'

/**
 * Variant annotation data used for auto-suggestion
 */
export interface VariantAnnotationData {
  gnomad_af: number | null
  cadd: number | null
  clinvar: string | null
  revel?: number | null
  spliceai_max?: number | null
}

/**
 * Supporting-level cut-offs. `damaging` and `benign` of REVEL and CADD lie
 * inside the calibrated intervals of Pejaver et al. 2022 (PMID 36413997,
 * Table 2: REVEL PP3 >= 0.644, BP4 <= 0.290; CADD PP3 >= 25.3, BP4 <= 22.7);
 * SpliceAI as recommended by ClinGen, Walker et al. 2023 (PMID 37352859).
 */
const REVEL = { damaging: 0.7, benign: 0.29 }
const CADD = { damaging: 25.3, benignBelow: 15 }
const SPLICEAI = { damaging: 0.2, benign: 0.1 }

/**
 * PP3 or BP4, never both: predictors that disagree are not evidence
 * (Richards 2015, BP4 / PP3). A low SpliceAI score alone suggests nothing: it
 * only rules out a splicing effect, and a stop_gained has a low score as well.
 */
function suggestComputational(
  data: VariantAnnotationData
): { code: 'PP3' | 'BP4'; source: string } | null {
  const { cadd } = data
  const revel = data.revel ?? null
  const splice = data.spliceai_max ?? null

  if (splice !== null && splice >= SPLICEAI.damaging) return { code: 'PP3', source: 'spliceai' }

  const damaging =
    cadd !== null && cadd >= CADD.damaging
      ? 'cadd'
      : revel !== null && revel >= REVEL.damaging
        ? 'revel'
        : null
  const benign =
    cadd !== null && cadd < CADD.benignBelow
      ? 'cadd'
      : revel !== null && revel <= REVEL.benign
        ? 'revel'
        : null

  if (damaging !== null) return benign === null ? { code: 'PP3', source: damaging } : null
  if (benign === null || (splice !== null && splice > SPLICEAI.benign)) return null
  return { code: 'BP4', source: benign }
}

/**
 * Generate ACMG evidence code suggestions from variant annotations.
 * All suggestions are auto_suggested=true, confirmed=false.
 */
export function generateSuggestions(data: VariantAnnotationData): AcmgEvidenceCode[] {
  const suggestions: AcmgEvidenceCode[] = []
  const addedCodes = new Set<string>()

  function add(code: AcmgEvidenceCode['code'], source: string): void {
    if (addedCodes.has(code)) return
    addedCodes.add(code)
    suggestions.push({
      code,
      strength: getDefaultStrength(code),
      auto_suggested: true,
      confirmed: false,
      source
    })
  }

  // gnomAD allele frequency
  if (data.gnomad_af !== null) {
    if (data.gnomad_af > 0.05) {
      add('BA1', 'gnomad_af')
    } else if (data.gnomad_af >= 0.01) {
      add('BS1', 'gnomad_af')
    } else if (data.gnomad_af < 0.00001) {
      // ClinGen SVI: PM2 defaults to supporting via getDefaultStrength()
      add('PM2', 'gnomad_af')
    }
  }

  const computational = suggestComputational(data)
  if (computational !== null) add(computational.code, computational.source)

  // ClinVar classification — PP5/BP6 deprecated by ClinGen (2020), not auto-suggested

  return suggestions
}
