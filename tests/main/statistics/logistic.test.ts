import { describe, it, expect } from 'vitest'
import { firthLogisticRegression, twoSidedNormalP } from '../../../src/main/statistics/logistic'

describe('twoSidedNormalP', () => {
  // Reference values: mpmath erfc(|z| / sqrt(2)) at 30 digits.
  const reference: Array<[number, number]> = [
    [0, 1],
    [1.959963984540054, 0.05],
    [5, 5.7330314375838782e-7],
    [8.3, 1.0411139489780508e-16],
    [-10, 1.52397060483211e-23],
    [20, 5.507248237212467e-89],
    [37, 1.1451142445049154e-299]
  ]
  for (const [z, p] of reference) {
    it(`matches 2*Q(|${z}|) to relative 1e-9`, () => {
      expect(Math.abs(twoSidedNormalP(z) / p - 1)).toBeLessThan(1e-9)
    })
  }
})

describe('p-value of a strong gene', () => {
  // 2,000 samples: 800/1000 cases and 200/1000 controls are carriers.
  const burden: number[] = []
  const y: number[] = []
  const push = (carrier: number, outcome: number, count: number): void => {
    for (let i = 0; i < count; i++) {
      burden.push(carrier)
      y.push(outcome)
    }
  }
  push(1, 1, 800)
  push(1, 0, 200)
  push(0, 1, 200)
  push(0, 0, 800)

  it('keeps its digits far in the tail', () => {
    // Reference: mpmath at 40 digits, from the closed form of a 2x2 table.
    const { p_value } = firthLogisticRegression(burden, y)!
    expect(Math.abs(Math.log(p_value / 1.720739615475786e-169))).toBeLessThan(1e-9)
  })
})
