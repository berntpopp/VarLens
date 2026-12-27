import { describe, it, expect } from 'vitest'
import { computeBurdenScores, computeWeight } from '../../../src/main/statistics/weights'
import type { SampleBurdenData, WeightScheme } from '../../../src/main/statistics/types'
import goldenRef from '../../fixtures/golden/weights-reference.json'

describe('computeWeight', () => {
  describe('beta_maf', () => {
    for (const ref of goldenRef) {
      it(`Beta(${ref.maf}; 1, 25) matches golden reference`, () => {
        const w = computeWeight('beta_maf', ref.maf, null)
        expect(w).toBeCloseTo(ref.beta_1_25_weight, 8)
      })
    }

    it('uses the minor allele frequency: p = 0.75 is weighted as 0.25 (#520)', () => {
      expect(computeWeight('beta_maf', 0.75, null)).toBe(computeWeight('beta_maf', 0.25, null))
      expect(computeWeight('beta_maf', 0.75, null)).toBeCloseTo(0.025084781938833345, 12)
      // A fixed ALT allele (p = 1) has no minor allele: same weight as p = 0.
      expect(computeWeight('beta_maf', 1, null)).toBe(computeWeight('beta_maf', 0, null))
    })
  })

  describe('uniform', () => {
    it('returns 1.0 for any MAF', () => {
      expect(computeWeight('uniform', 0.01, null)).toBe(1.0)
      expect(computeWeight('uniform', 0.5, null)).toBe(1.0)
    })
  })

  describe('beta_maf_cadd', () => {
    it('multiplies Beta(MAF) by min(CADD/40, 1)', () => {
      const betaOnly = computeWeight('beta_maf', 0.01, null)
      const withCadd = computeWeight('beta_maf_cadd', 0.01, 20)
      expect(withCadd).toBeCloseTo(betaOnly * (20 / 40), 8)
    })

    it('caps CADD contribution at 1.0', () => {
      const betaOnly = computeWeight('beta_maf', 0.01, null)
      const withCadd = computeWeight('beta_maf_cadd', 0.01, 50)
      expect(withCadd).toBeCloseTo(betaOnly, 8)
    })

    it('uses Beta(MAF) only when CADD is null', () => {
      const betaOnly = computeWeight('beta_maf', 0.01, null)
      const withNull = computeWeight('beta_maf_cadd', 0.01, null)
      expect(withNull).toBeCloseTo(betaOnly, 8)
    })
  })
})

describe('computeBurdenScores', () => {
  // The definition, evaluated per sample and variant.
  const direct = (s: SampleBurdenData, scheme: WeightScheme): number =>
    s.dosages.reduce(
      (sum, dosage, i) =>
        sum + computeWeight(scheme, s.variant_mafs[i], s.variant_cadds[i]) * dosage,
      0
    )

  it.each(['uniform', 'beta_maf', 'beta_maf_cadd'] as const)(
    'equals the sum of weighted dosages exactly (%s)',
    (scheme) => {
      const sample = (dosages: number[], mafs: number[], cadds: (number | null)[]) => ({
        group: 0 as const,
        dosages,
        variant_mafs: mafs,
        variant_cadds: cadds,
        covariate_values: []
      })
      const mafs = [0.001, 0.02, 0.4, 0.9]
      const cadds = [null, 12.3, 40, 55]
      const samples = [
        sample([0, 1, 2, 1], mafs, cadds),
        sample([1, 1, 0, 2], mafs, cadds),
        // Its own arrays, as after a copy that does not keep shared references.
        sample([2, 0, 1, 1], [0.3, 0.02, 0.1, 0.05], [1, null, 3, 4]),
        sample([2, 2, 1, 0], mafs, cadds)
      ]
      expect(computeBurdenScores(samples, scheme)).toEqual(samples.map((s) => direct(s, scheme)))
    }
  )
})
