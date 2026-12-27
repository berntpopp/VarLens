/** How the job that fills the compound-het index of the cohort shares it with the others. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  nextBatch,
  runCompoundHetSteps,
  type CompoundHetStep,
  type StepSize,
  type UnfilledSlot
} from '../../../src/shared/sql/compound-het-fill-sql'

const GENOME: UnfilledSlot = {
  case_id: 1,
  group_id: 0,
  variant_count: 3_000_000,
  slot: null,
  filled_chr: null,
  filled_pos: null
}

describe('runCompoundHetSteps', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it.each([10, 100, 1_000])(
    'one large genome is read in parts, %i variants a millisecond',
    async (speed) => {
      const locks: number[] = []
      let left = GENOME.variant_count
      const step = async (size: StepSize): Promise<CompoundHetStep> => {
        if (left <= 0) return { done: true }
        const batch = nextBatch([{ ...GENOME, slot: locks.length === 0 ? null : 0 }], size)
        const variants = batch.variants ?? left
        left -= variants
        locks.push(variants / speed)
        return { done: false, stored: { batch, lockedMs: variants / speed } }
      }
      const run = runCompoundHetSteps(step, 150)
      await vi.runAllTimersAsync()
      expect(await run).toBe(true)
      // The first part is a guess: 2 seconds on a disk that slow.
      expect(Math.max(...locks.slice(1))).toBeLessThanOrEqual(500)
      expect(locks[0]).toBeLessThanOrEqual(20_000 / speed)
    }
  )

  it('a stop ends the pause between two steps', async () => {
    const stop = new AbortController()
    const step = vi.fn(async (): Promise<CompoundHetStep> => ({ done: false, busy: true }))
    const run = runCompoundHetSteps(step, 150, stop.signal)
    await vi.advanceTimersByTimeAsync(10)
    const calls = step.mock.calls.length
    stop.abort()
    await vi.advanceTimersByTimeAsync(0)
    // One more at most, which sees the stop.
    expect(step.mock.calls.length - calls).toBeLessThanOrEqual(1)
    expect(await run).toBe(false)
  })
})
