/**
 * Tests for getSpliceAIMaxDelta
 */

import { describe, it, expect } from 'vitest'
import { getSpliceAIMaxDelta } from '../../../../src/main/services/api/clinical-thresholds'

describe('SpliceAI Max Delta', () => {
  it('returns maximum of all delta scores', () => {
    expect(getSpliceAIMaxDelta(0.1, 0.5, 0.3, 0.2)).toBe(0.5)
  })

  it('ignores missing or non-finite delta scores', () => {
    expect(getSpliceAIMaxDelta(0.1, undefined, 0.3, Number.NaN)).toBe(0.3)
  })

  it('returns undefined when all scores are missing', () => {
    expect(getSpliceAIMaxDelta(undefined, undefined, undefined, undefined)).toBeUndefined()
  })

  it('handles a single delta score', () => {
    expect(getSpliceAIMaxDelta(0.8, undefined, undefined, undefined)).toBe(0.8)
  })
})
