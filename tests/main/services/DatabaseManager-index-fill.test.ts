/**
 * The index of the cohort is filled in the background, for minutes in a large one. Whatever
 * needs the file or closes it stops that, instead of being refused or waiting for it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseManager } from '../../../src/main/services/DatabaseManager'
import type { RecentDatabasesService } from '../../../src/main/services/RecentDatabasesService'
import { fillCompoundHetIndexFor } from '../../../src/main/storage/compound-het-fill'

vi.mock('electron', () => ({ app: { getPath: () => tmpdir() } }))

const SEARCH = { inheritance_modes: ['compound_het'] }
const GAP = { rowsLeft: 1000, rowsInAll: 2_000_000 }
const recent = { addRecent: vi.fn() } as unknown as RecentDatabasesService

describe('while the compound-het index is filled', () => {
  let folder: string
  let manager: DatabaseManager
  let [a, b, c] = ['', '', '']
  /** What happened, in this order. */
  let events: string[]

  /** Like the worker thread: gone a moment after it was told to stop. */
  const fill = (stop: AbortSignal): Promise<void> => {
    events.push('starts')
    return new Promise((_, reject) => {
      stop.addEventListener('abort', () => {
        setTimeout(() => {
          events.push('thread is gone')
          reject(new Error('exited'))
        }, 50)
      })
    })
  }

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'varlens-fill-'))
    ;[a, b, c] = ['a.db', 'b.db', 'c.db'].map((name) => join(folder, name))
    events = []
    manager = new DatabaseManager(recent)
    await manager.createDatabase(b)
    await manager.createDatabase(a, 'first')
    void fillCompoundHetIndexFor(SEARCH, a, GAP, fill)
  })
  afterEach(async () => {
    await manager.close()
    rmSync(folder, { recursive: true, force: true })
  })

  it.each([
    ['another database is opened', () => manager.switchDatabase(b), () => b],
    ['one is created', () => manager.createDatabase(c), () => c],
    ['the same one is opened again', () => manager.switchDatabase(a, 'first'), () => a],
    ['its password is changed', () => manager.rekey('second'), () => a],
    ['it is closed', () => manager.close(), () => null]
  ])('it is stopped when %s', async (_, step, openAfterwards) => {
    const session = manager.getCurrentSession()
    const close = session.close.bind(session)
    session.close = async (options) => {
      events.push('closes')
      return close(options)
    }
    const rekey = session.rekey.bind(session)
    session.rekey = async (password) => {
      events.push('replaces the file')
      return rekey(password)
    }
    const isOver = step()
    await Promise.resolve()
    // A search of a view that is still there does not start it again.
    await Promise.all([fillCompoundHetIndexFor(SEARCH, a, GAP, fill), isOver])

    expect(manager.getCurrentPath()).toBe(openAfterwards())
    expect(events.slice(0, 2)).toEqual(['starts', 'thread is gone'])
    expect(events.filter((event) => event === 'starts')).toHaveLength(1)
    expect(existsSync(a)).toBe(true)

    void fillCompoundHetIndexFor(SEARCH, a, GAP, fill)
    expect(events.at(-1)).toBe('starts')
  })

  it('does not count as a lost drive when it is slow to stop after a switch that failed', async () => {
    await manager.close()
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    let endStatement!: () => void
    try {
      await manager.open(a, 'first')
      const states = vi.fn()
      manager.onDriveState = states
      const stopped = vi.fn()
      void fillCompoundHetIndexFor(SEARCH, a, GAP, (stop) => {
        stop.addEventListener('abort', stopped)
        return new Promise((done) => (endStatement = done))
      })
      writeFileSync(b, 'not a database'.repeat(500))
      await expect(manager.switchDatabase(b, 'wrong')).rejects.toThrow()
      expect(stopped).toHaveBeenCalledOnce()

      for (let second = 0; second < 25; second++) {
        vi.advanceTimersByTime(1_000)
        await new Promise((done) => setTimeout(done, 10))
      }
      expect(states).not.toHaveBeenCalled()
      expect(manager.getDrive()).toEqual({ state: 'answers', refusal: null })
      // Whoever needs the file still waits for that thread.
      const isRekeyed = vi.fn()
      const rekeying = manager.rekey('second').then(isRekeyed)
      await new Promise((done) => setTimeout(done, 50))
      expect(isRekeyed).not.toHaveBeenCalled()
      endStatement()
      await rekeying
    } finally {
      endStatement()
      vi.useRealTimers()
    }
  })
})
