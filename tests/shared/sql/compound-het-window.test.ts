/** When a compound-het page with an INFO filter is looked for at the beginning of the index. */
import { describe, expect, it } from 'vitest'
import { windowFillsPage } from '../../../src/shared/sql/compound-het-window-sql'

const sample = (sampled: number, rows_hit: number, carriers: number, hits: number): object => ({
  sampled,
  rows_hit,
  carriers,
  hits
})
const fills = (row: object): boolean => windowFillsPage(row as Record<string, unknown>)

describe('the sample before a compound-het window', () => {
  it('tries the window for a frequent value, in each variant or in each carrier', () => {
    expect(fills(sample(100, 60, 4300, 2600))).toBe(true)
    expect(fills(sample(100, 95, 4300, 400))).toBe(true)
    // PostgreSQL sends counts as text.
    expect(fills({ sampled: '100', rows_hit: '60', carriers: '4300', hits: '2600' })).toBe(true)
  })

  it('reads the carriers at once for a rare value, which would fill no page', () => {
    expect(fills(sample(100, 2, 4300, 90))).toBe(false)
    expect(fills(sample(100, 58, 4300, 86))).toBe(false)
    expect(fills(sample(0, 0, 0, 0))).toBe(false)
  })
})
