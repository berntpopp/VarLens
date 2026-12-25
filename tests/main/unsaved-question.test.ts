/** What the user is asked before the app or its window ends, and when it is not asked. */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({
  BrowserWindow: { getAllWindows: vi.fn(() => [] as unknown[]) },
  dialog: { showMessageBox: vi.fn() }
}))
const database = vi.hoisted(() => ({ isDatabaseKeyChanging: vi.fn(() => false) }))
vi.mock('electron', () => electron)
vi.mock('../../src/main/database', () => database)

import { jobRunner } from '../../src/main/services/jobs/runner'
import { askBeforeClosing, mayQuit, staysOpen } from '../../src/main/unsaved-question'

class FakePage extends EventEmitter {
  ipc = new EventEmitter()
  requests: number[] = []
  isDestroyed = (): boolean => false
  isCrashed = vi.fn(() => false)
  isLoadingMainFrame = vi.fn(() => false)
  send = (_channel: string, request: number): void => void this.requests.push(request)
  isSaved = (request = this.requests.at(-1)): void =>
    void this.ipc.emit('database:savedForQuit', {}, request)
}
class FakeWindow extends EventEmitter {
  webContents = new FakePage()
  isDestroyed = (): boolean => false
  close = vi.fn()
}

describe('the question about unsaved changes', () => {
  let window: FakeWindow
  /** The answer of the user, 0: back, 1: quit. */
  let choose: (response: number) => void
  const pass = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)

  beforeEach(() => {
    vi.useFakeTimers()
    window = new FakeWindow()
    electron.BrowserWindow.getAllWindows.mockReturnValue([window])
    electron.dialog.showMessageBox.mockReset()
    electron.dialog.showMessageBox.mockImplementation(
      (_window: unknown, { signal, cancelId }: { signal: AbortSignal; cancelId: number }) =>
        new Promise((done) => {
          choose = (response) => done({ response })
          signal.addEventListener('abort', () => done({ response: cancelId }))
        })
    )
  })
  afterEach(() => {
    vi.useRealTimers()
    staysOpen()
  })

  it('is not asked when everything is saved, or no page is there', async () => {
    const answer = mayQuit()
    window.webContents.isSaved()
    expect(await answer).toBe(true)
    staysOpen()
    window.webContents.isLoadingMainFrame.mockReturnValue(true)
    expect(await mayQuit()).toBe(true)
    expect(electron.dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it('goes away by itself when the change is saved', async () => {
    const answer = mayQuit()
    await pass(5_000)
    expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce()
    window.webContents.isSaved()
    await pass(300)
    expect(await answer).toBe(true)
  })

  it('lets the user go back, and asks anew the next time', async () => {
    const answer = mayQuit()
    await pass(5_000)
    choose(0)
    expect(await answer).toBe(false)

    const next = mayQuit()
    // The first request is answered late; more may have been typed since.
    window.webContents.isSaved(window.webContents.requests[0])
    await pass(5_000)
    expect(electron.dialog.showMessageBox).toHaveBeenCalledTimes(2)
    choose(1)
    expect(await next).toBe(true)
  })

  it('also keeps the window open until then', async () => {
    askBeforeClosing(window as never)
    const event = { preventDefault: vi.fn() }
    window.emit('close', event)
    window.emit('close', event)
    expect(event.preventDefault).toHaveBeenCalledTimes(2)
    await pass(60_000)
    expect(window.close).not.toHaveBeenCalled()
    expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce()
    window.webContents.isSaved()
    await pass(300)
    expect(window.close).toHaveBeenCalledOnce()

    window.emit('close', event)
    expect(event.preventDefault).toHaveBeenCalledTimes(2)
  })

  it('is not asked a second time by the quit of an update that starts its installer', async () => {
    const answer = mayQuit()
    await pass(5_000)
    choose(1)
    expect(await answer).toBe(true)
    // The installer runs by now: neither another question nor another wait.
    expect(await mayQuit()).toBe(true)
    expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce()
    expect(window.webContents.requests).toHaveLength(1)

    // It could not be installed after all.
    staysOpen()
    const later = mayQuit()
    await pass(5_000)
    expect(electron.dialog.showMessageBox).toHaveBeenCalledTimes(2)
    choose(0)
    expect(await later).toBe(false)
  })

  it('does not wait for a page that crashed', async () => {
    const answer = mayQuit()
    window.webContents.emit('render-process-gone')
    expect(await answer).toBe(true)
  })

  describe('while something is still running', () => {
    const shown = (): { message: string; detail: string } =>
      electron.dialog.showMessageBox.mock.calls.at(-1)![1]
    let finish: () => void
    const startImport = (): Promise<unknown> =>
      jobRunner.enqueue('import_batch', {}, () => new Promise<void>((done) => (finish = done)))
        .result

    it('says what, and what becomes of it; quits by itself when it is done', async () => {
      const imported = startImport()
      const answer = mayQuit()
      window.webContents.isSaved()
      await pass(0)
      expect(shown().message).toBe('VarLens is not finished with an import')
      expect(shown().detail).toContain('the one it is at is not imported')
      finish()
      await imported
      await pass(300)
      expect(await answer).toBe(true)
      expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce()
    })

    it('names a change of the password with a save that waits for it', async () => {
      database.isDatabaseKeyChanging.mockReturnValue(true)
      const answer = mayQuit()
      await pass(5_000)
      expect(shown().message).toBe('VarLens is not finished yet')
      expect(shown().detail).toContain('Your last change is not saved yet')
      expect(shown().detail).toContain('completely or not at all')
      // Only the save is left then.
      database.isDatabaseKeyChanging.mockReturnValue(false)
      await pass(300)
      expect(shown().message).toBe('Your last change is not saved yet')
      choose(0)
      expect(await answer).toBe(false)
    })

    it('is asked once when closing the window ends the app', async () => {
      const imported = startImport()
      askBeforeClosing(window as never)
      window.emit('close', { preventDefault: vi.fn() })
      window.webContents.isSaved()
      await pass(0)
      choose(1)
      await pass(0)
      expect(window.close).toHaveBeenCalledOnce()
      electron.BrowserWindow.getAllWindows.mockReturnValue([])
      expect(await mayQuit()).toBe(true)
      expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce()
      finish()
      await imported
    })
  })
})
