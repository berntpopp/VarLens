/** A page of no rows is how the tables ask for the count alone, apart from their rows. */
import { describe, expect, it } from 'vitest'
import { CohortSearchParamsSchema, LimitSchema } from '../../../src/shared/types/ipc-schemas'

describe('page limits', () => {
  it.each([0, 1, 50])('accept %s', (limit) => {
    expect(LimitSchema.safeParse(limit).success).toBe(true)
    expect(CohortSearchParamsSchema.safeParse({ limit }).success).toBe(true)
  })

  it.each([-1, 1.5, 1_000_000])('reject %s', (limit) => {
    expect(LimitSchema.safeParse(limit).success).toBe(false)
    expect(CohortSearchParamsSchema.safeParse({ limit }).success).toBe(false)
  })
})
