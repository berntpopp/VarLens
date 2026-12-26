/**
 * The shipped evidence ranking was calibrated on varvis annotations, which name
 * one consequence per variant. VEP and SnpEff join several with `&`: the variant
 * must get the points of its most severe one.
 */
import { describe, expect, it } from 'vitest'
import {
  compileRuleset,
  GeneContextBuilder,
  scoreEvidenceRow,
  type LightRow
} from '../../../../../src/main/services/scoring/evidence'
import {
  rulesetSha256,
  VARVIS_EVIDENCE_BETA_V1
} from '../../../../../src/main/database/evidence-rulesets/artifact'

const compiled = compileRuleset(VARVIS_EVIDENCE_BETA_V1)
const context = new GeneContextBuilder({ build: 'GRCh38', sex: null }).build()

function effect(func: string): { score: number; rule: string | undefined } {
  const row: LightRow & Record<string, unknown> = {
    id: 1,
    chr: 'chr13',
    pos: 100,
    ref: 'A',
    alt: 'T',
    gene_symbol: 'BRCA2',
    gt_num: '0/1',
    func
  }
  const s = scoreEvidenceRow(row, context.derived(row), compiled)
  return { score: s.score, rule: s.contributions.find((c) => c.group === 'effect')?.id }
}

describe('shipped evidence ruleset on VEP / SnpEff consequences', () => {
  it.each([
    ['stop_gained&splice_region_variant', 'stop_gained', 'lof'],
    ['frameshift_variant&splice_region_variant', 'frameshift_variant', 'lof'],
    ['splice_donor_variant&coding_sequence_variant&intron_variant', 'splice_donor_variant', 'lof'],
    ['start_lost&start_retained_variant', 'start_lost', 'lof'],
    ['stop_gained&inframe_insertion', 'stop_gained', 'lof'],
    ['missense_variant&splice_region_variant', 'missense_variant', 'missense'],
    ['inframe_deletion', 'inframe_indel', 'inframe'],
    ['inframe_insertion&splice_region_variant', 'inframe_indel', 'inframe'],
    ['conservative_inframe_deletion', 'inframe_indel', 'inframe'],
    ['splice_region_variant&synonymous_variant', 'splice_region_variant', 'splice_region'],
    // Joined by older versions when the user switched a transcript.
    ['stop_gained, splice_region_variant', 'stop_gained', 'lof'],
    ['splice_region_variant, missense_variant', 'missense_variant', 'missense']
  ])('%s scores as %s', (vep, single, rule) => {
    expect(effect(vep)).toEqual({ score: effect(single).score, rule })
  })

  it('the frozen artefact is untouched', () => {
    expect(rulesetSha256(VARVIS_EVIDENCE_BETA_V1)).toBe(VARVIS_EVIDENCE_BETA_V1.sha256)
  })
})
