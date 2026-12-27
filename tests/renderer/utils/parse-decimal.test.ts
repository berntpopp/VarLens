import { describe, expect, it } from 'vitest'
import { parseDecimal } from '../../../src/renderer/src/utils/parse-decimal'

describe('parseDecimal', () => {
  it.each([
    ['0.05', 0.05],
    ['0,05', 0.05],
    ['0,001', 0.001],
    ['12.345', 12.345],
    [',5', 0.5],
    ['5,', 5],
    ['1000,5', 1000.5],
    ['1000', 1000],
    [' 7 ', 7],
    ['-2,5', -2.5],
    ['1e-3', 0.001]
  ])('reads %j as %d', (raw, expected) => {
    expect(parseDecimal(raw)).toBe(expected)
  })

  it.each(['', ' ', '.', '-', '1e', 'abc', '5 %', '1,000.5', '1.000,5', '1,000,000', '1e999'])(
    'refuses %j',
    (raw) => {
      expect(parseDecimal(raw)).toBeNull()
    }
  )

  it('refuses a comma that may be a thousands separator: 1500 or 1.5', () => {
    expect(parseDecimal('1,500')).toBeNull()
    expect(parseDecimal('-25,000')).toBeNull()
  })

  it('refuses "1.000" and fractions where only whole numbers fit', () => {
    for (const raw of ['1.000', '1,000', '25.000', '0.500', '2.5']) {
      expect(parseDecimal(raw, true)).toBeNull()
    }
    expect(parseDecimal('1.000')).toBe(1)
    expect(parseDecimal('1000', true)).toBe(1000)
    expect(parseDecimal('1000,0', true)).toBe(1000)
  })
})
