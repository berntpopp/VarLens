import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/main/services/MainLogger', () => ({
  mainLogger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }
}))

import { installQuitCleanup, type QuitApp } from '../../src/main/quit-cleanup'

function fakeApp() {
  let listener: ((event: { preventDefault(): void }) => void) | undefined
  const app: QuitApp & { quit: ReturnType<typeof vi.fn> } = {
    on: (_event, l) => {
      listener = l
    },
    quit: vi.fn()
  }
  const emit = () => {
    const event = { preventDefault: vi.fn() }
    listener!(event)
    return event
  }
  return { app, emit }
}

describe('installQuitCleanup (#552)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('cancels the first quit, awaits cleanup, then quits; the repeat event passes through', async () => {
    const { app, emit } = fakeApp()
    let finish!: () => void
    const cleanup = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)))
    installQuitCleanup(app, cleanup)

    const first = emit()
    expect(first.preventDefault).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(0)
    expect(cleanup).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(10)
    expect(app.quit).not.toHaveBeenCalled()

    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(app.quit).toHaveBeenCalledOnce()

    const repeat = emit()
    expect(repeat.preventDefault).not.toHaveBeenCalled()
    expect(cleanup).toHaveBeenCalledOnce()
  })

  it('quits after the timeout when cleanup hangs', async () => {
    const { app, emit } = fakeApp()
    installQuitCleanup(app, () => new Promise<void>(() => {}), 5_000)

    emit()
    await vi.advanceTimersByTimeAsync(4_999)
    expect(app.quit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(app.quit).toHaveBeenCalledOnce()
  })

  it('still quits when cleanup rejects', async () => {
    const { app, emit } = fakeApp()
    installQuitCleanup(app, () => Promise.reject(new Error('close failed')))

    emit()
    await vi.advanceTimersByTimeAsync(0)
    expect(app.quit).toHaveBeenCalledOnce()
  })

  it('closes nothing while the user is asked, nor when the user wants to go back', async () => {
    const { app, emit } = fakeApp()
    const cleanup = vi.fn(async () => undefined)
    let answer!: (mayQuit: boolean) => void
    const mayQuit = vi.fn(() => new Promise<boolean>((done) => (answer = done)))
    installQuitCleanup(app, cleanup, 5_000, undefined, mayQuit)

    expect(emit().preventDefault).toHaveBeenCalledOnce()
    expect(emit().preventDefault).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(mayQuit).toHaveBeenCalledOnce()
    answer(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(cleanup).not.toHaveBeenCalled()

    emit()
    answer(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(cleanup).toHaveBeenCalledOnce()
    expect(app.quit).toHaveBeenCalledOnce()
  })

  describe('with a thread that waits for a drive', () => {
    const stuck = (isAny: boolean) => ({
      isAny: vi.fn(() => isAny),
      hideWindows: vi.fn(),
      endWithoutThem: vi.fn()
    })

    it('hides the windows, gives the drive some more time and then ends without it', async () => {
      const { app, emit } = fakeApp()
      const threads = stuck(true)
      installQuitCleanup(app, () => new Promise<void>(() => {}), 5_000, threads)

      emit()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(threads.hideWindows).toHaveBeenCalledOnce()
      expect(app.quit).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(threads.endWithoutThem).toHaveBeenCalledOnce()
      expect(app.quit).toHaveBeenCalledOnce()
    })

    it('lets a slow drive finish', async () => {
      const { app, emit } = fakeApp()
      const threads = stuck(true)
      const cleanup = () => new Promise<void>((done) => setTimeout(done, 9_000))
      installQuitCleanup(app, cleanup, 5_000, threads)

      emit()
      await vi.advanceTimersByTimeAsync(8_000)
      threads.isAny.mockReturnValue(false)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(app.quit).toHaveBeenCalledOnce()
      expect(threads.endWithoutThem).not.toHaveBeenCalled()
    })

    it('does not wait longer when none is', async () => {
      const { app, emit } = fakeApp()
      const threads = stuck(false)
      installQuitCleanup(app, () => new Promise<void>(() => {}), 5_000, threads)

      emit()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(app.quit).toHaveBeenCalledOnce()
      expect(threads.hideWindows).not.toHaveBeenCalled()
      expect(threads.endWithoutThem).not.toHaveBeenCalled()
    })
  })
})
