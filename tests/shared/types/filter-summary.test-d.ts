/** A filter without an entry in the export info sheet's label table must not compile. */
import { describe, expectTypeOf, it } from 'vitest'

import type { FilterLabels } from '../../../src/shared/export/filter-summary'
import type { CohortSearchParams } from '../../../src/shared/types/cohort'
import type { VariantFilter } from '../../../src/shared/types/database'

describe('export filter labels', () => {
  it('require every filter, optional ones included', () => {
    type NewFilters = CohortSearchParams & { brand_new_filter?: string }
    type Existing = FilterLabels<CohortSearchParams>
    expectTypeOf<Existing>().not.toExtend<FilterLabels<NewFilters>>()
    expectTypeOf<keyof FilterLabels<VariantFilter>>().toEqualTypeOf<keyof VariantFilter>()
    expectTypeOf<Record<never, never>>().not.toExtend<FilterLabels<{ optional?: string }>>()
  })
})
