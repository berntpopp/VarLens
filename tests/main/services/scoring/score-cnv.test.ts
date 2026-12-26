import { describe, it, expect } from 'vitest'
import { scoreCnv } from '../../../../src/main/services/scoring/score-cnv'
import { buildShortlistCandidate } from '../../../fixtures/shortlist/cross-type-variant-fixture'

const UNKNOWN_SEX = { build: 'GRCh38', sex: null }

describe('scoreCnv()', () => {
  it('homozygous deletion CN=0 -> impact 1.0', () => {
    const row = buildShortlistCandidate({
      variant_type: 'cnv',
      cnv_copy_number: 0,
      cnv_copy_number_quality: 95
    })
    expect(scoreCnv(row, UNKNOWN_SEX).impact).toBe(1.0)
  })

  it('heterozygous deletion CN=1 -> impact 0.66', () => {
    const row = buildShortlistCandidate({
      variant_type: 'cnv',
      cnv_copy_number: 1,
      cnv_copy_number_quality: 80
    })
    expect(scoreCnv(row, UNKNOWN_SEX).impact).toBe(0.66)
  })

  it('duplication CN=3 -> impact 0.66', () => {
    const row = buildShortlistCandidate({
      variant_type: 'cnv',
      cnv_copy_number: 3,
      cnv_copy_number_quality: 80
    })
    expect(scoreCnv(row, UNKNOWN_SEX).impact).toBe(0.66)
  })

  it('high-level amplification CN=6 -> impact 0.66', () => {
    const row = buildShortlistCandidate({
      variant_type: 'cnv',
      cnv_copy_number: 6,
      cnv_copy_number_quality: 80
    })
    expect(scoreCnv(row, UNKNOWN_SEX).impact).toBe(0.66)
  })

  it('neutral CN=2 -> impact 0', () => {
    const row = buildShortlistCandidate({
      variant_type: 'cnv',
      cnv_copy_number: 2,
      cnv_copy_number_quality: 80
    })
    expect(scoreCnv(row, UNKNOWN_SEX).impact).toBe(0)
  })

  it('null CN: a DEL or DUP call counts as a partial loss or gain, any other type is unknown', () => {
    const impact = (sv_type: string | null): number =>
      scoreCnv(
        buildShortlistCandidate({ variant_type: 'cnv', cnv_copy_number: null, sv_type }),
        UNKNOWN_SEX
      ).impact
    expect(impact('DEL')).toBe(0.66)
    expect(impact('DUP')).toBe(0.66)
    expect(impact('DUP:TANDEM')).toBe(0.66)
    expect(impact('CNV')).toBe(0)
  })

  // chr, pos, sex, impact of CN 0, 1, 2, 3
  it.each([
    ['chrX', 50_000_000, 'male', [1, 0, 0.66, 0.66]],
    ['Y', 12_000_000, 'male', [1, 0, 0.66, 0.66]],
    ['chrX', 1_000_000, 'male', [1, 0.66, 0, 0.66]], // PAR1: diploid
    ['chrX', 50_000_000, 'female', [1, 0.66, 0, 0.66]],
    ['chrY', 12_000_000, 'female', [0, 0.66, 0.66, 0.66]],
    ['chrX', 50_000_000, null, [1, 0.66, 0, 0.66]],
    ['chr7', 50_000_000, 'male', [1, 0.66, 0, 0.66]]
  ] as const)('%s:%i in a case of sex %s: impact by copy number %j', (chr, pos, sex, impacts) => {
    expect(
      [0, 1, 2, 3].map(
        (cnv_copy_number) =>
          scoreCnv(buildShortlistCandidate({ variant_type: 'cnv', chr, pos, cnv_copy_number }), {
            build: 'GRCh38',
            sex
          }).impact
      )
    ).toEqual(impacts)
  })

  // sv_type, chr, pos, end, sex, CN, impact
  it.each([
    ['DUP', 'chrX', 50_000_000, 55_000_000, null, 2, 0.66], // sex not recorded
    ['DUP', 'chrX', 2_700_000, 8_500_000, 'male', 2, 0.66], // starts in PAR1, mostly outside
    ['CNV', 'chrX', 2_700_000, 8_500_000, 'male', 2, 0.66],
    ['CNV', 'chrX', 2_700_000, 8_500_000, 'male', 1, 0],
    ['CNV', 'chrX', 1_000_000, 3_000_000, 'male', 2, 0], // mostly inside PAR1: diploid
    ['DEL', 'chrX', 50_000_000, 55_000_000, 'male', 0, 1],
    ['DEL', 'chr7', 50_000_000, 55_000_000, 'male', 0, 1],
    ['DEL', 'chrY', 12_000_000, 13_000_000, 'female', 0, 0.66]
  ] as const)(
    '%s %s:%i-%i, sex %s, CN %i -> impact %d',
    (sv_type, chr, pos, end_pos, sex, cn, x) => {
      const row = buildShortlistCandidate({
        variant_type: 'cnv',
        sv_type,
        chr,
        pos,
        end_pos,
        cnv_copy_number: cn
      })
      expect(scoreCnv(row, { build: 'GRCh38', sex }).impact).toBe(x)
    }
  )

  it('null CN -> impact 0', () => {
    const row = buildShortlistCandidate({
      variant_type: 'cnv',
      cnv_copy_number: null,
      cnv_copy_number_quality: null
    })
    expect(scoreCnv(row, UNKNOWN_SEX).impact).toBe(0)
  })

  it('null quality -> pathogenicity 0', () => {
    const row = buildShortlistCandidate({
      variant_type: 'cnv',
      cnv_copy_number: 0,
      cnv_copy_number_quality: null
    })
    expect(scoreCnv(row, UNKNOWN_SEX).pathogenicity).toBe(0)
  })

  it('quality normalized to [0,1] with 100 cap', () => {
    const row = buildShortlistCandidate({
      variant_type: 'cnv',
      cnv_copy_number: 0,
      cnv_copy_number_quality: 50
    })
    expect(scoreCnv(row, UNKNOWN_SEX).pathogenicity).toBe(0.5)
  })

  it('quality > 100 clamps to 1', () => {
    const row = buildShortlistCandidate({
      variant_type: 'cnv',
      cnv_copy_number: 0,
      cnv_copy_number_quality: 250
    })
    expect(scoreCnv(row, UNKNOWN_SEX).pathogenicity).toBe(1)
  })

  it('rarity is fixed at 1.0', () => {
    const row = buildShortlistCandidate({
      variant_type: 'cnv',
      cnv_copy_number: 0,
      cnv_copy_number_quality: 90
    })
    expect(scoreCnv(row, UNKNOWN_SEX).rarity).toBe(1.0)
  })
})
