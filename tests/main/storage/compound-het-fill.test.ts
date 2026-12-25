/** When a cohort search fills the compound-het index, and which searches wait for it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { mainLogger } from '../../../src/main/services/MainLogger'
import { jobRunner } from '../../../src/main/services/jobs/runner'
import {
  fillCompoundHetIndexFor,
  watchCompoundHetIndex
} from '../../../src/main/storage/compound-het-fill'

const COMPOUND_HET = { inheritance_modes: ['compound_het'] }

/** A job that ends when told to. */
function job(): { fill: () => Promise<void>; started: () => number; end: () => void } {
  let resolve = (): void => undefined
  const fill = vi.fn(() => new Promise<void>((done) => (resolve = done)))
  return { fill, started: () => fill.mock.calls.length, end: () => resolve() }
}

async function isDone(search: Promise<void>): Promise<boolean> {
  let done = false
  void search.then(() => (done = true))
  await vi.advanceTimersByTimeAsync(0)
  return done
}

describe('filling the compound-het index before a cohort search', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('runs one job for a database; only compound-het searches wait for it', async () => {
    const { fill, started, end } = job()
    const other = fillCompoundHetIndexFor({ inheritance_modes: ['de_novo'] }, 'one', 1000, fill)
    expect(await isDone(other)).toBe(true)
    const search = fillCompoundHetIndexFor(COMPOUND_HET, 'one', 1000, fill)
    expect(await isDone(search)).toBe(false)
    expect(started()).toBe(1)
    end()
    expect(await isDone(search)).toBe(true)

    const second = job()
    const again = fillCompoundHetIndexFor(COMPOUND_HET, 'one', 1000, second.fill)
    expect(second.started()).toBe(1)
    second.end()
    await again
  })

  it('a search stops waiting after a while', async () => {
    const { fill, end } = job()
    const search = fillCompoundHetIndexFor(COMPOUND_HET, 'slow', 1000, fill)
    await vi.advanceTimersByTimeAsync(4_000)
    expect(await isDone(search)).toBe(false)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await isDone(search)).toBe(true)
    end()
  })

  it('a search does not wait when much is left to do', async () => {
    const { fill, started, end } = job()
    const search = fillCompoundHetIndexFor(COMPOUND_HET, 'large', 5_000_000, fill)
    expect(await isDone(search)).toBe(true)
    expect(started()).toBe(1)
    end()
  })

  it('looks by itself whether something is missing, but not during an import', async () => {
    const check = vi.fn(() => Promise.reject(new Error('the drive does not answer')))
    const stop = watchCompoundHetIndex(check)
    await vi.advanceTimersByTimeAsync(6_000)
    expect(check).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(check).toHaveBeenCalledTimes(2)

    const running = vi.spyOn(jobRunner, 'list').mockReturnValue([{ kind: 'import_batch' } as never])
    await vi.advanceTimersByTimeAsync(20_000)
    expect(check).toHaveBeenCalledTimes(2)
    running.mockRestore()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(check).toHaveBeenCalledTimes(3)

    stop()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(check).toHaveBeenCalledTimes(3)
  })

  it('a failure stops neither the search nor the next one, and is tried again later', async () => {
    const error = vi.spyOn(mainLogger, 'error').mockImplementation(() => undefined)
    const fill = vi.fn(() => Promise.reject(new Error('disk full')))
    await fillCompoundHetIndexFor(COMPOUND_HET, 'broken', 1000, fill)
    await fillCompoundHetIndexFor(COMPOUND_HET, 'broken', 1000, fill)
    expect(fill).toHaveBeenCalledTimes(1)
    expect(error).toHaveBeenCalledWith(expect.stringContaining('disk full'), 'cohort')
    await vi.advanceTimersByTimeAsync(6 * 60 * 1000)
    await fillCompoundHetIndexFor(COMPOUND_HET, 'broken', 1000, fill)
    expect(fill).toHaveBeenCalledTimes(2)
  })
})
