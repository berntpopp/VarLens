/** When a drive counts as gone: soon enough to help, and never while it is only slow. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DriveWatch,
  whileDriveAnswers,
  type DriveState
} from '../../../../src/main/services/drive/drive-watch'
import * as driveFiles from '../../../../src/main/services/drive/drive-files'

const HANGS = new Promise<never>(() => undefined)

describe('DriveWatch', () => {
  let states: DriveState[]
  let answer: () => Promise<void>
  let isBusy: boolean
  let watch: DriveWatch
  const pass = (seconds: number): Promise<unknown> => vi.advanceTimersByTimeAsync(seconds * 1_000)
  const after = (seconds: number) => (): Promise<void> =>
    new Promise((done) => setTimeout(done, seconds * 1_000))

  beforeEach(() => {
    vi.useFakeTimers()
    states = []
    isBusy = false
    answer = async () => undefined
    watch = new DriveWatch('/drive/a.db', {
      onChange: (state) => states.push(state),
      isBusy: () => isBusy,
      ask: () => answer()
    })
  })
  afterEach(() => {
    watch.stop()
    vi.useRealTimers()
  })

  it('notices a drive that hangs, and that it is back', async () => {
    await pass(10)
    expect(states).toEqual([])
    let comeBack!: () => void
    answer = () => new Promise((done) => (comeBack = done))
    await pass(8)
    expect(states).toEqual(['slow'])
    await pass(10)
    expect(states).toEqual(['slow', 'lost'])
    answer = async () => undefined
    comeBack()
    await pass(0)
    expect(states).toEqual(['slow', 'lost', 'answers'])
  })

  it('leaves a drive alone that needs four seconds for every answer', async () => {
    answer = after(4)
    await pass(300)
    expect(states).toEqual([])
  })

  it('does not take a disk that has to start up for a lost one', async () => {
    answer = after(10)
    await pass(12)
    answer = async () => undefined
    await pass(20)
    expect(states).toEqual(['slow', 'answers'])
  })

  it('waits three times as long while an import keeps the drive busy', async () => {
    isBusy = true
    answer = after(14)
    await pass(200)
    expect(states).toEqual([])
    answer = () => HANGS
    await pass(70)
    expect(states).toEqual(['slow', 'lost'])
  })

  it('does not count the time in which the computer slept, and gives its network time', async () => {
    answer = () => HANGS
    await pass(3)
    vi.setSystemTime(Date.now() + 8 * 3_600_000)
    await pass(14)
    expect(states).toEqual([])
  })

  it('forgives errors for a while after sleep, but not for ever', async () => {
    answer = () => Promise.reject(new Error('ENOTCONN'))
    vi.setSystemTime(Date.now() + 3_600_000)
    await pass(14)
    expect(states).toEqual([])
    await pass(20)
    expect(states).toEqual(['lost'])
  })

  it('needs several errors in a row', async () => {
    let asked = 0
    answer = async () => {
      if (++asked % 3 !== 0) throw new Error('EIO')
    }
    await pass(100)
    expect(states).toEqual([])
    answer = () => Promise.reject(new Error('ENOENT'))
    await pass(10)
    expect(states).toEqual(['lost'])
  })

  it('says nothing after it was stopped', async () => {
    answer = () => HANGS
    await pass(3)
    watch.stop()
    await pass(100)
    expect(states).toEqual([])
  })
})

describe('whileDriveAnswers', () => {
  it('passes on what the work says', async () => {
    const notAnswering = (): Error => new Error('lost')
    await expect(whileDriveAnswers('/x', Promise.resolve(1), notAnswering)).resolves.toBe(1)
    const failed = Promise.reject(new Error('own'))
    await expect(whileDriveAnswers('/x', failed, notAnswering)).rejects.toThrow('own')
  })

  it('gives up when the drive of one of several files is lost', async () => {
    vi.useFakeTimers()
    const asked = vi
      .spyOn(driveFiles, 'onDrive')
      .mockImplementation((async (_: unknown, path: string) =>
        path.startsWith('/dead/') ? HANGS : undefined) as never)
    try {
      const outcome = whileDriveAnswers(['/local/a', '/local/b', '/dead/c'], HANGS).catch(String)
      await vi.advanceTimersByTimeAsync(2_000)
      // Once for each folder.
      expect(asked.mock.calls.map(([, path]) => path)).toEqual(['/local/b', '/dead/c'])
      await vi.advanceTimersByTimeAsync(20_000)
      expect(await outcome).toContain('The drive does not answer')
    } finally {
      asked.mockRestore()
      vi.useRealTimers()
    }
  })
})
