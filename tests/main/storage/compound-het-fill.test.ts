/** When a cohort search fills the compound-het index, and which searches wait for it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { jobRunner } from '../../../src/main/services/jobs/runner'
import { mainLogger } from '../../../src/main/services/MainLogger'
import {
  fillCompoundHetIndexFor,
  holdCompoundHetFill,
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

const SMALL_GAP = { rowsLeft: 1000, rowsInAll: 2_000_000 }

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
    const other = fillCompoundHetIndexFor(
      { inheritance_modes: ['de_novo'] },
      'one',
      SMALL_GAP,
      fill
    )
    expect(await isDone(other)).toBe(true)
    const search = fillCompoundHetIndexFor(COMPOUND_HET, 'one', SMALL_GAP, fill)
    expect(await isDone(search)).toBe(false)
    expect(started()).toBe(1)
    end()
    expect(await isDone(search)).toBe(true)

    const second = job()
    const again = fillCompoundHetIndexFor(COMPOUND_HET, 'one', SMALL_GAP, second.fill)
    expect(second.started()).toBe(1)
    second.end()
    await again
  })

  it('a search stops waiting after a while', async () => {
    const { fill, end } = job()
    const search = fillCompoundHetIndexFor(COMPOUND_HET, 'slow', SMALL_GAP, fill)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await isDone(search)).toBe(false)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await isDone(search)).toBe(true)
    end()
  })

  it('a search does not wait when much is left to do', async () => {
    const { fill, started, end } = job()
    const search = fillCompoundHetIndexFor(
      COMPOUND_HET,
      'large',
      { rowsLeft: 5_000_000, rowsInAll: 5_000_000 },
      fill
    )
    expect(await isDone(search)).toBe(true)
    expect(started()).toBe(1)
    end()
  })

  it('a search does not wait in a small cohort, whose carriers are read faster', async () => {
    const { fill, started, end } = job()
    const gap = { rowsLeft: 1000, rowsInAll: 100_000 }
    expect(await isDone(fillCompoundHetIndexFor(COMPOUND_HET, 'small', gap, fill))).toBe(true)
    expect(started()).toBe(1)
    end()
  })

  it('looks by itself whether something is missing, but not while others need the database', async () => {
    const check = vi.fn(() => Promise.reject(new Error('the drive does not answer')))
    const stop = watchCompoundHetIndex('watched', check)
    await vi.advanceTimersByTimeAsync(6_000)
    expect(check).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(check).toHaveBeenCalledTimes(2)

    const running = vi.spyOn(jobRunner, 'list').mockReturnValue([{ kind: 'import_batch' } as never])
    await vi.advanceTimersByTimeAsync(20_000)
    expect(check).toHaveBeenCalledTimes(2)
    running.mockRestore()
    const { release } = holdCompoundHetFill('watched')
    await vi.advanceTimersByTimeAsync(20_000)
    expect(check).toHaveBeenCalledTimes(2)
    release()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(check).toHaveBeenCalledTimes(3)

    stop()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(check).toHaveBeenCalledTimes(3)
  })

  it('a failure stops neither the search nor the next one, and is tried again later', async () => {
    const error = vi.spyOn(mainLogger, 'error').mockImplementation(() => undefined)
    const fill = vi.fn(() => Promise.reject(new Error('disk full')))
    await fillCompoundHetIndexFor(COMPOUND_HET, 'broken', SMALL_GAP, fill)
    await fillCompoundHetIndexFor(COMPOUND_HET, 'broken', SMALL_GAP, fill)
    expect(fill).toHaveBeenCalledTimes(1)
    expect(error).toHaveBeenCalledWith(expect.stringContaining('disk full'), 'cohort')
    await vi.advanceTimersByTimeAsync(6 * 60 * 1000)
    await fillCompoundHetIndexFor(COMPOUND_HET, 'broken', SMALL_GAP, fill)
    expect(fill).toHaveBeenCalledTimes(2)
  })

  it('is stopped for a step that needs the database, and goes on after it', async () => {
    const error = vi.spyOn(mainLogger, 'error').mockImplementation(() => undefined)
    let endThread!: () => void
    const fill = vi.fn(
      (stop: AbortSignal) =>
        new Promise<void>((_, reject) => {
          endThread = () => stop.aborted && reject(new Error('exited with code 1'))
        })
    )
    const search = fillCompoundHetIndexFor(COMPOUND_HET, 'held', SMALL_GAP, fill)
    expect(await isDone(search)).toBe(false)
    const { stopped, release } = holdCompoundHetFill('held')
    // The search gets its answer although the thread may hang; the step can wait for it.
    expect(await isDone(search)).toBe(true)
    expect(await isDone(stopped!)).toBe(false)
    endThread()
    expect(await isDone(stopped!)).toBe(true)

    // Nothing starts meanwhile, in this database, and no search waits.
    const second = holdCompoundHetFill('held')
    expect(second.stopped).toBeUndefined()
    release()
    await fillCompoundHetIndexFor(COMPOUND_HET, 'held', SMALL_GAP, fill)
    expect(fill).toHaveBeenCalledTimes(1)
    const other = job()
    void fillCompoundHetIndexFor(COMPOUND_HET, 'another', SMALL_GAP, other.fill)
    expect(other.started()).toBe(1)
    other.end()

    // At once, not after the pause that follows a failure.
    second.release()
    const next = job()
    const again = fillCompoundHetIndexFor(COMPOUND_HET, 'held', SMALL_GAP, next.fill)
    expect(next.started()).toBe(1)
    next.end()
    await again
    expect(error).not.toHaveBeenCalled()
  })
})
