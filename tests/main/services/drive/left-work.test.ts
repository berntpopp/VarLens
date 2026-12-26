/** What happens to the changes of a session that is closed while its drive is slow or lost. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DriveWatch } from '../../../../src/main/services/drive/drive-watch'
import { LeftWork } from '../../../../src/main/services/drive/left-work'
import type { StorageSession } from '../../../../src/main/storage/session'

const FILE = '/drive/a.db'

describe('LeftWork', () => {
  let work: LeftWork
  let drive: DriveWatch
  let finishClosing: () => void
  let isStoring: Promise<void> | null
  let session: StorageSession & {
    close: ReturnType<typeof vi.fn>
    giveUp: ReturnType<typeof vi.fn>
  }
  const pass = (seconds: number): Promise<unknown> => vi.advanceTimersByTimeAsync(seconds * 1_000)
  const isOver = async (promise: Promise<unknown>): Promise<boolean> => {
    let isDone = false
    void promise.then(() => (isDone = true))
    await pass(0)
    return isDone
  }

  beforeEach(() => {
    vi.useFakeTimers()
    work = new LeftWork()
    // It answers nothing: slow after 8 seconds, lost after 18.
    drive = new DriveWatch(FILE, {
      onChange: () => undefined,
      ask: () => new Promise(() => undefined)
    })
    isStoring = null
    session = {
      workspace: { kind: 'sqlite', path: FILE },
      close: vi.fn(() => new Promise<void>((done) => (finishClosing = done))),
      giveUp: vi.fn(() => isStoring)
    } as never
  })
  afterEach(() => {
    drive.stop()
    vi.useRealTimers()
  })

  it('waits for a slow drive, and gives up when it is lost meanwhile', async () => {
    await pass(8)
    expect(drive.state).toBe('slow')
    const closed = work.close(session, drive)
    expect(await isOver(closed)).toBe(false)
    expect(session.giveUp).not.toHaveBeenCalled()
    await pass(15)
    expect(session.giveUp).toHaveBeenCalledOnce()
    expect(await isOver(closed)).toBe(true)
  })

  it('closes a session after what is left on its file, and not at all once it is given up', async () => {
    let endThread!: () => void
    const leaveThread = (): void =>
      work.leave(FILE, new Promise<void>((done) => (endThread = done)))
    leaveThread()
    const closed = work.close(session, null)
    await pass(1)
    expect(session.close).not.toHaveBeenCalled()
    endThread()
    await pass(0)
    finishClosing()
    expect(await isOver(closed)).toBe(true)
    expect(session.close).toHaveBeenCalledOnce()

    leaveThread()
    const givenUp = work.close(session, drive)
    await pass(20)
    expect(await isOver(givenUp)).toBe(true)
    endThread()
    await pass(1)
    expect(session.giveUp).toHaveBeenCalledOnce()
    expect(session.close).toHaveBeenCalledOnce()
  })

  it('leaves the previous session alone after a while, and whoever opens its file waits', async () => {
    const isSwitched = work.closePrevious(session, drive)
    await pass(5)
    expect(await isOver(isSwitched)).toBe(true)
    const isFree = work.on(FILE)!
    expect(await isOver(isFree)).toBe(false)
    finishClosing()
    expect(await isOver(isFree)).toBe(true)
    expect(work.on(FILE)).toBeUndefined()
    expect(work.on('/drive/b.db')).toBeUndefined()
  })

  it('keeps the file until a change is over that cannot be stopped any more', async () => {
    let finishStoring!: () => void
    isStoring = new Promise((done) => (finishStoring = done))
    await pass(20)
    await work.closePrevious(session, drive)
    expect(await isOver(work.on(FILE)!)).toBe(false)
    finishStoring()
    await pass(0)
    expect(work.on(FILE)).toBeUndefined()
  })
})
