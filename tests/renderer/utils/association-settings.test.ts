import { describe, expect, it } from 'vitest'
import { isSameBurdenSettings } from '../../../src/renderer/src/utils/association-settings'
import type { BurdenSettings } from '../../../src/shared/types/association-api'
import type { ColumnFiltersParam } from '../../../src/shared/types/column-filters'

const withFilters = (column_filters: ColumnFiltersParam): BurdenSettings => ({
  groupA_ids: [1],
  groupB_ids: [2],
  primary_test: 'fisher',
  weight_scheme: 'uniform',
  covariates: [],
  filters: { column_filters },
  max_threads: 1
})
const isSame = (a: ColumnFiltersParam, b: ColumnFiltersParam): boolean =>
  isSameBurdenSettings(withFilters(a), withFilters(b))

describe('isSameBurdenSettings', () => {
  it('compares the picked values of a filter as a set', () => {
    const picked = (...value: string[]): ColumnFiltersParam => ({
      clinvar: { operator: 'in', value }
    })
    expect(isSame(picked('Benign', 'Pathogenic'), picked('Pathogenic', 'Benign'))).toBe(true)
    expect(isSame(picked('Benign', 'Pathogenic'), picked('Pathogenic'))).toBe(false)
  })

  it('keeps the two ends of a range apart', () => {
    const between = (from: number, to: number): ColumnFiltersParam => ({
      cadd: { operator: 'between', value: [from, to] }
    })
    expect(isSame(between(10, 20), between(10, 20))).toBe(true)
    expect(isSame(between(10, 20), between(20, 10))).toBe(false)
  })
})
