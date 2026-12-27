import { describe, it, expect } from 'vitest'
import { firthLogisticRegression } from '../../../src/main/statistics/logistic'
import goldenRef from '../../fixtures/golden/firth-reference.json'
import lrtRef from '../../fixtures/golden/firth-lrt-reference.json'

describe('firthLogisticRegression', () => {
  for (const ref of goldenRef) {
    it(`handles ${ref.name}`, () => {
      const result = firthLogisticRegression(ref.burden, ref.y)!
      expect(result.beta).toBeGreaterThan(0)
      expect(result.se).toBeGreaterThan(0)
      expect(result.p_value).toBeLessThan(1)
      expect(result.p_value).toBeGreaterThan(0)
    })
  }

  // scripts/generate-golden-references.py: the `firthmodels` package, which shares no code with
  // this one. With carriers in cases only, the Wald p of 8/50 v 0/200 was 4.7e-3, not 6.7e-7.
  describe('penalised likelihood-ratio p-value against an independent implementation', () => {
    for (const ref of lrtRef) {
      it(ref.name, () => {
        const result = firthLogisticRegression(ref.burden, ref.y, ref.covariates ?? undefined)!
        expect(result.beta).toBeCloseTo(ref.beta, 5)
        expect(Math.abs(Math.log(result.p_value / ref.lrt_p_value))).toBeLessThan(1e-6)
      })
    }
  })

  it('beta and SE are those of the 2x2 table with 0.5 added to each cell', () => {
    // 8/50 v 0/200: Firth's estimate of a saturated table has this closed form.
    const burden = [...Array(8).fill(1), ...Array(242).fill(0)] as number[]
    const y = [...Array(50).fill(1), ...Array(200).fill(0)] as number[]
    const result = firthLogisticRegression(burden, y)!
    expect(result.beta).toBeCloseTo(Math.log((8.5 * 200.5) / (0.5 * 42.5)), 7)
    const information = (carriers: number, cases: number): number => {
      const p = (cases + 0.5) / (carriers + 1)
      return carriers * p * (1 - p)
    }
    expect(result.se).toBeCloseTo(Math.sqrt(1 / information(8, 8) + 1 / information(242, 42)), 7)
  })

  it('returns null for a burden that does not vary', () => {
    expect(firthLogisticRegression([1, 1, 1, 1], [1, 1, 0, 0])).toBeNull()
  })
})
